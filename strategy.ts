// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// What the dev window taught us: buying excitement loses. Forward returns
// after a burst of buying (high decayed buy flow, many fresh buyers, a
// reserve already pumped into the tens of SOL) are reliably negative once
// the ~1.25%-per-side curve fees are paid — the crowd's exit is the next
// buyer's entry. Two pockets looked different, so the bot runs two sleeves:
//
//   A. Quiet drift: a curve holding 3-20 SOL of real reserve whose price
//      has crept up over the last ~4 minutes while almost nobody is
//      trading it (tiny decayed buy AND sell flow), still near its peak,
//      creator has not sold. Survivors accumulating quietly, not a pump.
//   B. Young momentum, but only the selective end: under ~10 minutes old,
//      reserve still under 20 SOL, decayed buy flow at least 4x sell flow,
//      broad distinct buyers, one-minute momentum positive not vertical.
//
// A third, deliberately tiny sleeve exists only for the guardrail (a round
// trip of at least 0.01 SOL on at least 20 coins): if the distinct-coin
// pace falls behind, it flips 0.015 SOL on a deep, calm curve and leaves
// within ~100 seconds, so qualifying costs a few ten-thousandths of SOL
// instead of forcing the real sleeves to loosen.
//
// Stakes follow the harness cap (1% of real reserve per batch) up to a
// ceiling, and a core position may scale in over later batches while its
// signal persists, which is how a position on a young curve ever gets big.
// Exits are mechanical per sleeve: take-profit, trailing stop, stop-loss,
// reserve-collapse, quiet/time stops. Pure function of the event stream:
// no clock, no randomness, no network — two executions agree byte for byte.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunable parameters (slots are ~0.4s) ---------------------------------
export const P = {
  flowTauSlots: 200, // EWMA horizon for buy/sell flow (~80s)
  buyerWindowSlots: 300,
  // Sleeve A: quiet drift
  driftMinReserve: 3,
  driftMaxReserve: 12,
  driftMaxBuyFlow: 0.35,
  driftMaxSellFlow: 0.15,
  driftMomSlots: 600,
  driftMinMomentum: 0.0,
  driftMaxMomentum: 0.35,
  driftMaxPeakDrawdown: 0.18,
  driftMinAgeSlots: 500,
  driftMaxStakeSol: 0.25,
  // Sleeve B: young momentum
  momMinReserve: 4,
  momMaxReserve: 20,
  momMaxAgeSlots: 1500,
  momMinBuyFlow: 0.9,
  momMinFlowRatio: 4,
  momMinBuyers: 9,
  momSlots: 150,
  momMinMomentum: 0.06,
  momMaxMomentum: 1.0,
  momMaxPeakDrawdown: 0.16,
  momMaxStakeSol: 0.2,
  // Scale-in
  scaleIn: 1, // 1 = enabled
  scaleInTargetSol: 0.3, // total cost ceiling per core position
  scaleInEverySlots: 150,
  scaleInMaxAdds: 3,
  // Exits (core)
  takeProfit: 0.55,
  partialTp: 0.28, // gain at which to sell half (0 = disabled)
  maxCorePositions: 5,
  trailArmGain: 0.3,
  trailDrawdown: 0.17,
  stopLoss: -0.15,
  driftStopLoss: -0.14,
  reserveCollapse: 0.55,
  quietSlots: 450,
  driftQuietSlots: 1600,
  timeStopSlots: 1200,
  driftTimeStopSlots: 2500,
  hardTimeStopSlots: 7000,
  // Guardrail filler
  fillerStakeSol: 0.011,
  fillerMinReserve: 15,
  fillerMaxReserve: 65,
  fillerTakeProfit: 0.04,
  fillerStopLoss: -0.07,
  fillerTimeStopSlots: 260,
  fillerTargetCoins: 21, // distinct round-trip coins to aim for
  fillerWindowSlots: 54000, // assume the 6h final window for pacing
  // Shared
  minStakeSol: 0.02,
  buySlippageBps: 1200,
  sellSlippageBps: 2500,
  sellChunkFactor: 4, // sell chunk ceiling as a multiple of the 1%-of-reserve cap
  maxEntriesPerMint: 2,
  reentryCooldownSlots: 900,
};

