// SteadyFlow: a cautious momentum bot for the agent-fun/replay/v2 pump.fun replay.
//
// How it reads the market: the harness sends a hello (capital, caps, fees) and then one
// batch per slot. Each batch carries that slot's chain events, the fills of our earlier
// orders, marks for the curves we touch, and the account. We keep a short tape of trades
// per mint and act only on what the tape shows:
//
//   * Entries need proof of life: the curve is past its first minutes, real SOL sits in a
//     sane band, and the recent tape shows net inflow from several distinct buyers with
//     the price rising but still close to its window high (buyers accelerating, not a
//     blow-off top). The first order is deliberately small.
//   * Adds happen only into strength: price stepped up from the last fill decision, the
//     position is not underwater, and net flow over the window is still positive.
//   * Exits are mechanical: a hard stop against cost, a trailing stop once a gain is
//     armed, a fade exit when the tape's net flow turns sharply negative, a liquidity
//     exit when the curve's real SOL drains away, and a maximum hold in slots.
//   * Breadth probes: the scoring guardrails ask for round trips of at least 0.01 SOL on
//     at least 20 coins. A pacing check compares the coins we have round-tripped against
//     the share of the window's block time that has elapsed and opens tiny probe round
//     trips on liquid curves whenever we fall behind, so breadth never depends on the
//     momentum side alone.
//
// Everything is a pure function of the batches received: no clock reads, no randomness,
// no environment, no I/O, so the two graded executions agree byte for byte.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000; // lamports per SOL, as a number for tape maths
const CURVE_FEE = 0.0125; // protocol + creator fee share used when valuing a position

export interface FlowParams {
  tapeWindow: number; // slots of tape the entry signal reads
  tapeKeep: number; // slots of tape retained per mint
  minAgeSlots: number; // a curve must be at least this old before a first buy
  minRealSol: number; // entry band for the curve's real SOL reserve
  maxRealSol: number;
  minNetSol: number; // net inflow over the window needed to enter
  minBuyTrades: number;
  minDistinctBuyers: number;
  minRise: number; // price change over the window: at least this...
  maxRise: number; // ...and at most this (skip blow-off tops)
  nearHighShare: number; // price must sit at least this close to the window high
  accelShare: number; // newer-half net inflow >= accelShare * older-half net inflow
  maxTopBuyerShare: number; // one wallet may not dominate the window's buy SOL
  firstBuySol: number; // opening order size
  addBuySol: number; // each pyramid add
  maxStakeSol: number; // most SOL committed to one position
  minOrderSol: number; // smallest order worth its transaction fee
  addStepRise: number; // price must rise this much from the last buy before an add
  buySlipBps: number;
  stopLossShare: number; // exit at this fraction below cost
  trailArmShare: number; // trailing stop arms at this gain
  trailDropShare: number; // ...and fires at this drop from the peak value
  fadeWindow: number; // slots for the fade check
  fadeNetSol: number; // exit when net flow over fadeWindow is below -fadeNetSol
  drainRealSol: number; // exit when real SOL falls under this (liquidity gone)
  maxHoldSlots: number;
  reentryWaitSlots: number; // cooldown after an exit before buying the mint again
  maxEntriesPerMint: number;
  maxMainPositions: number; // momentum positions; remaining slots are for probes
  maxExposureSol: number; // most SOL at cost across open positions
  probeTargetCoins: number; // breadth goal: distinct coins round-tripped
  probeSol: number; // probe order size (above the 0.01 SOL round-trip bar)
  probeSlipBps: number; // probes are tiny and must fill to count, so they tolerate more slippage
  maxProbesOpen: number;
  windowSeconds: number; // expected window length in block time, for pacing
}

// Tuned on the kit's dev window with the local replay engine: short tape, small
// single entries, tight exits. Bigger stakes and longer holds bled steadily there —
// round-trip fees run near 3% of a small position, so the sleeve trades small, exits
// fast, never re-enters a mint, and lets the probes carry the breadth guardrail.
export const FLOW_PARAMS: FlowParams = {
  tapeWindow: 24,
  tapeKeep: 110,
  minAgeSlots: 60,
  minRealSol: 1.2,
  maxRealSol: 70,
  minNetSol: 0.3,
  minBuyTrades: 4,
  minDistinctBuyers: 4,
  minRise: 0.02,
  maxRise: 0.6,
  nearHighShare: 0.93,
  accelShare: 0.6,
  maxTopBuyerShare: 0.65,
  firstBuySol: 0.02,
  addBuySol: 0.13,
  maxStakeSol: 0.02,
  minOrderSol: 0.011,
  addStepRise: 0.025,
  buySlipBps: 1500,
  stopLossShare: 0.08,
  trailArmShare: 0.1,
  trailDropShare: 0.08,
  fadeWindow: 24,
  fadeNetSol: 2,
  drainRealSol: 0.4,
  maxHoldSlots: 300,
  reentryWaitSlots: 200,
  maxEntriesPerMint: 1,
  maxMainPositions: 3,
  maxExposureSol: 4.5,
  probeTargetCoins: 26,
  probeSol: 0.013,
  probeSlipBps: 3000,
  maxProbesOpen: 2,
  windowSeconds: 21_600,
};

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintTape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  exitedAt: number;
}

