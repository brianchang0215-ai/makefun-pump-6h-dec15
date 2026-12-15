// Pump.fun 6H paper sprint bot.
//
// Two tiers, both deterministic and driven only by the replay events:
//  1. Primary: momentum continuation on coins that are already at least
//     15 minutes old. Young coins mostly die within minutes; the dev window
//     showed older coins with a fresh 30-second buy surge are the ones that
//     can still run. Winners are given room (take-profit +100%, wide trail),
//     losers are cut by stop-loss or a 5-minute "dead" exit.
//  2. Filler: the guardrails need round trips on at least 20 distinct coins
//     in the 6-hour final, which the selective primary tier alone will not
//     reach. Small 0.013 SOL trades on active coins, paced against elapsed
//     time, fill the quota at minimal cost. They never block the primary
//     tier: at most 3 open positions may be fillers, and a coin first traded
//     as a filler can still be entered later by the primary tier.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';

interface Tier {
  ageMin: number;
  ageMax: number;
  realMin: number;
  realMax: number;
  tradesMin: number;
  peakFrac: number;
  windowSec: number;
  winTradesMin: number;
  changeMin: number;
  changeMax: number;
  buySolMin: number;
  buySellRatio: number;
  buyersMin: number;
  sizeMaxSol: number;
  sizeMinSol: number;
  takeProfit: number;
  stopLoss: number;
  trailActivate: number;
  trailDrop: number;
  timeStopSec: number;
  deadTimeSec: number;
  deadRet: number;
}

const PRIMARY: Tier = {
  ageMin: 900, ageMax: 21600, realMin: 5, realMax: 25, tradesMin: 20,
  peakFrac: 0.8, windowSec: 30, winTradesMin: 5, changeMin: 0.08,
  changeMax: 1.5, buySolMin: 1.2, buySellRatio: 1.5, buyersMin: 3,
  sizeMaxSol: 0.5, sizeMinSol: 0.02, takeProfit: 1.0, stopLoss: 0.25,
  trailActivate: 0.4, trailDrop: 0.25, timeStopSec: 900,
  deadTimeSec: 300, deadRet: 0.02,
};

const FILLER: Tier = {
  ageMin: 120, ageMax: 21600, realMin: 2, realMax: 60, tradesMin: 10,
  peakFrac: 0.65, windowSec: 30, winTradesMin: 4, changeMin: -0.15,
  changeMax: 0.8, buySolMin: 0.5, buySellRatio: 1.0, buyersMin: 2,
  sizeMaxSol: 0.013, sizeMinSol: 0.011, takeProfit: 0.35, stopLoss: 0.18,
  trailActivate: 0.2, trailDrop: 0.12, timeStopSec: 600,
  deadTimeSec: 180, deadRet: 0.0,
};

const COOLDOWN_SEC = 1800;
const FINAL_SEC = 21600;

