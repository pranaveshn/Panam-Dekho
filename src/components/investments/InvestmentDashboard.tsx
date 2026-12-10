import React, { useState, useEffect, useRef, useMemo } from 'react';
import { Investment, PortfolioSummary, AssetType } from '../../types';
import { usePrivacy } from '../../context/PrivacyContext';
import { ensureClientIndianHolidaysLoaded, fetchLiveMarketIndices, getClientGlobalMarketStatusAndCloseMs, isClientGlobalEquity, isIndianStockMarketOpen } from '../../utils/liveMarketService';
import { NeoButton } from '../ui/NeoButton';
import { NeoModal } from '../ui/NeoModal';
import { formatUserError } from '../../utils/errorUtils';
import { toast } from 'sonner';
import { AllocationChart } from './InvestmentChart';
import { ReturnsChart } from './InvestmentChart';
import { PortfolioTrendChart } from './InvestmentChart';
import { InvestmentCard } from './InvestmentCard';
import { useQuery, useMutation, useAction } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import {
  TrendingUp,
  TrendingDown,
  Plus,
  Layers,
  Edit,
  Edit3,
  Trash2,
  Calendar,
  PieChart,
  ArrowUpRight,
  ArrowDownLeft,
  CheckCircle2,
  RefreshCw,
  UploadCloud,
  FileSpreadsheet,
  Target,
  Zap,
  BarChart3,
  Activity,
  Award,
  Shield,
  Clock,
  PiggyBank,
  Eye,
  EyeOff,
  Bell,
  Settings,
  Download,
  Filter,
  Search,
  Building2,
} from 'lucide-react';

interface InvestmentDashboardProps {
  investments: Investment[];
  portfolioSummary: PortfolioSummary | null;
  onOpenAddModal: (defaultType?: AssetType) => void;
  onOpenImportModal: () => void;
  onEdit: (inv: Investment) => void;
  onDelete: (id: string) => void;
  onQuickUpdateValue: (id: string, currentValue: number, currentPrice?: number) => Promise<void>;
  onTopUp?: (inv: Investment) => void;
  onBatchUpdateBroker?: (fromBroker?: string, toBroker?: string, investmentIds?: string[]) => Promise<void>;
  currencySymbol?: string;
}

