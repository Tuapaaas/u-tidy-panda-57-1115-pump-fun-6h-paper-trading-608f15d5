// Smart-wallet scoreboard bot for the pumpfun-replay/v2 harness.
//
// Idea: instead of chasing price moves directly, this bot grades the wallets
// trading in the same replay window. Every meaningful buy is remembered and,
// a few hundred slots later, scored by its markout (how the curve price moved
// after that wallet bought). Wallets that repeatedly buy before rises earn a
// positive score; only fresh buys from those proven wallets are followed,
// with small capped size, on curves that already have real SOL liquidity.
// A separate stream of tiny probe round trips on calm, liquid curves keeps
// the distinct-coins guardrail satisfied without risking much capital.
//
// Wire summary: the harness sends one hello line, then one batch per slot;
// this file answers each batch with orders (buys/sells) decided on that slot.
// Everything is deterministic: no clock, no randomness, no network, no logs.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const toSol = (lamports: bigint): number => Number(lamports) / SOL;

// ---- tuning constants (all sizes in SOL, all times in slots) ----
const MARKOUT_HORIZON = 250; // slots after a buy before grading the wallet
const SCORE_HALF_LIFE = 15000; // old wallet evidence decays with this half-life
const MIN_SCORED_BUY = 0.08; // ignore dust buys when grading wallets
const MAIN_RESERVE_MIN = 4; // followed coins need real liquidity behind them
const MAIN_RESERVE_MAX = 55; // ...but stay clear of near-graduation curves
const MAIN_MIN_AGE = 120;
const MAIN_MAX_TOTAL = 0.45; // per-coin cap across at most two tranches
const MAIN_MAX_POSITIONS = 3;
const STOP_RATIO = 0.87; // liquidation value vs cost: hard stop near -13%
const TAKE_PROFIT_RATIO = 1.3;
const TRAIL_ARM = 1.15; // trailing exit arms after +15%
const TRAIL_GIVEBACK = 0.12;
const MAIN_TIME_STOP = 3200;
const PROBE_SIZE = 0.016; // just above the 0.01 round-trip minimum
const PROBE_TARGET = 24; // completed distinct-coin round trips aimed for
const PROBE_MAX_CONCURRENT = 3;
const PROBE_HOLD = 10; // slots between probe fill and its sell order
const PROBE_MIN_GAP = 15; // slots between starting two probes
const EQUITY_FLOOR = 8.2; // stop opening main positions below this equity
const FEE_KEEP = 0.9875; // rough curve-fee haircut for liquidation estimates

interface WalletScore {
  samples: number; // decayed count of graded buys
  wins: number; // decayed count of graded buys with positive markout
  markout: number; // decayed sum of capped markout returns
  lastSlot: number;
}

interface PendingMarkout {
  wallet: string;
  mint: string;
  dueSlot: number;
  price0: number;
  weight: number;
}

interface FlowEvent {
  slot: number;
  sol: number;
  isBuy: boolean;
}

interface CoinInfo {
  creator: string | null;
  firstSlot: number;
  lastSlot: number;
  flow: FlowEvent[];
  prices: { slot: number; price: number }[];
  creatorDumpSlot: number; // last slot the creator sold hard, -1 if never
}

interface PositionMeta {
  kind: 'main' | 'probe';
  orderSlot: number;
  fillSlot: number; // -1 until the buy fill lands
  tranches: number;
  spentSol: number;
  peakRatio: number;
  followedWallet: string | null;
  followedBuySol: number;
  sellSent: boolean;
}

interface Signal {
  wallet: string;
  mint: string;
  sol: number;
  slot: number;
  score: number;
  samples: number;
  avgMarkout: number;
}

const wallets = new Map<string, WalletScore>();
const markoutQueue: PendingMarkout[] = [];
let markoutHead = 0;
const coins = new Map<string, CoinInfo>();
const metas = new Map<string, PositionMeta>();
const boughtMints = new Set<string>(); // buy fill of at least 0.01 SOL seen
const completedMints = new Set<string>(); // ...and a later sell fill: round trip
const probedMints = new Set<string>();
let firstSlot = -1;
let lastProbeStart = -100000;
let lastPruneSlot = -100000;

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

// What selling `tokens` would roughly return now: constant-product output on
// the virtual reserves, minus curve fees and the fixed transaction fee.
function liquidationSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  return Math.max(0, (gross * FEE_KEEP) / SOL - toSol(state.txFeeLamports()));
}

