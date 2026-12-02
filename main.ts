// Cross-sectional relative-strength + volatility-scaled trend & dip-rebalance bot for Solana tokenized stocks (NVDAx, QQQx, SPYx, TSLAx).
// Speaks agent-fun/bars-replay/v1 via vendor/makefun-bars.ts (hello, batch, bar, orders).
import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 20;
const SLOW_SPAN = 85;
const VOL_SPAN = 50;
const MOM_LOOKBACK = 40;
const WARMUP_BARS = 30;
const COOLDOWN_BARS = 20;
const REBAL_COOLDOWN = 15;
const MAX_HOLDINGS = 2;
const ENTRY_TREND_BUF = 0.001;
const ENTRY_MOM_MIN = 0.0015;
const EXIT_TREND_BUF = 0.0022;
const HARD_STOP = 0.032;
const MIN_TRAIL = 0.014;
const MAX_TRAIL = 0.026;
const MAX_SLIPPAGE_BPS = 150;

const aFast = 2 / (FAST_SPAN + 1);
const aSlow = 2 / (SLOW_SPAN + 1);
const aVol = 2 / (VOL_SPAN + 1);

interface Tracker {
  count: number;
  emaFast: number;
  emaSlow: number;
  ewmaVol: number;
  prevClose: number;
  closes: number[];
  highWater: number;
  entryPrice: number;
  lastExitBar: number;
  lastRebalBar: number;
}

const map = new Map<string, Tracker>();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function update(bar: Bar): Tracker {
  const c = Number(bar.c);
  let t = map.get(bar.symbol);
  if (t === undefined) {
    t = {
      count: 1,
      emaFast: c,
      emaSlow: c,
      ewmaVol: 0.0005,
      prevClose: c,
      closes: [c],
      highWater: c,
      entryPrice: 0,
      lastExitBar: -COOLDOWN_BARS,
      lastRebalBar: -REBAL_COOLDOWN,
    };
    map.set(bar.symbol, t);
    return t;
  }
  const ret = t.prevClose > 0 ? Math.abs(c - t.prevClose) / t.prevClose : 0;
  t.count++;
  t.emaFast += aFast * (c - t.emaFast);
  t.emaSlow += aSlow * (c - t.emaSlow);
  t.ewmaVol += aVol * (ret - t.ewmaVol);
  t.prevClose = c;
  t.closes.push(c);
  if (t.closes.length > MOM_LOOKBACK + 1) t.closes.shift();
  return t;
}

await runBars({
  onBatch(state, batch) {
    const present = new Set<string>();
    for (const bar of batch.bars) {
      update(bar);
      present.add(bar.symbol);
    }

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const sells: SellInput[] = [];
    const topUps: { symbol: string; score: number; room: bigint }[] = [];

    // 1. Evaluate exits and tactical profit-trim / dip-add rebalances on held positions
    for (const { symbol } of state.hello.symbols) {
      if (!present.has(symbol)) continue;
      const t = map.get(symbol)!;
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty <= 0n) {
        t.entryPrice = 0;
        t.highWater = 0;
        continue;
      }
      const c = t.prevClose;
      if (t.entryPrice === 0) {
        t.entryPrice = c;
        t.highWater = c;
      } else if (c > t.highWater) {
        t.highWater = c;
      }
      const trailPct = clamp(t.ewmaVol * 18, MIN_TRAIL, MAX_TRAIL);
      const hitTrail = c < t.highWater * (1 - trailPct);
      const hitStop = c < t.entryPrice * (1 - HARD_STOP);
      const bearCross = t.emaFast < t.emaSlow * (1 - EXIT_TREND_BUF) && c < t.emaFast * (1 - 0.0015);
      if (hitTrail || hitStop || bearCross) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        t.lastExitBar = t.count;
        t.entryPrice = 0;
        t.highWater = 0;
        continue;
      }

      // Tactical partial trim on short-term overextension or dip add during intact uptrend
      if (t.count - t.lastRebalBar >= REBAL_COOLDOWN) {
        const posVal = state.value(symbol, held.qty);
        const fastDev = t.emaFast > 0 ? (c - t.emaFast) / t.emaFast : 0;
        if (fastDev > 0.0025 && posVal > minNotional * 6n) {
          const trimQty = held.qty / 10n;
          if (trimQty > 0n && state.value(symbol, trimQty) >= minNotional) {
            sells.push({ side: 'sell', symbol, qty: trimQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            t.lastRebalBar = t.count;
          }
        } else if (fastDev < -0.0015 && t.emaFast >= t.emaSlow && maxWeight > posVal + minNotional * 2n) {
          const room = maxWeight - posVal;
          const addAmt = room / 2n;
          if (addAmt >= minNotional) {
            topUps.push({ symbol, score: (t.emaFast - t.emaSlow) / t.emaSlow, room: addAmt });
            t.lastRebalBar = t.count;
          }
        }
      }
    }

    // 2. Rank bullish entry candidates by risk-adjusted momentum (cross-sectional strength)
    const cands: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!present.has(symbol)) continue;
      if (state.positions.has(symbol)) continue;
      const t = map.get(symbol)!;
      if (t.count < WARMUP_BARS || t.count - t.lastExitBar < COOLDOWN_BARS) continue;
      const c = t.prevClose;
      const ref = t.closes[0]!;
      const mom = ref > 0 ? (c - ref) / ref : 0;
      const trendGap = t.emaSlow > 0 ? (t.emaFast - t.emaSlow) / t.emaSlow : 0;
      const bullTrend = trendGap > ENTRY_TREND_BUF && c > t.emaFast && mom > ENTRY_MOM_MIN;
      const rebound = c < t.emaSlow * 0.988 && c > t.emaFast * 1.001 && mom > -0.004;
      if (!bullTrend && !rebound) continue;
      const score = (mom + trendGap) / (t.ewmaVol + 0.0005);
      cands.push({ symbol, score });
    }
    cands.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const maxPos = Math.min(MAX_HOLDINGS, caps.max_open_positions);
    let openSlots = maxPos - state.positions.size;
    let cash = state.cash;
    const targetSlice = (state.equity * 9n) / (BigInt(maxPos) * 10n);

    for (const { symbol } of cands) {
      if (openSlots <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let notional = targetSlice < maxWeight ? targetSlice : maxWeight;
      if (cash < notional) notional = cash;
      if (notional < minNotional) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= notional;
      openSlots--;
    }

    for (const { symbol, room } of topUps) {
      if (orders.length >= caps.max_orders_per_bar) break;
      let notional = room < cash ? room : cash;
      if (notional < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= notional;
    }

    return orders;
  },
});