export const InvestmentDashboard: React.FC<InvestmentDashboardProps> = ({
  investments,
  portfolioSummary,
  onOpenAddModal,
  onOpenImportModal,
  onEdit,
  onDelete,
  onQuickUpdateValue,
  onTopUp,
  onBatchUpdateBroker,
  currencySymbol = '₹',
}) => {
  const { formatPrivateAmount, isPrivacyMode, togglePrivacyMode } = usePrivacy();

  const [selectedFilter, setSelectedFilter] = useState<'all' | AssetType>('all');
  const [selectedBrokerFilter, setSelectedBrokerFilter] = useState<string>('all');
  const [isReassignModalOpen, setIsReassignModalOpen] = useState(false);
  const [newBrokerTarget, setNewBrokerTarget] = useState('');
  const [isReassigning, setIsReassigning] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<'name' | 'value' | 'returns' | 'gainPercent'>('value');
  const [isSyncingNav, setIsSyncingNav] = useState(false);
  const [isAutoSyncEnabled, setIsAutoSyncEnabled] = useState(true);
  const [hasFetchedIndicesOnce, setHasFetchedIndicesOnce] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [marketIndices, setMarketIndices] = useState<
    { name: string; symbol: string; country?: string; price: number; change: number; changePercent: number; isPositive: boolean }[]
  >([]);

  const investmentsRef = useRef<Investment[]>(investments);
  investmentsRef.current = investments;
  const isMountedRef = useRef(true);
  const hasInitialSyncRunRef = useRef(false);
  const syncInFlightRef = useRef(false);

  const autoClassifyCommoditiesMutation = useMutation(api.investments.autoClassifyCommodities);
  const autoDeduplicateHoldingsMutation = useMutation(api.investments.autoDeduplicateExistingHoldings);
  const syncLiveMarketPricesAction = useAction(api.investments.syncLiveMarketPrices);
  const getMarketIndicesAction = useAction(api.investments.getMarketIndices);

  const totalInvested = portfolioSummary?.totalInvested ?? 0;
  const totalCurrentValue = portfolioSummary?.totalCurrentValue ?? 0;
  const totalReturns = portfolioSummary?.totalReturnsAmount ?? 0;
  const totalHoldings = portfolioSummary?.totalHoldingsCount ?? investments.length;

  const topPerformerOfDay = useMemo(() => {
    const NON_MARKET_TYPES = new Set(['fd_rd', 'ppf_epf', 'real_estate']);
    let best: { name: string; assetType: AssetType; dayChangeAmt: number; dayChangePct: number } | null = null;
    for (const inv of investments) {
      if (NON_MARKET_TYPES.has(inv.assetType) || inv.manualPrice) continue;
      if (!inv.currentValue || inv.currentValue <= 0) continue;
      if (
        typeof inv.dayChangePercent !== 'number' ||
        typeof inv.dayChangeAmount !== 'number' ||
        !Number.isFinite(inv.dayChangePercent) ||
        !Number.isFinite(inv.dayChangeAmount)
      ) {
        continue;
      }
      if (
        !best ||
        inv.dayChangePercent > best.dayChangePct ||
        (inv.dayChangePercent === best.dayChangePct && inv.dayChangeAmount > best.dayChangeAmt)
      ) {
        best = {
          name: inv.name,
          assetType: inv.assetType,
          dayChangeAmt: inv.dayChangeAmount,
          dayChangePct: inv.dayChangePercent,
        };
      }
    }
    return best;
  }, [investments]);
  const isPositiveReturns = totalReturns >= 0;
  const portfolioGainPercent = portfolioSummary?.totalReturnsPercent ?? (totalInvested > 0 ? Number(((totalReturns / totalInvested) * 100).toFixed(2)) : 0);

  // Distinct brokers present in portfolio
  const availableBrokers = useMemo(
    () => Array.from(new Set(investments.map((i) => i.broker).filter(Boolean))) as string[],
    [investments]
  );

  const brokerMatchingCount = useMemo(
    () => (selectedBrokerFilter === 'all' ? investments.length : investments.filter((i) => i.broker === selectedBrokerFilter).length),
    [investments, selectedBrokerFilter]
  );

  const filteredInvestments = useMemo(() => {
    const q = searchQuery.toLowerCase();
    return investments
      .filter((inv) => {
        const matchesFilter = selectedFilter === 'all' || inv.assetType === selectedFilter;
        const matchesBroker = selectedBrokerFilter === 'all' || inv.broker === selectedBrokerFilter;
        const matchesSearch =
          !q ||
          inv.name.toLowerCase().includes(q) ||
          (inv.sector?.toLowerCase().includes(q) ?? false) ||
          (inv.subType?.toLowerCase().includes(q) ?? false) ||
          (inv.broker?.toLowerCase().includes(q) ?? false) ||
          (inv.notes?.toLowerCase().includes(q) ?? false);
        return matchesFilter && matchesBroker && matchesSearch;
      })
      .sort((a, b) => {
        switch (sortBy) {
          case 'name': return a.name.localeCompare(b.name);
          case 'value': return b.currentValue - a.currentValue;
          case 'returns': return (b.currentValue - b.investedAmount) - (a.currentValue - a.investedAmount);
          case 'gainPercent': {
            const aPct = a.investedAmount > 0 ? ((a.currentValue - a.investedAmount) / a.investedAmount) * 100 : 0;
            const bPct = b.investedAmount > 0 ? ((b.currentValue - b.investedAmount) / b.investedAmount) * 100 : 0;
            return bPct - aPct;
          }
          default: return 0;
        }
      });
  }, [investments, selectedFilter, selectedBrokerFilter, searchQuery, sortBy]);

  const loadMarketIndices = async (force: boolean) => {
    try {
      const indices = await getMarketIndicesAction({ force });
      const hasNonZero = indices && indices.some((i) => i.changePercent !== 0 || i.change !== 0);
      if (indices && indices.length > 0 && hasNonZero) {
        if (isMountedRef.current) setMarketIndices(indices);
        return;
      }
      const fallback = await fetchLiveMarketIndices();
      if (isMountedRef.current) {
        if (fallback.length > 0) setMarketIndices(fallback);
        else if (indices && indices.length > 0) setMarketIndices(indices);
      }
    } catch (err) {
      console.warn('[Dashboard] Index benchmark fetch failed, trying client fallback:', err);
      try {
        const fallback = await fetchLiveMarketIndices();
        if (isMountedRef.current && fallback.length > 0) setMarketIndices(fallback);
      } catch {}
    } finally {
      if (isMountedRef.current) setHasFetchedIndicesOnce(true);
    }
  };

  // Real-time market valuation sync for both Mutual Funds & Stocks
  const handleSyncLiveMarket = async (silent = false) => {
    if (syncInFlightRef.current) return;
    syncInFlightRef.current = true;
    try {
      if (!silent) {
        setIsSyncingNav(true);
        toast.info('Connecting to live market... Fetching real-time market prices');
      }

      // 1. Fetch benchmark indices (NIFTY 50 & SENSEX + Global)
      await loadMarketIndices(!silent);

      // 2. Call Convex backend action to sync holdings with live market ONLY for invested instruments
      const currentInvestments = investmentsRef.current;
      const activeInvestments = currentInvestments.filter(
        (inv) => (inv.investedAmount > 0 || (inv.units && inv.units > 0) || inv.currentValue > 0) &&
          inv.assetType !== 'fd_rd' && inv.assetType !== 'ppf_epf' && inv.assetType !== 'real_estate' &&
          (inv.assetType !== 'other' || inv.isin || inv.ticker || /stock|exchange|share|ltd|limited|corp/i.test(inv.name))
      );

      if (activeInvestments.length === 0) {
        if (!silent) toast.info('Index benchmarks refreshed. No active portfolio holdings to sync.');
        return;
      }

      const activeInvestedIds = activeInvestments.map((inv) => inv._id as any);
      const res = await syncLiveMarketPricesAction({
        investmentIds: activeInvestedIds,
        force: !silent,
      });
      const updatedCount = res.count || 0;

      if (isMountedRef.current) setLastSyncedAt(new Date());

      if (!silent) {
        if (updatedCount > 0) {
          toast.success(`Updated ${updatedCount} holdings in real time with market valuation!`);
        } else {
          toast.info('All holdings are up to date with live market value.');
        }
      }
    } catch (err: any) {
      console.warn('[Dashboard] Backend sync action error:', err);
      if (!silent) toast.error('Sync failed: ' + formatUserError(err, 'Network error'));
    } finally {
      syncInFlightRef.current = false;
      if (isMountedRef.current) setIsSyncingNav(false);
    }
  };

  // One-time mount housekeeping & initial market sync
  useEffect(() => {
    isMountedRef.current = true;
    ensureClientIndianHolidaysLoaded().catch(() => {});
    autoClassifyCommoditiesMutation().catch(() => {});
    autoDeduplicateHoldingsMutation().catch(() => {});

    if (investmentsRef.current.length === 0) {
      loadMarketIndices(false);
    }

    return () => {
      isMountedRef.current = false;
    };
  }, [autoClassifyCommoditiesMutation, autoDeduplicateHoldingsMutation, getMarketIndicesAction]);

  // Run initial silent sync once investments load
  useEffect(() => {
    if (!hasInitialSyncRunRef.current && investments.length > 0) {
      hasInitialSyncRunRef.current = true;
      handleSyncLiveMarket(true);
    }
  }, [investments.length]);

  // 35-Second Auto-Sync Interval (uses investmentsRef to avoid stale closures and re-mount churn)
  useEffect(() => {
    if (!isAutoSyncEnabled) return;

    // 35-Second Interval: Strictly optimized for live instruments only
    // - Indian Stocks/ETFs & Benchmark Indices: ONLY during Indian market hours (9:15 AM - 3:30 PM IST, Mon-Fri, excluding live NSE/BSE holidays)
    // - Global Stocks/ETFs: during their respective exchange hours (Mon-Fri, excluding exchange holidays)
    // - Crypto: 24/7 (global market never closes)
    // - Mutual funds / closed markets: NEVER polled every 35s (avoids redundant API spam)
    const timer = setInterval(async () => {
      const mktOpen = isIndianStockMarketOpen().isOpen;

      // 1. Refresh live global benchmark indices on weekdays (Sat/Sun are closed worldwide)
      const utcDay = new Date().getUTCDay();
      if (utcDay !== 0 && utcDay !== 6) {
        loadMarketIndices(false);
      }

      const currentInvestments = investmentsRef.current;
      if (currentInvestments.length === 0) return;

      const hasCrypto = currentInvestments.some((i) => i.assetType === 'crypto' && (i.investedAmount > 0 || (i.units && i.units > 0)));
      const intlStockHoldings = currentInvestments.filter(
        (i) =>
          (i.assetType === 'stocks' || i.assetType === 'gold') &&
          isClientGlobalEquity(i.name, i.ticker, i.isin) &&
          (i.investedAmount > 0 || (i.units && i.units > 0))
      );
      const hasStocks = currentInvestments.some((i) => (i.assetType === 'stocks' || (i.assetType === 'gold' && !/fund/i.test(i.name))) && (i.investedAmount > 0 || (i.units && i.units > 0)));

      if (mktOpen && (hasStocks || hasCrypto)) {
        // Indian market is open: tick stocks, ETFs, gold, and crypto live
        syncLiveMarketPricesAction({ assetTypes: hasCrypto ? ['stocks', 'crypto', 'gold'] : ['stocks', 'gold'], force: false }).catch(() => {});
      } else {
        // Outside Indian hours (including Sat/Sun & Indian holidays): only tick global stocks whose own exchange is currently open (Mon-Fri, non-holiday, within session), plus 24/7 crypto
        let anyIntlMarketOpen = false;
        if (intlStockHoldings.length > 0) {
          const statuses = await Promise.all(
            intlStockHoldings.map((i) =>
              getClientGlobalMarketStatusAndCloseMs(i.ticker || i.name)
                .then((s) => s.isOpen)
                .catch(() => false)
            )
          );
          anyIntlMarketOpen = statuses.some(Boolean);
        }

        if (anyIntlMarketOpen || hasCrypto) {
          const types: string[] = [];
          if (anyIntlMarketOpen) {
            types.push('stocks');
            if (intlStockHoldings.some((i) => i.assetType === 'gold')) types.push('gold');
          }
          if (hasCrypto) types.push('crypto');
          syncLiveMarketPricesAction({ assetTypes: types, force: false }).catch(() => {});
        }
      }
    }, 35000);

    return () => clearInterval(timer);
  }, [isAutoSyncEnabled, syncLiveMarketPricesAction, getMarketIndicesAction]);

  const ASSET_TABS: { label: string; value: 'all' | AssetType }[] = [
    { label: 'All', value: 'all' },
    { label: 'Mutual Funds', value: 'mutual_fund' },
    { label: 'Stocks', value: 'stocks' },
    { label: 'FD & RD', value: 'fd_rd' },
    { label: 'Gold & Silver', value: 'gold' },
    { label: 'Crypto', value: 'crypto' },
    { label: 'PPF & EPF', value: 'ppf_epf' },
    { label: 'Real Estate', value: 'real_estate' },
    { label: 'Other', value: 'other' },
  ];

  return (
    <div className="flex flex-col gap-5 w-full animate-in fade-in duration-150">
      {/* Hero Header */}
      <div className="bg-[#FFE600] p-4 sm:p-6 border-[3px] border-[#121212] shadow-neo relative overflow-hidden">
        <div className="absolute right-4 top-4 opacity-10 font-black text-9xl font-mono select-none hidden md:block">
          பணம்
        </div>

        <div className="relative z-10">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 mb-2 flex-wrap">
                <span className="text-[10px] font-mono font-black uppercase tracking-widest bg-[#121212] text-[#FFE600] px-2 py-0.5">
                  WEALTH & PORTFOLIO ENGINE
                </span>
                <span className="text-[10px] font-black bg-[#00F0FF] text-[#121212] px-2 py-0.5 border border-[#121212] flex items-center gap-1">
                  <Activity size={11} className="text-[#121212]" /> REAL-TIME VALUATION
                </span>
                <button
                  type="button"
                  onClick={togglePrivacyMode}
                  className="p-1 bg-[#121212] text-[#FFE600] hover:bg-[#FFE600] hover:text-[#121212] border border-[#121212] transition-all cursor-pointer"
                  title={isPrivacyMode ? 'Show Balances' : 'Hide Balances'}
                  aria-label={isPrivacyMode ? 'Show Balances' : 'Hide Balances'}
                  aria-pressed={isPrivacyMode}
                >
                  {isPrivacyMode ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
              <h2 className="text-2xl sm:text-3xl font-black uppercase text-[#121212] tracking-tight">
                INVESTMENT TRACKER
              </h2>
              <p className="text-xs font-bold text-neutral-800 mt-0.5">
                {totalHoldings} holdings · {isPrivacyMode ? `${currencySymbol}••••` : formatPrivateAmount(totalCurrentValue, currencySymbol)} real market valuation
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
              <NeoButton
                variant="outline"
                size="md"
                onClick={onOpenImportModal}
                title="Import Holdings (Ctrl+U)"
                className="flex items-center justify-center gap-1.5 bg-white flex-1 sm:flex-initial"
              >
                <UploadCloud size={16} strokeWidth={2.5} />
                <span>Import</span>
                <span className="hidden xl:inline text-[9px] font-mono px-1 py-0.2 bg-neutral-100 border border-neutral-300 text-neutral-600 rounded-none font-bold">
                  Ctrl+U
                </span>
              </NeoButton>
              <NeoButton
                variant="dark"
                size="md"
                onClick={() => onOpenAddModal()}
                title="Add Investment (I)"
                className="flex items-center justify-center gap-1.5 flex-1 sm:flex-initial"
              >
                <Plus size={16} strokeWidth={3} className="text-[#05DF72]" />
                <span>+ Add</span>
                <span className="hidden xl:inline text-[9px] font-mono px-1 py-0.2 bg-neutral-800 border border-neutral-700 text-neutral-300 rounded-none font-bold">
                  I
                </span>
              </NeoButton>
            </div>
          </div>
        </div>
      </div>

      {/* Live Market Real-Time Movement Bar */}
      <div className="bg-[#121212] text-white p-3 border-[3px] border-[#121212] shadow-neo flex flex-col md:flex-row items-start md:items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 flex-1 min-w-0 w-full">
          <div className="flex items-center gap-1.5 px-2.5 py-1 bg-[#05DF72]/20 border border-[#05DF72] text-[#05DF72] text-[11px] font-mono font-black uppercase shrink-0">
            <span aria-hidden="true" className="w-2 h-2 rounded-full bg-[#05DF72] animate-ping inline-block" />
            <span>LIVE MARKET</span>
          </div>

          {/* Real-time global & Indian benchmark indices */}
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar touch-scroll overscroll-x-contain flex-1 min-w-0 py-0.5">
            {marketIndices.map((idx) => (
              <div key={idx.symbol} className="flex items-center gap-1.5 bg-neutral-900 border border-neutral-700 px-2 sm:px-2.5 py-1 text-xs font-mono shrink-0">
                {idx.country && (
                  <span className="text-[10px] font-black px-1 py-0.2 bg-neutral-800 text-neutral-300 border border-neutral-700">
                    {idx.country}
                  </span>
                )}
                <span className="font-bold text-neutral-400">{idx.name}:</span>
                <span className="font-black text-white">
                  {idx.price.toLocaleString(idx.country === 'IN' ? 'en-IN' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
                <span className={`text-[10px] font-black flex items-center ${idx.isPositive ? 'text-[#05DF72]' : 'text-[#FF4343]'}`}>
                  {idx.change > 0 ? '+' : ''}{idx.change.toFixed(2)} ({idx.changePercent > 0 ? '+' : ''}{idx.changePercent.toFixed(2)}%)
                </span>
              </div>
            ))}
          </div>

          {marketIndices.length === 0 && (
            <div className="text-neutral-400 text-xs font-mono shrink-0">
              {hasFetchedIndicesOnce
                ? (new Date().getUTCDay() === 0 || new Date().getUTCDay() === 6 ? 'Markets closed (Weekend)' : 'Benchmark indices unavailable')
                : 'Connecting to live market...'}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between sm:justify-end gap-2 text-xs font-mono w-full md:w-auto shrink-0">
          {lastSyncedAt && (
            <span className="text-[10px] text-neutral-400">
              Synced: {lastSyncedAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setIsAutoSyncEnabled(!isAutoSyncEnabled)}
              aria-pressed={isAutoSyncEnabled}
              aria-label="Toggle real-time auto sync every 35 seconds"
              className={`px-2 py-0.5 text-[10px] font-black uppercase border transition-all cursor-pointer ${isAutoSyncEnabled
                  ? 'bg-[#05DF72] text-[#121212] border-[#05DF72]'
                  : 'bg-neutral-800 text-neutral-400 border-neutral-700'
                }`}
              title="Toggle real-time auto sync every 35 seconds"
            >
              Auto: {isAutoSyncEnabled ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              onClick={() => handleSyncLiveMarket(false)}
              disabled={isSyncingNav}
              aria-label="Fetch real-time quotes for all stocks and mutual funds"
              className="px-2.5 py-1 bg-[#FFE600] hover:bg-[#FFD700] text-[#121212] font-black text-[11px] uppercase border border-[#121212] flex items-center gap-1 cursor-pointer disabled:opacity-50 shrink-0"
              title="Fetch real-time quotes for all stocks and mutual funds"
            >
              <RefreshCw size={12} strokeWidth={3} className={isSyncingNav ? 'animate-spin' : ''} />
              <span>{isSyncingNav ? 'Syncing...' : 'Live Sync'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* KPI Cards Grid - 2x2 on Mobile, 4 on Desktop */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 sm:gap-3">
        <div className="p-2.5 sm:p-4 bg-white border-[3px] border-[#121212] shadow-neo flex flex-col gap-1 hover:translate-x-[-1px] hover:translate-y-[-1px] hover:shadow-neo-lg transition-all">
          <div className="flex items-center justify-between">
            <span className="text-[9px] sm:text-[10px] font-black uppercase text-neutral-500 flex items-center gap-1 truncate">
              <span className="text-xs font-black">{currencySymbol}</span> VALUE
            </span>
            <button
              type="button"
              onClick={togglePrivacyMode}
              title={isPrivacyMode ? 'Show Balances' : 'Hide Balances'}
              className="p-0.5 hover:bg-neutral-100 border border-transparent hover:border-[#121212] transition-colors cursor-pointer"
              aria-label={isPrivacyMode ? 'Show Balances' : 'Hide Balances'}
              data-testid="privacy-toggle-investments"
            >
              {isPrivacyMode ? <EyeOff size={13} className="text-neutral-500" /> : <Eye size={13} className="text-neutral-500" />}
            </button>
          </div>
          <span
            data-testid="portfolio-value"
            className="text-base min-[400px]:text-lg sm:text-2xl font-mono font-black text-[#121212] truncate"
          >
            {isPrivacyMode ? '••••••' : formatPrivateAmount(totalCurrentValue, currencySymbol)}
          </span>
          <span className="text-[9px] sm:text-[10px] font-bold text-neutral-500 truncate">{totalHoldings} holdings</span>
        </div>

        <div className="p-2.5 sm:p-4 bg-white border-[3px] border-[#121212] shadow-neo flex flex-col gap-1 hover:translate-x-[-1px] hover:translate-y-[-1px] hover:shadow-neo-lg transition-all">
          <span className="text-[9px] sm:text-[10px] font-black uppercase text-neutral-500 flex items-center gap-1 truncate">
            <Target size={12} /> INVESTED
          </span>
          <span
            data-testid="portfolio-invested"
            className="text-base min-[400px]:text-lg sm:text-2xl font-mono font-black text-[#121212] truncate"
          >
            {isPrivacyMode ? '••••••' : formatPrivateAmount(totalInvested, currencySymbol)}
          </span>
          <span className="text-[9px] sm:text-[10px] font-bold text-neutral-500 truncate">Principal basis</span>
        </div>

        <div className="p-2.5 sm:p-4 bg-white border-[3px] border-[#121212] shadow-neo flex flex-col gap-1 hover:translate-x-[-1px] hover:translate-y-[-1px] hover:shadow-neo-lg transition-all">
          <span className="text-[9px] sm:text-[10px] font-black uppercase text-neutral-500 flex items-center gap-1 truncate">
            {isPositiveReturns ? <TrendingUp size={12} className="text-[#05DF72]" /> : <TrendingDown size={12} className="text-[#FF4343]" />} RETURNS
          </span>
          <div className="flex items-baseline gap-1 sm:gap-2 flex-wrap">
            <span
              data-testid="portfolio-returns"
              className={`text-base min-[400px]:text-lg sm:text-2xl font-mono font-black truncate ${isPositiveReturns ? 'text-[#05DF72]' : 'text-[#FF4343]'}`}
            >
              {isPositiveReturns ? '+' : ''}
              {isPrivacyMode ? '••••' : formatPrivateAmount(totalReturns, currencySymbol)}
            </span>
            <span
              data-testid="portfolio-gain-percent"
              className={`text-[9px] sm:text-[10px] font-mono font-black px-1 sm:px-1.5 py-0.5 border border-[#121212] shrink-0 ${isPositiveReturns ? 'bg-[#05DF72] text-[#121212]' : 'bg-[#FF4343] text-white'
              }`}
            >
              {isPositiveReturns ? '+' : ''}{portfolioGainPercent}%
            </span>
          </div>
          <span className="text-[9px] sm:text-[10px] font-bold text-neutral-500 truncate">Unrealized growth</span>
        </div>

        <div
          data-testid="top-performer-kpi"
          className="p-2.5 sm:p-4 bg-white border-[3px] border-[#121212] shadow-neo flex flex-col gap-1 hover:translate-x-[-1px] hover:translate-y-[-1px] hover:shadow-neo-lg transition-all min-w-0"
        >
          <span className="text-[9px] sm:text-[10px] font-black uppercase text-neutral-500 flex items-center gap-1 truncate">
            <Award size={12} className="text-[#FFE600] fill-[#FFE600] shrink-0" /> TOP PERFORMER (1D)
          </span>
          {topPerformerOfDay ? (
            <>
              <div className="flex items-baseline gap-1 sm:gap-2 flex-wrap">
                <span
                  data-testid="top-performer-pct"
                  className={`text-base min-[400px]:text-lg sm:text-2xl font-mono font-black truncate ${
                    topPerformerOfDay.dayChangePct >= 0 ? 'text-[#05DF72]' : 'text-[#FF4343]'
                  }`}
                >
                  {topPerformerOfDay.dayChangePct >= 0 ? '+' : ''}{topPerformerOfDay.dayChangePct}%
                </span>
                <span
                  data-testid="top-performer-amt"
                  className={`text-[9px] sm:text-[10px] font-mono font-black px-1 sm:px-1.5 py-0.5 border border-[#121212] shrink-0 ${
                    topPerformerOfDay.dayChangeAmt >= 0 ? 'bg-[#05DF72] text-[#121212]' : 'bg-[#FF4343] text-white'
                  }`}
                >
                  {topPerformerOfDay.dayChangeAmt >= 0 ? '+' : ''}
                  {isPrivacyMode ? '••••' : formatPrivateAmount(topPerformerOfDay.dayChangeAmt, currencySymbol)}
                </span>
              </div>
              <span
                data-testid="top-performer-name"
                title={topPerformerOfDay.name}
                className="text-[9px] sm:text-[10px] font-bold text-neutral-700 truncate"
              >
                {topPerformerOfDay.name}
              </span>
            </>
          ) : (
            <>
              <span className="text-base min-[400px]:text-lg sm:text-2xl font-mono font-black text-neutral-400">
                —
              </span>
              <span className="text-[9px] sm:text-[10px] font-bold text-neutral-500 truncate">
                {investments.length > 0 ? 'Syncing daily prices...' : 'Add holdings to track'}
              </span>
            </>
          )}
        </div>
      </div>

      {/* Charts Row */}
      {portfolioSummary && portfolioSummary.assetBreakdown && portfolioSummary.assetBreakdown.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <AllocationChart
            assetBreakdown={portfolioSummary.assetBreakdown}
            currencySymbol={currencySymbol}
            totalHoldingsCount={totalHoldings}
            totalCurrentValue={totalCurrentValue}
          />
          {investments.length > 0 && (
            <PortfolioTrendChart
              investments={investments}
              portfolioSummary={portfolioSummary}
              currencySymbol={currencySymbol}
            />
          )}
        </div>
      )}

      {investments.length > 2 && (
        <ReturnsChart investments={investments} />
      )}

      {/* Controls Bar */}
      <div className="bg-white border-[3px] border-[#121212] shadow-neo p-3 sm:p-4 flex flex-col gap-3">
        {/* Top Tier: Search, Sort, Broker on Left; Holdings Count & Sync on Right */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 flex-wrap flex-1 min-w-0">
            {/* Search */}
            <div className="relative w-full sm:w-60">
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
              <input
                type="text"
                aria-label="Search holdings"
                placeholder="Search holdings..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-8 pr-3 py-1.5 text-xs font-bold bg-white border border-[#121212] w-full focus:outline-none focus:ring-1 focus:ring-[#121212]"
              />
            </div>

            {/* Sort */}
            <select
              aria-label="Sort holdings"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              className="px-2.5 py-1.5 text-xs font-black bg-white border border-[#121212] cursor-pointer flex-1 sm:flex-initial"
            >
              <option value="value">Sort by Value</option>
              <option value="returns">Sort by Returns</option>
              <option value="gainPercent">Sort by Gain %</option>
              <option value="name">Sort by Name</option>
            </select>

            {/* Broker Filter */}
            {availableBrokers.length > 0 && (
              <div className="flex items-center gap-1.5 flex-1 sm:flex-initial flex-wrap">
                <div className="flex items-center gap-1 flex-1 sm:flex-initial">
                  <Building2 size={13} className="text-neutral-500 hidden sm:inline shrink-0" />
                  <select
                    aria-label="Filter by broker"
                    value={selectedBrokerFilter}
                    onChange={(e) => setSelectedBrokerFilter(e.target.value)}
                    className="px-2.5 py-1.5 text-xs font-black bg-[#FFE600] border border-[#121212] cursor-pointer text-[#121212] w-full sm:w-auto"
                  >
                    <option value="all">All Brokers ({availableBrokers.length})</option>
                    {availableBrokers.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </div>

                {selectedBrokerFilter !== 'all' && onBatchUpdateBroker && (
                  <button
                    type="button"
                    onClick={() => {
                      setNewBrokerTarget(selectedBrokerFilter === 'ICICI Direct' ? 'Groww' : '');
                      setIsReassignModalOpen(true);
                    }}
                    className="px-2 py-1 bg-white hover:bg-neutral-100 text-[#121212] border border-[#121212] text-[10px] font-black uppercase flex items-center gap-1 shadow-neo-sm cursor-pointer whitespace-nowrap"
                    title={`Change broker for all holdings tagged as "${selectedBrokerFilter}"`}
                  >
                    <Edit3 size={11} />
                    <span>Change Broker</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Right side: Holdings Count */}
          <div className="flex items-center justify-between sm:justify-end gap-2 shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-neutral-100">
            <span className="text-[11px] font-mono font-black px-2.5 py-1 bg-neutral-100 border border-neutral-300 text-neutral-800 whitespace-nowrap">
              {filteredInvestments.length} {filteredInvestments.length === 1 ? 'holding' : 'holdings'}
            </span>
          </div>
        </div>

        {/* Bottom Tier: Filter Tabs cleanly spanning full width */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar touch-scroll pt-2 border-t border-neutral-200 w-full">
          {ASSET_TABS.map((tab) => {
            const count = tab.value === 'all'
              ? investments.length
              : investments.filter((i) => i.assetType === tab.value).length;
            return (
              <button
                key={tab.value}
                type="button"
                aria-pressed={selectedFilter === tab.value}
                onClick={() => setSelectedFilter(tab.value)}
                className={`px-3 py-1.5 text-[11px] font-black uppercase border transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5 shrink-0 ${selectedFilter === tab.value
                    ? 'bg-[#121212] text-white border-[#121212] shadow-neo-sm'
                    : 'bg-white text-neutral-700 border-neutral-300 hover:border-[#121212]'
                  }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono font-bold ${selectedFilter === tab.value
                      ? 'bg-[#FFE600] text-[#121212]'
                      : 'bg-neutral-100 text-neutral-600'
                    }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Holdings List */}
      {filteredInvestments.length === 0 ? (
        <div className="bg-white border-[3px] border-[#121212] shadow-neo p-12 text-center flex flex-col items-center gap-4">
          <div className="w-20 h-20 bg-[#FFE600] border-[3px] border-[#121212] shadow-neo flex items-center justify-center font-black">
            <Target size={36} />
          </div>
          <div>
            <h3 className="text-xl font-black uppercase text-[#121212]">
              {investments.length > 0 ? 'No Matches Found' : 'No Investments Yet'}
            </h3>
            <p className="text-xs font-semibold text-neutral-600 mt-1 max-w-md">
              {investments.length > 0
                ? 'Try clearing or changing your search, asset tab, or broker filter.'
                : 'Import your CAMS/KFintech CAS (PDF), Zerodha/Groww statement (Excel), or add assets manually!'}
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-2.5 mt-2">
            <NeoButton variant="outline" size="md" onClick={onOpenImportModal} className="flex items-center gap-1.5 bg-white">
              <UploadCloud size={16} strokeWidth={2.5} />
              <span>Import Statement</span>
            </NeoButton>
            <NeoButton variant="dark" size="md" onClick={() => onOpenAddModal()}>
              <Plus size={16} strokeWidth={3} className="text-[#05DF72]" />
              <span>Add Asset</span>
            </NeoButton>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filteredInvestments.map((inv) => (
            <InvestmentCard
              key={inv._id}
              inv={inv}
              currencySymbol={currencySymbol}
              onEdit={onEdit}
              onDelete={onDelete}
              onQuickUpdateValue={onQuickUpdateValue}
              onTopUp={onTopUp}
            />
          ))}
        </div>
      )}

      {/* Reassign Broker Modal */}
      {isReassignModalOpen && onBatchUpdateBroker && (
        <NeoModal
          isOpen={isReassignModalOpen}
          onClose={() => setIsReassignModalOpen(false)}
          title={`Change Broker: "${selectedBrokerFilter}"`}
        >
          <div className="flex flex-col gap-3 p-1">
            <p className="text-xs text-neutral-600 font-semibold">
              Select or type the correct broker name to apply to all holdings currently tagged as{' '}
              <span className="font-black text-[#121212]">"{selectedBrokerFilter}"</span>:
            </p>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="reassign-broker-input" className="text-[11px] font-black uppercase text-neutral-700">
                Correct Broker Name
              </label>
              <input
                id="reassign-broker-input"
                type="text"
                value={newBrokerTarget}
                onChange={(e) => setNewBrokerTarget(e.target.value)}
                placeholder="e.g. Groww, Zerodha, Angel One, Others..."
                className="neo-input py-2 px-3 text-xs font-bold bg-white"
                autoFocus
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[10px] font-black uppercase text-neutral-400">Presets:</span>
              {['Groww', 'Zerodha', 'Angel One', 'Upstox', 'Dhan', 'HDFC Sky', 'Others', 'None'].map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={() => setNewBrokerTarget(b === 'None' ? '' : b)}
                  className={`px-2.5 py-1 text-[11px] border transition-all cursor-pointer ${
                    newBrokerTarget.toLowerCase() === b.toLowerCase() || (b === 'None' && !newBrokerTarget)
                      ? 'bg-[#FFE600] text-[#121212] border-[#121212] font-black shadow-neo-sm'
                      : 'bg-white text-neutral-700 border-neutral-300 hover:border-neutral-500 font-bold'
                  }`}
                >
                  {b}
                </button>
              ))}
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-neutral-200 mt-2">
              <NeoButton
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setIsReassignModalOpen(false)}
              >
                Cancel
              </NeoButton>
              <NeoButton
                type="button"
                variant="secondary"
                size="sm"
                disabled={isReassigning}
                onClick={async () => {
                  try {
                    setIsReassigning(true);
                    await onBatchUpdateBroker(selectedBrokerFilter, newBrokerTarget);
                    setSelectedBrokerFilter(newBrokerTarget || 'all');
                    setIsReassignModalOpen(false);
                  } finally {
                    setIsReassigning(false);
                  }
                }}
              >
                {isReassigning ? 'Updating...' : `Apply to All (${brokerMatchingCount})`}
              </NeoButton>
            </div>
          </div>
        </NeoModal>
      )}
    </div>
  );
};