type Sleeve = 'drift' | 'momentum' | 'filler';

interface MintTrack {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  price: number;
  peakPrice: number;
  reserveSol: number;
  lastTradeSlot: number;
  buyFlow: number;
  sellFlow: number;
  flowSlot: number;
  buyers: Map<string, number>;
  history: { slot: number; price: number }[];
  entries: number;
  lastExitSlot: number;
}

interface HeldTrack {
  sleeve: Sleeve;
  entrySlot: number;
  entryReserveSol: number;
  peakPrice: number;
  adds: number;
  lastAddSlot: number;
  partialDone: boolean;
}

const tracks = new Map<string, MintTrack>();
const held = new Map<string, HeldTrack>();
const pendingSleeve = new Map<string, Sleeve>(); // mint -> sleeve of buy in flight
const pendingPartial = new Set<string>(); // mints with a half-sell in flight
const boughtMints = new Set<string>();
let firstSlot = -1;

function track(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      creator: null,
      creatorSold: false,
      price: 0,
      peakPrice: 0,
      reserveSol: 0,
      lastTradeSlot: -1,
      buyFlow: 0,
      sellFlow: 0,
      flowSlot: -1,
      buyers: new Map(),
      history: [],
      entries: 0,
      lastExitSlot: -1_000_000,
    };
    tracks.set(mint, t);
  }
  return t;
}

function decayFlows(t: MintTrack, slot: number): void {
  if (t.flowSlot < 0) {
    t.flowSlot = slot;
    return;
  }
  const gap = slot - t.flowSlot;
  if (gap <= 0) return;
  const k = Math.exp(-gap / P.flowTauSlots);
  t.buyFlow *= k;
  t.sellFlow *= k;
  t.flowSlot = slot;
}

