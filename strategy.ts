// Fresh-launch scalper for the pump.fun replay: buy a new curve only while its
// early tape looks alive (a couple of distinct buyers, real SOL in the pool, no
// creator dump), then leave fast on a small take-profit, a wider stop, or a
// short holding window. Everything is decided from the batch the harness just
// delivered: no clock, no randomness, no network, no files at runtime.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Settings {
  minBuyers: number;
  maxBuyers: number;
  minRunupBps: number;
  maxRunupBps: number;
  minReserveSol: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minTrades: number;
  minFlowSol: number;
  flowWindowSlots: number;
  takeProfitBps: number;
  stopLossBps: number;
  holdSlots: number;
  trailBps: number;
  trailArmBps: number;
  stakeSol: number;
  maxSlippageBps: number;
  includeCreator: boolean;
  requireFreshBuy: boolean;
  skipCreatorSales: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  minBuyers: 1,
  maxBuyers: 2,
  minRunupBps: 0,
  maxRunupBps: 2000,
  minReserveSol: 2.5,
  minAgeSlots: 0,
  maxAgeSlots: 50,
  minTrades: 1,
  minFlowSol: 2.5,
  flowWindowSlots: 10,
  takeProfitBps: 2000,
  stopLossBps: 800,
  holdSlots: 2,
  trailBps: 0,
  trailArmBps: 1500,
  stakeSol: 0.3,
  maxSlippageBps: 2000,
  includeCreator: true,
  requireFreshBuy: false,
  skipCreatorSales: true,
};

const SCALE = 10n ** 12n;
const LAMPORTS_PER_SOL = 1_000_000_000n;
const MIN_BUY_LAMPORTS = 10_000_000n;

interface FlowTick {
  slot: number;
  deltaLamports: bigint;
}

interface Tape {
  mint: string;
  creator: string;
  bornSlot: number;
  firstPrice: bigint | null;
  buyers: Set<string>;
  trades: number;
  creatorSold: boolean;
  lastTradeBuy: boolean;
  flow: FlowTick[];
  completed: boolean;
}

interface OpenTrade {
  entryPrice: bigint;
  entrySlot: number;
  peakPrice: bigint;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (virtualQuote * SCALE) / virtualToken;
}

function moveBps(now: bigint, base: bigint): bigint {
  if (base <= 0n) return 0n;
  return ((now - base) * 10_000n) / base;
}

