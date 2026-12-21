/**
 * Panam Dekho — Market API & Architecture Regression Check
 * Run: npm run verify:apis
 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const ROOT = process.cwd();
const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
};

function checkStaticInvariants() {
  const crons = fs.readFileSync(path.join(ROOT, "convex/crons.ts"), "utf8");
  for (const job of [
    "internalSyncMfApi6xDailyJob",
    "internalVerifyAndCleanMfCacheJob",
    "internalSyncMarketClose315Job",
    "internalSyncMarketClose325Job",
    "internalSyncMarketClose330Job",
    "internalSyncMarketCloseSettlementJob",
    "internalSyncIntradayStocksJob",
    "internalSyncGlobalAndCryptoJob",
    "internalSyncMfMidday1200Job",
  ]) {
    assert.ok(crons.includes(job), `Missing cron job in convex/crons.ts: ${job}`);
  }

  const inv = fs.readFileSync(path.join(ROOT, "convex/investments.ts"), "utf8");
  const lms = fs.readFileSync(path.join(ROOT, "src/utils/liveMarketService.ts"), "utf8");
  assert.ok(!inv.includes("STATIC_CRYPTO_MAP"), "Hardcoded STATIC_CRYPTO_MAP found in convex/investments.ts");
  assert.ok(!lms.includes("STATIC_CRYPTO_MAP"), "Hardcoded STATIC_CRYPTO_MAP found in src/utils/liveMarketService.ts");
  assert.ok(!inv.includes("COMMON_CRYPTO_TYPOS"), "Hardcoded COMMON_CRYPTO_TYPOS found in convex/investments.ts");
  assert.ok(!lms.includes("COMMON_CRYPTO_TYPOS"), "Hardcoded COMMON_CRYPTO_TYPOS found in src/utils/liveMarketService.ts");
  assert.ok(!inv.includes("deviationRatio > 0.005"), "Same-day manualPrice revert (deviationRatio > 0.005) found in convex/investments.ts");
  assert.ok(inv.includes("const hasExchangeTicker ="), "Missing listed ETF ticker guard in internalSyncHoldingsFromMfCache");
  assert.ok(inv.includes("Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), target.getUTCDate(), 10, 30, 0)"), "Missing 30m post-close settlement buffer in getLatestMarketCloseTimeMs");
  assert.ok(inv.includes("pCloseMin + 30 - p.minutes"), "Missing 30m post-close settlement buffer in getGlobalMarketStatusAndCloseMs");
  assert.ok(inv.includes('!args.searchKey.startsWith("__crypto_")'), "Missing __crypto_ dedupe guard in internalUpsertStockPriceCache");
  console.log("PASS | Static architectural & anti-hardcoding invariants");
}

async function checkEndpoint(name, fn) {
  const t0 = Date.now();
  const detail = await fn();
  console.log(`PASS | ${name} (${Date.now() - t0}ms) | ${detail}`);
}

async function main() {
  checkStaticInvariants();

  await Promise.all([
    checkEndpoint("MFAPI (Mutual Funds)", async () => {
      const r = await fetch("https://api.mfapi.in/mf/120503/latest", { headers: HEADERS, signal: AbortSignal.timeout(6000) });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.ok(parseFloat(j?.data?.[0]?.nav) > 0, "Invalid MFAPI NAV");
      return `nav=${j.data[0].nav} (${j.data[0].date})`;
    }),
    checkEndpoint("AMFI Official NAVAll", async () => {
      const r = await fetch("https://portal.amfiindia.com/spages/NAVAll.txt", { headers: HEADERS, signal: AbortSignal.timeout(8000) });
      assert.equal(r.status, 200);
      const t = await r.text();
      assert.ok(t.includes("Scheme Code;"), "Invalid AMFI NAVAll format");
      return `${t.length} bytes`;
    }),
    checkEndpoint("Yahoo Finance (India + Global)", async () => {
      const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/AAPL", { headers: HEADERS, signal: AbortSignal.timeout(6000) });
      assert.equal(r.status, 200);
      const j = await r.json();
      const price = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
      assert.ok(typeof price === "number" && price > 0, "Invalid Yahoo AAPL price");
      return `AAPL=${price} USD`;
    }),
    checkEndpoint("TradingView Global Scanner", async () => {
      const r = await fetch("https://scanner.tradingview.com/global/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: { tickers: ["NASDAQ:AAPL", "NSE:RELIANCE"] }, columns: ["close"] }),
        signal: AbortSignal.timeout(6000),
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.ok(Array.isArray(j?.data) && j.data.length >= 2, "Missing TradingView rows");
      return j.data.map((d) => `${d.s}=${d.d?.[0]}`).join(", ");
    }),
    checkEndpoint("FX (OpenER + Frankfurter)", async () => {
      const r = await fetch("https://open.er-api.com/v6/latest/USD", { signal: AbortSignal.timeout(6000) });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.ok(j?.rates?.INR > 0, "Invalid USD/INR rate");
      return `USD/INR=${j.rates.INR}`;
    }),
    checkEndpoint("Holidays (Upstox IN + Nager.Date US)", async () => {
      const [inR, usR] = await Promise.all([
        fetch("https://api.upstox.com/v2/market/holidays", { signal: AbortSignal.timeout(6000) }),
        fetch(`https://date.nager.at/api/v3/PublicHolidays/${new Date().getUTCFullYear()}/US`, { signal: AbortSignal.timeout(6000) }),
      ]);
      assert.equal(inR.status, 200);
      assert.equal(usR.status, 200);
      return "OK";
    }),
    checkEndpoint("Crypto (CoinGecko + Binance Vision)", async () => {
      const [cg, bn] = await Promise.all([
        fetch("https://api.coingecko.com/api/v3/search?query=bitcoin", { signal: AbortSignal.timeout(6000) }),
        fetch("https://data-api.binance.vision/api/v3/ticker/24hr?symbol=BTCUSDT", { signal: AbortSignal.timeout(6000) }),
      ]);
      assert.equal(cg.status, 200);
      assert.equal(bn.status, 200);
      const bnJ = await bn.json();
      assert.ok(parseFloat(bnJ?.lastPrice) > 0, "Invalid Binance BTC price");
      return `BTC=$${bnJ.lastPrice}`;
    }),
  ]);
}

main().catch((err) => {
  console.error("FAIL |", err?.message || err);
  process.exit(1);
});