interface TradeRec { ts: number; price: number; amt: number; isBuy: boolean; user: string }
interface Coin {
  createTs: number | null;
  firstTs: number | null;
  creator: string | null;
  creatorSold: number;
  trades: number;
  peak: number;
  lastPrice: number;
  realSol: number;
  complete: boolean;
  hist: TradeRec[];
}
interface Position {
  tier: 1 | 2;
  entryPrice: number;
  entryTs: number;
  peakPrice: number;
  tokens: bigint;
}
interface Intent { side: 'buy' | 'sell'; mint: string; tier: 1 | 2; ts: number }

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const intents = new Map<string, Intent>();
const pendingMints = new Set<string>();
const distinct = new Set<string>();
const cooldown = new Map<string, { until: number; tier: 1 | 2 }>();
let startTs: number | null = null;
let lastTs = 0;
let orderSeq = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      createTs: null, firstTs: null, creator: null, creatorSold: 0,
      trades: 0, peak: 0, lastPrice: 0, realSol: 0, complete: false, hist: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.floor(sol * 1e9));
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];

    // Resolve our intents from fills.
    for (const f of batch.fills) {
      const intent = intents.get(f.client_id);
      if (!intent) continue;
      intents.delete(f.client_id);
      pendingMints.delete(intent.mint);
      if (f.status !== 'filled') continue;
      if (intent.side === 'buy') {
        distinct.add(intent.mint);
        const tokens = BigInt(f.token_amount);
        // Curve price at fill, in lamports per token base unit (the same units
        // as virtual_quote_reserves / virtual_token_reserves). Strip the
        // ~1.25% curve fee back out of the quote, otherwise every return is
        // understated by about 2.5% round-trip.
        const price = tokens > 0n
          ? (Number(BigInt(f.quote_lamports)) * 0.9875) / Number(tokens)
          : coin(intent.mint).lastPrice;
        const existing = positions.get(intent.mint);
        if (existing) {
          existing.entryPrice =
            (existing.entryPrice * Number(existing.tokens) + price * Number(tokens)) /
            Number(existing.tokens + tokens);
          existing.tokens += tokens;
        } else {
          positions.set(intent.mint, {
            tier: intent.tier, entryPrice: price, entryTs: intent.ts,
            peakPrice: price, tokens,
          });
        }
      } else {
        const pos = positions.get(intent.mint);
        if (pos) {
          positions.delete(intent.mint);
          cooldown.set(intent.mint, { until: lastTs + COOLDOWN_SEC, tier: pos.tier });
        }
      }
    }
    // Harness closes (complete / flatten) also end positions.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_') && f.status === 'filled') {
        positions.delete(f.mint);
        pendingMints.delete(f.mint);
      }
    }

    const sendBuy = (mint: string, tier: 1 | 2, sizeSol: number, ts: number) => {
      const cap = state.maxBuyLamports(mint);
      if (cap === 0n) return;
      let lamports = solToLamports(sizeSol);
      const capUse = (cap * 90n) / 100n;
      if (lamports > capUse) lamports = capUse;
      const t = tier === 1 ? PRIMARY : FILLER;
      if (lamports < solToLamports(t.sizeMinSol)) return;
      if (lamports + state.txFeeLamports() > state.freeCashLamports()) return;
      const id = `b${++orderSeq}`;
      intents.set(id, { side: 'buy', mint, tier, ts });
      pendingMints.add(mint);
      orders.push({
        side: 'buy', client_id: id, mint,
        quote_lamports: lamports, max_slippage_bps: 2000,
      });
    };

    const sendSell = (mint: string, ts: number) => {
      const holding = state.positions.get(mint);
      const pos = positions.get(mint);
      if (!holding || !pos || holding.token_amount === 0n) return;
      const id = `s${++orderSeq}`;
      intents.set(id, { side: 'sell', mint, tier: pos.tier, ts });
      pendingMints.add(mint);
      orders.push({
        side: 'sell', client_id: id, mint,
        token_amount: holding.token_amount, max_slippage_bps: 3000,
      });
    };

    for (const e of batch.events) {
      const ts = Number(BigInt(e.timestamp));
      if (startTs === null) startTs = ts;
      lastTs = ts;
      const c = coin(e.mint);

      if (e.event === 'CreateEvent') {
        c.createTs = ts;
        c.creator = e.creator;
        continue;
      }
      if (e.event === 'CompleteEvent') {
        c.complete = true;
        if (positions.has(e.mint) && !pendingMints.has(e.mint)) sendSell(e.mint, ts);
        continue;
      }

      // TradeEvent
      const price = Number(BigInt(e.virtual_quote_reserves)) /
        Number(BigInt(e.virtual_token_reserves));
      const realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
      const amt = Number(BigInt(e.quote_amount)) / 1e9;
      if (c.firstTs === null) c.firstTs = ts;
      c.trades += 1;
      c.lastPrice = price;
      c.realSol = realSol;
      if (price > c.peak) c.peak = price;
      if (e.user === c.creator && !e.is_buy) c.creatorSold += amt;
      c.hist.push({ ts, price, amt, isBuy: e.is_buy, user: e.user });
      if (c.hist.length > 300) c.hist = c.hist.filter((h) => ts - h.ts <= 900);

      const pos = positions.get(e.mint);
      if (pos) {
        if (price > pos.peakPrice) pos.peakPrice = price;
        if (!pendingMints.has(e.mint)) {
          const t = pos.tier === 1 ? PRIMARY : FILLER;
          const ret = price / pos.entryPrice - 1;
          const hold = ts - pos.entryTs;
          const exit =
            ret >= t.takeProfit ||
            ret <= -t.stopLoss ||
            (pos.peakPrice / pos.entryPrice - 1 >= t.trailActivate &&
              price / pos.peakPrice - 1 <= -t.trailDrop) ||
            hold >= t.timeStopSec ||
            (hold >= t.deadTimeSec && ret < t.deadRet);
          if (exit) sendSell(e.mint, ts);
        }
        continue;
      }

      // Entry evaluation.
      if (c.complete || pendingMints.has(e.mint)) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) continue;
      const committed = state.committedPositionCount() +
        orders.filter((o) => o.side === 'buy').length;
      if (committed >= state.hello.caps.max_open_positions) continue;

      const age = ts - (c.createTs ?? c.firstTs ?? ts);
      const elapsed = ts - (startTs ?? ts);
      const paceTarget = Math.min(26, 6 + (elapsed / 3600) * 4);
      const tiers: Array<[1 | 2, Tier]> = [[1, PRIMARY]];
      if (elapsed < FINAL_SEC && distinct.size < paceTarget) tiers.push([2, FILLER]);

      for (const [tier, t] of tiers) {
        if (tier === 2 && distinct.has(e.mint)) continue;
        if (tier === 2 && positions.size >= 3) continue;
        const cd = cooldown.get(e.mint);
        if (cd && ts < cd.until && !(tier === 1 && cd.tier === 2)) continue;
        if (age < t.ageMin || age > t.ageMax) continue;
        if (realSol < t.realMin || realSol > t.realMax) continue;
        if (c.trades < t.tradesMin) continue;
        if (c.peak > 0 && price / c.peak < t.peakFrac) continue;

        let buySol = 0;
        let sellSol = 0;
        let winTrades = 0;
        let firstPrice = 0;
        const buyers = new Set<string>();
        for (let i = c.hist.length - 1; i >= 0; i--) {
          const h = c.hist[i];
          if (ts - h.ts > t.windowSec) break;
          winTrades += 1;
          firstPrice = h.price;
          if (h.isBuy) { buySol += h.amt; buyers.add(h.user); }
          else sellSol += h.amt;
        }
        if (winTrades < t.winTradesMin || firstPrice === 0) continue;
        const change = price / firstPrice - 1;
        if (change < t.changeMin || change > t.changeMax) continue;
        if (buySol < t.buySolMin) continue;
        if (sellSol > 0 && buySol / sellSol < t.buySellRatio) continue;
        if (buyers.size < t.buyersMin) continue;

        const sizeSol = Math.min(t.sizeMaxSol, 0.009 * realSol);
        sendBuy(e.mint, tier, sizeSol, ts);
        break;
      }
    }

    // Time-stop quiet positions that stopped trading.
    for (const [mint, pos] of positions) {
      if (pendingMints.has(mint)) continue;
      const t = pos.tier === 1 ? PRIMARY : FILLER;
      if (lastTs - pos.entryTs >= t.timeStopSec &&
          orders.length < state.hello.caps.max_orders_per_batch) {
        sendSell(mint, lastTs);
      }
    }

    return orders;
  },
});