export function createStrategy(settings: Settings) {
  const tapes = new Map<string, Tape>();
  const open = new Map<string, OpenTrade>();
  const awaiting = new Map<string, OpenTrade>();
  const selling = new Set<string>();

  function tapeFor(mint: string, creator: string, slot: number): Tape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = {
        mint,
        creator,
        bornSlot: slot,
        firstPrice: null,
        buyers: new Set<string>(),
        trades: 0,
        creatorSold: false,
        lastTradeBuy: false,
        flow: [],
        completed: false,
      };
      tapes.set(mint, tape);
    }
    return tape;
  }

  function settleFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.side === 'buy') awaiting.delete(fill.mint);
        if (fill.side === 'sell') selling.delete(fill.mint);
        continue;
      }
      if (fill.side === 'buy') {
        // Entry basis is the filled price, not the decision-time quote: the
        // fill lands two slots after the decision and fast coins move a lot.
        const spent = BigInt(fill.quote_lamports);
        const tokens = BigInt(fill.token_amount);
        const entryPrice = tokens > 0n ? (spent * SCALE) / tokens : 0n;
        open.set(fill.mint, { entryPrice, entrySlot: fill.slot, peakPrice: entryPrice });
        awaiting.delete(fill.mint);
      }
      if (fill.side === 'sell') {
        open.delete(fill.mint);
        selling.delete(fill.mint);
      }
    }
    for (const [mint] of open) {
      if (!state.positions.has(mint)) open.delete(mint);
    }
  }

  function absorbEvents(state: BotState, batch: Batch): string[] {
    const touched: string[] = [];
    const seen = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const tape = tapeFor(event.mint, event.creator, event.slot);
        tape.bornSlot = event.slot;
        tape.creator = event.creator;
        continue;
      }
      if (event.event === 'CompleteEvent') {
        const tape = tapes.get(event.mint);
        if (tape !== undefined) tape.completed = true;
        continue;
      }
      const tape = tapeFor(event.mint, event.creator, event.slot);
      tape.trades += 1;
      tape.lastTradeBuy = event.is_buy;
      const amount = BigInt(event.sol_amount);
      tape.flow.push({ slot: event.slot, deltaLamports: event.is_buy ? amount : -amount });
      if (event.is_buy && (settings.includeCreator || event.user !== tape.creator)) {
        tape.buyers.add(event.user);
      }
      if (!event.is_buy && event.user === tape.creator) tape.creatorSold = true;
      if (tape.firstPrice === null) {
        tape.firstPrice = priceOf(BigInt(event.virtual_sol_reserves), BigInt(event.virtual_token_reserves));
      }
      if (!seen.has(event.mint)) {
        seen.add(event.mint);
        touched.push(event.mint);
      }
    }
    return touched;
  }

  function flowSince(tape: Tape, slot: number): bigint {
    const cutoff = slot - settings.flowWindowSlots;
    let total = 0n;
    for (const tick of tape.flow) {
      if (tick.slot > cutoff) total += tick.deltaLamports;
    }
    return total;
  }

  function entryOk(state: BotState, tape: Tape, slot: number): boolean {
    if (tape.completed) return false;
    if (settings.skipCreatorSales && tape.creatorSold) return false;
    if (tape.buyers.size < settings.minBuyers || tape.buyers.size > settings.maxBuyers) return false;
    if (tape.trades < settings.minTrades) return false;
    if (settings.requireFreshBuy && !tape.lastTradeBuy) return false;
    const age = slot - tape.bornSlot;
    if (age < settings.minAgeSlots || age > settings.maxAgeSlots) return false;
    const curve = state.curves.get(tape.mint);
    if (curve === undefined || curve.complete) return false;
    if (curve.real_quote_reserves < BigInt(Math.floor(settings.minReserveSol * 1e9))) return false;
    if (tape.firstPrice === null || tape.firstPrice <= 0n) return false;
    const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const runup = moveBps(now, tape.firstPrice);
    if (runup < BigInt(settings.minRunupBps) || runup > BigInt(settings.maxRunupBps)) return false;
    const flow = flowSince(tape, slot);
    if (flow < BigInt(Math.floor(settings.minFlowSol * 1e9))) return false;
    return true;
  }

  function exitOrders(state: BotState, slot: number): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, holding] of state.positions) {
      if (selling.has(mint)) continue;
      const trade = open.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (trade === undefined) {
        // Position without a recorded entry (e.g. harness close pending): hold it.
        continue;
      }
      if (now > trade.peakPrice) trade.peakPrice = now;
      const gain = moveBps(now, trade.entryPrice);
      const held = slot - trade.entrySlot;
      let leave = false;
      if (gain >= BigInt(settings.takeProfitBps)) leave = true;
      if (gain <= -BigInt(settings.stopLossBps)) leave = true;
      if (held >= settings.holdSlots) leave = true;
      if (settings.trailBps > 0 && gain >= BigInt(settings.trailArmBps)) {
        if (moveBps(now, trade.peakPrice) <= -BigInt(settings.trailBps)) leave = true;
      }
      if (leave) {
        selling.add(mint);
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: settings.maxSlippageBps });
      }
    }
    return orders;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    settleFills(state, batch);
    const touched = absorbEvents(state, batch);
    const orders: OrderInput[] = exitOrders(state, slot);
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return orders;
    const stake = BigInt(Math.floor(settings.stakeSol * 1e9));
    for (const mint of touched) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.positions.has(mint) || open.has(mint) || awaiting.has(mint)) continue;
      if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
      const tape = tapes.get(mint);
      if (tape === undefined) continue;
      if (!entryOk(state, tape, slot)) continue;
      const cap = state.maxBuyLamports(mint);
      const spend = stake < cap ? stake : cap;
      if (spend < MIN_BUY_LAMPORTS) continue;
      const alreadyCommitted = orders.reduce((sum, o) => sum + (o.side === 'buy' ? BigInt(o.quote_lamports) + state.txFeeLamports() : state.txFeeLamports()), 0n);
      if (state.freeCashLamports() - alreadyCommitted < spend + state.txFeeLamports()) continue;
      awaiting.set(mint, { entryPrice: 0n, entrySlot: slot, peakPrice: 0n });
      orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: settings.maxSlippageBps });
    }
    return orders;
  }

  return { onBatch };
}
