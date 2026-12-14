// Guardrailed pump.fun paper trader for agent-fun/replay/v2 (6h window).
//
// Three entry tiers share one hard risk frame — see STRATEGY.md. Tier Q buys
// quiet, liquid curves near their rolling median; tier M follows committed
// momentum at smaller size; tier P is a minimum-size pacing tier that only
// exists to clear the 20-coin / 0.01 SOL guardrail inside 6 hours. Exits are
// decided before entries every batch: take profit, stop loss, trailing stop,
// hard flow reversal (Q/M) and time stops. Everything is a pure function of
// the hello config and batches seen — no clock, no randomness, no env — and
// per-mint tape is bounded. The vendored shim owns the wire protocol.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters

const SOL = LAMPORTS_PER_SOL;
const lam = (sol: number): bigint => BigInt(Math.round(sol * 1e9));

// Hard risk frame (tighter than harness caps: 5 positions, 16 orders/batch).
const MAX_OPEN = 4;
const MAX_EXPOSURE = lam(0.8);
const MAX_PER_BATCH = 2;
const MAX_SESSION_BUYS = 180;
const CAP_USE_BPS = 9000n; // at most 90% of the harness per-order cap
const WARMUP_SLOTS = 150;
const COOLDOWN_SLOTS = 600;
const MAX_PER_MINT = 2;
const DD_HALT = 0.12; // halt quality entries 12% below peak equity
const LOSS_HALT = lam(0.35); // halt quality entries after 0.35 SOL realized loss

// Tier Q — quiet quality.
const Q_MIN_AGE = 150;
const Q_MAX_AGE = 6000;
const Q_MIN_REAL = lam(4);
const Q_MAX_REAL = lam(35);
const Q_MIN_BUYERS = 14;
const Q_MIN_VOL = lam(0.4); // 300-slot traded volume
const Q_MIN_BUY_SHARE = 0.55;
const Q_MAX_BUYER_SHARE = 0.4;
const Q_MAX_SELLER_SHARE = 0.5;
const Q_DRAIN_BLOCK = 0.15; // real reserve down 15%+ over window blocks
const Q_MED_LO = 0.85;
const Q_MED_HI = 1.08;
const Q_MIN_SAMPLES = 8;
const Q_WINDOW_UP_MAX = 0.18;
const Q_JUMP_MAX = 0.1;
const Q_TARGET = lam(0.12);
const Q_MIN_SIZE = lam(0.05);

// Tier M — momentum continuation.
const M_MIN_AGE = 100;
const M_MIN_REAL = lam(3);
const M_MIN_BUYERS = 10;
const M_MIN_NET30 = lam(0.4);
const M_MIN_UP30 = 0.08;
const M_MAX_DD1000 = -0.12;
const M_TARGET = lam(0.08);
const M_MIN_SIZE = lam(0.03);

// Tier P — guardrail pacing only.
const P_MIN_AGE = 50;
const P_MIN_REAL = lam(4);
const P_MIN_BUYERS = 8;
const P_MIN_NET300 = -lam(0.3);
const P_MAX_DD1000 = -0.35;
const P_TARGET = lam(0.02);
const P_MIN_SIZE = lam(0.012); // above the 0.01 SOL round-trip guardrail
const PACE: ReadonlyArray<{ slots: number; coins: number }> = [
  { slots: 12000, coins: 8 },
  { slots: 28000, coins: 16 },
  { slots: 45000, coins: 24 },
];

// Exits.
const QM_TP = 0.18;
const QM_SL = 0.1;
const QM_TRAIL_ARM = 0.1;
const QM_TRAIL_DIST = 0.07;
const QM_MAX_HOLD = 1800;
const P_TP = 0.12;
const P_SL = 0.12;
const P_TRAIL_ARM = 0.12;
const P_TRAIL_DIST = 0.1;
const P_MAX_HOLD = 900;
const FLOW_SELL_MIN = lam(0.25);
const FLOW_SELLERS_MIN = 8;

const BUY_SLIP = 600;
const SELL_PROFIT_SLIP = 1200;
const SELL_RISK_SLIP = 2000;

// Bounded tape.
const WINDOW = 3000;
const MAX_TRADES = 800;
const MAX_SAMPLES = 200;
const PRUNE_EVERY = 500;
const QUIET_SLOTS = 20000;
const MAX_BOOKS = 6000;

