import type { Investment } from '../types';

export interface PortfolioHistoryPoint {
  month: string;
  fullDate: string;
  invested: number;
  current: number;
  returns: number;
}

export type TimeframeOption = '3M' | '6M' | '1Y';

/**
 * Pure helper to build synchronous baseline trend data without ever using
 * database `createdAt` to zero out past months. Only filters out holdings
 * before their explicit `purchaseDate` (if provided).
 */
export function buildBaselineTrendData(
  investments: Investment[],
  timeframe: TimeframeOption,
  totalInvested: number,
  totalCurrentValue: number,
  now: Date = new Date()
): PortfolioHistoryPoint[] {
  const pointCount = timeframe === '3M' ? 3 : timeframe === '6M' ? 6 : 12;
  const nowMs = now.getTime();

  return Array.from({ length: pointCount }).map((_, idx) => {
    const monthsAgo = pointCount - 1 - idx;
    const monthDate = new Date(
      now.getFullYear(),
      now.getMonth() - monthsAgo + 1,
      0,
      23,
      59,
      59,
      999
    );
    const monthTimestamp = monthDate.getTime();
    const monthName = monthDate.toLocaleDateString('en-IN', { month: 'short' });
    const fullDate = monthDate.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
    const isCurrentMonth = monthsAgo === 0;

    if (isCurrentMonth) {
      const invPoint = Math.round(totalInvested);
      const curPoint = Math.round(totalCurrentValue);
      return {
        month: `${monthName} (Now)`,
        fullDate: `${fullDate} (Current)`,
        invested: invPoint,
        current: curPoint,
        returns: curPoint - invPoint,
      };
    }

    let invSum = 0;
    let curSum = 0;

    for (const inv of investments) {
      if (inv.purchaseDate && inv.purchaseDate > monthTimestamp) {
        continue;
      }
      invSum += inv.investedAmount;

      if (inv.purchaseDate && inv.purchaseDate < nowMs) {
        const progress = Math.min(
          1,
          Math.max(0, (monthTimestamp - inv.purchaseDate) / (nowMs - inv.purchaseDate))
        );
        curSum += inv.investedAmount + (inv.currentValue - inv.investedAmount) * progress;
      } else {
        curSum += inv.currentValue;
      }
    }

    const invPoint = Math.round(invSum);
    const curPoint = Math.round(curSum);

    return {
      month: monthName,
      fullDate,
      invested: invPoint,
      current: curPoint,
      returns: curPoint - invPoint,
    };
  });
}

/**
 * Slices a 12-month server-computed history series to 3M / 6M / 1Y and ensures
 * the final `(Now)` point matches the live reactive portfolio totals.
 */
export function sliceHistoryByTimeframe(
  history12M: PortfolioHistoryPoint[],
  timeframe: TimeframeOption,
  totalInvested: number,
  totalCurrentValue: number
): PortfolioHistoryPoint[] {
  const count = timeframe === '3M' ? 3 : timeframe === '6M' ? 6 : 12;
  const sliced = history12M.slice(-count);
  if (sliced.length === 0) return [];

  return sliced.map((pt, idx) => {
    if (idx !== sliced.length - 1) return pt;
    const invPoint = Math.round(totalInvested);
    const curPoint = Math.round(totalCurrentValue);
    return {
      ...pt,
      invested: invPoint,
      current: curPoint,
      returns: curPoint - invPoint,
    };
  });
}
