// Tidepool — Pump.fun Paper Sprint bot (paper money only, deterministic).
//
// Most fresh bonding curves die in seconds and round-trip fees are ~2.5%+,
// so this bot never buys a launch and never scalps for a few percent. It
// waits for *confirmed* broad flow, then rides with a trailing reserve exit:
//
//  Entry (flow confirmation, two windows):
//   - coin 2..45 slots old, real reserve 1.5..60 SOL, price +5%..+55% vs launch
//   - last 8 slots: net buying >= 0.5 SOL from >= 3 distinct buyers,
//     sells <= 70% of buys, largest buyer <= 40% of buy volume
//   - the 8 slots before that were not strongly net-negative (flow
//     persisted, it is not one slot of wash), buys span >= 2 slots
//   - price has not rolled over: now >= 97% of the price 5+ slots ago
//   - creator bought <= 2 SOL at launch and has not sold
//  Sizing: 90% of the harness 1%-of-real-reserve cap, max 0.12 SOL,
//   scaled down as portfolio drawdown grows (see below), max 4 open.
//  Exits (mechanical): take profit +18%, stop -9%, trailing stop
//   (-7% from peak once up 8%), trailing *reserve* exit (real reserve
//   falls 30% from its post-entry peak while gain < 5% — liquidity is
//   leaving before price fully shows it; a tighter 16% reserve trail
//   was tested and cut winners, so it stays loose), creator sell,
//   whale dump (>= 40% of reserve in one sell), 240-slot time limit.
//  Drawdown cap: equity (cash + marked positions) is tracked against its
//   peak; past -2% stakes halve, past -4% only the relaxed guardrail tier
//   may trade at minimum size, past -7% no new entries at all. The 50%
//   guardrail is never approached by design.
//  Guardrail pace: a relaxed tier (net >= 0.35 SOL, >= 3 buyers, age <= 100)
//   fires only in the second half of the window while the traded-coin
//   count lags the pace toward 24 coins, so >= 20 round trips hold even
//   in a quiet final window.
//
// No clock, no randomness, no network: same batches in, same orders out.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

const MIN_AGE = 2;
const MAX_AGE = 45;
const MIN_RESERVE = 1.5;
const MAX_RESERVE = 60;
const MIN_RUNUP = 0.05;
const MAX_RUNUP = 0.55;
const FLOW_SLOTS = 8;
const MIN_NET_FLOW = 0.5;
const MIN_BUYERS = 3;
const MAX_SINGLE_SHARE = 0.4;
const MAX_SELL_RATIO = 0.7;
const MAX_CREATOR_BUY = 2;

const STAKE_SOL = 0.12;
const MIN_STAKE_SOL = 0.02;
const CAP_FRACTION = 0.9;
const TAKE_PROFIT = 0.18;
const STOP_LOSS = -0.09;
const TRAIL_ARM = 0.08;
const TRAIL_DROP = 0.07;
const RESERVE_TRAIL_DROP = 0.3;
const MAX_HOLD_SLOTS = 240;
const WHALE_DUMP_SHARE = 0.4;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 2000;
const MAX_OPEN = 4;
const TARGET_COINS = 24;
const WINDOW_SLOTS = 54000; // ~6h at 400ms slots

interface Flow { slot: number; isBuy: boolean; sol: number; user: string }
interface Mark { slot: number; price: number }

interface Coin {
  createdSlot: number;
  creator: string;
  launchPrice: number;
  creatorBuySol: number;
  creatorSold: boolean;
  flows: Flow[];
  marks: Mark[];
  bought: boolean;
  dead: boolean;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  peakReserve: number;
  dumpFlag: boolean;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let firstSlot = -1;
let boughtCount = 0;
let peakEquity = 0;
let drawdown = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt === 0n ? 0 : Number(vq) / Number(vt);
}

// Stake multiplier from portfolio drawdown: shrink fast, then stop.
function riskScale(): number {
  if (drawdown >= 0.07) return 0;
  if (drawdown >= 0.04) return 0.25;
  if (drawdown >= 0.02) return 0.5;
  return 1;
}

interface FlowStats {
  net: number; buySol: number; sellSol: number;
  buyers: number; largestShare: number; buySlots: number;
}

