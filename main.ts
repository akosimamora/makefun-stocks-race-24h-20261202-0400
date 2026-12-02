// RIDE — a rising-market rider for the stocks race.
// The market is going UP, not sideways: buy the dip inside an uptrend
// (a pullback that closes back above the fast line), add into strength
// when a stock makes new highs, and LET WINNERS RUN on a wide trailing
// stop instead of banking tiny wins early. Exits are the trailing stop,
// a tight stop loss, or the trend turning down — no time exits that cut
// a winner short. Lots are $150 so a winning ride pays for its 42 bps
// round trip several times over; re-entry on the next dip after each
// exit keeps the trade count above the 20-trade guardrail. $2,500 total
// buying budget for the day. Long only, deterministic: decisions come
// only from the bars seen and hello.seed is never needed (no randomness).
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

const LOT_USDC = 150_000_000n; // $150 per lot, in micro-USDC
const MIN_BUY_USDC = 50_000_000n; // never buy a stub lot under $50
const BUY_BUDGET_USDC = 2_500_000_000n; // $2,500 total buying for the day
const COOLDOWN_BARS = 15;
const HISTORY_BARS = 240; // need 240 closes before trading (SMA240)
const LATE_BAR = 720; // after this, dip entries no longer need the trend filter
const MAX_SLIPPAGE_BPS = 300;

// Per-symbol thresholds, in basis points. Sized to each pool's own noise
// AND to riding a rise: take-profits are wide (let winners run — the
// trailing stop does the selling), dips are shallow (a rising market
// does not give deep pullbacks), stop losses stay tight.
const PARAMS: Record<Sym, {
  dip: bigint; bounce: bigint; breakout: bigint;
  tp: bigint; arm: bigint; give: bigint; sl: bigint;
}> = {
  NVDAX: { dip: 40n, bounce: 20n, breakout: 5n, tp: 280n, arm: 150n, give: 80n, sl: 90n },
  QQQX: { dip: 20n, bounce: 12n, breakout: 5n, tp: 110n, arm: 80n, give: 50n, sl: 50n },
  SPYX: { dip: 15n, bounce: 10n, breakout: 5n, tp: 60n, arm: 45n, give: 30n, sl: 45n },
  TSLAX: { dip: 30n, bounce: 15n, breakout: 5n, tp: 220n, arm: 120n, give: 70n, sl: 70n },
};

interface Lot {
  qty: bigint;
  entry: bigint; // fill price (raw units)
  peak: bigint; // highest close seen since entry (raw units)
  bar: number; // fill bar seq
  spent: bigint; // micro-USDC spent on this lot
}

const closes = new Map<Sym, bigint[]>();
const lots = new Map<Sym, Lot[]>();
const trough = new Map<Sym, bigint | null>();
const armed = new Map<Sym, boolean>();
const lastAction = new Map<Sym, number>();
let cumBuy = 0n;

for (const s of SYMBOLS) {
  closes.set(s, []);
  lots.set(s, []);
  trough.set(s, null);
  armed.set(s, false);
  lastAction.set(s, -1_000_000);
}

function sma(values: bigint[], n: number): bigint | null {
  if (values.length < n) return null;
  let sum = 0n;
  for (let i = values.length - n; i < values.length; i++) sum += values[i]!;
  return sum / BigInt(n);
}

function bpsDown(from: bigint, to: bigint): bigint {
  // basis points of `to` below `from` (negative when above)
  return ((from - to) * 10_000n) / from;
}