// ----------------------------------------------------------------------- types

type Tier = 'Q' | 'M' | 'P';

interface TapeTrade {
  slot: number;
  user: string;
  buy: boolean;
  sol: bigint;
  price: number;
  realQuote: bigint;
}

interface Book {
  mint: string;
  created: number | null;
  seen: number; // last slot this mint was seen (pruning)
  firstSeen: number; // first slot this mint was seen (age lower bound when created is unknown)
  tape: TapeTrade[];
  protoBps: number; // latest observed, 0 = unknown
  creatorBps: number;
  entries: number;
  cooldownUntil: number;
  stopped: boolean;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peak: number;
  cost: bigint;
  tokens: bigint;
  tier: Tier;
  exiting: boolean;
}

interface Stats {
  buyers300: number;
  buyVol: bigint;
  sellVol: bigint;
  net30: bigint;
  net300: bigint;
  up30: number;
  dd1000: number;
  maxBuyerShare: number;
  maxSellerShare: number;
  sellers300: number;
  rising: boolean;
  median: number;
  samples: number;
  windowUp: number;
  jump: number;
  drain: number;
}

// ----------------------------------------------------------------------- state

const books = new Map<string, Book>();
const held = new Map<string, Held>();
const pendingTier = new Map<string, Tier>(); // client_id -> tier for pending buys
const buyCoins = new Set<string>(); // filled buys >= 0.01 SOL
let cid = 0;
let buysSent = 0;
let realized = 0n;
let firstSlot: number | null = null;
let batchCount = 0;
let peakEquity = 0n;
let halted = false;

function bookFor(mint: string, slot: number): Book {
  let b = books.get(mint);
  if (b === undefined) {
    b = { mint, created: null, seen: slot, firstSeen: slot, tape: [], protoBps: 0, creatorBps: 0, entries: 0, cooldownUntil: 0, stopped: false };
    books.set(mint, b);
  }
  return b;
}

function priceAt(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function trim(b: Book, slot: number): void {
  const floor = slot - WINDOW;
  while (b.tape.length > 0 && b.tape[0]!.slot <= floor) b.tape.shift();
  while (b.tape.length > MAX_TRADES) b.tape.shift();
}

function medianOf(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, z) => a - z);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function statsFor(b: Book, slot: number, price: number): Stats {
  const buyers = new Set<string>();
  const sellers = new Set<string>();
  const byBuyer = new Map<string, bigint>();
  const bySeller = new Map<string, bigint>();
  let buyVol = 0n;
  let sellVol = 0n;
  let net30 = 0n;
  let high1000 = 0;
  let first30 = 0;
  let recentBuy = 0n;
  let recentSell = 0n;
  let priorBuy = 0n;
  let priorSell = 0n;
  const prices: number[] = [];
  let firstReal: bigint | null = null; // null = unset; a 0 reserve is a real value
  let prevPrice = 0;
  for (const t of b.tape) {
    const age = slot - t.slot;
    if (age < 0 || age > WINDOW) continue;
    if (age <= 300) {
      if (t.buy) {
        buyVol += t.sol;
        if (t.user) buyers.add(t.user);
        byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0n) + t.sol);
      } else {
        sellVol += t.sol;
        if (t.user) sellers.add(t.user);
        bySeller.set(t.user, (bySeller.get(t.user) ?? 0n) + t.sol);
      }
      if (age <= 150) {
        if (t.buy) recentBuy += t.sol; else recentSell += t.sol;
      } else {
        if (t.buy) priorBuy += t.sol; else priorSell += t.sol;
      }
      prices.push(t.price);
      if (firstReal === null) firstReal = t.realQuote;
      if (t.slot < slot && t.price > 0) prevPrice = t.price;
    }
    if (age <= 1000 && t.price > high1000) high1000 = t.price;
    if (age <= 30) {
      net30 += t.buy ? t.sol : -t.sol;
      if (first30 === 0) first30 = t.price;
    }
  }
  let maxB = 0;
  if (buyVol > 0n) for (const v of byBuyer.values()) maxB = Math.max(maxB, Number(v) / Number(buyVol));
  let maxS = 0;
  if (sellVol > 0n) for (const v of bySeller.values()) maxS = Math.max(maxS, Number(v) / Number(sellVol));
  let rising = false;
  const rTot = recentBuy + recentSell;
  const pTot = priorBuy + priorSell;
  if (rTot > 0n && pTot > 0n) {
    rising = Number(recentSell) / Number(rTot) > Number(priorSell) / Number(pTot) + 0.05;
  }
  const samples = prices.filter((p) => p > 0);
  const med = medianOf(samples);
  const firstPx = samples.length > 0 ? samples[0]! : 0;
  const curve = b.tape.length > 0 ? b.tape[b.tape.length - 1]!.realQuote : 0n;
  const drain = firstReal !== null && firstReal > 0n && curve > 0n ? 1 - Number(curve) / Number(firstReal) : 0;
  return {
    buyers300: buyers.size,
    buyVol,
    sellVol,
    net30,
    net300: buyVol - sellVol,
    up30: first30 > 0 && price > 0 ? price / first30 - 1 : 0,
    dd1000: high1000 > 0 && price > 0 ? price / high1000 - 1 : 0,
    maxBuyerShare: maxB,
    maxSellerShare: maxS,
    sellers300: sellers.size,
    rising,
    median: med,
    samples: samples.length,
    windowUp: firstPx > 0 && price > 0 ? price / firstPx - 1 : 0,
    jump: prevPrice > 0 && price > 0 ? price / prevPrice - 1 : 0,
    drain,
  };
}