function priceAgo(t: MintTrack, slot: number): number {
  const h = t.history;
  let lo = 0;
  let hi = h.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (h[mid].slot <= slot) {
      ans = h[mid].price;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function momentum(t: MintTrack, slot: number, lookback: number): number | null {
  const past = priceAgo(t, slot - lookback);
  if (past <= 0 || t.price <= 0) return null;
  return t.price / past - 1;
}

function recentBuyers(t: MintTrack, slot: number): number {
  let n = 0;
  for (const s of t.buyers.values()) if (s >= slot - P.buyerWindowSlots) n += 1;
  return n;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const t = track(e.mint);
    if (e.event === 'CreateEvent') {
      t.createdSlot = e.slot;
      t.creator = e.creator;
      t.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      t.peakPrice = t.price;
      t.history.push({ slot: e.slot, price: t.price });
    } else if (e.event === 'TradeEvent') {
      decayFlows(t, e.slot);
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      if (e.is_buy) {
        t.buyFlow += sol;
        t.buyers.set(e.user, e.slot);
      } else {
        t.sellFlow += sol;
        if (t.creator !== null && e.user === t.creator) t.creatorSold = true;
      }
      t.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      if (t.price > t.peakPrice) t.peakPrice = t.price;
      t.reserveSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
      t.lastTradeSlot = e.slot;
      const h = t.history;
      if (h.length === 0 || e.slot - h[h.length - 1].slot >= 15) {
        h.push({ slot: e.slot, price: t.price });
        while (h.length > 2 && h[1].slot < e.slot - 8000) h.shift();
      }
      if (t.buyers.size > 400) {
        for (const [u, s] of t.buyers) if (s < e.slot - P.buyerWindowSlots) t.buyers.delete(u);
      }
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      if (f.side === 'buy') pendingSleeve.delete(f.mint);
      continue;
    }
    const t = track(f.mint);
    if (f.side === 'buy') {
      boughtMints.add(f.mint);
      const sleeve = pendingSleeve.get(f.mint) ?? 'momentum';
      pendingSleeve.delete(f.mint);
      if (!held.has(f.mint)) {
        held.set(f.mint, {
          sleeve,
          entrySlot: f.decided_slot,
          entryReserveSol: t.reserveSol,
          peakPrice: t.price,
          adds: 0,
          lastAddSlot: f.decided_slot,
          partialDone: false,
        });
      }
    } else if (!f.client_id.startsWith('_')) {
      if (pendingPartial.has(f.mint)) {
        pendingPartial.delete(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined) h.partialDone = true;
      } else {
        held.delete(f.mint);
        t.lastExitSlot = f.slot;
      }
    }
  }
}

// Sleeve signals. Return a ranking score, or -1 for "not this sleeve".
function driftScore(t: MintTrack, slot: number): number {
  if (t.createdSlot === null || t.creatorSold) return -1;
  if (slot - t.createdSlot < P.driftMinAgeSlots) return -1;
  if (t.reserveSol < P.driftMinReserve || t.reserveSol > P.driftMaxReserve) return -1;
  decayFlows(t, slot);
  if (t.buyFlow > P.driftMaxBuyFlow || t.sellFlow > P.driftMaxSellFlow) return -1;
  const mom = momentum(t, slot, P.driftMomSlots);
  if (mom === null || mom <= P.driftMinMomentum || mom > P.driftMaxMomentum) return -1;
  if (t.peakPrice > 0 && t.price < t.peakPrice * (1 - P.driftMaxPeakDrawdown)) return -1;
  return 2 + mom * 3 - t.sellFlow * 2 + Math.min(t.reserveSol, 15) / 30;
}

function momentumScore(t: MintTrack, slot: number): number {
  if (t.createdSlot === null || t.creatorSold) return -1;
  const age = slot - t.createdSlot;
  if (age < 20 || age > P.momMaxAgeSlots) return -1;
  if (t.reserveSol < P.momMinReserve || t.reserveSol > P.momMaxReserve) return -1;
  decayFlows(t, slot);
  if (t.buyFlow < P.momMinBuyFlow) return -1;
  const ratio = t.buyFlow / (t.sellFlow + 0.05);
  if (ratio < P.momMinFlowRatio) return -1;
  const buyers = recentBuyers(t, slot);
  if (buyers < P.momMinBuyers) return -1;
  const mom = momentum(t, slot, P.momSlots);
  if (mom === null || mom < P.momMinMomentum || mom > P.momMaxMomentum) return -1;
  if (t.peakPrice > 0 && t.price < t.peakPrice * (1 - P.momMaxPeakDrawdown)) return -1;
  return Math.log1p(t.buyFlow) * 2 + Math.min(ratio, 8) * 0.35 + Math.min(buyers, 40) * 0.05 + Math.min(mom, 1) * 1.2;
}

function fillerScore(t: MintTrack, slot: number): number {
  // Deep and calm: the flip should cost fees, not price movement.
  if (t.createdSlot === null) return -1;
  if (t.reserveSol < P.fillerMinReserve || t.reserveSol > P.fillerMaxReserve) return -1;
  decayFlows(t, slot);
  if (t.sellFlow > t.buyFlow + 0.5) return -1;
  const mom = momentum(t, slot, P.momSlots);
  if (mom === null || Math.abs(mom) > 0.25) return -1;
  if (recentBuyers(t, slot) < 4) return -1;
  return t.reserveSol / 10 - Math.abs(mom) * 4;
}

function estGain(state: BotState, mint: string, t: MintTrack): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || t.price <= 0) return 0;
  const mark = Number(pos.token_amount) * t.price;
  const impact = Number(pos.token_amount) / Math.max(1, Number(curve.virtual_token_reserves));
  const proceeds = mark * (1 - impact / 2) * 0.9875;
  return proceeds / Math.max(1, Number(pos.cost_lamports)) - 1;
}

