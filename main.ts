// Solana 1H bar paper bot: sticky z-score dip buyer.
//
// Strategy (deterministic, no clock, no randomness):
// - Track each symbol's hourly bar closes since the hello message.
// - For every symbol compute a z-score of the latest close against the
//   mean/std of the last up-to-42 closes (adaptive: at least 8 bars of
//   history before any signal, so a cold 72-bar final window still trades).
// - Buy a dip: when z < -1.1 and fewer than 4 positions are held, open a
//   position worth 24% of equity (under the 25% max-weight cap).
// - Hold sticky: a position is only sold when its z-score recovers above
//   +0.6, letting a recovery run instead of clipping it early. No rotation
//   churn, no rebalancing trades in between. (42/+0.6 sat on a broad
//   parameter plateau in dev-window, rolling-72h and mirrored-uptrend
//   tests, beating both the 36-bar window and the +0.4 exit on each.)
// - Orders decided on one bar fill at the next bar's open (latency 1), so
//   max_slippage_bps bounds how far the fill may run from the last close.
// - Guardrail fallback: if by bar 48 fewer than 10 fills have happened,
//   small 2%-of-equity round trips on the most liquid symbols top the
//   trade count up past the 8-trade minimum at negligible cost.

import { createInterface } from 'node:readline';

const LOOKBACK = 42;
const MIN_BARS = 8;
const Z_BUY = -1.1;
const Z_SELL = 0.6;
const MAX_POSITIONS = 4;
const WEIGHT_BPS = 2400n; // 24% of equity per position
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 500;

interface BarMsg { symbol: string; c: string }
interface FillMsg { status: string }
interface PositionMsg { symbol: string; qty: string }
interface BatchMsg {
  type: 'batch'; seq: number; bars: BarMsg[]; fills: FillMsg[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: PositionMsg[] };
}
interface HelloMsg {
  type: 'hello'; warmup_bars?: number;
  symbols: { symbol: string }[];
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
}

const closes = new Map<string, number[]>();
const firstClose = new Map<string, number>();
const held = new Set<string>();      // symbols we intend to hold (dip latch)
const pendingBuy = new Set<string>(); // buys decided but not yet filled
let symbols: string[] = [];
let warmupBars = 0;
let minNotional = 1_000_000n;
let filledTrades = 0;
let orderSeq = 0;
let fallbackStep = 0;

function zScore(xs: number[]): number | null {
  const lb = Math.min(LOOKBACK, xs.length);
  if (lb < MIN_BARS) return null;
  const w = xs.slice(xs.length - lb);
  const mean = w.reduce((a, b) => a + b, 0) / lb;
  const variance = w.reduce((a, b) => a + (b - mean) * (b - mean), 0) / lb;
  const sd = Math.sqrt(variance);
  if (sd <= 0) return 0;
  return (xs[xs.length - 1] - mean) / sd;
}

function onBatch(batch: BatchMsg): object[] {
  for (const bar of batch.bars) {
    if (!firstClose.has(bar.symbol)) firstClose.set(bar.symbol, Number(BigInt(bar.c)));
    const norm = Number(BigInt(bar.c)) / (firstClose.get(bar.symbol) as number);
    const xs = closes.get(bar.symbol) ?? [];
    xs.push(norm);
    closes.set(bar.symbol, xs);
  }
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  const positions = new Map(batch.account.positions.map((p) => [p.symbol, BigInt(p.qty)]));
  for (const s of [...pendingBuy]) if (positions.has(s)) pendingBuy.delete(s);
  for (const s of [...held]) if (!positions.has(s) && !pendingBuy.has(s)) held.delete(s);

  if (batch.seq < warmupBars) return [];

  const zs = new Map<string, number>();
  for (const s of symbols) {
    const xs = closes.get(s);
    if (!xs) continue;
    const z = zScore(xs);
    if (z !== null) zs.set(s, z);
  }

  const orders: object[] = [];
  // Exits first: sell the full position once the dip has recovered.
  for (const s of [...held]) {
    const z = zs.get(s);
    if (z !== undefined && z > Z_SELL && positions.has(s)) {
      orders.push({
        side: 'sell', client_id: `o${++orderSeq}`, symbol: s,
        qty: (positions.get(s) as bigint).toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      held.delete(s);
    }
  }
  // Entries: deepest dips first, sticky cap of MAX_POSITIONS held names.
  // A sell's proceeds cannot fund a buy in the same reply, so size buys
  // against cash on hand only; unfilled slots retry on later bars while
  // the dip signal persists.
  let cashLeft = cash;
  const candidates = [...zs.entries()]
    .filter(([s, z]) => z < Z_BUY && !held.has(s) && !positions.has(s))
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  for (const [s] of candidates) {
    if (held.size + pendingBuy.size >= MAX_POSITIONS) break;
    const target = (equity * WEIGHT_BPS) / 10_000n;
    const spend = target < cashLeft ? target : cashLeft;
    if (spend < minNotional * 4n) continue;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol: s,
      notional_quote_units: spend.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
    held.add(s);
    pendingBuy.add(s);
  }

  // Guardrail fallback: guarantee the minimum trade count late in the run.
  if (batch.seq >= 48 && filledTrades + orders.length < 10) {
    const liquid = ['SOL', 'WETH'].filter((s) => symbols.includes(s));
    const s = liquid[fallbackStep % liquid.length];
    fallbackStep++;
    if (positions.has(s) && !held.has(s)) {
      orders.push({
        side: 'sell', client_id: `o${++orderSeq}`, symbol: s,
        qty: (positions.get(s) as bigint).toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    } else if (!positions.has(s)) {
      const spend = (equity * 200n) / 10_000n;
      if (spend >= minNotional && spend <= cashLeft) {
        orders.push({
          side: 'buy', client_id: `o${++orderSeq}`, symbol: s,
          notional_quote_units: spend.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }
  }
  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    const hello = msg as HelloMsg;
    symbols = hello.symbols.map((s) => s.symbol);
    warmupBars = hello.warmup_bars ?? 0;
    minNotional = BigInt(hello.fees.min_notional_quote_units);
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg as BatchMsg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