function roundTripBps(state: BotState, b: Book, size: bigint): number {
  if (size <= 0n) return Number.POSITIVE_INFINITY;
  const proto = b.protoBps > 0 ? b.protoBps : state.hello.fees.protocol_bps_fallback;
  const creator = b.creatorBps > 0 ? b.creatorBps : state.hello.fees.creator_bps_fallback;
  return 2 * (proto + creator) + (2 * Number(state.txFeeLamports()) * 10000) / Number(size);
}

// ----------------------------------------------------------------------- intake

function intakeFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    const tier = pendingTier.get(f.client_id);
    if (tier !== undefined) pendingTier.delete(f.client_id);
    if (f.status !== 'filled') {
      if (f.side === 'sell') {
        const h = held.get(f.mint);
        if (h !== undefined) h.exiting = false;
      }
      continue;
    }
    const quote = BigInt(f.quote_lamports);
    const toks = BigInt(f.token_amount);
    const tx = BigInt(f.tx_fee_lamports);
    if (f.side === 'buy') {
      if (toks <= 0n || quote <= 0n) continue;
      if (quote >= lam(0.01)) buyCoins.add(f.mint);
      const b = bookFor(f.mint, f.slot);
      b.entries += 1;
      const px = Number(quote) / Number(toks);
      const cur = priceAt(state, f.mint);
      const ex = held.get(f.mint);
      if (ex !== undefined) {
        const tot = ex.tokens + toks;
        ex.cost += quote + tx;
        ex.tokens = tot;
        ex.entryPrice = tot > 0n ? Number(ex.cost) / Number(tot) : px;
        if (cur > ex.peak) ex.peak = cur;
      } else {
        held.set(f.mint, {
          entryPrice: px,
          entrySlot: f.slot,
          peak: cur > px ? cur : px,
          cost: quote + tx,
          tokens: toks,
          tier: tier ?? 'M',
          exiting: false,
        });
      }
    } else {
      const h = held.get(f.mint);
      if (h !== undefined && toks > 0n) {
        const basis = toks >= h.tokens ? h.cost : (h.cost * toks) / h.tokens;
        realized += (quote > tx ? quote - tx : 0n) - basis;
        if (h.entryPrice > 0) {
          const cur = priceAt(state, f.mint);
          if (cur > 0 && cur / h.entryPrice - 1 <= -QM_SL) bookFor(f.mint, f.slot).stopped = true;
        }
      }
      const b = bookFor(f.mint, f.slot);
      b.cooldownUntil = f.slot + COOLDOWN_SLOTS;
      held.delete(f.mint);
    }
  }
}

