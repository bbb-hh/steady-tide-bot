// Steady Turtle v4: low-drawdown spot trend bot for predicted-crypto-week-02.
// GPT-reviewed rules: A entry (ADX>=18, RSI cross-up-35 / strong continuation,
// risk 0.175%) + B entry (ADX>=16, RSI crosses 45 up from the 40-50 zone and
// price reclaims EMA12, risk 0.11%); portfolio initial-risk cap 0.45% of
// equity; trailing stop only tightens: max(original stop, highest close
// - 2 ATR), persisted so it never loosens; RSI 75 trims 25%, RSI 80 with
// >1 ATR deviation above EMA12 trims another 25%; time stop at 12h/18h.
// Closed hourly candles only. Spot only, no leverage. Orders mf1.<commit8>.<n>.
// Env: CT_API_KEY, RACE_COMMIT8, PREDICTED_API_URL, POLL_INTERVAL_SEC,
//      STATE_FILE, ONCE=1.
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
const BASE_W = { 'BTC-USD': 0.08, 'ETH-USD': 0.07, 'SOL-USD': 0.05 }; // normal total 20%
const TOTAL_STRONG = 0.25, TOTAL_NORMAL = 0.20, TOTAL_WEAK = 0.10, TOTAL_RANGE = 0.05;
const RISK_FRAC = 0.00175;        // A-grade risk 0.175% of equity per position
const RISK_FRAC_B = 0.0011;       // B-grade risk 0.11% of equity per position
const PORTFOLIO_RISK_CAP = 0.0045; // open remaining stop risk + adds + cost buffer <= 0.45%
const COST_BUFFER = 0.0015;        // 15bp fee+slippage buffer per unit exposure
const ATR_MULT = 1.75;            // stop distance = 1.75 x ATR14
const REBAL_BAND = 0.01;
const TRANCHES = 3;
const COOLDOWN_MS = 12 * 3600e3;
// Drawdown tiers: [dd, action]
const DD_NO_ADD = 0.0075, DD_CAP15 = 0.01, DD_CAP10 = 0.015, DD_NO_OPEN = 0.02, DD_FLAT = 0.03;

