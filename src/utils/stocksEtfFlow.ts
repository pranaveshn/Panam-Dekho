/**
 * Panam Dekho — Backend Flow 1: Stocks & ETFs Extraction Engine
 *
 * Dedicated processing pipeline for Indian & Global Equities, Stocks, and ETFs:
 * - Stocks & Equities (NSE / BSE shares)
 * - ETFs (Gold ETFs, Silver ETFs, Index ETFs, Sector ETFs, Liquid ETFs, etc.)
 * - Sovereign Gold Bonds (SGB), REITs & InvITs
 *
 * Supports all major Indian brokers (Zerodha Kite/Console, Groww Stocks, Angel One,
 * Upstox, ICICI Direct, HDFC Sky/Securities, Kotak Neo/Securities, Dhan, Paytm Money,
 * Motilal Oswal, CDSL / NSDL Demat Holding Statements, and custom Excel/CSV portfolios).
 *
 * Handles ANY quantities (fractional or integer), ANY prices (₹0.01 to ₹1,00,000+),
 * and ANY amounts/values without dropping rows.
 */

import { ParsedHolding, RawFileContent, cleanCurrency, cleanNavPrice, cleanUnits, cleanXirr, parseCleanNumber, isPersonalInfo, isValidHoldingName, isNonHoldingNoise } from './investmentParser';
import { detectStockSector } from './liveMarketService';
import { extractValidIsin, extractCleanStockTicker, isEtfOrSgbName } from './securityResolver';
import { validateHoldingRow } from './importValidator';
import { detectBrokerFromFile } from './brokerDirectory';

export interface PdfToken {
  text: string;
  x: number;
  y: number;
  page: number;
  width?: number;
}

// ─────────────────────────────────────────────────────────
// Stock & ETF Recognition Patterns
// ─────────────────────────────────────────────────────────

const STOCK_HEADER_PATTERNS = {
  name: /^(symbol|tradingsymbol|trading\s*symbol|ticker|etf\s*symbol|scrip|scrip\s*name|scrip\s*description|scrip\s*company|stock|stock\s*name|stock\s*symbol|stock\s*etf|etf|etf\s*name|company|company\s*name|company\s*scrip|security|security\s*name|security\s*description|name\s*of\s*(?:the\s*)?securit\w*|description\s*of\s*securities|instrument|instrument\s*name|holding|holding\s*name|particulars?|description|item|equity|asset|name)$/i,
  isin: /^(isin|isin\s*code|isin\s*no|isin\s*number|scrip\s*isin)$/i,
  qty: /^(qty|quantity|shares|volume|balance|closing\s*bal\w*|free\s*bal\w*|holding\s*qty|holding\s*quantity|available\s*qty|quantity\s*available|total\s*qty|total\s*quantity|net\s*qty|net\s*quantity|closing\s*qty|closing\s*quantity|settled\s*qty|demat\s*qty|pledged\s*qty|units|units?\s*held|balance\s*qty|free\s*qty|tradable\s*qty|current\s*balance|free\s*balance|allocated\s*quantity)$/i,
  buyPrice: /^(buy\s*avg|buy\s*price|buy\s*cost|avg\s*cost|avg\s*price|average\s*price|avg\s*buy\s*price|avg\s*buy\s*rate|avg\s*buy|average\s*buy|cost\s*price|purchase\s*price|purchase\s*rate|avg\s*rate|buy\s*rate|cost|average\s*cost|purchase\s*cost\s*unit|cost\s*unit|wtd\s*avg\s*price|avg\s*purchase\s*price)(?:\s*(?:inr|rs|usd|eur|gbp|cad|aud|sgd|jpy|hkd))?$/i,
  curPrice: /^(ltp|cmp|current\s*price|market\s*price|market\s*rate|current\s*market\s*price|current\s*rate|closing\s*price|closing\s*rate|close\s*price|close|last\s*price|last\s*traded\s*price|prev\s*close|previous\s*close|previous\s*closing\s*price|mkt\s*price|mkt\s*rate|rate|nav\s*ltp)(?:\s*(?:inr|rs|usd|eur|gbp|cad|aud|sgd|jpy|hkd))?$/i,
  invested: /^(invested|invested\s*val\w*|invested\s*amount|total\s*cost|total\s*cost\s*basis|total\s*cost\s*value|cost\s*val\w*|total\s*invested|total\s*investment|investment\s*value|purchase\s*val\w*|purchase\s*cost|purchase\s*amt|buy\s*val\w*|total\s*buy\s*val\w*|net\s*invested|inv\s*amt|inv\s*val\w*|total\s*inv|amount\s*invested|book\s*value|cost\s*of\s*investment|cost)(?:\s*(?:inr|rs|usd|eur|gbp|cad|aud|sgd|jpy|hkd))?$/i,
  currentVal: /^(cur\s*val\w*|current\s*val\w*|market\s*val\w*|present\s*val\w*|latest\s*val\w*|valuation|current\s*amount|total\s*val\w*|total\s*current\s*value|total\s*valuation|present\s*valuation|mkt\s*val\w*|value|market\s*value|current\s*value)(?:\s*(?:inr|rs|usd|eur|gbp|cad|aud|sgd|jpy|hkd))?$/i,
  pnl: /^(p\s*l|pnl|profit|loss|gain|returns?|unrealized|unrealised|overall\s*gain|net\s*chg|net\s*change|total\s*p\s*l|total\s*gain|unrealized\s*p\s*l)(?:\s*(?:inr|rs|usd|eur|gbp|cad|aud|sgd|jpy|hkd))?$/i,
  sector: /^(sector|industry|theme)$/i,
};