function intakeEvents(state: BotState, batch: Batch): Set<string> {
  const traded = new Set<string>();
  for (const e of batch.events) {
    const b = bookFor(e.mint, e.slot);
    b.seen = e.slot;
    if (e.event === 'CreateEvent') {
      if (b.created === null) b.created = e.slot;
      const cb = Number(e.creator_fee_bps);
      if (Number.isSafeInteger(cb) && cb > 0) b.creatorBps = cb;
    } else if (e.event === 'TradeEvent') {
      const vq = BigInt(e.virtual_quote_reserves);
      const vt = BigInt(e.virtual_token_reserves);
      const px = vt > 0n && vq > 0n ? Number(vq) / Number(vt) : 0;
      let solAmt = BigInt(e.quote_amount);
      if (solAmt <= 0n) solAmt = BigInt(e.sol_amount);
      b.tape.push({ slot: e.slot, user: e.user, buy: e.is_buy, sol: solAmt, price: px, realQuote: BigInt(e.real_quote_reserves) });
      trim(b, e.slot);
      const fb = Number(e.fee_basis_points);
      if (Number.isSafeInteger(fb) && fb > 0) b.protoBps = fb;
      const cb2 = Number(e.creator_fee_basis_points);
      if (Number.isSafeInteger(cb2) && cb2 > 0) b.creatorBps = cb2;
      traded.add(e.mint);
    }
  }
  return traded;
}

function reconcile(state: BotState): void {
  for (const [mint, h] of state.positions) {
    const ex = held.get(mint);
    if (ex === undefined) {
      const px = h.token_amount > 0n && h.cost_lamports > 0n ? Number(h.cost_lamports) / Number(h.token_amount) : 0;
      const cur = priceAt(state, mint);
      held.set(mint, { entryPrice: px, entrySlot: state.slot, peak: cur > px ? cur : px, cost: h.cost_lamports, tokens: h.token_amount, tier: 'M', exiting: false });
      bookFor(mint, state.slot);
    } else {
      ex.tokens = h.token_amount;
      ex.cost = h.cost_lamports;
    }
  }
  for (const mint of [...held.keys()]) if (!state.positions.has(mint)) held.delete(mint);
}

function updateEquity(state: BotState): void {
  let eq = state.cash;
  for (const [mint, h] of state.positions) {
    const px = priceAt(state, mint);
    if (px > 0 && h.token_amount > 0n) eq += BigInt(Math.round(Number(h.token_amount) * px * 0.9));
    else eq += h.cost_lamports;
  }
  if (eq > peakEquity) peakEquity = eq;
  if (peakEquity > 0n && eq * 100n <= peakEquity * BigInt(Math.round((1 - DD_HALT) * 100))) halted = true;
}

function prune(state: BotState): void {
  const slot = state.slot;
  const keep = new Set<string>([...state.positions.keys(), ...held.keys()]);
  for (const p of state.pending.values()) keep.add(p.order.mint);
  for (const [mint, b] of books) {
    if (!keep.has(mint) && b.seen < slot - QUIET_SLOTS) books.delete(mint);
  }
  if (books.size > MAX_BOOKS) {
    const quiet = [...books.values()].filter((b) => !keep.has(b.mint)).sort((x, y) => x.seen - y.seen || (x.mint < y.mint ? -1 : 1));
    let excess = books.size - MAX_BOOKS;
    for (const b of quiet) {
      if (excess <= 0) break;
      books.delete(b.mint);
      excess -= 1;
    }
  }
}

// ------------------------------------------------------------------- decisions

interface Cand {
  mint: string;
  tier: Tier;
  size: bigint;
  real: bigint;
  buyers: number;
}

function sized(state: BotState, mint: string, target: bigint, minSize: bigint): bigint {
  const cap = (state.maxBuyLamports(mint) * CAP_USE_BPS) / 10000n;
  const s = target < cap ? target : cap;
  return s >= minSize ? s : 0n;
}

function pacingBehind(state: BotState): boolean {
  if (firstSlot === null) return false;
  const elapsed = state.slot - firstSlot;
  let target = 0;
  for (const p of PACE) if (elapsed >= p.slots) target = p.coins;
  return buyCoins.size < target;
}

