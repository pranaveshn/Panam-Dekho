/**
 * Panam Dekho — Backend Flow 3: Dynamic Multi-Asset & Other Investments Extraction Engine
 *
 * Dynamically extracts all non-Indian-equity / non-MF investment classes from any Excel, CSV, or PDF:
 * - Cryptocurrency (any exchange/wallet CSV or table)
 * - Fixed Deposits, Recurring Deposits, Corporate Bonds, NCDs, T-Bills, G-Secs
 * - Retirement & Provident Funds (PPF, EPF / UAN, NPS / PRAN, SSY, VPF)
 * - US & Global Equities (any foreign broker / USD table)
 * - Digital Gold / Silver, Commodities, Real Estate, or any custom Asset column
 *
 * Zero hardcoded allowlists that drop unknown assets: every valid financial row is preserved.
 */

import {
  ParsedHolding,
  RawFileContent,
  cleanCurrency,
  cleanUnits,
  parseCleanNumber,
  isNonHoldingNoise,
  isValidHoldingName,
  isPersonalInfo,
} from './investmentParser';
import { detectDetailedAssetType } from './liveMarketService';
import { validateHoldingRow } from './importValidator';
import { detectBrokerFromFile } from './brokerDirectory';
import { AssetType } from '../types';

const HEADER_PATTERNS = {
  name: /^(coin|token|asset|asset\s*name|crypto|cryptocurrency|currency|symbol|pair|market|fd\s*no|account\s*no|deposit\s*no|bond|bond\s*name|ncd|issuer|security|scheme|bank|institution|particulars|description|name|holding)$/i,
  type: /^(type|asset\s*type|category|asset\s*class|instrument\s*type|sub\s*type|class)$/i,
  qty: /^(qty|quantity|balance|available|total\s*qty|units|holding|coins|shares)$/i,
  buyPrice: /^(avg\s*buy|buy\s*price|avg\s*price|cost\s*price|entry\s*price|purchase\s*price|avg\s*cost)$/i,
  curPrice: /^(ltp|cmp|current\s*price|market\s*price|price|rate|last\s*price|nav)$/i,
  invested: /^(principal|deposit\s*amount|invested|invested\s*amount|invested\s*val\w*|total\s*cost|cost|buy\s*value|face\s*value|amount\s*invested|total\s*contribution)$/i,
  currentVal: /^(maturity\s*value|maturity\s*amount|current\s*value|current\s*val\w*|market\s*value|market\s*val\w*|present\s*value|corpus\s*value|closing\s*balance|balance|value|valuation|total\s*value|inr\s*value|usd\s*value)$/i,
  rate: /^(interest\s*rate|roi|coupon|coupon\s*rate|yield|ytm|xirr)$/i,
  maturityDate: /^(maturity\s*date|due\s*date|end\s*date)$/i,
};

