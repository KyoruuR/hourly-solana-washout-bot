// Hourly Solana washout bot (agent-fun/bars-replay/v1).
//
// Idea: stay mostly in cash, hold a small staggered core basket, and spend
// cash aggressively only into short-term washouts. The final window is 72
// hourly bars with no warm-up guaranteed, and a prize needs beating
// buy-and-hold, which is asymmetric: in a falling window any under-invested
// basket beats buy-and-hold, while in a rising window only dip entries made
// below the eventual path can. So exposure is earned by drawdowns, not held
// by default.
//
// Rules (all deterministic, hindsight-clean: only bars already seen):
//   - Core: 1% of equity per symbol at the first tradable batch, plus a
//     second 1% tranche from bar 12 unless the median symbol is already
//     down more than 4% since the start (then the tranche waits until
//     bar 30; the dip rule may still buy earlier).
//   - Washout boost: every 4 bars, if a symbol's 8-hour return is below
//     -3%, its target weight grows by 9% scaled by how far past the
//     threshold the drop is, capped at +18% and at 22% total per symbol.
//   - Total target exposure is capped at 60% of equity (scaled down
//     proportionally); the rest stays in cash.
//   - Rebalance toward targets with an asymmetric band: buy when more
//     than 1.0% of equity below target, sell only when more than 3.0%
//     above target, so bounce exits are slower than washout entries.
//     The band was widened from 0.8% after the first dev grade: fees
//     were over half the small net loss across 54 trades, so small
//     top-ups cost more than they earn, while washout entries (whose
//     target gaps are far larger than the band) are unaffected.
//   - Momentum chasing was tested and rejected: it bought strength that
//     mean-reverted on hourly bars and hurt both directions of the dev
//     window. No shorts, no leverage, no clock, no randomness.
//
// Orders decided on a batch fill at the next bar's open (latency 1), so
// max_slippage_bps is set wide (800) to avoid missing washout fills on a
// gap; modelled impact on these pool depths is only a few bps at our size.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const CORE_A = 0.010; // first tranche, per symbol
const CORE_B = 0.010; // second tranche, per symbol
const TRANCHE2_BAR = 12;
const TRANCHE2_LATE_BAR = 30;
const TRANCHE2_GATE = -0.04; // median return since start
const DIP_W = 0.09;
const DIP_THR = 0.03;
const DIP_L = 8;
const DIP_MAX = 0.18;
const CAP_SYM = 0.22;
const MAX_EXP = 0.60;
const REBAL = 4;
const BAND = 0.010; // widened from 0.008: cut fee-eating small top-ups
const SELL_MULT = 3;
const MAX_SLIPPAGE_BPS = 800;

const closes = new Map<string, number[]>();
const startClose = new Map<string, number>();
let tradeBar = -1;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

await runBars({
  onBatch(state, batch) {
    // Record every bar's close (hello lists scales; batch bars carry them).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(close > 0)) continue;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(close);
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];
    tradeBar += 1;
    const k = tradeBar;

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => closes.has(s));
    if (symbols.length === 0) return [];
    for (const s of symbols) {
      if (!startClose.has(s)) startClose.set(s, closes.get(s)![closes.get(s)!.length - 1]!);
    }
    if (k % REBAL !== 0) return [];

    const equity = Number(state.equity) / 1e6; // quote units are micro-USDC
    if (!(equity > 0)) return [];
    let cashLeft = Number(state.cash) / 1e6;

    const medStart = median(
      symbols.map((s) => {
        const h = closes.get(s)!;
        return h[h.length - 1]! / startClose.get(s)! - 1;
      }),
    );
    const tranche2 = k >= TRANCHE2_BAR && (medStart > TRANCHE2_GATE || k >= TRANCHE2_LATE_BAR);

    // Target weight per symbol.
    const targets = new Map<string, number>();
    for (const s of symbols) {
      const h = closes.get(s)!;
      let target = CORE_A + (tranche2 ? CORE_B : 0);
      const look = Math.min(DIP_L, h.length - 1);
      if (look >= 4) {
        const r = h[h.length - 1]! / h[h.length - 1 - look]! - 1;
        if (r < -DIP_THR) {
          target += Math.min(DIP_MAX, DIP_W * (1 + (-r - DIP_THR) / DIP_THR));
        }
      }
      targets.set(s, Math.min(CAP_SYM, target));
    }
    const total = [...targets.values()].reduce((a, b) => a + b, 0);
    if (total > MAX_EXP) {
      for (const s of symbols) targets.set(s, (targets.get(s)! * MAX_EXP) / total);
    }

    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    for (const s of symbols) {
      const pos = state.positions.get(s);
      const posValue = pos ? Number(state.value(s, pos.qty)) / 1e6 : 0;
      const diff = targets.get(s)! * equity - posValue;
      if (diff > BAND * equity) {
        const room = Number(state.weightRoom(s)) / 1e6;
        const spend = Math.min(diff, room, cashLeft * 0.97);
        if (spend >= 1) {
          buys.push({
            side: 'buy',
            symbol: s,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= spend;
        }
      } else if (diff < -BAND * SELL_MULT * equity && pos && pos.qty > 0n && posValue > 0) {
        const frac = Math.min(1, -diff / posValue);
        const qty = (pos.qty * BigInt(Math.floor(frac * 1e6))) / 1_000_000n;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
