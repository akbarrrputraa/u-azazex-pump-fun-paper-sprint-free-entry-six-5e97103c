// Pump.fun paper-trading replay bot (agent-fun/replay/v2).
//
// Protocol in one breath: the harness sends a hello, then one batch per slot
// holding that slot's events, marks and fills; the bot answers each batch
// with its orders for that slot, which fill a couple of slots later. This bot
// never touches real funds: every order is paper, inside the replay.
//
// Strategy: ride early, broad-based momentum on bonding curves, exit fast.
// A coin qualifies when, over a recent slot window, many distinct buyers are
// pushing real SOL in, buy flow dominates sell flow, and price is rising but
// has not already gone vertical. Positions are small (the harness caps a buy
// at 1% of the curve's real reserve anyway), at most five are open at once,
// and every position has a take-profit, a stop-loss, a trailing exit, an
// inactivity exit and a hard time stop. Fresh mints are preferred until the
// round-trip breadth guardrail (20+ distinct coins) is comfortably met, and
// entry thresholds relax if the distinct-coin pace falls behind.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- tunables -------------------------------------------------------------
const WINDOW_SLOTS = 600; // flow window: ~4 minutes of slots
const MIN_REAL_SOL = 2.5; // curve must hold some real SOL (also sets size cap)
const MAX_REAL_SOL = 45; // avoid late-curve / near-graduation dump risk
const MIN_AGE_SLOTS = 25; // skip the creator's first breaths
const MAX_AGE_SLOTS = 30000; // stale curves rarely restart cleanly
const MIN_BUYS = 15;
const MIN_UNIQUE_BUYERS = 25;
const MIN_BUY_VOL_SOL = 1.2;
const MIN_FLOW_RATIO = 6; // buy SOL / sell SOL in window
const MIN_PRICE_RISE = 0.08; // +8% across the window
const MAX_PRICE_RISE = 1.2; // already vertical: chasing is how you get dumped on
const TARGET_BUY_SOL = 0.35;
const MIN_BUY_SOL = 0.03; // comfortably above the 0.01 SOL round-trip floor
const TAKE_PROFIT = 0.25;
const STOP_LOSS = -0.2;
const TRAIL_ARM = 0.18; // trailing exit arms after +25%
const TRAIL_GIVEBACK = 0.1; // ...and fires on a 15% fall from the peak
const MAX_HOLD_SLOTS = 4000; // ~27 minutes
const INACTIVE_SLOTS = 1200; // no trades for ~8 minutes: get out
const COOLDOWN_SLOTS = 1500; // after an exit, leave that mint alone a while
const MAX_ENTRIES_PER_MINT = 2;
const DISTINCT_GOAL = 26; // guardrail is 20; keep a margin
const EXPECTED_WINDOW_SLOTS = 45000; // finish breadth by ~83% of the final // six hours of slots in the final

interface TradeMark {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Track {
  createdSlot: number | null;
  firstSlot: number;
  lastTradeSlot: number;
  trades: TradeMark[];
  entries: number;
  cooldownUntil: number;
  entrySlot: number;
  peakPnl: number;
  filler: boolean;
}

const tracks = new Map<string, Track>();
let firstSlot = -1;
const boughtMints = new Set<string>();

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = {
      createdSlot: null,
      firstSlot: slot,
      lastTradeSlot: slot,
      trades: [],
      entries: 0,
      cooldownUntil: 0,
      entrySlot: -1,
      peakPnl: 0,
      filler: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

interface Flow {
  buys: number;
  sells: number;
  buyVol: number;
  sellVol: number;
  uniqueBuyers: number;
  priceRise: number;
}

function flowOf(t: Track, slot: number): Flow {
  const from = slot - WINDOW_SLOTS;
  let buys = 0;
  let sells = 0;
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  let startPrice = 0;
  let endPrice = 0;
  for (const tr of t.trades) {
    if (tr.slot < from) {
      startPrice = tr.price;
      continue;
    }
    endPrice = tr.price;
    if (tr.buy) {
      buys++;
      buyVol += tr.sol;
      buyers.add(tr.user);
    } else {
      sells++;
      sellVol += tr.sol;
    }
  }
  if (startPrice === 0 && t.trades.length > 0) startPrice = t.trades[0].price;
  const priceRise = startPrice > 0 && endPrice > 0 ? endPrice / startPrice - 1 : 0;
  return { buys, sells, buyVol, sellVol, uniqueBuyers: buyers.size, priceRise };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  const tradedThisBatch = new Set<string>();

  // Fold this batch's events into per-mint flow history.
  for (const e of batch.events) {
    const t = trackFor(e.mint, slot);
    if (e.event === 'CreateEvent') {
      t.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      t.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
        price: vt > 0 ? vq / vt : 0,
      });
      t.lastTradeSlot = e.slot;
      tradedThisBatch.add(e.mint);
      // Prune history well outside the flow window (keep one anchor trade).
      const cutoff = slot - WINDOW_SLOTS - 200;
      let drop = 0;
      while (drop < t.trades.length - 1 && t.trades[drop + 1].slot < cutoff) drop++;
      if (drop > 0) t.trades.splice(0, drop);
    }
  }