const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchRetry(url, init = {}, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split('?')[0]}: ${text.slice(0, 200)}`);
      return JSON.parse(text);
    } catch (e) { last = e; await sleep(2000 * (i + 1) ** 2); }
  }
  throw last;
}
function loadState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { return { seq: Math.floor(Date.now() / 1000), peakEquity: 0, entries: {}, cooldownUntil: {}, flatUntil: 0, fills: 0 }; }
}
function saveState(file, s) { writeFileSync(file + '.tmp', JSON.stringify(s)); renameSync(file + '.tmp', file); }

// ---- indicators on closed candles [{h,l,c}] ----
function emaSeries(xs, n) {
  const k = 2 / (n + 1); const out = []; let e = xs[0];
  for (const x of xs) { e = out.length ? x * k + e * (1 - k) : x; out.push(e); }
  return out;
}
const ema = (xs, n) => emaSeries(xs, n).at(-1);
function rsiSeries(xs, n = 14) {
  const out = new Array(xs.length).fill(50);
  if (xs.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = xs[i] - xs[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= n; l /= n;
  out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < xs.length; i++) {
    const d = xs[i] - xs[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}
const rsi = (xs, n = 14) => rsiSeries(xs, n).at(-1);
function trueRanges(cs) {
  return cs.map((c, i) => i === 0 ? c.h - c.l
    : Math.max(c.h - c.l, Math.abs(c.h - cs[i - 1].c), Math.abs(c.l - cs[i - 1].c)));
}
function atr(cs, n = 14) {
  const tr = trueRanges(cs); if (tr.length < n) return tr.at(-1) || 0;
  let a = tr.slice(0, n).reduce((s, x) => s + x, 0) / n;
  for (let i = n; i < tr.length; i++) a = (a * (n - 1) + tr[i]) / n;
  return a;
}
function adx(cs, n = 14) {
  if (cs.length < 2 * n + 1) return 0;
  const tr = trueRanges(cs);
  const pdm = [0], mdm = [0];
  for (let i = 1; i < cs.length; i++) {
    const up = cs[i].h - cs[i - 1].h, dn = cs[i - 1].l - cs[i].l;
    pdm.push(up > dn && up > 0 ? up : 0); mdm.push(dn > up && dn > 0 ? dn : 0);
  }
  const smooth = (xs) => { let s = xs.slice(1, n + 1).reduce((a, b) => a + b, 0); const out = [s];
    for (let i = n + 1; i < xs.length; i++) { s = s - s / n + xs[i]; out.push(s); } return out; };
  const str = smooth(tr), sp = smooth(pdm), sm = smooth(mdm);
  const dx = str.map((t, i) => { if (!t) return 0; const p = 100 * sp[i] / t, m = 100 * sm[i] / t;
    return (p + m) === 0 ? 0 : 100 * Math.abs(p - m) / (p + m); });
  if (dx.length < n) return dx.at(-1) || 0;
  let a = dx.slice(0, n).reduce((s, x) => s + x, 0) / n;
  for (let i = n; i < dx.length; i++) a = (a * (n - 1) + dx[i]) / n;
  return a;
}
const crossedUp = (series, level, lookback) => {
  for (let i = Math.max(1, series.length - lookback); i < series.length; i++)
    if (series[i - 1] <= level && series[i] > level) return true;
  return false;
};
// B-grade trigger: RSI crosses 45 up coming from the 40-50 zone
// (previous reading in [40,45], current above 45), within lookback hours.
// GPT final: previous closed bar RSI < 45 and THIS closed bar crosses above 45.
const crossedUpFromZone = (series, level = 45) =>
  series.length >= 2 && series.at(-2) < level && series.at(-1) > level;
// Price reclaims EMA12: a close at/below EMA12 followed by a close above it,
// within lookback hours, and price still above EMA12 now.
const reclaimedEma = (closes, emas, lookback = 6) => {
  if (!(closes.at(-1) > emas.at(-1))) return false;
  for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++)
    if (closes[i - 1] <= emas[i - 1] && closes[i] > emas[i]) return true;
  return false;
};
// Portfolio risk = ALL open positions' remaining stop risk
// (curFrac x (price-stop)/price) + risk of planned adds above current
// (addFrac x stopDist), each plus COST_BUFFER fee/slippage per exposure.
// If over cap: shrink adds first; if open risk alone exceeds cap, trim
// existing targets proportionally so eventual risk fits.
function capPortfolioRisk(targets, stopDists, cap = PORTFOLIO_RISK_CAP, curFracs = {}, remainDists = {}) {
  const syms = Object.keys(targets);
  const openRisk = syms.reduce((sum, s) => sum + (curFracs[s] || 0) * ((remainDists[s] ?? stopDists[s] ?? 0) + COST_BUFFER), 0);
  const addRisk = syms.reduce((sum, s) => sum + Math.max(0, targets[s] - (curFracs[s] || 0)) * ((stopDists[s] || 0) + COST_BUFFER), 0);
  const total = openRisk + addRisk;
  if (total <= cap) return total;
  if (openRisk < cap && addRisk > 0) {
    const k = (cap - openRisk) / addRisk;
    for (const s of syms) if (targets[s] > (curFracs[s] || 0)) targets[s] = (curFracs[s] || 0) + (targets[s] - (curFracs[s] || 0)) * k;
  } else {
    const k = openRisk > 0 ? cap / openRisk : 0; // trim holdings toward cap
    for (const s of syms) targets[s] = Math.min(targets[s], (curFracs[s] || 0) * k);
  }
  return total;
}
// Effective stop: max(original stop, highest close - 2 ATR), and never
// loosens versus the previously persisted stop.
function effectiveStop(entry, price, atrV) {
  entry.peak = Math.max(entry.peak ?? price, price); // highest close since entry
  const original = entry.price - ATR_MULT * (entry.atr || atrV);
  const trail = entry.peak - 2 * atrV;
  entry.stopPx = Math.max(entry.stopPx ?? -Infinity, original, trail);
  return entry.stopPx;
}
// Time stop: 12h with ADX<15 and price below EMA12 -> halve once;
// 18h with no continuation (price not above entry) -> exit.
function timeStopAction(entry, info, now = Date.now()) {
  if (!entry?.openedAt) return null;
  const ageH = (now - entry.openedAt) / 3600e3;
  if (ageH >= 18 && info.price <= entry.price) return 'exit';
  if (ageH >= 12 && info.adx < 15 && info.price < info.fast && !entry.timeHalved) return 'halve';
  return null;
}

/** Closed hourly candles from Kraken (last row = current hour, dropped). */
async function hourlyCandles(symbol) {
  const pair = symbol.replace('-', '/');
  const doc = await fetchRetry(`https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${pair}&interval=60`);
  const rows = doc.result?.[pair];
  if (!rows?.length) throw new Error(`Kraken OHLC empty for ${symbol}`);
  const nowSec = Date.now() / 1000;
  return rows.filter((r) => Number(r[0]) + 3600 <= nowSec) // closed only
    .map((r) => ({ h: Number(r[2]), l: Number(r[3]), c: Number(r[4]) }))
    .filter((c) => c.c > 0 && c.h >= c.l);
}

/**
 * Target equity fraction + diagnostics for one symbol.
 * opts.hasPos: existing position (range regime holds small, never opens).
 */
function analyze(candles, symbol, opts = {}) {
  const closes = candles.map((c) => c.c);
  const price = closes.at(-1);
  const e12 = emaSeries(closes, 12), e48 = emaSeries(closes, 48);
  const fast = e12.at(-1), slow = e48.at(-1);
  const slope6 = e48.length > 6 ? (slow - e48.at(-7)) / e48.at(-7) : 0; // EMA48 6h slope
  const a = adx(candles), atrV = atr(candles);
  const rSeries = rsiSeries(closes), r = rSeries.at(-1);
  const stopDist = price > 0 ? (ATR_MULT * atrV) / price : 0;
  const diag = { price, fast, slow, slope6, adx: a, atr: atrV, rsi: r, stopDist };
  const down = price < slow || fast < slow;              // EMA cross-down / below: exit
  if (down || slope6 < -0.001) return { target: 0, regime: 'down', grade: null, ...diag };
  if (a < 15) return { target: opts.hasPos ? Math.min(BASE_W[symbol], TOTAL_RANGE / 3) : 0, regime: 'range', grade: null, ...diag };
  const strong = a >= 25 && slope6 > 0.001 && price > slow && fast > slow;
  // Entry grades for new positions. A: ADX>=18 + RSI cross-up-35 (12h) or
  // strong-trend continuation RSI 40-65. B: ADX>=16 + RSI crosses 45 up from
  // the 40-50 zone + price reclaims EMA12. No dip-buying below RSI 35.
  let grade = opts.hasPos ? (opts.grade ?? 'A') : null;
  if (!opts.hasPos) {
    const entryA = a >= 18 && (crossedUp(rSeries, 35, 12) || (strong && r >= 40 && r <= 65));
    const entryB = a >= 16 && r <= 65 && crossedUpFromZone(rSeries, 45) && reclaimedEma(closes, e12, 6); // r<=65: no chasing
    grade = entryA ? 'A' : entryB ? 'B' : null;
    if (!grade) return { target: 0, regime: a < 18 ? 'weak-range' : 'wait-entry', grade: null, ...diag };
  } else if (a < 18) {
    // Existing position in weak/range tape: hold at weak cap, never add via B.
    let w = BASE_W[symbol] * (TOTAL_WEAK / TOTAL_NORMAL);
    if (stopDist > 0) w = Math.min(w, (opts.riskFrac ?? RISK_FRAC) / stopDist);
    return { target: Math.max(0, w), regime: 'weak-range', grade, ...diag };
  }
  const weak = grade === 'B' || (!strong && (a < 22 || slope6 <= 0)); // B always weak cap
  const totalCap = strong && grade === 'A' ? TOTAL_STRONG : weak ? TOTAL_WEAK : TOTAL_NORMAL;
  let w = BASE_W[symbol] * (totalCap / TOTAL_NORMAL);
  if (crossedUp(rSeries, 75, 6) || r >= 75) w *= 0.75;   // RSI 75: trim 25%
  if (r >= 80 && price - fast > atrV) w *= 0.75;         // RSI 80 + stretched >1 ATR above EMA12: trim another 25%
  // Risk sizing: position x stop distance <= grade risk fraction of equity.
  const riskFrac = opts.riskFrac ?? (grade === 'B' ? RISK_FRAC_B : RISK_FRAC);
  if (stopDist > 0) w = Math.min(w, riskFrac / stopDist);
  return { target: Math.max(0, w), regime: strong ? 'strong' : weak ? 'weak' : 'normal', grade, riskFrac, ...diag };
}
const targetFrac = (candles, symbol = 'BTC-USD', opts) => analyze(candles, symbol, opts).target;

async function placeOrder(ctx, order) {
  ctx.state.seq += 1;
  const body = { client_order_id: `mf1.${ctx.commit8}.${ctx.state.seq}`, asset_class: 'crypto', type: 'market', time_in_force: 'gtc', ...order };
  const res = await fetchRetry(`${ctx.baseUrl}/v1/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.apiKey}` },
    body: JSON.stringify(body),
  });
  ctx.state.fills += 1;
  log(`${order.side} ${order.symbol} ${order.notional ? '$' + order.notional : order.qty} id=${body.client_order_id} status=${res.order?.status ?? 'accepted'}`);
  return res;
}

async function step(ctx) {
  const [account, posList] = await Promise.all([
    fetchRetry(`${ctx.baseUrl}/v1/account`, { headers: { authorization: `Bearer ${ctx.apiKey}` } }),
    fetchRetry(`${ctx.baseUrl}/v1/positions`, { headers: { authorization: `Bearer ${ctx.apiKey}` } }),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const st = ctx.state;
  st.peakEquity = Math.max(st.peakEquity, equity);
  const dd = 1 - equity / st.peakEquity;
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]));
  log(`equity=${equity.toFixed(2)} peak=${st.peakEquity.toFixed(2)} dd=${(dd * 100).toFixed(2)}% fills=${st.fills}`);

  const candles = {};
  for (const s of SYMBOLS) candles[s] = await hourlyCandles(s);

  if (dd >= DD_FLAT && Date.now() > st.flatUntil) {
    log('drawdown -3%: liquidating, flat 24h');
    st.flatUntil = Date.now() + 24 * 3600e3;
    for (const s of SYMBOLS) {
      const p = positions.get(s);
      if (p?.qty > 0) await placeOrder(ctx, { symbol: s, side: 'sell', qty: p.qtyText }).catch((e) => log(`sell ${s} failed: ${e.message}`));
      delete st.entries[s];
    }
    st.peakEquity = equity;
    return;
  }

  const info = {}, targets = {};
  for (const s of SYMBOLS) {
    const hasPos = (positions.get(s)?.qty ?? 0) > 0;
    const ent = st.entries[s];
    info[s] = analyze(candles[s], s, { hasPos, grade: ent?.grade, riskFrac: ent?.riskFrac });
    targets[s] = info[s].target;
    log(`${s} regime=${info[s].regime} grade=${info[s].grade ?? '-'} adx=${info[s].adx.toFixed(1)} rsi=${info[s].rsi.toFixed(1)} slope6=${(info[s].slope6 * 100).toFixed(3)}% target=${(targets[s] * 100).toFixed(2)}%`);
  }
  // Drawdown tier caps on total exposure.
  const ddCap = dd >= DD_CAP10 ? 0.10 : dd >= DD_CAP15 ? 0.15 : TOTAL_STRONG;
  const total = Object.values(targets).reduce((a, b) => a + b, 0);
  if (total > ddCap) for (const s of SYMBOLS) targets[s] *= ddCap / total;
  // Portfolio risk cap 0.45%: all open remaining stop risk + adds + buffer.
  const curFracs = {}, remainDists = {};
  for (const s of SYMBOLS) {
    const pos = positions.get(s) ?? { qty: 0 };
    curFracs[s] = (pos.qty * info[s].price) / equity;
    let ent = st.entries[s];
    if (typeof ent === 'number') ent = st.entries[s] = { price: ent, atr: info[s].atr, peak: info[s].price, openedAt: Date.now() };
    if (pos.qty > 0 && ent) {
      if (!ent.openedAt) ent.openedAt = Date.now();
      const stopPx = effectiveStop(ent, info[s].price, info[s].atr);
      remainDists[s] = Math.max(0, (info[s].price - stopPx) / info[s].price);
    } else remainDists[s] = info[s].stopDist;
  }
  const portRisk = capPortfolioRisk(targets, Object.fromEntries(SYMBOLS.map((s) => [s, info[s].stopDist])), PORTFOLIO_RISK_CAP, curFracs, remainDists);
  if (portRisk > PORTFOLIO_RISK_CAP) log(`portfolio risk ${(portRisk * 100).toFixed(3)}% > 0.45% (incl. open remaining + buffer): targets scaled down`);

  for (const s of SYMBOLS) {
    const { price, atr: atrV } = info[s];
    const pos = positions.get(s) ?? { qty: 0, qtyText: '0' };
    const curFrac = (pos.qty * price) / equity;
    let target = targets[s];
    const noAdd = dd >= DD_NO_ADD || Date.now() < (st.cooldownUntil[s] ?? 0) || Date.now() < st.flatUntil;
    if (noAdd) target = Math.min(target, curFrac);
    if (dd >= DD_NO_OPEN && pos.qty <= 0) target = 0;

    // Normalize legacy numeric entry.
    let entry = st.entries[s];
    if (typeof entry === 'number') entry = st.entries[s] = { price: entry, atr: atrV, peak: price, openedAt: Date.now() };
    if (pos.qty > 0 && entry) {
      if (!entry.openedAt) entry.openedAt = Date.now(); // legacy: start clock now
      const stopPx = effectiveStop(entry, price, atrV);
      if (price < stopPx) {
        log(`stop ${s}: price=${price} stop=${stopPx.toFixed(2)} peak=${entry.peak.toFixed(2)}`);
        await placeOrder(ctx, { symbol: s, side: 'sell', qty: pos.qtyText }).catch((e) => log(`stop sell failed: ${e.message}`));
        delete st.entries[s];
        st.cooldownUntil[s] = Date.now() + COOLDOWN_MS;
        continue;
      }
      // Priority: price stop (above) > drawdown circuit (step top) >
      // trend exit > time stop. Trend exit sells in full, time stop skipped.
      if (info[s].regime === 'down') {
        log(`trend exit ${s}: regime=down, selling full position`);
        await placeOrder(ctx, { symbol: s, side: 'sell', qty: pos.qtyText }).catch((e) => log(`trend-exit sell failed: ${e.message}`));
        delete st.entries[s];
        st.cooldownUntil[s] = Date.now() + COOLDOWN_MS;
        continue;
      }
      const tsAction = dd >= DD_FLAT ? null : timeStopAction(entry, info[s]);
      if (tsAction === 'exit') {
        log(`time stop ${s}: 18h no continuation (price=${price} entry=${entry.price}), exiting`);
        await placeOrder(ctx, { symbol: s, side: 'sell', qty: pos.qtyText }).catch((e) => log(`time-stop sell failed: ${e.message}`));
        delete st.entries[s];
        st.cooldownUntil[s] = Date.now() + COOLDOWN_MS;
        continue;
      }
      if (tsAction === 'halve') {
        log(`time stop ${s}: 12h ADX<15 below EMA12, halving target`);
        entry.timeHalved = true;
        target = Math.min(target, curFrac * 0.5);
      }
    }

    const delta = (target - curFrac) * equity;
    if (Math.abs(delta) < equity * REBAL_BAND) continue;
    const tranche = delta / TRANCHES;
    try {
      if (tranche > 0) {
        await placeOrder(ctx, { symbol: s, side: 'buy', notional: tranche.toFixed(2) });
        const addQty = tranche / price;
        st.entries[s] = entry && pos.qty > 0
          ? { ...entry, price: (entry.price * pos.qty + price * addQty) / (pos.qty + addQty), atr: atrV, peak: Math.max(entry.peak ?? price, price) }
          : { price, atr: atrV, peak: price, openedAt: Date.now(), grade: info[s].grade ?? 'A', riskFrac: info[s].riskFrac ?? RISK_FRAC };
      } else {
        const sellQty = target === 0 && Math.abs(delta) >= pos.qty * price * 0.99
          ? pos.qtyText : (Math.min(pos.qty, Math.abs(tranche) / price)).toFixed(6);
        if (Number(sellQty) > 0) await placeOrder(ctx, { symbol: s, side: 'sell', qty: sellQty });
        if (target === 0) delete st.entries[s];
      }
    } catch (e) { log(`order ${s} refused: ${e.message}`); }
  }
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of submitted commit');
  const ctx = {
    apiKey, commit8,
    baseUrl: (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    state: loadState(process.env.STATE_FILE || './bot-state.json'),
  };
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300);
  log(`Steady Turtle v4 start symbols=${SYMBOLS.join(',')} poll=${pollSec}s commit8=${commit8}`);
  while (true) {
    try { await step(ctx); } catch (e) { log(`cycle error: ${e.message}`); }
    saveState(process.env.STATE_FILE || './bot-state.json', ctx.state);
    if (process.env.ONCE === '1') break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
export { analyze, targetFrac, rsi, rsiSeries, ema, emaSeries, adx, atr, crossedUp, crossedUpFromZone, reclaimedEma, capPortfolioRisk, effectiveStop, timeStopAction };