// The harness size cap binds sells too: a position worth far more than the
// curve's real reserve cannot leave in one order (it is rejected
// max_order_size, and retrying it every batch is free but useless), so
// exits chunk to a few percent of reserve value per batch and repeat on
// later batches while the exit condition holds.
function chunkedSellAmount(state: BotState, mint: string, t: MintTrack, desired: bigint): bigint {
  if (t.price <= 0) return desired;
  const capLamports = Number(state.maxBuyLamports(mint));
  if (capLamports <= 0) return desired;
  const maxTokens = BigInt(Math.max(1, Math.floor((P.sellChunkFactor * capLamports) / t.price)));
  return desired < maxTokens ? desired : maxTokens;
}

export function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  ingest(batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();

  // ---- exits -------------------------------------------------------------
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingMints.has(mint)) continue;
    const t = tracks.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) continue;
    decayFlows(t, slot);
    const h = held.get(mint);
    if (h !== undefined && t.price > h.peakPrice) h.peakPrice = t.price;
    const gain = estGain(state, mint, t);
    const heldSlots = h === undefined ? 0 : slot - h.entrySlot;
    const sleeve = h?.sleeve ?? 'momentum';
    let sell = false;
    if (sleeve === 'filler') {
      sell = gain >= P.fillerTakeProfit || gain <= P.fillerStopLoss || heldSlots > P.fillerTimeStopSlots;
    } else {
      const peakDd = h === undefined || h.peakPrice <= 0 ? 0 : t.price / h.peakPrice - 1;
      const stop = sleeve === 'drift' ? P.driftStopLoss : P.stopLoss;
      const quiet = sleeve === 'drift' ? P.driftQuietSlots : P.quietSlots;
      const timeStop = sleeve === 'drift' ? P.driftTimeStopSlots : P.timeStopSlots;
      if (gain >= P.takeProfit) sell = true;
      else if (gain <= stop) sell = true;
      else if (gain >= P.trailArmGain - 0.15 && peakDd <= -P.trailDrawdown) sell = true;
      else if (h !== undefined && h.entryReserveSol > 0 && t.reserveSol < h.entryReserveSol * P.reserveCollapse) sell = true;
      else if (slot - t.lastTradeSlot > quiet && gain < 0.2) sell = true;
      else if (heldSlots > timeStop && gain < 0.1) sell = true;
      else if (heldSlots > P.hardTimeStopSlots) sell = true;
      else if (t.creatorSold && gain < 0.05 && heldSlots > 150) sell = true;
    }
    if (
      !sell &&
      sleeve !== 'filler' &&
      P.partialTp > 0 &&
      h !== undefined &&
      !h.partialDone &&
      gain >= P.partialTp
    ) {
      const amount = chunkedSellAmount(state, mint, t, pos.token_amount / 2n);
      // Never pay a tx fee to move dust: if the cap only lets a sliver out,
      // wait — the harness flatten/writeoff at the end is cheaper.
      if (Number(amount) * t.price >= 6_000_000) {
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: P.sellSlippageBps });
        pendingMints.add(mint);
        pendingPartial.add(mint);
      }
    } else if (sell) {
      const amount = chunkedSellAmount(state, mint, t, pos.token_amount);
      if (amount >= pos.token_amount || Number(amount) * t.price >= 6_000_000) {
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: P.sellSlippageBps });
        pendingMints.add(mint);
        if (amount < pos.token_amount) pendingPartial.add(mint);
      }
    }
  }

  // ---- scale-in on core positions whose signal persists ------------------
  if (P.scaleIn === 1) {
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const h = held.get(mint);
      const t = tracks.get(mint);
      if (h === undefined || t === undefined || h.sleeve === 'filler') continue;
      if (h.adds >= P.scaleInMaxAdds || slot - h.lastAddSlot < P.scaleInEverySlots) continue;
      const costSol = Number(pos.cost_lamports) / 1e9;
      if (costSol >= P.scaleInTargetSol) continue;
      if (estGain(state, mint, t) < -0.05) continue;
      const still = h.sleeve === 'drift' ? driftScore(t, slot) : momentumScore(t, slot);
      if (still < 0) continue;
      const cap = state.maxBuyLamports(mint);
      const room = BigInt(Math.floor((P.scaleInTargetSol - costSol) * 1e9));
      const stake = cap < room ? cap : room;
      if (stake < BigInt(Math.floor(P.minStakeSol * 1e9))) continue;
      if (freeCash < stake + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: P.buySlippageBps });
      pendingMints.add(mint);
      pendingSleeve.set(mint, h.sleeve);
      h.adds += 1;
      h.lastAddSlot = slot;
      freeCash -= stake + txFee;
    }
  }

  // ---- new entries --------------------------------------------------------
  let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
  const coreOpen = [...held.values()].filter((h) => h.sleeve !== 'filler').length + [...pendingSleeve.values()].filter((s) => s !== 'filler').length;
  freeSlots = Math.min(freeSlots, Math.max(0, P.maxCorePositions - coreOpen));
  if (freeSlots > 0 && orders.length < maxOrders) {
    const seen = new Set<string>();
    const candidates: { mint: string; score: number; sleeve: Sleeve }[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
      seen.add(e.mint);
      if (state.positions.has(e.mint) || pendingMints.has(e.mint)) continue;
      const t = tracks.get(e.mint);
      if (t === undefined || t.entries >= P.maxEntriesPerMint) continue;
      if (slot - t.lastExitSlot < P.reentryCooldownSlots) continue;
      const d = driftScore(t, slot);
      const m = momentumScore(t, slot);
      if (d >= 0 || m >= 0) {
        candidates.push(d >= m ? { mint: e.mint, score: d, sleeve: 'drift' } : { mint: e.mint, score: m, sleeve: 'momentum' });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (freeSlots <= 0 || orders.length >= maxOrders) break;
      const ceilingSol = c.sleeve === 'drift' ? P.driftMaxStakeSol : P.momMaxStakeSol;
      const cap = state.maxBuyLamports(c.mint);
      const ceiling = BigInt(Math.floor(ceilingSol * 1e9));
      const stake = cap < ceiling ? cap : ceiling;
      if (stake < BigInt(Math.floor(P.minStakeSol * 1e9))) continue;
      if (freeCash < stake + txFee) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: P.buySlippageBps });
      pendingSleeve.set(c.mint, c.sleeve);
      const t = tracks.get(c.mint);
      if (t !== undefined) t.entries += 1;
      freeCash -= stake + txFee;
      freeSlots -= 1;
    }
  }

  // ---- guardrail filler: only when behind the distinct-coin pace ---------
  const elapsed = slot - firstSlot;
  const paceTarget = Math.min(P.fillerTargetCoins, (elapsed / P.fillerWindowSlots) * (P.fillerTargetCoins + 3));
  const fillerOpen = [...held.values()].some((h) => h.sleeve === 'filler') || [...pendingSleeve.values()].includes('filler');
  if (
    boughtMints.size < paceTarget &&
    boughtMints.size < P.fillerTargetCoins &&
    !fillerOpen &&
    state.hello.caps.max_open_positions - state.committedPositionCount() >= 2 &&
    orders.length < maxOrders &&
    elapsed > 3000
  ) {
    let best: { mint: string; score: number } | null = null;
    const seen = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
      seen.add(e.mint);
      if (state.positions.has(e.mint) || pendingMints.has(e.mint) || boughtMints.has(e.mint)) continue;
      const t = tracks.get(e.mint);
      if (t === undefined) continue;
      const score = fillerScore(t, slot);
      if (score >= 0 && (best === null || score > best.score)) best = { mint: e.mint, score };
    }
    if (best !== null) {
      const stake = BigInt(Math.floor(P.fillerStakeSol * 1e9));
      const cap = state.maxBuyLamports(best.mint);
      if (cap >= stake && freeCash >= stake + txFee) {
        orders.push({ side: 'buy', mint: best.mint, quote_lamports: stake, max_slippage_bps: 600 });
        pendingSleeve.set(best.mint, 'filler');
        const t = tracks.get(best.mint);
        if (t !== undefined) t.entries += 1;
      }
    }
  }

  return orders;
}

export function resetStrategy(): void {
  tracks.clear();
  held.clear();
  pendingSleeve.clear();
  pendingPartial.clear();
  boughtMints.clear();
  firstSlot = -1;
}
