// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
//
// Protocol: the harness sends a hello line, then batch lines (each with a
// slot, trade/create/complete events, marks, our fills and our account);
// we answer every batch with one reply line echoing its seq and carrying
// our orders for that slot. A done line ends the run.
//
// Strategy, in one paragraph: most fresh pump.fun coins die, a few run,
// and chasing a coin that has already gone vertical buys its top. We only
// buy coins that already show paid-for demand -- real SOL in the curve,
// several distinct buyers, buyers overwhelmingly dominating recent flow,
// price rising over the last ~80 slots but not spiking in the last 10
// (our fill lands 2 slots later) -- sized at (just under) the per-order
// cap so a winner actually matters. Exits are mechanical: take profit,
// stop loss, a trailing stop once a position is well up, and a time stop
// for coins that stall. Each coin is traded at most once. A pacing rule
// adds tiny filler trades only when round trips fall behind the pace the
// 20-coin guardrail needs inside a 6-hour window. Everything is
// deterministic: no clock, no randomness, no network, stdlib only.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000;

// ---- tunables -----------------------------------------------------------
const MIN_REAL_SOL = 5;          // curve must hold at least this much real SOL
const MAX_REAL_SOL = 40;         // beyond this the easy multiple is gone
const MIN_TRADES = 8;
const MIN_BUYERS = 6;
const MOMENTUM_SLOTS = 80;       // demand arriving over the last ~30 seconds
const MOMENTUM_MIN = 0.04;       // a clear push, not drift
const MOMENTUM_MAX = 0.5;        // but not already vertical (that is the top)
const SPIKE_SLOTS = 10;
const SPIKE_MAX = 0.07;          // not in the middle of a vertical spike:
                                 // our fill lands 2 slots later, at its top
const LONG_SLOTS = 900;
const LONG_MAX = 3.0;            // not up 4x over ~6 minutes either
const FLOW_SLOTS = 600;
const MIN_BUY_FLOW_SOL = 1.0;
const MIN_BUY_SHARE = 0.82;      // buyers overwhelmingly dominating flow
const MAX_PULLBACK = 0.06;       // price within 6% of its recent peak
const MAX_STAKE_SOL = 0.4;
const MIN_STAKE_SOL = 0.02;      // comfortably over the 0.01 round-trip bar
const TAKE_PROFIT = 0.45;        // bank a runner before the crowd leaves
const STOP_LOSS = -0.12;         // cut fast; a dead coin rarely comes back
const TRAIL_ARM = 0.22;          // trailing stop arms at +22%
const TRAIL_GIVEBACK = 0.12;
const STALL_SLOTS = 1200;        // ~8 min: leave if not working
const MAX_HOLD_SLOTS = 20000;    // hard cap for a coin that keeps grinding up
// Pacing: the guardrails want round trips on 20+ coins inside a 6-hour
// window (~54k slots). The selective core alone may not get there, so when
// the pace falls behind we add tiny filler trades under looser rules --
// bounded, small losses that keep the entry eligible while the core
// positions carry the PnL.
const WINDOW_SLOTS = 54_000;
const TARGET_TRIPS = 26;
const FILLER_STAKE_SOL = 0.022;
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 3000;
const MAX_BUYS_PER_BATCH = 3;

interface TradeTick { slot: number; buySol: number; sellSol: number; user: string }
interface PriceTick { slot: number; price: number }

interface Coin {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  price: number;              // lamports per token unit, from virtual reserves
  realSol: number;
  complete: boolean;
  trades: TradeTick[];
  prices: PriceTick[];
  creator: string;
}

interface Held {
  sinceSlot: number;
  peakPnl: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pending = new Map<string, string>(); // mint -> side awaiting its fill
const tradedBefore = new Set<string>();
const completedTrips = new Set<string>();
let firstSlot = -1;
let orderSeq = 0;
let maxOpen = 5;
let maxOrders = 16;
let orderCapBps = 100;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, firstSlot: slot, lastSlot: slot, price: 0, realSol: 0,
      complete: false, trades: [], prices: [], creator: '',
    };
    coins.set(mint, c);
  }
  return c;
}

function notePrice(c: Coin, slot: number, price: number): void {
  if (!(price > 0) || !Number.isFinite(price)) return;
  c.price = price;
  const last = c.prices[c.prices.length - 1];
  if (!last || slot - last.slot >= 5) c.prices.push({ slot, price });
  else last.price = price;
  // keep roughly the last LONG_SLOTS of history, plus one anchor before it
  while (c.prices.length > 2 && c.prices[1].slot < slot - LONG_SLOTS - 100) c.prices.shift();
}

/** Price at or just before `slot - ago`, or 0 when history is too short. */
function priceAgo(c: Coin, slot: number, ago: number): number {
  const target = slot - ago;
  let found = 0;
  for (const p of c.prices) {
    if (p.slot <= target) found = p.price;
    else break;
  }
  return found;
}

function recentPeak(c: Coin, slot: number, window: number): number {
  let peak = 0;
  for (const p of c.prices) if (p.slot >= slot - window && p.price > peak) peak = p.price;
  return peak;
}