function normalizeCell(cell: string | number | undefined): string {
  return String(cell ?? '')
    .toLowerCase()
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[._\-–—/\\()[\]₹$]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function mapExplicitAssetType(rawTypeStr: string): { assetType: AssetType; subType: string } | null {
  const t = rawTypeStr.trim().toLowerCase();
  if (!t) return null;
  if (/\b(mutual\s*fund|mf|elss|sip|index\s*fund|debt\s*fund|hybrid\s*fund)\b/i.test(t)) {
    return { assetType: 'mutual_fund', subType: rawTypeStr.trim() };
  }
  if (/\b(crypto|bitcoin|coin|token|web3|digital\s*asset)\b/i.test(t)) {
    return { assetType: 'crypto', subType: 'Cryptocurrency' };
  }
  if (/\b(fd|rd|fixed\s*deposit|recurring\s*deposit|bond|ncd|debenture|t-?bill|g-?sec|fixed\s*income)\b/i.test(t)) {
    return { assetType: 'fd_rd', subType: rawTypeStr.trim() };
  }
  if (/\b(ppf|epf|epfo|nps|ssy|vpf|provident|pension|retirement)\b/i.test(t)) {
    return { assetType: 'ppf_epf', subType: rawTypeStr.trim() };
  }
  if (/\b(gold|silver|sgb|bullion|commodity)\b/i.test(t)) {
    return { assetType: 'gold', subType: rawTypeStr.trim() };
  }
  if (/\b(real\s*estate|property|reit|invit|land|flat)\b/i.test(t)) {
    return { assetType: 'real_estate', subType: rawTypeStr.trim() };
  }
  if (/\b(stock|equity|share|etf|us\s*stock|global\s*stock)\b/i.test(t)) {
    return { assetType: 'stocks', subType: rawTypeStr.trim() };
  }
  return { assetType: 'other', subType: rawTypeStr.trim() };
}

function inferAssetTypeDynamically(
  name: string,
  explicitTypeColValue: string,
  tableHeaderContext: string,
  brokerHint?: string
): { assetType: AssetType; subType: string } {
  // 1. Respect explicit Type/Category column from the user's file first
  if (explicitTypeColValue) {
    const mapped = mapExplicitAssetType(explicitTypeColValue);
    if (mapped) return mapped;
  }

  // 2. Use Panam Dekho's detailed asset detector
  const detailed = detectDetailedAssetType(name, undefined, undefined, tableHeaderContext);
  if (detailed.assetType !== 'other') {
    return { assetType: detailed.assetType, subType: detailed.subType || detailed.assetType };
  }

  // 3. Infer from table header / broker context
  const ctx = `${tableHeaderContext} ${brokerHint || ''}`.toLowerCase();
  if (/\b(coin|token|crypto|coindcx|coinswitch|wazirx|binance)\b/i.test(ctx)) {
    return { assetType: 'crypto', subType: 'Cryptocurrency' };
  }
  if (/\b(coupon|maturity|principal|fd|rd|bond|ncd|wint|goldenpi|jiraaf)\b/i.test(ctx)) {
    return { assetType: 'fd_rd', subType: 'Fixed Deposit / Bond' };
  }
  if (/\b(epf|epfo|ppf|nps|uan|pran|provident|pension)\b/i.test(ctx)) {
    return { assetType: 'ppf_epf', subType: 'Retirement & Provident' };
  }
  if (/\b(usd|nasdaq|nyse|vested|interactive\s*brokers|ibkr)\b/i.test(ctx)) {
    return { assetType: 'stocks', subType: 'US / Global Stock' };
  }

  // 4. Never drop: fallback to 'other' so user can review/reclassify in the table
  return { assetType: 'other', subType: 'Other Asset' };
}

/**
 * Dynamically extracts all other investment rows from any spreadsheet/CSV/table grid.
 */
export function extractOtherAssetsFromGrid(
  rawGrid: RawFileContent,
  options?: { brokerHint?: string }
): ParsedHolding[] {
  const holdings: ParsedHolding[] = [];
  const seenKeys = new Set<string>();
  const detectedBroker = options?.brokerHint || detectBrokerFromFile(rawGrid.fileName, rawGrid) || undefined;

  for (const sheet of rawGrid.sheets) {
    const matrix = sheet.rows;
    if (!matrix || matrix.length < 2) continue;

    const maxHeaderScan = Math.min(matrix.length, 60);
    for (let r = 0; r < maxHeaderScan; r++) {
      const row = matrix[r];
      if (!row || row.length < 2) continue;
      const normCells = row.map(normalizeCell);
      const tableHeaderContext = normCells.join(' ');

      let nameCol = -1;
      let typeCol = -1;
      let qtyCol = -1;
      let buyCol = -1;
      let curCol = -1;
      let invCol = -1;
      let valCol = -1;
      let rateCol = -1;
      let matDateCol = -1;

      for (let c = 0; c < normCells.length; c++) {
        const cell = normCells[c];
        if (!cell) continue;
        if (nameCol === -1 && HEADER_PATTERNS.name.test(cell)) nameCol = c;
        else if (typeCol === -1 && HEADER_PATTERNS.type.test(cell)) typeCol = c;
        else if (qtyCol === -1 && HEADER_PATTERNS.qty.test(cell)) qtyCol = c;
        else if (buyCol === -1 && HEADER_PATTERNS.buyPrice.test(cell)) buyCol = c;
        else if (curCol === -1 && HEADER_PATTERNS.curPrice.test(cell)) curCol = c;
        else if (invCol === -1 && HEADER_PATTERNS.invested.test(cell)) invCol = c;
        else if (valCol === -1 && HEADER_PATTERNS.currentVal.test(cell)) valCol = c;
        else if (rateCol === -1 && HEADER_PATTERNS.rate.test(cell)) rateCol = c;
        else if (matDateCol === -1 && HEADER_PATTERNS.maturityDate.test(cell)) matDateCol = c;
      }

      if (nameCol === -1 || (invCol === -1 && valCol === -1 && qtyCol === -1)) continue;

      let emptyStreak = 0;
      let dr = r + 1;
      for (; dr < matrix.length; dr++) {
        const dRow = matrix[dr];
        if (!dRow || dRow.every((c) => String(c ?? '').trim() === '')) {
          emptyStreak++;
          if (emptyStreak >= 5) break;
          continue;
        }
        emptyStreak = 0;

        const rawName = String(dRow[nameCol] ?? '').trim();
        if (!rawName || rawName.length < 2) continue;
        if (isPersonalInfo(rawName) || isNonHoldingNoise(rawName) || !isValidHoldingName(rawName)) continue;
        if (/^(total|grand\s*total|sub\s*total|summary)\b/i.test(rawName)) break;

        const explicitType = typeCol !== -1 ? String(dRow[typeCol] ?? '').trim() : '';
        const classified = inferAssetTypeDynamically(rawName, explicitType, tableHeaderContext, detectedBroker);

        const units = qtyCol !== -1 ? cleanUnits(parseCleanNumber(dRow[qtyCol])) : undefined;
        const buyPrice = buyCol !== -1 ? parseCleanNumber(dRow[buyCol]) : 0;
        const curPrice = curCol !== -1 ? parseCleanNumber(dRow[curCol]) : 0;
        let invested = invCol !== -1 ? cleanCurrency(parseCleanNumber(dRow[invCol])) : 0;
        let currentVal = valCol !== -1 ? cleanCurrency(parseCleanNumber(dRow[valCol])) : 0;

        if (invested <= 0 && units && buyPrice > 0) invested = cleanCurrency(units * buyPrice);
        if (currentVal <= 0 && units && curPrice > 0) currentVal = cleanCurrency(units * curPrice);
        if (currentVal <= 0 && invested > 0) currentVal = invested;
        if (invested <= 0 && currentVal > 0) invested = currentVal;

        if (invested <= 0 && currentVal <= 0 && (!units || units <= 0)) continue;

        const key = `${classified.assetType}_${rawName.toLowerCase()}_${sheet.sheetName}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const rateStr = rateCol !== -1 ? String(dRow[rateCol] ?? '').trim() : '';
        const matDateStr = matDateCol !== -1 ? String(dRow[matDateCol] ?? '').trim() : '';
        const notesParts: string[] = [];
        if (rateStr) notesParts.push(`Rate: ${rateStr}`);
        if (matDateStr) notesParts.push(`Maturity: ${matDateStr}`);

        const ticker =
          classified.assetType === 'crypto'
            ? rawName.toUpperCase().split(/[\s/\-_]+/)[0]
            : classified.subType === 'US / Global Stock' && /^[A-Z]{1,6}(\.[A-Z]{1,2})?$/i.test(rawName)
            ? rawName.toUpperCase()
            : undefined;

        const holding: ParsedHolding = {
          id: `imp_other_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          name: rawName,
          assetType: classified.assetType,
          subType: classified.subType,
          broker: detectedBroker,
          investedAmount: invested,
          currentValue: currentVal,
          returns: cleanCurrency(currentVal - invested),
          units,
          buyPrice: buyPrice > 0 ? buyPrice : undefined,
          currentPrice: curPrice > 0 ? curPrice : undefined,
          ticker,
          notes: notesParts.join(' | ') || undefined,
          selected: true,
          isValid: true,
          sourceSheet: sheet.sheetName,
          sourceRowIndex: dr,
          marketProvider: 'IMPORTED',
        };

        const validation = validateHoldingRow(holding);
        holding.isValid = validation.isValid;
        holding.requiresReview = validation.requiresReview;
        holding.reviewReasons = [...validation.errors, ...validation.warnings];
        holdings.push(holding);
      }

      r = Math.max(r, dr);
    }
  }

  return holdings;
}