const ETF_KEYWORDS_REGEX = /\b(etf|ietf|bees|\w+bees|exchange\s*traded\s*fund|gold\s*etf|silver\s*etf|nifty\s*bees|junior\s*bees|liquid\s*bees|mon100|mom100|mafang|cpse\s*etf|bharat\s*22|navi\s*nifty|kotak\s*nv20|uti\s*nifty|hangseng\s*bees|it\s*bees|bank\s*bees|infra\s*bees|psubank\s*bees|ebbetf\w*)\b|(goldbees|goldietf|goldcase|goldshare|setfgold|gold1|goldetf|egold|qgoldhalf|ivzingold|licmfgold|licnfgold|idbigold|relgold|axisgold|hdfcgold|icicigold|sbigold|kotakgold|tatagold|utigold|miraegold|quangold|bslgoldetf|silverbees|silverietf|silvercase|silver1|silvretf|axissilver|axisilver|hdfcsilver|icicisilv|sbisilver|kotaksilv|tatsilv|utisilver|dspsilver|miraesilver)/i;
const SGB_REGEX = /\b(sovereign\s*gold\s*bond|sgb\s*\d*|sgb[a-z0-9]*)\b/i;
const REIT_REGEX = /\b(reit|invit|embassy\s*office|mindspace|brookfield\s*india|powergrid\s*invit|nexus\s*select)\b/i;

/**
 * Categorizes an equity/ETF holding into specific AssetType & SubType (Stock, Gold ETF, Silver ETF, Index ETF, etc.)
 */
export function classifyEquitySubType(name: string, symbol?: string): { assetType: 'stocks' | 'gold' | 'real_estate'; subType: string; isEtf: boolean } {
  const combined = `${name} ${symbol || ''}`.toLowerCase();

  if (SGB_REGEX.test(combined)) {
    return { assetType: 'gold', subType: 'Sovereign Gold Bond (SGB)', isEtf: true };
  }
  if (REIT_REGEX.test(combined)) {
    return { assetType: 'real_estate', subType: 'Real Estate & REITs', isEtf: false };
  }
  const hasGoldman = /\b(goldman|golden)\b/i.test(combined);
  const hasExplicitGoldEtf = /\b(gold\s*etf|gold\s*bees)\b/i.test(combined);
  if (hasExplicitGoldEtf || (/gold/i.test(combined) && !hasGoldman)) {
    return { assetType: 'gold', subType: 'Gold ETF', isEtf: true };
  }
  if (/silver|silve|silv/i.test(combined)) {
    return { assetType: 'gold', subType: 'Silver ETF', isEtf: true };
  }
  if (ETF_KEYWORDS_REGEX.test(combined) || /[a-z0-9]+amc\s*[-–—]/i.test(combined) || isEtfOrSgbName(combined)) {
    return { assetType: 'stocks', subType: 'Index ETF', isEtf: true };
  }

  return { assetType: 'stocks', subType: 'Stock / Equity', isEtf: false };
}