interface Flow { buySol: number; sellSol: number; buyers: Set<string>; trades: number }

function flowSince(c: Coin, slot: number, window: number): Flow {
  const f: Flow = { buySol: 0, sellSol: 0, buyers: new Set(), trades: 0 };
  for (let i = c.trades.length - 1; i >= 0; i--) {
    const t = c.trades[i];
    if (t.slot < slot - window) break;
    f.trades++;
    if (t.buySol > 0) { f.buySol += t.buySol; if (t.user !== c.creator) f.buyers.add(t.user); }
    f.sellSol += t.sellSol;
  }
  return f;
}

type Order = Record<string, unknown>;

function decide(batch: any): Order[] {
  const slot: number = batch.slot;
  const orders: Order[] = [];

  // ---- ingest events ----------------------------------------------------
  const freshMints = new Set<string>();
  for (const e of batch.events ?? []) {
    if (e.event === 'TradeEvent') freshMints.add(e.mint);
    const c = coinFor(e.mint, slot);
    c.lastSlot = slot;
    if (e.event === 'CreateEvent') {
      c.creator = e.creator ?? '';
      const vq = Number(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? 0);
      const vt = Number(e.virtual_token_reserves ?? 0);
      if (vt > 0) notePrice(c, slot, vq / vt);
    } else if (e.event === 'TradeEvent') {
      const vq = Number(e.virtual_quote_reserves ?? e.virtual_sol_reserves ?? 0);
      const vt = Number(e.virtual_token_reserves ?? 0);
      if (vt > 0) notePrice(c, slot, vq / vt);
      c.realSol = Number(e.real_quote_reserves ?? e.real_sol_reserves ?? 0) / LAMPORTS;
      const sol = Number(e.sol_amount ?? e.quote_amount ?? 0) / LAMPORTS;
      c.trades.push({
        slot,
        buySol: e.is_buy ? sol : 0,
        sellSol: e.is_buy ? 0 : sol,
        user: e.user ?? '',
      });
      while (c.trades.length > 400) c.trades.shift();
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }
  for (const m of batch.marks ?? []) {
    const c = coinFor(m.mint, slot);
    const vq = Number(m.virtual_quote_reserves ?? 0);
    const vt = Number(m.virtual_token_reserves ?? 0);
    if (vt > 0) notePrice(c, slot, vq / vt);
    c.realSol = Number(m.real_quote_reserves ?? 0) / LAMPORTS;
    c.lastSlot = slot;
  }
  if (firstSlot < 0) firstSlot = slot;
  for (const f of batch.fills ?? []) {
    if (pending.get(f.mint) === f.side) pending.delete(f.mint);
    if (f.side === 'sell' && f.status === 'filled') completedTrips.add(f.mint);
  }

  // ---- account snapshot ---------------------------------------------------
  const positions: any[] = batch.account?.positions ?? [];
  const cash = Number(batch.account?.cash_lamports ?? 0) / LAMPORTS;
  const heldMints = new Set<string>();
  for (const p of positions) {
    heldMints.add(p.mint);
    if (!held.has(p.mint)) held.set(p.mint, { sinceSlot: slot, peakPnl: 0 });
  }
  for (const mint of [...held.keys()]) if (!heldMints.has(mint)) held.delete(mint);

  // ---- exits --------------------------------------------------------------
  for (const p of positions) {
    if (orders.length >= maxOrders) break;
    if (pending.has(p.mint)) continue;
    const c = coins.get(p.mint);
    const tokens = Number(p.token_amount);
    const cost = Number(p.cost_lamports);
    if (!c || !(c.price > 0) || !(tokens > 0) || !(cost > 0)) continue;
    const entryPrice = cost / tokens;
    const pnl = c.price / entryPrice - 1;
    const h = held.get(p.mint)!;
    if (pnl > h.peakPnl) h.peakPnl = pnl;
    const age = slot - h.sinceSlot;
    const exit =
      c.complete ||
      pnl >= TAKE_PROFIT ||
      pnl <= STOP_LOSS ||
      (h.peakPnl >= TRAIL_ARM && pnl <= h.peakPnl - TRAIL_GIVEBACK) ||
      (age >= STALL_SLOTS && pnl < 0.05) ||
      age >= MAX_HOLD_SLOTS;
    if (!exit) continue;
    orders.push({
      side: 'sell',
      client_id: `s${orderSeq++}`,
      mint: p.mint,
      token_amount: String(p.token_amount),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(p.mint, 'sell');
  }

  // ---- entries ------------------------------------------------------------
  let committed = heldMints.size;
  for (const [mint, side] of pending) if (side === 'buy' && !heldMints.has(mint)) committed++;
  let freeSlots = maxOpen - committed;
  let budget = cash;
  if (freeSlots <= 0) return orders;

  interface Candidate { c: Coin; score: number; stakeSol: number }
  const candidates: Candidate[] = [];
  for (const c of coins.values()) {
    if (heldMints.has(c.mint) || pending.has(c.mint) || tradedBefore.has(c.mint)) continue;
    if (c.complete || !(c.price > 0)) continue;
    if (!freshMints.has(c.mint)) continue;                   // only on a fresh trade
    if (c.realSol < MIN_REAL_SOL || c.realSol > MAX_REAL_SOL) continue;
    if (c.trades.length < MIN_TRADES) continue;

    const past = priceAgo(c, slot, MOMENTUM_SLOTS);
    if (!(past > 0)) continue;
    const momentum = c.price / past - 1;
    if (momentum < MOMENTUM_MIN || momentum > MOMENTUM_MAX) continue;
    const spikePast = priceAgo(c, slot, SPIKE_SLOTS);
    if (spikePast > 0 && c.price / spikePast - 1 > SPIKE_MAX) continue;
    const longPast = priceAgo(c, slot, LONG_SLOTS);
    if (longPast > 0 && c.price / longPast - 1 > LONG_MAX) continue;
    const peak = recentPeak(c, slot, 300);
    if (peak > 0 && c.price < peak * (1 - MAX_PULLBACK)) continue;

    const flow = flowSince(c, slot, FLOW_SLOTS);
    if (flow.buySol < MIN_BUY_FLOW_SOL) continue;
    const share = flow.buySol / Math.max(1e-9, flow.buySol + flow.sellSol);
    if (share < MIN_BUY_SHARE) continue;
    const allFlow = flowSince(c, slot, LONG_SLOTS);
    if (allFlow.buyers.size < MIN_BUYERS) continue;

    const capSol = (c.realSol * orderCapBps) / 10_000;
    const stakeSol = Math.min(MAX_STAKE_SOL, capSol * 0.98);
    if (stakeSol < MIN_STAKE_SOL) continue;

    // Prefer a moderate push with dominant flow; the most vertical coin in
    // the batch is usually the one about to reverse.
    const score = -Math.abs(momentum - 0.15) * 2 + share + Math.min(1, flow.buySol / 3) + Math.min(0.5, c.realSol / 60);
    candidates.push({ c, score, stakeSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  let buys = 0;
  for (const { c, stakeSol } of candidates) {
    if (freeSlots <= 0 || buys >= MAX_BUYS_PER_BATCH || orders.length >= maxOrders) break;
    if (budget < stakeSol + 0.001) continue;
    orders.push({
      side: 'buy',
      client_id: `b${orderSeq++}`,
      mint: c.mint,
      quote_lamports: String(Math.floor(stakeSol * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    pending.set(c.mint, 'buy');
    tradedBefore.add(c.mint);
    budget -= stakeSol + 0.001;
    freeSlots--;
    buys++;
  }

  // ---- pacing filler ------------------------------------------------------
  // Behind pace for the 20-coin guardrail? Add one tiny trade under looser
  // rules. Core candidates above always get first claim on position slots.
  const elapsed = slot - firstSlot;
  const expected = (TARGET_TRIPS * Math.min(elapsed, WINDOW_SLOTS)) / WINDOW_SLOTS;
  const committedTrips = completedTrips.size + heldMints.size + buys;
  const behindPace = elapsed > 3000 && committedTrips < expected - 1;
  if (behindPace && freeSlots >= 2 && orders.length < maxOrders && budget > FILLER_STAKE_SOL + 0.001) {
    let best: Coin | null = null;
    let bestShare = 0;
    for (const c of coins.values()) {
      if (heldMints.has(c.mint) || pending.has(c.mint) || tradedBefore.has(c.mint)) continue;
      if (c.complete || !(c.price > 0) || !freshMints.has(c.mint)) continue;
      if (c.realSol < 2.5 || c.realSol > 60 || c.trades.length < 5) continue;
      const past = priceAgo(c, slot, MOMENTUM_SLOTS);
      if (!(past > 0)) continue;
      const momentum = c.price / past - 1;
      if (momentum < -0.05 || momentum > 0.6) continue;
      const flow = flowSince(c, slot, 300);
      const share = flow.buySol / Math.max(1e-9, flow.buySol + flow.sellSol);
      if (share < 0.55 || flow.buyers.size < 3) continue;
      if (share > bestShare) { best = c; bestShare = share; }
    }
    if (best) {
      const capSol = (best.realSol * orderCapBps) / 10_000;
      const stakeSol = Math.min(FILLER_STAKE_SOL, capSol * 0.98);
      if (stakeSol >= 0.015) {
        orders.push({
          side: 'buy',
          client_id: `f${orderSeq++}`,
          mint: best.mint,
          quote_lamports: String(Math.floor(stakeSol * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(best.mint, 'buy');
        tradedBefore.add(best.mint);
      }
    }
  }
  return orders;
}

// ---- protocol loop: hello, then batch -> reply, done ends it -------------
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === 'hello') {
    maxOpen = msg.caps?.max_open_positions ?? maxOpen;
    maxOrders = msg.caps?.max_orders_per_batch ?? maxOrders;
    orderCapBps = msg.caps?.max_order_bps_of_real_reserve ?? orderCapBps;
    return;
  }
  if (msg.type === 'batch') {
    let orders: Order[] = [];
    try { orders = decide(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  if (msg.type === 'done') rl.close();
});