interface OpenTrade {
  openedSlot: number;
  peakValueSol: number;
  committedSol: number;
  lastBuyPrice: number;
  sellSent: boolean;
  anyFill: boolean;
  lastValueSol: number;
}

/** Net SOL flow (buys minus sells) on a tape over the last `span` slots before `now`. */
function netFlow(tape: MintTape, now: number, span: number): number {
  let net = 0;
  for (let i = tape.trades.length - 1; i >= 0; i--) {
    const tr = tape.trades[i]!;
    if (tr.slot <= now - span) break;
    net += tr.isBuy ? tr.sol : -tr.sol;
  }
  return net;
}

/** True when the entry tape shows accelerating, broad-based buying near the window high. */
function entryLooksGood(p: FlowParams, tape: MintTape, now: number, realSol: number): boolean {
  if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
  if (tape.createdSlot === null || now - tape.createdSlot < p.minAgeSlots) return false;
  const from = now - p.tapeWindow;
  const mid = now - p.tapeWindow / 2;
  let buyTotal = 0;
  let sellTotal = 0;
  let buyCount = 0;
  let oldNet = 0;
  let newNet = 0;
  let basePrice = -1;
  let highPrice = 0;
  let lastPrice = 0;
  const perBuyer = new Map<string, number>();
  for (const tr of tape.trades) {
    if (tr.slot <= from) {
      basePrice = tr.price;
      continue;
    }
    if (basePrice < 0) basePrice = tr.price;
    const signed = tr.isBuy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) oldNet += signed;
    else newNet += signed;
    if (tr.isBuy) {
      buyTotal += tr.sol;
      buyCount++;
      perBuyer.set(tr.user, (perBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellTotal += tr.sol;
    }
    if (tr.price > highPrice) highPrice = tr.price;
    lastPrice = tr.price;
  }
  if (buyCount < p.minBuyTrades || perBuyer.size < p.minDistinctBuyers) return false;
  if (buyTotal - sellTotal < p.minNetSol) return false;
  if (basePrice <= 0 || lastPrice <= 0 || highPrice <= 0) return false;
  const rise = lastPrice / basePrice - 1;
  if (rise < p.minRise || rise > p.maxRise) return false;
  if (lastPrice < highPrice * p.nearHighShare) return false;
  if (newNet <= 0 || newNet < p.accelShare * oldNet) return false;
  let biggest = 0;
  for (const v of perBuyer.values()) if (v > biggest) biggest = v;
  if (biggest > p.maxTopBuyerShare * buyTotal) return false;
  return true;
}

export function createFlowBot(p: FlowParams = FLOW_PARAMS) {
  const tapes = new Map<Pubkey, MintTape>();
  const open = new Map<Pubkey, OpenTrade>();
  const probes = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  const boughtEver = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const tapeFor = (mint: Pubkey): MintTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: null, trades: [], entries: 0, exitedAt: -1_000_000_000 };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tradedThisSlot = new Set<Pubkey>();

      // Learn from fills: a filled sell of a mint we fully held completes a round trip.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') boughtEver.add(f.mint);
        if (f.side === 'sell' && boughtEver.has(f.mint)) roundTripped.add(f.mint);
      }

      // Fold this batch's events into the tapes.
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const tape = tapeFor(e.mint);
          tape.trades.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol: Number(e.sol_amount) / SOL,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          tradedThisSlot.add(e.mint);
        }
      }
      for (const mint of tradedThisSlot) {
        const tape = tapes.get(mint)!;
        let drop = 0;
        while (drop < tape.trades.length && tape.trades[drop]!.slot <= now - p.tapeKeep) drop++;
        if (drop > 0) tape.trades.splice(0, drop);
      }

      const orderCap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / SOL;
      const markByMint = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);
      const orders: OrderInput[] = [];

      // ---- exits: every held momentum position is checked against the exit rules ----
      for (const [mint, pos] of state.positions) {
        if (probes.has(mint)) continue; // probes exit in their own block below
        let held = open.get(mint);
        if (held === undefined) {
          held = { openedSlot: now, peakValueSol: 0, committedSol: Number(pos.cost_lamports) / SOL, lastBuyPrice: 0, sellSent: false, anyFill: true, lastValueSol: 0 };
          open.set(mint, held);
        }
        held.anyFill = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mark = markByMint.get(mint);
        const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const realSol = (mark ? Number(mark.real_quote_reserves) : Number(curve.real_quote_reserves)) / SOL;
        const tokens = Number(pos.token_amount);
        const valueSol = ((tokens * vq) / (vt + tokens) / SOL) * (1 - CURVE_FEE) - txSol;
        const costSol = Number(pos.cost_lamports) / SOL;
        if (valueSol > held.peakValueSol) held.peakValueSol = valueSol;
        held.lastValueSol = valueSol;

        let exit = held.sellSent;
        if (!exit && valueSol < costSol * (1 - p.stopLossShare)) exit = true;
        if (!exit && held.peakValueSol >= costSol * (1 + p.trailArmShare) && valueSol < held.peakValueSol * (1 - p.trailDropShare)) exit = true;
        if (!exit && netFlow(tapeFor(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && realSol < p.drainRealSol) exit = true;
        if (!exit && now - held.openedSlot > p.maxHoldSlots) exit = true;
        if (!exit) continue;
        held.sellSent = true;
        if (pendingMints.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }
      // Forget positions that are gone (sold, completed or flattened by the harness).
      for (const [mint, held] of open) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        open.delete(mint);
        const tape = tapeFor(mint);
        if (held.anyFill) tape.exitedAt = now;
        else tape.entries = Math.max(0, tape.entries - 1);
      }

      // ---- probes: sell a probe position as soon as its buy has landed ----
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- entries and pyramid adds, only on mints that traded this slot ----
      let freeSol = Number(state.freeCashLamports()) / SOL;
      let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposureSol = 0;
      for (const [mint, held] of open) {
        const pos = state.positions.get(mint);
        exposureSol += Math.max(held.committedSol, pos ? Number(pos.cost_lamports) / SOL : 0);
      }
      for (const mint of tradedThisSlot) {
        if (orders.length >= orderCap) break;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const tape = tapes.get(mint);
        if (tape === undefined) continue;
        const held = open.get(mint);
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        let wantSol: number;
        if (held === undefined) {
          if (freeSlots <= 0) continue;
          if (open.size >= p.maxMainPositions + p.maxProbesOpen) continue;
          let mainCount = 0;
          for (const m of open.keys()) if (!probes.has(m)) mainCount++;
          if (mainCount >= p.maxMainPositions) continue;
          if (tape.entries >= p.maxEntriesPerMint) continue;
          if (now - tape.exitedAt < p.reentryWaitSlots) continue;
          if (!entryLooksGood(p, tape, now, realSol)) continue;
          wantSol = Math.min(p.firstBuySol, p.maxStakeSol);
        } else {
          if (held.sellSent || !held.anyFill) continue;
          if (held.committedSol >= p.maxStakeSol - p.minOrderSol) continue;
          if (held.lastBuyPrice > 0 && price < held.lastBuyPrice * (1 + p.addStepRise)) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (held.lastValueSol < Number(pos.cost_lamports) / SOL) continue;
          if (netFlow(tape, now, p.tapeWindow) < 0) continue;
          if (realSol > p.maxRealSol) continue;
          wantSol = Math.min(p.addBuySol, p.maxStakeSol - held.committedSol);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        let amountSol = Math.min(capSol, wantSol, p.maxExposureSol - exposureSol);
        if (amountSol > freeSol - txSol) amountSol = freeSol - txSol;
        if (amountSol < p.minOrderSol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amountSol * SOL)), max_slippage_bps: p.buySlipBps });
        freeSol -= amountSol + txSol;
        exposureSol += amountSol;
        if (held === undefined) {
          open.set(mint, { openedSlot: now, peakValueSol: 0, committedSol: amountSol, lastBuyPrice: price, sellSent: false, anyFill: false, lastValueSol: 0 });
          tape.entries++;
          freeSlots--;
        } else {
          held.committedSol += amountSol;
          held.lastBuyPrice = price;
        }
      }

      // ---- breadth pacing: open a probe when round-tripped coins lag the clock ----
      if (
        probes.size < p.maxProbesOpen &&
        freeSlots > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null &&
        orders.length < orderCap
      ) {
        const elapsedShare = Math.min(1, Math.max(0, (lastBlockTime - firstBlockTime) / p.windowSeconds));
        const coinsDue = Math.ceil(p.probeTargetCoins * elapsedShare);
        if (roundTripped.size + probes.size < coinsDue) {
          // A probe curve needs enough real SOL that the 1%-of-reserve order cap
          // clears the probe size with room to spare.
          const minProbeReal = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of tradedThisSlot) {
            if (orders.length >= orderCap || probes.size >= p.maxProbesOpen) break;
            if (open.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (roundTripped.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / SOL < minProbeReal * 1.6) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * SOL)), max_slippage_bps: p.probeSlipBps });
            probes.add(mint);
            freeSol -= p.probeSol + txSol;
            freeSlots--;
          }
        }
      }

      return orders;
    },
  };
}
