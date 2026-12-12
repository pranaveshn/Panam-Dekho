import { query, mutation, action, internalQuery, internalMutation, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";

export const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

export const STANDARD_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_USER_AGENT,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-Ch-Ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  "Sec-Ch-Ua-Mobile": "?0",
  "Sec-Ch-Ua-Platform": '"Windows"',
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-site",
  "Referer": "https://finance.yahoo.com/",
  "Origin": "https://finance.yahoo.com",
};

export const AMFI_CLEAN_HEADERS: Record<string, string> = {
  "User-Agent": DESKTOP_USER_AGENT,
  "Accept": "text/plain, application/json, */*",
  "Accept-Language": "en-US,en;q=0.9",
};


/**
 * Sleep with randomized jitter (default 250ms - 500ms) to avoid back-to-back rapid bursts
 * and simulate natural browser interactions to prevent rate limiting / IP bans.
 */
export async function sleepWithJitter(minMs: number = 250, maxMs: number = 500): Promise<void> {
  const duration = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, duration));
}

interface YahooSession {
  cookie: string;
  crumb: string;
  expiresAt: number;
}
let cachedYahooSession: YahooSession | null = null;

export async function getYahooSession(): Promise<{ cookie: string; crumb: string } | null> {
  const now = Date.now();
  if (cachedYahooSession && cachedYahooSession.expiresAt > now) {
    return { cookie: cachedYahooSession.cookie, crumb: cachedYahooSession.crumb };
  }

  try {
    const cookieRes = await fetch("https://fc.yahoo.com", {
      headers: STANDARD_HEADERS,
      signal: AbortSignal.timeout(4000),
    });
    const setCookie = cookieRes.headers.get("set-cookie");
    if (!setCookie) return null;

    const crumbRes = await fetch("https://query2.finance.yahoo.com/v1/test/getcrumb", {
      headers: { ...STANDARD_HEADERS, cookie: setCookie },
      signal: AbortSignal.timeout(4000),
    });
    if (!crumbRes.ok) return null;
    const crumb = (await crumbRes.text()).trim();
    if (!crumb) return null;

    cachedYahooSession = {
      cookie: setCookie,
      crumb,
      expiresAt: now + 30 * 60 * 1000,
    };
    return { cookie: setCookie, crumb };
  } catch (e) {
    console.warn("[YahooSession] Failed to establish browser session:", e);
    return null;
  }
}

export interface YahooBatchQuote {
  symbol: string;
  price: number;
  prevClose?: number;
  change?: number;
  changePercent?: number;
  currency?: string;
  shortName?: string;
}

export function extractYahooChartMeta(meta: any): {
  price: number;
  prevClose?: number;
  change?: number;
  changePercent?: number;
  currency?: string;
  shortName?: string;
} | null {
  if (!meta || typeof meta.regularMarketPrice !== "number" || meta.regularMarketPrice <= 0) {
    return null;
  }
  const price = meta.regularMarketPrice;
  const explicitChange =
    typeof meta.regularMarketChange === "number" && Number.isFinite(meta.regularMarketChange)
      ? meta.regularMarketChange
      : typeof meta.fulldayChange === "number" && Number.isFinite(meta.fulldayChange)
        ? meta.fulldayChange
        : undefined;
  const rawPrev = meta.regularMarketPreviousClose ?? meta.previousClose ?? meta.chartPreviousClose;
  const prevClose =
    explicitChange !== undefined
      ? price - explicitChange
      : typeof rawPrev === "number" && Number.isFinite(rawPrev) && rawPrev > 0
        ? rawPrev
        : undefined;
  const change =
    explicitChange !== undefined
      ? explicitChange
      : typeof prevClose === "number" && prevClose > 0
        ? price - prevClose
        : undefined;
  const explicitPct =
    typeof meta.regularMarketChangePercent === "number" && Number.isFinite(meta.regularMarketChangePercent)
      ? meta.regularMarketChangePercent
      : typeof meta.fulldayChangePercent === "number" && Number.isFinite(meta.fulldayChangePercent)
        ? meta.fulldayChangePercent
        : undefined;
  const changePercent =
    explicitPct !== undefined
      ? explicitPct
      : typeof change === "number" && typeof prevClose === "number" && prevClose > 0
        ? (change / prevClose) * 100
        : undefined;

  return {
    price,
    prevClose: typeof prevClose === "number" && prevClose > 0 ? prevClose : undefined,
    change,
    changePercent,
    currency: typeof meta.currency === "string" ? meta.currency : undefined,
    shortName: typeof meta.shortName === "string" ? meta.shortName : undefined,
  };
}

/**
 * Batch Tickers: Calls multiple tickers all at once in comma-separated queries
 * inside a single connection instead of looping individual hits.
 */
export async function fetchBatchYahooQuotes(
  symbols: string[],
  options?: { convertToInr?: boolean }
): Promise<Map<string, YahooBatchQuote>> {
  const convertToInr = options?.convertToInr !== false;
  const resultMap = new Map<string, YahooBatchQuote>();
  if (!symbols || symbols.length === 0) return resultMap;

  const uniqueSymbols = Array.from(new Set(symbols.map((s) => s.trim().toUpperCase()))).filter(Boolean);
  if (uniqueSymbols.length === 0) return resultMap;

  const CHUNK_SIZE = 25;
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueSymbols.length; i += CHUNK_SIZE) {
    chunks.push(uniqueSymbols.slice(i, i + CHUNK_SIZE));
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (i > 0) {
      await sleepWithJitter(250, 500);
    }

    try {
      const session = await getYahooSession();
      if (session) {
        const symbolsParam = encodeURIComponent(chunk.join(","));
        const url = `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${symbolsParam}&crumb=${encodeURIComponent(session.crumb)}`;
        const res = await fetch(url, {
          headers: { ...STANDARD_HEADERS, cookie: session.cookie },
          signal: AbortSignal.timeout(6000),
        });

        if (res.ok) {
          const data: any = await res.json();
          const list = data?.quoteResponse?.result || [];
          for (const item of list) {
            if (item.symbol && typeof item.regularMarketPrice === "number" && item.regularMarketPrice > 0) {
              const prevClose = item.regularMarketPreviousClose;
              const change =
                typeof item.regularMarketChange === "number" && Number.isFinite(item.regularMarketChange)
                  ? item.regularMarketChange
                  : typeof prevClose === "number" && prevClose > 0
                    ? item.regularMarketPrice - prevClose
                    : undefined;
              const changePercent =
                typeof item.regularMarketChangePercent === "number" && Number.isFinite(item.regularMarketChangePercent)
                  ? item.regularMarketChangePercent
                  : typeof change === "number" && typeof prevClose === "number" && prevClose > 0
                    ? (change / prevClose) * 100
                    : undefined;
              resultMap.set(item.symbol.toUpperCase(), {
                symbol: item.symbol.toUpperCase(),
                price: item.regularMarketPrice,
                prevClose,
                change,
                changePercent,
                currency: item.currency,
                shortName: item.shortName,
              });
            }
          }
        }
      }
    } catch (err) {
      console.warn("[YahooBatchQuote] Batch fetch chunk failed:", err);
    }

    // High-resilience fallback: If session was missing or symbols in chunk weren't resolved,
    // fetch missing symbols in throttled sub-batches using the public chart endpoint (zero crumb/cookie needed)
    const missingSymbols = chunk.filter((s) => !resultMap.has(s.toUpperCase()));
    if (missingSymbols.length > 0) {
      const SUB_BATCH = 6;
      for (let m = 0; m < missingSymbols.length; m += SUB_BATCH) {
        if (m > 0) await sleepWithJitter(80, 150);
        const sub = missingSymbols.slice(m, m + SUB_BATCH);
        await Promise.all(
          sub.map(async (sym) => {
            try {
              let chartRes = await fetch(
                `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`,
                { headers: { "User-Agent": DESKTOP_USER_AGENT, "Accept": "application/json" }, signal: AbortSignal.timeout(4500) }
              );
              if (!chartRes.ok) {
                chartRes = await fetch(
                  `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`,
                  { headers: { "User-Agent": DESKTOP_USER_AGENT, "Accept": "application/json" }, signal: AbortSignal.timeout(4500) }
                );
              }
              if (!chartRes.ok) {
                chartRes = await fetch(
                  `https://query3.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`,
                  { headers: { "User-Agent": DESKTOP_USER_AGENT, "Accept": "application/json" }, signal: AbortSignal.timeout(4500) }
                );
              }
              if (chartRes.ok) {
                const data: any = await chartRes.json();
                const parsed = extractYahooChartMeta(data?.chart?.result?.[0]?.meta);
                if (parsed) {
                  resultMap.set(sym.toUpperCase(), {
                    symbol: sym.toUpperCase(),
                    price: parsed.price,
                    prevClose: parsed.prevClose,
                    change: parsed.change,
                    changePercent: parsed.changePercent,
                    currency: parsed.currency,
                    shortName: parsed.shortName || sym,
                  });
                }
              }
            } catch {}
          })
        );
      }
    }
  }

  // Normalize any non-INR quote currency (USD, EUR, GBP, GBp, JPY, HKD, etc.) to live INR when requested
  if (convertToInr) {
    for (const [sym, q] of resultMap.entries()) {
      if (q.currency && q.currency !== "INR") {
        const fx = await fetchLiveFxRateToInr(q.currency);
        if (fx && fx > 0) {
          q.price = Math.round(q.price * fx * 100) / 100;
          if (typeof q.prevClose === "number") {
            q.prevClose = Math.round(q.prevClose * fx * 100) / 100;
          }
          if (typeof q.change === "number") {
            q.change = Math.round(q.change * fx * 100) / 100;
          }
          q.currency = "INR";
          resultMap.set(sym, q);
        }
      }
    }
  }

  return resultMap;
}

// Universal dynamic commodity and precious metal matcher from name or ticker symbols (Gold, Silver, DigiGold, SGB, Bullion)
const COMMODITY_TICKER_NAME_REGEX =
  /(?:gold(?!man)|silver|silve|sgb|sovereign.*gold|bullion|digi(?:tal)?\s*(?:gold|silver|metal)|precious\s*metal)/i;

function resolveCommoditySubtype(name: string): string {
  const lower = name.toLowerCase();
  const isSilver = /silver|silve/i.test(lower);
  const isSgb = /sgb|sovereign/i.test(lower);
  const isDigiGold = /digi(?:tal)?\s*(?:gold|silver|metal)/i.test(lower);
  const isFund = /fund|fof|mutual\s*fund|\bamc\b/i.test(lower);

  if (isSgb) return "Sovereign Gold Bond (SGB)";
  if (isDigiGold) return isSilver ? "Digital Silver" : "Digital Gold";
  if (isSilver) return isFund ? "Silver Fund" : "Silver ETF";
  if (isFund) return "Gold Fund";
  return "Gold ETF";
}

export function extractStockIsin(text?: string): string | undefined {
  if (!text) return undefined;
  const m = text.match(/\b(INE[A-Z0-9]{9})\b/i);
  return m ? m[1].toUpperCase() : undefined;
}

export function extractSecurityIsin(text?: string): string | undefined {
  if (!text) return undefined;
  const m = text.match(/\b(IN[A-Z0-9]{10})\b/i);
  return m ? m[1].toUpperCase() : undefined;
}

function extractFolio(text?: string): string | null {
  if (!text) return null;
  const m = text.match(/(?:folio|foliono|folio\s*no|acct|account)\s*[:#\-]?\s*([a-z0-9/_-]+)/i);
  return m ? m[1].toLowerCase().replace(/[^a-z0-9]/g, "") : null;
}

function normalizeAssetKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[-_/\\]/g, " ")
    .replace(/\s*(direct|regular|growth|idcw|dividend|plan|option)\b/gi, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function getHoldingDedupeKey(name: string, notes?: string, isin?: string, schemeCode?: number): string {
  if (isin) return `isin_${isin.toUpperCase()}`;
  const extractedIsin = extractSecurityIsin(notes) || extractSecurityIsin(name);
  if (extractedIsin) return `isin_${extractedIsin}`;
  if (schemeCode && schemeCode > 0) return `scheme_${schemeCode}`;
  const folio = extractFolio(notes) || extractFolio(name);
  const nameKey = normalizeAssetKey(name) || name.trim().toLowerCase();
  return folio ? `${nameKey}_f_${folio}` : `n_${nameKey}`;
}

function areHoldingsEquivalent(
  a: { name: string; notes?: string; isin?: string; schemeCode?: number; assetType?: string },
  b: { name: string; notes?: string; isin?: string; schemeCode?: number; assetType?: string }
): boolean {
  // Prevent collision across different asset types (e.g. Stock vs Mutual Fund)
  if (a.assetType && b.assetType && a.assetType !== b.assetType) {
    return false;
  }

  // If both holdings explicitly specify different folio numbers, never merge them
  const aFolio = extractFolio(a.notes) || extractFolio(a.name);
  const bFolio = extractFolio(b.notes) || extractFolio(b.name);
  if (aFolio && bFolio && aFolio !== bFolio) {
    return false;
  }

  // 1. ISIN equivalence: unique primary mapping key across Indian NSE/BSE stocks & mutual funds (per folio)
  const aIsin = a.isin || extractSecurityIsin(a.notes) || extractSecurityIsin(a.name);
  const bIsin = b.isin || extractSecurityIsin(b.notes) || extractSecurityIsin(b.name);
  if (aIsin && bIsin) {
    return aIsin === bIsin;
  }

  // 2. AMFI Scheme Code equivalence: unique primary key for Indian mutual funds (per folio)
  if (a.schemeCode && b.schemeCode && a.schemeCode > 0 && b.schemeCode > 0) {
    return a.schemeCode === b.schemeCode;
  }

  const aRaw = a.name.trim().toLowerCase();
  const bRaw = b.name.trim().toLowerCase();
  const aKey = normalizeAssetKey(a.name);
  const bKey = normalizeAssetKey(b.name);

  // Scheme/Asset Name MUST match (preventing different schemes under same AMC/Folio from colliding)
  const nameMatches =
    aRaw === bRaw ||
    (aKey.length >= 4 && bKey.length >= 4 && aKey === bKey);

  if (!nameMatches) return false;

  return true;
}

export const list = query({
  args: {
    assetType: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];

    let investments = await ctx.db
      .query("investments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .order("desc")
      .collect();

    // Cleanly normalize all user investments without dropping distinct holdings
    const uniqueInvestments = investments;

    // Dynamically classify commodity holdings (gold / silver) by name/ticker patterns
    const normalized = uniqueInvestments.map((inv) => {
      let assetType = inv.assetType;
      let subType = inv.subType;

      if (
        (assetType === "other" || assetType === "mutual_fund") &&
        (COMMODITY_TICKER_NAME_REGEX.test(inv.name || "") || COMMODITY_TICKER_NAME_REGEX.test(inv.subType || ""))
      ) {
        assetType = "gold";
        if (!subType || /^(other|other asset|equity mutual fund)$/i.test(subType.trim())) {
          subType = resolveCommoditySubtype(inv.name);
        }
      }

      return {
        ...inv,
        assetType,
        subType,
      };
    });

    let filtered = normalized;
    if (args.assetType && args.assetType !== "all") {
      filtered = normalized.filter((inv) => inv.assetType === args.assetType);
    }

    return filtered.map((inv) => {
      const returnsAmount = inv.currentValue - inv.investedAmount;
      const returnsPercent =
        inv.investedAmount > 0
          ? Number(((returnsAmount / inv.investedAmount) * 100).toFixed(2))
          : 0;

      const isMf = inv.assetType === "mutual_fund";
      const derivedCurrentPrice =
        inv.currentPrice && inv.currentPrice > 0
          ? inv.currentPrice
          : inv.units && inv.units > 0 && inv.currentValue > 0
            ? isMf
              ? Math.round((inv.currentValue / inv.units) * 10000) / 10000
              : Math.round((inv.currentValue / inv.units) * 100) / 100
            : undefined;

      const derivedBuyPrice =
        inv.buyPrice && inv.buyPrice > 0
          ? inv.buyPrice
          : inv.units && inv.units > 0 && inv.investedAmount > 0
            ? isMf
              ? Math.round((inv.investedAmount / inv.units) * 10000) / 10000
              : Math.round((inv.investedAmount / inv.units) * 100) / 100
            : undefined;

      const NON_MARKET_TYPES = new Set(["fd_rd", "ppf_epf", "real_estate"]);
      let dayChangeAmount: number | undefined;
      let dayChangePercent: number | undefined;
      if (
        !NON_MARKET_TYPES.has(inv.assetType) &&
        !inv.manualPrice &&
        derivedCurrentPrice &&
        derivedCurrentPrice > 0 &&
        inv.prevClose &&
        inv.prevClose > 0 &&
        Number.isFinite(derivedCurrentPrice) &&
        Number.isFinite(inv.prevClose)
      ) {
        const ratio = derivedCurrentPrice / inv.prevClose;
        if (ratio >= 0.2 && ratio <= 5.0) {
          dayChangePercent = Number((((derivedCurrentPrice - inv.prevClose) / inv.prevClose) * 100).toFixed(2));
          if (inv.units && inv.units > 0) {
            dayChangeAmount = Math.round((derivedCurrentPrice - inv.prevClose) * inv.units * 100) / 100;
          } else if (inv.currentValue > 0) {
            dayChangeAmount = Math.round(inv.currentValue * (1 - inv.prevClose / derivedCurrentPrice) * 100) / 100;
          }
        }
      }

      return {
        ...inv,
        currentPrice: derivedCurrentPrice,
        buyPrice: derivedBuyPrice,
        returnsAmount,
        returnsPercent,
        isPositive: returnsAmount >= 0,
        dayChangeAmount,
        dayChangePercent,
      };
    });
  },
});

export const getPortfolioSummary = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;

    const investments = await ctx.db
      .query("investments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .order("desc")
      .collect();

    const uniqueInvestments = investments;

    let totalInvested = 0;
    let totalCurrentValue = 0;
    let totalMonthlySip = 0;

    const assetAllocationMap: Record<string, { invested: number; current: number; count: number }> = {};

    for (const rawInv of uniqueInvestments) {
      let assetType = rawInv.assetType;
      if (
        (assetType === "other" || assetType === "mutual_fund") &&
        (COMMODITY_TICKER_NAME_REGEX.test(rawInv.name || "") || COMMODITY_TICKER_NAME_REGEX.test(rawInv.subType || ""))
      ) {
        assetType = "gold";
      }

      const invAmt = typeof rawInv.investedAmount === "number" && !isNaN(rawInv.investedAmount) ? Math.max(0, rawInv.investedAmount) : 0;
      const curVal = typeof rawInv.currentValue === "number" && !isNaN(rawInv.currentValue) ? Math.max(0, rawInv.currentValue) : 0;
      const sip = typeof rawInv.sipAmount === "number" && !isNaN(rawInv.sipAmount) ? Math.max(0, rawInv.sipAmount) : 0;

      totalInvested += invAmt;
      totalCurrentValue += curVal;
      totalMonthlySip += sip;

      if (!assetAllocationMap[assetType]) {
        assetAllocationMap[assetType] = { invested: 0, current: 0, count: 0 };
      }
      assetAllocationMap[assetType].invested += invAmt;
      assetAllocationMap[assetType].current += curVal;
      assetAllocationMap[assetType].count += 1;
    }

    totalInvested = Math.round(totalInvested * 100) / 100;
    totalCurrentValue = Math.round(totalCurrentValue * 100) / 100;
    totalMonthlySip = Math.round(totalMonthlySip * 100) / 100;
    const totalReturnsAmount = Math.round((totalCurrentValue - totalInvested) * 100) / 100;
    const totalReturnsPercent =
      totalInvested > 0
        ? Number(((totalReturnsAmount / totalInvested) * 100).toFixed(2))
        : 0;

    const assetBreakdown = Object.entries(assetAllocationMap).map(([type, data]) => ({
      assetType: type,
      investedAmount: Math.round(data.invested * 100) / 100,
      currentValue: Math.round(data.current * 100) / 100,
      itemCount: data.count,
      allocationPercent:
        totalCurrentValue > 0
          ? Number(((data.current / totalCurrentValue) * 100).toFixed(1))
          : 0,
    }));

    return {
      totalInvested,
      totalCurrentValue,
      totalReturnsAmount,
      totalReturnsPercent,
      totalMonthlySip,
      totalHoldingsCount: investments.length,
      assetBreakdown,
    };
  },
});

// Automatically persists verified live prices into mfNavCache and stockPriceCache
// Verified live price caches (mfNavCache & stockPriceCache) are strictly updated by
// authentic live quotes from Yahoo Finance and AMFI, never poisoned by unverified statement prices.

function sanitizePurchaseDate(ts: number | null | undefined): number | undefined {
  if (ts === null || ts === undefined) return undefined;
  if (!Number.isFinite(ts) || ts < 0 || ts > Date.now() + 86_400_000) {
    throw new Error("Invalid purchaseDate");
  }
  return ts;
}

export const add = mutation({
  args: {
    name: v.string(),
    assetType: v.union(
      v.literal("mutual_fund"),
      v.literal("stocks"),
      v.literal("fd_rd"),
      v.literal("gold"),
      v.literal("crypto"),
      v.literal("ppf_epf"),
      v.literal("real_estate"),
      v.literal("other")
    ),
    investedAmount: v.number(),
    currentValue: v.number(),
    units: v.optional(v.number()),
    buyPrice: v.optional(v.number()),
    currentPrice: v.optional(v.number()),
    schemeCode: v.optional(v.number()),
    isin: v.optional(v.string()),
    ticker: v.optional(v.string()),
    sipAmount: v.optional(v.number()),
    sipDay: v.optional(v.number()),
    xirr: v.optional(v.string()),
    notes: v.optional(v.string()),
    broker: v.optional(v.string()),
    purchaseDate: v.optional(v.union(v.number(), v.null())),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    if (!args.name.trim()) throw new Error("Investment name is required.");
    for (const val of [args.investedAmount, args.currentValue, args.units, args.buyPrice, args.currentPrice, args.sipAmount, args.sipDay]) {
      if (val !== undefined && (!Number.isFinite(val) || val < 0)) {
        throw new Error("Invalid numeric value.");
      }
    }

    const isMf = args.assetType === "mutual_fund";
    const derivedCurrentPrice =
      args.currentPrice && args.currentPrice > 0
        ? args.currentPrice
        : args.units && args.units > 0 && args.currentValue > 0
          ? isMf
            ? Math.round((args.currentValue / args.units) * 10000) / 10000
            : Math.round((args.currentValue / args.units) * 100) / 100
          : undefined;

    const derivedBuyPrice =
      args.buyPrice && args.buyPrice > 0
        ? args.buyPrice
        : args.units && args.units > 0 && args.investedAmount > 0
          ? isMf
            ? Math.round((args.investedAmount / args.units) * 10000) / 10000
            : Math.round((args.investedAmount / args.units) * 100) / 100
          : undefined;

    const combinedNotes = `${args.name} ${args.notes || ''}`;
    const autoIsin = args.isin || extractStockIsin(combinedNotes) || extractSecurityIsin(combinedNotes);
    const withoutFolio = combinedNotes.replace(/\b(?:folio|folio\s*no|folio\s*number|ac\s*no|account|acc)\s*[:#-]?\s*[\w\/-]+/gi, '');
    const explicitSchemeMatch = withoutFolio.match(/\b(?:scheme\s*code|amfi\s*code|amfi)\s*[:#-]?\s*(\d{6})\b/i);
    const autoSchemeCode = args.schemeCode || (explicitSchemeMatch ? parseInt(explicitSchemeMatch[1], 10) : undefined);

    const userInvestments = await ctx.db
      .query("investments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    const matched = userInvestments.find(
      (inv) => areHoldingsEquivalent(inv, { name: args.name, notes: args.notes, isin: autoIsin, schemeCode: autoSchemeCode, assetType: args.assetType })
    );

    const safeCurrentValue = args.currentValue > 0 ? args.currentValue : (args.investedAmount > 0 ? args.investedAmount : 0);

    if (matched) {
      const existingUnits = matched.units || 0;
      const addedUnits = args.units || 0;
      const combinedUnits = existingUnits + addedUnits > 0 ? existingUnits + addedUnits : undefined;
      const combinedInvested = matched.investedAmount + Math.max(0, args.investedAmount);
      const combinedValue = matched.currentValue + safeCurrentValue;
      const newAvgBuyPrice =
        combinedUnits && combinedUnits > 0
          ? isMf
            ? Math.round((combinedInvested / combinedUnits) * 10000) / 10000
            : Math.round((combinedInvested / combinedUnits) * 100) / 100
          : derivedBuyPrice;

      await ctx.db.patch(matched._id, {
        investedAmount: combinedInvested,
        currentValue: combinedValue,
        units: combinedUnits,
        buyPrice: newAvgBuyPrice,
        currentPrice: derivedCurrentPrice ?? matched.currentPrice,
        schemeCode: autoSchemeCode ?? matched.schemeCode,
        isin: autoIsin ?? matched.isin,
        ticker: args.ticker ?? matched.ticker,
        broker: args.broker !== undefined ? args.broker : matched.broker,
        sipAmount: args.sipAmount ?? matched.sipAmount,
        sipDay: args.sipDay ?? matched.sipDay,
        updatedAt: Date.now(),
      });

      return matched._id;
    }

    const id = await ctx.db.insert("investments", {
      userId,
      name: args.name.trim(),
      assetType: args.assetType,
      investedAmount: Math.max(0, args.investedAmount),
      currentValue: safeCurrentValue,
      units: args.units,
      buyPrice: derivedBuyPrice,
      currentPrice: derivedCurrentPrice,
      schemeCode: autoSchemeCode,
      isin: autoIsin,
      ticker: args.ticker,
      broker: args.broker,
      sipAmount: args.sipAmount,
      sipDay: args.sipDay,
      xirr: args.xirr,
      notes: args.notes,
      purchaseDate: sanitizePurchaseDate(args.purchaseDate),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    return id;
  },
});

export const batchAdd = mutation({
  args: {
    fileName: v.optional(v.string()),
    broker: v.optional(v.string()),
    importMode: v.optional(v.union(v.literal("append"), v.literal("update_by_name"))),
    items: v.array(
      v.object({
        name: v.string(),
        assetType: v.union(
          v.literal("mutual_fund"),
          v.literal("stocks"),
          v.literal("fd_rd"),
          v.literal("gold"),
          v.literal("crypto"),
          v.literal("ppf_epf"),
          v.literal("real_estate"),
          v.literal("other")
        ),
        subType: v.optional(v.string()),
        sector: v.optional(v.string()),
        broker: v.optional(v.string()),
        investedAmount: v.number(),
        currentValue: v.number(),
        units: v.optional(v.number()),
        buyPrice: v.optional(v.number()),
        currentPrice: v.optional(v.number()),
        schemeCode: v.optional(v.number()),
        isin: v.optional(v.string()),
        ticker: v.optional(v.string()),
        sipAmount: v.optional(v.number()),
        sipDay: v.optional(v.number()),
        xirr: v.optional(v.string()),
        notes: v.optional(v.string()),
        purchaseDate: v.optional(v.number()),
      })
    ),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    if (args.items.length > 250) {
      throw new Error("Batch import is limited to 250 items per batch.");
    }
    for (const it of args.items) {
      if (!Number.isFinite(it.investedAmount) || !Number.isFinite(it.currentValue)) {
        throw new Error(`Invalid numeric values for "${it.name}".`);
      }
      for (const optVal of [it.units, it.buyPrice, it.currentPrice, it.sipAmount, it.sipDay]) {
        if (optVal !== undefined && (!Number.isFinite(optVal) || optVal < 0)) {
          throw new Error(`Invalid numeric values for "${it.name}".`);
        }
      }
    }

    const insertedIds = [];
    const now = Date.now();
    let totalBatchValue = 0;

    // Create import batch record only if at least one non-empty item exists
    let batchId: string | undefined = undefined;
    const validItems = args.items.filter((it) => it.name.trim().length > 0);
    if (validItems.length > 0) {
      for (const it of validItems) {
        totalBatchValue += it.currentValue || it.investedAmount || 0;
      }
      const bDoc = await ctx.db.insert("importBatches", {
        userId,
        fileName: args.fileName || "Statement Import",
        broker: args.broker,
        type: "investments",
        itemCount: validItems.length,
        totalValue: Number(totalBatchValue.toFixed(2)),
        createdAt: now,
      });
      batchId = bDoc;
    }

    // Retrieve existing user holdings for intelligent deduplication & overwrite
    const existingHoldings = await ctx.db
      .query("investments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    let insertedCount = 0;
    let updatedCount = 0;
    let unchangedCount = 0;

    for (const item of args.items) {
      if (!item.name.trim()) continue;

      const combined = `${item.name} ${item.notes || ''}`;
      const autoIsin = item.isin || extractStockIsin(combined) || extractSecurityIsin(combined);
      const withoutFolio = combined.replace(/\b(?:folio|folio\s*no|folio\s*number|ac\s*no|account|acc)\s*[:#-]?\s*[\w\/-]+/gi, '');
      const explicitSchemeMatch = withoutFolio.match(/\b(?:scheme\s*code|amfi\s*code|amfi)\s*[:#-]?\s*(\d{6})\b/i);
      const autoSchemeCode = item.schemeCode || (explicitSchemeMatch ? parseInt(explicitSchemeMatch[1], 10) : undefined);

      // Find matching existing holding by ISIN, schemeCode, or name equivalence (skipped in 'append' mode)
      const isAppendMode = args.importMode === "append";
      const matchIndex = isAppendMode
        ? -1
        : existingHoldings.findIndex((ex) =>
            areHoldingsEquivalent(ex, { ...item, isin: autoIsin, schemeCode: autoSchemeCode })
          );

      const isMf = item.assetType === "mutual_fund";
      const derivedCurrentPrice =
        item.currentPrice && item.currentPrice > 0
          ? item.currentPrice
          : item.units && item.units > 0 && item.currentValue > 0
            ? isMf
              ? Math.round((item.currentValue / item.units) * 10000) / 10000
              : Math.round((item.currentValue / item.units) * 100) / 100
            : undefined;

      const derivedBuyPrice =
        item.buyPrice && item.buyPrice > 0
          ? item.buyPrice
          : item.units && item.units > 0 && item.investedAmount > 0
            ? isMf
              ? Math.round((item.investedAmount / item.units) * 10000) / 10000
              : Math.round((item.investedAmount / item.units) * 100) / 100
            : undefined;

      if (matchIndex >= 0) {
        const existing = existingHoldings[matchIndex];

        // Check whether values changed or if it's identical old data
        const valDiff = Math.abs(existing.currentValue - Math.max(0, item.currentValue));
        const invDiff = Math.abs(existing.investedAmount - Math.max(0, item.investedAmount));
        const unitsDiff =
          item.units !== undefined && existing.units !== undefined
            ? Math.abs(existing.units - item.units)
            : 0;

        const hasChanges =
          valDiff > 0.01 ||
          invDiff > 0.01 ||
          unitsDiff > 0.0001 ||
          (derivedCurrentPrice && existing.currentPrice !== derivedCurrentPrice) ||
          (item.xirr && existing.xirr !== item.xirr) ||
          (autoIsin && existing.isin !== autoIsin) ||
          (autoSchemeCode && existing.schemeCode !== autoSchemeCode) ||
          (item.ticker && existing.ticker !== item.ticker);

        const safeItemVal = item.currentValue > 0 ? item.currentValue : (item.investedAmount > 0 ? item.investedAmount : (existing.currentValue || 0));

        if (hasChanges) {
          // Overwrite existing holding with new values from updated statement
          await ctx.db.patch(existing._id, {
            name: item.name.trim(),
            currentValue: safeItemVal,
            investedAmount: item.investedAmount > 0 ? item.investedAmount : existing.investedAmount,
            units: item.units !== undefined ? item.units : existing.units,
            currentPrice: derivedCurrentPrice !== undefined ? derivedCurrentPrice : existing.currentPrice,
            buyPrice: derivedBuyPrice !== undefined ? derivedBuyPrice : existing.buyPrice,
            schemeCode: autoSchemeCode ?? existing.schemeCode,
            isin: autoIsin ?? existing.isin,
            ticker: item.ticker ?? existing.ticker,
            xirr: item.xirr || existing.xirr,
            assetType: item.assetType || existing.assetType,
            subType: item.subType || existing.subType,
            sector: item.sector || existing.sector,
            broker: item.broker || args.broker || existing.broker,
            notes: item.notes || existing.notes,
            manualPrice: !(autoSchemeCode ?? existing.schemeCode) && !(item.ticker ?? existing.ticker) && !((autoIsin ?? existing.isin)?.startsWith("INF")) && item.assetType !== "gold",
            manualPriceUpdatedAt: now,
            purchaseDate: item.purchaseDate !== undefined ? sanitizePurchaseDate(item.purchaseDate) : existing.purchaseDate,
            // Preserve original importBatchId on updated holdings so undoImportBatch never deletes pre-existing holdings
            updatedAt: now,
          });

          // Update memory copy to prevent duplicate updates within the same batch
          existingHoldings[matchIndex] = {
            ...existing,
            name: item.name.trim(),
            currentValue: safeItemVal,
            investedAmount: item.investedAmount > 0 ? item.investedAmount : existing.investedAmount,
            units: item.units !== undefined ? item.units : existing.units,
            currentPrice: derivedCurrentPrice !== undefined ? derivedCurrentPrice : existing.currentPrice,
            buyPrice: derivedBuyPrice !== undefined ? derivedBuyPrice : existing.buyPrice,
            schemeCode: autoSchemeCode ?? existing.schemeCode,
            isin: autoIsin ?? existing.isin,
            ticker: item.ticker ?? existing.ticker,
            xirr: item.xirr || existing.xirr,
            manualPrice: !(autoSchemeCode ?? existing.schemeCode) && !(item.ticker ?? existing.ticker) && !((autoIsin ?? existing.isin)?.startsWith("INF")) && item.assetType !== "gold",
            manualPriceUpdatedAt: now,
            updatedAt: now,
          };

          updatedCount++;
        } else {
          // Identical / old file data: no changes needed, keep existing asset
          unchangedCount++;
        }
      } else {
      // Genuine new asset: insert
        const isListed = Boolean(autoSchemeCode || item.ticker || (autoIsin && autoIsin.startsWith("INF")) || item.assetType === "gold");
        const safeNewVal = item.currentValue > 0 ? item.currentValue : (item.investedAmount > 0 ? item.investedAmount : 0);
        const id = await ctx.db.insert("investments", {
          userId,
          name: item.name.trim(),
          assetType: item.assetType,
          subType: item.subType,
          sector: item.sector,
          broker: item.broker || args.broker,
          importBatchId: batchId,
          investedAmount: Math.max(0, item.investedAmount),
          currentValue: safeNewVal,
          units: item.units,
          buyPrice: derivedBuyPrice,
          currentPrice: derivedCurrentPrice,
          schemeCode: autoSchemeCode,
          isin: autoIsin,
          ticker: item.ticker,
          sipAmount: item.sipAmount,
          sipDay: item.sipDay,
          xirr: item.xirr,
          notes: item.notes,
          manualPrice: !isListed,
          manualPriceUpdatedAt: now,
          purchaseDate: sanitizePurchaseDate(item.purchaseDate),
          createdAt: now,
          updatedAt: now,
        });

        insertedIds.push(id);
        insertedCount++;

        // Add to memory copy so subsequent rows in same batch also deduplicate
        existingHoldings.push({
          _id: id,
          _creationTime: now,
          userId,
          name: item.name.trim(),
          assetType: item.assetType,
          subType: item.subType,
          sector: item.sector,
          broker: item.broker || args.broker,
          importBatchId: batchId,
          investedAmount: Math.max(0, item.investedAmount),
          currentValue: safeNewVal,
          units: item.units,
          buyPrice: derivedBuyPrice,
          currentPrice: derivedCurrentPrice,
          schemeCode: autoSchemeCode,
          isin: autoIsin,
          ticker: item.ticker,
          sipAmount: item.sipAmount,
          sipDay: item.sipDay,
          xirr: item.xirr,
          notes: item.notes,
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    return {
        success: true,
        count: insertedIds.length,
        inserted: insertedCount,
        updated: updatedCount,
        unchanged: unchangedCount,
        batchId,
      };
    },
  });

export const listImportBatches = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];

    return await ctx.db
      .query("importBatches")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .order("desc")
      .take(20);
  },
});

export const undoImportBatch = mutation({
  args: {
    batchId: v.id("importBatches"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const batch = await ctx.db.get(args.batchId);
    if (!batch || batch.userId !== userId) {
      throw new Error("Batch not found or unauthorized");
    }

    // Delete all investments linked to this batchId
    const investments = await ctx.db
      .query("investments")
      .withIndex("by_user_batch", (q) =>
        q.eq("userId", userId).eq("importBatchId", args.batchId)
      )
      .collect();

    for (const inv of investments) {
      await ctx.db.delete(inv._id);
    }

    // Delete the batch record
    await ctx.db.delete(args.batchId);

    return { success: true, removedCount: investments.length };
  },
});

export const batchUpdateLivePrices = mutation({
  args: {
    updates: v.array(
      v.object({
        id: v.id("investments"),
        currentValue: v.number(),
        currentPrice: v.optional(v.number()),
        schemeCode: v.optional(v.number()),
        isin: v.optional(v.string()),
        ticker: v.optional(v.string()),
      })
    ),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const now = Date.now();
    let updatedCount = 0;
    for (const u of args.updates) {
      if (!Number.isFinite(u.currentValue) || (u.currentPrice !== undefined && !Number.isFinite(u.currentPrice))) {
        continue;
      }
      const inv = await ctx.db.get(u.id);
      if (inv && inv.userId === userId) {
        await ctx.db.patch(u.id, {
          currentValue: Math.max(0, u.currentValue),
          currentPrice: u.currentPrice ?? inv.currentPrice,
          schemeCode: u.schemeCode ?? inv.schemeCode,
          isin: u.isin ?? inv.isin,
          ticker: u.ticker ?? inv.ticker,
          updatedAt: now,
        });
        updatedCount++;
      }
    }

    return { success: true, count: updatedCount };
  },
});

export const update = mutation({
  args: {
    id: v.id("investments"),
    name: v.string(),
    assetType: v.union(
      v.literal("mutual_fund"),
      v.literal("stocks"),
      v.literal("fd_rd"),
      v.literal("gold"),
      v.literal("crypto"),
      v.literal("ppf_epf"),
      v.literal("real_estate"),
      v.literal("other")
    ),
    investedAmount: v.number(),
    currentValue: v.number(),
    units: v.optional(v.number()),
    buyPrice: v.optional(v.number()),
    currentPrice: v.optional(v.number()),
    schemeCode: v.optional(v.number()),
    isin: v.optional(v.string()),
    ticker: v.optional(v.string()),
    sipAmount: v.optional(v.number()),
    sipDay: v.optional(v.number()),
    xirr: v.optional(v.string()),
    notes: v.optional(v.string()),
    broker: v.optional(v.string()),
    purchaseDate: v.optional(v.union(v.number(), v.null())),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const existing = await ctx.db.get(args.id);
    if (!existing || existing.userId !== userId) {
      throw new Error("Investment not found or unauthorized");
    }
    if (!args.name.trim()) throw new Error("Investment name is required.");
    for (const val of [args.investedAmount, args.currentValue, args.units, args.buyPrice, args.currentPrice, args.sipAmount, args.sipDay]) {
      if (val !== undefined && (!Number.isFinite(val) || val < 0)) {
        throw new Error("Invalid numeric value.");
      }
    }

    const combinedNotes = `${args.name} ${args.notes || ''}`;
    const autoIsin = args.isin || existing.isin || extractStockIsin(combinedNotes) || extractSecurityIsin(combinedNotes);
    const withoutFolio = combinedNotes.replace(/\b(?:folio|folio\s*no|folio\s*number|ac\s*no|account|acc)\s*[:#-]?\s*[\w\/-]+/gi, '');
    const explicitSchemeMatch = withoutFolio.match(/\b(?:scheme\s*code|amfi\s*code|amfi)\s*[:#-]?\s*(\d{6})\b/i);
    const autoSchemeCode = args.schemeCode ?? existing.schemeCode ?? (explicitSchemeMatch ? parseInt(explicitSchemeMatch[1], 10) : undefined);

    let resolvedPrice = args.currentPrice ?? existing.currentPrice;
    let resolvedValue = args.currentValue;

    // Mathematical reconciliation:
    // If units and price are present, keep value = units * price
    if (args.units && args.units > 0 && resolvedPrice && resolvedPrice > 0) {
      resolvedValue = Math.round(args.units * resolvedPrice * 100) / 100;
    } else if (resolvedValue > 0 && args.units && args.units > 0 && (!resolvedPrice || resolvedPrice <= 0)) {
      resolvedPrice = args.assetType === "mutual_fund"
        ? Math.round((resolvedValue / args.units) * 10000) / 10000
        : Math.round((resolvedValue / args.units) * 100) / 100;
    }

    const now = Date.now();
    const priceOrValueEdited =
      Math.abs((resolvedValue || 0) - (existing.currentValue || 0)) > 0.01 ||
      (resolvedPrice !== undefined && resolvedPrice !== existing.currentPrice);
    const nextManualPrice = priceOrValueEdited
      ? Boolean(resolvedPrice && resolvedPrice > 0)
      : existing.manualPrice;

    const identityChanged =
      args.name.trim() !== existing.name ||
      args.assetType !== existing.assetType ||
      autoIsin !== existing.isin ||
      autoSchemeCode !== existing.schemeCode ||
      (args.ticker ?? existing.ticker) !== existing.ticker;

    await ctx.db.patch(args.id, {
      name: args.name.trim(),
      assetType: args.assetType,
      investedAmount: Math.max(0, args.investedAmount),
      currentValue: Math.max(0, resolvedValue),
      units: args.units,
      buyPrice: args.buyPrice,
      currentPrice: resolvedPrice,
      ...(priceOrValueEdited || identityChanged ? { prevClose: undefined } : {}),
      schemeCode: autoSchemeCode,
      isin: autoIsin,
      ticker: args.ticker ?? existing.ticker,
      broker: args.broker !== undefined ? args.broker : existing.broker,
      sipAmount: args.sipAmount,
      sipDay: args.sipDay,
      xirr: args.xirr,
      notes: args.notes,
      manualPrice: nextManualPrice,
      ...(priceOrValueEdited && nextManualPrice ? { manualPriceUpdatedAt: now } : {}),
      purchaseDate:
        args.purchaseDate === null
          ? undefined
          : args.purchaseDate !== undefined
            ? sanitizePurchaseDate(args.purchaseDate)
            : existing.purchaseDate,
      updatedAt: now,
    });

    return { success: true };
  },
});

export const quickUpdateValue = mutation({
  args: {
    id: v.id("investments"),
    currentValue: v.number(),
    currentPrice: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    if (!Number.isFinite(args.currentValue) || args.currentValue < 0 || (args.currentPrice !== undefined && (!Number.isFinite(args.currentPrice) || args.currentPrice < 0))) {
      throw new Error("Invalid numeric value.");
    }

    const existing = await ctx.db.get(args.id);
    if (!existing || existing.userId !== userId) {
      throw new Error("Investment not found or unauthorized");
    }

    let resolvedPrice = args.currentPrice ?? existing.currentPrice;
    let resolvedValue = args.currentValue;

    // Mathematical reconciliation:
    // If units and price are passed, calculate currentValue = units * price
    if (args.currentPrice && args.currentPrice > 0 && existing.units && existing.units > 0) {
      resolvedValue = Math.round(existing.units * args.currentPrice * 100) / 100;
    } else if (resolvedValue > 0 && existing.units && existing.units > 0 && (!resolvedPrice || resolvedPrice <= 0)) {
      resolvedPrice = existing.assetType === "mutual_fund"
        ? Math.round((resolvedValue / existing.units) * 10000) / 10000
        : Math.round((resolvedValue / existing.units) * 100) / 100;
    }

    const now = Date.now();
    const patchData: any = {
      currentValue: Math.max(0, resolvedValue),
      currentPrice: resolvedPrice,
      manualPrice: true,
      manualPriceUpdatedAt: now,
      updatedAt: now,
    };

    if (args.currentPrice && args.currentPrice > 0 && (!existing.units || existing.units <= 0)) {
      patchData.units = Math.round((resolvedValue / args.currentPrice) * 10000) / 10000;
    }

    await ctx.db.patch(args.id, patchData);
    return { success: true };
  },
});

export const batchUpdateBroker = mutation({
  args: {
    fromBroker: v.optional(v.string()),
    toBroker: v.string(),
    investmentIds: v.optional(v.array(v.id("investments"))),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const userInvestments = await ctx.db
      .query("investments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    let updatedCount = 0;
    const now = Date.now();
    const targetBroker = args.toBroker.trim() === 'None' || args.toBroker.trim() === '' ? undefined : args.toBroker.trim();

    for (const inv of userInvestments) {
      const matchById = args.investmentIds && args.investmentIds.includes(inv._id);
      const matchByFrom =
        args.fromBroker &&
        (args.fromBroker.toLowerCase() === (inv.broker || '').toLowerCase() ||
          (args.fromBroker === 'none' && !inv.broker));

      if (matchById || matchByFrom) {
        await ctx.db.patch(inv._id, {
          broker: targetBroker,
          updatedAt: now,
        });
        updatedCount++;
      }
    }

    return { success: true, count: updatedCount };
  },
});

export const remove = mutation({
  args: {
    id: v.id("investments"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const existing = await ctx.db.get(args.id);
    if (!existing || existing.userId !== userId) {
      throw new Error("Investment not found or unauthorized");
    }

    await ctx.db.delete(args.id);
    return { success: true };
  },
});

/**
 * Resolves an Indian stock ISIN (e.g. INE002A01018) to official NSE (.NS) or BSE (.BO) ticker
 * using Yahoo Finance search API with zero hardcoding.
 */
export async function resolveTickerFromIsin(isin: string): Promise<string | null> {
  if (!isin) return null;
  const upper = isin.toUpperCase();

  try {
    let res: Response | null = null;
    try {
      res = await fetch(
        `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(upper)}&quotesCount=6`,
        { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
      );
    } catch {
      try {
        res = await fetch(
          `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(upper)}&quotesCount=6`,
          { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
        );
      } catch {
        try {
          res = await fetch(
            `https://query3.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(upper)}&quotesCount=6`,
            { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
          );
        } catch {}
      }
    }
    if (res && res.ok) {
      const data: any = await res.json();
      const quotes: any[] = (data?.quotes || []).filter(
        (q: any) =>
          q?.symbol &&
          !q.symbol.includes("=F") &&
          !q.symbol.startsWith("^") &&
          !/^0P0/i.test(q.symbol) &&
          !/INAV\.(NS|BO)$/i.test(q.symbol) &&
          q.quoteType !== "INDEX" &&
          q.quoteType !== "FUTURE" &&
          q.quoteType !== "CURRENCY"
      );
      const isIndianIsin = upper.startsWith("IN");

      if (isIndianIsin) {
        // 1. Direct NSE (.NS) match - primary high-volume Indian exchange (skip iNAV feeds)
        const nse = quotes.find((q) => q.symbol.toUpperCase().endsWith(".NS"));
        if (nse?.symbol) return nse.symbol.toUpperCase();

        // 2. If BSE (.BO) returned:
        const bse = quotes.find((q) => q.symbol.toUpperCase().endsWith(".BO"));
        if (bse?.symbol) {
          const symUpper = bse.symbol.toUpperCase();
          const base = symUpper.replace(/\.BO$/, "");
          if (/^\d+$/.test(base)) {
            return symUpper;
          }
          return `${base}.NS`;
        }
      }

      // Global ISINs (US, IE, LU, DE, GB, JP, HK, CA, etc.): prefer EQUITY or ETF over MUTUALFUND
      const primaryEqOrEtf = quotes.find((q) => q.quoteType === "EQUITY" || q.quoteType === "ETF");
      if (primaryEqOrEtf?.symbol) return primaryEqOrEtf.symbol.toUpperCase();

      if (quotes.length > 0 && quotes[0].symbol) {
        return quotes[0].symbol.toUpperCase();
      }
    }
  } catch (err) {
    console.warn(`[YahooSearch] Error resolving ISIN ${upper}:`, err);
  }
  return null;
}

function scoreStockEtfCandidate(
  cand: any,
  queryName: string,
  targetIsin?: string,
  targetTicker?: string
): number {
  let score = 0;
  const candIsin = (cand.isin || "").trim().toUpperCase();
  const candNseScrip = (cand.nse_scrip_code || "").trim().toUpperCase();
  const candBseScrip = String(cand.bse_scrip_code || "").trim().toUpperCase();
  const candTradingSym = (cand.nse_trading_symbol || cand.bse_trading_symbol || cand.company_short_name || "").trim().toUpperCase();
  const candTitle = (cand.title || cand.company_name || "").trim().toUpperCase();

  // 1. ISIN match is absolute 100% truth
  if (targetIsin && candIsin && targetIsin.trim().toUpperCase() === candIsin) {
    return 100000;
  }

  // 2. Known ticker exact match
  if (targetTicker) {
    const cleanTicker = targetTicker.trim().toUpperCase().replace(/\.(NS|BO)$/, "");
    if (candNseScrip === cleanTicker || candBseScrip === cleanTicker || candTradingSym === cleanTicker) {
      return 50000;
    }
  }

  // 3. Word token analysis with broker abbreviation expansion
  const normalizedQuery = queryName
    .toUpperCase()
    .replace(/[-_]/g, " ")
    .replace(/\bPR\b/g, "PRUDENTIAL")
    .replace(/\bNIF\b/g, "NIFTY")
    .replace(/\bLW\b/g, "LOW")
    .replace(/\bVL\b/g, "VOLATILITY")
    .replace(/\bVAL\b/g, "VALUE")
    .replace(/\bMOM\b/g, "MOMENTUM")
    .replace(/\bQUAL\b/g, "QUALITY")
    .replace(/\b(LIMITED|LTD|CORPORATION|CORP|VENTURES|VEN|COMPANY|CO|PLC|PVT|PRIVATE)\b\.?/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const queryTokens = normalizedQuery.split(/[^A-Z0-9]+/).filter((t) => t.length >= 2);
  const candTokens = candTitle.split(/[^A-Z0-9]+/).filter((t: string) => t.length >= 2);

  let overlapCount = 0;
  for (const qt of queryTokens) {
    if (candTokens.includes(qt)) overlapCount++;
  }
  score += overlapCount * 25;

  // Differentiators in equity/ETF indexing
  const differentiatorTokens = new Set([
    "ALPHA", "MOMENTUM", "QUALITY", "VALUE", "DIVIDEND", "LOW", "VOLATILITY",
    "MIDCAP", "SMALLCAP", "LARGECAP", "NEXT50", "BANK", "PHARMA", "AUTO",
    "IT", "FMCG", "INFRA", "CONSUMPTION", "HEALTHCARE", "GOLD", "SILVER"
  ]);

  // Heavily penalize if candidate contains a differentiator that was NOT requested in query!
  for (const ct of candTokens) {
    if (differentiatorTokens.has(ct) && !queryTokens.includes(ct)) {
      score -= 60;
    }
  }

  // Bonus if both are ETF / BEES or both are stocks
  const isQueryEtf = /ETF|BEES|SILVER|GOLD/i.test(queryName);
  const isCandEtf = /ETF|BEES|SILVER|GOLD/i.test(candTitle);
  if (isQueryEtf === isCandEtf) score += 30;
  else score -= 40;

  return score;
}

async function fetchStockQuote(
  name: string,
  notes?: string,
  knownIsin?: string,
  knownTicker?: string,
  statementPrice?: number
): Promise<{ price: number; prevClose?: number; symbol?: string; isin?: string } | null> {
  const combined = `${name} ${notes || ""}`;
  const isin = knownIsin || extractStockIsin(combined) || extractSecurityIsin(combined);
  const isExplicitNonIndian = Boolean(
    (isin && !isin.toUpperCase().startsWith("IN")) ||
    isGlobalEquityInstrument(name, knownTicker, isin)
  );
  // Guard: If this asset is clearly an Indian mutual fund scheme, NEVER treat it as a stock!
  // Global mutual funds (non-Indian ISIN or global ticker) are allowed through to Yahoo Finance.
  const isEtfName = /\b(etf|etc|ietf|bees|\w+bees|exchange\s*traded\s*(?:fund|commodity)|sgb\s*\d*)\b|(goldbees|goldietf|goldcase|gold1|goldaxis|axisgold|hdfcgold|icicigold|sbigold|kotakgold|tatagold|silverbees|silverietf|tatsilv|kotaksilv|icicisilv)/i.test(name);
  const isMutualFund = /\b(mutual\s*fund|index\s*fund|flexi\s*cap|mid\s*cap|small\s*cap|large\s*cap|balanced\s*advantage|liquid\s*fund|direct\s*fund|debt\s*fund|hybrid\s*fund|fof|fund\s*of\s*funds?|direct\s*plan|regular\s*plan|growth\s*plan|\bgrowth\b|\bdir\b|\breg\b)\b/i.test(name);
  if (isMutualFund && !isEtfName && !isExplicitNonIndian) {
    return null;
  }

  const cleanRaw = name.trim().toUpperCase();
  // Strip exchange series prefixes/suffixes (e.g. -EQ, -BE, [NSE], (BSE), EQ)
  const clean = cleanRaw
    .replace(/\b(NSE|BSE)\s*[:：]/gi, "")
    .replace(/[-_\s]+(?:EQ|BE|SM|ST|BL|BZ)$/i, "")
    .replace(/[\[\(]?(?:EQ|BE|SM|ST|BL|BZ)[\]\)]?$/i, "")
    .trim();
  const candidates: string[] = [];
  const highPriorityCandidates: string[] = [];
  const candidateTitles = new Map<string, string>();
  const candidateQuoteTypes = new Map<string, string>();

  const addCandidate = (sym?: string, highPriority = false, title?: string, quoteType?: string) => {
    if (!sym) return;
    const s = sym.trim().toUpperCase();
    if (s.startsWith("^") || /INAV\.(NS|BO)$/i.test(s)) return; // Skip benchmark indices and indicative NAV feeds
    if (title && !candidateTitles.has(s)) {
      candidateTitles.set(s, title);
    }
    if (quoteType && !candidateQuoteTypes.has(s)) {
      candidateQuoteTypes.set(s, quoteType);
    }
    if (highPriority && !highPriorityCandidates.includes(s)) {
      highPriorityCandidates.push(s);
    }
    if (!candidates.includes(s)) candidates.push(s);
  };

  // 1. If explicit ticker or BSE scrip code known from holding or notes
  if (knownTicker) {
    const kt = knownTicker
      .trim()
      .toUpperCase()
      .replace(/\b(NSE|BSE)\s*[:：]/gi, "")
      .replace(/[-_\s]+(?:EQ|BE|SM|ST|BL|BZ)$/i, "")
      .replace(/[\[\(]?(?:EQ|BE|SM|ST|BL|BZ)[\]\)]?$/i, "")
      .trim();
    if (kt.endsWith(".BO")) {
      addCandidate(kt, true);
      const base = kt.replace(/\.BO$/, "");
      if (!/^\d+$/.test(base)) {
        addCandidate(`${base}.NS`, true);
      }
    } else if (kt.endsWith(".NS")) {
      addCandidate(kt, true);
      addCandidate(kt.replace(/\.NS$/, ".BO"), true);
    } else if (kt.includes(".")) {
      // Explicit international exchange suffix (e.g. SAP.DE, SHEL.L, 7203.T, 0700.HK)
      addCandidate(kt, true);
    } else if (/^\d{5,6}$/.test(kt)) {
      // BSE 5/6-digit Scrip Code (e.g. 500325 for Reliance) -> .BO on Yahoo Finance
      addCandidate(`${kt}.BO`, true);
    } else {
      const isNonIndianIsin = Boolean(isin && !isin.toUpperCase().startsWith("IN"));
      if (isNonIndianIsin) {
        addCandidate(kt, true);
      } else {
        addCandidate(`${kt}.NS`, true);
        addCandidate(`${kt}.BO`, true);
        addCandidate(kt, true);
      }
    }
  }

  // 2. Extract BSE Scrip Code ONLY when explicitly labeled (avoid matching folio/AMFI numbers)
  const bseMatch = combined.match(/\b(?:bse|scrip|security|bse\s*code|scrip\s*code)\s*[:#-]?\s*(5\d{5})\b/i);
  if (bseMatch) {
    const bseCode = bseMatch[1];
    addCandidate(`${bseCode}.BO`, true);
  }

  // 3. Address stock based on unique ISIN: dynamically resolve to Ticker.NS or Ticker.BO via Yahoo Finance search
  if (isin) {
    const resolvedTicker = await resolveTickerFromIsin(isin);
    if (resolvedTicker) {
      if (resolvedTicker.endsWith(".BO")) {
        const base = resolvedTicker.replace(/\.BO$/, "");
        if (!/^\d+$/.test(base)) {
          addCandidate(`${base}.NS`, true);
        }
      }
      addCandidate(resolvedTicker, true);
    }
  }

  const strippedCorporate = clean
    .replace(/\b(LIMITED|LTD|CORPORATION|CORP|COMPANY|CO|PLC|PVT|PRIVATE)\b\.?/gi, "")
    .trim();

  // If clean is already an explicit ticker with exchange suffix
  if (/\.(NS|BO|L|DE|PA|AS|BR|MC|MI|SW|TO|V|HK|T|AX|SI|KS|KQ|TW|SA|MX)$/i.test(clean) || clean.endsWith("-INR") || clean.endsWith("-USD")) {
    addCandidate(clean, true);
  }

  const tokens = clean.split(/[^A-Z0-9]+/).filter((t) => t.length >= 2 && t.length <= 14);
  // Only add firstToken as candidate if the input was actually a single-word stock ticker (e.g. "ZOMATO", "RELIANCE", "AAPL")
  if (tokens.length === 1 && tokens[0].length >= 2) {
    const firstToken = tokens[0];
    if (isExplicitNonIndian) {
      addCandidate(firstToken, true);
    } else {
      addCandidate(`${firstToken}.NS`, true);
      addCandidate(`${firstToken}.BO`, true);
    }
  }

  const tryResolveFromBatch = async (syms: string[]): Promise<{ price: number; prevClose?: number; symbol?: string; isin?: string } | null> => {
    if (syms.length === 0) return null;
    try {
      const batchMap = await fetchBatchYahooQuotes(syms);
      const scoredQuotes: { sym: string; price: number; prevClose?: number; score: number }[] = [];

      for (const sym of syms) {
        const q = batchMap.get(sym);
        if (q && typeof q.price === "number" && q.price > 0) {
          let price = q.price;
          let change = q.change;
          if (q.currency && q.currency !== "INR") {
            const fxRate = await fetchLiveFxRateToInr(q.currency);
            if (!fxRate || fxRate <= 0) continue;
            price = Math.round(price * fxRate * 100) / 100;
            if (change !== undefined) {
              change = Math.round(change * fxRate * 100) / 100;
            }
          }

          let score = 50;
          const cleanSym = sym.replace(/\.(NS|BO)$/i, "").toUpperCase();
          if (knownTicker && cleanSym === knownTicker.replace(/\.(NS|BO)$/i, "").toUpperCase()) {
            score += 350;
          }
          if (cleanSym === clean || cleanSym === strippedCorporate.replace(/[^A-Z0-9]/g, "")) {
            score += 250;
          }
          const candTitle = q.shortName || candidateTitles.get(sym) || "";
          if (candTitle) {
            score += scoreStockEtfCandidate({ title: candTitle }, name, isin, knownTicker);
          }
          const candQType = candidateQuoteTypes.get(sym);
          if (candQType === "EQUITY" || candQType === "ETF") {
            score += 20;
          } else if (candQType === "MUTUALFUND") {
            score += isExplicitNonIndian && isMutualFund ? 15 : -30;
          }
          if (highPriorityCandidates.includes(sym)) {
            score += 100;
          }
          if (!isExplicitNonIndian && sym.endsWith(".NS")) {
            score += 25;
          }

          if (statementPrice && statementPrice > 0) {
            const ratio = price / statementPrice;
            const diff = Math.abs(ratio - 1.0);
            if (diff <= 0.05) {
              score += 250;
            } else if (diff <= 0.15) {
              score += 150;
            } else if (diff <= 0.35) {
              score += 75;
            } else if (ratio < 0.35 || ratio > 2.85) {
              score -= isin ? 100 : 300;
            }
          }

          const prevClose = change !== undefined ? price - change : q.prevClose;
          scoredQuotes.push({ sym, price, prevClose, score });
        }
      }

      if (scoredQuotes.length > 0) {
        scoredQuotes.sort((a, b) => b.score - a.score);
        const best = scoredQuotes.find((sq) => sq.score > 0);
        if (best) {
          return {
            price: best.price,
            prevClose: best.prevClose,
            symbol: best.sym,
            isin: isin || undefined,
          };
        }
      }
    } catch {}
    return null;
  };

  // Fast-path: If knownTicker, ISIN, or explicit exchange ticker already gave high-priority candidates,
  // resolve immediately without spamming Yahoo Finance search endpoints.
  if (highPriorityCandidates.length > 0) {
    const fastMatch = await tryResolveFromBatch(highPriorityCandidates);
    if (fastMatch) return fastMatch;
  }

  // 4. Dynamic Yahoo Finance Search & Candidates for Global / Fallback Securities
  const searchQueries: string[] = [];
  if (clean) searchQueries.push(clean);
  const etfNormalized = clean
    .replace(/^[A-Z0-9]+AMC\s*[-–—]\s*/i, "")
    .replace(/^.*?\bMUTUAL\s+FUND\s*[-–—:]\s*/i, "")
    .replace(/\bEXCHANGE\s+TRADED\s+FUND\b/gi, "ETF")
    .replace(/\s+/g, " ")
    .trim();
  if (etfNormalized && etfNormalized !== clean) {
    searchQueries.push(etfNormalized);
  }
  if (strippedCorporate && strippedCorporate !== clean && strippedCorporate.length >= 3) {
    searchQueries.push(strippedCorporate);
  }
  const simplified = clean
    .replace(/[-_]/g, " ")
    .replace(/\b(AMC|ETF|FUND|INDEX|GROWTH|DIRECT|REGULAR|OPTION|PLAN)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (simplified && simplified !== clean && simplified.length >= 3) {
    searchQueries.push(simplified);
  }

  for (const sq of searchQueries) {
    try {
      let searchRes: Response | null = null;
      try {
        searchRes = await fetch(
          `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(sq)}&quotesCount=8`,
          { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
        );
      } catch {
        try {
          searchRes = await fetch(
            `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(sq)}&quotesCount=8`,
            { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
          );
        } catch {
          try {
            searchRes = await fetch(
              `https://query3.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(sq)}&quotesCount=8`,
              { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
            );
          } catch {}
        }
      }
      if (searchRes && searchRes.ok) {
        const data: any = await searchRes.json();
        for (const q of data?.quotes || []) {
          if (
            !q.symbol ||
            q.symbol.includes("=F") ||
            q.symbol.startsWith("^") ||
            /^0P0/i.test(q.symbol) ||
            /INAV\.(NS|BO)$/i.test(q.symbol) ||
            q.quoteType === "INDEX" ||
            q.quoteType === "FUTURE" ||
            q.quoteType === "CURRENCY"
          ) continue;
          const sym = q.symbol.toUpperCase();
          const title = String(q.shortname || q.longname || "").trim();
          const qType = typeof q.quoteType === "string" ? q.quoteType.toUpperCase() : undefined;
          if (!isExplicitNonIndian && sym.endsWith(".BO")) {
            addCandidate(sym.replace(/\.BO$/, ".NS"), true, title, qType);
          }
          addCandidate(sym, true, title, qType);
        }
      }
    } catch { }
  }

  // 4. Direct bare ticker match if single word / short identifier
  if (/^[A-Z0-9.\-]{1,14}$/.test(clean)) {
    if (clean.includes(".") || isExplicitNonIndian) {
      addCandidate(clean, true);
    } else {
      addCandidate(`${clean}.NS`, true);
      addCandidate(`${clean}.BO`, true);
      addCandidate(clean, true);
    }
  }
  const compact = strippedCorporate.replace(/[^A-Z0-9]/g, "");
  if (compact.length >= 2 && compact.length <= 14) {
    if (isExplicitNonIndian) {
      addCandidate(compact, true);
    } else {
      addCandidate(`${compact}.NS`, true);
      addCandidate(`${compact}.BO`, true);
    }
  }
  // Try hyphenated for multi-word (e.g. BAJAJ-AUTO, M&M)
  const hyphenated = strippedCorporate.replace(/[^A-Z0-9]+/g, "-");
  if (hyphenated.length >= 2 && hyphenated.length <= 14 && hyphenated !== compact) {
    if (isExplicitNonIndian) {
      addCandidate(hyphenated, true);
    } else {
      addCandidate(`${hyphenated}.NS`, true);
      addCandidate(`${hyphenated}.BO`, true);
    }
  }

  // 5. Fallback tokens only if no candidates found yet
  if (candidates.length === 0) {
    for (const t of tokens) {
      if (t.length >= 4 && /^[A-Z0-9]+$/.test(t)) {
        if (isExplicitNonIndian) {
          addCandidate(t);
        } else {
          addCandidate(`${t}.NS`);
          addCandidate(`${t}.BO`);
        }
      }
    }
  }

  // Strict priority: High priority search matches first; prioritize NSE (.NS) > BSE (.BO) for Indian assets
  candidates.sort((a, b) => {
    const aHigh = highPriorityCandidates.includes(a);
    const bHigh = highPriorityCandidates.includes(b);
    if (aHigh && !bHigh) return -1;
    if (!aHigh && bHigh) return 1;

    if (!isExplicitNonIndian) {
      const aNse = a.endsWith(".NS");
      const bNse = b.endsWith(".NS");
      if (aNse && !bNse) return -1;
      if (!aNse && bNse) return 1;

      const aBse = a.endsWith(".BO");
      const bBse = b.endsWith(".BO");
      if (aBse && !bBse) return -1;
      if (!aBse && bBse) return 1;
    }

    return 0;
  });

  // 1. Batch candidates into a single browser session query (single connection instead of multiple hits)
  if (candidates.length > 0) {
    const batchMatch = await tryResolveFromBatch(candidates);
    if (batchMatch) return batchMatch;
  }

  // 2. Fallback to individual Yahoo Finance chart endpoint with jitter if batch had no match
  for (let idx = 0; idx < candidates.length; idx++) {
    const sym = candidates[idx];
    if (idx > 0) {
      await sleepWithJitter(150, 300);
    }
    try {
      let chartRes = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`,
        { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(4500) }
      );
      if (!chartRes.ok) {
        chartRes = await fetch(
          `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`,
          { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(4500) }
        );
      }
      if (!chartRes.ok) {
        chartRes = await fetch(
          `https://query3.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`,
          { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(4500) }
        );
      }
      if (!chartRes.ok) continue;
      const data: any = await chartRes.json();
      const meta = data?.chart?.result?.[0]?.meta;
      if (meta && typeof meta.regularMarketPrice === "number" && meta.regularMarketPrice > 0) {
        let price = meta.regularMarketPrice;
        let change =
          typeof meta.fulldayChange === "number"
            ? meta.fulldayChange
            : typeof meta.regularMarketChange === "number"
              ? meta.regularMarketChange
              : undefined;

        if (meta.currency && meta.currency !== "INR") {
          const fxRate = await fetchLiveFxRateToInr(meta.currency);
          if (!fxRate || fxRate <= 0) continue;
          price = Math.round(price * fxRate * 100) / 100;
          if (change !== undefined) {
            change = Math.round(change * fxRate * 100) / 100;
          }
        }

        // Statement price sanity check in individual fallback
        if (statementPrice && statementPrice > 0 && !isin) {
          const ratio = price / statementPrice;
          if (ratio < 0.35 || ratio > 2.85) {
            continue; // Drift too high for unverified symbol
          }
        }

        const prevClose =
          change !== undefined
            ? price - change
            : meta.previousClose || meta.chartPreviousClose;
        return {
          price,
          prevClose,
          symbol: sym,
          isin: isin || undefined,
        };
      }
    } catch {}
  }

  // 3. Zero-Key Global Fallback: TradingView Global Multi-Exchange Scanner
  const tvTickers: string[] = [];
  for (const sym of candidates.slice(0, 4)) {
    if (sym.endsWith(".NS")) tvTickers.push(`NSE:${sym.replace(/\.NS$/, "")}`);
    else if (sym.endsWith(".BO")) tvTickers.push(`BSE:${sym.replace(/\.BO$/, "")}`);
    else if (sym.endsWith(".DE")) tvTickers.push(`XETR:${sym.replace(/\.DE$/, "")}`);
    else if (sym.endsWith(".L")) tvTickers.push(`LSE:${sym.replace(/\.L$/, "")}`);
    else if (sym.endsWith(".T")) tvTickers.push(`TSE:${sym.replace(/\.T$/, "")}`);
    else if (sym.endsWith(".HK")) tvTickers.push(`HKEX:${sym.replace(/\.HK$/, "")}`);
    else if (sym.endsWith(".TO")) tvTickers.push(`TSX:${sym.replace(/\.TO$/, "")}`);
    else if (!sym.includes(".")) {
      tvTickers.push(`NASDAQ:${sym}`);
      tvTickers.push(`NYSE:${sym}`);
    }
  }
  if (tvTickers.length > 0) {
    try {
      const tvRes = await fetch("https://scanner.tradingview.com/global/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbols: { tickers: tvTickers },
          columns: ["name", "close", "change", "currency", "exchange"],
        }),
        signal: AbortSignal.timeout(4000),
      });
      if (tvRes.ok) {
        const tvJson: any = await tvRes.json();
        const row = (tvJson?.data || []).find((r: any) => r.d && typeof r.d[1] === "number" && r.d[1] > 0);
        if (row) {
          const rawPrice = row.d[1];
          const changePct = typeof row.d[2] === "number" ? row.d[2] : 0;
          const ccy = row.d[3] || "USD";
          const fx = ccy !== "INR" ? await fetchLiveFxRateToInr(ccy) : 1;
          if (fx && fx > 0) {
            const price = Math.round(rawPrice * fx * 100) / 100;
            const prevClose = changePct !== 0 ? Math.round((price / (1 + changePct / 100)) * 100) / 100 : undefined;
            return {
              price,
              prevClose,
              symbol: candidates[0],
              isin: isin || undefined,
            };
          }
        }
      }
    } catch {}
  }

  // 4. Last-Resort Fallback: Marketstack EOD Latest (only if MARKETSTACK_API_KEY is set; conserves 100 req/mo limit)
  const marketstackKey = process.env.MARKETSTACK_API_KEY;
  if (marketstackKey && candidates.length > 0) {
    try {
      const msSym = candidates[0];
      const msRes = await fetch(
        `https://api.marketstack.com/v2/eod/latest?access_key=${encodeURIComponent(marketstackKey)}&symbols=${encodeURIComponent(msSym)}`,
        { signal: AbortSignal.timeout(4000) }
      );
      if (msRes.ok) {
        const msData: any = await msRes.json();
        const item = msData?.data?.[0];
        if (item && typeof item.close === "number" && item.close > 0) {
          const ccy = item.price_currency || "USD";
          const fx = ccy !== "INR" ? await fetchLiveFxRateToInr(ccy) : 1;
          if (fx && fx > 0) {
            const price = Math.round(item.close * fx * 100) / 100;
            const prevClose = typeof item.open === "number" && item.open > 0 ? Math.round(item.open * fx * 100) / 100 : undefined;
            return { price, prevClose, symbol: msSym, isin: isin || undefined };
          }
        }
      }
    } catch {}
  }

  return null;
}

// ──────────────────────────────────────────
// Dedicated Crypto Price Fetcher (CoinGecko + Yahoo Finance)
// ──────────────────────────────────────────

/**
 * Dynamically resolves a crypto name/ticker to its CoinGecko ID and ticker symbol.
 * Uses CoinGecko's search API — zero hardcoded coin maps.
 */
// ──────────────────────────────────────────
// High-Accuracy Crypto Price Engine
// ──────────────────────────────────────────

const CRYPTO_META_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const cryptoMetaCache = new Map<string, { coinId: string | null; symbol: string | null; candidates: string[]; expiresAt: number }>();

function roundInrCryptoPrice(val: number): number {
  if (!Number.isFinite(val) || val <= 0) return 0;
  if (val >= 1) return Math.round(val * 100) / 100;
  if (val >= 0.0001) return Math.round(val * 1e6) / 1e6;
  return Math.round(val * 1e8) / 1e8;
}

async function resolveCryptoMeta(
  nameOrTicker: string,
  knownTicker?: string
): Promise<{ coinId: string | null; symbol: string | null; candidates: string[] }> {
  if (!nameOrTicker && !knownTicker) return { coinId: null, symbol: null, candidates: [] };

  const raw = (nameOrTicker || knownTicker || '').trim().toLowerCase();
  const cacheKey = `${raw}|${(knownTicker || '').trim().toUpperCase()}`;
  const cached = cryptoMetaCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { coinId: cached.coinId, symbol: cached.symbol, candidates: [...cached.candidates] };
  }

  // Extract parenthetical ticker e.g. "Bitcoin (BTC)" -> "btc", strip pair/exchange suffixes
  const parenMatch = raw.match(/\(([a-z0-9]{2,12})\)/i);
  const withoutParens = raw.replace(/\([^)]*\)/g, ' ');
  const strippedPair = withoutParens
    .replace(/[-/](inr|usdt|usdc|usd|busd)\b/gi, '')
    .replace(/(usdt|usdc|busd)$/i, (m, _p, offset, str) => (offset >= 2 && str.length > m.length + 1 ? '' : m))
    .replace(/\s+[-–—:]\s+(spot|coindcx|wazirx|binance|coinbase|coinswitch|mudrex|zebpay|kraken|okx).*$/i, '');

  const clean = strippedPair
    .replace(/\b(coin|token|crypto|cryptocurrency|currency)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const candidates: string[] = [];
  const addSym = (s?: string | null) => {
    if (!s) return;
    const upper = s.trim().toUpperCase().replace(/[-/](INR|USDT|USDC|USD)$/i, '');
    if (upper.length >= 2 && upper.length <= 14 && !candidates.includes(upper)) {
      candidates.push(upper);
    }
  };

  if (knownTicker) addSym(knownTicker);
  if (parenMatch?.[1]) addSym(parenMatch[1]);

  if (/^[a-z0-9]{2,14}$/i.test(clean)) {
    addSym(clean);
  }

  if (!clean || clean.length < 2) return { coinId: null, symbol: candidates[0] || null, candidates };

  let coinId: string | null = null;
  let resolvedSymbol: string | null = null;

  // 1. Dynamic CoinGecko Search (covers 14,000+ active crypto tokens)
  try {
    const searchRes = await fetch(
      `https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(clean)}`,
      { signal: AbortSignal.timeout(3500) }
    );
    if (searchRes.ok) {
      const data: any = await searchRes.json();
      const coins = data?.coins;
      if (coins && coins.length > 0) {
        const upperClean = clean.toUpperCase();
        const exact = coins.find((c: any) =>
          c.symbol?.toUpperCase() === upperClean ||
          c.name?.toLowerCase() === clean
        );
        const chosen = exact || coins[0];
        if (chosen?.symbol) {
          coinId = chosen.id || null;
          resolvedSymbol = chosen.symbol.toUpperCase();
          addSym(resolvedSymbol);
        }
      }
    }
  } catch { }

  // 2. Dynamic Yahoo Finance Search fallback for crypto pairs
  if (!resolvedSymbol) {
    try {
      const ySearchRes = await fetch(
        `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(clean)}&quotesCount=6`,
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(3500) }
      );
      if (ySearchRes.ok) {
        const yData: any = await ySearchRes.json();
        const quotes = yData?.quotes || [];
        const cryptoQuote = quotes.find((q: any) =>
          q.quoteType === 'CRYPTOCURRENCY' ||
          (q.symbol && (q.symbol.endsWith('-USD') || q.symbol.endsWith('-INR')))
        );
        if (cryptoQuote?.symbol) {
          const base = cryptoQuote.symbol.replace(/-(USD|INR)$/, '').toUpperCase();
          addSym(base);
          resolvedSymbol = base;
        }
      }
    } catch { }
  }

  addSym(clean);

  const result = {
    coinId,
    symbol: resolvedSymbol || candidates[0] || clean.toUpperCase(),
    candidates,
  };
  cryptoMetaCache.set(cacheKey, { ...result, expiresAt: Date.now() + CRYPTO_META_CACHE_TTL_MS });
  return result;
}

let lastKnownLiveUsdInrRate: number | null = null;
let lastUsdInrFetchedAt = 0;
let lastKnownUsdRatesTable: Record<string, number> | null = null;
let lastUsdRatesFetchedAt = 0;

async function getUsdFxTable(): Promise<Record<string, number> | null> {
  const now = Date.now();
  if (lastKnownUsdRatesTable && now - lastUsdRatesFetchedAt < 10 * 60 * 1000) {
    return lastKnownUsdRatesTable;
  }

  // 1. Primary: Open Exchange Rates (150+ currencies including INR)
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      if (data?.rates && typeof data.rates.INR === 'number' && data.rates.INR > 0) {
        lastKnownUsdRatesTable = data.rates;
        lastUsdRatesFetchedAt = now;
        lastKnownLiveUsdInrRate = data.rates.INR;
        lastUsdInrFetchedAt = now;
        return data.rates;
      }
    }
  } catch { }

  // 2. Secondary: Fawazahmed0 Currency API (150+ currencies)
  try {
    const res = await fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json', {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      if (data?.usd && typeof data.usd.inr === 'number' && data.usd.inr > 0) {
        const upperRates: Record<string, number> = {};
        for (const [k, v] of Object.entries(data.usd)) {
          if (typeof v === 'number' && v > 0) upperRates[k.toUpperCase()] = v;
        }
        lastKnownUsdRatesTable = upperRates;
        lastUsdRatesFetchedAt = now;
        lastKnownLiveUsdInrRate = upperRates.INR;
        lastUsdInrFetchedAt = now;
        return upperRates;
      }
    }
  } catch { }

  return lastKnownUsdRatesTable;
}

/**
 * Converts any world currency (USD, EUR, GBP, GBp pence, JPY, HKD, CAD, AUD, SGD, CHF, etc.) to INR.
 */
async function fetchLiveFxRateToInr(currency: string): Promise<number | null> {
  if (!currency) return 1;
  const raw = currency.trim();
  if (raw === 'INR') return 1;

  // Handle Yahoo Finance minor-unit currencies (pence, agorot, South African cents)
  let divisor = 1;
  let norm = raw.toUpperCase();
  if (raw === 'GBp' || raw === 'GBX') {
    norm = 'GBP';
    divisor = 100;
  } else if (raw === 'ILA') {
    norm = 'ILS';
    divisor = 100;
  } else if (raw === 'ZAc') {
    norm = 'ZAR';
    divisor = 100;
  }

  if (norm === 'USD') {
    const usd = await fetchLiveUsdInrRate();
    return usd && usd > 0 ? usd / divisor : null;
  }

  const table = await getUsdFxTable();
  if (table && typeof table.INR === 'number' && typeof table[norm] === 'number' && table[norm] > 0) {
    return (table.INR / table[norm]) / divisor;
  }

  // Fallback: Yahoo Finance direct FX pair (e.g. EURINR=X, GBPINR=X, JPYINR=X)
  try {
    const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(norm)}INR=X`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      const rate = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
      if (typeof rate === 'number' && rate > 0) {
        return rate / divisor;
      }
    }
  } catch { }

  // 2. Secondary: Frankfurter v1 ECB live reference exchange rate
  try {
    const res = await fetch(`https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(norm)}&symbols=INR`, {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      const rate = data?.rates?.INR;
      if (typeof rate === 'number' && rate > 0) {
        return rate / divisor;
      }
    }
  } catch { }

  // 3. Fallback: Legacy Frankfurter endpoint
  try {
    const res = await fetch(`https://api.frankfurter.app/latest?from=${encodeURIComponent(norm)}&to=INR`, {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      const rate = data?.rates?.INR;
      if (typeof rate === 'number' && rate > 0) {
        return rate / divisor;
      }
    }
  } catch { }

  console.warn(`[FX] All live FX providers failed for ${norm}/INR`);
  return null;
}

async function fetchLiveUsdInrRate(): Promise<number | null> {
  const now = Date.now();
  if (lastKnownLiveUsdInrRate !== null && now - lastUsdInrFetchedAt < 10 * 60 * 1000) {
    return lastKnownLiveUsdInrRate;
  }

  // 1. Primary: Yahoo Finance live forex spot USDINR=X
  try {
    const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/USDINR=X', {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      const rate = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
      if (typeof rate === 'number' && rate > 0) {
        lastKnownLiveUsdInrRate = rate;
        lastUsdInrFetchedAt = now;
        return rate;
      }
    }
  } catch { }

  // 2. Secondary: Open Exchange Rates public live feed
  try {
    const res = await fetch('https://open.er-api.com/v6/latest/USD', {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      const rate = data?.rates?.INR;
      if (typeof rate === 'number' && rate > 0) {
        lastKnownLiveUsdInrRate = rate;
        lastUsdInrFetchedAt = now;
        return rate;
      }
    }
  } catch { }

  // 3. Tertiary: Frankfurter v1 European Central Bank live reference exchange rate
  try {
    const res = await fetch('https://api.frankfurter.dev/v1/latest?base=USD&symbols=INR', {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      const rate = data?.rates?.INR;
      if (typeof rate === 'number' && rate > 0) {
        lastKnownLiveUsdInrRate = rate;
        lastUsdInrFetchedAt = now;
        return rate;
      }
    }
  } catch { }

  // 4. Quaternary: Legacy Frankfurter fallback
  try {
    const res = await fetch('https://api.frankfurter.app/latest?from=USD&to=INR', {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      const rate = data?.rates?.INR;
      if (typeof rate === 'number' && rate > 0) {
        lastKnownLiveUsdInrRate = rate;
        lastUsdInrFetchedAt = now;
        return rate;
      }
    }
  } catch { }

  // 4. Quaternary: Fawazahmed0 Currency API (free CDN-backed live FX)
  try {
    const res = await fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json', {
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const data: any = await res.json();
      const rate = data?.usd?.inr;
      if (typeof rate === 'number' && rate > 0) {
        lastKnownLiveUsdInrRate = rate;
        lastUsdInrFetchedAt = now;
        return rate;
      }
    }
  } catch { }

  // 5. In-memory session cache: uses last verified live rate fetched from market
  if (lastKnownLiveUsdInrRate !== null && lastKnownLiveUsdInrRate > 0) {
    return lastKnownLiveUsdInrRate;
  }

  console.warn('[FX] All live USD/INR providers failed');
  return null;
}

async function fetchCryptoPrice(
  name: string,
  knownTicker?: string
): Promise<{ price: number; prevClose?: number; symbol?: string } | null> {
  const { coinId, symbol, candidates } = await resolveCryptoMeta(name, knownTicker);
  const targets: string[] = [];
  if (symbol && !targets.includes(symbol)) targets.push(symbol);
  for (const c of candidates) {
    if (!targets.includes(c)) targets.push(c);
  }
  if (targets.length === 0) targets.push(name.trim().toUpperCase());

  const freeCryptoKey = process.env.FREECRYPTOAPI_KEY;

  for (const targetSymbol of targets.slice(0, 3)) {
    // ── Tier 0: FreeCryptoAPI (100,000 req/mo, Binance-matched precision, USD -> live INR) ──
    if (freeCryptoKey) {
      try {
        const fcRes = await fetch(
          `https://api.freecryptoapi.com/v1/getData?symbol=${encodeURIComponent(targetSymbol)}`,
          { headers: { Authorization: `Bearer ${freeCryptoKey}` }, signal: AbortSignal.timeout(3500) }
        );
        if (fcRes.ok) {
          const fcData: any = await fcRes.json();
          const item = fcData?.symbols?.[0];
          const usdPrice = parseFloat(item?.last);
          if (!isNaN(usdPrice) && usdPrice > 0) {
            const usdInr = await fetchLiveUsdInrRate();
            if (usdInr && usdInr > 0) {
              const inrPrice = roundInrCryptoPrice(usdPrice * usdInr);
              const changePct = parseFloat(item?.daily_change_percentage || '0');
              const prevClose = changePct !== 0 ? roundInrCryptoPrice(inrPrice / (1 + changePct / 100)) : undefined;
              if (inrPrice > 0) return { price: inrPrice, prevClose, symbol: `${targetSymbol}-USD` };
            }
          }
        }
      } catch { }
    }

    // ── Tier 1: Binance Vision & OKX Global Spot API (closest zero-key match to FreeCryptoAPI) ──
    try {
      const bRes = await fetch(
        `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(targetSymbol)}USDT`,
        { signal: AbortSignal.timeout(3000) }
      );
      if (bRes.ok) {
        const bData: any = await bRes.json();
        const usdPrice = parseFloat(bData.lastPrice);
        if (!isNaN(usdPrice) && usdPrice > 0) {
          const usdInr = await fetchLiveUsdInrRate();
          if (usdInr && usdInr > 0) {
            const inrPrice = roundInrCryptoPrice(usdPrice * usdInr);
            const changePct = parseFloat(bData.priceChangePercent || '0');
            const prevClose = changePct !== 0 ? roundInrCryptoPrice(inrPrice / (1 + changePct / 100)) : undefined;
            if (inrPrice > 0) return { price: inrPrice, prevClose, symbol: `${targetSymbol}USDT` };
          }
        }
      }
    } catch { }

    try {
      const okxRes = await fetch(
        `https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(targetSymbol)}-USDT`,
        { signal: AbortSignal.timeout(3000) }
      );
      if (okxRes.ok) {
        const okxJson: any = await okxRes.json();
        const ticker = okxJson?.data?.[0];
        const usdPrice = parseFloat(ticker?.last);
        if (!isNaN(usdPrice) && usdPrice > 0) {
          const usdInr = await fetchLiveUsdInrRate();
          if (usdInr && usdInr > 0) {
            const inrPrice = roundInrCryptoPrice(usdPrice * usdInr);
            const openUsd = parseFloat(ticker?.open24h);
            const prevClose = !isNaN(openUsd) && openUsd > 0 ? roundInrCryptoPrice(openUsd * usdInr) : undefined;
            if (inrPrice > 0) return { price: inrPrice, prevClose, symbol: `${targetSymbol}-USDT` };
          }
        }
      }
    } catch { }

    // ── Tier 2: Coinbase Exchange Stats API (USD -> live INR, zero-key, US-friendly) ──
    if (targetSymbol !== 'USDT' && targetSymbol !== 'USDC') {
      try {
        const cbRes = await fetch(
          `https://api.exchange.coinbase.com/products/${encodeURIComponent(targetSymbol)}-USD/stats`,
          { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(3000) }
        );
        if (cbRes.ok) {
          const cbData: any = await cbRes.json();
          const usdPrice = parseFloat(cbData?.last);
          if (!isNaN(usdPrice) && usdPrice > 0) {
            const usdInr = await fetchLiveUsdInrRate();
            if (usdInr && usdInr > 0) {
              const inrPrice = roundInrCryptoPrice(usdPrice * usdInr);
              const openUsd = parseFloat(cbData?.open);
              const prevClose = !isNaN(openUsd) && openUsd > 0 ? roundInrCryptoPrice(openUsd * usdInr) : undefined;
              if (inrPrice > 0) return { price: inrPrice, prevClose, symbol: `${targetSymbol}-USD` };
            }
          }
        }
      } catch { }
    }

    // ── Tier 3: KuCoin Public Spot API (covers long-tail altcoins & memecoins) ──
    try {
      const kcRes = await fetch(
        `https://api.kucoin.com/api/v1/market/stats?symbol=${encodeURIComponent(targetSymbol)}-USDT`,
        { signal: AbortSignal.timeout(3000) }
      );
      if (kcRes.ok) {
        const kcJson: any = await kcRes.json();
        const kcData = kcJson?.data;
        const usdPrice = parseFloat(kcData?.last);
        if (!isNaN(usdPrice) && usdPrice > 0) {
          const usdInr = await fetchLiveUsdInrRate();
          if (usdInr && usdInr > 0) {
            const inrPrice = roundInrCryptoPrice(usdPrice * usdInr);
            const changeRate = parseFloat(kcData?.changeRate || '0');
            const prevClose = changeRate !== 0 ? roundInrCryptoPrice(inrPrice / (1 + changeRate)) : undefined;
            if (inrPrice > 0) return { price: inrPrice, prevClose, symbol: `${targetSymbol}-USDT` };
          }
        }
      }
    } catch { }

    // ── Tier 4: Yahoo Finance Direct -INR Crypto Pair ──
    try {
      const yRes = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(targetSymbol)}-INR`,
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(3500) }
      );
      if (yRes.ok) {
        const d: any = await yRes.json();
        const meta = d?.chart?.result?.[0]?.meta;
        if (meta && typeof meta.regularMarketPrice === 'number' && meta.regularMarketPrice > 0) {
          const price = roundInrCryptoPrice(meta.regularMarketPrice);
          const change =
            typeof meta.fulldayChange === 'number'
              ? meta.fulldayChange
              : typeof meta.regularMarketChange === 'number'
              ? meta.regularMarketChange
              : undefined;
          const prevClose = change !== undefined ? price - change : (meta.previousClose || meta.chartPreviousClose);
          return { price, prevClose, symbol: `${targetSymbol}-INR` };
        }
      }
    } catch { }

    // ── Tier 5: TradingView Crypto Multi-Exchange Scanner ──
    try {
      const tvRes = await fetch('https://scanner.tradingview.com/crypto/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: {
            tickers: [
              `BINANCE:${targetSymbol}USDT`,
              `BYBIT:${targetSymbol}USDT`,
              `GATEIO:${targetSymbol}USDT`,
              `MEXC:${targetSymbol}USDT`,
              `KUCOIN:${targetSymbol}USDT`,
              `OKX:${targetSymbol}USDT`,
              `COINBASE:${targetSymbol}USD`,
            ],
          },
          columns: ['close', 'change', 'description'],
        }),
        signal: AbortSignal.timeout(3500),
      });
      if (tvRes.ok) {
        const tvData: any = await tvRes.json();
        const rows: any[] = tvData?.data || [];
        const best = rows.find((r) => r.d && typeof r.d[0] === 'number' && r.d[0] > 0);
        if (best) {
          const usdPrice = best.d[0];
          const changePct = best.d[1] || 0;
          const usdInr = await fetchLiveUsdInrRate();
          if (usdInr && usdInr > 0) {
            const inrPrice = roundInrCryptoPrice(usdPrice * usdInr);
            const prevClose = changePct !== 0 ? roundInrCryptoPrice(inrPrice / (1 + changePct / 100)) : undefined;
            if (inrPrice > 0) return { price: inrPrice, prevClose, symbol: best.s };
          }
        }
      }
    } catch { }

    // ── Tier 6: CoinGecko INR Simple Price ──
    const geckoIds = [coinId, targetSymbol.toLowerCase()].filter(Boolean);
    for (const gid of geckoIds) {
      try {
        const res = await fetch(
          `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(String(gid))}&vs_currencies=inr&include_24hr_change=true`,
          { signal: AbortSignal.timeout(3000) }
        );
        if (res.ok) {
          const data: any = await res.json();
          const coinData = data?.[gid as string];
          if (coinData && typeof coinData.inr === 'number' && coinData.inr > 0) {
            const price = roundInrCryptoPrice(coinData.inr);
            const changePct = coinData.inr_24h_change || 0;
            const prevClose = changePct !== 0 ? roundInrCryptoPrice(price / (1 + changePct / 100)) : undefined;
            return { price, prevClose, symbol: (gid as string).toUpperCase() };
          }
        }
      } catch { }
    }

    // ── Tier 7: Domestic Indian Exchange (CoinDCX) Fallback ──
    try {
      const dcxRes = await fetch('https://api.coindcx.com/exchange/ticker', {
        signal: AbortSignal.timeout(3000),
      });
      if (dcxRes.ok) {
        const list: any[] = await dcxRes.json();
        const match = list.find((t: any) => t.market === `${targetSymbol}INR`);
        if (match && typeof match.last_price === 'string' && parseFloat(match.last_price) > 0) {
          const price = roundInrCryptoPrice(parseFloat(match.last_price));
          const changePct = parseFloat(match.change_24_hour || '0');
          const prevClose = changePct !== 0 ? roundInrCryptoPrice(price / (1 + changePct / 100)) : undefined;
          return { price, prevClose, symbol: match.market };
        }
      }
    } catch { }

    // ── Tier 8: Yahoo Finance USD Fallback ──
    try {
      const chartRes = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(targetSymbol)}-USD`,
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(3500) }
      );
      if (chartRes.ok) {
        const data: any = await chartRes.json();
        const meta = data?.chart?.result?.[0]?.meta;
        if (meta && typeof meta.regularMarketPrice === 'number' && meta.regularMarketPrice > 0) {
          const usdInr = await fetchLiveUsdInrRate();
          if (usdInr && usdInr > 0) {
            const price = roundInrCryptoPrice(meta.regularMarketPrice * usdInr);
            const change =
              typeof meta.fulldayChange === 'number'
                ? meta.fulldayChange * usdInr
                : typeof meta.regularMarketChange === 'number'
                ? meta.regularMarketChange * usdInr
                : undefined;
            const prevClose = change !== undefined ? price - change : undefined;
            return { price, prevClose, symbol: `${targetSymbol}-USD` };
          }
        }
      }
    } catch { }
  }

  return null;
}

function parseMfNavDate(dateStr: string): Date | null {
  if (!dateStr) return null;
  const parts = dateStr.trim().split(/[-/]/);
  if (parts.length === 3) {
    const d = parseInt(parts[0], 10);
    let m: number;
    const months: Record<string, number> = {
      jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
      jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
    };
    const mStr = parts[1].toLowerCase().slice(0, 3);
    if (months[mStr] !== undefined) {
      m = months[mStr];
    } else {
      m = parseInt(parts[1], 10) - 1;
    }
    const y = parseInt(parts[2], 10);
    if (!isNaN(d) && !isNaN(m) && !isNaN(y)) {
      return new Date(y, m, d);
    }
  }
  const f = new Date(dateStr);
  return isNaN(f.getTime()) ? null : f;
}

export function stripBrokerSuffix(name: string): string {
  if (!name) return '';
  const cleaned = name.replace(/\.{2,}$/, '').trim();
  const dashParts = cleaned.split(/\s+[-–—:]\s+/);
  if (dashParts.length > 1 && dashParts[0].trim().length >= 4) {
    const lastPart = dashParts[dashParts.length - 1].trim();
    const trailingWords = lastPart.split(/\s+/);
    // If trailing segment is an attached broker classification tag (<= 3 words) and not a plan type
    if (trailingWords.length <= 3 && !/\b(growth|direct|regular|idcw|dividend|plan)\b/i.test(lastPart)) {
      return dashParts.slice(0, -1).join(' ').trim();
    }
  }
  return cleaned;
}

export function sanitizeTruncatedSchemeName(name: string): string {
  if (!name) return '';
  let cleaned = stripBrokerSuffix(name);
  // Trim trailing unclosed brackets or punctuation (e.g. "Edelweiss Emerging Markets (")
  cleaned = cleaned.replace(/[\s\(\[\{/\\:,\.\-]+$/, '').trim();
  // Expand common truncated abbreviations from statement feeds:
  cleaned = cleaned
    .replace(/\bgrc\b/gi, 'growth')
    .replace(/\bgrowt\b/gi, 'growth')
    .replace(/\bfun\b/gi, 'fund')
    .replace(/\bdir\b/gi, 'direct')
    .replace(/\breg\b/gi, 'regular')
    .replace(/\bpl\b/gi, 'plan')
    .replace(/\bopp\b|\boppo\b/gi, 'opportunities')
    .replace(/\bmkt\b|\bmkts\b/gi, 'markets')
    .replace(/\bidx\b/gi, 'index')
    .replace(/\beq\b/gi, 'equity');
  return cleaned;
}

export function canonicalizeMfQuery(q: string): string {
  return q
    .toLowerCase()
    .replace(/\bppfas\b/g, 'parag parikh')
    .replace(/\breliance\b/g, 'nippon india')
    .replace(/\bidfc\b/g, 'bandhan')
    .replace(/\bl&t\b|\blnt\b/g, 'hsbc')
    .replace(/\bdspbr\b|\bdsp\s+blackrock\b/g, 'dsp')
    .replace(/\bft\b|\bfranklin\s+templeton\b/g, 'franklin')
    .replace(/\babsl\b|\bbirla\s+sun\s+life\b/g, 'aditya birla sun life');
}

export interface AmcDefinition {
  id: string;
  name: string;
  aliases: string[];
}

// Deprecated static list retained empty for type-safety; all matching is now dynamic
export const INDIAN_AMCS: AmcDefinition[] = [];

/**
 * Dynamically extract fund house / brand tokens from any scheme or query text.
 * No hardcoded AMC lists or keyword assumptions needed.
 */
export function extractBrandTokens(text: string): string[] {
  if (!text) return [];
  const clean = text
    .toLowerCase()
    .replace(/^(name\s+of\s+(the\s+)?scheme|scheme\s*name|scheme)\s*[:：]\s*/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();
  const tokens = clean.split(/\s+/).filter(Boolean);
  const brandTokens: string[] = [];
  const boundaryWords = new Set([
    'fund', 'scheme', 'plan', 'option', 'growth', 'direct', 'regular', 'idcw', 'dividend',
    'cap', 'flexicap', 'smallcap', 'midcap', 'largecap', 'multicap', 'elss', 'index',
    'equity', 'debt', 'hybrid', 'liquid', 'arbitrage', 'overnight', 'gilt', 'bond',
    'bluechip', 'opportunities', 'tax', 'saver', 'advantage', 'focused', 'dynamic', 'etf',
    'active', 'passive', 'yield', 'asset', 'allocation', 'balanced', 'value', 'contra'
  ]);
  for (const t of tokens) {
    if (boundaryWords.has(t)) break;
    brandTokens.push(t);
  }
  return brandTokens.slice(0, 3);
}

export function detectAmcFromText(text: string): AmcDefinition | null {
  const brand = extractBrandTokens(text);
  if (brand.length > 0) {
    const id = brand.join('_');
    const name = brand.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    return { id, name, aliases: brand };
  }
  return null;
}

export const ALL_INDIAN_AMCS = [
  { id: '360_one', names: ['360 one', 'iifl'] },
  { id: 'abakkus', names: ['abakkus'] },
  { id: 'aditya_birla', names: ['aditya birla', 'birla', 'absl'] },
  { id: 'alphagrep', names: ['alphagrep'] },
  { id: 'angel_one', names: ['angel one'] },
  { id: 'axis', names: ['axis'] },
  { id: 'bajaj', names: ['bajaj finserv', 'bajaj'] },
  { id: 'bandhan', names: ['bandhan', 'idfc'] },
  { id: 'bank_of_india', names: ['bank of india', 'boi'] },
  { id: 'baroda_bnp', names: ['baroda bnp', 'baroda', 'bnp paribas'] },
  { id: 'canara_robeco', names: ['canara robeco', 'canara'] },
  { id: 'capitalmind', names: ['capitalmind'] },
  { id: 'choice', names: ['choice'] },
  { id: 'dsp', names: ['dsp'] },
  { id: 'edelweiss', names: ['edelweiss'] },
  { id: 'franklin', names: ['franklin templeton', 'franklin'] },
  { id: 'groww', names: ['groww'] },
  { id: 'hdfc', names: ['hdfc'] },
  { id: 'helios', names: ['helios'] },
  { id: 'hsbc', names: ['hsbc'] },
  { id: 'icici', names: ['icici prudential', 'icici'] },
  { id: 'invesco', names: ['invesco'] },
  { id: 'iti', names: ['iti'] },
  { id: 'jio_blackrock', names: ['jio blackrock', 'jio'] },
  { id: 'jm_financial', names: ['jm financial', 'jm'] },
  { id: 'kotak', names: ['kotak mahindra', 'kotak'] },
  { id: 'lakshya', names: ['lakshya'] },
  { id: 'lic', names: ['lic mutual', 'lic'] },
  { id: 'mahindra_manulife', names: ['mahindra manulife', 'mahindra', 'manulife'] },
  { id: 'mirae', names: ['mirae asset', 'mirae'] },
  { id: 'monarch', names: ['monarch'] },
  { id: 'motilal', names: ['motilal oswal', 'motilal', 'moamc'] },
  { id: 'navi', names: ['navi'] },
  { id: 'nippon', names: ['nippon india', 'nippon', 'reliance mutual'] },
  { id: 'nj', names: ['nj mutual', 'nj'] },
  { id: 'old_bridge', names: ['old bridge'] },
  { id: 'ppfas', names: ['parag parikh', 'ppfas'] },
  { id: 'pgim', names: ['pgim india', 'pgim'] },
  { id: 'quant', names: ['quant mutual', 'quant'] },
  { id: 'quantum', names: ['quantum mutual', 'quantum'] },
  { id: 'samco', names: ['samco'] },
  { id: 'sbi', names: ['sbi', 'state bank of india'] },
  { id: 'shriram', names: ['shriram'] },
  { id: 'sundaram', names: ['sundaram'] },
  { id: 'tata', names: ['tata'] },
  { id: 'taurus', names: ['taurus'] },
  { id: 'the_wealth_co', names: ['the wealth company'] },
  { id: 'trust', names: ['trust mutual', 'trust'] },
  { id: 'unifi', names: ['unifi'] },
  { id: 'union', names: ['union mutual', 'union'] },
  { id: 'uti', names: ['uti'] },
  { id: 'whiteoak', names: ['whiteoak capital', 'whiteoak'] },
  { id: 'zerodha', names: ['zerodha'] }
];

export const ALL_MF_CATEGORIES = [
  { key: 'multicap', match: /\bmulti[\s-]?cap\b/i },
  { key: 'flexicap', match: /\bflexi[\s-]?cap\b/i },
  { key: 'smallcap', match: /\bsmall[\s-]?cap\b/i },
  { key: 'midcap', match: /\bmid[\s-]?cap\b/i },
  { key: 'largecap', match: /\b(large[\s-]?cap|bluechip)\b/i },
  { key: 'largeandmid', match: /\blarge\s*(?:&|and)\s*mid\b/i },
  { key: 'focused', match: /\bfocused\b/i },
  { key: 'elss', match: /\b(elss|tax\s*saver|tax\s*saving)\b/i },
  { key: 'contra', match: /\b(contra|value)\b/i },
  { key: 'dividendyield', match: /\bdividend\s*yield\b/i },
  { key: 'arbitrage', match: /\barbitrage\b/i },
  { key: 'balancedadvantage', match: /\b(balanced\s*advantage|baf|dynamic\s*asset)\b/i },
  { key: 'liquid', match: /\bliquid\b/i },
  { key: 'overnight', match: /\bovernight\b/i },
  { key: 'gilt', match: /\bgilt\b/i },
  { key: 'corporatebond', match: /\bcorporate\s*bond\b/i },
  { key: 'defence', match: /\b(defence|defense)\b/i },
  { key: 'digital', match: /\b(digital\s*fund|technology\s*fund|tech\s*fund|information\s*technology)\b/i },
  { key: 'pharma', match: /\b(pharma|healthcare)\b/i },
  { key: 'auto', match: /\bauto\b/i },
  { key: 'banking', match: /\b(banking\s*fund|banking\s*and\s*financial|financial\s*services\s*fund|psu\s*bank\s*fund)\b/i },
  { key: 'infra', match: /\b(infra|infrastructure)\b/i },
  { key: 'energy', match: /\b(energy|power)\b/i },
  { key: 'consumption', match: /\b(consumption|consumer)\b/i },
  { key: 'index', match: /\b(index|nifty|sensex)\b/i },
  { key: 'gold', match: /\bgold\b/i },
  { key: 'silver', match: /\bsilver\b/i },
];

export const MF_CATEGORY_EXCLUSIVE_WORDS = [
  { key: 'emerging', regex: /\bemerging\b|emerging/i },
  { key: 'balanced', regex: /\b(balanced|advantage|baf)\b|balanced|advantage/i },
  { key: 'arbitrage', regex: /\barbitrage\b|arbitrage/i },
  { key: 'liquid', regex: /\bliquid\b|liquid/i },
  { key: 'overnight', regex: /\bovernight\b|overnight/i },
  { key: 'gilt', regex: /\bgilt\b|gilt/i },
  { key: 'smallcap', regex: /\bsmall[\s-]?cap\b|smallcap/i },
  { key: 'midcap', regex: /\bmid[\s-]?cap\b|midcap/i },
  { key: 'largecap', regex: /\b(large[\s-]?cap|bluechip)\b|largecap|bluechip/i },
  { key: 'flexicap', regex: /\bflexi[\s-]?cap\b|flexicap/i },
  { key: 'multicap', regex: /\bmulti[\s-]?cap\b|multicap/i },
  { key: 'elss', regex: /\b(elss|tax[\s-]?saver)\b|elss|taxsaver/i },
  { key: 'pharma', regex: /\b(pharma|healthcare)\b|pharma|healthcare/i },
  { key: 'tech', regex: /\b(tech|technology|digital)\b|tech|technology|digital/i },
  { key: 'defence', regex: /\b(defence|defense)\b|defence|defense/i },
  { key: 'banking', regex: /\b(banking|bank|financial)\b|banking|financial/i },
  { key: 'infra', regex: /\b(infra|infrastructure)\b|infra|infrastructure/i },
  { key: 'gold', regex: /\bgold\b|gold/i },
  { key: 'silver', regex: /\bsilver\b|silver/i },
  { key: 'focused', regex: /\bfocused\b|focused/i },
  { key: 'contra', regex: /\b(contra|value)\b|contra|value/i }
];

export function isMfCandidateCompatible(candName: string, queryName: string): boolean {
  if (!candName || !queryName) return true;
  const c = candName.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const q = queryName.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  // Strip common AMC corporate words from query to prevent false category clashes (e.g. 'Bank', 'Financial', 'Services')
  const qSchemeOnly = q
    .replace(/\b(state\s*bank\s*of\s*india|canara\s*bank|bank\s*of\s*india|financial\s*services|asset\s*management|mutual\s*fund|amc)\b/gi, ' ')
    .trim();

  // 1. Differentiator patterns: major specific index strategies
  const STRATEGY_DIFFERENTIATORS = [
    { key: 'momentum', regex: /\bmomentum\b/i },
    { key: 'lowvol', regex: /\b(low\s*vol(?:atility)?|alpha)\b/i },
    { key: 'equalweight', regex: /\bequal\s*weight\b/i },
    { key: 'next50', regex: /\bnext\s*50\b/i },
    { key: 'etf', regex: /\b(etf|exchange\s*traded)\b/i },
  ];

  for (const diff of STRATEGY_DIFFERENTIATORS) {
    const inCand = diff.regex.test(c);
    const inQuery = diff.regex.test(qSchemeOnly);
    if (inCand !== inQuery) return false;
  }

  // 2. Cap-size Mutual Fund Exclusivity (e.g. Small Cap vs Mid Cap vs Large Cap vs Flexi Cap)
  const CAP_CATEGORIES = [
    { key: 'smallcap', regex: /\bsmall\s*cap\b/i },
    { key: 'midcap', regex: /\bmid\s*cap\b/i },
    { key: 'largecap', regex: /\b(large\s*cap|blue\s*chip)\b/i },
    { key: 'flexicap', regex: /\bflexi\s*cap\b/i },
    { key: 'multicap', regex: /\bmulti\s*cap\b/i },
    { key: 'arbitrage', regex: /\barbitrage\b/i },
    { key: 'liquid', regex: /\bliquid\b/i },
    { key: 'overnight', regex: /\bovernight\b/i },
    { key: 'elss', regex: /\b(elss|tax\s*saver)\b/i },
  ];

  for (const cat of CAP_CATEGORIES) {
    const inCand = cat.regex.test(c);
    const inQuery = cat.regex.test(qSchemeOnly);
    // If the query explicitly specifies this cap category (e.g. "Small Cap"), the candidate MUST also have it!
    if (inQuery && !inCand) return false;
    // Conversely, if candidate has "Small Cap" but query explicitly asked for "Large Cap" or "Mid Cap", reject
    if (inCand && !inQuery) {
      const hasOtherCap = CAP_CATEGORIES.some((other) => other.key !== cat.key && other.regex.test(qSchemeOnly));
      if (hasOtherCap) return false;
    }
  }

  // 3. Direct vs Regular Plan
  const wantsDirect = /\b(direct|dir)\b/i.test(q);
  const wantsRegular = /\b(regular|reg)\b/i.test(q);
  const isDirect = /\bdirect\b/i.test(c);
  const isRegular = /\bregular\b/i.test(c);
  if (wantsDirect && isRegular) return false;
  if (wantsRegular && isDirect) return false;

  // 4. Growth vs IDCW
  const wantsIdcw = /\b(idcw|dividend|payout|reinvestment)\b/i.test(q);
  const wantsGrowth = /\b(growth|gr)\b/i.test(q);
  const isIdcw = /\b(idcw|dividend|payout|reinvestment)\b/i.test(c);
  const isGrowth = /\bgrowth\b/i.test(c);
  if (wantsIdcw && isGrowth) return false;
  if (wantsGrowth && isIdcw) return false;

  return true;
}

export function scoreMfCandidate(
  item: { schemeCode: number; schemeName: string; amc?: string; category?: string; nav?: number },
  rawQuery: string,
  statementPrice?: number,
  notes?: string
): number {
  const stripped = sanitizeTruncatedSchemeName(rawQuery);
  const qClean = stripped.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const sName = item.schemeName || '';
  const sFull = `${sName} ${item.amc || ''} ${item.category || ''}`.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  if (!qClean || !sFull) return 0;
  if (!isMfCandidateCompatible(sName, stripped)) return -400;
  if (sName.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === qClean) return 400;

  // 1. Strict Brand / AMC Matching: Check against all 53 AMCs in India
  let matchedAmc: (typeof ALL_INDIAN_AMCS)[0] | null = null;
  for (const a of ALL_INDIAN_AMCS) {
    if (a.names.some((n) => qClean.includes(n))) {
      matchedAmc = a;
      break;
    }
  }
  if (matchedAmc) {
    const schemeMatchesAmc = matchedAmc.names.some((n) => sFull.includes(n));
    if (!schemeMatchesAmc) return -100; // Reject completely: brand mismatch
  }

  // 2. Strict Category Matching: If query specifies a category, scheme MUST match that category
  let matchedCat: (typeof ALL_MF_CATEGORIES)[0] | null = null;
  const qCategoryClean = qClean
    .replace(/\b(state\s*bank\s*of\s*india|canara\s*bank|bank\s*of\s*india|financial\s*services|asset\s*management|mutual\s*fund|amc)\b/gi, ' ')
    .trim();
  for (const cat of ALL_MF_CATEGORIES) {
    if (cat.match.test(qCategoryClean)) {
      matchedCat = cat;
      if (!cat.match.test(sFull)) {
        return -100; // Reject completely: Category mismatch
      }
      break;
    }
  }

  const stopWords = new Set(['fund', 'scheme', 'plan', 'option', 'growth', 'direct', 'regular', 'idcw', 'dividend', 'amc', 'mutual', 'the', 'of', 'and', '&', '-']);
  const qTokens = qClean.split(/\s+/).filter((t) => t.length >= 2 && !stopWords.has(t));
  const sTokens = new Set(sFull.split(/\s+/).filter((t) => t.length >= 2 && !stopWords.has(t)));

  if (qTokens.length === 0) return 0;

  let matchedTokens = 0;
  for (const qt of qTokens) {
    if (sTokens.has(qt)) {
      matchedTokens++;
    } else {
      for (const st of sTokens) {
        if (st.includes(qt) || qt.includes(st)) {
          matchedTokens += 0.7;
          break;
        }
      }
    }
  }

  const tokenRatio = matchedTokens / qTokens.length;
  // If fewer than 35% of query keywords match, reject
  if (tokenRatio < 0.35) return -50;

  let score = Math.round(tokenRatio * 100);

  // Exact substring match bonus
  if (sFull.includes(qClean)) score += 50;

  // Bonus for matching category
  if (matchedCat && matchedCat.match.test(sFull)) {
    score += 50;
  }

  // Bonus for matching AMC
  if (matchedAmc) {
    score += 40;
  }

  // Direct vs Regular intent (Strict matching checking both query and notes)
  const combinedContext = `${stripped} ${notes || ''}`;
  const wantsDirect = /\b(direct|dir)\b/i.test(combinedContext);
  const wantsRegular = /\b(regular|reg)\b/i.test(combinedContext);
  const isDirect = /\bdirect\b/i.test(sFull);
  const isRegular = /\bregular\b/i.test(sFull);

  if (wantsRegular) {
    if (isRegular) score += 50;
    if (isDirect) return -100; // Reject Direct scheme when Regular is requested
  } else if (wantsDirect) {
    if (isDirect) score += 50;
    if (isRegular) return -100; // Reject Regular scheme when Direct is requested
  }

  // Growth vs IDCW intent (Strict matching checking both query and notes)
  const wantsIdcw = /\b(idcw|dividend|payout|reinvestment)\b/i.test(combinedContext);
  const wantsGrowth = /\b(growth|gr)\b/i.test(combinedContext);
  const isIdcw = /\b(idcw|dividend|payout|reinvestment)\b/i.test(sFull);
  const isGrowth = /\bgrowth\b/i.test(sFull);

  if (wantsIdcw) {
    if (isIdcw) score += 50;
    if (isGrowth) return -100; // Reject Growth when IDCW is requested
  } else if (wantsGrowth) {
    if (isGrowth) score += 50;
    if (isIdcw) return -100; // Reject IDCW when Growth is requested
  }

  // 3. Strict Differentiator Token Guard:
  // Evaluated ONLY against scheme name (sName) so AMFI's category name like "FoF Overseas"
  // does not falsely trigger etf/fof penalties on normal mutual funds!
  const DIFFERENTIATOR_PATTERNS = [
    { key: 'momentum', regex: /\bmomentum\b/i },
    { key: 'lowvol', regex: /\b(low\s*vol(?:atility)?|alpha)\b/i },
    { key: 'equalweight', regex: /\bequal\s*weight\b/i },
    { key: 'quality', regex: /\bquality\b/i },
    { key: 'next50', regex: /\bnext\s*50\b/i },
    { key: '500', regex: /\b500\b/ },
    { key: '150', regex: /\b150\b/ },
    { key: '250', regex: /\b250\b/ },
    { key: '100', regex: /\b100\b/ },
    { key: 'etf', regex: /\b(etf|exchange\s*traded)\b/i },
  ];

  for (const diff of DIFFERENTIATOR_PATTERNS) {
    const inCand = diff.regex.test(sName);
    const inQuery = diff.regex.test(qClean);
    if (inCand && !inQuery) {
      score -= 250; // Candidate has a specific differentiator/strategy NOT in query: massive penalty
    } else if (!inCand && inQuery) {
      score -= 150; // Candidate lacks the specific differentiator requested
    }
  }

  // Statement Price proximity bonus (graduated to differentiate Direct vs Regular plans)
  if (statementPrice && statementPrice > 0 && item.nav && item.nav > 0) {
    const ratio = item.nav / statementPrice;
    const diff = Math.abs(ratio - 1.0);
    if (diff <= 0.02) {
      score += 350; // Near exact match (within 2%)
    } else if (diff <= 0.05) {
      score += 250; // Within 5%
    } else if (diff <= 0.10) {
      score += 150; // Within 10%
    } else if (diff <= 0.20) {
      score += 60;  // Within 20%
    } else if (ratio < 0.60 || ratio > 1.60) {
      score -= 200; // Excessive drift for mutual fund NAV
    }
  }

  return score;
}


function schemeNameSimilarity(a: string, b: string): number {
  const stop = new Set(['fund', 'scheme', 'plan', 'option', 'growth', 'direct', 'regular', 'idcw', 'dividend', 'amc', 'mutual', 'the', 'of', 'and']);
  const tok = (s: string): string[] =>
    (s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !stop.has(t));
  const ta = tok(a);
  const tb = tok(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  let overlap = 0;
  for (const t of ta) if (tb.includes(t)) overlap++;
  for (const t of tb) if (ta.includes(t)) overlap++;
  return (2 * overlap) / (ta.length + tb.length);
}

// ──────────────────────────────────────────
// Official AMFI Daily NAV Engine (Direct from amfiindia.com)
// ──────────────────────────────────────────

interface AmfiTableEntry {
  code: number;
  isin: string;
  name: string;
  baseName: string;
  amc?: string;
  category?: string;
  nav: number;
  date: string;
  isDirect: boolean;
  isGrowth: boolean;
}

let amfiTableCache: {
  timestamp: number;
  isinMap: Map<string, AmfiTableEntry>;
  codeMap: Map<number, AmfiTableEntry>;
  entries: AmfiTableEntry[];
} | null = null;

let amfiFetchPromise: Promise<{
  isinMap: Map<string, AmfiTableEntry>;
  codeMap: Map<number, AmfiTableEntry>;
  entries: AmfiTableEntry[];
} | null> | null = null;

const AMFI_CACHE_DURATION_MS = 15 * 60 * 1000; // 15 min cache for fast responsiveness

async function fetchMfNavInBulkTable(now: number): Promise<{
  timestamp: number;
  isinMap: Map<string, AmfiTableEntry>;
  codeMap: Map<number, AmfiTableEntry>;
  entries: AmfiTableEntry[];
} | null> {
  try {
    const latestRes = await fetch("https://mfnav.in/api/date/latest", {
      headers: AMFI_CLEAN_HEADERS,
      signal: AbortSignal.timeout(5000),
    });
    if (!latestRes.ok) return null;
    const latestJson: any = await latestRes.json();
    const latestDate = typeof latestJson?.latest_nav_date === "string" ? latestJson.latest_nav_date.trim() : "";
    if (!latestDate) return null;

    const isinMap = new Map<string, AmfiTableEntry>();
    const codeMap = new Map<number, AmfiTableEntry>();
    const entries: AmfiTableEntry[] = [];
    const PAGE_SIZE = 10000;

    for (let page = 1; page <= 5; page++) {
      const pageRes = await fetch(
        `https://mfnav.in/api/date/${encodeURIComponent(latestDate)}?page_size=${PAGE_SIZE}&page=${page}`,
        { headers: AMFI_CLEAN_HEADERS, signal: AbortSignal.timeout(10000) }
      );
      if (!pageRes.ok) break;
      const pageJson: any = await pageRes.json();
      const rows: any[] = Array.isArray(pageJson?.data) ? pageJson.data : [];
      const navDate = typeof pageJson?.nav_date === "string" && pageJson.nav_date ? pageJson.nav_date : latestDate;

      for (const row of rows) {
        const code = typeof row?.scheme_code === "number" ? row.scheme_code : parseInt(String(row?.scheme_code || ""), 10);
        const nav = typeof row?.nav === "number" ? row.nav : parseFloat(String(row?.nav || ""));
        const fullName = typeof row?.scheme_name === "string" ? row.scheme_name.trim() : "";
        if (isNaN(code) || code <= 0 || isNaN(nav) || nav <= 0 || !fullName) continue;

        const primaryIsin = typeof row?.isin === "string" && row.isin.trim() && row.isin.trim() !== "-" ? row.isin.trim().toUpperCase() : "";
        const entry: AmfiTableEntry = {
          code,
          isin: primaryIsin,
          name: fullName,
          baseName: fullName,
          amc: typeof row?.fund_house === "string" ? row.fund_house.replace(/Mutual Fund$/i, "").trim() : "",
          category: typeof row?.sub_category === "string" && row.sub_category ? row.sub_category : (typeof row?.category === "string" ? row.category : ""),
          nav,
          date: navDate,
          isDirect: /direct/i.test(fullName),
          isGrowth: /growth/i.test(fullName),
        };
        codeMap.set(code, entry);
        if (primaryIsin) isinMap.set(primaryIsin, entry);
        entries.push(entry);
      }

      const total = typeof pageJson?.total === "number" ? pageJson.total : rows.length;
      if (entries.length >= total || rows.length < PAGE_SIZE) break;
    }

    if (entries.length === 0) return null;
    console.log(`[MFNAV Bulk] Loaded ${entries.length} schemes for ${latestDate} as AMFI fallback.`);
    return { timestamp: now, isinMap, codeMap, entries };
  } catch (err) {
    console.warn("[MFNAV Bulk] Error fetching bulk date feed:", err);
    return null;
  }
}

export async function getAmfiOfficialNavTable(): Promise<{
  isinMap: Map<string, AmfiTableEntry>;
  codeMap: Map<number, AmfiTableEntry>;
  entries: AmfiTableEntry[];
} | null> {
  const now = Date.now();
  if (amfiTableCache && now - amfiTableCache.timestamp < AMFI_CACHE_DURATION_MS) {
    return amfiTableCache;
  }
  if (amfiFetchPromise) {
    return amfiFetchPromise;
  }

  amfiFetchPromise = (async () => {
    try {
      let res: Response | null = null;
      // Direct AMFI portal endpoint (bypasses 301/302 redirects and returns in < 300ms)
      try {
        res = await fetch("https://portal.amfiindia.com/spages/NAVAll.txt", {
          headers: AMFI_CLEAN_HEADERS,
          signal: AbortSignal.timeout(10000),
        });
      } catch (e1) {
        console.warn("[AMFI] portal.amfiindia.com failed, trying amfiindia.com fallback:", e1);
      }

      if (!res || !res.ok) {
        res = await fetch("https://www.amfiindia.com/spages/NAVAll.txt", {
          headers: AMFI_CLEAN_HEADERS,
          signal: AbortSignal.timeout(10000),
        });
      }
      if (!res || !res.ok) {
        const bulkFallback = await fetchMfNavInBulkTable(now);
        if (bulkFallback) {
          amfiTableCache = bulkFallback;
          return amfiTableCache;
        }
        return amfiTableCache;
      }

      const text = await res.text();
      const lines = text.split("\n");
      const isinMap = new Map<string, AmfiTableEntry>();
      const codeMap = new Map<number, AmfiTableEntry>();
      const entries: AmfiTableEntry[] = [];
      let currentAmc = "";
      let currentCategory = "";

      for (const line of lines) {
        const trimmedLine = line.trim();
        if (!trimmedLine) continue;

        if (trimmedLine.startsWith("Open Ended Schemes") || trimmedLine.startsWith("Close Ended Schemes") || trimmedLine.startsWith("Interval Fund Schemes")) {
          const m = trimmedLine.match(/\(([^)]+)\)/);
          currentCategory = m ? m[1].trim() : trimmedLine;
          continue;
        }

        if (!trimmedLine.includes(";") && (trimmedLine.endsWith("Mutual Fund") || trimmedLine.includes("Bank") || trimmedLine.includes("Asset Management") || trimmedLine.includes("Investments"))) {
          currentAmc = trimmedLine.replace(/Mutual Fund$/i, "").trim();
          continue;
        }

        if (!trimmedLine.includes(";")) continue;
        const parts = trimmedLine.split(";");
        if (parts.length < 5) continue;

        const code = parseInt(parts[0]?.trim(), 10);
        if (isNaN(code) || code <= 0) continue;

        const isin1 = parts[1]?.trim() || "";
        const isin2 = parts[2]?.trim() || "";
        let baseSchemeName = "";
        let plan = "";
        let option = "";
        let navStr = "";
        let dateStr = "";

        if (parts.length >= 8) {
          // Standard AMFI 8-column layout:
          // [0] Code, [1] ISIN Payout/Growth, [2] ISIN Reinvest, [3] Name, [4] Plan, [5] Option, [6] NAV, [7] Date
          baseSchemeName = parts[3]?.trim() || "";
          plan = parts[4]?.trim() || "";
          option = parts[5]?.trim() || "";
          navStr = parts[6]?.trim() || "";
          dateStr = parts[7]?.trim() || "";
        } else if (parts.length === 6 || parts.length === 7) {
          // Standard AMFI 6-column layout:
          // [0] Code, [1] ISIN1, [2] ISIN2, [3] Full Scheme Name, [4] NAV, [5] Date
          baseSchemeName = parts[3]?.trim() || "";
          navStr = parts[4]?.trim() || "";
          dateStr = parts[5]?.trim() || "";
        } else {
          const nonEmpty = parts.map((p) => p.trim()).filter(Boolean);
          if (nonEmpty.length >= 4) {
            dateStr = nonEmpty[nonEmpty.length - 1];
            navStr = nonEmpty[nonEmpty.length - 2];
            baseSchemeName = nonEmpty[3] || "";
          }
        }

        const nav = parseFloat(navStr);
        if (isNaN(nav) || nav <= 0) continue;

        const fullName = [baseSchemeName, plan, option].filter(Boolean).join(" - ");
        const primaryIsin = (isin1 && isin1 !== "-") ? isin1 : (isin2 && isin2 !== "-") ? isin2 : "";
        const isDirect = /direct/i.test(fullName);
        const isGrowth = /growth/i.test(fullName);

        const entry: AmfiTableEntry = {
          code,
          isin: primaryIsin,
          name: fullName,
          baseName: baseSchemeName,
          amc: currentAmc,
          category: currentCategory,
          nav,
          date: dateStr,
          isDirect,
          isGrowth,
        };

        codeMap.set(code, entry);
        if (isin1 && isin1 !== "-") isinMap.set(isin1.toUpperCase(), entry);
        if (isin2 && isin2 !== "-") isinMap.set(isin2.toUpperCase(), entry);
        entries.push(entry);
      }

      if (entries.length > 0) {
        amfiTableCache = { timestamp: now, isinMap, codeMap, entries };
        return amfiTableCache;
      }
      const bulkFallback = await fetchMfNavInBulkTable(now);
      if (bulkFallback) {
        amfiTableCache = bulkFallback;
      }
      return amfiTableCache;
    } catch (err) {
      console.warn("[AMFI] Error fetching live NAVAll.txt from AMFI:", err);
      const bulkFallback = await fetchMfNavInBulkTable(now);
      if (bulkFallback) {
        amfiTableCache = bulkFallback;
      }
      return amfiTableCache;
    } finally {
      amfiFetchPromise = null;
    }
  })();

  return amfiFetchPromise;
}

async function fetchFromMfNavIn(
  codeOrIsin: string | number
): Promise<{ nav: number; date: string; schemeName: string; schemeCode?: number; isin?: string } | null> {
  try {
    const res = await fetch(`https://mfnav.in/api/funds/${encodeURIComponent(String(codeOrIsin).trim())}`, {
      headers: AMFI_CLEAN_HEADERS,
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    const navNum = typeof data?.latest_nav === "number" ? data.latest_nav : parseFloat(String(data?.latest_nav || ""));
    if (isNaN(navNum) || navNum <= 0) return null;
    return {
      nav: navNum,
      date: typeof data?.latest_nav_date === "string" ? data.latest_nav_date : "",
      schemeName: typeof data?.scheme_name === "string" ? data.scheme_name : "",
      schemeCode: typeof data?.scheme_code === "number" && data.scheme_code > 0 ? data.scheme_code : undefined,
      isin: typeof data?.isin === "string" && data.isin ? data.isin : undefined,
    };
  } catch {
    return null;
  }
}

export async function fetchMfNav(
  name: string,
  notes?: string,
  knownSchemeCode?: number,
  knownIsin?: string,
  statementPrice?: number
): Promise<{ nav: number; date?: string; prevNav?: number; schemeName?: string; schemeCode?: number; isin?: string } | null> {
  const combined = `${name} ${notes || ""}`;
  const isin = knownIsin || (combined.match(/\b(INF[A-Z0-9]{9})\b/i)?.[1]?.toUpperCase());

  // Extract explicit scheme code only with clear AMFI prefix (avoiding personal folio numbers or dates)
  const withoutFolio = combined.replace(/\b(?:folio|folio\s*no|folio\s*number|ac\s*no|account|acc)\s*[:#-]?\s*[\w\/-]+/gi, "");
  const explicitSchemeMatch = withoutFolio.match(/\b(?:scheme\s*code|amfi\s*code|amfi)\s*[:#-]?\s*(\d{5,6})\b/i);
  const codeNum = knownSchemeCode && knownSchemeCode > 0 ? knownSchemeCode : explicitSchemeMatch ? parseInt(explicitSchemeMatch[1], 10) : undefined;
  const now = Date.now();

  // 1. Official AMFI Fast-Path: If scheme code is known, check official AMFI NAVAll.txt first
  // (guaranteed latest published NAVs), falling back to api.mfapi.in only if AMFI is missing or lagging.
  if (codeNum && codeNum > 0) {
    let amfiFallbackMatch: { nav: number; date: string; schemeName: string; schemeCode: number; isin?: string; dateMs: number } | null = null;
    try {
      const amfiTable = await getAmfiOfficialNavTable();
      const amfiMatch = amfiTable?.codeMap.get(codeNum) || (isin ? amfiTable?.isinMap.get(isin.toUpperCase()) : null) || null;
      if (amfiMatch) {
        const dateMs = parseNavDateToMs(amfiMatch.date);
        const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;
        const isCompatible = isMfCandidateCompatible(amfiMatch.name, name);
        const priceDriftOk = !statementPrice || statementPrice <= 0 || (amfiMatch.nav / statementPrice >= 0.1 && amfiMatch.nav / statementPrice <= 10.0);
        if (!isDead && isCompatible && priceDriftOk) {
          const expectedDate = getLatestExpectedMfNavDate();
          const expectedDateMs = expectedDate ? parseNavDateToMs(expectedDate) : 0;
          if (!expectedDateMs || dateMs >= expectedDateMs) {
            return {
              nav: amfiMatch.nav,
              date: amfiMatch.date,
              schemeName: amfiMatch.name,
              schemeCode: amfiMatch.code,
              isin: amfiMatch.isin || isin,
            };
          }
          amfiFallbackMatch = {
            nav: amfiMatch.nav,
            date: amfiMatch.date,
            schemeName: amfiMatch.name,
            schemeCode: amfiMatch.code,
            isin: amfiMatch.isin || isin,
            dateMs,
          };
        }
      }
    } catch {}

    try {
      const latestRes = await fetch(`https://api.mfapi.in/mf/${codeNum}/latest`, {
        headers: AMFI_CLEAN_HEADERS,
        signal: AbortSignal.timeout(3500),
      });
      if (latestRes.ok) {
        const details: any = await latestRes.json();
        const latest = details?.data?.[0];
        const candSchemeName = details.meta?.scheme_name || name;
        if (latest && latest.nav) {
          const navNum = parseFloat(latest.nav);
          const dateMs = parseNavDateToMs(latest.date);
          const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;
          const isCompatible = isMfCandidateCompatible(candSchemeName, name);
          const priceDriftOk = !statementPrice || statementPrice <= 0 || (navNum / statementPrice >= 0.1 && navNum / statementPrice <= 10.0);
          const isNewerThanAmfi = !amfiFallbackMatch || (dateMs > amfiFallbackMatch.dateMs);

          if (!isNaN(navNum) && navNum > 0 && !isDead && isCompatible && priceDriftOk && isNewerThanAmfi) {
            return {
              nav: navNum,
              date: latest.date || "",
              schemeName: candSchemeName,
              schemeCode: codeNum,
              isin: details.meta?.isin_growth || isin,
            };
          } else if (!isCompatible || !priceDriftOk) {
            console.warn(`[fetchMfNav] Candidate code ${codeNum} (${candSchemeName}) failed compatibility check with "${name}". Falling through to table search.`);
          }
        }
      }
    } catch {}

    // Fallback 2: mfnav.in (120 RPM official AMFI-synced mirror) if api.mfapi.in missed or was not newer
    try {
      const mfnav = await fetchFromMfNavIn(codeNum);
      if (mfnav) {
        const candSchemeName = mfnav.schemeName || name;
        const dateMs = parseNavDateToMs(mfnav.date);
        const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;
        const isCompatible = isMfCandidateCompatible(candSchemeName, name);
        const priceDriftOk = !statementPrice || statementPrice <= 0 || (mfnav.nav / statementPrice >= 0.1 && mfnav.nav / statementPrice <= 10.0);
        const isNewerThanAmfi = !amfiFallbackMatch || (dateMs > amfiFallbackMatch.dateMs);
        if (!isDead && isCompatible && priceDriftOk && isNewerThanAmfi) {
          return {
            nav: mfnav.nav,
            date: mfnav.date,
            schemeName: candSchemeName,
            schemeCode: mfnav.schemeCode || codeNum,
            isin: mfnav.isin || isin,
          };
        }
      }
    } catch {}

    if (amfiFallbackMatch) {
      return {
        nav: amfiFallbackMatch.nav,
        date: amfiFallbackMatch.date,
        schemeName: amfiFallbackMatch.schemeName,
        schemeCode: amfiFallbackMatch.schemeCode,
        isin: amfiFallbackMatch.isin,
      };
    }
  }

  // 1.5. ISIN Fast-Path: If ISIN is known (e.g. INF204KC1D65), lookup directly in AMFI table OR mfapi.in ISIN search
  if (isin) {
    try {
      const amfiTable = await getAmfiOfficialNavTable();
      const amfiMatch = amfiTable?.isinMap.get(isin.toUpperCase()) || null;
      if (amfiMatch) {
        const expectedDate = getLatestExpectedMfNavDate();
        const amfiDateMs = amfiMatch.date ? parseNavDateToMs(amfiMatch.date) : 0;
        const expectedDateMs = expectedDate ? parseNavDateToMs(expectedDate) : 0;
        if (amfiMatch.code > 0 && expectedDateMs > 0 && amfiDateMs < expectedDateMs) {
          try {
            const latestRes = await fetch(`https://api.mfapi.in/mf/${amfiMatch.code}/latest`, {
              headers: AMFI_CLEAN_HEADERS,
              signal: AbortSignal.timeout(3500),
            });
            if (latestRes.ok) {
              const details: any = await latestRes.json();
              const latest = details?.data?.[0];
              const mfapiNav = latest?.nav ? parseFloat(latest.nav) : NaN;
              const mfapiDateMs = latest?.date ? parseNavDateToMs(latest.date) : 0;
              if (!isNaN(mfapiNav) && mfapiNav > 0 && mfapiDateMs >= amfiDateMs) {
                return {
                  nav: mfapiNav,
                  date: latest.date || amfiMatch.date,
                  schemeName: details.meta?.scheme_name || amfiMatch.name,
                  schemeCode: amfiMatch.code,
                  isin: details.meta?.isin_growth || amfiMatch.isin || isin,
                };
              }
            }
          } catch {}
        }
        return {
          nav: amfiMatch.nav,
          date: amfiMatch.date,
          schemeName: amfiMatch.name,
          schemeCode: amfiMatch.code,
          isin: amfiMatch.isin || isin,
        };
      }
    } catch {}

    // Direct ISIN search on api.mfapi.in (exact ISIN to scheme mapping)
    try {
      const isinSearchRes = await fetch(
        `https://api.mfapi.in/mf/search?q=${encodeURIComponent(isin.trim().toUpperCase())}`,
        { headers: AMFI_CLEAN_HEADERS, signal: AbortSignal.timeout(4000) }
      );
      if (isinSearchRes.ok) {
        const isinList: any[] = await isinSearchRes.json();
        if (Array.isArray(isinList) && isinList.length > 0) {
          const exactCand = isinList[0];
          if (exactCand.schemeCode && exactCand.schemeCode > 0) {
            const latestRes = await fetch(`https://api.mfapi.in/mf/${exactCand.schemeCode}/latest`, {
              headers: AMFI_CLEAN_HEADERS,
              signal: AbortSignal.timeout(3500),
            });
            if (latestRes.ok) {
              const details: any = await latestRes.json();
              const latest = details?.data?.[0];
              if (latest && latest.nav) {
                const navNum = parseFloat(latest.nav);
                if (!isNaN(navNum) && navNum > 0) {
                  return {
                    nav: navNum,
                    date: latest.date || "",
                    schemeName: details.meta?.scheme_name || exactCand.schemeName,
                    schemeCode: exactCand.schemeCode,
                    isin: details.meta?.isin_growth || isin,
                  };
                }
              }
            }
          }
        }
      }
    } catch {}
    // Fallback 2: mfnav.in exact ISIN lookup (120 RPM)
    try {
      const mfnav = await fetchFromMfNavIn(isin.trim().toUpperCase());
      if (mfnav) {
        const dateMs = parseNavDateToMs(mfnav.date);
        const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;
        if (!isDead) {
          return {
            nav: mfnav.nav,
            date: mfnav.date,
            schemeName: mfnav.schemeName || name,
            schemeCode: mfnav.schemeCode,
            isin: mfnav.isin || isin,
          };
        }
      }
    } catch {}

    // Fallback 3: Captnemo Kuvera-backed ISIN lookup
    try {
      const capRes = await fetch(
        `https://mf.captnemo.in/nav/${encodeURIComponent(isin.trim().toUpperCase())}`,
        { headers: AMFI_CLEAN_HEADERS, signal: AbortSignal.timeout(3500) }
      );
      if (capRes.ok) {
        const capData: any = await capRes.json();
        const navNum = typeof capData?.nav === "number" ? capData.nav : parseFloat(String(capData?.nav || ""));
        if (!isNaN(navNum) && navNum > 0) {
          return {
            nav: navNum,
            date: capData?.date || "",
            schemeName: capData?.name || name,
            isin: capData?.ISIN || isin,
          };
        }
      }
    } catch {}
  }

  const strippedName = sanitizeTruncatedSchemeName(name);

  // 2. High-Speed In-Memory Official AMFI Table Search (Instant < 2ms, zero rate limits)
  try {
    const amfiTable = await getAmfiOfficialNavTable();
    if (amfiTable && amfiTable.entries.length > 0) {
      let bestTableMatch: AmfiTableEntry | null = null;
      let bestTableScore = -1;

      for (const item of amfiTable.entries) {
        const dateMs = parseNavDateToMs(item.date);
        if (dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000) continue;

        const score = scoreMfCandidate(
          { schemeCode: item.code, schemeName: item.name, amc: item.amc, category: item.category, nav: item.nav },
          strippedName,
          statementPrice,
          notes
        );
        if (score > bestTableScore && score >= 50) {
          bestTableScore = score;
          bestTableMatch = item;
        } else if (score === bestTableScore && bestTableMatch && statementPrice && statementPrice > 0) {
          // Tie-breaker: pick candidate whose NAV is closest to statement price
          if (Math.abs(item.nav - statementPrice) < Math.abs(bestTableMatch.nav - statementPrice)) {
            bestTableMatch = item;
          }
        }
      }

      if (bestTableMatch && bestTableScore >= 50) {
        return {
          nav: bestTableMatch.nav,
          date: bestTableMatch.date,
          schemeName: bestTableMatch.name,
          schemeCode: bestTableMatch.code,
          isin: bestTableMatch.isin || isin,
        };
      }
    }
  } catch {}

  // 3. Fallback: External API search (api.mfapi.in) if in-memory AMFI table did not find a match
  try {
    const clean = strippedName
      .replace(/^(name\s+of\s+(the\s+)?scheme|scheme\s*name|scheme)\s*[:：]\s*/i, "")
      .replace(/\bmid-?cap\b/gi, "mid cap")
      .replace(/\bsmall-?cap\b/gi, "small cap")
      .replace(/\blarge-?cap\b/gi, "large cap")
      .replace(/\bflexi-?cap\b/gi, "flexi cap")
      .replace(/\bmulti-?cap\b/gi, "multi cap")
      .replace(/\bdir\b/gi, "direct")
      .replace(/\breg\b/gi, "regular")
      .replace(/\bgr\b|\bgrc\b|\bgrowt\b/gi, "growth")
      .replace(/\b(mutual\s*fund|amc|direct|regular|growth|idcw|payout|reinvestment|plan|option)\b/gi, "")
      .replace(/[\.\(\)₹\$\[\]\/\\-]/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();

    const coreWords = clean.split(/\s+/).filter(Boolean);
    if (coreWords.length > 0) {
      const baseQuery = coreWords.join(" ");
      const compoundSpaced = baseQuery
        .replace(/\bmidcap\b/gi, "Mid Cap")
        .replace(/\bsmallcap\b/gi, "Small Cap")
        .replace(/\blargecap\b/gi, "Large Cap")
        .replace(/\bflexicap\b/gi, "Flexi Cap")
        .replace(/\bmulticap\b/gi, "Multi Cap");

      const queries: string[] = [
        compoundSpaced,
        baseQuery,
        coreWords.slice(0, 4).join(" "),
        coreWords.slice(0, 3).join(" "),
        coreWords.slice(0, 2).join(" "),
      ].filter((q): q is string => Boolean(q) && q!.length >= 3);

      const uniqueQueries = [...new Set(queries)];
      const candidateMap = new Map<number, { schemeCode: number; schemeName: string }>();

      for (const q of uniqueQueries) {
        try {
          const searchRes = await fetch(
            `https://api.mfapi.in/mf/search?q=${encodeURIComponent(q)}`,
            { headers: AMFI_CLEAN_HEADERS, signal: AbortSignal.timeout(4500) }
          );
          if (searchRes.ok) {
            const list: any[] = await searchRes.json();
            if (Array.isArray(list)) {
              for (const item of list) {
                if (item.schemeCode && !candidateMap.has(item.schemeCode)) {
                  candidateMap.set(item.schemeCode, item);
                }
              }
            }
          }
        } catch { }
        if (candidateMap.size >= 15) break;
      }

      if (candidateMap.size === 0 && baseQuery.length >= 3) {
        try {
          const mfnavSearchRes = await fetch(
            `https://mfnav.in/api/funds/search?q=${encodeURIComponent(compoundSpaced || baseQuery)}`,
            { headers: AMFI_CLEAN_HEADERS, signal: AbortSignal.timeout(4000) }
          );
          if (mfnavSearchRes.ok) {
            const mfnavJson: any = await mfnavSearchRes.json();
            const list: any[] = Array.isArray(mfnavJson?.results) ? mfnavJson.results : [];
            for (const item of list) {
              if (item.scheme_code && !candidateMap.has(item.scheme_code)) {
                candidateMap.set(item.scheme_code, {
                  schemeCode: item.scheme_code,
                  schemeName: item.scheme_name || "",
                });
              }
            }
          }
        } catch {}
      }

      if (candidateMap.size > 0) {
        const sorted = Array.from(candidateMap.values())
          .map((item) => ({ ...item, score: scoreMfCandidate(item, strippedName, statementPrice, notes) }))
          .filter((item) => item.score >= 40)
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            return 0;
          });

        // Check top candidates in order and pick the highest scoring ACTIVE candidate that passes drift sanity
        for (const cand of sorted.slice(0, 5)) {
          try {
            const latestRes = await fetch(
              `https://api.mfapi.in/mf/${cand.schemeCode}/latest`,
              { headers: AMFI_CLEAN_HEADERS, signal: AbortSignal.timeout(4500) }
            );
            if (latestRes.ok) {
              const details: any = await latestRes.json();
              const latest = details?.data?.[0];
              if (latest && latest.nav) {
                const navNum = parseFloat(latest.nav);
                const dateMs = parseNavDateToMs(latest.date);
                const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;

                // STRICT DRIFT CHECK: Reject candidates whose NAV is > 40% different from statementPrice!
                if (statementPrice && statementPrice > 0 && navNum > 0) {
                  const ratio = navNum / statementPrice;
                  if (ratio < 0.6 || ratio > 1.6) {
                    console.warn(`[fetchMfNav] Candidate ${cand.schemeCode} (${cand.schemeName}) NAV ${navNum} differs drastically from statement price ${statementPrice} (ratio ${ratio.toFixed(2)}). Skipping candidate.`);
                    continue;
                  }
                }

                if (!isNaN(navNum) && navNum > 0 && !isDead) {
                  return {
                    nav: navNum,
                    date: latest.date || "",
                    schemeName: details.meta?.scheme_name || cand.schemeName,
                    schemeCode: cand.schemeCode,
                    isin: details.meta?.isin_growth || isin,
                  };
                }
              }
            }
          } catch {}
        }
      }
    }
  } catch { }

  return null;
}

export const internalListInvestments = internalQuery({
  args: {
    userId: v.optional(v.id("users")),
    investmentIds: v.optional(v.array(v.id("investments"))),
  },
  handler: async (ctx, args) => {
    if (args.investmentIds && args.investmentIds.length > 0) {
      const results = [];
      for (const id of args.investmentIds) {
        const item = await ctx.db.get(id);
        if (item && (!args.userId || item.userId === args.userId)) {
          results.push(item);
        }
      }
      return results;
    }
    if (args.userId) {
      return await ctx.db
        .query("investments")
        .withIndex("by_user", (q) => q.eq("userId", args.userId!))
        .collect();
    }
    return await ctx.db.query("investments").collect();
  },
});

export const internalListAllStockCache = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db.query("stockPriceCache").take(200);
  },
});

export const internalBatchUpdatePrices = internalMutation({
  args: {
    userId: v.optional(v.id("users")),
    updates: v.array(
      v.object({
        id: v.id("investments"),
        currentValue: v.number(),
        currentPrice: v.optional(v.number()),
        prevClose: v.optional(v.number()),
        units: v.optional(v.number()),
        schemeCode: v.optional(v.number()),
        isin: v.optional(v.string()),
        ticker: v.optional(v.string()),
        manualPrice: v.optional(v.boolean()),
        manualPriceUpdatedAt: v.optional(v.number()),
      })
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    for (const u of args.updates) {
      const inv = await ctx.db.get(u.id);
      if (inv && (!args.userId || inv.userId === args.userId)) {
        const patchData: any = {
          currentValue: Math.max(0, u.currentValue),
          currentPrice: u.currentPrice ?? inv.currentPrice,
          prevClose: u.prevClose ?? inv.prevClose,
          units: u.units ?? inv.units,
          schemeCode: u.schemeCode ?? inv.schemeCode,
          isin: u.isin ?? inv.isin,
          ticker: u.ticker ?? inv.ticker,
          updatedAt: now,
        };
        if (u.manualPrice !== undefined) {
          patchData.manualPrice = u.manualPrice;
        }
        if (u.manualPriceUpdatedAt !== undefined) {
          patchData.manualPriceUpdatedAt = u.manualPriceUpdatedAt;
        }
        await ctx.db.patch(u.id, patchData);
      }
    }
    return { success: true, count: args.updates.length };
  },
});

// ──────────────────────────────────────────
// AMFI Mutual Fund Cache DB Engine
// ──────────────────────────────────────────

export function normalizeMfSearchKey(name: string): string {
  if (!name) return "";
  return name
    .toLowerCase()
    .replace(/^(name\s+of\s+(the\s+)?scheme|scheme\s*name|scheme)\s*[:：]\s*/i, "")
    .replace(/\b(mutual\s*fund|amc|direct|regular|growth|idcw|dividend|payout|reinvestment|plan|option)\b/gi, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

/**
 * Checks the persistent AMFI cache database for an existing NAV record
 * by unique ISIN, official 6-digit schemeCode, or normalized search key.
 */
export const internalGetCachedMfNav = internalQuery({
  args: {
    isin: v.optional(v.string()),
    schemeCode: v.optional(v.number()),
    searchKey: v.string(),
  },
  handler: async (ctx, args) => {
    // 1. Direct index lookup by ISIN (100% unique primary mapping key)
    if (args.isin) {
      const byIsin = await ctx.db
        .query("mfNavCache")
        .withIndex("by_isin", (q) => q.eq("isin", args.isin!))
        .first();
      if (byIsin && (!args.searchKey || isMfCandidateCompatible(byIsin.schemeName, args.searchKey))) return byIsin;
    }

    // 2. Direct index lookup by normalized search key (guarantees fund name fidelity)
    if (args.searchKey) {
      const byKey = await ctx.db
        .query("mfNavCache")
        .withIndex("by_search_key", (q) => q.eq("searchKey", args.searchKey))
        .first();
      if (byKey && isMfCandidateCompatible(byKey.schemeName, args.searchKey)) return byKey;
    }

    // 3. Lookup by verified AMFI Scheme Code (cross-validated against fund name)
    if (args.schemeCode && args.schemeCode > 0) {
      const byCode = await ctx.db
        .query("mfNavCache")
        .withIndex("by_scheme_code", (q) => q.eq("schemeCode", args.schemeCode!))
        .first();
      if (byCode) {
        if (!args.searchKey || isMfCandidateCompatible(byCode.schemeName, args.searchKey)) {
          return byCode;
        }
      }
    }

    return null;
  },
});

/**
 * Inserts or updates an authentic AMFI NAV entry into the cache DB.
 * Overwrites any stale/wrong data with authentic data directly from AMFI.
 */
export const internalUpsertMfNavCache = internalMutation({
  args: {
    isin: v.optional(v.string()),
    schemeCode: v.number(),
    schemeName: v.string(),
    nav: v.number(),
    navDate: v.string(),
    prevNav: v.optional(v.number()),
    searchKey: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const incomingDateMs = args.navDate ? parseNavDateToMs(args.navDate) : 0;

    const patchExisting = async (existing: any) => {
      const existingDateMs = existing.navDate ? parseNavDateToMs(existing.navDate) : 0;
      // Never overwrite a newer NAV with an older date from a lagging mirror
      if (existing.nav > 0 && existingDateMs > 0 && incomingDateMs > 0 && incomingDateMs < existingDateMs) {
        await ctx.db.patch(existing._id, {
          isin: args.isin || existing.isin,
          schemeCode: args.schemeCode > 0 ? args.schemeCode : existing.schemeCode,
          searchKey: args.searchKey || existing.searchKey,
          lastFetchedAt: now,
        });
        return existing._id;
      }

      const resolvedPrevNav =
        args.prevNav ??
        (args.navDate && existing.navDate !== args.navDate && existingDateMs !== incomingDateMs && existing.nav > 0
          ? existing.nav
          : existing.prevNav);
      await ctx.db.patch(existing._id, {
        isin: args.isin || existing.isin,
        schemeCode: args.schemeCode > 0 ? args.schemeCode : existing.schemeCode,
        schemeName: args.schemeName,
        nav: args.nav,
        navDate: args.navDate,
        prevNav: resolvedPrevNav,
        searchKey: args.searchKey || existing.searchKey,
        lastFetchedAt: now,
      });
      return existing._id;
    };

    // 1. Check if record with this isin already exists
    if (args.isin) {
      const existingByIsin = await ctx.db
        .query("mfNavCache")
        .withIndex("by_isin", (q) => q.eq("isin", args.isin!))
        .first();
      if (existingByIsin) return await patchExisting(existingByIsin);
    }

    // 2. Check if record with this schemeCode already exists
    if (args.schemeCode > 0) {
      const existing = await ctx.db
        .query("mfNavCache")
        .withIndex("by_scheme_code", (q) => q.eq("schemeCode", args.schemeCode))
        .first();
      if (existing) return await patchExisting(existing);
    }

    // 3. Check if record with this searchKey already exists
    if (args.searchKey) {
      const existingByKey = await ctx.db
        .query("mfNavCache")
        .withIndex("by_search_key", (q) => q.eq("searchKey", args.searchKey))
        .first();
      if (existingByKey) return await patchExisting(existingByKey);
    }

    // 4. Insert fresh authentic AMFI record
    return await ctx.db.insert("mfNavCache", {
      isin: args.isin,
      schemeCode: args.schemeCode,
      schemeName: args.schemeName,
      nav: args.nav,
      navDate: args.navDate,
      prevNav: args.prevNav,
      searchKey: args.searchKey,
      lastFetchedAt: now,
    });
  },
});

/**
 * Purges stale/inactive AMFI cache records older than the cutoff (default: 30 days)
 * ensuring the database stays clean and only holds actively referenced and verified schemes.
 */
export const internalPurgeStaleMfCache = internalMutation({
  args: {
    olderThanDays: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const days = args.olderThanDays ?? 30;
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const staleItems = await ctx.db
      .query("mfNavCache")
      .withIndex("by_last_fetched", (q) => q.lt("lastFetchedAt", cutoff))
      .take(100);

    let purged = 0;
    for (const item of staleItems) {
      await ctx.db.delete(item._id);
      purged++;
    }
    return { purged };
  },
});

/**
 * Purges defunct schemes (any record with navDate > 45 days old or invalid/stale NAV).
 */
export const internalPurgeDeadMfCache = internalMutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("mfNavCache").collect();
    const now = Date.now();
    let purged = 0;
    for (const item of all) {
      const dateMs = item.navDate ? parseNavDateToMs(item.navDate) : 0;
      const isIncompatible = item.searchKey && item.schemeName ? !isMfCandidateCompatible(item.schemeName, item.searchKey) : false;
      const isDead = !dateMs || (now - dateMs) > 45 * 24 * 60 * 60 * 1000 || item.nav <= 0 || isIncompatible;
      if (isDead) {
        await ctx.db.delete(item._id);
        purged++;
      }
    }
    return { purged, total: all.length };
  },
});

export const purgeCorruptMfCache = internalAction({
  args: {},
  handler: async (ctx) => {
    return await ctx.runMutation(internal.investments.internalPurgeDeadMfCache, {});
  },
});

/**
 * Public query for client components to read from the authentic AMFI Cache DB.
 */
export const getCachedMfNav = query({
  args: {
    name: v.string(),
    schemeCode: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const cleanKey = normalizeMfSearchKey(args.name);
    if (args.schemeCode && args.schemeCode > 0) {
      const byCode = await ctx.db
        .query("mfNavCache")
        .withIndex("by_scheme_code", (q) => q.eq("schemeCode", args.schemeCode!))
        .first();
      if (byCode) return byCode;
    }
    if (cleanKey) {
      const byKey = await ctx.db
        .query("mfNavCache")
        .withIndex("by_search_key", (q) => q.eq("searchKey", cleanKey))
        .first();
      if (byKey) return byKey;
    }
    return null;
  },
});

export const internalResolveMfNav = internalAction({
  args: {
    name: v.string(),
    notes: v.optional(v.string()),
    schemeCode: v.optional(v.number()),
    isin: v.optional(v.string()),
    statementPrice: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const cleanName = args.name.trim().slice(0, 200);
    if (!cleanName && !args.schemeCode && !args.isin) return null;
    return await getOrFetchMfNavWithCache(ctx, cleanName || String(args.schemeCode || args.isin || ""), args.notes?.slice(0, 300), {
      knownSchemeCode: args.schemeCode && args.schemeCode > 0 ? args.schemeCode : undefined,
      knownIsin: args.isin ? args.isin.trim().toUpperCase() : undefined,
      statementPrice: args.statementPrice && args.statementPrice > 0 ? args.statementPrice : undefined,
    });
  },
});

/**
 * Lists all active entries in the AMFI cache DB for verification.
 */
export const internalListAllMfCache = internalQuery({
  args: {},
  handler: async (ctx) => {
    return await ctx.db
      .query("mfNavCache")
      .withIndex("by_last_fetched")
      .take(200);
  },
});

// ──────────────────────────────────────────
// Dynamic Exchange Holiday & Market Timing Helpers (Zero Hardcoding)
// ──────────────────────────────────────────

const HOLIDAY_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

// Adaptive Endpoint Health Registry: automatically demotes deprecated (404/410) or
// rate-limited/failing (403/429/5xx) endpoints so subsequent calls immediately route to healthy providers.
const endpointDemotedUntil = new Map<string, number>();

async function fetchJsonWithEndpointFallback<T = any>(
  candidates: Array<{ key: string; url: string; headers?: Record<string, string>; timeoutMs?: number }>
): Promise<{ data: T; providerKey: string } | null> {
  const now = Date.now();
  const healthy = candidates.filter((c) => (endpointDemotedUntil.get(c.key) ?? 0) <= now);
  const ordered = healthy.length > 0 ? [...healthy, ...candidates.filter((c) => !healthy.includes(c))] : candidates;

  for (const cand of ordered) {
    try {
      const res = await fetch(cand.url, {
        headers: cand.headers || { Accept: "application/json", "User-Agent": DESKTOP_USER_AGENT },
        signal: AbortSignal.timeout(cand.timeoutMs ?? 4500),
      });
      if (res.ok) {
        endpointDemotedUntil.delete(cand.key);
        const data = (await res.json()) as T;
        return { data, providerKey: cand.key };
      }
      // Demote deprecated (404/410) for 24h; rate-limited/blocked/server error for 30m
      const demoteMs = res.status === 404 || res.status === 410 ? 24 * 60 * 60 * 1000 : 30 * 60 * 1000;
      endpointDemotedUntil.set(cand.key, Date.now() + demoteMs);
    } catch {
      endpointDemotedUntil.set(cand.key, Date.now() + 10 * 60 * 1000);
    }
  }
  return null;
}

// Indian NSE/BSE trading holidays dynamically loaded from Upstox public API
let indianHolidayCache: { dates: Set<string>; year: number; fetchedAt: number } | null = null;
// Special weekend trading sessions (e.g. Muhurat Trading, Budget Day) detected via ^NSEI
const indianSpecialOpenDates = new Set<string>();

/**
 * Dynamically fetches official NSE/BSE trading holidays for the current year from Upstox's public API.
 * Zero hardcoded holiday dates.
 */
export async function ensureIndianHolidaysLoaded(forceRefresh = false): Promise<Set<string>> {
  const now = Date.now();
  const istYear = Number(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric" }).format(now));
  if (!forceRefresh && indianHolidayCache && indianHolidayCache.year === istYear && now - indianHolidayCache.fetchedAt < HOLIDAY_CACHE_TTL_MS) {
    return indianHolidayCache.dates;
  }

  const holidayResult = await fetchJsonWithEndpointFallback<any>([
    {
      key: "india_holiday_upstox_v2",
      url: "https://api.upstox.com/v2/market/holidays",
      headers: { Accept: "application/json", "User-Agent": DESKTOP_USER_AGENT },
      timeoutMs: 4000,
    },
    {
      key: "india_holiday_nse",
      url: "https://www.nseindia.com/api/holiday-master?type=trading",
      headers: { "User-Agent": DESKTOP_USER_AGENT, Accept: "application/json", Referer: "https://www.nseindia.com/" },
      timeoutMs: 4000,
    },
    {
      key: "india_holiday_bse",
      url: "https://api.bseindia.com/BseIndiaAPI/api/HolidayList/w",
      headers: { "User-Agent": DESKTOP_USER_AGENT, Accept: "application/json", Referer: "https://www.bseindia.com/" },
      timeoutMs: 4000,
    },
  ]);

  if (holidayResult) {
    const dates = new Set<string>();
    const payload = holidayResult.data;
    if (holidayResult.providerKey === "india_holiday_upstox_v2") {
      for (const item of payload?.data || []) {
        const closed: string[] = Array.isArray(item?.closed_exchanges) ? item.closed_exchanges : [];
        if (
          item?.date &&
          item?.holiday_type === "TRADING_HOLIDAY" &&
          (closed.includes("NSE") || closed.includes("BSE"))
        ) {
          dates.add(String(item.date).trim());
        }
      }
    } else if (holidayResult.providerKey === "india_holiday_nse") {
      const list = Array.isArray(payload?.CM) ? payload.CM : Array.isArray(payload?.CBM) ? payload.CBM : [];
      for (const item of list) {
        const dt = String(item?.tradingDate || "").trim();
        if (dt) {
          const parsed = new Date(dt);
          if (!isNaN(parsed.getTime())) dates.add(parsed.toISOString().slice(0, 10));
        }
      }
    } else if (holidayResult.providerKey === "india_holiday_bse") {
      const list = Array.isArray(payload?.Table) ? payload.Table : Array.isArray(payload) ? payload : [];
      for (const item of list) {
        const dt = String(item?.HolidayDate || item?.HDate || item?.date || "").trim();
        if (dt) {
          const parsed = new Date(dt);
          if (!isNaN(parsed.getTime())) dates.add(parsed.toISOString().slice(0, 10));
        }
      }
    }
    if (dates.size > 0 || holidayResult.providerKey === "india_holiday_upstox_v2") {
      indianHolidayCache = { dates, year: istYear, fetchedAt: now };
      return dates;
    }
  }
  return indianHolidayCache?.dates ?? new Set<string>();
}

// Global public holidays dynamically loaded from Nager.Date public API (secondary / lookahead)
const globalHolidayCache = new Map<string, { dates: Set<string>; fetchedAt: number }>();

// Primary per-day exchange session cache (Yahoo Finance currentTradingPeriod + Nager fallback)
interface DailyExchangeSession {
  isHoliday: boolean;
  isOpenSession: boolean;
  earlyCloseMin?: number;
  fetchedAt: number;
}
const globalDailySessionCache = new Map<string, DailyExchangeSession>();

export async function ensureCountryHolidaysLoaded(countryCode: string, year: number): Promise<Set<string>> {
  const cc = countryCode.toUpperCase();
  const cacheKey = `${cc}_${year}`;
  const now = Date.now();
  const existing = globalHolidayCache.get(cacheKey);
  if (existing && now - existing.fetchedAt < HOLIDAY_CACHE_TTL_MS) {
    return existing.dates;
  }

  const res = await fetchJsonWithEndpointFallback<any[]>([
    {
      key: "global_holiday_nager_v3",
      url: `https://date.nager.at/api/v3/PublicHolidays/${year}/${encodeURIComponent(cc)}`,
      headers: { Accept: "application/json" },
      timeoutMs: 4000,
    },
    {
      key: "global_holiday_openholidays",
      url: `https://openholidaysapi.org/PublicHolidays?countryIsoCode=${encodeURIComponent(cc)}&validFrom=${year}-01-01&validTo=${year}-12-31`,
      headers: { Accept: "application/json" },
      timeoutMs: 4000,
    },
  ]);

  if (res && Array.isArray(res.data)) {
    const dates = new Set<string>();
    if (res.providerKey === "global_holiday_nager_v3") {
      for (const item of res.data) {
        const types: string[] = Array.isArray(item?.types) ? item.types : [];
        if (item?.date && item?.global !== false && (types.includes("Public") || types.includes("Bank") || types.length === 0)) {
          dates.add(String(item.date).trim());
        }
      }
      globalHolidayCache.set(cacheKey, { dates, fetchedAt: now });
      return dates;
    } else if (res.providerKey === "global_holiday_openholidays" && res.data.length > 0) {
      for (const item of res.data) {
        if (item?.startDate && item?.nationwide !== false) {
          dates.add(String(item.startDate).slice(0, 10));
        }
      }
      if (dates.size > 0) {
        globalHolidayCache.set(cacheKey, { dates, fetchedAt: now });
        return dates;
      }
    }
  }
  return existing?.dates ?? new Set<string>();
}

interface ExchangeSchedule {
  timeZone: string;
  openMin: number;
  closeMin: number;
  countryCode: string;
  tradingDays?: number[];
  fridayCloseMin?: number;
}

const GLOBAL_EXCHANGE_SCHEDULES: Record<string, ExchangeSchedule> = {
  L: { timeZone: "Europe/London", openMin: 480, closeMin: 990, countryCode: "GB" },
  IR: { timeZone: "Europe/Dublin", openMin: 480, closeMin: 990, countryCode: "IE" },
  LS: { timeZone: "Europe/Lisbon", openMin: 480, closeMin: 990, countryCode: "PT" },
  DE: { timeZone: "Europe/Berlin", openMin: 540, closeMin: 1050, countryCode: "DE" },
  F: { timeZone: "Europe/Berlin", openMin: 540, closeMin: 1050, countryCode: "DE" },
  PA: { timeZone: "Europe/Paris", openMin: 540, closeMin: 1050, countryCode: "FR" },
  AS: { timeZone: "Europe/Amsterdam", openMin: 540, closeMin: 1050, countryCode: "NL" },
  BR: { timeZone: "Europe/Brussels", openMin: 540, closeMin: 1050, countryCode: "BE" },
  MI: { timeZone: "Europe/Rome", openMin: 540, closeMin: 1050, countryCode: "IT" },
  MC: { timeZone: "Europe/Madrid", openMin: 540, closeMin: 1050, countryCode: "ES" },
  VI: { timeZone: "Europe/Vienna", openMin: 540, closeMin: 1050, countryCode: "AT" },
  SW: { timeZone: "Europe/Zurich", openMin: 540, closeMin: 1050, countryCode: "CH" },
  ST: { timeZone: "Europe/Stockholm", openMin: 540, closeMin: 1050, countryCode: "SE" },
  OL: { timeZone: "Europe/Oslo", openMin: 540, closeMin: 985, countryCode: "NO" },
  CO: { timeZone: "Europe/Copenhagen", openMin: 540, closeMin: 1020, countryCode: "DK" },
  HE: { timeZone: "Europe/Helsinki", openMin: 600, closeMin: 1110, countryCode: "FI" },
  WA: { timeZone: "Europe/Warsaw", openMin: 540, closeMin: 1010, countryCode: "PL" },
  IS: { timeZone: "Europe/Istanbul", openMin: 580, closeMin: 1080, countryCode: "TR" },
  T: { timeZone: "Asia/Tokyo", openMin: 540, closeMin: 930, countryCode: "JP" },
  HK: { timeZone: "Asia/Hong_Kong", openMin: 570, closeMin: 960, countryCode: "HK" },
  SS: { timeZone: "Asia/Shanghai", openMin: 570, closeMin: 900, countryCode: "CN" },
  SZ: { timeZone: "Asia/Shanghai", openMin: 570, closeMin: 900, countryCode: "CN" },
  KS: { timeZone: "Asia/Seoul", openMin: 540, closeMin: 930, countryCode: "KR" },
  KQ: { timeZone: "Asia/Seoul", openMin: 540, closeMin: 930, countryCode: "KR" },
  TW: { timeZone: "Asia/Taipei", openMin: 540, closeMin: 810, countryCode: "TW" },
  TWO: { timeZone: "Asia/Taipei", openMin: 540, closeMin: 810, countryCode: "TW" },
  SI: { timeZone: "Asia/Singapore", openMin: 540, closeMin: 1020, countryCode: "SG" },
  JK: { timeZone: "Asia/Jakarta", openMin: 540, closeMin: 950, countryCode: "ID" },
  KL: { timeZone: "Asia/Kuala_Lumpur", openMin: 540, closeMin: 1005, countryCode: "MY" },
  BK: { timeZone: "Asia/Bangkok", openMin: 600, closeMin: 990, countryCode: "TH" },
  PS: { timeZone: "Asia/Manila", openMin: 570, closeMin: 885, countryCode: "PH" },
  VN: { timeZone: "Asia/Ho_Chi_Minh", openMin: 540, closeMin: 885, countryCode: "VN" },
  TO: { timeZone: "America/Toronto", openMin: 570, closeMin: 960, countryCode: "CA" },
  V: { timeZone: "America/Toronto", openMin: 570, closeMin: 960, countryCode: "CA" },
  MX: { timeZone: "America/Mexico_City", openMin: 510, closeMin: 900, countryCode: "MX" },
  SA: { timeZone: "America/Sao_Paulo", openMin: 600, closeMin: 1020, countryCode: "BR" },
  SN: { timeZone: "America/Santiago", openMin: 570, closeMin: 960, countryCode: "CL" },
  BA: { timeZone: "America/Argentina/Buenos_Aires", openMin: 660, closeMin: 1020, countryCode: "AR" },
  AX: { timeZone: "Australia/Sydney", openMin: 600, closeMin: 960, countryCode: "AU" },
  NZ: { timeZone: "Pacific/Auckland", openMin: 600, closeMin: 1005, countryCode: "NZ" },
  JO: { timeZone: "Africa/Johannesburg", openMin: 540, closeMin: 1020, countryCode: "ZA" },
  SR: { timeZone: "Asia/Riyadh", openMin: 600, closeMin: 900, countryCode: "SA", tradingDays: [0, 1, 2, 3, 4] },
  CA: { timeZone: "Africa/Cairo", openMin: 600, closeMin: 870, countryCode: "EG", tradingDays: [0, 1, 2, 3, 4] },
  AD: { timeZone: "Asia/Dubai", openMin: 600, closeMin: 900, countryCode: "AE" },
  AE: { timeZone: "Asia/Dubai", openMin: 600, closeMin: 900, countryCode: "AE" },
  TA: { timeZone: "Asia/Jerusalem", openMin: 599, closeMin: 1045, tradingDays: [0, 1, 2, 3, 4], countryCode: "IL" },
};

const COUNTRY_BENCHMARK_TICKERS: Record<string, string> = {
  US: "^GSPC",
  GB: "^FTSE",
  IE: "^ISEQ",
  PT: "PSI20.LS",
  DE: "^GDAXI",
  FR: "^FCHI",
  NL: "^AEX",
  BE: "^BFX",
  IT: "FTSEMIB.MI",
  ES: "^IBEX",
  AT: "^ATX",
  CH: "^SSMI",
  SE: "^OMX",
  NO: "OSEBX.OL",
  DK: "^OMXC25",
  FI: "^OMXH25",
  PL: "WIG20.WA",
  TR: "XU100.IS",
  JP: "^N225",
  HK: "^HSI",
  CN: "000001.SS",
  KR: "^KS11",
  TW: "^TWII",
  SG: "^STI",
  ID: "^JKSE",
  MY: "^KLSE",
  TH: "^SET.BK",
  PH: "PSEI.PS",
  VN: "^VNINDEX",
  CA: "^GSPTSE",
  MX: "^MXX",
  BR: "^BVSP",
  CL: "^IPSA",
  AR: "^MERV",
  AU: "^AXJO",
  NZ: "^NZ50",
  ZA: "^JN0U.JO",
  SA: "^TASI.SR",
  EG: "^CASE30",
  AE: "DFMGI.AE",
  IL: "^TA125.TA",
};

const US_DEFAULT_EXCHANGE_SCHEDULE: ExchangeSchedule = {
  timeZone: "America/New_York",
  openMin: 570,
  closeMin: 960,
  countryCode: "US",
};

const GLOBAL_EXCHANGE_SUFFIX_RE = new RegExp(`\\.(${Object.keys(GLOBAL_EXCHANGE_SCHEDULES).join("|")})$`, "i");

function getGlobalExchangeSchedule(symbolOrTicker?: string): ExchangeSchedule {
  const s = (symbolOrTicker || "").trim().toUpperCase();
  const dotIdx = s.lastIndexOf(".");
  if (dotIdx > 0) {
    const suffix = s.slice(dotIdx + 1);
    if (GLOBAL_EXCHANGE_SCHEDULES[suffix]) return GLOBAL_EXCHANGE_SCHEDULES[suffix];
  }
  // Default: US Equities & ETFs (NYSE / NASDAQ): 9:30 AM - 4:00 PM ET (8:00 PM - 2:30 AM IST EST; 7:00 PM - 1:30 AM IST EDT)
  return US_DEFAULT_EXCHANGE_SCHEDULE;
}

export function isGlobalEquityInstrument(name: string, ticker?: string, isin?: string, cachedSymbol?: string): boolean {
  const sym = (ticker || cachedSymbol || "").trim().toUpperCase();
  if (sym) {
    if (sym.endsWith(".NS") || sym.endsWith(".BO")) return false;
    if (sym.includes(".")) return true; // .L, .DE, .T, .HK, .TO, etc.
  }
  if (isin) {
    const upIsin = isin.trim().toUpperCase();
    if (upIsin.startsWith("INE") || upIsin.startsWith("INF") || upIsin.startsWith("IN0")) return false;
    if (/^[A-Z]{2}[A-Z0-9]{10}$/.test(upIsin) && !upIsin.startsWith("IN")) return true;
  }
  // Bare US/global ticker like AAPL, NVDA, VOO, QQQ, SPY (no .NS/.BO)
  if (sym && /^[A-Z0-9\-]{1,10}$/.test(sym) && !/^\d{5,6}$/.test(sym)) {
    return true;
  }
  const cleanName = (name || "").trim().toUpperCase();
  if (cleanName.endsWith(".NS") || cleanName.endsWith(".BO")) return false;
  if (GLOBAL_EXCHANGE_SUFFIX_RE.test(cleanName)) return true;
  return false;
}

function getZonedDateParts(date: Date, timeZone: string): { year: number; month: number; day: number; dayOfWeek: number; minutes: number; dateStr: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
  const year = Number(get("year"));
  const month = Number(get("month"));
  const day = Number(get("day"));
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dayOfWeek = wdMap[get("weekday")] ?? date.getUTCDay();
  const dateStr = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { year, month, day, dayOfWeek, minutes: hour * 60 + minute, dateStr };
}

function getEffectiveExchangeCloseMin(sched: ExchangeSchedule, dayOfWeek: number): number {
  return dayOfWeek === 5 && sched.fridayCloseMin !== undefined ? sched.fridayCloseMin : sched.closeMin;
}

/**
 * Queries Yahoo Finance chart metadata (range=1d&interval=1d) for a single exchange benchmark ticker
 * to detect true exchange trading sessions, non-bank holidays (e.g. Good Friday), weekend special sessions,
 * and early closes (e.g. half-days where regular.end - regular.start is shorter than normal).
 */
async function fetchYahooTradingSession(
  benchmarkTicker: string,
  timeZone: string,
  normalDurationMin: number
): Promise<{ ok: boolean; sessionDateStr?: string; openMin?: number; closeMin?: number; isEarlyClose?: boolean }> {
  const encoded = encodeURIComponent(benchmarkTicker);
  const res = await fetchJsonWithEndpointFallback<any>([
    {
      key: "yahoo_chart_q1",
      url: `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?range=1d&interval=1d`,
      timeoutMs: 4500,
    },
    {
      key: "yahoo_chart_q2",
      url: `https://query2.finance.yahoo.com/v8/finance/chart/${encoded}?range=1d&interval=1d`,
      timeoutMs: 4500,
    },
    {
      key: "yahoo_chart_q3",
      url: `https://query3.finance.yahoo.com/v8/finance/chart/${encoded}?range=1d&interval=1d`,
      timeoutMs: 4500,
    },
  ]);
  const reg = res?.data?.chart?.result?.[0]?.meta?.currentTradingPeriod?.regular;
  if (reg?.start && reg?.end) {
    const startZp = getZonedDateParts(new Date(reg.start * 1000), timeZone);
    const endZp = getZonedDateParts(new Date(reg.end * 1000), timeZone);
    const actualDuration = endZp.minutes - startZp.minutes;
    const isEarlyClose = actualDuration > 0 && actualDuration <= normalDurationMin - 30;
    return {
      ok: true,
      sessionDateStr: startZp.dateStr,
      openMin: startZp.minutes,
      closeMin: endZp.minutes,
      isEarlyClose,
    };
  }

  // 4th exchange-level fallback: Yahoo Finance v7/finance/quote (cookie+crumb)
  try {
    const session = await getYahooSession();
    if (session) {
      const qRes = await fetchJsonWithEndpointFallback<any>([
        {
          key: "yahoo_quote_v7_q2",
          url: `https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encoded}&crumb=${encodeURIComponent(session.crumb)}`,
          headers: { ...STANDARD_HEADERS, cookie: session.cookie },
          timeoutMs: 4500,
        },
        {
          key: "yahoo_quote_v7_q1",
          url: `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encoded}&crumb=${encodeURIComponent(session.crumb)}`,
          headers: { ...STANDARD_HEADERS, cookie: session.cookie },
          timeoutMs: 4500,
        },
      ]);
      const item = qRes?.data?.quoteResponse?.result?.[0];
      if (item && typeof item.regularMarketTime === "number" && item.regularMarketTime > 0) {
        const mktZp = getZonedDateParts(new Date(item.regularMarketTime * 1000), timeZone);
        const nowZp = getZonedDateParts(new Date(), timeZone);
        const isActiveState =
          item.marketState === "REGULAR" ||
          item.marketState === "PRE" ||
          item.marketState === "POST" ||
          item.marketState === "POSTPOST";
        return {
          ok: true,
          sessionDateStr: isActiveState ? nowZp.dateStr : mktZp.dateStr,
        };
      }
    }
  } catch {}
  return { ok: false };
}

/**
 * Hydrates Indian holiday & special-session state from Convex DB (`__market_cal_india__`)
 * on cold starts, falling back to Upstox/NSE API if not yet cached today.
 */
async function hydrateIndianCalendar(ctx: any): Promise<Set<string>> {
  const now = Date.now();
  const istYear = Number(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric" }).format(now));
  if (indianHolidayCache && indianHolidayCache.year === istYear && now - indianHolidayCache.fetchedAt < HOLIDAY_CACHE_TTL_MS) {
    return indianHolidayCache.dates;
  }
  if (ctx) {
    try {
      const dbRow: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
        searchKey: "__market_cal_india__",
      });
      if (dbRow?.name && dbRow.lastFetchedAt && now - dbRow.lastFetchedAt < HOLIDAY_CACHE_TTL_MS) {
        const parsed = JSON.parse(dbRow.name);
        if (parsed?.year === istYear && Array.isArray(parsed?.dates)) {
          indianHolidayCache = { dates: new Set<string>(parsed.dates), year: istYear, fetchedAt: dbRow.lastFetchedAt };
          if (Array.isArray(parsed.specialOpenDates)) {
            for (const d of parsed.specialOpenDates) indianSpecialOpenDates.add(String(d));
          }
          return indianHolidayCache.dates;
        }
      }
    } catch {}
  }
  return await ensureIndianHolidaysLoaded(false);
}

/**
 * Resolves a global exchange's daily session (open/holiday/earlyClose) for a given local date:
 * 1. In-memory cache -> 2. Persisted DB cache -> 3. Yahoo Finance currentTradingPeriod -> 4. Nager.Date/OpenHolidaysAPI fallback.
 */
async function resolveGlobalDailySession(
  ctx: any,
  sched: ExchangeSchedule,
  zp: { year: number; dayOfWeek: number; minutes: number; dateStr: string },
  symbolOrTicker?: string
): Promise<DailyExchangeSession> {
  const cacheKey = `${sched.countryCode}_${zp.dateStr}`;
  const now = Date.now();
  const mem = globalDailySessionCache.get(cacheKey);
  if (mem && now - mem.fetchedAt < HOLIDAY_CACHE_TTL_MS) {
    return mem;
  }

  const dbKey = `__market_cal_global_${cacheKey}__`;
  if (ctx) {
    try {
      const dbRow: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
        searchKey: dbKey,
      });
      if (dbRow?.name && dbRow.lastFetchedAt && now - dbRow.lastFetchedAt < HOLIDAY_CACHE_TTL_MS) {
        const parsed = JSON.parse(dbRow.name);
        const session: DailyExchangeSession = {
          isHoliday: Boolean(parsed.isHoliday),
          isOpenSession: Boolean(parsed.isOpenSession),
          earlyCloseMin: typeof parsed.earlyCloseMin === "number" ? parsed.earlyCloseMin : undefined,
          fetchedAt: dbRow.lastFetchedAt,
        };
        globalDailySessionCache.set(cacheKey, session);
        return session;
      }
    } catch {}
  }

  const tradingDays = sched.tradingDays || [1, 2, 3, 4, 5];
  const isScheduledDay = tradingDays.includes(zp.dayOfWeek);
  const normalClose = getEffectiveExchangeCloseMin(sched, zp.dayOfWeek);
  const normalDur = normalClose - sched.openMin;

  let isHoliday = false;
  let isOpenSession = isScheduledDay;
  let earlyCloseMin: number | undefined;
  let resolvedByYahoo = false;

  const benchmark = COUNTRY_BENCHMARK_TICKERS[sched.countryCode] || symbolOrTicker;
  if (benchmark) {
    const ySession = await fetchYahooTradingSession(benchmark, sched.timeZone, normalDur);
    if (ySession.ok && ySession.sessionDateStr) {
      if (ySession.sessionDateStr === zp.dateStr) {
        resolvedByYahoo = true;
        isOpenSession = true;
        isHoliday = false;
        if (ySession.isEarlyClose && ySession.closeMin) {
          earlyCloseMin = ySession.closeMin;
        }
      } else if (zp.minutes >= sched.openMin + 15) {
        // Only treat mismatched sessionDateStr as holiday once exchange is past open time
        resolvedByYahoo = true;
        isOpenSession = false;
        isHoliday = isScheduledDay;
      }
    }
  }

  if (!resolvedByYahoo) {
    const holidays = await ensureCountryHolidaysLoaded(sched.countryCode, zp.year);
    isHoliday = holidays.has(zp.dateStr);
    isOpenSession = isScheduledDay && !isHoliday;
  }

  const session: DailyExchangeSession = { isHoliday, isOpenSession, earlyCloseMin, fetchedAt: now };
  globalDailySessionCache.set(cacheKey, session);
  if (ctx) {
    try {
      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        symbol: "__MARKET_CALENDAR__",
        name: JSON.stringify({ isHoliday, isOpenSession, earlyCloseMin }),
        price: isHoliday ? 1 : 0,
        searchKey: dbKey,
      });
    } catch {}
  }
  return session;
}

async function getGlobalMarketStatusAndCloseMs(
  symbolOrTicker?: string,
  ctx?: any
): Promise<{ isOpen: boolean; isHoliday: boolean; latestCloseTimeMs: number }> {
  const sched = getGlobalExchangeSchedule(symbolOrTicker);
  const tradingDays = sched.tradingDays || [1, 2, 3, 4, 5];
  const now = new Date();
  const zp = getZonedDateParts(now, sched.timeZone);
  const dailySession = await resolveGlobalDailySession(ctx, sched, zp, symbolOrTicker);
  const holidays = await ensureCountryHolidaysLoaded(sched.countryCode, zp.year);

  const isHoliday = dailySession.isHoliday;
  const closeMin = dailySession.earlyCloseMin ?? getEffectiveExchangeCloseMin(sched, zp.dayOfWeek);
  const isTrading = zp.minutes >= sched.openMin && zp.minutes <= closeMin;
  const isOpen = dailySession.isOpenSession && !isHoliday && isTrading;

  let probe = new Date(now);
  if (zp.minutes < closeMin) {
    probe = new Date(probe.getTime() - 24 * 60 * 60 * 1000);
  }
  let latestCloseTimeMs = 0;
  for (let i = 0; i < 14; i++) {
    const p = getZonedDateParts(probe, sched.timeZone);
    const pHolidays = p.year === zp.year ? holidays : await ensureCountryHolidaysLoaded(sched.countryCode, p.year);
    const pCached = globalDailySessionCache.get(`${sched.countryCode}_${p.dateStr}`);
    const pIsOpenDay = pCached ? pCached.isOpenSession && !pCached.isHoliday : tradingDays.includes(p.dayOfWeek) && !pHolidays.has(p.dateStr);
    if (pIsOpenDay) {
      const pCloseMin = pCached?.earlyCloseMin ?? getEffectiveExchangeCloseMin(sched, p.dayOfWeek);
      const diffMin = pCloseMin - p.minutes;
      latestCloseTimeMs = Math.floor((probe.getTime() + diffMin * 60 * 1000) / 60000) * 60000;
      break;
    }
    probe = new Date(probe.getTime() - 24 * 60 * 60 * 1000);
  }
  return { isOpen, isHoliday, latestCloseTimeMs };
}

export interface IndianMarketStatus {
  isOpen: boolean;
  isWeekend: boolean;
  isHoliday: boolean;
  isNonMarketHours: boolean;
  isNightNavWindow: boolean; // 9:00 PM to 12:00 AM IST on weekdays when AMCs release daily NAVs
  reason: string;
  istDateStr: string;
  istTimeStr: string;
  currentMinutes: number;
}

/**
 * Calculates current Indian Stock Market (NSE/BSE) trading session state in IST (UTC+5:30).
 * Continuous trading session: 09:15 AM to 03:30 PM IST on weekdays, excluding public holidays.
 * AMC Daily NAV Release Window: 09:00 PM to 12:00 AM IST (21:00 to 24:00 IST = 1260 to 1440 min).
 */
export function getIndianMarketStatus(customNow?: Date): IndianMarketStatus {
  const ms = (customNow || new Date()).getTime();
  // Shift UTC epoch by +05:30 and read via UTC getters so calculation is immune to host timezone
  const istDate = new Date(ms + 5.5 * 60 * 60 * 1000);

  const dayOfWeek = istDate.getUTCDay(); // 0 = Sunday, 6 = Saturday
  const hours = istDate.getUTCHours();
  const minutes = istDate.getUTCMinutes();
  const currentMinutes = hours * 60 + minutes;

  const m = String(istDate.getUTCMonth() + 1).padStart(2, "0");
  const d = String(istDate.getUTCDate()).padStart(2, "0");
  const istDateStr = `${istDate.getUTCFullYear()}-${m}-${d}`;

  // Friday night AMC NAV publishing window extends until 02:00 AM IST on Saturday
  const isSaturdayEarlyMorning = dayOfWeek === 6 && currentMinutes <= 120;
  const isSpecialWeekendOpen = indianSpecialOpenDates.has(istDateStr);
  const isWeekend = !isSpecialWeekendOpen && (dayOfWeek === 0 || (dayOfWeek === 6 && !isSaturdayEarlyMorning));

  const isHoliday = !isSpecialWeekendOpen && (indianHolidayCache ? indianHolidayCache.dates.has(istDateStr) : false);

  // NSE/BSE Trading Hours: 09:15 AM to 03:30 PM IST (555 to 930 minutes)
  const isTradingSession = currentMinutes >= 555 && currentMinutes <= 930;
  const isOpen = !isWeekend && !isHoliday && isTradingSession;
  const isNonMarketHours = !isOpen;

  // AMC Daily NAV Release Window: 09:00 PM to 12:00 AM IST on regular weekdays + Friday night rollover to Saturday 02:00 AM IST
  const isNightNavWindow = (!isWeekend && !isHoliday && currentMinutes >= 1260) || isSaturdayEarlyMorning;

  let reason = "Market Open (Trading Active)";
  if (isSaturdayEarlyMorning) {
    reason = "Market Closed (Friday Night AMC NAV Release Window: 9 PM - 2 AM IST)";
  } else if (isWeekend) {
    reason = dayOfWeek === 6 ? "Market Closed (Saturday - No NAV Updates)" : "Market Closed (Sunday - No NAV Updates)";
  } else if (isHoliday) {
    reason = "Market Closed (NSE/BSE Public Holiday - No NAV Updates)";
  } else if (isNightNavWindow) {
    reason = "Market Closed (Night NAV Release Window: 9 PM - 12 AM IST)";
  } else if (currentMinutes < 555) {
    reason = "Market Closed (Pre-Market / Opens 9:15 AM IST)";
  } else if (currentMinutes > 930) {
    reason = "Market Closed (After-Hours / Closes 3:30 PM IST)";
  }

  const istTimeStr = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")} IST`;

  return {
    isOpen,
    isWeekend,
    isHoliday,
    isNonMarketHours,
    isNightNavWindow,
    reason,
    istDateStr,
    istTimeStr,
    currentMinutes,
  };
}

/**
 * Public query for client components to display current market status.
 */
export const getMarketStatus = query({
  args: {},
  handler: async () => {
    return getIndianMarketStatus();
  },
});

/**
 * Calculates the UTC timestamp (ms) of the most recent completed market trading session close (15:30 IST).
 * - If called after 15:30 IST on a weekday trading day, returns today at 15:30 IST.
 * - If called before 15:30 IST on a trading day or on weekend/holiday, rolls backwards to the prior trading session's close.
 */
export function getLatestMarketCloseTimeMs(customNow?: Date): number {
  const ms = (customNow || new Date()).getTime();
  const istDate = new Date(ms + 5.5 * 60 * 60 * 1000);

  const currentMinutes = istDate.getUTCHours() * 60 + istDate.getUTCMinutes();

  const target = new Date(istDate);
  // If today is a trading day but it's before 15:30 IST (930 mins),
  // today's session has not closed yet; latest closed session was previous trading day.
  if (currentMinutes < 930) {
    target.setUTCDate(target.getUTCDate() - 1);
  }

  for (let i = 0; i < 14; i++) {
    const day = target.getUTCDay();
    const m = String(target.getUTCMonth() + 1).padStart(2, "0");
    const d = String(target.getUTCDate()).padStart(2, "0");
    const dateStr = `${target.getUTCFullYear()}-${m}-${d}`;
    const isWeekend = day === 0 || day === 6;
    const isHoliday = indianHolidayCache ? indianHolidayCache.dates.has(dateStr) : false;
    if (!isWeekend && !isHoliday) {
      // 15:30 IST on target date in UTC is 10:00 UTC (15:30 - 5:30)
      return Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate(), 10, 0, 0);
    }
    target.setUTCDate(target.getUTCDate() - 1);
  }
  return 0;
}

/**
 * Calculates the latest expected published AMFI trade date in "DD-MM-YYYY" format based on IST timezone.
 * - AMCs compute and release new NAV batches each weekday starting at 09:00 PM IST (1260 mins).
 * - Before 09:00 PM IST on a trading day, today's NAV is not published yet; the latest expected date is the PREVIOUS trading session.
 * - After 09:00 PM IST on a trading day, today's NAV begins releasing.
 * - Weekends (Sat/Sun) and Indian Market Public Holidays roll back to the most recent completed trading session (e.g. Friday).
 */
export function getLatestExpectedMfNavDate(customNow?: Date): string {
  const ms = (customNow || new Date()).getTime();
  const ist = new Date(ms + 5.5 * 60 * 60 * 1000);

  const currentMinutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();

  const target = new Date(ist);
  // Before 9:00 PM IST, today's NAV has not been generated by AMCs yet
  if (currentMinutes < 1260) {
    target.setUTCDate(target.getUTCDate() - 1);
  }

  // Roll backwards past weekends and NSE/BSE holidays
  for (let i = 0; i < 14; i++) {
    const day = target.getUTCDay();
    const m = String(target.getUTCMonth() + 1).padStart(2, "0");
    const d = String(target.getUTCDate()).padStart(2, "0");
    const dateStr = `${target.getUTCFullYear()}-${m}-${d}`;
    const isWeekend = day === 0 || day === 6;
    const isHoliday = indianHolidayCache ? indianHolidayCache.dates.has(dateStr) : false;
    if (!isWeekend && !isHoliday) {
      return `${d}-${m}-${target.getUTCFullYear()}`;
    }
    target.setUTCDate(target.getUTCDate() - 1);
  }
  return "";
}

const MONTH_MAP: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Converts "DD-MM-YYYY", "DD-MMM-YYYY" (e.g. 24-Sep-2026), or "YYYY-MM-DD" string into UTC timestamp milliseconds for safe comparison.
 */
export function parseNavDateToMs(dateStr: string): number {
  if (!dateStr) return 0;
  const parts = dateStr.trim().split(/[-/\s]+/);
  if (parts.length === 3) {
    if (parts[0].length === 4) {
      // YYYY-MM-DD
      const y = Number(parts[0]);
      const mStr = parts[1].toLowerCase().slice(0, 3);
      const m = MONTH_MAP[mStr] !== undefined ? MONTH_MAP[mStr] : Number(parts[1]) - 1;
      const d = Number(parts[2]);
      if (!isNaN(y) && !isNaN(m) && !isNaN(d) && m >= 0 && m <= 11 && d >= 1 && d <= 31) {
        return Date.UTC(y, m, d);
      }
    } else {
      // DD-MM-YYYY or DD-MMM-YYYY (e.g. 24-Sep-2026 or 24-09-2026)
      const d = Number(parts[0]);
      const mStr = parts[1].toLowerCase().slice(0, 3);
      const m = MONTH_MAP[mStr] !== undefined ? MONTH_MAP[mStr] : Number(parts[1]) - 1;
      const y = Number(parts[2]);
      if (!isNaN(y) && !isNaN(m) && !isNaN(d) && m >= 0 && m <= 11 && d >= 1 && d <= 31) {
        return Date.UTC(y, m, d);
      }
    }
  }
  const f = new Date(dateStr);
  return isNaN(f.getTime()) ? 0 : f.getTime();
}

/**
 * Dynamic AMFI Cache Freshness Policy (IST Timezone Aware):
 */
export function getMfCacheTtlMs(): number {
  const status = getIndianMarketStatus();
  // 1. Weekends & official NSE/BSE holidays: AMCs do not publish new NAVs, cache stays frozen
  if (status.isWeekend || status.isHoliday) {
    return 24 * 60 * 60 * 1000;
  }
  // 2. Weekday Night NAV release window (09:00 PM to 12:00 AM IST) - 50-minute TTL for 1-hour interval cron
  if (status.isNightNavWindow) {
    return 50 * 60 * 1000;
  }
  // 3. Regular daytime market hours (NAV does not change intraday)
  return 6.5 * 60 * 60 * 1000;
}

/**
 * Primary AMFI Gateway:
 * - Checks persistent Cache DB first.
 * - Compares cached navDate against getLatestExpectedMfNavDate().
 * - If cached navDate matches or exceeds expected trade date, the record is ALREADY current
 *   for this trading day and returns with zero network requests.
 * - If cached navDate is older than expected trade date (e.g. yesterday's date when today's
 *   date is expected), the record is STALE and re-queries AMFI/MFAPI directly!
 * - If forced (args.force = true), re-verifies immediately.
 */
async function fetchMfPrevNav(schemeCode: number, currentNavDate?: string): Promise<number | undefined> {
  if (!schemeCode || schemeCode <= 0) return undefined;
  try {
    const res = await fetch(`https://api.mfapi.in/mf/${schemeCode}`, {
      headers: AMFI_CLEAN_HEADERS,
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return undefined;
    const json: any = await res.json();
    const data: any[] = Array.isArray(json?.data) ? json.data : [];
    if (data.length < 2) return undefined;
    const currentDateMs = currentNavDate ? parseNavDateToMs(currentNavDate) : 0;
    const firstDateMs = data[0]?.date ? parseNavDateToMs(data[0].date) : 0;
    const prevEntry =
      currentDateMs > 0 && firstDateMs > 0 && firstDateMs < currentDateMs
        ? data[0]
        : data[1];
    const parsed = parseFloat(prevEntry?.nav);
    return !isNaN(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function getOrFetchMfNavWithCache(
  ctx: any,
  name: string,
  notes?: string,
  options?: { force?: boolean; knownSchemeCode?: number; knownIsin?: string; knownTicker?: string; statementPrice?: number }
): Promise<{ nav: number; date?: string; prevNav?: number; schemeName?: string; schemeCode?: number; isin?: string } | null> {
  await hydrateIndianCalendar(ctx);
  const indianMkt = getIndianMarketStatus();
  const cleanKey = normalizeMfSearchKey(name);
  const combined = `${name} ${notes || ''}`;
  const resolvedIsin = options?.knownIsin || (combined.match(/\b(INF[A-Z0-9]{9})\b/i)?.[1]?.toUpperCase());
  const withoutFolio = combined.replace(/\b(?:folio|folio\s*no|folio\s*number|ac\s*no|account|acc)\s*[:#-]?\s*[\w\/-]+/gi, '');
  const explicitSchemeMatch = withoutFolio.match(/\b(?:scheme\s*code|amfi\s*code|amfi)\s*[:#-]?\s*(\d{6})\b/i);
  const explicitCode = options?.knownSchemeCode || (explicitSchemeMatch ? parseInt(explicitSchemeMatch[1], 10) : undefined);

  // 1. Check persistent Cache DB first (queries by isin, schemeCode, or searchKey)
  const cached: any = await ctx.runQuery(internal.investments.internalGetCachedMfNav, {
    isin: resolvedIsin,
    schemeCode: explicitCode,
    searchKey: cleanKey,
  });

  // Self-healing: if cached record exists but was missing isin, and we now have resolvedIsin,
  // update the cache record in the DB!
  if (cached && !cached.isin && resolvedIsin) {
    await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
      isin: resolvedIsin,
      schemeCode: cached.schemeCode,
      schemeName: cached.schemeName,
      nav: cached.nav,
      navDate: cached.navDate,
      prevNav: cached.prevNav,
      searchKey: cached.searchKey || cleanKey,
    });
    cached.isin = resolvedIsin;
  }

  const now = Date.now();
  const expectedDate = getLatestExpectedMfNavDate();
  const expectedDateMs = parseNavDateToMs(expectedDate);
  const cachedDateMs = cached?.navDate ? parseNavDateToMs(cached.navDate) : 0;
  const isCachedCompatible = cached ? isMfCandidateCompatible(cached.schemeName, cleanKey) : false;
  // If the cached entry's navDate is older than 45 days, or fails differentiator check, reject it completely
  const isCachedDead = !cachedDateMs || (now - cachedDateMs) > 45 * 24 * 60 * 60 * 1000 || !isCachedCompatible;
  // If the cached entry's navDate is earlier than expected latest trade date, it is mathematically stale
  const isDateStale = isCachedDead || !cached?.navDate || cachedDateMs < expectedDateMs;

  // 1. If not forcing refresh, cached is alive and compatible, and cached NAV date matches expected latest trade date:
  if (!options?.force && cached && isCachedCompatible && !isCachedDead && cached.nav > 0 && !isDateStale) {
    let resolvedPrevNav: number | undefined = cached.prevNav;
    if ((!resolvedPrevNav || resolvedPrevNav <= 0) && cached.schemeCode > 0) {
      resolvedPrevNav = await fetchMfPrevNav(cached.schemeCode, cached.navDate);
      if (resolvedPrevNav && resolvedPrevNav > 0) {
        await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
          isin: cached.isin || resolvedIsin,
          schemeCode: cached.schemeCode,
          schemeName: cached.schemeName,
          nav: cached.nav,
          navDate: cached.navDate,
          prevNav: resolvedPrevNav,
          searchKey: cached.searchKey || cleanKey,
        });
      }
    }
    return {
      nav: cached.nav,
      date: cached.navDate,
      schemeName: cached.schemeName,
      prevNav: resolvedPrevNav,
      schemeCode: cached.schemeCode,
      isin: cached.isin || resolvedIsin,
    };
  }

  // 2. Cache miss, force requested, or cached date is stale/dead/incompatible:
  // CRITICAL: NEVER pass cached.schemeCode as knownCode! Only explicitCode from user notes or options!
  const knownCode = explicitCode;
  const amfi = await fetchMfNav(name, notes, knownCode, resolvedIsin, options?.statementPrice);
  if (amfi && amfi.nav > 0) {
    const finalIsin = amfi.isin || resolvedIsin;
    const resolvedCode = amfi.schemeCode || knownCode || 0;
    const amfiDate = amfi.date || expectedDate;
    let resolvedPrevNav = amfi.prevNav;
    if ((!resolvedPrevNav || resolvedPrevNav <= 0) && cached?.nav && cached.nav > 0 && cached.navDate && parseNavDateToMs(cached.navDate) !== parseNavDateToMs(amfiDate)) {
      resolvedPrevNav = cached.nav;
    }
    if ((!resolvedPrevNav || resolvedPrevNav <= 0) && resolvedCode > 0) {
      resolvedPrevNav = await fetchMfPrevNav(resolvedCode, amfiDate);
    }
    if (resolvedCode > 0 || finalIsin || cleanKey) {
      // Immediately correct / update the cache DB with 100% authentic AMFI data
      await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
        isin: finalIsin,
        schemeCode: resolvedCode || 0,
        schemeName: amfi.schemeName || name,
        nav: amfi.nav,
        navDate: amfiDate,
        prevNav: resolvedPrevNav,
        searchKey: cleanKey,
      });
    }
    return { ...amfi, prevNav: resolvedPrevNav, isin: finalIsin };
  }

  // 4. Fallback: If AMFI network timed out or failed temporarily, return cached record ONLY if not dead
  if (cached && !isCachedDead && cached.nav > 0) {
    return {
      nav: cached.nav,
      date: cached.navDate,
      schemeName: cached.schemeName,
      prevNav: cached.prevNav,
      schemeCode: cached.schemeCode,
      isin: cached.isin || resolvedIsin,
    };
  }

  return null;
}

/**
 * Automatically propagates authentic fresh NAVs from mfNavCache into matching user investment holdings.
 */
export const internalSyncHoldingsFromMfCache = internalMutation({
  args: {},
  handler: async (ctx) => {
    const allCache = await ctx.db.query("mfNavCache").collect();
    if (allCache.length === 0) return { updated: 0 };

    const cacheBySchemeCode = new Map<number, (typeof allCache)[0]>();
    const cacheByIsin = new Map<string, (typeof allCache)[0]>();
    const cacheByKey = new Map<string, (typeof allCache)[0]>();

    for (const c of allCache) {
      if (c.schemeCode > 0) cacheBySchemeCode.set(c.schemeCode, c);
      if (c.isin) cacheByIsin.set(c.isin.toUpperCase(), c);
      if (c.searchKey) cacheByKey.set(c.searchKey, c);
    }

    const investments = await ctx.db.query("investments").collect();
    let updated = 0;
    const now = Date.now();
    const todayIst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);

    for (const inv of investments) {
      const isMf =
        inv.assetType === "mutual_fund" ||
        (inv.assetType === "gold" && /fund/i.test(inv.name)) ||
        (Boolean(inv.isin) && inv.isin!.toUpperCase().startsWith("INF")) ||
        (Boolean(inv.schemeCode) && inv.schemeCode! > 0);
      if (!isMf) {
        continue;
      }
      let match: (typeof allCache)[0] | undefined;
      if (inv.schemeCode && cacheBySchemeCode.has(inv.schemeCode)) {
        match = cacheBySchemeCode.get(inv.schemeCode);
      } else if (inv.isin && cacheByIsin.has(inv.isin.toUpperCase())) {
        match = cacheByIsin.get(inv.isin.toUpperCase());
      } else {
        const key = normalizeMfSearchKey(inv.name);
        if (key && cacheByKey.has(key)) {
          match = cacheByKey.get(key);
        }
      }

      if (match && match.nav > 0) {
        let shouldApply = true;
        let clearManual = false;
        if (inv.manualPrice) {
          const manualAgeMs = inv.manualPriceUpdatedAt ? now - inv.manualPriceUpdatedAt : now - (inv.updatedAt || inv.createdAt);
          const manualDateIst = inv.manualPriceUpdatedAt
            ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(inv.manualPriceUpdatedAt)
            : null;
          const isNextDay = manualAgeMs >= 18 * 60 * 60 * 1000 || (manualDateIst !== null && manualDateIst !== todayIst);
          const divergent = inv.currentPrice && inv.currentPrice > 0 && Math.abs(match.nav - inv.currentPrice) / match.nav > 0.005;
          if (isNextDay || divergent) {
            clearManual = true;
          } else {
            shouldApply = false;
          }
        }

        if (!shouldApply) continue;

        const units = inv.units || (inv.currentPrice ? inv.currentValue / inv.currentPrice : 0);
        const newCurrentValue = units > 0 ? Number((units * match.nav).toFixed(2)) : inv.currentValue;
        const newPrevClose = match.prevNav && match.prevNav > 0 ? match.prevNav : inv.prevClose;

        if (
          inv.currentPrice !== match.nav ||
          inv.currentValue !== newCurrentValue ||
          newPrevClose !== inv.prevClose ||
          clearManual
        ) {
          await ctx.db.patch(inv._id, {
            currentPrice: match.nav,
            currentValue: newCurrentValue,
            prevClose: newPrevClose,
            schemeCode: match.schemeCode || inv.schemeCode,
            isin: match.isin || inv.isin,
            ...(clearManual ? { manualPrice: false, manualPriceUpdatedAt: undefined } : {}),
            updatedAt: now,
          });
          updated++;
        }
      }
    }
    return { updated };
  },
});

/**
 * Lists all distinct mutual fund schemes currently held by ANY user across the entire application.
 */
export const internalListAllInvestedMfSchemes = internalQuery({
  args: {},
  handler: async (ctx) => {
    const investments = await ctx.db.query("investments").collect();
    const mfInvestments = investments.filter(
      (inv) =>
        inv.assetType === "mutual_fund" ||
        (inv.assetType === "gold" && /fund/i.test(inv.name)) ||
        (Boolean(inv.isin) && inv.isin!.toUpperCase().startsWith("INF")) ||
        (Boolean(inv.schemeCode) && inv.schemeCode! > 0)
    );

    const uniqueFunds = new Map<string, {
      name: string;
      notes?: string;
      schemeCode?: number;
      isin?: string;
      searchKey: string;
    }>();

    for (const inv of mfInvestments) {
      const isin = inv.isin?.toUpperCase();
      const code = inv.schemeCode;
      const searchKey = normalizeMfSearchKey(inv.name);
      const key = isin || (code && code > 0 ? `code_${code}` : searchKey);

      if (!uniqueFunds.has(key)) {
        uniqueFunds.set(key, {
          name: inv.name,
          notes: inv.notes,
          schemeCode: code,
          isin,
          searchKey,
        });
      }
    }

    return Array.from(uniqueFunds.values());
  },
});

/**
 * Background verification and maintenance action:
 * Rechecks all invested mutual fund schemes across all users against official AMFI API.
 * 
 * Schedule & Market Timing Rules:
 * - Runs during the AMC Night NAV Release Window (09:00 PM to 12:00 AM IST) on weekdays.
 * - Weekends (Saturday & Sunday) and official NSE/BSE holidays have NO NAV publication.
 *   This action immediately skips on weekends/holidays with ZERO API calls and ZERO DB writes.
 * - During active night windows, runs at 1-hour intervals to verify and overwrite the cache DB
 *   with newly published authentic NAVs and update all users' holdings.
 */
/**
 * 2-Trigger Holiday Confirmation State:
 * On a detected holiday, the first 2 triggers verify whether prices match previous close.
 * Once 2 triggers confirm prices are unchanged, the market is paused for the rest of that day.
 */
async function getHolidayPauseState(ctx: any, scopeKey: string): Promise<{ count: number; isPaused: boolean; isConfirmedOpen: boolean }> {
  try {
    const row: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
      searchKey: `__holiday_pause_${scopeKey}__`,
    });
    const count = typeof row?.price === "number" ? Math.trunc(row.price) : 0;
    return { count, isPaused: count >= 2, isConfirmedOpen: count === -1 };
  } catch {
    return { count: 0, isPaused: false, isConfirmedOpen: false };
  }
}

async function recordHolidayTriggerResult(ctx: any, scopeKey: string, pricesMoved: boolean): Promise<{ count: number; isPaused: boolean; isConfirmedOpen: boolean }> {
  const prev = await getHolidayPauseState(ctx, scopeKey);
  if (prev.isConfirmedOpen) {
    return prev;
  }
  const nextCount = pricesMoved ? -1 : Math.min(2, Math.max(0, prev.count) + 1);
  try {
    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      symbol: "__HOLIDAY_PAUSE__",
      name: pricesMoved ? "CONFIRMED_OPEN" : nextCount >= 2 ? "PAUSED_CONFIRMED" : "CONFIRMING_1",
      price: nextCount,
      searchKey: `__holiday_pause_${scopeKey}__`,
    });
  } catch {}
  return { count: nextCount, isPaused: nextCount >= 2, isConfirmedOpen: nextCount === -1 };
}

/**
 * Twice-Daily Market Holiday & Session Calendar Sync (03:00 AM IST & 08:45 AM IST every day):
 * - India: Upstox + NSE trading holidays + Yahoo ^NSEI currentTradingPeriod (catches weekend special sessions).
 * - Global: Yahoo Finance currentTradingPeriod per active exchange (catches non-bank holidays & early closes),
 *   with Nager.Date / OpenHolidaysAPI as secondary fallback.
 */
export const internalSyncDailyMarketCalendarsJob = internalAction({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const istNow = new Date(now + 5.5 * 60 * 60 * 1000);
    const istYear = istNow.getUTCFullYear();
    const istDateStr = `${istYear}-${String(istNow.getUTCMonth() + 1).padStart(2, "0")}-${String(istNow.getUTCDate()).padStart(2, "0")}`;

    // 1. Sync Indian holidays (Upstox + NSE) and check ^NSEI for special weekend open sessions
    const indianHolidays = await ensureIndianHolidaysLoaded(true);
    const nseiSession = await fetchYahooTradingSession("^NSEI", "Asia/Kolkata", 375);
    if (nseiSession.ok && nseiSession.sessionDateStr === istDateStr) {
      const dow = istNow.getUTCDay();
      if (dow === 0 || dow === 6) {
        indianSpecialOpenDates.add(istDateStr);
      }
    }
    try {
      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        symbol: "__MARKET_CALENDAR__",
        name: JSON.stringify({
          year: istYear,
          dates: Array.from(indianHolidays),
          specialOpenDates: Array.from(indianSpecialOpenDates),
          istDateStr,
          isHolidayToday: indianHolidays.has(istDateStr) && !indianSpecialOpenDates.has(istDateStr),
        }),
        price: indianHolidays.has(istDateStr) ? 1 : 0,
        searchKey: "__market_cal_india__",
      });
    } catch {}

    // 2. Sync active global exchanges held by users (always include US as baseline)
    const allInvestments: any[] = await ctx.runQuery(internal.investments.internalListInvestments, {});
    const activeSchedules = new Map<string, ExchangeSchedule>();
    activeSchedules.set("US", US_DEFAULT_EXCHANGE_SCHEDULE);

    for (const inv of allInvestments || []) {
      if (inv.assetType === "stocks" && isGlobalEquityInstrument(inv.name, inv.ticker, inv.isin)) {
        const sched = getGlobalExchangeSchedule(inv.ticker || inv.name);
        if (!activeSchedules.has(sched.countryCode)) {
          activeSchedules.set(sched.countryCode, sched);
        }
      }
    }

    const syncedCountries: string[] = [];
    for (const [countryCode, sched] of activeSchedules.entries()) {
      const zp = getZonedDateParts(new Date(now), sched.timeZone);
      globalDailySessionCache.delete(`${countryCode}_${zp.dateStr}`);
      await resolveGlobalDailySession(ctx, sched, zp);
      syncedCountries.push(`${countryCode}:${zp.dateStr}`);
    }

    console.log(`[DailyMarketCalendar] Synced India (${istDateStr}, holiday=${indianHolidays.has(istDateStr)}) + ${syncedCountries.length} global exchanges.`);
    return { istDateStr, indianHolidayCount: indianHolidays.size, syncedCountries };
  },
});

export const internalVerifyAndCleanMfCacheJob = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();

    if (marketStatus.isWeekend) {
      return { skipped: true, reason: marketStatus.reason };
    }
    if (marketStatus.isHoliday) {
      const pauseState = await getHolidayPauseState(ctx, `IN_MF_${marketStatus.istDateStr}`);
      if (pauseState.isPaused) {
        return { skipped: true, reason: `${marketStatus.reason} (paused after 2 confirmations)` };
      }
      if (!pauseState.isConfirmedOpen) {
        const sampleSchemes: any[] = await ctx.runQuery(internal.investments.internalListAllInvestedMfSchemes, {});
        let moved = false;
        for (const s of (sampleSchemes || []).slice(0, 3)) {
          const cached: any = await ctx.runQuery(internal.investments.internalGetCachedMfNav, {
            isin: s.isin, schemeCode: s.schemeCode, searchKey: s.searchKey,
          });
          const amfi = await fetchMfNav(s.name, s.notes, s.schemeCode, s.isin);
          if (amfi && amfi.nav > 0 && (!cached || cached.nav !== amfi.nav || (amfi.date && cached.navDate !== amfi.date))) {
            moved = true;
            break;
          }
        }
        const res = await recordHolidayTriggerResult(ctx, `IN_MF_${marketStatus.istDateStr}`, moved);
        if (!moved) {
          return { skipped: true, reason: `${marketStatus.reason} (confirm ${res.count}/2)` };
        }
      }
    }

    // 1. Fetch all distinct mutual fund schemes invested across ALL users in the app
    const investedSchemes: any[] = await ctx.runQuery(internal.investments.internalListAllInvestedMfSchemes, {});
    if (!investedSchemes || investedSchemes.length === 0) return { verified: 0 };

    const expectedDate = getLatestExpectedMfNavDate();
    const expectedDateMs = parseNavDateToMs(expectedDate);
    const now = Date.now();
    const ttlMs = getMfCacheTtlMs(); // 50 mins during 9 PM - 12 AM night window

    let updatedCount = 0;

    for (const scheme of investedSchemes) {
      // Check existing cache record
      const cached: any = await ctx.runQuery(internal.investments.internalGetCachedMfNav, {
        isin: scheme.isin,
        schemeCode: scheme.schemeCode,
        searchKey: scheme.searchKey,
      });

      const cachedDateMs = cached?.navDate ? parseNavDateToMs(cached.navDate) : 0;
      const isDateStale = !cached?.navDate || cachedDateMs < expectedDateMs;
      const isTtlExpired = !cached?.lastFetchedAt || (now - cached.lastFetchedAt >= ttlMs);

      // Re-verify if date is stale or TTL has expired (1 hour interval during night window)
      if (isDateStale || isTtlExpired) {
        try {
          const amfi = await fetchMfNav(scheme.name, scheme.notes, scheme.schemeCode, scheme.isin);
          if (amfi && amfi.nav > 0) {
            await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
              isin: amfi.isin || scheme.isin,
              schemeCode: amfi.schemeCode || scheme.schemeCode || 0,
              schemeName: amfi.schemeName || scheme.name,
              nav: amfi.nav,
              navDate: amfi.date || expectedDate,
              prevNav: amfi.prevNav,
              searchKey: scheme.searchKey,
            });
            updatedCount++;
          }
        } catch (err) {
          console.warn(`[CronVerify] Error verifying ${scheme.name}:`, err);
        }
      }
    }

    // 2. Propagate newly verified authentic NAVs to matching holdings across ALL users
    await ctx.runMutation(internal.investments.internalSyncHoldingsFromMfCache, {});

    // 3. Fully sync and reconcile all active portfolio holdings with official live market prices
    try {
      await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, { force: true });
    } catch (err) {
      console.warn("[CronVerify] Error in syncLiveMarketPrices:", err);
    }

    return { verified: investedSchemes.length, updated: updatedCount };
  },
});

async function runAllInvestedMfSchemesSync(ctx: any, logTag: string): Promise<{ verified: number; updated: number }> {
  const investedSchemes: any[] = await ctx.runQuery(
    internal.investments.internalListAllInvestedMfSchemes,
    {}
  );
  if (!investedSchemes || investedSchemes.length === 0) {
    console.log(`[${logTag}] No active mutual fund holdings found across users.`);
    return { verified: 0, updated: 0 };
  }

  let updatedCount = 0;

  for (let sIdx = 0; sIdx < investedSchemes.length; sIdx++) {
    const scheme = investedSchemes[sIdx];
    if (sIdx > 0) {
      await sleepWithJitter(250, 450);
    }
    try {
      const cached: any = await ctx.runQuery(
        internal.investments.internalGetCachedMfNav,
        {
          isin: scheme.isin,
          schemeCode: scheme.schemeCode,
          searchKey: scheme.searchKey,
        }
      );

      const amfi = await fetchMfNav(scheme.name, scheme.notes, scheme.schemeCode, scheme.isin);
      if (amfi && amfi.nav > 0) {
        const cachedDateMs = cached?.navDate ? parseNavDateToMs(cached.navDate) : 0;
        const amfiDateMs = amfi.date ? parseNavDateToMs(amfi.date) : 0;
        const isNewerOrSameDate = !cachedDateMs || !amfiDateMs || amfiDateMs >= cachedDateMs;
        const navChanged = isNewerOrSameDate && (
          !cached ||
          (amfiDateMs > cachedDateMs) ||
          cached.nav !== amfi.nav ||
          (amfi.date && cached.navDate !== amfi.date)
        );
        if (navChanged) {
          const derivedPrevNav =
            amfi.prevNav ??
            (amfi.date && cached?.navDate && parseNavDateToMs(cached.navDate) !== parseNavDateToMs(amfi.date) && cached.nav > 0 ? cached.nav : undefined);
          await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
            isin: amfi.isin || scheme.isin,
            schemeCode: amfi.schemeCode || scheme.schemeCode || 0,
            schemeName: amfi.schemeName || scheme.name,
            nav: amfi.nav,
            navDate: amfi.date || "",
            prevNav: derivedPrevNav,
            searchKey: scheme.searchKey,
          });
          updatedCount++;
        }
      }
    } catch (err) {
      console.warn(`[${logTag}] Error syncing scheme ${scheme.name}:`, err);
    }
  }

  console.log(`[${logTag}] Verified ${investedSchemes.length} schemes. Updated: ${updatedCount}`);

  await ctx.runMutation(internal.investments.internalSyncHoldingsFromMfCache, {});

  if (updatedCount > 0) {
    try {
      await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, {
        force: false,
        assetTypes: ["mutual_fund", "gold"],
      });
    } catch (err) {
      console.warn(`[${logTag}] Error in syncLiveMarketPrices:`, err);
    }
  }

  return { verified: investedSchemes.length, updated: updatedCount };
}

/**
 * Automated 6x Daily Mutual Fund Sync Job (mfapi.in Schedule):
 * Triggers exactly 5 minutes after mfapi's 6 daily publishing batches:
 * - 10:10 AM IST (10:05 + 5m) -> 04:40 UTC ("40 4 * * *")
 * - 02:10 PM IST (02:05 + 5m) -> 08:40 UTC ("40 8 * * *")
 * - 06:10 PM IST (06:05 + 5m) -> 12:40 UTC ("40 12 * * *")
 * - 09:10 PM IST (09:05 + 5m) -> 15:40 UTC ("40 15 * * *")
 * - 03:14 AM IST (03:09 + 5m) -> 21:44 UTC ("44 21 * * *")
 * - 05:10 AM IST (05:05 + 5m) -> 23:40 UTC ("40 23 * * *")
 *
 * Fetches the newly released NAVs from mfapi.in, updates mfNavCache, and reconciles all user holdings.
 */
export const internalSyncMfApi6xDailyJob = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    // Saturday 03:14 AM and 05:10 AM IST runs capture Friday night's late mfapi.in NAV batches
    const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const isSatEarlyWindow = istNow.getUTCDay() === 6 && marketStatus.currentMinutes <= 360;
    const prevIstDate = new Date(istNow.getTime() - 24 * 60 * 60 * 1000);
    const prevIstDateStr = `${prevIstDate.getUTCFullYear()}-${String(prevIstDate.getUTCMonth() + 1).padStart(2, "0")}-${String(prevIstDate.getUTCDate()).padStart(2, "0")}`;
    const isEffectiveHoliday = isSatEarlyWindow
      ? Boolean(indianHolidayCache?.dates.has(prevIstDateStr)) && !indianSpecialOpenDates.has(prevIstDateStr)
      : marketStatus.isHoliday;

    if (marketStatus.isWeekend && !isSatEarlyWindow) {
      console.log(`[MfApi6xDaily] Market closed today (${marketStatus.reason}). Skipping.`);
      return { skipped: true, reason: marketStatus.reason };
    }
    if (isSatEarlyWindow && isEffectiveHoliday) {
      console.log(`[MfApi6xDaily] Friday ${prevIstDateStr} was an NSE/BSE holiday. Skipping Saturday early batch.`);
      return { skipped: true, reason: `Friday holiday (${prevIstDateStr})` };
    }
    if (marketStatus.isHoliday) {
      const pauseState = await getHolidayPauseState(ctx, `IN_MF_${marketStatus.istDateStr}`);
      if (pauseState.isPaused) {
        console.log(`[MfApi6xDaily] Holiday confirmed for ${marketStatus.istDateStr} (paused). Skipping.`);
        return { skipped: true, reason: `Holiday confirmed (${marketStatus.istDateStr})` };
      }
      if (!pauseState.isConfirmedOpen) {
        const sampleSchemes: any[] = await ctx.runQuery(internal.investments.internalListAllInvestedMfSchemes, {});
        let moved = false;
        for (const s of (sampleSchemes || []).slice(0, 3)) {
          const cached: any = await ctx.runQuery(internal.investments.internalGetCachedMfNav, {
            isin: s.isin, schemeCode: s.schemeCode, searchKey: s.searchKey,
          });
          const amfi = await fetchMfNav(s.name, s.notes, s.schemeCode, s.isin);
          if (amfi && amfi.nav > 0 && (!cached || cached.nav !== amfi.nav || (amfi.date && cached.navDate !== amfi.date))) {
            moved = true;
            break;
          }
        }
        const res = await recordHolidayTriggerResult(ctx, `IN_MF_${marketStatus.istDateStr}`, moved);
        if (!moved) {
          console.log(`[MfApi6xDaily] Holiday ${marketStatus.istDateStr} unchanged (confirm ${res.count}/2). Skipping.`);
          return { skipped: true, reason: `Holiday confirm ${res.count}/2 (${marketStatus.istDateStr})` };
        }
      }
    }
    console.log("[MfApi6xDaily] Starting 6x daily scheduled mutual fund sync...");
    return await runAllInvestedMfSchemesSync(ctx, "MfApi6xDaily");
  },
});

/**
 * Secondary Saturday Afternoon AMFI Cleanup Job (03:00 PM IST Saturday):
 * Captures late Friday NAVs for International Funds and Fund of Funds (FoFs) once AMFI refreshes NAVAll.txt.
 */
export const internalSyncSaturdayMfCleanupJob = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const prevIstDate = new Date(istNow.getTime() - 24 * 60 * 60 * 1000);
    const prevIstDateStr = `${prevIstDate.getUTCFullYear()}-${String(prevIstDate.getUTCMonth() + 1).padStart(2, "0")}-${String(prevIstDate.getUTCDate()).padStart(2, "0")}`;
    const wasFridayHoliday =
      Boolean(indianHolidayCache?.dates.has(prevIstDateStr)) && !indianSpecialOpenDates.has(prevIstDateStr);

    if (wasFridayHoliday) {
      console.log(`[SaturdayCleanup] Friday ${prevIstDateStr} was an NSE/BSE holiday. Skipping.`);
      return { skipped: true, reason: `Friday holiday (${prevIstDateStr})` };
    }

    console.log("[SaturdayCleanup] Starting Saturday 3:00 PM IST AMFI cleanup sync for FoFs & International Funds...");
    return await runAllInvestedMfSchemesSync(ctx, "SaturdayCleanup");
  },
});

/**
 * Manual or client-initiated verification action to recheck all holdings against AMFI
 * and immediately correct any cache discrepancies.
 */
export const verifyAndCorrectMfCache = action({
  args: {
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { verified: 0, corrected: 0 };

    const investments: any[] = await ctx.runQuery(
      internal.investments.internalListInvestments,
      { userId }
    );

    const mfHoldings = investments.filter(
      (inv) => inv.assetType === "mutual_fund" || (inv.assetType === "gold" && /fund/i.test(inv.name))
    );

    const expectedDate = getLatestExpectedMfNavDate();
    const expectedDateMs = parseNavDateToMs(expectedDate);
    let verified = 0;
    let corrected = 0;

    for (const inv of mfHoldings) {
      const cleanKey = normalizeMfSearchKey(inv.name);
      const withoutFolio = `${inv.name} ${inv.notes || ''}`.replace(/\b(?:folio|folio\s*no|folio\s*number|ac\s*no|account|acc)\s*[:#-]?\s*[\w\/-]+/gi, '');
      const explicitSchemeMatch = withoutFolio.match(/\b(?:scheme\s*code|amfi\s*code|amfi)\s*[:#-]?\s*(\d{6})\b/i);
      const explicitCode = explicitSchemeMatch ? parseInt(explicitSchemeMatch[1], 10) : undefined;

      const cached: any = await ctx.runQuery(internal.investments.internalGetCachedMfNav, {
        schemeCode: explicitCode,
        searchKey: cleanKey,
      });

      const cachedDateMs = cached?.navDate ? parseNavDateToMs(cached.navDate) : 0;
      const isDateStale = !cached?.navDate || cachedDateMs < expectedDateMs;

      if (!args.force && cached && !isDateStale) {
        continue;
      }

      verified++;
      const knownCode = cached?.schemeCode || explicitCode;
      const amfi = await fetchMfNav(inv.name, inv.notes, knownCode);
      if (amfi && amfi.nav > 0) {
        const hasDivergence = !cached || Math.abs(cached.nav - amfi.nav) > 0.0001 || cached.navDate !== amfi.date;
        if (hasDivergence) corrected++;

        const resolvedCode = amfi.schemeCode || knownCode || 0;
        if (resolvedCode > 0) {
          await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
            schemeCode: resolvedCode,
            schemeName: amfi.schemeName || inv.name,
            nav: amfi.nav,
            navDate: amfi.date || expectedDate,
            prevNav: amfi.prevNav,
            searchKey: cleanKey,
          });
        }
      }
    }

    return { verified, corrected, expectedDate };
  },
});

// ──────────────────────────────────────────
// Dedicated Stock & Equity Cache DB Engine (35s Market / Frozen Non-Market)
// ──────────────────────────────────────────

export function normalizeStockSearchKey(name: string): string {
  if (!name) return "";
  return name
    .toLowerCase()
    .replace(/\b(limited|ltd|corporation|corp|company|co|plc|pvt|private)\b\.?/gi, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

/**
 * Checks the persistent Stock Cache Database by unique ISIN, ticker symbol, or normalized search key.
 */
export const internalGetCachedStockPrice = internalQuery({
  args: {
    isin: v.optional(v.string()),
    symbol: v.optional(v.string()),
    searchKey: v.string(),
  },
  handler: async (ctx, args) => {
    // 0. Internal daily status markers (__midday_mf_YYYY-MM-DD__, __market_close_YYYY-MM-DD__, __benchmark_index_...__) must match searchKey first so yesterday's marker never collides
    if (args.searchKey && args.searchKey.startsWith("__")) {
      const byKey = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_search_key", (q) => q.eq("searchKey", args.searchKey))
        .first();
      return byKey ?? null;
    }

    // 1. Primary: Address stock by its unique ISIN (100% unique primary mapping key)
    if (args.isin) {
      const byIsin = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_isin", (q) => q.eq("isin", args.isin!))
        .first();
      if (byIsin) return byIsin;
    }

    // 2. Secondary: Lookup by resolved Ticker.NS or Ticker.BO
    if (args.symbol) {
      const bySym = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_symbol", (q) => q.eq("symbol", args.symbol!))
        .first();
      if (bySym) return bySym;
    }

    // 3. Fallback: Search key
    if (args.searchKey) {
      const byKey = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_search_key", (q) => q.eq("searchKey", args.searchKey))
        .first();
      if (byKey) return byKey;
    }

    return null;
  },
});

/**
 * Inserts or updates an authentic stock quote into the stockPriceCache table.
 * Indexes and addresses each stock by its unique ISIN and resolved Ticker.NS / Ticker.BO.
 */
async function patchStockPriceIfChanged(
  ctx: any,
  existing: any,
  patch: {
    isin?: string;
    symbol: string;
    name: string;
    price: number;
    prevClose?: number;
    change?: number;
    changePercent?: number;
    searchKey: string;
  },
  now: number
) {
  const unchanged =
    existing.price === patch.price &&
    existing.symbol === patch.symbol &&
    existing.name === patch.name &&
    existing.isin === patch.isin &&
    existing.searchKey === patch.searchKey &&
    existing.prevClose === patch.prevClose &&
    existing.change === patch.change &&
    existing.changePercent === patch.changePercent;

  // Skip redundant DB write when identical data was already written within 30s (prevents Convex write conflicts)
  if (unchanged && existing.lastFetchedAt && now - existing.lastFetchedAt < 30_000) {
    return existing._id;
  }

  await ctx.db.patch(existing._id, {
    ...patch,
    lastFetchedAt: now,
  });
  return existing._id;
}

export const internalUpsertStockPriceCache = internalMutation({
  args: {
    isin: v.optional(v.string()),
    symbol: v.string(),
    name: v.string(),
    price: v.number(),
    prevClose: v.optional(v.number()),
    change: v.optional(v.number()),
    changePercent: v.optional(v.number()),
    searchKey: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();

    // 0. Internal daily status markers must match by searchKey first
    if (args.searchKey && args.searchKey.startsWith("__")) {
      const existingByKey = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_search_key", (q) => q.eq("searchKey", args.searchKey))
        .first();
      if (existingByKey) {
        return await patchStockPriceIfChanged(
          ctx,
          existingByKey,
          {
            isin: existingByKey.isin,
            symbol: args.symbol || existingByKey.symbol,
            name: args.name || existingByKey.name,
            price: args.price,
            prevClose: args.prevClose ?? existingByKey.prevClose,
            change: args.change ?? existingByKey.change,
            changePercent: args.changePercent ?? existingByKey.changePercent,
            searchKey: existingByKey.searchKey,
          },
          now
        );
      }
      return await ctx.db.insert("stockPriceCache", {
        isin: args.isin,
        symbol: args.symbol,
        name: args.name,
        price: args.price,
        prevClose: args.prevClose,
        change: args.change,
        changePercent: args.changePercent,
        searchKey: args.searchKey,
        lastFetchedAt: now,
      });
    }

    // 1. Check if record with this unique ISIN already exists
    if (args.isin) {
      const existing = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_isin", (q) => q.eq("isin", args.isin!))
        .first();
      if (existing) {
        return await patchStockPriceIfChanged(
          ctx,
          existing,
          {
            isin: existing.isin,
            symbol: args.symbol || existing.symbol,
            name: args.name || existing.name,
            price: args.price,
            prevClose: args.prevClose ?? existing.prevClose,
            change: args.change ?? existing.change,
            changePercent: args.changePercent ?? existing.changePercent,
            searchKey: args.searchKey || existing.searchKey,
          },
          now
        );
      }
    }

    // 2. Check by symbol
    if (args.symbol) {
      const existing = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_symbol", (q) => q.eq("symbol", args.symbol))
        .first();
      if (existing) {
        return await patchStockPriceIfChanged(
          ctx,
          existing,
          {
            isin: args.isin || existing.isin,
            symbol: existing.symbol,
            name: args.name || existing.name,
            price: args.price,
            prevClose: args.prevClose ?? existing.prevClose,
            change: args.change ?? existing.change,
            changePercent: args.changePercent ?? existing.changePercent,
            searchKey: args.searchKey || existing.searchKey,
          },
          now
        );
      }
    }

    // 3. Check by searchKey
    if (args.searchKey) {
      const existingByKey = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_search_key", (q) => q.eq("searchKey", args.searchKey))
        .first();
      if (existingByKey) {
        return await patchStockPriceIfChanged(
          ctx,
          existingByKey,
          {
            isin: args.isin || existingByKey.isin,
            symbol: args.symbol || existingByKey.symbol,
            name: args.name || existingByKey.name,
            price: args.price,
            prevClose: args.prevClose ?? existingByKey.prevClose,
            change: args.change ?? existingByKey.change,
            changePercent: args.changePercent ?? existingByKey.changePercent,
            searchKey: existingByKey.searchKey,
          },
          now
        );
      }
    }

    return await ctx.db.insert("stockPriceCache", {
      isin: args.isin,
      symbol: args.symbol,
      name: args.name,
      price: args.price,
      prevClose: args.prevClose,
      change: args.change,
      changePercent: args.changePercent,
      searchKey: args.searchKey,
      lastFetchedAt: now,
    });
  },
});

/**
 * Public query to read cached stock price without hitting external APIs.
 * Supports query by ISIN, symbol, or holding name.
 */
export const getCachedStockPrice = query({
  args: {
    isin: v.optional(v.string()),
    symbol: v.optional(v.string()),
    name: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    if (args.symbol?.startsWith("__") || args.name.startsWith("__")) return null;
    if (args.isin) {
      const byIsin = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_isin", (q) => q.eq("isin", args.isin!))
        .first();
      if (byIsin) return byIsin;
    }
    const key = normalizeStockSearchKey(args.name);
    if (args.symbol) {
      const bySym = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_symbol", (q) => q.eq("symbol", args.symbol!))
        .first();
      if (bySym) return bySym;
    }
    if (key) {
      const byKey = await ctx.db
        .query("stockPriceCache")
        .withIndex("by_search_key", (q) => q.eq("searchKey", key))
        .first();
      if (byKey) return byKey;
    }
    return null;
  },
});

/**
 * Purges inactive stock cache records older than 30 days.
 */
export const internalPurgeStaleStockCache = internalMutation({
  args: {
    olderThanDays: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const days = args.olderThanDays ?? 30;
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const stale = await ctx.db
      .query("stockPriceCache")
      .withIndex("by_last_fetched", (q) => q.lt("lastFetchedAt", cutoff))
      .take(100);
    let purged = 0;
    for (const item of stale) {
      await ctx.db.delete(item._id);
      purged++;
    }
    return { purged };
  },
});

/**
 * Daily 11:59 PM IST Unused Asset Cache Cleanup:
 * Removes mfNavCache and stockPriceCache rows that are not referenced by any user's
 * investments (e.g. assets only searched in the Add Investment modal), keeping a 1-hour
 * grace window for active searches and preserving all system/index/calendar markers.
 */
export const internalPurgeUnusedAssetCachesJob = internalMutation({
  args: {
    ignoreGraceWindow: v.optional(v.boolean()),
    phase: v.optional(v.union(v.literal("mf"), v.literal("stock"))),
    cursor: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const graceCutoff = args.ignoreGraceWindow ? now + 1 : now - 60 * 60 * 1000; // 1-hour grace window for automated cron
    const markerCutoff = now - 3 * 24 * 60 * 60 * 1000; // prune old daily date markers after 3 days
    const phase = args.phase ?? "mf";
    const PAGE_SIZE = 150;

    // Bounded read of active investments to build allowlist for name/ticker matching
    const allInvestments = await ctx.db.query("investments").take(5000);

    const activeMfIsins = new Set<string>();
    const activeMfCodes = new Set<number>();
    const activeMfKeys = new Set<string>();

    const activeStockIsins = new Set<string>();
    const activeStockSymbols = new Set<string>();
    const activeStockKeys = new Set<string>();

    for (const inv of allInvestments) {
      const combined = `${inv.name} ${inv.notes || ""}`;
      const anyIsin = inv.isin || extractStockIsin(combined) || extractSecurityIsin(combined);
      if (inv.schemeCode && inv.schemeCode > 0) {
        activeMfCodes.add(inv.schemeCode);
        if (anyIsin) activeMfIsins.add(anyIsin.trim().toUpperCase());
      }
      if (inv.assetType === "mutual_fund") {
        if (anyIsin) activeMfIsins.add(anyIsin.trim().toUpperCase());
        const key = normalizeMfSearchKey(inv.name);
        if (key) activeMfKeys.add(key);
      } else {
        if (anyIsin) activeStockIsins.add(anyIsin.trim().toUpperCase());
        if (inv.ticker) activeStockSymbols.add(inv.ticker.trim().toUpperCase());
        const key = normalizeStockSearchKey(inv.name);
        if (key) activeStockKeys.add(key);
      }
    }

    let purgedMf = 0;
    let purgedStock = 0;

    if (phase === "mf") {
      const mfPage = await ctx.db
        .query("mfNavCache")
        .paginate({ numItems: PAGE_SIZE, cursor: args.cursor ?? null });
      for (const row of mfPage.page) {
        if (row.lastFetchedAt >= graceCutoff) continue;
        let inUse =
          (row.isin && activeMfIsins.has(row.isin.trim().toUpperCase())) ||
          (row.schemeCode > 0 && activeMfCodes.has(row.schemeCode)) ||
          (!row.isin && row.searchKey && activeMfKeys.has(row.searchKey));
        if (!inUse && row.schemeCode > 0) {
          inUse = Boolean(
            await ctx.db
              .query("investments")
              .withIndex("by_scheme_code", (q) => q.eq("schemeCode", row.schemeCode))
              .first()
          );
        }
        if (!inUse && row.isin) {
          inUse = Boolean(
            await ctx.db
              .query("investments")
              .withIndex("by_isin", (q) => q.eq("isin", row.isin))
              .first()
          );
        }
        if (!inUse) {
          await ctx.db.delete(row._id);
          purgedMf++;
        }
      }
      if (!mfPage.isDone) {
        await ctx.scheduler.runAfter(0, internal.investments.internalPurgeUnusedAssetCachesJob, {
          ignoreGraceWindow: args.ignoreGraceWindow,
          phase: "mf",
          cursor: mfPage.continueCursor,
        });
      } else {
        await ctx.scheduler.runAfter(0, internal.investments.internalPurgeUnusedAssetCachesJob, {
          ignoreGraceWindow: args.ignoreGraceWindow,
          phase: "stock",
        });
      }
      return { phase: "mf", purgedMf, isDone: mfPage.isDone, activeInvestments: allInvestments.length };
    }

    const stockPage = await ctx.db
      .query("stockPriceCache")
      .paginate({ numItems: PAGE_SIZE, cursor: args.cursor ?? null });
    for (const row of stockPage.page) {
      const isSentinel = row.searchKey?.startsWith("__") || row.symbol?.startsWith("__");
      if (isSentinel) {
        // Prune expired daily date-scoped markers (>3 days old) while keeping __benchmark_index_* and __market_cal_india__
        const isDateScopedMarker =
          row.searchKey.startsWith("__holiday_pause_") ||
          row.searchKey.startsWith("__market_cal_global_") ||
          row.searchKey.startsWith("__market_close_") ||
          row.searchKey.startsWith("__mf_midday_");
        if (isDateScopedMarker && row.lastFetchedAt < markerCutoff) {
          await ctx.db.delete(row._id);
          purgedStock++;
        }
        continue;
      }
      if (row.lastFetchedAt >= graceCutoff) continue;
      let inUse =
        (row.isin && activeStockIsins.has(row.isin.trim().toUpperCase())) ||
        (row.symbol && activeStockSymbols.has(row.symbol.trim().toUpperCase())) ||
        (!row.isin && row.searchKey && activeStockKeys.has(row.searchKey));
      if (!inUse && row.isin) {
        inUse = Boolean(
          await ctx.db
            .query("investments")
            .withIndex("by_isin", (q) => q.eq("isin", row.isin))
            .first()
        );
      }
      if (!inUse) {
        await ctx.db.delete(row._id);
        purgedStock++;
      }
    }

    if (!stockPage.isDone) {
      await ctx.scheduler.runAfter(0, internal.investments.internalPurgeUnusedAssetCachesJob, {
        ignoreGraceWindow: args.ignoreGraceWindow,
        phase: "stock",
        cursor: stockPage.continueCursor,
      });
    }

    return { phase: "stock", purgedStock, isDone: stockPage.isDone, activeInvestments: allInvestments.length };
  },
});

/**
 * Primary Stock & Equity Price Gateway:
 * - When Indian stock market is OPEN (09:15 - 15:30 IST Mon-Fri):
 *   - Cache TTL is strictly 35 seconds (35,000 ms) to maintain accuracy and prevent API rate limiting.
 *   - If cached quote is < 35 seconds old, returns immediately from DB in ~5ms (ZERO external API calls).
 *   - If >= 35 seconds old, fetches live Yahoo Finance quote and upserts stockPriceCache.
 * - When Indian stock market is CLOSED (Weekends, Public Holidays, or Non-Market Hours):
 *   - Stock exchanges do NOT trade; prices are static at the previous closing price / LTP.
 *   - If a cached record exists, returns the cached closing price directly (ZERO API calls).
 *   - If no cached record exists yet, fetches once from Yahoo Finance to get the official closing price and caches it.
 * - If external API fails, falls back gracefully to cached price.
 */
async function getOrFetchStockPriceWithCache(
  ctx: any,
  name: string,
  options?: { force?: boolean; notes?: string; knownIsin?: string; knownTicker?: string; statementPrice?: number }
): Promise<{ price: number; prevClose?: number; symbol?: string; isin?: string; isCached?: boolean } | null> {
  await hydrateIndianCalendar(ctx);
  const combined = `${name} ${options?.notes || ""}`;
  const resolvedIsin = options?.knownIsin || extractStockIsin(combined) || extractSecurityIsin(combined);
  const searchKey = normalizeStockSearchKey(name);
  const now = Date.now();

  // 1. Check persistent Stock Cache DB (queries by isin, symbol, or searchKey)
  const cached: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
    isin: resolvedIsin,
    symbol: options?.knownTicker || name.trim().toUpperCase(),
    searchKey,
  });

  // Self-healing: if cached record exists but was missing isin, and we now have resolvedIsin,
  // update the cache record in the DB!
  if (cached && !cached.isin && resolvedIsin) {
    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      isin: resolvedIsin,
      symbol: cached.symbol || options?.knownTicker || name.trim().toUpperCase(),
      name: cached.name || name,
      price: cached.price,
      prevClose: cached.prevClose,
      change: cached.change,
      changePercent: cached.changePercent,
      searchKey: cached.searchKey || searchKey,
    });
    cached.isin = resolvedIsin;
  }

  const isGlobal = isGlobalEquityInstrument(name, options?.knownTicker, resolvedIsin, cached?.symbol);
  let isMarketOpen = false;
  let isMarketHoliday = false;
  let latestCloseTime = 0;

  if (isGlobal) {
    const globalMkt = await getGlobalMarketStatusAndCloseMs(options?.knownTicker || cached?.symbol || name, ctx);
    isMarketOpen = globalMkt.isOpen;
    isMarketHoliday = globalMkt.isHoliday;
    latestCloseTime = globalMkt.latestCloseTimeMs;
  } else {
    const indianMkt = getIndianMarketStatus();
    isMarketOpen = indianMkt.isOpen;
    isMarketHoliday = indianMkt.isHoliday;
    latestCloseTime = getLatestMarketCloseTimeMs();
  }

  // 2. Closed market logic: weekends, holidays, or outside exchange trading hours.
  // Exchanges are closed; official closing prices are static and immutable.
  if (!isMarketOpen) {
    if (!options?.force && cached && cached.price > 0 && cached.lastFetchedAt >= latestCloseTime) {
      return {
        price: cached.price,
        prevClose: cached.prevClose,
        symbol: cached.symbol,
        isin: cached.isin || resolvedIsin,
        isCached: true,
      };
    }
    // Closing price not recorded yet after session close: fetch once and freeze it
    const quote = await fetchStockQuote(name, options?.notes, resolvedIsin, options?.knownTicker, options?.statementPrice);
    if (quote && quote.price > 0) {
      const finalIsin = quote.isin || resolvedIsin;
      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        isin: finalIsin,
        symbol: quote.symbol || name.trim().toUpperCase(),
        name,
        price: quote.price,
        prevClose: quote.prevClose,
        searchKey,
      });
      return { ...quote, isin: finalIsin, isCached: false };
    }
    return cached && cached.price > 0
      ? { price: cached.price, prevClose: cached.prevClose, symbol: cached.symbol, isin: cached.isin || resolvedIsin, isCached: true }
      : null;
  }

  // 3. Open market logic (Indian or Global trading session): 35-second live API refresh cache.
  const THROTTLE_MS = 35 * 1000;
  if (!options?.force && isMarketOpen && cached && cached.price > 0 && now - cached.lastFetchedAt < THROTTLE_MS) {
    return {
      price: cached.price,
      prevClose: cached.prevClose,
      symbol: cached.symbol,
      isin: cached.isin || resolvedIsin,
      isCached: true,
    };
  }

  // 4. Cache expired (>= 45s), force requested, missing, or pre-close: fetch fresh authentic quote from Yahoo
  const quote = await fetchStockQuote(name, options?.notes, resolvedIsin, options?.knownTicker, options?.statementPrice);
  if (quote && quote.price > 0) {
    const finalIsin = quote.isin || resolvedIsin;
    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      isin: finalIsin,
      symbol: quote.symbol || name.trim().toUpperCase(),
      name,
      price: quote.price,
      prevClose: quote.prevClose,
      searchKey,
    });
    return { ...quote, isin: finalIsin, isCached: false };
  }

  // Fallback to existing cached quote if network failed
  if (cached && cached.price > 0) {
    return {
      price: cached.price,
      prevClose: cached.prevClose,
      symbol: cached.symbol,
      isin: cached.isin || resolvedIsin,
      isCached: true,
    };
  }

  return null;
}

/**
 * Crypto Price Gateway with 35-second persistent cache (crypto markets trade 24/7).
 */
async function getOrFetchCryptoPriceWithCache(
  ctx: any,
  name: string,
  options?: { force?: boolean; knownTicker?: string }
): Promise<{ price: number; prevClose?: number; symbol?: string; isCached?: boolean } | null> {
  const rawKey = (options?.knownTicker || name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const searchKey = `__crypto_${rawKey || "unknown"}__`;
  const now = Date.now();
  const CRYPTO_CACHE_TTL_MS = 35 * 1000;

  const cached: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
    symbol: options?.knownTicker?.trim().toUpperCase(),
    searchKey,
  });

  if (!options?.force && cached && cached.price > 0 && now - cached.lastFetchedAt < CRYPTO_CACHE_TTL_MS) {
    return {
      price: cached.price,
      prevClose: cached.prevClose,
      symbol: cached.symbol,
      isCached: true,
    };
  }

  const cry = await fetchCryptoPrice(name, options?.knownTicker);
  if (cry && cry.price > 0) {
    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      symbol: cry.symbol || (options?.knownTicker || name).trim().toUpperCase(),
      name,
      price: cry.price,
      prevClose: cry.prevClose,
      searchKey,
    });
    return { ...cry, isCached: false };
  }

  if (cached && cached.price > 0) {
    return {
      price: cached.price,
      prevClose: cached.prevClose,
      symbol: cached.symbol,
      isCached: true,
    };
  }

  return null;
}

async function runSyncLiveMarketPrices(
  ctx: any,
  args: {
    userId?: Id<"users">;
    investmentIds?: Id<"investments">[];
    force?: boolean;
    assetTypes?: string[];
  }
) {
    const userId = args.userId;

    if (args.investmentIds && args.investmentIds.length === 0) {
      return { success: true, count: 0, updates: [] };
    }

    const allInvestments: any[] = await ctx.runQuery(
      internal.investments.internalListInvestments,
      { userId, investmentIds: args.investmentIds }
    );
    if (!allInvestments || allInvestments.length === 0) {
      return { success: true, count: 0, updates: [] };
    }

    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    const isMktOpen = marketStatus.isOpen; // 9:15 AM - 3:30 PM IST on regular trading weekdays
    const now = Date.now();

    // 1. Build deduplicated tasks for unique price targets
    interface PriceTask {
      key: string;
      assetType: string;
      name: string;
      notes?: string;
      isin?: string;
      schemeCode?: number;
      ticker?: string;
    }

    const taskMap = new Map<string, PriceTask>();

    for (const inv of allInvestments) {
      const at = inv.assetType || "";
      if (at === "fd_rd" || at === "ppf_epf" || at === "real_estate") {
        continue;
      }
      if (at === "other" && !inv.isin && !inv.ticker && !/stock|exchange|share|ltd|limited|corp/i.test(inv.name || "")) {
        continue;
      }
      if (args.assetTypes && args.assetTypes.length > 0 && !args.assetTypes.includes(at)) {
        continue;
      }
      const isInvested =
        (inv.investedAmount && inv.investedAmount > 0) ||
        (inv.units && inv.units > 0) ||
        (inv.currentValue && inv.currentValue > 0);
      if (!isInvested) {
        continue;
      }

      const combined = `${inv.name} ${inv.notes || ""}`;
      const detectedIsin = extractSecurityIsin(combined);
      const resolvedIsin = inv.isin || detectedIsin;
      const resolvedSchemeCode = inv.schemeCode;
      const resolvedTicker = inv.ticker;

      let taskKey = "";
      if (at === "mutual_fund") {
        taskKey = `mf:${resolvedIsin || (resolvedSchemeCode ? `code_${resolvedSchemeCode}` : normalizeMfSearchKey(inv.name))}`;
      } else if (at === "crypto") {
        taskKey = `crypto:${inv.name.trim().toLowerCase()}`;
      } else if (at === "gold") {
        const isSgbOrDigital = /\b(sgb|sovereign|bond|digi|digital)\b/i.test(inv.name);
        taskKey = isSgbOrDigital ? `sgb:${inv.name}` : `gold:${resolvedIsin || normalizeStockSearchKey(inv.name)}`;
      } else {
        taskKey = `stock:${resolvedIsin || resolvedTicker || normalizeStockSearchKey(inv.name)}`;
      }

      if (!taskMap.has(taskKey)) {
        taskMap.set(taskKey, {
          key: taskKey,
          assetType: at,
          name: inv.name,
          notes: inv.notes,
          isin: resolvedIsin,
          schemeCode: resolvedSchemeCode,
          ticker: resolvedTicker,
        });
      }
    }

    // 2. Pre-batch explicit and known stock tickers whose own exchange is OPEN and whose 35s cache is stale (or when force=true)
    const stockTickersToBatch: string[] = [];
    const preBatchNow = Date.now();
    for (const task of taskMap.values()) {
      if (task.assetType !== "mutual_fund" && task.assetType !== "crypto") {
        const candidateSym = task.ticker || (task.name && (task.name.toUpperCase().endsWith(".NS") || task.name.toUpperCase().endsWith(".BO")) ? task.name : undefined);
        if (!candidateSym) continue;
        if (!args.force) {
          const isGlobalTask = isGlobalEquityInstrument(task.name, task.ticker, task.isin);
          let exchangeOpen = false;
          let exchangeHoliday = false;
          let closeMs = 0;
          if (isGlobalTask) {
            const gMkt = await getGlobalMarketStatusAndCloseMs(candidateSym, ctx);
            exchangeOpen = gMkt.isOpen;
            exchangeHoliday = gMkt.isHoliday;
            closeMs = gMkt.latestCloseTimeMs;
          } else {
            exchangeOpen = isMktOpen;
            exchangeHoliday = marketStatus.isHoliday;
            closeMs = getLatestMarketCloseTimeMs();
          }
          const existingCached: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
            isin: task.isin,
            symbol: candidateSym.trim().toUpperCase(),
            searchKey: normalizeStockSearchKey(task.name || candidateSym),
          });
          if (existingCached && existingCached.price > 0) {
            if (!exchangeOpen && existingCached.lastFetchedAt >= closeMs) continue;
            if (exchangeOpen && preBatchNow - existingCached.lastFetchedAt < 35 * 1000) continue;
          }
          if (!exchangeOpen) continue;
        }
        stockTickersToBatch.push(candidateSym);
      }
    }
    const prefetchedStockQuotes = new Map<string, { price: number; prevClose?: number; symbol: string }>();
    if (stockTickersToBatch.length > 0) {
      try {
        const batchQuotes = await fetchBatchYahooQuotes(stockTickersToBatch);
        const fxRates = new Map<string, number>();
        for (const [sym, q] of batchQuotes.entries()) {
          if (q.price > 0) {
            let price = q.price;
            let prevClose = q.prevClose;
            let change = q.change;
            if (q.currency && q.currency !== "INR") {
              let fxRate = fxRates.get(q.currency);
              if (!fxRate) {
                fxRate = (await fetchLiveFxRateToInr(q.currency)) ?? 0;
                if (fxRate > 0) fxRates.set(q.currency, fxRate);
              }
              if (!fxRate || fxRate <= 0) continue;
              price = Math.round(price * fxRate * 100) / 100;
              if (prevClose !== undefined && prevClose > 0) {
                prevClose = Math.round(prevClose * fxRate * 100) / 100;
              }
              if (change !== undefined) {
                change = Math.round(change * fxRate * 100) / 100;
              }
            }
            prefetchedStockQuotes.set(sym.toUpperCase(), { price, prevClose, symbol: sym.toUpperCase() });
            await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
              symbol: sym,
              name: q.shortName || sym,
              price,
              prevClose,
              change,
              changePercent: q.changePercent,
              searchKey: normalizeStockSearchKey(sym),
            });
          }
        }
      } catch (err) {
        console.warn("[SyncLiveMarket] Batch ticker pre-fetch failed:", err);
      }
    }

    // 3. Process remaining tasks in chunks with randomized jitter to simulate natural browser behaviour
    const taskResults = new Map<string, {
      livePrice: number | null;
      prevClose?: number;
      resolvedSchemeCode?: number;
      resolvedIsin?: string;
      resolvedTicker?: string;
    }>();

    const taskList = Array.from(taskMap.values());
    const CHUNK_SIZE = 5;

    for (let cIdx = 0; cIdx < taskList.length; cIdx += CHUNK_SIZE) {
      if (cIdx > 0) {
        // Implement Delay and Jitter: 250ms - 450ms between chunks
        await sleepWithJitter(250, 450);
      }
      const taskChunk = taskList.slice(cIdx, cIdx + CHUNK_SIZE);

      await Promise.all(
        taskChunk.map(async (task) => {
          try {
            let livePrice: number | null = null;
            let prevClose: number | undefined;
            let resolvedSchemeCode = task.schemeCode;
            let resolvedIsin = task.isin;
            let resolvedTicker = task.ticker;

            if (task.assetType === "mutual_fund") {
              const mf = await getOrFetchMfNavWithCache(ctx, task.name, task.notes, {
                force: args.force,
                knownSchemeCode: resolvedSchemeCode,
                knownIsin: resolvedIsin,
              });
              if (mf && mf.nav > 0) {
                livePrice = mf.nav;
                prevClose = mf.prevNav;
                if (mf.schemeCode && !resolvedSchemeCode) resolvedSchemeCode = mf.schemeCode;
                if (mf.isin && !resolvedIsin) resolvedIsin = mf.isin;
              } else {
                // Universal dynamic fallback: if not in AMFI (e.g. an ETF entered under mutual_fund),
                // resolve via Yahoo Finance!
                const stk = await getOrFetchStockPriceWithCache(ctx, task.name, {
                  force: args.force,
                  notes: task.notes,
                  knownIsin: resolvedIsin,
                  knownTicker: resolvedTicker,
                });
                if (stk && stk.price > 0) {
                  livePrice = stk.price;
                  prevClose = stk.prevClose;
                  if (stk.symbol) resolvedTicker = stk.symbol;
                  if (stk.isin && !resolvedIsin) resolvedIsin = stk.isin;
                }
              }
            } else if (task.assetType === "crypto") {
              const cry = await getOrFetchCryptoPriceWithCache(ctx, task.name, {
                force: args.force,
                knownTicker: resolvedTicker,
              });
              if (cry && cry.price > 0) {
                livePrice = cry.price;
                prevClose = cry.prevClose;
                if (cry.symbol && !resolvedTicker) resolvedTicker = cry.symbol;
              }
            } else if (task.assetType === "gold") {
              const candidateSym = (
                resolvedTicker ||
                (task.name && (task.name.toUpperCase().endsWith(".NS") || task.name.toUpperCase().endsWith(".BO")) ? task.name : "")
              ).trim().toUpperCase();
              const pre = candidateSym ? prefetchedStockQuotes.get(candidateSym) : undefined;
              if (pre && pre.price > 0) {
                livePrice = pre.price;
                prevClose = pre.prevClose;
                if (pre.symbol) resolvedTicker = pre.symbol;
              } else {
                const gRes = await resolveGoldAssetPrice(ctx, {
                  name: task.name,
                  notes: task.notes,
                  isin: resolvedIsin,
                  ticker: resolvedTicker,
                  schemeCode: resolvedSchemeCode,
                  force: args.force,
                });
                if (gRes && gRes.price > 0) {
                  livePrice = gRes.price;
                  prevClose = gRes.prevClose;
                  if (gRes.symbol && !gRes.symbol.endsWith("_INR_G") && !gRes.schemeCode) resolvedTicker = gRes.symbol;
                  if (gRes.schemeCode && !resolvedSchemeCode) resolvedSchemeCode = gRes.schemeCode;
                  if (gRes.isin && !resolvedIsin) resolvedIsin = gRes.isin;
                }
              }
            } else {
              const candidateSym = (
                resolvedTicker ||
                (task.name && (task.name.toUpperCase().endsWith(".NS") || task.name.toUpperCase().endsWith(".BO")) ? task.name : "")
              ).trim().toUpperCase();
              const pre = candidateSym ? prefetchedStockQuotes.get(candidateSym) : undefined;
              if (pre && pre.price > 0) {
                livePrice = pre.price;
                prevClose = pre.prevClose;
                if (pre.symbol) resolvedTicker = pre.symbol;
              } else {
                const stk = await getOrFetchStockPriceWithCache(ctx, task.name, {
                  force: args.force,
                  notes: task.notes,
                  knownIsin: resolvedIsin,
                  knownTicker: resolvedTicker,
                });
                if (stk && stk.price > 0) {
                  livePrice = stk.price;
                  prevClose = stk.prevClose;
                  if (stk.symbol) resolvedTicker = stk.symbol;
                  if (stk.isin && !resolvedIsin) resolvedIsin = stk.isin;
                } else {
                  // Universal dynamic fallback: if not on Yahoo (e.g. mutual fund categorized under stocks),
                  // resolve via AMFI!
                  const mf = await getOrFetchMfNavWithCache(ctx, task.name, task.notes, {
                    force: args.force,
                    knownSchemeCode: resolvedSchemeCode,
                    knownIsin: resolvedIsin,
                  });
                  if (mf && mf.nav > 0) {
                    livePrice = mf.nav;
                    prevClose = mf.prevNav;
                    if (mf.schemeCode && !resolvedSchemeCode) resolvedSchemeCode = mf.schemeCode;
                    if (mf.isin && !resolvedIsin) resolvedIsin = mf.isin;
                  }
                }
              }
            }

            taskResults.set(task.key, {
              livePrice,
              prevClose: typeof prevClose === "number" && Number.isFinite(prevClose) && prevClose > 0 ? prevClose : undefined,
              resolvedSchemeCode,
              resolvedIsin,
              resolvedTicker,
            });
          } catch (err) {
            console.warn(`[SyncLiveMarket] Error fetching price for ${task.name}:`, err);
          }
        })
      );
    }

    // 3. Map results back to all investments and prepare batch updates
    const updates: {
      id: any;
      currentValue: number;
      currentPrice?: number;
      prevClose?: number;
      units?: number;
      schemeCode?: number;
      isin?: string;
      ticker?: string;
      manualPrice?: boolean;
      manualPriceUpdatedAt?: number;
    }[] = [];

    for (const inv of allInvestments) {
      const at = inv.assetType || "";
      if (at === "fd_rd" || at === "ppf_epf" || at === "real_estate") {
        continue;
      }
      if (at === "other" && !inv.isin && !inv.ticker && !/stock|exchange|share|ltd|limited|corp/i.test(inv.name || "")) {
        continue;
      }

      const combined = `${inv.name} ${inv.notes || ""}`;
      const detectedIsin = extractSecurityIsin(combined);
      const resolvedIsin = inv.isin || detectedIsin;
      const resolvedSchemeCode = inv.schemeCode;
      const resolvedTicker = inv.ticker;

      let taskKey = "";
      if (at === "mutual_fund") {
        taskKey = `mf:${resolvedIsin || (resolvedSchemeCode ? `code_${resolvedSchemeCode}` : normalizeMfSearchKey(inv.name))}`;
      } else if (at === "crypto") {
        taskKey = `crypto:${inv.name.trim().toLowerCase()}`;
      } else if (at === "gold") {
        const isSgbOrDigital = /\b(sgb|sovereign|bond|digi|digital)\b/i.test(inv.name);
        taskKey = isSgbOrDigital ? `sgb:${inv.name}` : `gold:${resolvedIsin || normalizeStockSearchKey(inv.name)}`;
      } else {
        taskKey = `stock:${resolvedIsin || resolvedTicker || normalizeStockSearchKey(inv.name)}`;
      }

      const res = taskResults.get(taskKey);
      if (!res || res.livePrice === null || res.livePrice <= 0) {
        continue;
      }

      const now = Date.now();
      const livePrice = res.livePrice;

      // ── Intelligent 1-Day & Live Truth Reconciler ──
      // Requirement:
      // 1. "if its correct ok, but if its wrong then immediately correctly fetch the correct and true live price NAV or CP and update that"
      // 2. "also that price is for 1 day only and the next day or if their is a live change in price then it must update only the correct and true price for NAV or CP"
      let shouldApplyLivePrice = true;
      let clearManualFlag = false;

      if (inv.manualPrice && !args.force) {
        const manualAgeMs = inv.manualPriceUpdatedAt ? now - inv.manualPriceUpdatedAt : now - (inv.updatedAt || inv.createdAt);
        const todayIst = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(now);
        const manualDateIst = inv.manualPriceUpdatedAt
          ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(inv.manualPriceUpdatedAt)
          : null;
        const isNextDay = manualAgeMs >= 18 * 60 * 60 * 1000 || (manualDateIst !== null && manualDateIst !== todayIst);

        if (isNextDay) {
          // Manual price expires after 1 day: next day / new cycle updates to authentic live price
          shouldApplyLivePrice = true;
          clearManualFlag = true;
        } else if (inv.currentPrice && inv.currentPrice > 0) {
          // Same day validation: compare entered price with verified live rate
          const deviationRatio = Math.abs(livePrice - inv.currentPrice) / livePrice;
          if (deviationRatio > 0.005) {
            // Entered price was wrong or divergent -> immediately correct to the true live price
            shouldApplyLivePrice = true;
            clearManualFlag = true;
          } else {
            // Price is correct! Keep it for today, but ensure verified official metadata is attached
            shouldApplyLivePrice = false;
          }
        }
      }

      const finalSchemeCode = res.resolvedSchemeCode ?? inv.schemeCode;
      const finalIsin = res.resolvedIsin ?? inv.isin;
      const finalTicker = res.resolvedTicker ?? inv.ticker;

      if (!shouldApplyLivePrice) {
        // Price is correct for today; if official identifiers were resolved, update them
        const identifierChanged =
          (finalSchemeCode !== undefined && finalSchemeCode !== inv.schemeCode) ||
          (finalIsin !== undefined && finalIsin !== inv.isin) ||
          (finalTicker !== undefined && finalTicker !== inv.ticker);
        if (identifierChanged) {
          updates.push({
            id: inv._id,
            currentValue: inv.currentValue,
            currentPrice: inv.currentPrice,
            units: inv.units,
            schemeCode: finalSchemeCode,
            isin: finalIsin,
            ticker: finalTicker,
            manualPrice: true,
            manualPriceUpdatedAt: inv.manualPriceUpdatedAt,
          });
        }
        continue;
      }

      // Sanity Guard: Only reject wild price swings if unverified and not a forced sync
      const hasVerifiedId = Boolean(finalIsin || finalSchemeCode || (finalTicker && finalTicker.includes(".")));
      if (!args.force && !hasVerifiedId && inv.currentPrice && inv.currentPrice > 0) {
        const priceRatio = livePrice / inv.currentPrice;
        if (priceRatio < 0.25 || priceRatio > 4.0) {
          console.warn(`[SyncLiveMarket] Rejecting wild unverified price swing for ${inv.name}: existing=${inv.currentPrice}, live=${livePrice}`);
          continue;
        }
      }

      const hasQty = inv.units && inv.units > 0;
      const hasBuyBasis = inv.investedAmount > 0 && inv.buyPrice && inv.buyPrice > 0;
      const hasPriceRatio = inv.currentPrice && inv.currentPrice > 0 && inv.currentValue > 0;

      let updatedVal = inv.currentValue;
      let newUnits: number | undefined = inv.units;
      if (hasQty) {
        updatedVal = Math.round(inv.units * livePrice * 100) / 100;
      } else if (hasBuyBasis) {
        const derivedUnits = Math.round((inv.investedAmount / inv.buyPrice) * 10000) / 10000;
        newUnits = derivedUnits;
        updatedVal = Math.round(derivedUnits * livePrice * 100) / 100;
      } else if (hasPriceRatio) {
        const ratio = livePrice / inv.currentPrice;
        updatedVal = Math.round(inv.currentValue * ratio * 100) / 100;
        if (!newUnits && inv.currentValue > 0 && inv.currentPrice > 0) {
          newUnits = Math.round((inv.currentValue / inv.currentPrice) * 10000) / 10000;
        }
      } else {
        if (!newUnits && inv.investedAmount > 0 && livePrice > 0) {
          newUnits = Math.round((inv.investedAmount / livePrice) * 10000) / 10000;
        }
        updatedVal = newUnits ? Math.round(newUnits * livePrice * 100) / 100 : (inv.currentValue > 0 ? inv.currentValue : inv.investedAmount);
      }

      const valDiff = Math.abs(updatedVal - inv.currentValue);
      const priceDiff = Math.abs(livePrice - (inv.currentPrice || 0));
      const prevCloseDiff =
        res.prevClose !== undefined &&
        res.prevClose > 0 &&
        Math.abs(res.prevClose - (inv.prevClose || 0)) > 0.0001;
      const unitsDiff = newUnits !== inv.units;
      const manualCleared = clearManualFlag && inv.manualPrice;

      const identifierChanged =
        (finalSchemeCode !== undefined && finalSchemeCode !== inv.schemeCode) ||
        (finalIsin !== undefined && finalIsin !== inv.isin) ||
        (finalTicker !== undefined && finalTicker !== inv.ticker);

      if (valDiff > 0.01 || priceDiff > 0.0001 || prevCloseDiff || unitsDiff || identifierChanged || manualCleared) {
        updates.push({
          id: inv._id,
          currentValue: updatedVal,
          currentPrice: livePrice,
          prevClose: res.prevClose,
          units: newUnits,
          schemeCode: finalSchemeCode,
          isin: finalIsin,
          ticker: finalTicker,
          manualPrice: clearManualFlag ? false : (args.force ? false : inv.manualPrice),
          manualPriceUpdatedAt: clearManualFlag ? undefined : inv.manualPriceUpdatedAt,
        });
      }
    }

    if (updates.length > 0) {
      await ctx.runMutation(internal.investments.internalBatchUpdatePrices, { userId, updates });
    }

    return { success: true, count: updates.length, updates };
}

export const internalSyncLiveMarketPrices = internalAction({
  args: {
    userId: v.optional(v.id("users")),
    investmentIds: v.optional(v.array(v.id("investments"))),
    force: v.optional(v.boolean()),
    assetTypes: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    return await runSyncLiveMarketPrices(ctx, args);
  },
});

/**
 * Fetches live 24K Gold or Silver spot price in INR per gram via Yahoo Finance (GC=F / SI=F + USDINR=X).
 */
async function fetchSpotPreciousMetalInrPerGram(name: string): Promise<{ price: number; prevClose?: number; symbol: string; date: string } | null> {
  const isSilver = /\bsilver\b/i.test(name);
  const futuresSym = isSilver ? "SI=F" : "GC=F";
  const tvTicker = isSilver ? "TVC:SILVER" : "TVC:GOLD";
  const is22K = !isSilver && /\b22\s*k\b/i.test(name);
  const purityFactor = is22K ? 22 / 24 : 1;
  const symbolLabel = isSilver ? "SILVER_SPOT_INR_G" : "GOLD_SPOT_INR_G";
  const todayStr = new Date().toISOString().slice(0, 10);

  // 1. Primary: Yahoo Finance (query1 -> query2 failover) + live USD/INR
  try {
    let metalRes = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(futuresSym)}`, {
      headers: { "User-Agent": DESKTOP_USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(4500),
    });
    if (!metalRes.ok) {
      metalRes = await fetch(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(futuresSym)}`, {
        headers: { "User-Agent": DESKTOP_USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(4500),
      });
    }
    const usdInr = await fetchLiveUsdInrRate();
    if (metalRes.ok && usdInr && usdInr > 0) {
      const metalJson: any = await metalRes.json();
      const metalChart = extractYahooChartMeta(metalJson?.chart?.result?.[0]?.meta);
      if (metalChart?.price && metalChart.price > 0) {
        const inrPerGram = ((metalChart.price * usdInr) / 31.1034768) * purityFactor;
        const prevClose =
          metalChart.prevClose && metalChart.prevClose > 0
            ? Math.round((((metalChart.prevClose * usdInr) / 31.1034768) * purityFactor) * 100) / 100
            : undefined;
        return { price: Math.round(inrPerGram * 100) / 100, prevClose, symbol: symbolLabel, date: todayStr };
      }
    }
  } catch {}

  // 2. Fallback 1: TradingView Global Scanner (TVC:GOLD / TVC:SILVER) + live USD/INR
  try {
    const [tvRes, usdInr] = await Promise.all([
      fetch("https://scanner.tradingview.com/global/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbols: { tickers: [tvTicker] },
          columns: ["close", "change_abs"],
        }),
        signal: AbortSignal.timeout(4000),
      }),
      fetchLiveUsdInrRate(),
    ]);
    if (tvRes.ok && usdInr && usdInr > 0) {
      const tvJson: any = await tvRes.json();
      const row = tvJson?.data?.[0]?.d;
      const usdPerOz = typeof row?.[0] === "number" ? row[0] : NaN;
      const chgOz = typeof row?.[1] === "number" ? row[1] : undefined;
      if (Number.isFinite(usdPerOz) && usdPerOz > 0) {
        const inrPerGram = ((usdPerOz * usdInr) / 31.1034768) * purityFactor;
        const prevClose =
          chgOz !== undefined && Number.isFinite(chgOz) && usdPerOz - chgOz > 0
            ? Math.round(((((usdPerOz - chgOz) * usdInr) / 31.1034768) * purityFactor) * 100) / 100
            : undefined;
        return { price: Math.round(inrPerGram * 100) / 100, prevClose, symbol: symbolLabel, date: todayStr };
      }
    }
  } catch {}

  // 3. Fallback 2 (Gold): CoinGecko PAXG (1 PAXG = 1 troy oz fine gold, direct INR price)
  if (!isSilver) {
    try {
      const cgRes = await fetch(
        "https://api.coingecko.com/api/v3/simple/price?ids=pax-gold&vs_currencies=inr&include_24hr_change=true",
        { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(4000) }
      );
      if (cgRes.ok) {
        const cg: any = await cgRes.json();
        const inrPerOz = cg?.["pax-gold"]?.inr;
        const pct24 = cg?.["pax-gold"]?.inr_24h_change;
        if (typeof inrPerOz === "number" && inrPerOz > 0) {
          const inrPerGram = (inrPerOz / 31.1034768) * purityFactor;
          const prevClose =
            typeof pct24 === "number" && Number.isFinite(pct24) && pct24 > -99
              ? Math.round((inrPerGram / (1 + pct24 / 100)) * 100) / 100
              : undefined;
          return { price: Math.round(inrPerGram * 100) / 100, prevClose, symbol: symbolLabel, date: todayStr };
        }
      }
    } catch {}
  }

  return null;
}

/**
 * Unified Gold & Silver resolver: handles Gold/Silver ETFs, SGBs, Gold/Silver Mutual Funds,
 * and Digital/Physical Gold & Silver spot prices (INR/gram).
 */
async function resolveGoldAssetPrice(
  ctx: any,
  opts: {
    name: string;
    notes?: string;
    isin?: string;
    ticker?: string;
    schemeCode?: number;
    statementPrice?: number;
    force?: boolean;
  }
): Promise<{ price: number; prevClose?: number; symbol?: string; isin?: string; schemeCode?: number; date?: string } | null> {
  const { name, notes, isin, ticker, schemeCode, statementPrice, force } = opts;
  const isDigitalOrPhysical = /\b(digi|digital|physical|24k|22k|coin|bar|bullion|mmtc|safegold|augmont)\b/i.test(name);
  const isEtf = /\b(etf|etc|ietf|bees|\w+bees|exchange\s*traded\s*(?:fund|commodity)|sgb\s*\d*)\b|(goldbees|goldietf|goldcase|gold1|goldaxis|axisgold|hdfcgold|icicigold|sbigold|kotakgold|tatagold|silverbees|silverietf|tatsilv|kotaksilv|icicisilv)/i.test(name);
  const isGlobalGold = isGlobalEquityInstrument(name, ticker, isin);
  const isMf = !isEtf && !isGlobalGold && (Boolean(schemeCode) || /\b(fund|fof|savings|direct|regular|growth|idcw)\b/i.test(name));

  // 1. Gold / Silver Mutual Funds -> AMFI NAV
  if (isMf) {
    const mf = await getOrFetchMfNavWithCache(ctx, name, notes, {
      force,
      knownSchemeCode: schemeCode,
      knownIsin: isin,
      knownTicker: ticker,
      statementPrice,
    });
    if (mf && mf.nav > 0) {
      return { price: mf.nav, symbol: mf.schemeName, date: mf.date, prevClose: mf.prevNav, schemeCode: mf.schemeCode, isin: mf.isin };
    }
  }

  // 2. Gold / Silver ETFs & Listed SGBs -> NSE/BSE Stock Quote
  if (!isDigitalOrPhysical) {
    const stk = await getOrFetchStockPriceWithCache(ctx, name, {
      force,
      notes,
      knownIsin: isin,
      knownTicker: ticker,
      statementPrice,
    });
    if (stk && stk.price > 0) return stk;

    // Fallback to AMFI if not found on exchange (never for global instruments; for Indian ETFs, only accept AMFI ETF schemes)
    if (!isMf && !isGlobalGold) {
      const mf = await getOrFetchMfNavWithCache(ctx, name, notes, {
        force,
        knownSchemeCode: schemeCode,
        knownIsin: isin,
        knownTicker: ticker,
        statementPrice,
      });
      if (mf && mf.nav > 0 && (!isEtf || /\b(etf|exchange\s*traded)\b/i.test(mf.schemeName || ""))) {
        return { price: mf.nav, symbol: mf.schemeName, date: mf.date, prevClose: mf.prevNav, schemeCode: mf.schemeCode, isin: mf.isin };
      }
    }
  }

  // 3. Digital Gold / Physical Gold / Unlisted SGB -> Live Spot INR/gram (with 35s cache)
  const isSgbOrPhysical = isDigitalOrPhysical || /\b(sgb|sovereign\s*gold)\b/i.test(name);
  if (isSgbOrPhysical) {
    const isSilver = /\bsilver\b/i.test(name);
    const is22K = !isSilver && /\b22\s*k\b/i.test(name);
    const spotKey = isSilver ? "__spot_silver__" : is22K ? "__spot_gold_22k__" : "__spot_gold_24k__";
    const spotSymbol = isSilver ? "SILVER_SPOT_INR_G" : "GOLD_SPOT_INR_G";
    const now = Date.now();
    const cachedSpot: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
      symbol: spotSymbol,
      searchKey: spotKey,
    });
    if (!force && cachedSpot && cachedSpot.price > 0 && now - cachedSpot.lastFetchedAt < 35 * 1000) {
      return {
        price: cachedSpot.price,
        prevClose: cachedSpot.prevClose,
        symbol: cachedSpot.symbol || spotSymbol,
        date: new Date(cachedSpot.lastFetchedAt).toISOString().slice(0, 10),
      };
    }
    const spot = await fetchSpotPreciousMetalInrPerGram(name);
    if (spot && spot.price > 0) {
      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        symbol: spot.symbol,
        name: spotSymbol,
        price: spot.price,
        prevClose: spot.prevClose,
        searchKey: spotKey,
      });
      return spot;
    }
    if (cachedSpot && cachedSpot.price > 0) {
      return {
        price: cachedSpot.price,
        prevClose: cachedSpot.prevClose,
        symbol: cachedSpot.symbol || spotSymbol,
        date: new Date(cachedSpot.lastFetchedAt).toISOString().slice(0, 10),
      };
    }
  }

  return null;
}

export const syncLiveMarketPrices = action({
  args: {
    investmentIds: v.optional(v.array(v.id("investments"))),
    force: v.optional(v.boolean()),
    assetTypes: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    return await runSyncLiveMarketPrices(ctx, { ...args, userId });
  },
});

/**
 * Migration & Verification Action:
 * Iterates all user investments, ensures ISIN, schemeCode, and ticker are populated,
 * refreshes stockPriceCache and mfNavCache, and returns detailed metrics.
 */
export const migrateAndRefreshCacheDb = internalAction({
  args: {
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    // 1. Sync live market prices for all investments across all users
    const syncRes = await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, {
      force: args.force ?? true,
    });

    const stockCache: any[] = await ctx.runQuery(internal.investments.internalListAllStockCache, {});
    const mfCache: any[] = await ctx.runQuery(internal.investments.internalListAllMfCache, {});
    const allInvestments: any[] = await ctx.runQuery(internal.investments.internalListInvestments, {});

    return {
      success: true,
      totalInvestments: allInvestments.length,
      updatedHoldings: syncRes.count,
      stockCacheEntries: stockCache.length,
      stockCacheWithIsin: stockCache.filter((s) => Boolean(s.isin)).length,
      mfCacheEntries: mfCache.length,
      mfCacheWithIsin: mfCache.filter((m) => Boolean(m.isin)).length,
    };
  },
});

export const fetchLivePrice = action({
  args: {
    name: v.string(),
    assetType: v.string(),
    notes: v.optional(v.string()),
    isin: v.optional(v.string()),
    schemeCode: v.optional(v.number()),
    ticker: v.optional(v.string()),
    statementPrice: v.optional(v.number()),
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    const { name, assetType, notes, isin, schemeCode, ticker, statementPrice, force } = args;
    if (!name || name.trim().length < 2) return null;

    if (assetType === "mutual_fund") {
      const mf = await getOrFetchMfNavWithCache(ctx, name, notes, { force, knownSchemeCode: schemeCode, knownIsin: isin, knownTicker: ticker, statementPrice });
      if (mf && mf.nav > 0) {
        return { price: mf.nav, symbol: mf.schemeName, date: mf.date, prevClose: mf.prevNav, schemeCode: mf.schemeCode, isin: mf.isin };
      }
      return null;
    }

    if (assetType === "crypto") {
      return await getOrFetchCryptoPriceWithCache(ctx, name, { force, knownTicker: ticker });
    }

    if (assetType === "gold") {
      return await resolveGoldAssetPrice(ctx, {
        name,
        notes,
        isin,
        ticker,
        schemeCode,
        statementPrice,
        force,
      });
    }

    // If the name explicitly signals a mutual fund or has INF ISIN (and is NOT an ETF), prioritize AMFI
    const isEtfNameCheck = /\b(etf|ietf|bees|\w+bees|exchange\s*traded\s*fund|sgb\s*\d*)\b|(goldbees|goldietf|goldcase|gold1|axisgold|hdfcgold|icicigold|sbigold|kotakgold|tatagold|silverbees|silverietf|tatsilv|kotaksilv|icicisilv)/i.test(name);
    const isExplicitMf = !isEtfNameCheck && (isin?.startsWith("INF") || /\b(fund|funds|scheme|direct\s*growth|direct\s*plan|regular\s*growth|regular\s*plan|flexi\s*cap|mid\s*cap|small\s*cap|large\s*cap|elss|arbitrage|liquid|index\s*fund)\b/i.test(name));
    if (isExplicitMf) {
      const mf = await getOrFetchMfNavWithCache(ctx, name, notes, { force, knownSchemeCode: schemeCode, knownIsin: isin, knownTicker: ticker, statementPrice });
      if (mf && mf.nav > 0) {
        return { price: mf.nav, symbol: mf.schemeName, date: mf.date, prevClose: mf.prevNav, schemeCode: mf.schemeCode, isin: mf.isin };
      }
    }

    // Stocks, SGBs, Commodities: Uses live cache or static closing price
    const stk = await getOrFetchStockPriceWithCache(ctx, name, { force, notes, knownIsin: isin, knownTicker: ticker, statementPrice });
    if (stk && stk.price > 0) return stk;

    // Dynamic fallback for Mutual Funds searched under stocks
    const mf = await getOrFetchMfNavWithCache(ctx, name, notes, { force, knownSchemeCode: schemeCode, knownIsin: isin, knownTicker: ticker, statementPrice });
    if (mf && mf.nav > 0) {
      return { price: mf.nav, symbol: mf.schemeName, date: mf.date, prevClose: mf.prevNav, schemeCode: mf.schemeCode, isin: mf.isin };
    }
    return null;
  },
});

/**
 * High-performance batch live price resolver for portfolio statements and bulk assets.
 * Fetches all securities in parallel using unblocked server-side engine with zero CORS restrictions.
 */
export const fetchBatchLivePrices = action({
  args: {
    items: v.array(
      v.object({
        id: v.string(),
        name: v.string(),
        assetType: v.string(),
        notes: v.optional(v.string()),
        isin: v.optional(v.string()),
        schemeCode: v.optional(v.number()),
        ticker: v.optional(v.string()),
        statementPrice: v.optional(v.number()),
      })
    ),
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    if (args.items.length > 100) {
      throw new Error("Batch price lookup limited to 100 items per request");
    }
    const results: Record<
      string,
      {
        price: number;
        prevClose?: number;
        symbol?: string;
        isin?: string;
        schemeCode?: number;
        date?: string;
      }
    > = {};

    await hydrateIndianCalendar(ctx);
    const indianMktOpen = getIndianMarketStatus().isOpen;
    const indianCloseMs = getLatestMarketCloseTimeMs();
    const batchNow = Date.now();

    // 1. Pre-batch explicit and known stock tickers whose own exchange is open & 35s cache is stale
    const tickersToBatch: string[] = [];
    for (const item of args.items) {
      if (item.assetType !== "mutual_fund" && item.assetType !== "crypto") {
        const raw = item.ticker || item.name;
        if (raw) {
          const cleanTicker = raw
            .trim()
            .toUpperCase()
            .replace(/\b(NSE|BSE)\s*[:：]/gi, "")
            .replace(/[-_\s]+(?:EQ|BE|SM|ST|BL|BZ)$/i, "")
            .replace(/[\[\(]?(?:EQ|BE|SM|ST|BL|BZ)[\]\)]?$/i, "")
            .trim();
          const primarySym = cleanTicker.includes(".") ? cleanTicker : (/^[A-Z0-9\-]{1,14}$/.test(cleanTicker) ? cleanTicker : "");
          if (!primarySym) continue;

          const isGlobalItem = isGlobalEquityInstrument(item.name, item.ticker, item.isin);
          let exchangeOpen = indianMktOpen;
          let closeMs = indianCloseMs;
          if (isGlobalItem) {
            const gMkt = await getGlobalMarketStatusAndCloseMs(primarySym, ctx);
            exchangeOpen = gMkt.isOpen;
            closeMs = gMkt.latestCloseTimeMs;
          }
          const cached: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
            isin: item.isin,
            symbol: primarySym,
            searchKey: normalizeStockSearchKey(item.name || primarySym),
          });
          if (cached && cached.price > 0) {
            if (!exchangeOpen && cached.lastFetchedAt >= closeMs) continue;
            if (exchangeOpen && batchNow - cached.lastFetchedAt < 35 * 1000) continue;
          }
          if (!exchangeOpen) continue;

          if (cleanTicker.includes(".")) {
            tickersToBatch.push(cleanTicker);
          } else {
            tickersToBatch.push(cleanTicker);
            tickersToBatch.push(`${cleanTicker}.NS`);
            tickersToBatch.push(`${cleanTicker}.BO`);
          }
        }
      }
    }
    if (tickersToBatch.length > 0) {
      try {
        const batchQuotes = await fetchBatchYahooQuotes(tickersToBatch);
        for (const [sym, q] of batchQuotes.entries()) {
          if (q.price > 0) {
            await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
              symbol: sym,
              name: q.shortName || sym,
              price: q.price,
              prevClose: q.prevClose,
              change: q.change,
              changePercent: q.changePercent,
              searchKey: normalizeStockSearchKey(sym),
            });
          }
        }
      } catch (err) {
        console.warn("[FetchBatchLivePrices] Batch ticker pre-fetch failed:", err);
      }
    }

    // 2. Process items in parallel chunks
    const CHUNK_SIZE = 8;
    for (let i = 0; i < args.items.length; i += CHUNK_SIZE) {
      if (i > 0) {
        await sleepWithJitter(100, 200);
      }
      const itemChunk = args.items.slice(i, i + CHUNK_SIZE);

      await Promise.all(
        itemChunk.map(async (item) => {
          try {
            const { id, name, assetType, notes, isin, schemeCode, ticker, statementPrice } = item;
            if (!name || name.trim().length < 2) return;

            let res: {
              price: number;
              prevClose?: number;
              symbol?: string;
              isin?: string;
              schemeCode?: number;
              date?: string;
            } | null = null;

            if (assetType === "mutual_fund") {
              const mf = await getOrFetchMfNavWithCache(ctx, name, notes, {
                force: args.force,
                knownSchemeCode: schemeCode,
                knownIsin: isin,
                knownTicker: ticker,
                statementPrice: statementPrice,
              });
              if (mf && mf.nav > 0) {
                res = { price: mf.nav, symbol: mf.schemeName, date: mf.date, prevClose: mf.prevNav, schemeCode: mf.schemeCode, isin: mf.isin };
              }
              // STRICT: Never fall back to stock prices for mutual funds!
            } else if (assetType === "crypto") {
              res = await getOrFetchCryptoPriceWithCache(ctx, name, {
                force: args.force,
                knownTicker: ticker,
              });
            } else if (assetType === "gold") {
              res = await resolveGoldAssetPrice(ctx, {
                name,
                notes,
                isin,
                ticker,
                schemeCode,
                statementPrice,
                force: args.force,
              });
            } else {
              // Stocks, ETFs, or other:
              const isExplicitMf = isin?.startsWith("INF") || /\b(fund|funds|scheme|direct\s*growth|direct\s*plan|regular\s*growth|regular\s*plan|flexi\s*cap|mid\s*cap|small\s*cap|large\s*cap|elss|arbitrage|liquid|index\s*fund)\b/i.test(name);
              if (isExplicitMf) {
                const mf = await getOrFetchMfNavWithCache(ctx, name, notes, {
                  force: args.force,
                  knownSchemeCode: schemeCode,
                  knownIsin: isin,
                  knownTicker: ticker,
                  statementPrice: statementPrice,
                });
                if (mf && mf.nav > 0) {
                  res = { price: mf.nav, symbol: mf.schemeName, date: mf.date, prevClose: mf.prevNav, schemeCode: mf.schemeCode, isin: mf.isin };
                }
              }

              if (!res) {
                const stk = await getOrFetchStockPriceWithCache(ctx, name, {
                  force: args.force,
                  notes,
                  knownIsin: isin,
                  knownTicker: ticker,
                  statementPrice,
                });
                if (stk && stk.price > 0) {
                  res = stk;
                } else {
                  const mf = await getOrFetchMfNavWithCache(ctx, name, notes, {
                    force: args.force,
                    knownSchemeCode: schemeCode,
                    knownIsin: isin,
                    knownTicker: ticker,
                    statementPrice: statementPrice,
                  });
                  if (mf && mf.nav > 0) {
                    res = { price: mf.nav, symbol: mf.schemeName, date: mf.date, prevClose: mf.prevNav, schemeCode: mf.schemeCode, isin: mf.isin };
                  }
                }
              }
            }

            if (res && res.price > 0) {
              results[id] = res;
            }
          } catch {
            // ignore single item failure
          }
        })
      );
    }

    return results;
  },
});

/**
 * Universal Market Search:
 * Autocompletes ANY mutual fund from AMFI and ANY stock from the Indian market (NSE & BSE).
 * Returns real-time quotes, latest NAVs, official schemeCodes, and ticker symbols.
 */
export const searchMarketAssets = action({
  args: {
    query: v.string(),
    assetType: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    const q = args.query.trim().slice(0, 100);
    if (!q || q.length < 2) return { mutualFunds: [], stocks: [] };

    const results: {
      mutualFunds: Array<{
        schemeCode: number;
        schemeName: string;
        nav?: number;
        date?: string;
        isin?: string;
      }>;
      stocks: Array<{
        symbol: string;
        name: string;
        price?: number;
        prevClose?: number;
        exchange?: string;
        change?: number;
        changePercent?: number;
      }>;
    } = { mutualFunds: [], stocks: [] };

    const shouldSearchMf = !args.assetType || args.assetType === "mutual_fund" || args.assetType === "mutual_funds";
    const shouldSearchStocks = !args.assetType || args.assetType === "stock" || args.assetType === "stocks";

    // 1. Mutual Funds Search (Official AMFI Master Universe & High-Speed Mirror)
    if (shouldSearchMf) {
      try {
        const isinUpper = q.toUpperCase();
        const codeNum = parseInt(q, 10);
        const scoredEntries: Array<{ schemeCode: number; schemeName: string; nav?: number; date?: string; isin?: string; score: number }> = [];
        const now = Date.now();

        // Exact scheme code fast-path (Official AMFI first, mfapi.in fallback only if missing or strictly newer)
        if (!isNaN(codeNum) && codeNum > 100000) {
          let amfiCodeEntry: { schemeCode: number; schemeName: string; nav: number; date: string; isin?: string; dateMs: number } | null = null;
          try {
            const amfiTable = await getAmfiOfficialNavTable();
            const amfiMatch = amfiTable?.codeMap.get(codeNum);
            if (amfiMatch) {
              const dateMs = parseNavDateToMs(amfiMatch.date);
              const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;
              if (!isDead) {
                amfiCodeEntry = {
                  schemeCode: codeNum,
                  schemeName: amfiMatch.name,
                  nav: amfiMatch.nav,
                  date: amfiMatch.date,
                  isin: amfiMatch.isin,
                  dateMs,
                };
              }
            }
          } catch {}

          const expectedDateMs = parseNavDateToMs(getLatestExpectedMfNavDate());
          if (amfiCodeEntry && (!expectedDateMs || amfiCodeEntry.dateMs >= expectedDateMs)) {
            scoredEntries.push({ ...amfiCodeEntry, score: 500 });
          } else {
            let usedMfapi = false;
            try {
              const detailRes = await fetch(`https://api.mfapi.in/mf/${codeNum}/latest`, {
                headers: AMFI_CLEAN_HEADERS,
                signal: AbortSignal.timeout(3000),
              });
              if (detailRes.ok) {
                const details = await detailRes.json();
                const latest = details?.data?.[0];
                if (latest?.nav) {
                  const dateMs = parseNavDateToMs(latest.date);
                  const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;
                  const isNewer = !amfiCodeEntry || dateMs > amfiCodeEntry.dateMs;
                  if (!isDead && isNewer) {
                    scoredEntries.push({
                      schemeCode: codeNum,
                      schemeName: details.meta?.scheme_name || `AMFI Scheme ${codeNum}`,
                      nav: parseFloat(latest.nav),
                      date: latest.date,
                      isin: details.meta?.isin_growth,
                      score: 500,
                    });
                    usedMfapi = true;
                  }
                }
              }
            } catch {}
            if (!usedMfapi && amfiCodeEntry) {
              scoredEntries.push({ ...amfiCodeEntry, score: 500 });
            }
          }
        }

        // Exact ISIN fast-path
        if (isinUpper.startsWith("INF") && isinUpper.length === 12) {
          try {
            const amfiTable = await getAmfiOfficialNavTable();
            const amfiMatch = amfiTable?.isinMap.get(isinUpper);
            if (amfiMatch) {
              scoredEntries.push({
                schemeCode: amfiMatch.code,
                schemeName: amfiMatch.name,
                nav: amfiMatch.nav,
                date: amfiMatch.date,
                isin: isinUpper,
                score: 500,
              });
            }
          } catch {}
        }

        // Official AMFI Portal Table In-Memory Search (Instant, 100% authentic active AMFI universe)
        try {
          const amfiTable = await getAmfiOfficialNavTable();
          if (amfiTable && amfiTable.entries.length > 0) {
            for (const item of amfiTable.entries) {
              const dateMs = parseNavDateToMs(item.date);
              if (dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000) continue;

              const score = scoreMfCandidate({ schemeCode: item.code, schemeName: item.name }, q);
              if (score > 0) {
                scoredEntries.push({
                  schemeCode: item.code,
                  schemeName: item.name,
                  nav: item.nav,
                  date: item.date,
                  isin: item.isin,
                  score,
                });
              }
            }
          }
        } catch {}

        // Fallback: If table yielded no matches, search api.mfapi.in
        if (scoredEntries.length === 0) {
          const norm = q
            .replace(/\bmid-?cap\b/gi, "mid cap")
            .replace(/\bsmall-?cap\b/gi, "small cap")
            .replace(/\blarge-?cap\b/gi, "large cap")
            .replace(/\bflexi-?cap\b/gi, "flexi cap")
            .replace(/\bmulti-?cap\b/gi, "multi cap")
            .replace(/\bdir\b/gi, "direct")
            .replace(/\breg\b/gi, "regular")
            .replace(/\bgr\b/gi, "growth")
            .replace(/\b(mutual\s*fund|amc|plan|option)\b/gi, "")
            .replace(/[\.\(\)₹\$\[\]\/\\-]/g, " ")
            .replace(/\s{2,}/g, " ")
            .trim();

          const withoutPlan = norm
            .replace(/\b(direct|regular|growth|idcw|dividend|payout|reinvestment)\b/gi, "")
            .replace(/\s{2,}/g, " ")
            .trim();

          const compoundSpaced = norm
            .replace(/\bmidcap\b/gi, "Mid Cap")
            .replace(/\bsmallcap\b/gi, "Small Cap")
            .replace(/\blargecap\b/gi, "Large Cap")
            .replace(/\bflexicap\b/gi, "Flexi Cap")
            .replace(/\bmulticap\b/gi, "Multi Cap");

          const searchSubqueries = [...new Set([compoundSpaced, withoutPlan, norm])].filter((s) => s.length >= 2);
          const candidateMap = new Map<number, { schemeCode: number; schemeName: string }>();

          for (const sq of searchSubqueries) {
            try {
              const res = await fetch(`https://api.mfapi.in/mf/search?q=${encodeURIComponent(sq)}`, {
                headers: AMFI_CLEAN_HEADERS,
                signal: AbortSignal.timeout(3500),
              });
              if (res.ok) {
                const list: any[] = await res.json();
                if (Array.isArray(list)) {
                  for (const item of list) {
                    if (item.schemeCode && !candidateMap.has(item.schemeCode)) {
                      candidateMap.set(item.schemeCode, item);
                    }
                  }
                }
              }
            } catch {}
            if (candidateMap.size >= 15) break;
          }

          for (const item of candidateMap.values()) {
            const score = scoreMfCandidate(item, q);
            if (score > 0) {
              scoredEntries.push({
                schemeCode: item.schemeCode,
                schemeName: item.schemeName,
                score,
              });
            }
          }
        }

        scoredEntries.sort((a, b) => b.score - a.score);
        const topMf = scoredEntries.slice(0, 8);

        // Enrich top candidates lacking nav from official AMFI first, then /latest fallback
        let amfiTableForEnrich: Awaited<ReturnType<typeof getAmfiOfficialNavTable>> = null;
        if (topMf.some((item) => !item.nav)) {
          try { amfiTableForEnrich = await getAmfiOfficialNavTable(); } catch {}
        }
        await Promise.all(
          topMf.map(async (item) => {
            if (!item.nav) {
              const amfiMatch = amfiTableForEnrich?.codeMap.get(item.schemeCode);
              if (amfiMatch) {
                const dateMs = parseNavDateToMs(amfiMatch.date);
                const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;
                if (!isDead) {
                  item.nav = amfiMatch.nav;
                  item.date = amfiMatch.date;
                  item.isin = amfiMatch.isin || item.isin;
                  return;
                }
              }
              try {
                const latestRes = await fetch(`https://api.mfapi.in/mf/${item.schemeCode}/latest`, {
                  headers: AMFI_CLEAN_HEADERS,
                  signal: AbortSignal.timeout(2500),
                });
                if (latestRes.ok) {
                  const details: any = await latestRes.json();
                  const latest = details?.data?.[0];
                  if (latest?.nav) {
                    const dateMs = parseNavDateToMs(latest.date);
                    const isDead = dateMs > 0 && (now - dateMs) > 45 * 24 * 60 * 60 * 1000;
                    if (!isDead) {
                      item.nav = parseFloat(latest.nav);
                      item.date = latest.date;
                      item.isin = details.meta?.isin_growth || item.isin;
                    }
                  }
                }
              } catch {}
            }
          })
        );

        results.mutualFunds = topMf
          .filter((m) => m.nav && m.nav > 0)
          .slice(0, 6)
          .map((m) => ({
            schemeCode: m.schemeCode,
            schemeName: m.schemeName,
            nav: m.nav,
            date: m.date,
            isin: m.isin,
          }));
      } catch (err) {
        console.warn("[SearchMarketAssets] MF search error:", err);
      }
    }

    // 2. Global & Indian Stocks & ETFs Search (Dynamic across ALL world exchanges)
    if (shouldSearchStocks) {
      try {
        const clean = q.trim().toUpperCase();
        const quoteMap = new Map<string, any>();

        try {
          let yRes: Response | null = null;
          try {
            yRes = await fetch(
              `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q.trim())}&quotesCount=15&newsCount=0`,
              { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
            );
          } catch {
            try {
              yRes = await fetch(
                `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q.trim())}&quotesCount=15&newsCount=0`,
                { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
              );
            } catch {}
          }

          if (yRes && yRes.ok) {
            const yData: any = await yRes.json();
            const quotes: any[] = yData?.quotes || [];
            for (const item of quotes) {
              if (!item.symbol || item.symbol.startsWith("^") || item.symbol.includes("=F") || item.symbol.includes("=X")) continue;
              const qType = (item.quoteType || "").toUpperCase();
              if (qType && qType !== "EQUITY" && qType !== "ETF") continue;
              const sym = item.symbol.toUpperCase();
              if (!quoteMap.has(sym)) {
                quoteMap.set(sym, item);
              }
            }
          }
        } catch {}

        // Rank exact ticker match first, then Indian NSE/BSE, then global exchanges
        const allQuotes = Array.from(quoteMap.values()).sort((a, b) => {
          const aSym = a.symbol.toUpperCase();
          const bSym = b.symbol.toUpperCase();
          const aExact = aSym === clean || aSym.replace(/\.(NS|BO)$/i, "") === clean;
          const bExact = bSym === clean || bSym.replace(/\.(NS|BO)$/i, "") === clean;
          if (aExact && !bExact) return -1;
          if (!aExact && bExact) return 1;
          const aIn = aSym.endsWith(".NS") || aSym.endsWith(".BO");
          const bIn = bSym.endsWith(".NS") || bSym.endsWith(".BO");
          if (aIn && !bIn) return -1;
          if (!aIn && bIn) return 1;
          return 0;
        });

        const topStocks = allQuotes.slice(0, 8);

        // Fetch live INR-normalized prices for top matches in a single batched connection
        try {
          const batchMap = await fetchBatchYahooQuotes(topStocks.map((s) => s.symbol));
          for (const stk of topStocks) {
            const qQuote = batchMap.get(stk.symbol.toUpperCase());
            if (qQuote && qQuote.price > 0) {
              stk.price = qQuote.price;
              stk.prevClose = qQuote.prevClose;
              stk.change = qQuote.change;
              stk.changePercent = qQuote.changePercent;
            }
          }
        } catch {}

        // Fallback to chart endpoint with jitter only for items missing from batch
        const missingStocks = topStocks.filter((s) => !s.price);
        for (let mIdx = 0; mIdx < missingStocks.length; mIdx++) {
          const stk = missingStocks[mIdx];
          if (mIdx > 0) {
            await sleepWithJitter(120, 250);
          }
          try {
            const sym = stk.symbol;
            let cRes: Response | null = null;
            try {
              cRes = await fetch(
                `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1d`,
                { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(2500) }
              );
            } catch {
              try {
                cRes = await fetch(
                  `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1d`,
                  { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(2500) }
                );
              } catch {}
            }
            if (cRes && cRes.ok) {
              const cData: any = await cRes.json();
              const parsed = extractYahooChartMeta(cData?.chart?.result?.[0]?.meta);
              if (parsed) {
                const fx = parsed.currency && parsed.currency !== "INR" ? await fetchLiveFxRateToInr(parsed.currency) : 1;
                if (fx && fx > 0) {
                  stk.price = Math.round(parsed.price * fx * 100) / 100;
                  stk.prevClose = parsed.prevClose ? Math.round(parsed.prevClose * fx * 100) / 100 : undefined;
                  const rawChange =
                    typeof parsed.change === "number"
                      ? parsed.change * fx
                      : stk.price - (stk.prevClose || stk.price);
                  stk.change = Math.round(rawChange * 100) / 100;
                  stk.changePercent =
                    typeof parsed.changePercent === "number"
                      ? Number(parsed.changePercent.toFixed(2))
                      : stk.prevClose && stk.prevClose > 0
                        ? Number(((stk.change / stk.prevClose) * 100).toFixed(2))
                        : 0;
                }
              }
            }
          } catch {}
        }

        const EXCHANGE_LABELS: Record<string, string> = {
          NSI: "NSE",
          BOM: "BSE",
          NMS: "NASDAQ",
          NGM: "NASDAQ",
          NCM: "NASDAQ",
          NYQ: "NYSE",
          ASE: "AMEX",
          PCX: "NYSE ARCA",
          LSE: "LSE",
          GER: "XETRA",
          FRA: "FRANKFURT",
          PAR: "EURONEXT",
          AMS: "EURONEXT",
          TYO: "TSE",
          HKG: "HKEX",
          TOR: "TSX",
          ASX: "ASX",
          SES: "SGX",
          EBS: "SIX",
          KSC: "KRX",
        };

        results.stocks = topStocks.map((s) => {
          const sym = s.symbol.toUpperCase();
          const exCode = (s.exchange || "").toUpperCase();
          const exDisplay = sym.endsWith(".NS")
            ? "NSE"
            : sym.endsWith(".BO")
            ? "BSE"
            : EXCHANGE_LABELS[exCode] || s.exchDisp || exCode || "GLOBAL";

          return {
            symbol: sym,
            name: s.shortname || s.longname || s.symbol,
            price: s.price,
            prevClose: s.prevClose,
            change: s.change,
            changePercent: s.changePercent,
            exchange: exDisplay,
          };
        });

        // Marketstack fallback (only invoked if primary dynamic search returned 0 stocks, preserving 100 req/mo quota)
        const marketstackKey = process.env.MARKETSTACK_API_KEY;
        if (results.stocks.length === 0 && marketstackKey && /^[A-Z0-9.\-]{1,14}$/i.test(clean)) {
          try {
            const msRes = await fetch(
              `https://api.marketstack.com/v2/eod/latest?access_key=${encodeURIComponent(marketstackKey)}&symbols=${encodeURIComponent(clean)}`,
              { signal: AbortSignal.timeout(3500) }
            );
            if (msRes.ok) {
              const msJson: any = await msRes.json();
              const msList: any[] = msJson?.data || [];
              results.stocks = await Promise.all(
                msList
                  .filter((item) => item.symbol && item.name)
                  .map(async (item) => {
                    const ccy = item.price_currency || "USD";
                    const fx = ccy !== "INR" ? await fetchLiveFxRateToInr(ccy) : 1;
                    const price = fx && fx > 0 && typeof item.close === "number" && item.close > 0 ? Math.round(item.close * fx * 100) / 100 : undefined;
                    const prevClose = fx && fx > 0 && typeof item.open === "number" && item.open > 0 ? Math.round(item.open * fx * 100) / 100 : undefined;
                    return {
                      symbol: String(item.symbol).toUpperCase(),
                      name: String(item.name),
                      price,
                      prevClose,
                      exchange: String(item.exchange_code || item.exchange || "GLOBAL").toUpperCase(),
                    };
                  })
              );
            }
          } catch {}
        }
      } catch (err) {
        console.warn("[SearchMarketAssets] Stock search error:", err);
      }
    }

    return results;
  },
});

async function runGetMarketIndices(ctx: any, args: { force?: boolean }) {

    const indices: Array<{
      key: string;
      country: string;
      symbol: string;
      name: string;
      googleTicker?: string;
    }> = [
      // India (existing)
      { key: "nifty50", country: "IN", symbol: "^NSEI", name: "NIFTY 50", googleTicker: "NIFTY_50:INDEXNSE" },
      { key: "sensex", country: "IN", symbol: "^BSESN", name: "SENSEX", googleTicker: "SENSEX:INDEXBOM" },
      // United States (NASDAQ 100 & S&P 500)
      { key: "sp500", country: "US", symbol: "^GSPC", name: "S&P 500", googleTicker: ".INX:INDEXSP" },
      { key: "nasdaq100", country: "US", symbol: "^NDX", name: "NASDAQ 100", googleTicker: "NDX:INDEXNASDAQ" },
      // Global Country Benchmarks (1 main index per country; omitted silently if unavailable)
      { key: "nikkei225", country: "JP", symbol: "^N225", name: "NIKKEI 225", googleTicker: "NI225:INDEXNIKKEI" },
      { key: "ftse100", country: "UK", symbol: "^FTSE", name: "FTSE 100", googleTicker: "UKX:INDEXFTSE" },
      { key: "dax", country: "DE", symbol: "^GDAXI", name: "DAX", googleTicker: "DAX:INDEXDB" },
      { key: "cac40", country: "FR", symbol: "^FCHI", name: "CAC 40", googleTicker: "PX1:INDEXEURO" },
      { key: "sse", country: "CN", symbol: "000001.SS", name: "SSE COMPOSITE", googleTicker: "000001:SHA" },
      { key: "hangseng", country: "HK", symbol: "^HSI", name: "HANG SENG", googleTicker: "HSI:INDEXHANGSENG" },
      { key: "kospi", country: "KR", symbol: "^KS11", name: "KOSPI", googleTicker: "KOSPI:KRX" },
      { key: "taiex", country: "TW", symbol: "^TWII", name: "TAIEX", googleTicker: "Y9999:TPE" },
      { key: "asx200", country: "AU", symbol: "^AXJO", name: "ASX 200", googleTicker: "XJO:INDEXASX" },
      { key: "tsx", country: "CA", symbol: "^GSPTSE", name: "TSX COMPOSITE", googleTicker: "OSPTX:INDEXTSI" },
      { key: "ibovespa", country: "BR", symbol: "^BVSP", name: "IBOVESPA", googleTicker: "IBOV:INDEXBVMF" },
      { key: "smi", country: "CH", symbol: "^SSMI", name: "SMI", googleTicker: "SMI:INDEXSWX" },
      { key: "sti", country: "SG", symbol: "^STI", name: "STI", googleTicker: "STI:INDEXSI" },
      { key: "aex", country: "NL", symbol: "^AEX", name: "AEX", googleTicker: "AEX:INDEXEURO" },
      { key: "ibex35", country: "ES", symbol: "^IBEX", name: "IBEX 35", googleTicker: "IBEX:BME" },
      { key: "ftsemib", country: "IT", symbol: "FTSEMIB.MI", name: "FTSE MIB", googleTicker: "FTSEMIB:INDEXBIT" },
      { key: "ipc", country: "MX", symbol: "^MXX", name: "IPC MEXICO", googleTicker: "ME:BMV" },
      { key: "idx", country: "ID", symbol: "^JKSE", name: "IDX COMPOSITE", googleTicker: "COMPOSITE:IDX" },
      { key: "klci", country: "MY", symbol: "^KLSE", name: "KLCI", googleTicker: "FBMKLCI:INDEXBUM" },
      { key: "set", country: "TH", symbol: "^SET.BK", name: "SET", googleTicker: "SET:INDEXBKK" },
      { key: "jse40", country: "ZA", symbol: "^JN0U.JO", name: "JSE TOP 40", googleTicker: "TOP40:JSE" },
      { key: "tasi", country: "SA", symbol: "^TASI.SR", name: "TASI", googleTicker: "TASI:TADAWUL" },
      { key: "bist100", country: "TR", symbol: "XU100.IS", name: "BIST 100", googleTicker: "XU100:IST" },
      { key: "omxs30", country: "SE", symbol: "^OMX", name: "OMXS30", googleTicker: "OMXS30:INDEXNASDAQ" },
      { key: "obx", country: "NO", symbol: "OBX.OL", name: "OBX", googleTicker: "OBX:OSL" },
      { key: "wig20", country: "PL", symbol: "WIG20.WA", name: "WIG20", googleTicker: "WIG20:WSE" },
      { key: "ta35", country: "IL", symbol: "^TA35.TA", name: "TA-35", googleTicker: "TA35:TLV" },
      { key: "nzx50", country: "NZ", symbol: "^NZ50", name: "NZX 50", googleTicker: "NZ50G:NZX" },
      { key: "merval", country: "AR", symbol: "^MERV", name: "MERVAL", googleTicker: "IMV:BCBA" },
      { key: "ipsa", country: "CL", symbol: "^IPSA", name: "IPSA", googleTicker: "IPSA:SGO" },
      { key: "atx", country: "AT", symbol: "^ATX", name: "ATX", googleTicker: "ATX:VIE" },
      { key: "bel20", country: "BE", symbol: "^BFX", name: "BEL 20", googleTicker: "BEL20:EBR" },
      { key: "psi", country: "PT", symbol: "PSI20.LS", name: "PSI", googleTicker: "PSI20:ELI" },
      { key: "psei", country: "PH", symbol: "PSEI.PS", name: "PSEi", googleTicker: "PSEI:PSE" },
      { key: "egx30", country: "EG", symbol: "^CASE30", name: "EGX 30", googleTicker: "EGX30:EGX" },
      { key: "adx", country: "AE", symbol: "^ADI", name: "ADX GENERAL", googleTicker: "ADI:ADX" },
      { key: "vnindex", country: "VN", symbol: "^VNINDEX", name: "VN-INDEX", googleTicker: "VNINDEX:HOSE" },
    ];

    const now = Date.now();
    const utcDay = new Date(now).getUTCDay();
    const isWeekday = utcDay !== 0 && utcDay !== 6;
    const INDEX_CACHE_TTL_MS = isWeekday ? 35 * 1000 : 10 * 60 * 1000;

    // 1. Check persistent cache (in parallel for speed)
    const cachedMap = new Map<string, any>();
    await Promise.all(
      indices.map(async (idx) => {
        try {
          const cached: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
            symbol: idx.symbol,
            searchKey: `__benchmark_index_${idx.key}__`,
          });
          if (cached && cached.price > 0) {
            cachedMap.set(idx.key, cached);
          }
        } catch { }
      })
    );

    const coreKeys = ["nifty50", "sensex", "sp500", "nasdaq100", "nikkei225", "ftse100", "dax"];
    const hasBrokenZeroPct = indices.some((idx) => {
      const c = cachedMap.get(idx.key);
      return c && c.price > 0 && (c.change || 0) !== 0 && (!c.changePercent || c.changePercent === 0);
    });
    const anyCoreZero = coreKeys.some((k) => {
      const c = cachedMap.get(k);
      return !c || ((c.change || 0) === 0 && (c.changePercent || 0) === 0);
    });
    if (!args.force && !hasBrokenZeroPct && !anyCoreZero) {
      const coreFresh = coreKeys.every((k) => {
        const c = cachedMap.get(k);
        return c && c.price > 0 && now - c.lastFetchedAt < INDEX_CACHE_TTL_MS;
      });
      if (coreFresh) {
        return indices
          .filter((idx) => {
            const c = cachedMap.get(idx.key);
            return c && c.price > 0;
          })
          .map((idx) => {
            const c = cachedMap.get(idx.key)!;
            return {
              name: idx.name,
              symbol: idx.symbol,
              country: idx.country,
              price: c.price,
              change: c.change || 0,
              changePercent: c.changePercent || 0,
              isPositive: (c.change || 0) >= 0,
            };
          });
      }
    }

    // 2. High-performance batch fetch for regional indices via Yahoo Finance (native index points, no FX conversion).
    // Core global & Indian indices resolve via real-time BSE India API / Google Finance in Step 3 (with Yahoo & TradingView fallbacks).
    const REALTIME_CORE_KEYS = new Set([
      "nifty50", "sensex", "sp500", "nasdaq100", "nikkei225", "ftse100", "dax", "cac40", "sse", "hangseng",
    ]);
    const batchMap = await fetchBatchYahooQuotes(
      indices.filter((i) => !REALTIME_CORE_KEYS.has(i.key)).map((i) => i.symbol),
      { convertToInr: false }
    );
    const resolvedByKey = new Map<
      string,
      {
        name: string;
        symbol: string;
        country: string;
        price: number;
        change: number;
        changePercent: number;
        isPositive: boolean;
      }
    >();

    const unresolvedIndices: typeof indices = [];

    for (const idx of indices) {
      const q = REALTIME_CORE_KEYS.has(idx.key) ? undefined : batchMap.get(idx.symbol.toUpperCase());
      const hasValidChange = q && (typeof q.changePercent === "number" || (typeof q.change === "number" && q.change !== 0));
      if (q && q.price > 0 && hasValidChange) {
        const roundedPrice = Math.round(q.price * 100) / 100;
        const roundedChange = typeof q.change === "number" ? Math.round(q.change * 100) / 100 : 0;
        const derivedPrevClose =
          typeof q.prevClose === "number" && q.prevClose > 0
            ? Math.round(q.prevClose * 100) / 100
            : Math.round((roundedPrice - roundedChange) * 100) / 100;
        const roundedPct =
          typeof q.changePercent === "number" && Number.isFinite(q.changePercent)
            ? Number(q.changePercent.toFixed(2))
            : derivedPrevClose > 0 && roundedChange !== 0
              ? Number(((roundedChange / derivedPrevClose) * 100).toFixed(2))
              : 0;
        const searchKey = `__benchmark_index_${idx.key}__`;

        await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
          symbol: idx.symbol,
          name: idx.name,
          price: roundedPrice,
          prevClose: derivedPrevClose,
          change: roundedChange,
          changePercent: roundedPct,
          searchKey,
        });

        resolvedByKey.set(idx.key, {
          name: idx.name,
          symbol: idx.symbol,
          country: idx.country,
          price: roundedPrice,
          change: roundedChange,
          changePercent: roundedPct,
          isPositive: roundedChange >= 0,
        });
      } else {
        unresolvedIndices.push(idx);
      }
    }

    // 3. Fallback resolver for any unresolved indices (never hardcodes; omits any not found)
    const fetchSingleIndex = async (idx: (typeof indices)[0]) => {
      try {
        const searchKey = `__benchmark_index_${idx.key}__`;
        const cached = cachedMap.get(idx.key);

        let livePrice: number | null = null;
        let liveChange = 0;
        let liveChangePct = 0;

        // Tier 0 (SENSEX): Official BSE India live index API (real-time, zero 15-min Yahoo delay)
        if (idx.key === "sensex") {
          try {
            const bseRes = await fetch("https://api.bseindia.com/BseIndiaAPI/api/GetLinknew/w?code=16", {
              headers: {
                "User-Agent": DESKTOP_USER_AGENT,
                Accept: "application/json",
                Referer: "https://www.bseindia.com/",
              },
              signal: AbortSignal.timeout(3500),
            });
            if (bseRes.ok) {
              const bse: any = await bseRes.json();
              const curr = parseFloat(String(bse?.CurrValue || "").replace(/,/g, ""));
              if (Number.isFinite(curr) && curr > 0) {
                const prev = parseFloat(String(bse?.Prev_Close || "").replace(/,/g, ""));
                const chgRaw = parseFloat(String(bse?.Chg || "").replace(/,/g, ""));
                const pctRaw = parseFloat(String(bse?.ChgPer || "").replace(/[%+,]/g, ""));
                livePrice = curr;
                liveChange = Number.isFinite(chgRaw) ? chgRaw : (Number.isFinite(prev) && prev > 0 ? curr - prev : 0);
                liveChangePct = Number.isFinite(pctRaw)
                  ? (liveChange < 0 && pctRaw > 0 ? -pctRaw : pctRaw)
                  : (Number.isFinite(prev) && prev > 0 ? Number(((liveChange / prev) * 100).toFixed(2)) : 0);
              }
            }
          } catch {}
        }

        // Tier 1: Real-time Google Finance official exchange feed
        if (!livePrice && idx.googleTicker) {
          try {
            const gRes = await fetch(
              `https://www.google.com/finance/quote/${encodeURIComponent(idx.googleTicker)}`,
              { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
            );
            if (gRes.ok) {
              const html = await gRes.text();
              const priceMatch = html.match(/class="ujg0He"[\s\S]*?<div class="N6SYTe"><span[^>]*><span>([0-9,.]+)<\/span>/);
              const pctMatch = html.match(/class="ujg0He"[\s\S]*?<span jsname="vY9t3b"[^>]*><span[^>]*>([+-]?[0-9,.]+)%<\/span>/);
              const chgMatch = html.match(/class="ujg0He"[\s\S]*?<span jsname="xnruHf"[^>]*><span>([+-]?[0-9,.]+)<\/span>/);

              if (priceMatch) {
                const parsedPrice = parseFloat(priceMatch[1].replace(/,/g, ""));
                let parsedChange = chgMatch ? parseFloat(chgMatch[1].replace(/,/g, "")) : 0;
                let parsedPct = pctMatch ? parseFloat(pctMatch[1].replace(/%/g, "")) : 0;

                const ujgIdx = html.indexOf('class="ujg0He"');
                const daicsdIdx = ujgIdx !== -1 ? html.indexOf('class="DAicsd"', ujgIdx) : -1;
                const isDownward = daicsdIdx !== -1 && html.substring(daicsdIdx, daicsdIdx + 300).includes("arrow_downward");
                if (isDownward && parsedChange > 0) parsedChange = -parsedChange;
                if (isDownward && parsedPct > 0) parsedPct = -parsedPct;

                if (!isNaN(parsedPrice) && parsedPrice > 0) {
                  livePrice = parsedPrice;
                  liveChange = parsedChange;
                  liveChangePct = parsedPct;
                }
              }
            }
          } catch {}
        }

        // Tier 2: Yahoo Finance chart API (query1 + query2 failover)
        if (!livePrice) {
          let res: Response | null = null;
          try {
            res = await fetch(
              `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(idx.symbol)}?interval=1d&range=1d`,
              { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
            );
          } catch {
            try {
              res = await fetch(
                `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(idx.symbol)}?interval=1d&range=1d`,
                { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(3500) }
              );
            } catch {}
          }

          if (res && res.ok) {
            const d: any = await res.json();
            const parsed = extractYahooChartMeta(d?.chart?.result?.[0]?.meta);
            if (parsed) {
              livePrice = parsed.price;
              liveChange = typeof parsed.change === "number" ? parsed.change : 0;
              liveChangePct =
                typeof parsed.changePercent === "number"
                  ? Number(parsed.changePercent.toFixed(2))
                  : parsed.prevClose && parsed.prevClose > 0
                    ? Number(((liveChange / parsed.prevClose) * 100).toFixed(2))
                    : 0;
            }
          }
        }

        // Tier 3: TradingView Global Scanner fallback for major indices
        if (!livePrice) {
          const TV_INDEX_MAP: Record<string, string> = {
            nifty50: "NSE:NIFTY",
            sensex: "BSE:SENSEX",
            sp500: "SP:SPX",
            nasdaq100: "NASDAQ:NDX",
            nikkei225: "TVC:NI225",
            ftse100: "FTSE:UKX",
            dax: "XETR:DAX",
            cac40: "EURONEXT:PX1",
            hangseng: "TVC:HSI",
            kospi: "KRX:KOSPI",
            asx200: "ASX:XJO",
            tsx: "TSX:OSPTX",
            ibovespa: "BMFBOVESPA:IBOV",
          };
          const tvSym = TV_INDEX_MAP[idx.key];
          if (tvSym) {
            try {
              const tvRes = await fetch("https://scanner.tradingview.com/global/scan", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  symbols: { tickers: [tvSym] },
                  columns: ["close", "change", "change_abs"],
                }),
                signal: AbortSignal.timeout(3500),
              });
              if (tvRes.ok) {
                const tvJson: any = await tvRes.json();
                const row = tvJson?.data?.[0]?.d;
                if (typeof row?.[0] === "number" && row[0] > 0) {
                  livePrice = row[0];
                  liveChangePct = typeof row?.[1] === "number" ? Number(row[1].toFixed(2)) : 0;
                  liveChange = typeof row?.[2] === "number" ? row[2] : 0;
                }
              }
            } catch {}
          }
        }

        if (livePrice && livePrice > 0) {
          const roundedPrice = Math.round(livePrice * 100) / 100;
          const roundedChange = Math.round(liveChange * 100) / 100;
          const derivedPrevClose = Math.round((livePrice - liveChange) * 100) / 100;

          await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
            symbol: idx.symbol,
            name: idx.name,
            price: roundedPrice,
            prevClose: derivedPrevClose,
            change: roundedChange,
            changePercent: liveChangePct,
            searchKey,
          });

          resolvedByKey.set(idx.key, {
            name: idx.name,
            symbol: idx.symbol,
            country: idx.country,
            price: roundedPrice,
            change: roundedChange,
            changePercent: liveChangePct,
            isPositive: roundedChange >= 0,
          });
          return;
        }

        if (cached && cached.price > 0) {
          resolvedByKey.set(idx.key, {
            name: idx.name,
            symbol: idx.symbol,
            country: idx.country,
            price: cached.price,
            change: cached.change || 0,
            changePercent: cached.changePercent || 0,
            isPositive: (cached.change || 0) >= 0,
          });
        }
      } catch {}
    };

    if (unresolvedIndices.length > 0) {
      await Promise.all(unresolvedIndices.map(fetchSingleIndex));
    }

    // Return in canonical order, omitting any country index not found
    return indices
      .map((idx) => resolvedByKey.get(idx.key))
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
}

export const getMarketIndices = action({
  args: {
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    return await runGetMarketIndices(ctx, args);
  },
});

export const internalGetMarketIndices = internalAction({
  args: {
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    return await runGetMarketIndices(ctx, args);
  },
});

/**
 * Automatically reclassifies commodity (gold & silver) holdings in the user's database portfolio
 * without modifying invested amounts, current values, or units.
 */
export const autoClassifyCommodities = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { count: 0 };

    const holdings = await ctx.db
      .query("investments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    let updatedCount = 0;
    for (const inv of holdings) {
      if (
        (inv.assetType === "other" || inv.assetType === "mutual_fund") &&
        (COMMODITY_TICKER_NAME_REGEX.test(inv.name || "") || COMMODITY_TICKER_NAME_REGEX.test(inv.subType || ""))
      ) {
        const newSubType =
          !inv.subType || /^(other|other asset|equity mutual fund)$/i.test(inv.subType.trim())
            ? resolveCommoditySubtype(inv.name)
            : inv.subType;

        await ctx.db.patch(inv._id, {
          assetType: "gold",
          subType: newSubType,
          sector: inv.sector || "Commodities",
          updatedAt: Date.now(),
        });
        updatedCount++;
      }
    }
    return { count: updatedCount };
  },
});

/**
 * Deduplicates any existing duplicate holdings in the user's database portfolio
 * strictly created by identical duplicate file uploads or true accidental double inserts.
 * Safeguards: Never deletes user manual entries; only removes if identical batch/ISIN/folio/units.
 */
export const autoDeduplicateExistingHoldings = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { removedCount: 0 };

    const holdings = await ctx.db
      .query("investments")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    let removedCount = 0;
    const seen = new Map<string, (typeof holdings)[0]>();

    for (const holding of holdings) {
      // Never auto-deduplicate manually created holdings (holdings without importBatchId)
      if (!holding.importBatchId) continue;

      const folio = extractFolio(holding.notes || "");
      const isin = holding.isin || extractSecurityIsin(holding.notes || "");
      const unitsKey = holding.units ? Math.round(holding.units * 1000) / 1000 : 0;
      const amountKey = Math.round((holding.investedAmount || 0) * 100) / 100;

      // Deduplication key requires exact batch or exact ISIN+folio+units match
      const key = `${holding.importBatchId}_${isin || holding.name.trim().toLowerCase()}_${folio || ""}_${unitsKey}_${amountKey}`;

      if (seen.has(key)) {
        const existing = seen.get(key)!;
        const keepExisting = (existing.updatedAt || existing.createdAt || 0) >= (holding.updatedAt || holding.createdAt || 0);
        if (keepExisting) {
          await ctx.db.delete(holding._id);
        } else {
          await ctx.db.delete(existing._id);
          seen.set(key, holding);
        }
        removedCount++;
      } else {
        seen.set(key, holding);
      }
    }

    return { removedCount };
  },
});

/**
 * Verifies a holding against official AMFI or Yahoo Finance live API,
 * permanently locks in the verified price, schemeCode, and ISIN into the cache DB,
 * and recalculates portfolio current value with mathematical consistency.
 */
export const verifyAndCorrectHolding = action({
  args: {
    id: v.id("investments"),
    manualNav: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    if (args.manualNav !== undefined && (!Number.isFinite(args.manualNav) || args.manualNav <= 0 || args.manualNav > 1e9)) {
      throw new Error("Invalid manual NAV/price.");
    }

    const items: any[] = await ctx.runQuery(internal.investments.internalListInvestments, {
      userId,
      investmentIds: [args.id],
    });
    const inv = items?.[0];
    if (!inv) {
      throw new Error("Holding not found or unauthorized");
    }

    const isMf = inv.assetType === "mutual_fund" || (inv.assetType === "gold" && /fund/i.test(inv.name));
    let targetPrice = args.manualNav;
    let verifiedSchemeCode = inv.schemeCode;
    let verifiedIsin = inv.isin;
    let verifiedTicker = inv.ticker;

    if (isMf) {
      // Query AMFI live API directly
      const amfi = await fetchMfNav(inv.name, inv.notes, inv.schemeCode, inv.isin);
      if (amfi && amfi.nav > 0) {
        if (!targetPrice) {
          targetPrice = amfi.nav;
        }
        verifiedSchemeCode = amfi.schemeCode || verifiedSchemeCode;
        verifiedIsin = amfi.isin || verifiedIsin;
      }
    } else {
      // Query Yahoo live quote
      const stk = await fetchStockQuote(inv.name, inv.notes, inv.isin, inv.ticker);
      if (stk && stk.price > 0) {
        if (!targetPrice) {
          targetPrice = stk.price;
        }
        verifiedTicker = stk.symbol || verifiedTicker;
        verifiedIsin = stk.isin || verifiedIsin;
      }
    }

    const finalPrice = targetPrice ?? inv.currentPrice;
    if (finalPrice && finalPrice > 0) {
      const finalUnits = inv.units && inv.units > 0 ? inv.units : 0;
      const finalValue = finalUnits > 0 ? Math.round(finalUnits * finalPrice * 100) / 100 : (inv.currentValue || inv.investedAmount);

      await ctx.runMutation(internal.investments.internalBatchUpdatePrices, {
        userId,
        updates: [
          {
            id: inv._id,
            currentPrice: finalPrice,
            currentValue: finalValue,
            schemeCode: verifiedSchemeCode,
            isin: verifiedIsin,
            ticker: verifiedTicker,
          },
        ],
      });

      // Never write user-supplied manualNav into shared cross-user caches; only cache live API prices
      if (args.manualNav === undefined) {
        if (isMf) {
          await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
            isin: verifiedIsin,
            schemeCode: verifiedSchemeCode || 0,
            schemeName: inv.name,
            nav: finalPrice,
            navDate: getLatestExpectedMfNavDate(),
            searchKey: normalizeMfSearchKey(inv.name),
          });
        } else {
          await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
            isin: verifiedIsin,
            symbol: verifiedTicker || normalizeStockSearchKey(inv.name),
            name: inv.name,
            price: finalPrice,
            searchKey: normalizeStockSearchKey(inv.name),
          });
        }
      }

      return {
        success: true,
        currentPrice: finalPrice,
        currentValue: finalValue,
        schemeCode: verifiedSchemeCode,
        isin: verifiedIsin,
        ticker: verifiedTicker,
      };
    }

    return { success: false, reason: "Could not verify price from live market API" };
  },
});

/**
 * 3:15 PM IST Market Ending Job (15:15 IST = 09:45 UTC, Mon-Fri):
 * Stage 1: Captures initial market close prices, updating indices and active user holdings in cache DB.
 * Marks today's status as pending in cache DB.
 */
export const internalSyncMarketClose315Job = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    if (marketStatus.isWeekend || marketStatus.isHoliday) {
      console.log(`[MarketClose 3:15 PM] Market closed today (${marketStatus.reason}). Skipping.`);
      return { skipped: true, reason: marketStatus.reason };
    }

    console.log("[MarketClose 3:15 PM] Stage 1: Updating cache DB with latest live market prices...");

    // 1. Sync benchmark indices into cache DB
    await ctx.runAction(internal.investments.internalGetMarketIndices, { force: true });

    // 2. Sync all users' active holdings into cache DB
    const res = await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, { force: true });

    // 3. Store pending status for today so 3:25 PM can verify
    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      symbol: "__MARKET_CLOSE_STATUS__",
      name: "PENDING_315",
      price: 0, // 0 = pending verification at 3:25 PM
      searchKey: `__market_close_${marketStatus.istDateStr}__`,
    });

    console.log(`[MarketClose 3:15 PM] Successfully updated cache DB with ${res.count || 0} holdings.`);
    return { success: true, count: res.count || 0 };
  },
});

/**
 * 3:25 PM IST Market Ending Verification Job (15:25 IST = 09:55 UTC, Mon-Fri):
 * Stage 2: Checks if live market API values match the values stored in cache DB.
 * If all values match: marks today's status as SETTLED (price = 1) so the 3:30 PM call is skipped!
 * If values differ: updates cache DB with newly fetched quotes and leaves status as 0 so 3:30 PM runs.
 */
export const internalSyncMarketClose325Job = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    if (marketStatus.isWeekend || marketStatus.isHoliday) {
      console.log(`[MarketClose 3:25 PM] Market closed today (${marketStatus.reason}). Skipping.`);
      return { skipped: true, reason: marketStatus.reason };
    }

    console.log("[MarketClose 3:25 PM] Stage 2: Checking if live API values match cache DB...");

    let pricesMoved = false;

    // 1. Compare fresh live benchmark indices with cache DB
    try {
      const freshIndices: any = await ctx.runAction(internal.investments.internalGetMarketIndices, { force: true });
      for (const fresh of freshIndices || []) {
        const key = fresh.symbol === "^BSESN" ? "sensex" : "nifty50";
        const cached: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
          symbol: fresh.symbol,
          searchKey: `__benchmark_index_${key}__`,
        });
        if (typeof fresh?.price === "number" && fresh.price > 0 && cached?.price) {
          const diff = Math.abs(fresh.price - cached.price);
          if (diff > 0.5) {
            pricesMoved = true;
            break;
          }
        }
      }
    } catch {}

    // 2. If indices match, check sample of active user holdings against cache DB
    if (!pricesMoved) {
      try {
        const allInvestments: any[] = await ctx.runQuery(internal.investments.internalListInvestments, {});
        const active = (allInvestments || []).filter(
          (inv) =>
            (inv.investedAmount > 0 || (inv.units && inv.units > 0) || inv.currentValue > 0) &&
            inv.assetType !== "fd_rd" &&
            inv.assetType !== "ppf_epf" &&
            inv.assetType !== "real_estate" &&
            inv.assetType !== "other"
        );

        const equityHoldings = active.filter(
          (inv) => inv.assetType === "stocks" || inv.assetType === "gold"
        );
        for (const inv of equityHoldings.slice(0, 6)) {
          const cached: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
            symbol: inv.ticker,
            isin: inv.isin,
            searchKey: normalizeStockSearchKey(inv.name),
          });
          if (cached?.price) {
            const live = await fetchStockQuote(inv.name, inv.notes, inv.isin, inv.ticker);
            if (live && live.price > 0) {
              const diff = Math.abs(live.price - cached.price);
              if (diff > 0.05) {
                pricesMoved = true;
                break;
              }
            }
          }
        }
      } catch {}
    }

    if (!pricesMoved) {
      // All values match! Mark as verified settled so 3:30 PM run is stopped/skipped
      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        symbol: "__MARKET_CLOSE_STATUS__",
        name: "SETTLED_MATCHED",
        price: 1, // 1 = settled & verified, stop 3rd run
        searchKey: `__market_close_${marketStatus.istDateStr}__`,
      });
      console.log("[MarketClose 3:25 PM] Cache DB values match live API quotes! 3:30 PM call will be stopped.");
      return { matched: true, skippedThirdCall: true };
    }

    // Prices shifted during closing auction: update cache DB now and let 3:30 PM finalize
    console.log("[MarketClose 3:25 PM] Price movement detected between 3:15 and 3:25 PM. Updating cache DB; 3:30 PM will finalize.");
    await ctx.runAction(internal.investments.internalGetMarketIndices, { force: true });
    const res = await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, { force: true });

    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      symbol: "__MARKET_CLOSE_STATUS__",
      name: "UPDATED_325_NEEDS_FINAL",
      price: 0, // 0 = not yet settled, 3:30 PM must run
      searchKey: `__market_close_${marketStatus.istDateStr}__`,
    });

    return { matched: false, updatedCount: res.count || 0 };
  },
});

/**
 * 3:30 PM IST Market Close Job (15:30 IST = 10:00 UTC, Mon-Fri):
 * Stage 3: Checks if 3:25 PM run already verified matching prices.
 * If already verified, stops and skips to prevent wasted API calls.
 * If prices shifted, runs final closing sync and permanently freezes prices.
 */
export const internalSyncMarketClose330Job = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    if (marketStatus.isWeekend || marketStatus.isHoliday) {
      console.log(`[MarketClose 3:30 PM] Market closed today (${marketStatus.reason}). Skipping.`);
      return { skipped: true, reason: marketStatus.reason };
    }

    // Check if 3:25 PM verified that cache DB matched live API
    const status: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
      symbol: "__MARKET_CLOSE_STATUS__",
      searchKey: `__market_close_${marketStatus.istDateStr}__`,
    });

    if (status && status.price === 1) {
      console.log("[MarketClose 3:30 PM] Stopped: Cache DB was already verified and matched at 3:25 PM. Skipping 3rd cron call.");
      return { skipped: true, reason: "Cache already verified and matching from 3:25 PM run" };
    }

    console.log("[MarketClose 3:30 PM] Prices differed at 3:25 PM. Running final 3:30 PM closing sync...");
    await ctx.runAction(internal.investments.internalGetMarketIndices, { force: true });
    const res = await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, { force: true });

    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      symbol: "__MARKET_CLOSE_STATUS__",
      name: "FINALIZED_330",
      price: 1,
      searchKey: `__market_close_${marketStatus.istDateStr}__`,
    });

    console.log(`[MarketClose 3:30 PM] Successfully frozen closing prices for ${res.count || 0} holdings.`);
    return { success: true, count: res.count || 0 };
  },
});

// Backward compatibility alias for any existing trigger
export const internalSyncPostMarketCloseJob = internalSyncMarketClose330Job;

/**
 * 12:00 PM IST Mid-Day Mutual Fund NAV Release Sync (12:00 IST = 06:30 UTC, Mon-Fri):
 * Stage 1: Fetches latest published NAVs from official AMFI for all invested mutual fund schemes across all users.
 * Checks whether there is any change compared to the current DB NAV values:
 * - If NO CHANGE detected (and all funds successfully verified against AMFI): Marks midday status as SETTLED_NO_CHANGE (price = 1).
 *   This terminates the other two crons (12:15 and 12:30 PM) so cloud execution skips straight to the nightly sync!
 * - If CHANGES detected: Updates mfNavCache and propagates to holdings, then sets status to PENDING (price = 0)
 *   so the 12:15 PM job will run to re-verify if any further values shifted.
 * - If AMFI API is unreachable or partially timed out: Does NOT terminate early; leaves status as price = 0
 *   so 12:15 PM will automatically act as a failover retry.
 */
export const internalSyncMfMidday1200Job = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    if (marketStatus.isWeekend) {
      console.log(`[Midday MF 12:00 PM] Market closed today (${marketStatus.reason}). Skipping.`);
      return { skipped: true, reason: marketStatus.reason };
    }
    if (marketStatus.isHoliday) {
      const pauseState = await getHolidayPauseState(ctx, `IN_MF_${marketStatus.istDateStr}`);
      if (pauseState.isPaused) {
        return { skipped: true, reason: `${marketStatus.reason} (paused)` };
      }
      if (!pauseState.isConfirmedOpen) {
        const sampleSchemes: any[] = await ctx.runQuery(internal.investments.internalListAllInvestedMfSchemes, {});
        let moved = false;
        for (const s of (sampleSchemes || []).slice(0, 3)) {
          const cached: any = await ctx.runQuery(internal.investments.internalGetCachedMfNav, {
            isin: s.isin, schemeCode: s.schemeCode, searchKey: s.searchKey,
          });
          const amfi = await fetchMfNav(s.name, s.notes, s.schemeCode, s.isin);
          if (amfi && amfi.nav > 0 && (!cached || cached.nav !== amfi.nav || (amfi.date && cached.navDate !== amfi.date))) {
            moved = true;
            break;
          }
        }
        const res = await recordHolidayTriggerResult(ctx, `IN_MF_${marketStatus.istDateStr}`, moved);
        if (!moved) {
          console.log(`[Midday MF 12:00 PM] Holiday unchanged (confirm ${res.count}/2). Skipping.`);
          return { skipped: true, reason: `${marketStatus.reason} (confirm ${res.count}/2)` };
        }
      }
    }

    console.log("[Midday MF 12:00 PM] Stage 1: Fetching AMFI NAVs and checking for changes against DB...");

    const investedSchemes: any[] = await ctx.runQuery(internal.investments.internalListAllInvestedMfSchemes, {});
    if (!investedSchemes || investedSchemes.length === 0) {
      console.log("[Midday MF 12:00 PM] No invested mutual fund schemes found. Skipping.");
      return { verified: 0 };
    }

    const expectedDate = getLatestExpectedMfNavDate();
    let hasChanges = false;
    const fetchedUpdates: Array<{
      scheme: any;
      amfi: { nav: number; date?: string; prevNav?: number; schemeName?: string; schemeCode?: number; isin?: string };
    }> = [];

    for (const scheme of investedSchemes) {
      try {
        const cached: any = await ctx.runQuery(internal.investments.internalGetCachedMfNav, {
          isin: scheme.isin,
          schemeCode: scheme.schemeCode,
          searchKey: scheme.searchKey,
        });

        const amfi = await fetchMfNav(scheme.name, scheme.notes, scheme.schemeCode, scheme.isin);
        if (amfi && amfi.nav > 0) {
          const cachedDateMs = cached?.navDate ? parseNavDateToMs(cached.navDate) : 0;
          const amfiDateMs = amfi.date ? parseNavDateToMs(amfi.date) : 0;
          const isNewerOrSameDate = !cachedDateMs || !amfiDateMs || amfiDateMs >= cachedDateMs;
          const diff = Math.abs(amfi.nav - (cached?.nav ?? 0));
          const dateChanged = amfiDateMs > cachedDateMs || (Boolean(amfi.date && cached?.navDate && amfi.date !== cached.navDate) && isNewerOrSameDate);
          if (isNewerOrSameDate && (!cached?.nav || diff > 0.0001 || dateChanged)) {
            hasChanges = true;
          }
          if (isNewerOrSameDate) {
            fetchedUpdates.push({ scheme, amfi });
          }
        }
      } catch (err) {
        console.warn(`[Midday MF 12:00 PM] Error checking ${scheme.name}:`, err);
      }
    }

    const allFundsVerified = fetchedUpdates.length > 0 && fetchedUpdates.length === investedSchemes.length;

    if (allFundsVerified && !hasChanges) {
      // Genuine match: all funds verified against AMFI and none changed.
      // Terminate the other 2 crons (12:15 and 12:30 PM) and go straight to night job!
      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        symbol: "__MIDDAY_MF_STATUS__",
        name: "SETTLED_NO_CHANGE",
        price: 1, // 1 = settled/terminated, stops 12:15 and 12:30 jobs
        searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
      });
      console.log("[Midday MF 12:00 PM] All funds verified: no NAV changes detected vs DB. Terminating 12:15 & 12:30 PM jobs; proceeding straight to night job.");
      return { matched: true, changed: false, terminatedOtherJobs: true };
    }

    if (hasChanges) {
      // Changes detected: update the DB and trigger/allow the 12:15 PM cron job
      console.log(`[Midday MF 12:00 PM] NAV changes detected in ${fetchedUpdates.length} schemes. Updating DB...`);
      for (const { scheme, amfi } of fetchedUpdates) {
        await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
          isin: amfi.isin || scheme.isin,
          schemeCode: amfi.schemeCode || scheme.schemeCode || 0,
          schemeName: amfi.schemeName || scheme.name,
          nav: amfi.nav,
          navDate: amfi.date || expectedDate,
          prevNav: amfi.prevNav,
          searchKey: scheme.searchKey,
        });
      }

      await ctx.runMutation(internal.investments.internalSyncHoldingsFromMfCache, {});

      try {
        await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, { force: true });
      } catch (err) {
        console.warn("[Midday MF 12:00 PM] Error in syncLiveMarketPrices:", err);
      }

      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        symbol: "__MIDDAY_MF_STATUS__",
        name: "UPDATED_1200_PENDING_1215",
        price: 0, // 0 = not yet settled, 12:15 PM will run
        searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
      });

      console.log(`[Midday MF 12:00 PM] DB successfully updated with new NAV values. 12:15 PM cron will verify.`);
      return { matched: false, changed: true, updatedCount: fetchedUpdates.length };
    }

    // Fallback: If external AMFI network failed or partial funds timed out, do NOT terminate.
    // Leave status as price = 0 so 12:15 PM acts as automatic self-healing retry.
    console.log(`[Midday MF 12:00 PM] AMFI API returned partial or no data (${fetchedUpdates.length}/${investedSchemes.length} funds). Retrying at 12:15 PM.`);
    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      symbol: "__MIDDAY_MF_STATUS__",
      name: "RETRY_NEEDED_1215",
      price: 0,
      searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
    });
    return { matched: false, retryScheduled: true, fetchedCount: fetchedUpdates.length };
  },
});

/**
 * 12:15 PM IST Mid-Day Mutual Fund NAV Verification (12:15 IST = 06:45 UTC, Mon-Fri):
 * Stage 2: Checks if 12:00 PM job already terminated early. If so, skips immediately.
 * Otherwise, calls AMFI API and compares fetched values with current DB values:
 * - If fetched value and DB value are SAME (all funds verified): Marks status as SETTLED_MATCHED_1215 (price = 1).
 *   This terminates the last cron (12:30 PM) and moves straight to the night job!
 * - If values still differ (more NAVs published): Updates DB and leaves status as price = 0
 *   so 12:30 PM cron will run the final sync.
 * - If AMFI timed out or failed: Does not terminate; leaves price = 0 so 12:30 PM retries.
 */
export const internalSyncMfMidday1215Job = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    if (marketStatus.isWeekend || marketStatus.isHoliday) {
      console.log(`[Midday MF 12:15 PM] Market closed today (${marketStatus.reason}). Skipping.`);
      return { skipped: true, reason: marketStatus.reason };
    }

    // Check if 12:00 PM detected no change and already terminated the remaining jobs
    const status: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
      symbol: "__MIDDAY_MF_STATUS__",
      searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
    });

    if (status && status.price === 1) {
      console.log(`[Midday MF 12:15 PM] Stopped: Midday MF NAV already terminated/settled (${status.name}). Skipping 12:15 PM cron.`);
      return { skipped: true, reason: `Already settled: ${status.name}` };
    }

    console.log("[Midday MF 12:15 PM] Stage 2: Calling AMFI API and comparing with DB NAV values...");

    const investedSchemes: any[] = await ctx.runQuery(internal.investments.internalListAllInvestedMfSchemes, {});
    if (!investedSchemes || investedSchemes.length === 0) return { verified: 0 };

    const expectedDate = getLatestExpectedMfNavDate();
    let pricesMoved = false;
    const fetchedUpdates: Array<{
      scheme: any;
      amfi: { nav: number; date?: string; prevNav?: number; schemeName?: string; schemeCode?: number; isin?: string };
    }> = [];

    for (const scheme of investedSchemes) {
      try {
        const cached: any = await ctx.runQuery(internal.investments.internalGetCachedMfNav, {
          isin: scheme.isin,
          schemeCode: scheme.schemeCode,
          searchKey: scheme.searchKey,
        });

        const amfi = await fetchMfNav(scheme.name, scheme.notes, scheme.schemeCode, scheme.isin);
        if (amfi && amfi.nav > 0) {
          const cachedDateMs = cached?.navDate ? parseNavDateToMs(cached.navDate) : 0;
          const amfiDateMs = amfi.date ? parseNavDateToMs(amfi.date) : 0;
          const isNewerOrSameDate = !cachedDateMs || !amfiDateMs || amfiDateMs >= cachedDateMs;
          const diff = Math.abs(amfi.nav - (cached?.nav ?? 0));
          const dateChanged = amfiDateMs > cachedDateMs || (Boolean(amfi.date && cached?.navDate && amfi.date !== cached.navDate) && isNewerOrSameDate);
          if (isNewerOrSameDate && (!cached?.nav || diff > 0.0001 || dateChanged)) {
            pricesMoved = true;
          }
          if (isNewerOrSameDate) {
            fetchedUpdates.push({ scheme, amfi });
          }
        }
      } catch (err) {
        console.warn(`[Midday MF 12:15 PM] Error checking ${scheme.name}:`, err);
      }
    }

    const allFundsVerified = fetchedUpdates.length > 0 && fetchedUpdates.length === investedSchemes.length;

    if (allFundsVerified && !pricesMoved) {
      // Fetched AMFI value and DB value are the same: terminate the last cron (12:30 PM) and move to night job!
      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        symbol: "__MIDDAY_MF_STATUS__",
        name: "SETTLED_MATCHED_1215",
        price: 1, // 1 = settled & verified, terminate last cron (12:30 PM)
        searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
      });
      console.log("[Midday MF 12:15 PM] Fetched AMFI NAVs match DB values! Terminating 12:30 PM cron; moving straight to night job.");
      return { matched: true, skippedThirdCall: true };
    }

    if (pricesMoved) {
      // Prices differed: update DB with newly published NAVs and let 12:30 PM finalize
      console.log(`[Midday MF 12:15 PM] Additional NAV updates detected between 12:00 and 12:15 PM. Updating DB...`);
      for (const { scheme, amfi } of fetchedUpdates) {
        await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
          isin: amfi.isin || scheme.isin,
          schemeCode: amfi.schemeCode || scheme.schemeCode || 0,
          schemeName: amfi.schemeName || scheme.name,
          nav: amfi.nav,
          navDate: amfi.date || expectedDate,
          prevNav: amfi.prevNav,
          searchKey: scheme.searchKey,
        });
      }

      await ctx.runMutation(internal.investments.internalSyncHoldingsFromMfCache, {});

      try {
        await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, { force: true });
      } catch (err) {
        console.warn("[Midday MF 12:15 PM] Error in syncLiveMarketPrices:", err);
      }

      await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
        symbol: "__MIDDAY_MF_STATUS__",
        name: "UPDATED_1215_NEEDS_FINAL_1230",
        price: 0,
        searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
      });

      return { matched: false, updatedCount: fetchedUpdates.length };
    }

    // Partial/network issue: keep price = 0 so 12:30 PM retries
    console.log(`[Midday MF 12:15 PM] Partial or no responses from AMFI (${fetchedUpdates.length}/${investedSchemes.length}). 12:30 PM will retry.`);
    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      symbol: "__MIDDAY_MF_STATUS__",
      name: "RETRY_NEEDED_1230",
      price: 0,
      searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
    });
    return { matched: false, retryScheduled: true };
  },
});

/**
 * 12:30 PM IST Mid-Day Mutual Fund NAV Final Close Sync (12:30 IST = 07:00 UTC, Mon-Fri):
 * Stage 3: Checks if 12:00 PM or 12:15 PM already verified matching prices and marked settled.
 * If already settled, stops and skips to prevent wasted API calls and redundant processing.
 * If values shifted at 12:15 PM, runs final midday sync, updates DB, marks as FINALIZED_1230,
 * and moves straight to the nightly sync window.
 */
export const internalSyncMfMidday1230Job = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    if (marketStatus.isWeekend || marketStatus.isHoliday) {
      console.log(`[Midday MF 12:30 PM] Market closed today (${marketStatus.reason}). Skipping.`);
      return { skipped: true, reason: marketStatus.reason };
    }

    // Check if 12:00 PM or 12:15 PM already settled
    const status: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
      symbol: "__MIDDAY_MF_STATUS__",
      searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
    });

    if (status && status.price === 1) {
      console.log(`[Midday MF 12:30 PM] Stopped: Midday MF NAV already settled and verified (${status.name}). Skipping 3rd cron call.`);
      return { skipped: true, reason: `Already settled: ${status.name}` };
    }

    console.log("[Midday MF 12:30 PM] Running 12:30 PM midday sync...");

    const investedSchemes: any[] = await ctx.runQuery(internal.investments.internalListAllInvestedMfSchemes, {});
    if (!investedSchemes || investedSchemes.length === 0) return { verified: 0 };

    const expectedDate = getLatestExpectedMfNavDate();
    let updatedCount = 0;

    for (const scheme of investedSchemes) {
      try {
        const amfi = await fetchMfNav(scheme.name, scheme.notes, scheme.schemeCode, scheme.isin);
        if (amfi && amfi.nav > 0) {
          await ctx.runMutation(internal.investments.internalUpsertMfNavCache, {
            isin: amfi.isin || scheme.isin,
            schemeCode: amfi.schemeCode || scheme.schemeCode || 0,
            schemeName: amfi.schemeName || scheme.name,
            nav: amfi.nav,
            navDate: amfi.date || expectedDate,
            prevNav: amfi.prevNav,
            searchKey: scheme.searchKey,
          });
          updatedCount++;
        }
      } catch (err) {
        console.warn(`[Midday MF 12:30 PM] Error syncing ${scheme.name}:`, err);
      }
    }

    if (updatedCount > 0) {
      await ctx.runMutation(internal.investments.internalSyncHoldingsFromMfCache, {});

      try {
        await ctx.runAction(internal.investments.internalSyncLiveMarketPrices, { force: true });
      } catch (err) {
        console.warn("[Midday MF 12:30 PM] Error in syncLiveMarketPrices:", err);
      }
    }

    await ctx.runMutation(internal.investments.internalUpsertStockPriceCache, {
      symbol: "__MIDDAY_MF_STATUS__",
      name: "FINALIZED_1230",
      price: 1, // Finalized
      searchKey: `__midday_mf_${marketStatus.istDateStr}__`,
    });

    console.log(`[Midday MF 12:30 PM] Midday NAV processing completed (updated: ${updatedCount}). Moving straight to night job.`);
    return { success: true, count: updatedCount };
  },
});

interface HistoricalPricePoint {
  ts: number;
  price: number;
}

function parseMfApiDate(dateStr: string): number | null {
  const parts = dateStr.trim().split("-");
  if (parts.length !== 3) return null;
  const day = parseInt(parts[0], 10);
  const month = parseInt(parts[1], 10);
  const year = parseInt(parts[2], 10);
  if (isNaN(day) || isNaN(month) || isNaN(year)) return null;
  // End of trading day in IST (18:29:59 UTC = 23:59:59 IST)
  return Date.UTC(year, month - 1, day, 18, 29, 59, 999);
}

function findClosestPriorPrice(series: HistoricalPricePoint[], targetTs: number): number | null {
  if (!series || series.length === 0) return null;
  const maxStaleMs = 45 * 24 * 60 * 60 * 1000;
  let lo = 0;
  let hi = series.length - 1;
  let bestIdx = -1;

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].ts <= targetTs) {
      bestIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (bestIdx === -1) return null;
  if (targetTs - series[bestIdx].ts > maxStaleMs) return null;
  return series[bestIdx].price;
}

async function extractCryptoTicker(inv: { ticker?: string; name: string }): Promise<string | null> {
  if (inv.ticker) {
    const clean = inv.ticker.trim().toUpperCase().replace(/-(INR|USD|USDT)$/i, "");
    if (/^[A-Z0-9]{2,10}$/.test(clean)) return clean;
  }
  const meta = await resolveCryptoMeta(inv.name, inv.ticker);
  return meta.symbol || null;
}

async function fetchYahoo1YSeriesWithCurrency(symbol: string): Promise<{ points: HistoricalPricePoint[]; currency?: string }> {
  if (!/^[A-Z0-9.\-^=]{1,24}$/i.test(symbol)) return { points: [] };
  const hosts = ["query1.finance.yahoo.com", "query2.finance.yahoo.com", "query3.finance.yahoo.com"];
  for (const host of hosts) {
    try {
      const res = await fetch(
        `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1y`,
        { headers: STANDARD_HEADERS, signal: AbortSignal.timeout(5000) }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const result = data?.chart?.result?.[0];
      const currency: string | undefined = result?.meta?.currency;
      const timestamps: number[] = result?.timestamp || [];
      const closes: Array<number | null> = result?.indicators?.quote?.[0]?.close || [];
      const points: HistoricalPricePoint[] = [];
      for (let i = 0; i < timestamps.length; i++) {
        const c = closes[i];
        if (typeof c === "number" && isFinite(c) && c > 0) {
          points.push({ ts: timestamps[i] * 1000, price: c });
        }
      }
      points.sort((a, b) => a.ts - b.ts);
      if (points.length > 0) return { points, currency };
    } catch {}
  }
  return { points: [] };
}

async function fetchYahoo1YSeries(symbol: string): Promise<HistoricalPricePoint[]> {
  const { points } = await fetchYahoo1YSeriesWithCurrency(symbol);
  return points;
}

async function fetchMf1YSeries(schemeCode: number): Promise<HistoricalPricePoint[]> {
  if (!Number.isInteger(schemeCode) || schemeCode <= 0) return [];
  try {
    const res = await fetch(`https://api.mfapi.in/mf/${schemeCode}`, {
      headers: STANDARD_HEADERS,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const json = await res.json();
    const rows: Array<{ date?: string; nav?: string }> = json?.data || [];
    const cutoff = Date.now() - 400 * 24 * 60 * 60 * 1000;
    const points: HistoricalPricePoint[] = [];
    for (const row of rows) {
      if (!row.date || !row.nav) continue;
      const ts = parseMfApiDate(row.date);
      const nav = parseFloat(row.nav);
      if (ts !== null && ts >= cutoff && isFinite(nav) && nav > 0) {
        points.push({ ts, price: nav });
      }
    }
    points.sort((a, b) => a.ts - b.ts);
    return points;
  } catch {
    return [];
  }
}

export const getPortfolioHistory = action({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const investments: any[] = await ctx.runQuery(
      internal.investments.internalListInvestments,
      { userId }
    );

    const now = new Date();
    const nowMs = now.getTime();
    const MONTHS = 12;

    if (!investments || investments.length === 0) {
      return { points: [], liveMatchedCount: 0, totalCount: 0 };
    }

    // Deduplicate external historical lookups
    const mfCodes = new Set<number>();
    const stockTickers = new Set<string>();
    const cryptoSymbols = new Set<string>();
    const cryptoSymByInvId = new Map<string, string>();

    for (const inv of investments) {
      if (!inv.units || inv.units <= 0) continue;
      if ((inv.assetType === "mutual_fund" || inv.assetType === "gold") && inv.schemeCode) {
        mfCodes.add(inv.schemeCode);
      } else if (inv.ticker && (inv.assetType === "stocks" || inv.assetType === "gold")) {
        stockTickers.add(inv.ticker);
      } else if (inv.assetType === "crypto") {
        const sym = await extractCryptoTicker(inv);
        if (sym) {
          cryptoSymbols.add(sym);
          cryptoSymByInvId.set(String(inv._id), sym);
        }
      }
    }

    const mfSeriesMap = new Map<number, HistoricalPricePoint[]>();
    const stockSeriesMap = new Map<string, HistoricalPricePoint[]>();
    const cryptoSeriesMap = new Map<string, HistoricalPricePoint[]>();

    const tasks: Promise<void>[] = [];

    for (const code of mfCodes) {
      tasks.push(
        fetchMf1YSeries(code).then((series) => {
          if (series.length > 0) mfSeriesMap.set(code, series);
        })
      );
    }

    let sharedUsdInrPromise: Promise<HistoricalPricePoint[]> | null = null;
    const getUsdInrSeries = () => {
      if (!sharedUsdInrPromise) sharedUsdInrPromise = fetchYahoo1YSeries("USDINR=X");
      return sharedUsdInrPromise;
    };

    for (const ticker of stockTickers) {
      tasks.push(
        (async () => {
          const { points, currency } = await fetchYahoo1YSeriesWithCurrency(ticker);
          if (points.length === 0) return;
          const upperCcy = currency ? currency.trim() : "INR";
          if (upperCcy.toUpperCase() === "INR") {
            stockSeriesMap.set(ticker, points);
            return;
          }
          // Convert foreign-currency equity history to INR (handling pence/minor units cleanly)
          const isMinor = upperCcy === "GBp" || upperCcy === "GBX" || upperCcy === "ILA" || upperCcy === "ZAc";
          const majorCcy = isMinor ? (upperCcy === "ILA" ? "ILS" : upperCcy === "ZAc" ? "ZAR" : "GBP") : upperCcy.toUpperCase();
          const divisor = isMinor ? 100 : 1;
          const fxSeries = majorCcy === "USD" ? await getUsdInrSeries() : await fetchYahoo1YSeries(`${majorCcy}INR=X`);
          const fallbackFx = fxSeries.length === 0 ? await fetchLiveFxRateToInr(upperCcy) : 1;
          const converted = points
            .map((pt) => {
              const rawFx = fxSeries.length > 0 ? findClosestPriorPrice(fxSeries, pt.ts) : fallbackFx;
              if (!rawFx || rawFx <= 0) return null;
              const effectiveFx = fxSeries.length > 0 ? rawFx / divisor : rawFx;
              return { ts: pt.ts, price: pt.price * effectiveFx };
            })
            .filter((x): x is HistoricalPricePoint => x !== null);
          if (converted.length > 0) stockSeriesMap.set(ticker, converted);
        })()
      );
    }

    for (const sym of cryptoSymbols) {
      tasks.push(
        (async () => {
          const inrSeries = await fetchYahoo1YSeries(`${sym}-INR`);
          if (inrSeries.length > 0) {
            cryptoSeriesMap.set(sym, inrSeries);
            return;
          }
          const [usdSeries, fxSeries] = await Promise.all([
            fetchYahoo1YSeries(`${sym}-USD`),
            getUsdInrSeries(),
          ]);
          if (usdSeries.length > 0 && fxSeries.length > 0) {
            const converted = usdSeries
              .map((pt) => {
                const fx = findClosestPriorPrice(fxSeries, pt.ts);
                return fx ? { ts: pt.ts, price: pt.price * fx } : null;
              })
              .filter((x): x is HistoricalPricePoint => x !== null);
            if (converted.length > 0) cryptoSeriesMap.set(sym, converted);
          }
        })()
      );
    }

    await Promise.allSettled(tasks);

    let liveMatchedCount = 0;
    for (const inv of investments) {
      if (!inv.units || inv.units <= 0) continue;
      if (inv.schemeCode && mfSeriesMap.has(inv.schemeCode)) liveMatchedCount++;
      else if (inv.ticker && stockSeriesMap.has(inv.ticker)) liveMatchedCount++;
      else if (inv.assetType === "crypto") {
        const sym = cryptoSymByInvId.get(String(inv._id));
        if (sym && cryptoSeriesMap.has(sym)) liveMatchedCount++;
      }
    }

    const points = Array.from({ length: MONTHS }).map((_, idx) => {
      const monthsAgo = MONTHS - 1 - idx;
      const monthDate = new Date(
        now.getFullYear(),
        now.getMonth() - monthsAgo + 1,
        0,
        23,
        59,
        59,
        999
      );
      const monthTs = monthDate.getTime();
      const monthName = monthDate.toLocaleDateString("en-IN", { month: "short" });
      const fullDate = monthDate.toLocaleDateString("en-IN", { month: "short", year: "numeric" });
      const isCurrentMonth = monthsAgo === 0;

      let invSum = 0;
      let curSum = 0;

      for (const inv of investments) {
        if (inv.purchaseDate && inv.purchaseDate > monthTs) {
          continue;
        }

        invSum += inv.investedAmount;

        if (isCurrentMonth) {
          curSum += inv.currentValue;
          continue;
        }

        let histPrice: number | null = null;
        if (inv.units && inv.units > 0) {
          if (inv.schemeCode && mfSeriesMap.has(inv.schemeCode)) {
            histPrice = findClosestPriorPrice(mfSeriesMap.get(inv.schemeCode)!, monthTs);
          } else if (inv.ticker && stockSeriesMap.has(inv.ticker)) {
            histPrice = findClosestPriorPrice(stockSeriesMap.get(inv.ticker)!, monthTs);
          } else if (inv.assetType === "crypto") {
            const sym = cryptoSymByInvId.get(String(inv._id));
            if (sym && cryptoSeriesMap.has(sym)) {
              histPrice = findClosestPriorPrice(cryptoSeriesMap.get(sym)!, monthTs);
            }
          }
        }

        if (histPrice !== null && inv.units && inv.units > 0) {
          curSum += inv.units * histPrice;
        } else if (inv.purchaseDate && inv.purchaseDate < nowMs) {
          const progress = Math.min(
            1,
            Math.max(0, (monthTs - inv.purchaseDate) / (nowMs - inv.purchaseDate))
          );
          curSum += inv.investedAmount + (inv.currentValue - inv.investedAmount) * progress;
        } else {
          curSum += inv.currentValue;
        }
      }

      const invested = Math.round(invSum);
      const current = Math.round(curSum);
      return {
        month: isCurrentMonth ? `${monthName} (Now)` : monthName,
        fullDate: isCurrentMonth ? `${fullDate} (Current)` : fullDate,
        invested,
        current,
        returns: current - invested,
      };
    });

    return {
      points,
      liveMatchedCount,
      totalCount: investments.length,
    };
  },
});

/**
 * Intraday Indian Stocks, ETFs & Gold Cron (Mon-Fri, 09:15 AM - 03:30 PM IST):
 * Immediately skips outside NSE/BSE trading hours or on public holidays with zero API calls.
 */
export const internalSyncIntradayStocksJob = internalAction({
  args: {},
  handler: async (ctx) => {
    await hydrateIndianCalendar(ctx);
    const marketStatus = getIndianMarketStatus();
    if (marketStatus.isHoliday) {
      const pauseState = await getHolidayPauseState(ctx, `IN_STOCK_${marketStatus.istDateStr}`);
      if (pauseState.isPaused) {
        return { skipped: true, reason: `${marketStatus.reason} (paused after 2 confirmations)` };
      }
      if (!pauseState.isConfirmedOpen) {
        if (marketStatus.currentMinutes >= 555 && marketStatus.currentMinutes <= 930) {
          const ySession = await fetchYahooTradingSession("^NSEI", "Asia/Kolkata", 375);
          const nseiMap = await fetchBatchYahooQuotes(["^NSEI"]);
          const nsei = nseiMap.get("^NSEI");
          // Fail-open: only confirm a holiday pause when we actually obtained a valid quote/session decision
          if (ySession.ok && nsei && nsei.price > 0) {
            const cachedNsei: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
              symbol: "^NSEI",
              searchKey: "__benchmark_index_nifty50__",
            });
            const moved =
              ySession.sessionDateStr === marketStatus.istDateStr &&
              (!cachedNsei || Math.abs(nsei.price - cachedNsei.price) > 0.01);
            const res = await recordHolidayTriggerResult(ctx, `IN_STOCK_${marketStatus.istDateStr}`, moved);
            if (!moved) {
              return { skipped: true, reason: `${marketStatus.reason} (confirm ${res.count}/2)` };
            }
          } else {
            console.warn("[IntradaySync] Holiday decision could not be verified via ^NSEI; failing open and executing sync.");
          }
        } else {
          return { skipped: true, reason: marketStatus.reason };
        }
      }
    } else if (!marketStatus.isOpen) {
      return { skipped: true, reason: marketStatus.reason };
    }

    const res = await runSyncLiveMarketPrices(ctx, {
      force: false,
      assetTypes: ["stocks", "gold"],
    });
    try {
      await ctx.runAction(internal.investments.internalGetMarketIndices, { force: false });
    } catch {}
    return { success: true, updated: res.count || 0 };
  },
});

/**
 * Periodic Global Equity & 24/7 Crypto Cron:
 * Only runs network calls if users actually hold crypto or non-Indian global equities.
 */
export const internalSyncGlobalAndCryptoJob = internalAction({
  args: {},
  handler: async (ctx) => {
    const allInvestments: any[] = await ctx.runQuery(
      internal.investments.internalListInvestments,
      {}
    );
    const targetIds: Id<"investments">[] = [];
    const globalHolidayCacheByCountry = new Map<string, boolean>();

    for (const inv of allInvestments || []) {
      const isInvested =
        (inv.investedAmount && inv.investedAmount > 0) ||
        (inv.units && inv.units > 0) ||
        (inv.currentValue && inv.currentValue > 0);
      if (!isInvested) continue;

      if (inv.assetType === "crypto") {
        // Crypto is 24/7 — never paused on market holidays
        targetIds.push(inv._id);
      } else if ((inv.assetType === "stocks" || inv.assetType === "gold" || inv.assetType === "mutual_fund") && isGlobalEquityInstrument(inv.name, inv.ticker, inv.isin)) {
        const sym = inv.ticker || inv.name;
        const sched = getGlobalExchangeSchedule(sym);
        const zp = getZonedDateParts(new Date(), sched.timeZone);
        const scopeKey = `GLOBAL_${sched.countryCode}_${zp.dateStr}`;
        let shouldSkipHoliday = globalHolidayCacheByCountry.get(scopeKey);

        if (shouldSkipHoliday === undefined) {
          const gMkt = await getGlobalMarketStatusAndCloseMs(sym, ctx);
          if (gMkt.isHoliday) {
            const pauseState = await getHolidayPauseState(ctx, scopeKey);
            if (pauseState.isPaused) {
              shouldSkipHoliday = true;
            } else if (pauseState.isConfirmedOpen) {
              shouldSkipHoliday = false;
            } else {
              const bench = COUNTRY_BENCHMARK_TICKERS[sched.countryCode] || sym;
              const normalDur = getEffectiveExchangeCloseMin(sched, zp.dayOfWeek) - sched.openMin;
              const ySession = await fetchYahooTradingSession(bench, sched.timeZone, normalDur);
              const qMap = await fetchBatchYahooQuotes([bench], { convertToInr: false });
              const q = qMap.get(bench.toUpperCase());
              if (ySession.ok && q && q.price > 0) {
                const cachedBench: any = await ctx.runQuery(internal.investments.internalGetCachedStockPrice, {
                  symbol: bench.toUpperCase(),
                  searchKey: normalizeStockSearchKey(bench),
                });
                const moved =
                  ySession.sessionDateStr === zp.dateStr &&
                  (!cachedBench || Math.abs(q.price - cachedBench.price) > 0.01);
                await recordHolidayTriggerResult(ctx, scopeKey, moved);
                shouldSkipHoliday = !moved;
              } else {
                // Fail-open: no proper holiday decision obtained -> execute instead of pausing
                shouldSkipHoliday = false;
              }
            }
          } else {
            shouldSkipHoliday = false;
          }
          globalHolidayCacheByCountry.set(scopeKey, shouldSkipHoliday);
        }

        if (!shouldSkipHoliday) {
          targetIds.push(inv._id);
        }
      }
    }

    if (targetIds.length === 0) {
      return { skipped: true, reason: "No global equity or crypto holdings" };
    }

    const res = await runSyncLiveMarketPrices(ctx, {
      investmentIds: targetIds,
      force: false,
    });
    return { success: true, updated: res.count || 0 };
  },
});