function decayedScore(wallet: string, slot: number): WalletScore {
  let w = wallets.get(wallet);
  if (!w) {
    w = { samples: 0, wins: 0, markout: 0, lastSlot: slot };
    wallets.set(wallet, w);
    return w;
  }
  const age = slot - w.lastSlot;
  if (age > 0) {
    const f = Math.pow(0.5, age / SCORE_HALF_LIFE);
    w.samples *= f;
    w.wins *= f;
    w.markout *= f;
    w.lastSlot = slot;
  }
  return w;
}

// Grade every buy whose markout horizon has arrived, using the latest curve
// price the batch state carries for that mint.
function gradeDueMarkouts(state: BotState, slot: number): void {
  while (markoutHead < markoutQueue.length && markoutQueue[markoutHead].dueSlot <= slot) {
    const m = markoutQueue[markoutHead++];
    const priceNow = curvePrice(state, m.mint);
    if (priceNow <= 0 || m.price0 <= 0) continue;
    const raw = priceNow / m.price0 - 1;
    const capped = Math.max(-0.5, Math.min(1.0, raw));
    const w = decayedScore(m.wallet, slot);
    w.samples += m.weight;
    if (capped > 0.01) w.wins += m.weight;
    w.markout += capped * m.weight;
  }
  if (markoutHead > 4096) {
    markoutQueue.splice(0, markoutHead);
    markoutHead = 0;
  }
}

function coinInfo(mint: string, slot: number): CoinInfo {
  let info = coins.get(mint);
  if (!info) {
    info = { creator: null, firstSlot: slot, lastSlot: slot, flow: [], prices: [], creatorDumpSlot: -1 };
    coins.set(mint, info);
  }
  return info;
}

// Recent buy/sell pressure on a coin over the last `window` slots.
function flowSums(info: CoinInfo, slot: number, window: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (let i = info.flow.length - 1; i >= 0; i--) {
    const e = info.flow[i];
    if (slot - e.slot > window) break;
    if (e.isBuy) buy += e.sol;
    else sell += e.sol;
  }
  return { buy, sell };
}

function priceChangeAgo(info: CoinInfo, slot: number, ago: number): number | null {
  const now = info.prices[info.prices.length - 1];
  if (!now) return null;
  for (let i = info.prices.length - 1; i >= 0; i--) {
    if (slot - info.prices[i].slot >= ago) {
      return info.prices[i].price > 0 ? now.price / info.prices[i].price - 1 : null;
    }
  }
  return null;
}

