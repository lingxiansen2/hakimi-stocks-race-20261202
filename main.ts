// Deterministic two-sleeve algorithmic trading strategy for agent-fun/bars-replay/v1.
// Combines macro-confirmed trend continuation ("lead") with stabilized market-flush
// mean-reversion ("dip"), using multi-tranche sizing to minimize CLMM pool impact.

import { runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

type Mode = 'dip' | 'lead';

interface SymbolTracker {
  closes: number[];
  ema20: number;
  ema60: number;
  ema240: number;
  armedLead: boolean;
  entryPx: number;
  peakPx: number;
  entrySeq: number;
  mode: Mode;
  buyCount: number;
  lastBuySeq: number;
  lastBuyPx: number;
  lastSellSeq: number;
  lastSellMode: Mode | null;
  lastSellStopped: boolean;
}

const TRANCHES = 5;
const TRANCHE_GAP = 4;
const WARMUP_MIN = 65;

const Q60_BUY_BPS = 22;
const S60_BUY_BPS = 10;
const Q15_DIP_BPS = -18;
const R15_DIP_BPS = -25;

const LEAD_STOP_BPS = -52;
const LEAD_TRAIL_ARM_BPS = 85;
const LEAD_TRAIL_DROP_BPS = -35;
const LEAD_MAX_HOLD = 180;
const LEAD_COOLDOWN = 30;

const DIP_STOP_BPS = -75;
const DIP_TRAIL_ARM_BPS = 45;
const DIP_TRAIL_DROP_BPS = -14;
const DIP_MIN_HOLD_TARGET = 35;
const DIP_TARGET_BPS = 30;
const DIP_MAX_HOLD = 55;
const DIP_COOLDOWN_OK = 12;
const DIP_COOLDOWN_STOP = 30;

const BUY_SLIPPAGE_BPS = 25;
const SELL_SLIPPAGE_BPS = 60;
const STOP_SLIPPAGE_BPS = 100;
const MAX_IMPACT_BPS = 4n;

const TRADE_SYMBOLS = ['NVDAX', 'TSLAX'] as const;
const trackers = new Map<string, SymbolTracker>();
const pendingMode = new Map<string, Mode>();

function initTracker(c: number): SymbolTracker {
  return {
    closes: [c],
    ema20: c,
    ema60: c,
    ema240: c,
    armedLead: true,
    entryPx: 0,
    peakPx: 0,
    entrySeq: 0,
    mode: 'lead',
    buyCount: 0,
    lastBuySeq: -999,
    lastBuyPx: 0,
    lastSellSeq: -999,
    lastSellMode: null,
    lastSellStopped: false,
  };
}

function pushBar(bar: Bar): void {
  const c = Number(bar.c);
  const t = trackers.get(bar.symbol);
  if (t === undefined) {
    trackers.set(bar.symbol, initTracker(c));
    return;
  }
  t.closes.push(c);
  if (t.closes.length > 300) t.closes.shift();
  t.ema20 += (2 / 21) * (c - t.ema20);
  t.ema60 += (2 / 61) * (c - t.ema60);
  t.ema240 += (2 / 241) * (c - t.ema240);
  if (t.ema20 < t.ema60) t.armedLead = true;
}

function retBps(closes: readonly number[], lookback: number): number {
  if (closes.length <= lookback) return 0;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - lookback]!;
  return then > 0 ? ((now / then) - 1) * 10_000 : 0;
}

function minRecentRetBps(closes: readonly number[], lookback: number, recentBars: number): number {
  if (closes.length <= lookback) return 0;
  const then = closes[closes.length - 1 - lookback]!;
  if (then <= 0) return 0;
  let low = closes[closes.length - 1]!;
  const start = Math.max(0, closes.length - recentBars);
  for (let i = start; i < closes.length; i++) {
    if (closes[i]! < low) low = closes[i]!;
  }
  return ((low / then) - 1) * 10_000;
}