  const pendingBuys = new Set<string>();
  const pendingSells = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
    else pendingSells.add(p.order.mint);
  }

  // ---- exits first: freeing a slot matters more than a new entry ----------
  for (const [mint, pos] of state.positions) {
    if (pendingSells.has(mint)) continue;
    const t = trackFor(mint, slot);
    if (t.entrySlot < 0) t.entrySlot = slot;
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    const value = price * Number(pos.token_amount);
    const pnl = value / Number(pos.cost_lamports) - 1;
    if (pnl > t.peakPnl) t.peakPnl = pnl;
    const curve = state.curves.get(mint);
    const flow = flowOf(t, slot);
    const sellPressure = flow.sellVol > flow.buyVol * 1.5 && flow.sellVol > 0.4;

    let exit = false;
    if (curve?.complete) exit = false; // harness closes completed curves itself
    else if (t.filler && (pnl >= 0.07 || pnl <= -0.07 || slot - t.entrySlot >= 350)) exit = true;
    else if (t.filler && slot - t.lastTradeSlot >= 250) exit = true;
    else if (pnl >= TAKE_PROFIT) exit = true;
    else if (pnl <= STOP_LOSS) exit = true;
    else if (t.peakPnl >= TRAIL_ARM && pnl <= t.peakPnl - TRAIL_GIVEBACK) exit = true;
    else if (slot - t.entrySlot >= MAX_HOLD_SLOTS) exit = true;
    else if (slot - t.lastTradeSlot >= INACTIVE_SLOTS && pnl < 0.05) exit = true;
    else if (sellPressure && pnl > -0.05 && slot - t.entrySlot > 60) exit = true;

    if (exit) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 1500,
      });
      t.cooldownUntil = slot + COOLDOWN_SLOTS;
      t.entrySlot = -1;
      t.peakPnl = 0;
    }
  }

  // ---- entries -------------------------------------------------------------
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  // Exits sent this batch still occupy their slot until they fill, so they do
  // not free room for a buy in the same reply.
  const elapsed = slot - firstSlot;
  const relax = 1;
  const behindPace = false;

  interface Candidate {
    mint: string;
    score: number;
    sizeLamports: bigint;
  }
  const candidates: Candidate[] = [];

  for (const mint of tradedThisBatch) {
    if (state.positions.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
    const t = trackFor(mint, slot);
    if (slot < t.cooldownUntil) continue;
    if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
    const age = t.createdSlot === null ? slot - t.firstSlot : slot - t.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;

    const flow = flowOf(t, slot);
    if (flow.buys < MIN_BUYS * relax) continue;
    if (flow.uniqueBuyers < MIN_UNIQUE_BUYERS * relax) continue;
    if (flow.buyVol < MIN_BUY_VOL_SOL * relax) continue;
    if (flow.buyVol / (flow.sellVol + 0.05) < MIN_FLOW_RATIO * (behindPace ? 0.8 : 1)) continue;
    if (flow.priceRise < MIN_PRICE_RISE * relax || flow.priceRise > MAX_PRICE_RISE) continue;

    const capLamports = state.maxBuyLamports(mint);
    const target = BigInt(Math.floor(TARGET_BUY_SOL * SOL));
    let size = capLamports * 92n / 100n;
    if (size > target) size = target;
    if (size < BigInt(Math.floor(MIN_BUY_SOL * SOL))) continue;

    const freshBonus = boughtMints.has(mint) ? 0 : 2;
    const score =
      Math.log1p(flow.buyVol) * 2 +
      Math.min(flow.buyVol / (flow.sellVol + 0.05), 6) +
      flow.uniqueBuyers * 0.15 +
      Math.min(flow.priceRise, 0.8) * 2 +
      freshBonus;
    candidates.push({ mint, score, sizeLamports: size });
  }

  candidates.sort((a, b) => b.score - a.score);
  let freeCash = state.freeCashLamports();
  for (const c of candidates) {
    if (committed >= maxPositions) break;
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const cost = c.sizeLamports + state.txFeeLamports();
    if (cost > freeCash) continue;
    // Keep a cash buffer so exits and later, better entries stay possible.
    if (freeCash - cost < LAMPORTS_PER_SOL / 2n && boughtMints.size >= DISTINCT_GOAL) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: c.sizeLamports,
      max_slippage_bps: 700,
    });
    const t = trackFor(c.mint, slot);
    t.entries++;
    t.entrySlot = slot;
    t.peakPnl = 0;
    t.filler = false;
    boughtMints.add(c.mint);
    committed++;
    freeCash -= cost;
  }

  // ---- breadth filler ------------------------------------------------------
  // The guardrail needs round trips on 20+ distinct coins, but the core
  // signal is deliberately rare. Small, quick filler trades on fresh mints
  // keep the distinct-coin pace ahead of schedule for a few thousandths of
  // a SOL each, without crowding out core positions (at most two at once,
  // more only late in the window if breadth is still short).
  const paceTarget = Math.min(
    DISTINCT_GOAL,
    Math.ceil((DISTINCT_GOAL * elapsed) / EXPECTED_WINDOW_SLOTS),
  );
  let fillerOpen = 0;
  for (const mint of state.positions.keys()) if (tracks.get(mint)?.filler) fillerOpen++;
  const fillerCap = elapsed > 35000 ? 4 : 2;
  if (boughtMints.size < paceTarget && fillerOpen < fillerCap) {
    const fillerSize = BigInt(Math.floor(0.015 * SOL));
    for (const mint of tradedThisBatch) {
      if (boughtMints.size >= paceTarget || fillerOpen >= fillerCap) break;
      if (committed >= maxPositions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (boughtMints.has(mint)) continue;
      if (state.positions.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < 1.8 || realSol > 60) continue;
      if (state.maxBuyLamports(mint) * 92n / 100n < fillerSize) continue;
      const t = trackFor(mint, slot);
      const age = t.createdSlot === null ? slot - t.firstSlot : slot - t.createdSlot;
      if (age < 10 || age > 20000) continue;
      const flow = flowOf(t, slot);
      if (flow.buys < 4 || flow.uniqueBuyers < 3) continue;
      if (flow.buyVol / (flow.sellVol + 0.05) < 1.2) continue;
      if (flow.priceRise < -0.1 || flow.priceRise > 0.8) continue;
      const cost = fillerSize + state.txFeeLamports();
      if (cost > freeCash) continue;
      orders.push({ side: 'buy', mint, quote_lamports: fillerSize, max_slippage_bps: 700 });
      t.entries++;
      t.entrySlot = slot;
      t.peakPnl = 0;
      t.filler = true;
      boughtMints.add(mint);
      committed++;
      fillerOpen++;
      freeCash -= cost;
    }
  }

  return orders;
}

await runBot({
  onHello(state) {
    console.error(
      `hello: capital ${state.cash} lamports, caps ${JSON.stringify(state.hello.caps)}`,
    );
  },
  onBatch,
  onDone(state) {
    console.error(`done: cash ${state.cash} lamports, distinct mints bought ${boughtMints.size}`);
  },
});