function prune(state: BotState, slot: number): void {
  if (slot - lastPruneSlot < 500) return;
  lastPruneSlot = slot;
  for (const [mint, info] of coins) {
    if (slot - info.lastSlot > 6000 && !state.positions.has(mint) && !metas.has(mint)) {
      coins.delete(mint);
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const signals: Signal[] = [];
    const followedExits = new Set<string>();

    // ---- learn from this batch's events before deciding orders ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const info = coinInfo(e.mint, e.slot);
        info.creator = e.creator;
        info.firstSlot = e.slot;
        info.lastSlot = e.slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const info = coinInfo(e.mint, e.slot);
      info.lastSlot = e.slot;
      if (!info.creator) info.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      info.flow.push({ slot: e.slot, sol, isBuy: e.is_buy });
      if (info.flow.length > 240) info.flow.splice(0, info.flow.length - 240);
      const price = curvePrice(state, e.mint);
      if (price > 0) {
        info.prices.push({ slot: e.slot, price });
        if (info.prices.length > 240) info.prices.splice(0, info.prices.length - 240);
      }
      const reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (!e.is_buy && e.user === info.creator && sol >= Math.max(0.3, reserveSol * 0.05)) {
        info.creatorDumpSlot = e.slot;
      }
      if (e.is_buy) {
        // Schedule this wallet for grading once the markout horizon passes.
        if (sol >= MIN_SCORED_BUY && price > 0 && markoutQueue.length - markoutHead < 30000) {
          markoutQueue.push({
            wallet: e.user,
            mint: e.mint,
            dueSlot: e.slot + MARKOUT_HORIZON,
            price0: price,
            weight: Math.min(2, Math.sqrt(sol / 0.25)),
          });
        }
        // A fresh buy is a candidate signal; its wallet is judged below,
        // after due markouts are graded, so the buy never grades itself.
        if (slot - e.slot <= 3 && e.user !== info.creator) {
          signals.push({ wallet: e.user, mint: e.mint, sol, slot: e.slot, score: 0, samples: 0, avgMarkout: 0 });
        }
      } else {
        // If the wallet we followed dumps most of its buy, leave with it.
        const meta = metas.get(e.mint);
        if (meta && meta.kind === 'main' && meta.followedWallet === e.user && sol >= meta.followedBuySol * 0.7) {
          followedExits.add(e.mint);
        }
      }
    }
    gradeDueMarkouts(state, slot);
    prune(state, slot);

    // ---- fold fills into round-trip and position bookkeeping ----
    for (const f of batch.fills) {
      const meta = metas.get(f.mint);
      if (f.status === 'filled' && f.side === 'buy') {
        if (Number(BigInt(f.quote_lamports)) / SOL >= 0.01) boughtMints.add(f.mint);
        if (meta && meta.fillSlot < 0) meta.fillSlot = f.slot;
      } else if (f.status === 'filled' && f.side === 'sell') {
        if (boughtMints.has(f.mint)) completedMints.add(f.mint);
        if (!state.positions.has(f.mint)) metas.delete(f.mint);
      } else if (f.side === 'buy' && meta && !state.positions.has(f.mint)) {
        metas.delete(f.mint); // rejected/failed entry: forget the plan
        probedMints.delete(f.mint);
      }
    }

    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuyMints.add(p.order.mint);
      else pendingSellMints.add(p.order.mint);
    }

    // Equity estimate for the floor: cash plus liquidation value of holdings.
    let equity = toSol(state.cash);
    for (const [mint, pos] of state.positions) equity += liquidationSol(state, mint, pos.token_amount);

    // ---- exits first: probes on schedule, mains on risk rules ----
    for (const [mint, pos] of state.positions) {
      if (pendingSellMints.has(mint) || orders.length >= 12) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const meta = metas.get(mint);
      const cost = toSol(pos.cost_lamports);
      const value = liquidationSol(state, mint, pos.token_amount);
      const ratio = cost > 0 ? value / cost : 1;
      const reserveSol = toSol(curve.real_quote_reserves);
      let exit = false;
      if (meta && meta.kind === 'probe') {
        const sinceFill = meta.fillSlot >= 0 ? slot - meta.fillSlot : slot - meta.orderSlot;
        exit = sinceFill >= PROBE_HOLD || ratio <= 0.8;
      } else {
        if (meta) meta.peakRatio = Math.max(meta.peakRatio, ratio);
        const heldFor = meta && meta.fillSlot >= 0 ? slot - meta.fillSlot : 0;
        const info = coins.get(mint);
        exit =
          ratio <= STOP_RATIO ||
          ratio >= TAKE_PROFIT_RATIO ||
          (meta !== undefined && meta.peakRatio >= TRAIL_ARM &&
            (ratio <= meta.peakRatio - TRAIL_GIVEBACK || ratio <= 1.03)) ||
          heldFor >= MAIN_TIME_STOP ||
          reserveSol < 1.2 ||
          followedExits.has(mint) ||
          (info !== undefined && info.creatorDumpSlot >= 0 && slot - info.creatorDumpSlot <= 30 && ratio < 1.1);
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        if (meta) meta.sellSent = true;
      }
    }

    const freeCash = toSol(state.freeCashLamports());
    const committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    let mainCount = 0;
    let probeCount = 0;
    for (const meta of metas.values()) {
      if (meta.kind === 'main') mainCount++;
      else probeCount++;
    }

    // ---- main entries: follow fresh buys from proven wallets only ----
    if (equity >= EQUITY_FLOOR && mainCount < MAIN_MAX_POSITIONS && committed < maxPositions) {
      for (const s of signals) {
        const w = decayedScore(s.wallet, slot);
        s.samples = w.samples;
        s.avgMarkout = w.samples > 0 ? w.markout / w.samples : 0;
        const winRate = w.samples > 0 ? w.wins / w.samples : 0;
        const proven =
          (w.samples >= 3 && s.avgMarkout >= 0.035 && winRate >= 0.5) ||
          (w.samples >= 2 && s.avgMarkout >= 0.08 && winRate >= 0.5);
        s.score = proven ? s.avgMarkout * Math.min(3, w.samples) : -1;
      }
      signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const tried = new Set<string>();
      for (const s of signals) {
        if (orders.length >= 12 || mainCount >= MAIN_MAX_POSITIONS) break;
        if (s.score < 0 || tried.has(s.mint)) continue;
        tried.add(s.mint);
        const curve = state.curves.get(s.mint);
        const info = coins.get(s.mint);
        if (!curve || !info || curve.complete) continue;
        const reserveSol = toSol(curve.real_quote_reserves);
        const age = slot - (curve.created_slot ?? info.firstSlot);
        if (reserveSol < MAIN_RESERVE_MIN || reserveSol > MAIN_RESERVE_MAX) continue;
        if (age < MAIN_MIN_AGE) continue;
        if (s.sol < 0.15 || s.sol > Math.min(3, reserveSol * 0.08)) continue;
        if (info.creatorDumpSlot >= 0 && slot - info.creatorDumpSlot <= 400) continue;
        const flow = flowSums(info, slot, 300);
        if (flow.sell > flow.buy * 1.1 + 0.5) continue; // buy flow collapsing
        // Anti-chase: with 2-slot latency, following into a coin that already
        // pumped hard in the last ~100 slots buys the top of someone else's
        // move; the followed wallet's edge was entering before that pump.
        const recentPump = priceChangeAgo(info, slot, 100);
        if (recentPump !== null && recentPump > 0.35) continue;
        const existing = metas.get(s.mint);
        const alreadyHeld = state.positions.has(s.mint) || pendingBuyMints.has(s.mint);
        if (alreadyHeld && (!existing || existing.kind !== 'main' || existing.tranches >= 2)) continue;
        if (existing && slot - existing.orderSlot < 30) continue; // space tranches
        if (!alreadyHeld && committed + orders.filter((o) => o.side === 'buy').length >= maxPositions) continue;
        // Size by score tier, but never past this batch's per-mint cap
        // (1% of real reserve) or the per-coin total.
        const tier = s.avgMarkout >= 0.12 && s.samples >= 4 ? 0.4 : s.avgMarkout >= 0.07 ? 0.28 : 0.18;
        const capSol = toSol(state.maxBuyLamports(s.mint)) * 0.98;
        const room = MAIN_MAX_TOTAL - (existing ? existing.spentSol : 0);
        const size = Math.min(tier, capSol, room, freeCash - 0.1);
        if (size < 0.03) continue;
        orders.push({
          side: 'buy',
          mint: s.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: 1200,
        });
        if (existing) {
          existing.tranches++;
          existing.spentSol += size;
          existing.orderSlot = slot;
        } else {
          metas.set(s.mint, {
            kind: 'main', orderSlot: slot, fillSlot: -1, tranches: 1, spentSol: size,
            peakRatio: 1, followedWallet: s.wallet, followedBuySol: s.sol, sellSent: false,
          });
          mainCount++;
        }
        pendingBuyMints.add(s.mint);
      }
    }

    // ---- probes: tiny calm round trips until the guardrail is covered ----
    const probeNeed = PROBE_TARGET - completedMints.size;
    const late = elapsed > 40000;
    if (
      probeNeed > probeCount &&
      probeCount < PROBE_MAX_CONCURRENT &&
      slot - lastProbeStart >= PROBE_MIN_GAP &&
      orders.length < 12 &&
      freeCash > 0.2
    ) {
      const candidates: { mint: string; reserve: number }[] = [];
      for (const [mint, info] of coins) {
        if (probedMints.has(mint) || completedMints.has(mint)) continue;
        if (state.positions.has(mint) || pendingBuyMints.has(mint) || metas.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (slot - info.lastSlot > 30) continue; // must still be trading
        const reserveSol = toSol(curve.real_quote_reserves);
        const age = slot - (curve.created_slot ?? info.firstSlot);
        if (reserveSol < (late ? 1.5 : 2.2) || reserveSol > 40) continue;
        if (age < (late ? 80 : 250)) continue;
        if (info.creatorDumpSlot >= 0 && slot - info.creatorDumpSlot <= 400) continue;
        const flow = flowSums(info, slot, 300);
        if (flow.sell > flow.buy * 1.2 + 0.5) continue;
        const drift = priceChangeAgo(info, slot, 100);
        if (drift !== null && Math.abs(drift) > 0.25) continue; // calm only
        if (toSol(state.maxBuyLamports(mint)) < PROBE_SIZE) continue;
        candidates.push({ mint, reserve: reserveSol });
      }
      candidates.sort((a, b) => b.reserve - a.reserve || (a.mint < b.mint ? -1 : 1));
      const pick = candidates[0];
      if (pick && committed + orders.filter((o) => o.side === 'buy').length < maxPositions) {
        orders.push({
          side: 'buy',
          mint: pick.mint,
          quote_lamports: BigInt(Math.floor(PROBE_SIZE * SOL)),
          max_slippage_bps: 800,
        });
        metas.set(pick.mint, {
          kind: 'probe', orderSlot: slot, fillSlot: -1, tranches: 1, spentSol: PROBE_SIZE,
          peakRatio: 1, followedWallet: null, followedBuySol: 0, sellSent: false,
        });
        probedMints.add(pick.mint);
        lastProbeStart = slot;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