await runBars({
  onHello(state: BarsState) {
    trackers.clear();
    pendingMode.clear();
    for (const sym of state.hello.symbols) {
      // Trackers are populated lazily upon receiving each symbol's first bar.
      void sym;
    }
  },

  onBatch(state: BarsState, batch) {
    // Reconcile confirmed fills from the previous bar before evaluating new bars.
    for (const fill of batch.fills) {
      const t = trackers.get(fill.symbol);
      if (t === undefined || fill.status !== 'filled') continue;
      const fillPx = Number(fill.price);
      if (fill.side === 'buy') {
        if (t.buyCount === 0) {
          t.entryPx = fillPx;
          t.peakPx = fillPx;
          t.entrySeq = batch.seq;
          t.mode = pendingMode.get(fill.symbol) ?? 'lead';
        } else {
          t.entryPx = (t.entryPx * t.buyCount + fillPx) / (t.buyCount + 1);
          if (fillPx > t.peakPx) t.peakPx = fillPx;
        }
        t.buyCount += 1;
        t.lastBuySeq = batch.seq - 1;
        t.lastBuyPx = fillPx;
      } else if (fill.side === 'sell' && !state.positions.has(fill.symbol)) {
        const stopped = t.entryPx > 0 && ((fillPx / t.entryPx) - 1) * 10_000 <= (t.mode === 'dip' ? DIP_STOP_BPS : LEAD_STOP_BPS) + 10;
        t.lastSellSeq = batch.seq - 1;
        t.lastSellMode = t.mode;
        t.lastSellStopped = stopped;
        if (t.mode === 'lead') t.armedLead = false;
        t.buyCount = 0;
        t.entryPx = 0;
        t.peakPx = 0;
      }
    }

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      pushBar(bar);
      fresh.add(bar.symbol);
    }

    if (state.warmingUp || batch.seq < WARMUP_MIN) return [];

    const qqq = trackers.get('QQQX');
    const spy = trackers.get('SPYX');
    if (qqq === undefined || spy === undefined || qqq.closes.length <= 60 || spy.closes.length <= 60) {
      return [];
    }

    const qr15 = retBps(qqq.closes, 15);
    const qr60 = retBps(qqq.closes, 60);
    const sr60 = retBps(spy.closes, 60);
    const qqqLatest = qqq.closes[qqq.closes.length - 1]!;

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    const { caps, fees } = state.hello;

    for (const [symbol, held] of state.positions) {
      if (!fresh.has(symbol)) continue;
      const t = trackers.get(symbol);
      if (t === undefined || t.entryPx <= 0) continue;
      const c = t.closes[t.closes.length - 1]!;
      if (c > t.peakPx) t.peakPx = c;

      const pnlBps = ((c / t.entryPx) - 1) * 10_000;
      const peakPnlBps = ((t.peakPx / t.entryPx) - 1) * 10_000;
      const ddFromPeakBps = ((c / t.peakPx) - 1) * 10_000;
      const heldBars = batch.seq - t.entrySeq;

      let shouldSell = false;
      let slip = SELL_SLIPPAGE_BPS;

      if (t.mode === 'dip') {
        if (pnlBps <= DIP_STOP_BPS) {
          shouldSell = true;
          slip = STOP_SLIPPAGE_BPS;
        } else if (
          (peakPnlBps >= DIP_TRAIL_ARM_BPS && ddFromPeakBps <= DIP_TRAIL_DROP_BPS) ||
          (heldBars >= DIP_MIN_HOLD_TARGET && pnlBps >= DIP_TARGET_BPS) ||
          heldBars >= DIP_MAX_HOLD
        ) {
          shouldSell = true;
        }
      } else {
        if (pnlBps <= LEAD_STOP_BPS) {
          shouldSell = true;
          slip = STOP_SLIPPAGE_BPS;
        } else if (
          (peakPnlBps >= LEAD_TRAIL_ARM_BPS && ddFromPeakBps <= LEAD_TRAIL_DROP_BPS) ||
          (qr60 < -10 && sr60 < 0 && pnlBps < 15) ||
          heldBars >= LEAD_MAX_HOLD
        ) {
          shouldSell = true;
        }
      }

      if (shouldSell) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: slip });
      }
    }

    let remCash = state.cash;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxOrders = caps.max_orders_per_bar;
    let openCount = state.positions.size;

    for (const symbol of TRADE_SYMBOLS) {
      if (sells.length + buys.length >= maxOrders) break;
      if (!fresh.has(symbol)) continue;
      const t = trackers.get(symbol);
      if (t === undefined || t.closes.length <= 60) continue;

      const cooldown = t.lastSellMode === 'dip'
        ? (t.lastSellStopped ? DIP_COOLDOWN_STOP : DIP_COOLDOWN_OK)
        : LEAD_COOLDOWN;
      if (batch.seq - t.lastSellSeq < cooldown) continue;

      const isHeld = state.positions.has(symbol);
      if (!isHeld && openCount >= caps.max_open_positions) continue;

      const cnt = isHeld ? t.buyCount : 0;
      if (cnt >= TRANCHES) continue;
      if (cnt > 0 && batch.seq - t.lastBuySeq < TRANCHE_GAP) continue;

      const c = t.closes[t.closes.length - 1]!;
      const prevC = t.closes[t.closes.length - 2]!;
      const r15 = retBps(t.closes, 15);
      const r60 = retBps(t.closes, 60);
      const r15Min = minRecentRetBps(t.closes, 15, 5);

      let signalMode: Mode | null = null;
      if (qr15 <= Q15_DIP_BPS && r15Min <= R15_DIP_BPS && c >= prevC) {
        if (!(cnt > 0 && c > t.lastBuyPx * 1.001)) {
          signalMode = 'dip';
        }
      } else if (t.armedLead && qr60 >= Q60_BUY_BPS && sr60 >= S60_BUY_BPS && t.ema20 >= t.ema60) {
        const okAsset = symbol === 'NVDAX' ? (r60 >= 25 && r15 < 35) : (r15 < 30);
        const okMacro = qqqLatest >= qqq.ema240 * 0.9985 && t.ema60 >= t.ema240 * 0.997;
        if (okAsset && okMacro) {
          signalMode = 'lead';
        }
      }

      if (signalMode !== null) {
        const targetSlice = state.equity / BigInt(2 * TRANCHES);
        const room = state.weightRoom(symbol);
        let amt = targetSlice < room ? targetSlice : room;
        if (remCash < amt) amt = remCash;
        // Cap order notional against current pool depth so CLMM price impact stays bounded.
        const depth = state.depthAt(symbol);
        if (depth !== null && depth.length > 0) {
          const maxImpactAmt = (depth[0]! * MAX_IMPACT_BPS) / 10_000n;
          if (maxImpactAmt >= minNotional && amt > maxImpactAmt) amt = maxImpactAmt;
        }
        if (amt >= minNotional) {
          buys.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: BUY_SLIPPAGE_BPS });
          pendingMode.set(symbol, signalMode);
          remCash -= amt;
          if (!isHeld) openCount += 1;
        }
      }
    }

    const orders: OrderInput[] = [...sells, ...buys];
    return orders.slice(0, maxOrders);
  },
});