function candidates(state: BotState, traded: ReadonlySet<string>): Cand[] {
  const slot = state.slot;
  const filler = pacingBehind(state);
  const tiers: Cand[][] = [[], [], []];
  const idx = (t: Tier): number => (t === 'Q' ? 0 : t === 'M' ? 1 : 2);
  for (const mint of traded) {
    const b = books.get(mint);
    const curve = state.curves.get(mint);
    if (b === undefined || curve === undefined || curve.complete) continue;
    if (state.positions.has(mint) || held.has(mint)) continue;
    let pendBuy = false;
    let pendSell = false;
    for (const p of state.pending.values()) {
      if (p.order.mint !== mint) continue;
      if (p.order.side === 'buy') pendBuy = true; else pendSell = true;
    }
    if (pendBuy || pendSell || b.stopped) continue;
    if (slot < b.cooldownUntil || b.entries >= MAX_PER_MINT) continue;
    trim(b, slot);
    const px = priceAt(state, mint);
    if (px <= 0) continue;
    const real = curve.real_quote_reserves;
    // Age lower bound: true creation when known, else first observation (never the
    // last-seen slot, which is ~slot for every mint trading in this batch and would
    // permanently age-out mints whose CreateEvent predates the replay window).
    const age = slot - (b.created ?? b.firstSeen);
    const st = statsFor(b, slot, px);
    let placed = false;
    // Tier Q.
    const qOk =
      age >= Q_MIN_AGE && age <= Q_MAX_AGE &&
      real >= Q_MIN_REAL && real <= Q_MAX_REAL &&
      st.buyers300 >= Q_MIN_BUYERS &&
      st.buyVol + st.sellVol >= Q_MIN_VOL &&
      st.buyVol > st.sellVol &&
      Number(st.buyVol) / Number(st.buyVol + st.sellVol) >= Q_MIN_BUY_SHARE &&
      !st.rising && st.maxBuyerShare <= Q_MAX_BUYER_SHARE && st.maxSellerShare <= Q_MAX_SELLER_SHARE &&
      st.drain < Q_DRAIN_BLOCK &&
      st.samples >= Q_MIN_SAMPLES && st.median > 0 &&
      px >= st.median * Q_MED_LO && px <= st.median * Q_MED_HI &&
      st.windowUp <= Q_WINDOW_UP_MAX && st.jump <= Q_JUMP_MAX;
    if (qOk) {
      const size = sized(state, mint, Q_TARGET, Q_MIN_SIZE);
      if (size > 0n && (QM_TP * 10000) >= 3 * roundTripBps(state, b, size)) {
        tiers[idx('Q')].push({ mint, tier: 'Q', size, real, buyers: st.buyers300 });
        placed = true;
      }
    }
    // Tier M.
    if (!placed) {
      const mOk =
        age >= M_MIN_AGE && real >= M_MIN_REAL &&
        st.buyers300 >= M_MIN_BUYERS &&
        st.net30 >= M_MIN_NET30 && st.up30 >= M_MIN_UP30 && st.dd1000 >= M_MAX_DD1000;
      if (mOk) {
        const size = sized(state, mint, M_TARGET, M_MIN_SIZE);
        if (size > 0n && (QM_TP * 10000) >= 3 * roundTripBps(state, b, size)) {
          tiers[idx('M')].push({ mint, tier: 'M', size, real, buyers: st.buyers300 });
          placed = true;
        }
      }
    }
    // Tier P — pacing only.
    if (!placed && filler) {
      const pOk =
        age >= P_MIN_AGE && real >= P_MIN_REAL && st.buyers300 >= P_MIN_BUYERS &&
        st.net300 >= P_MIN_NET300 && st.dd1000 >= P_MAX_DD1000;
      if (pOk) {
        const size = sized(state, mint, P_TARGET, P_MIN_SIZE);
        if (size > 0n) tiers[idx('P')].push({ mint, tier: 'P', size, real, buyers: st.buyers300 });
      }
    }
  }
  const byReal = (x: Cand, y: Cand): number => (x.real === y.real ? (x.mint < y.mint ? -1 : 1) : x.real > y.real ? -1 : 1);
  tiers[0]!.sort(byReal);
  tiers[1]!.sort(byReal);
  tiers[2]!.sort((x, y) => (x.buyers !== y.buyers ? y.buyers - x.buyers : byReal(x, y)));
  return [...tiers[0]!, ...tiers[1]!, ...tiers[2]!];
}