function flowStats(c: Coin, slot: number, fromAgo: number, toAgo: number): FlowStats {
  let buySol = 0, sellSol = 0;
  const buyers = new Map<string, number>();
  const slots = new Set<number>();
  for (const f of c.flows) {
    const ago = slot - f.slot;
    if (ago <= toAgo || ago > fromAgo) continue;
    if (f.isBuy) {
      buySol += f.sol;
      buyers.set(f.user, (buyers.get(f.user) ?? 0) + f.sol);
      slots.add(f.slot);
    } else sellSol += f.sol;
  }
  let largest = 0;
  for (const v of buyers.values()) if (v > largest) largest = v;
  return {
    net: buySol - sellSol, buySol, sellSol,
    buyers: buyers.size,
    largestShare: buySol > 0 ? largest / buySol : 1,
    buySlots: slots.size,
  };
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;

    // Equity / drawdown tracking (cash + positions marked at curve price).
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += (Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)) / SOL;
    }
    if (equity > peakEquity) peakEquity = equity;
    drawdown = peakEquity > 0 ? Math.max(0, 1 - equity / peakEquity) : 0;

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createdSlot: e.slot, creator: e.creator,
          launchPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          creatorBuySol: 0, creatorSold: false, flows: [], marks: [], bought: false, dead: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (!c) continue;
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        c.flows.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        const curve = state.curves.get(e.mint);
        if (curve) {
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (c.marks.length === 0 || c.marks[c.marks.length - 1].slot < e.slot) c.marks.push({ slot: e.slot, price: p });
        }
        if (e.user === c.creator) {
          if (e.is_buy && e.slot - c.createdSlot <= 2) c.creatorBuySol += sol;
          if (!e.is_buy) c.creatorSold = true;
        }
        const h = held.get(e.mint);
        if (h && !e.is_buy && curve) {
          const reserve = Number(curve.real_quote_reserves) / SOL;
          if (reserve > 0 && sol >= WHALE_DUMP_SHARE * reserve) h.dumpFlag = true;
        }
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c) c.dead = true;
      }
    }
    if (batch.seq % 200 === 0) {
      for (const [mint, c] of coins) {
        c.flows = c.flows.filter((f) => slot - f.slot <= FLOW_SLOTS * 2 + 5);
        c.marks = c.marks.filter((m) => slot - m.slot <= 30);
        if (!c.bought && slot - c.createdSlot > 160) coins.delete(mint);
      }
    }

    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'sell') { const h = held.get(f.mint); if (h) h.selling = false; }
        continue;
      }
      if (f.side === 'buy') {
        const curve = state.curves.get(f.mint);
        const p = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
        const reserve = curve ? Number(curve.real_quote_reserves) / SOL : 0;
        if (!held.has(f.mint)) {
          held.set(f.mint, { entryPrice: p, entrySlot: slot, peakPrice: p, peakReserve: reserve, dumpFlag: false, selling: false });
          boughtCount += 1;
        }
      } else held.delete(f.mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) held.delete(mint);
    }

    // Exits first: price trail, reserve trail, hard rules.
    for (const [mint, h] of held) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete || h.selling) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const reserve = Number(curve.real_quote_reserves) / SOL;
      if (p > h.peakPrice) h.peakPrice = p;
      if (reserve > h.peakReserve) h.peakReserve = reserve;
      const gain = h.entryPrice > 0 ? p / h.entryPrice - 1 : 0;
      const priceTrail = h.entryPrice > 0 && h.peakPrice / h.entryPrice - 1 >= TRAIL_ARM && p <= h.peakPrice * (1 - TRAIL_DROP);
      const reserveTrail = h.peakReserve > 0 && reserve <= h.peakReserve * (1 - RESERVE_TRAIL_DROP) && gain < 0.05;
      const coin = coins.get(mint);
      const exit = h.dumpFlag || (coin?.creatorSold ?? false) || gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS || priceTrail || reserveTrail || slot - h.entrySlot >= MAX_HOLD_SLOTS;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        h.selling = true;
      }
    }

    // Entries.
    const elapsed = slot - firstSlot;
    const behind = elapsed > WINDOW_SLOTS / 2 && boughtCount < TARGET_COINS &&
      boughtCount < (TARGET_COINS * elapsed) / WINDOW_SLOTS;
    const scale = riskScale();
    if (scale <= 0 && !behind) return orders;
    let openSlots = Math.min(MAX_OPEN, state.hello.caps.max_open_positions) - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    for (const e of batch.events) {
      if (orders.length >= state.hello.caps.max_orders_per_batch || openSlots <= 0) break;
      if (e.event !== 'TradeEvent' || !e.is_buy) continue;
      const mint = e.mint;
      const c = coins.get(mint);
      if (!c || c.bought || c.dead || c.creatorSold || held.has(mint) || state.positions.has(mint)) continue;
      const age = slot - c.createdSlot;
      if (age < MIN_AGE || age > (behind ? 100 : MAX_AGE)) continue;
      if (c.creatorBuySol > MAX_CREATOR_BUY) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      if (reserve < (behind ? 1.2 : MIN_RESERVE) || reserve > MAX_RESERVE) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (c.launchPrice <= 0) continue;
      const runup = p / c.launchPrice - 1;
      if (runup < (behind ? 0.02 : MIN_RUNUP) || runup > (behind ? 0.7 : MAX_RUNUP)) continue;

      // Flow confirmation: strong recent window + non-negative prior window.
      const recent = flowStats(c, slot, FLOW_SLOTS, -1);
      if (recent.net < (behind ? 0.35 : MIN_NET_FLOW)) continue;
      if (recent.buyers < (behind ? 3 : MIN_BUYERS)) continue;
      if (recent.buySol <= 0 || recent.sellSol > recent.buySol * (behind ? 0.8 : MAX_SELL_RATIO)) continue;
      if (recent.largestShare > (behind ? 0.5 : MAX_SINGLE_SHARE)) continue;
      if (!behind) {
        if (recent.buySlots < 2) continue;
        const prior = flowStats(c, slot, FLOW_SLOTS * 2, FLOW_SLOTS - 1);
        if (prior.net < -0.25) continue;
        // Not rolling over: price vs the mark 5+ slots ago.
        let old = 0;
        for (const m of c.marks) if (slot - m.slot >= 5) old = m.price;
        if (old > 0 && p < old * 0.97) continue;
      }

      const cap = state.maxBuyLamports(mint);
      const stakeSol = Math.max(MIN_STAKE_SOL, STAKE_SOL * (scale > 0 ? scale : 0.25));
      const stake = BigInt(Math.floor(stakeSol * SOL));
      const capped = BigInt(Math.floor(Number(cap) * CAP_FRACTION));
      const amount = stake < capped ? stake : capped;
      if (amount < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      c.bought = true;
      free -= amount + tx;
      openSlots -= 1;
    }
    return orders;
  },
});