/**
 * Normalizes trading symbol to exchange format (e.g. TCS.NS, 500325.BO, AAPL, SAP.DE, 7203.T)
 */
export function formatStockTicker(
  symbol?: string,
  bseCode?: string,
  isin?: string,
  isInternational?: boolean
): string | undefined {
  if (symbol && !/^\d+$/.test(symbol)) {
    const cleanSym = symbol.toUpperCase().replace(/\s+/g, '');
    if (cleanSym.includes('.')) return cleanSym;
    if (isin && isin.toUpperCase().startsWith('IN')) return `${cleanSym}.NS`;
    const hasNonIndianIsin = Boolean(isin && !isin.toUpperCase().startsWith('IN'));
    if (isInternational || hasNonIndianIsin) return cleanSym;
    return `${cleanSym}.NS`;
  }
  if (bseCode && /^\d{5,6}$/.test(bseCode)) {
    return `${bseCode}.BO`;
  }
  if (symbol && /^\d+$/.test(symbol) && isInternational) {
    return symbol.toUpperCase();
  }
  return undefined;
}

function detectCurrencyFromRowText(text: string): string | undefined {
  if (!text) return undefined;
  if (/[₹]|(\bINR\b)/i.test(text)) return 'INR';
  if (/[$]|(\bUSD\b)/i.test(text)) return 'USD';
  if (/[€]|(\bEUR\b)/i.test(text)) return 'EUR';
  if (/[£]|(\bGBP\b)/i.test(text)) return 'GBP';
  if (/(\bSGD\b)/i.test(text)) return 'SGD';
  if (/(\bCAD\b)/i.test(text)) return 'CAD';
  if (/(\bAUD\b)/i.test(text)) return 'AUD';
  if (/(\bHKD\b)/i.test(text)) return 'HKD';
  if (/[¥]|(\bJPY\b)/i.test(text)) return 'JPY';
  if (/(\bAED\b)/i.test(text)) return 'AED';
  return undefined;
}

// ─────────────────────────────────────────────────────────
// Part A: Grid / Spreadsheet / Table Stock Extractor
// ─────────────────────────────────────────────────────────