/**
 * Dynamically extracts key-value balance statements (EPFO, NPS, PPF, FD receipts) from PDF text lines.
 */
export function extractOtherAssetsFromLines(
  lines: string[],
  brokerHint?: string
): ParsedHolding[] {
  const holdings: ParsedHolding[] = [];
  const fullText = lines.join('\n');

  const rules: Array<{
    detect: RegExp;
    name: string;
    assetType: AssetType;
    subType: string;
    valRegex: RegExp;
    invRegex?: RegExp;
  }> = [
    {
      detect: /\b(employees.?\s*provident\s*fund|epfo|member\s*passbook)\b/i,
      name: 'EPF Account Balance',
      assetType: 'ppf_epf',
      subType: 'EPF / Provident',
      valRegex: /(?:closing\s*balance|total\s*balance|net\s*balance)\s*[:\-₹\s]*([\d,]+(?:\.\d+)?)/i,
    },
    {
      detect: /\b(national\s*pension\s*system|\bnps\b|\bpran\b)\b/i,
      name: 'NPS Tier-I Account',
      assetType: 'ppf_epf',
      subType: 'NPS',
      valRegex: /(?:total\s*value|corpus\s*value|closing\s*value|net\s*asset\s*value)\s*[:\-₹\s]*([\d,]+(?:\.\d+)?)/i,
      invRegex: /(?:total\s*contribution|net\s*contribution)\s*[:\-₹\s]*([\d,]+(?:\.\d+)?)/i,
    },
    {
      detect: /\b(public\s*provident\s*fund|\bppf\b)\b/i,
      name: 'PPF Account Balance',
      assetType: 'ppf_epf',
      subType: 'PPF',
      valRegex: /(?:closing\s*balance|current\s*balance|total\s*balance)\s*[:\-₹\s]*([\d,]+(?:\.\d+)?)/i,
    },
  ];

  for (const rule of rules) {
    if (!rule.detect.test(fullText)) continue;
    const valMatch = fullText.match(rule.valRegex);
    if (!valMatch) continue;
    const cur = cleanCurrency(parseCleanNumber(valMatch[1]));
    if (cur <= 0) continue;
    const invMatch = rule.invRegex ? fullText.match(rule.invRegex) : null;
    const inv = invMatch ? cleanCurrency(parseCleanNumber(invMatch[1])) : cur;

    holdings.push({
      id: `imp_line_${rule.subType.replace(/\W+/g, '_')}_${Date.now()}`,
      name: rule.name,
      assetType: rule.assetType,
      subType: rule.subType,
      broker: brokerHint || 'EPFO / NPS',
      investedAmount: inv > 0 ? inv : cur,
      currentValue: cur,
      returns: cleanCurrency(cur - (inv > 0 ? inv : cur)),
      selected: true,
      isValid: true,
      marketProvider: 'IMPORTED',
    });
  }

  return holdings;
}