function bpsUp(from: bigint, to: bigint): bigint {
  return ((to - from) * 10_000n) / from;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // 1. Fold in the fills of the previous batch's orders (our lot bookkeeping
    //    follows what actually filled, never what we hoped would fill).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const sym = fill.symbol as Sym;
      if (!SYMBOLS.includes(sym)) continue;
      if (fill.side === 'buy') {
        const price = BigInt(fill.price);
        lots.get(sym)!.push({
          qty: BigInt(fill.qty),
          entry: price,
          peak: price,
          bar: fill.fill_bar,
          spent: BigInt(fill.notional_quote_units),
        });
      } else {
        const qty = BigInt(fill.qty);
        const ls = lots.get(sym)!;
        const idx = ls.findIndex((l) => l.qty === qty);
        if (idx >= 0) ls.splice(idx, 1);
        else if (ls.length > 0) ls.shift(); // partial/rounding fallback: drop oldest
      }
    }

    // 2. Record this batch's closes.
    for (const b of batch.bars) {
      const sym = b.symbol as Sym;
      if (SYMBOLS.includes(sym)) closes.get(sym)!.push(BigInt(b.c));
    }

    if (state.warmingUp) return [];
    const seq = state.seq;

    // We build the reply as OrderInput objects; the shim validates and numbers them.
    const reply: (
      | { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number }
      | { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number }
    )[] = [];
    let cashLeft = state.cash;

    for (const sym of SYMBOLS) {
      const cl = closes.get(sym)!;
      if (cl.length < HISTORY_BARS) continue;
      const close = cl[cl.length - 1]!;
      const p = PARAMS[sym];
      const myLots = lots.get(sym)!;
      const sma12 = sma(cl, 12)!;
      const sma48 = sma(cl, 48)!;
      const sma240 = sma(cl, 240)!;
      const sma12Prev = ((): bigint => {
        let sum = 0n;
        for (let i = cl.length - 13; i < cl.length - 1; i++) sum += cl[i]!;
        return sum / 12n;
      })();
      const sma48Prev = ((): bigint => {
        let sum = 0n;
        for (let i = cl.length - 49; i < cl.length - 1; i++) sum += cl[i]!;
        return sum / 48n;
      })();
      const crossDown = sma12Prev >= sma48Prev && sma12 < sma48;
      const trendUp = sma48 > sma240;
      const late = seq >= LATE_BAR;

      // --- exits: at most one sell per symbol per bar, best lot first ---
      let sellLot: Lot | null = null;
      let sellGain = 0n;
      for (const lot of myLots) {
        if (close > lot.peak) lot.peak = close;
        const gain = bpsUp(lot.entry, close);
        const peakGain = bpsUp(lot.entry, lot.peak);
        const age = seq - lot.bar;
        let sell = false;
        if (gain >= p.tp) sell = true;
        else if (gain <= -p.sl) sell = true;
        else if (peakGain >= p.arm && peakGain - gain >= p.give) sell = true;
        else if (crossDown && gain < 30n) sell = true;
        else if (age > 1200 && gain < 0n) sell = true; // late in the day, cut a loser that never rode
        if (sell && (sellLot === null || gain > sellGain)) {
          sellLot = lot;
          sellGain = gain;
        }
      }
      if (sellLot !== null) {
        reply.push({ side: 'sell', symbol: sym, qty: sellLot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lastAction.set(sym, seq);
        continue; // one action per symbol per bar
      }

      // --- entries ---
      if (myLots.length >= 3) continue;
      if (seq - lastAction.get(sym)! < COOLDOWN_BARS) continue;
      if (cumBuy >= BUY_BUDGET_USDC) continue;

      let hi120 = 0n;
      for (let i = cl.length - 121; i < cl.length - 1; i++) {
        if (cl[i]! > hi120) hi120 = cl[i]!;
      }
      const dipBps = bpsDown(hi120, close);

      let wantBuy = false;
      // Dip after a confirmed bounce (trend-filtered until late in the day).
      if ((trendUp || late) && dipBps >= p.dip) {
        const t = trough.get(sym);
        trough.set(sym, t === null || close < t ? close : t);
        armed.set(sym, true);
      }
      const tr = trough.get(sym);
      if (armed.get(sym) && tr !== null && bpsUp(tr, close) >= p.bounce) {
        wantBuy = true;
        armed.set(sym, false);
        trough.set(sym, null);
      } else if (close > (hi120 * (10_000n + p.breakout)) / 10_000n && sma12 > sma48) {
        // Breakout add into strength.
        wantBuy = true;
        armed.set(sym, false);
        trough.set(sym, null);
      } else if (myLots.length === 0 && trendUp) {
        // Opening lot: don't wait all day for a dip that may never come.
        wantBuy = true;
        armed.set(sym, false);
        trough.set(sym, null);
      }
      if (!wantBuy) continue;

      const room = state.weightRoom(sym);
      let size = LOT_USDC;
      if (size > cashLeft) size = cashLeft;
      if (size > room) size = room;
      if (size < MIN_BUY_USDC) continue;
      reply.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= size;
      cumBuy += size;
      lastAction.set(sym, seq);
    }

    return reply;
  },
});