export function extractStocksFromGrid(
  rawGrid: RawFileContent,
  options?: { brokerHint?: string }
): ParsedHolding[] {
  const holdings: ParsedHolding[] = [];
  const seenKeys = new Set<string>();

  for (const sheet of rawGrid.sheets) {
    const matrix = sheet.rows;
    if (!matrix || matrix.length < 2) continue;

    // Scan all rows in the sheet so multi-section sheets (e.g. Stocks + ETFs + Gold/Silver ETFs) are never cut off
    for (let r = 0; r < matrix.length - 1; r++) {
      const row = matrix[r];
      if (!row || row.length < 2) continue;

      const normCells = row.map((c) =>
        String(c ?? '')
          .toLowerCase()
          .replace(/[\r\n\t]+/g, ' ')
          .replace(/[._\-–—/\\()[\]₹$€£¥]/g, ' ')
          .replace(/\b(inr|rs|usd|eur|gbp|cad|aud|sgd|jpy|hkd|nse|bse|nasdaq|nyse|lse|cr|crore|lakhs?)\b/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      );

      // Check if this row looks like a stock/equity table header
      let nameCol = -1;
      let descNameCol = -1;
      let isinCol = -1;
      let qtyCol = -1;
      let buyPriceCol = -1;
      let curPriceCol = -1;
      let invValCol = -1;
      let curValCol = -1;
      let pnlCol = -1;
      let sectorCol = -1;
      let symbolCol = -1;

      normCells.forEach((c, idx) => {
        if (!c) return;
        const isSymHeader = /^(ticker|trading\s*symbol|symbol|etf\s*symbol|scrip\s*code)$/i.test(c);
        if (isSymHeader && symbolCol === -1) symbolCol = idx;
        if (STOCK_HEADER_PATTERNS.name.test(c)) {
          if (nameCol === -1) nameCol = idx;
          if (!isSymHeader && descNameCol === -1) descNameCol = idx;
        }
        if (STOCK_HEADER_PATTERNS.isin.test(c) && isinCol === -1) isinCol = idx;
        if (STOCK_HEADER_PATTERNS.qty.test(c) && qtyCol === -1) qtyCol = idx;
        if (STOCK_HEADER_PATTERNS.buyPrice.test(c) && buyPriceCol === -1) buyPriceCol = idx;
        if (STOCK_HEADER_PATTERNS.curPrice.test(c) && curPriceCol === -1) curPriceCol = idx;
        if (STOCK_HEADER_PATTERNS.invested.test(c) && invValCol === -1) invValCol = idx;
        if (STOCK_HEADER_PATTERNS.currentVal.test(c) && curValCol === -1) curValCol = idx;
        if (STOCK_HEADER_PATTERNS.pnl.test(c) && pnlCol === -1) pnlCol = idx;
        if (STOCK_HEADER_PATTERNS.sector.test(c) && sectorCol === -1) sectorCol = idx;
      });
      if (descNameCol !== -1) nameCol = descNameCol;

      // Must identify at least security name and at least one financial column (quantity, price, or value)
      const hasFinancialCol = qtyCol !== -1 || buyPriceCol !== -1 || curPriceCol !== -1 || invValCol !== -1 || curValCol !== -1;
      if (nameCol === -1 || !hasFinancialCol) continue;

      const headerCurrency = detectCurrencyFromRowText(row.map((c) => String(c ?? '')).join(' '));
      const isIntlBroker = Boolean(options?.brokerHint && /\b(vested|indmoney\s*us|ibkr|interactive\s*brokers|schwab|robinhood|fidelity|etrade|trading\s*212|webull)\b/i.test(options.brokerHint));

      let lastDataRow = r;
      // Extract rows following this header
      for (let dr = r + 1; dr < matrix.length; dr++) {
        lastDataRow = dr;
        const dRow = matrix[dr];
        if (!dRow || dRow.length === 0) continue;

        const rawSymbol = symbolCol !== -1 ? String(dRow[symbolCol] ?? '').trim().toUpperCase() : undefined;
        const rawName = String(dRow[nameCol] ?? '').trim() || rawSymbol || '';
        if (!rawName) continue;

        // Skip metadata / summary / footer rows
        if (/^(total|sub\s*total|grand\s*total|summary|disclaimer|net\s*worth|portfolio\s*total|page\s+\d)/i.test(rawName)) {
          lastDataRow = dr;
          break;
        }
        if (isPersonalInfo(rawName)) continue;
        if (isNonHoldingNoise(rawName)) continue;
        if (!isValidHoldingName(rawName)) continue;

        const rawIsinCell = isinCol !== -1 ? String(dRow[isinCol] ?? '').trim().toUpperCase() : '';
        const rowTextCombined = dRow.map((c) => String(c ?? '')).join(' ');
        const extractedIsin = extractValidIsin(rawIsinCell) || extractValidIsin(rowTextCombined);

        const { assetType, subType, isEtf } = classifyEquitySubType(rawName, rawSymbol);

        // Only skip explicit Mutual Fund scheme rows inside a Stocks/Demat table (never skip ETFs, SGBs, or AMC-prefixed exchange tickers like AXISAMC-GOLDAXIS)
        const isExplicitMfScheme = /\b(direct\s*growth|regular\s*growth|direct\s*plan|regular\s*plan|idcw|folio\s*no)\b/i.test(rawName);
        if (isExplicitMfScheme && !isEtf) {
          continue;
        }
        // Skip non-equity assets (FD/PPF/EPF/NPS/Crypto): they belong to Flow 3
        if (/\b(fixed\s*deposit|recurring\s*deposit|\bfd\b|\brd\b|ppf|epf|epfo|nps|vpf|ssy|btc|eth|usdt|usdc|solana|bitcoin|ethereum|crypto)\b/i.test(rawName)) {
          continue;
        }

        // Only defer INF... rows to Flow 2 if they are explicitly Mutual Fund schemes (not ETFs or Demat-listed holdings)
        if (extractedIsin && extractedIsin.startsWith('INF') && isExplicitMfScheme && !isEtf) continue;
        const units = qtyCol !== -1 ? parseCleanNumber(dRow[qtyCol]) : undefined;
        let buyPrice = buyPriceCol !== -1 ? parseCleanNumber(dRow[buyPriceCol]) : undefined;
        let curPrice = curPriceCol !== -1 ? parseCleanNumber(dRow[curPriceCol]) : undefined;
        let invested = invValCol !== -1 ? parseCleanNumber(dRow[invValCol]) : 0;
        let current = curValCol !== -1 ? parseCleanNumber(dRow[curValCol]) : 0;
        const pnl = pnlCol !== -1 ? parseCleanNumber(dRow[pnlCol]) : undefined;
        const rawSector = sectorCol !== -1 ? String(dRow[sectorCol] ?? '').trim() : undefined;

        // Mathematical derivation of missing numbers
        if (invested === 0 && units && units > 0 && buyPrice && buyPrice > 0) {
          invested = cleanCurrency(units * buyPrice);
        }
        if (current === 0 && units && units > 0 && curPrice && curPrice > 0) {
          current = cleanCurrency(units * curPrice);
        }
        if (invested === 0 && current > 0) {
          invested = pnl !== undefined ? cleanCurrency(current - pnl) : current;
        }
        if (current === 0 && invested > 0) {
          current = pnl !== undefined ? cleanCurrency(invested + pnl) : invested;
        }

        if ((!buyPrice || buyPrice <= 0) && units && units > 0 && invested > 0) {
          buyPrice = cleanNavPrice(invested / units, false);
        }
        if ((!curPrice || curPrice <= 0) && units && units > 0 && current > 0) {
          curPrice = cleanNavPrice(current / units, false);
        }

        // Verify holding has valid value or positive quantity
        if (invested <= 0 && current <= 0 && (!units || units <= 0)) continue;

        const rowCurrency = headerCurrency || detectCurrencyFromRowText(rowTextCombined);
        const isIntlHolding = Boolean(
          isIntlBroker ||
          (rowCurrency && rowCurrency !== 'INR') ||
          (extractedIsin && !extractedIsin.toUpperCase().startsWith('IN'))
        );

        const amcStrippedName = rawName.replace(/^[A-Z0-9]+AMC\s*[-–—]\s*/i, '').trim();
        const candidateSym = rawSymbol || (extractCleanStockTicker(amcStrippedName).length <= 12 ? extractCleanStockTicker(amcStrippedName) : undefined);
        const resolvedTicker = formatStockTicker(candidateSym, undefined, extractedIsin, isIntlHolding);
        const detectedSector = rawSector || detectStockSector(rawName, resolvedTicker);
        const cleanName = rawName.replace(/\s+/g, ' ').trim();

        // Deduplication key: never collapse distinct holdings on heuristic fallback tickers
        const dedupeKey = extractedIsin
          ? `isin_${extractedIsin}`
          : rawSymbol
          ? `sym_${rawSymbol}`
          : `name_${cleanName.toLowerCase()}`;

        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const holdingObj: ParsedHolding = {
          id: `stock_${sheet.sheetName}_${dr}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          name: cleanName,
          assetType,
          subType,
          sector: detectedSector || undefined,
          broker: options?.brokerHint || detectBrokerFromFile(rawGrid.fileName, rawGrid) || undefined,
          isin: extractedIsin || undefined,
          ticker: resolvedTicker,
          currency: rowCurrency,
          investedAmount: cleanCurrency(Math.max(0, invested)),
          currentValue: cleanCurrency(Math.max(0, current)),
          returns: cleanCurrency(current - invested),
          units: cleanUnits(units),
          buyPrice: buyPrice && buyPrice > 0 ? cleanNavPrice(buyPrice, false) : undefined,
          currentPrice: curPrice && curPrice > 0 ? cleanNavPrice(curPrice, false) : undefined,
          statementPrice: curPrice && curPrice > 0 ? cleanNavPrice(curPrice, false) : undefined,
          statementValue: cleanCurrency(Math.max(0, current)),
          selected: true,
          isValid: true,
          resolutionStatus: extractedIsin ? 'MATCHED_BY_ISIN' : resolvedTicker ? 'MATCHED_BY_SYMBOL' : 'EXACT',
          marketProvider: 'YAHOO_FINANCE',
          marketIdentifier: resolvedTicker || extractedIsin || cleanName,
          sourceSheet: sheet.sheetName,
          sourceRowIndex: dr,
        };

        const val = validateHoldingRow(holdingObj);
        holdingObj.isValid = val.isValid;
        if (val.requiresReview) holdingObj.requiresReview = true;
        if (val.warnings.length > 0) holdingObj.reviewReasons = val.warnings;

        holdings.push(holdingObj);
      }

      r = Math.max(r, lastDataRow);
    }
  }

  return holdings;
}

// ─────────────────────────────────────────────────────────
// Part B: Coordinate-Aware PDF Table Extractor for Stocks & ETFs
// ─────────────────────────────────────────────────────────

export function extractStocksFromPdfItems(
  items: PdfToken[],
  brokerHint?: string
): ParsedHolding[] {
  if (!items || items.length === 0) return [];

  // Group items by line: Y coordinate grouped with 3px tolerance
  const lineMap = new Map<string, PdfToken[]>();
  for (const it of items) {
    const text = String(it.text || '').trim();
    if (!text) continue;
    const roundedY = Math.round(it.y / 3) * 3;
    const key = `${it.page}_${roundedY}`;
    if (!lineMap.has(key)) lineMap.set(key, []);
    lineMap.get(key)!.push({ ...it, text });
  }

  // Sort lines top to bottom
  const sortedLineEntries = Array.from(lineMap.entries()).sort((a, b) => {
    const [pageA, yA] = a[0].split('_').map(Number);
    const [pageB, yB] = b[0].split('_').map(Number);
    if (pageA !== pageB) return pageA - pageB;
    return yB - yA; // top down
  });

  const holdings: ParsedHolding[] = [];
  const seenKeys = new Set<string>();

  // Scan lines to locate stock table header
  for (let li = 0; li < sortedLineEntries.length; li++) {
    const tokens = sortedLineEntries[li][1].sort((a, b) => a.x - b.x);
    const lineText = tokens.map((t) => t.text).join(' ').toLowerCase();

    // Look for stock/ETF/demat table indicators (broadened for CDSL/NSDL/Groww/Zerodha/Angel/ICICI)
    const isStockHeader =
      /\b(symbol|tradingsymbol|ticker|instrument|scrip|company|stock|security|particulars|description|etf|holding|name)\b/i.test(lineText) &&
      (/\b(qty|quantity|shares|units|balance)\b/i.test(lineText) || /\b(ltp|cmp|current\s*price|avg\s*price|buy\s*price|market\s*price|market\s*value|current\s*value)\b/i.test(lineText)) &&
      !/\b(folio\s*no|amfi)\b/i.test(lineText);

    if (!isStockHeader) continue;

    // Merge horizontally adjacent header tokens into logical column headers (tight 8px gap so adjacent columns don't merge)
    const mergedHeaders: { text: string; xStart: number; xEnd: number }[] = [];
    for (const tok of tokens) {
      const prev = mergedHeaders[mergedHeaders.length - 1];
      const gap = prev ? tok.x - prev.xEnd : 999;
      if (prev && gap < 8) {
        prev.text = `${prev.text} ${tok.text}`;
        prev.xEnd = tok.x + (tok.width || tok.text.length * 5);
      } else {
        mergedHeaders.push({
          text: tok.text,
          xStart: tok.x,
          xEnd: tok.x + (tok.width || tok.text.length * 5),
        });
      }
    }

    // Detect column intervals [xStart, xEnd] from merged header labels
    const colBounds: { name: string; xStart: number; xEnd: number; type: string }[] = [];
    mergedHeaders.forEach((hdr, idx) => {
      const tNorm = hdr.text
        .toLowerCase()
        .replace(/[._\-–—/\\()[\]₹$]/g, ' ')
        .replace(/\b(inr|rs|nse|bse|cr)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      let cType = 'unknown';
      if (/^(ticker|trading\s*symbol|symbol|etf\s*symbol)$/i.test(tNorm) && mergedHeaders.some((m, mi) => mi !== idx && /company|security|description|name/i.test(m.text))) {
        cType = 'symbol';
      } else if (STOCK_HEADER_PATTERNS.name.test(tNorm)) cType = 'name';
      else if (STOCK_HEADER_PATTERNS.isin.test(tNorm)) cType = 'isin';
      else if (STOCK_HEADER_PATTERNS.qty.test(tNorm)) cType = 'qty';
      else if (STOCK_HEADER_PATTERNS.buyPrice.test(tNorm)) cType = 'buyPrice';
      else if (STOCK_HEADER_PATTERNS.curPrice.test(tNorm)) cType = 'curPrice';
      else if (STOCK_HEADER_PATTERNS.invested.test(tNorm)) cType = 'invested';
      else if (STOCK_HEADER_PATTERNS.currentVal.test(tNorm)) cType = 'currentVal';
      else if (STOCK_HEADER_PATTERNS.pnl.test(tNorm)) cType = 'pnl';

      const nextHdr = mergedHeaders[idx + 1];
      const xEnd = nextHdr ? (hdr.xEnd + nextHdr.xStart) / 2 : hdr.xStart + 300;
      const xStart = idx === 0 ? 0 : (mergedHeaders[idx - 1].xEnd + hdr.xStart) / 2;
      colBounds.push({ name: hdr.text, xStart, xEnd, type: cType });
    });

    let lastDataIndex = li;
    let pendingWrappedName = '';
    const firstNumericFromTokens = (arr?: string[]) => {
      if (!arr) return 0;
      for (const s of arr) {
        const n = parseCleanNumber(s);
        if (n > 0) return n;
      }
      return 0;
    };

    // Parse data lines under this header
    for (let di = li + 1; di < sortedLineEntries.length; di++) {
      lastDataIndex = di;
      const dataTokens = sortedLineEntries[di][1].sort((a, b) => a.x - b.x);
      const dataLineText = dataTokens.map((t) => t.text).join(' ');

      if (/^(total|sub\s*total|grand\s*total|summary|disclaimer|portfolio\s*total)/i.test(dataLineText)) break;
      if (isPersonalInfo(dataLineText)) continue;

      // Check if this line is another table header (e.g. repeated header on next page or new table)
      const isNextHeader =
        /\b(symbol|tradingsymbol|instrument|scrip|company|stock)\b/i.test(dataLineText) &&
        (/\b(qty|quantity|shares)\b/i.test(dataLineText) || /\b(ltp|cmp|current\s*price|avg\s*price|buy\s*price)\b/i.test(dataLineText)) &&
        !/\b(folio|folio\s*no|amfi)\b/i.test(dataLineText);

      if (isNextHeader) {
        lastDataIndex = di - 1;
        break;
      }

      // Group tokens into columns based on X coordinate
      const cellsByType: Record<string, string[]> = {};
      dataTokens.forEach((dt) => {
        // Find best column bound
        let matchedCol = colBounds.find((cb) => dt.x >= cb.xStart && dt.x < cb.xEnd);
        if (!matchedCol && colBounds.length > 0) {
          // Fallback to closest column
          matchedCol = colBounds.reduce((prev, curr) =>
            Math.abs(curr.xStart - dt.x) < Math.abs(prev.xStart - dt.x) ? curr : prev
          );
        }
        if (matchedCol) {
          if (!cellsByType[matchedCol.type]) cellsByType[matchedCol.type] = [];
          cellsByType[matchedCol.type].push(dt.text);
        }
      });

      const rawSymbol = (cellsByType['symbol'] || []).join(' ').trim().toUpperCase() || undefined;
      const lineRawName = (cellsByType['name'] || []).join(' ').trim() || rawSymbol || '';
      const units = firstNumericFromTokens(cellsByType['qty']);
      let buyPrice = firstNumericFromTokens(cellsByType['buyPrice']);
      let curPrice = firstNumericFromTokens(cellsByType['curPrice']);
      let invested = firstNumericFromTokens(cellsByType['invested']);
      let current = firstNumericFromTokens(cellsByType['currentVal']);

      // Buffer wrapped 2-line PDF security names (when a line has name text and zero numeric values)
      if (lineRawName && units === 0 && buyPrice === 0 && curPrice === 0 && invested === 0 && current === 0 && !/\d{4,}/.test(dataLineText)) {
        pendingWrappedName = pendingWrappedName ? `${pendingWrappedName} ${lineRawName}` : lineRawName;
        continue;
      }

      const rawName = pendingWrappedName ? `${pendingWrappedName} ${lineRawName}`.trim() : lineRawName;
      pendingWrappedName = '';
      if (!rawName || isNonHoldingNoise(rawName) || !isValidHoldingName(rawName)) continue;

      const isinText = (cellsByType['isin'] || []).join('');
      const extractedIsin = extractValidIsin(isinText) || extractValidIsin(dataLineText);
      const { assetType, subType, isEtf } = classifyEquitySubType(rawName, rawSymbol);
      if (/\b(direct\s*growth|regular\s*growth|direct\s*plan|mutual\s*fund)\b/i.test(rawName) && !isEtf) continue;
      if (extractedIsin && extractedIsin.startsWith('INF') && !isEtf) continue; // Only skip non-ETF mutual funds

      // If coordinate mapping missed numbers, extract from line regex
      if (invested === 0 && current === 0 && units === 0) {
        const lineNums = dataLineText.match(/[\d,]+(?:\.\d+)?/g);
        if (lineNums && lineNums.length >= 2) {
          const parsed = lineNums.map(parseCleanNumber).filter((n) => n > 0);
          if (parsed.length >= 3) {
            invested = parsed[parsed.length - 2];
            current = parsed[parsed.length - 1];
          }
        }
      }

      if (invested === 0 && units > 0 && buyPrice > 0) invested = cleanCurrency(units * buyPrice);
      if (current === 0 && units > 0 && curPrice > 0) current = cleanCurrency(units * curPrice);
      if (invested === 0 && current > 0) invested = current;
      if (current === 0 && invested > 0) current = invested;

      if ((!buyPrice || buyPrice <= 0) && units > 0 && invested > 0) buyPrice = cleanNavPrice(invested / units, false);
      if ((!curPrice || curPrice <= 0) && units > 0 && current > 0) curPrice = cleanNavPrice(current / units, false);

      if (invested <= 0 && current <= 0 && units <= 0) continue;

      const cleanName = rawName.replace(/\s+/g, ' ').trim();
      const rowCurrency = detectCurrencyFromRowText(lineText);
      const isIntlPdf = Boolean(
        (brokerHint && /\b(vested|indmoney\s*us|ibkr|interactive\s*brokers|schwab|robinhood|fidelity|etrade|trading\s*212|webull)\b/i.test(brokerHint)) ||
        (rowCurrency && rowCurrency !== 'INR') ||
        (extractedIsin && !extractedIsin.toUpperCase().startsWith('IN'))
      );
      const amcStrippedPdfName = cleanName.replace(/^[A-Z0-9]+AMC\s*[-–—]\s*/i, '').trim();
      const resolvedTicker = formatStockTicker(rawSymbol || (extractCleanStockTicker(amcStrippedPdfName).length <= 12 ? extractCleanStockTicker(amcStrippedPdfName) : undefined), undefined, extractedIsin, isIntlPdf);

      const dedupeKey = extractedIsin ? `isin_${extractedIsin}` : `name_${cleanName.toLowerCase()}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const holdingObj: ParsedHolding = {
        id: `pdf_stock_${di}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        name: cleanName,
        assetType,
        subType,
        sector: detectStockSector(cleanName, resolvedTicker) || undefined,
        broker: brokerHint || undefined,
        isin: extractedIsin || undefined,
        ticker: resolvedTicker,
        currency: rowCurrency,
        investedAmount: cleanCurrency(Math.max(0, invested)),
        currentValue: cleanCurrency(Math.max(0, current)),
        returns: cleanCurrency(current - invested),
        units: cleanUnits(units),
        buyPrice: buyPrice && buyPrice > 0 ? cleanNavPrice(buyPrice, false) : undefined,
        currentPrice: curPrice && curPrice > 0 ? cleanNavPrice(curPrice, false) : undefined,
        statementPrice: curPrice && curPrice > 0 ? cleanNavPrice(curPrice, false) : undefined,
        statementValue: cleanCurrency(Math.max(0, current)),
        selected: true,
        isValid: true,
        resolutionStatus: extractedIsin ? 'MATCHED_BY_ISIN' : resolvedTicker ? 'MATCHED_BY_SYMBOL' : 'EXACT',
        marketProvider: 'YAHOO_FINANCE',
        marketIdentifier: resolvedTicker || extractedIsin || cleanName,
      };

      const val = validateHoldingRow(holdingObj);
      holdingObj.isValid = val.isValid;
      if (val.requiresReview) holdingObj.requiresReview = true;
      if (val.warnings.length > 0) holdingObj.reviewReasons = val.warnings;

      holdings.push(holdingObj);
    }

    li = Math.max(li, lastDataIndex);
  }

  return holdings;
}