function decideOrders(state: BotState, traded: ReadonlySet<string>): Array<BuyInput | SellInput> {
  const slot = state.slot;
  const orders: Array<BuyInput | SellInput> = [];
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const sellPend = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') sellPend.add(p.order.mint);

  // 1. Exits first, deterministic mint order.
  for (const mint of [...state.positions.keys()].sort()) {
    if (orders.length >= maxOrders) break;
    if (sellPend.has(mint)) continue;
    const h = held.get(mint);
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (h === undefined || pos === undefined || curve === undefined || curve.complete) continue;
    if (h.entryPrice <= 0 || pos.token_amount <= 0n) continue;
    const px = priceAt(state, mint);
    if (px > h.peak) h.peak = px;
    if (px <= 0) continue;
    const gain = px / h.entryPrice - 1;
    const isP = h.tier === 'P';
    const tp = isP ? P_TP : QM_TP;
    const sl = isP ? P_SL : QM_SL;
    const arm = isP ? P_TRAIL_ARM : QM_TRAIL_ARM;
    const dist = isP ? P_TRAIL_DIST : QM_TRAIL_DIST;
    const maxHold = isP ? P_MAX_HOLD : QM_MAX_HOLD;
    let risk = false;
    let fire = false;
    if (gain <= -sl) { fire = true; risk = true; }
    else if (gain >= tp) fire = true;
    else if (h.peak >= h.entryPrice * (1 + arm) && px <= h.peak * (1 - dist)) fire = true;
    else if (!isP) {
      const b = books.get(mint);
      let flowFire = false;
      if (b !== undefined) {
        const st = statsFor(b, slot, px);
        const sellsDom = st.sellVol >= FLOW_SELL_MIN && st.sellVol * 2n >= st.buyVol * 3n;
        const manySellers = st.sellers300 >= FLOW_SELLERS_MIN && st.sellVol > st.buyVol && st.sellVol > 0n;
        flowFire = sellsDom || manySellers;
      }
      if (flowFire) { fire = true; risk = true; }
      else if (slot - h.entrySlot >= maxHold) { fire = true; risk = true; }
    } else if (slot - h.entrySlot >= maxHold) { fire = true; risk = true; }
    if (!fire) continue;
    if (free < tx) continue;
    cid += 1;
    orders.push({ side: 'sell', client_id: `o${cid}`, mint, token_amount: pos.token_amount, max_slippage_bps: risk ? SELL_RISK_SLIP : SELL_PROFIT_SLIP });
    h.exiting = true;
    free -= tx;
  }

  // 2. Entries under the hard risk frame.
  if (firstSlot !== null && slot - firstSlot < WARMUP_SLOTS) return orders;
  if (buysSent >= MAX_SESSION_BUYS) return orders;
  const qualityHalted = halted || realized <= -LOSS_HALT;
  let exposure = 0n;
  for (const h of state.positions.values()) exposure += h.cost_lamports;
  // Pending buys counted via state.pending below.
  for (const p of state.pending.values()) if (p.order.side === 'buy') exposure += BigInt(p.order.quote_lamports);
  let committed = state.committedPositionCount();
  let fresh = 0;
  for (const c of candidates(state, traded)) {
    if (orders.length >= maxOrders) break;
    if (committed >= MAX_OPEN) break;
    if (fresh >= MAX_PER_BATCH) break;
    if (buysSent >= MAX_SESSION_BUYS) break;
    if (c.tier !== 'P' && qualityHalted) continue;
    if (exposure >= MAX_EXPOSURE) break;
    let size = c.size;
    const room = MAX_EXPOSURE - exposure;
    if (size > room) size = room;
    const minSz = c.tier === 'Q' ? Q_MIN_SIZE : c.tier === 'M' ? M_MIN_SIZE : P_MIN_SIZE;
    if (size < minSz) continue;
    if (free < size + tx) continue;
    cid += 1;
    const id = `o${cid}`;
    orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: size, max_slippage_bps: BUY_SLIP });
    pendingTier.set(id, c.tier);
    committed += 1;
    fresh += 1;
    buysSent += 1;
    exposure += size;
    free -= size + tx;
  }
  return orders;
}

// ------------------------------------------------------------------------ main

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = state.slot;
    batchCount += 1;
    intakeFills(state, batch);
    const traded = intakeEvents(state, batch);
    reconcile(state);
    updateEquity(state);
    const orders = decideOrders(state, traded);
    if (batchCount % PRUNE_EVERY === 0) prune(state);
    return orders;
  },
});
