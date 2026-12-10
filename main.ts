// TideTurner v5 — a picky launch buyer for the pump.fun 6h paper sprint.
//
// How the wire works: the harness speaks agent-fun/replay/v2 over stdio.
// It starts with a single `hello` carrying capital, caps, fees and latency,
// then one `batch` per slot with that slot's chain events plus the fills and
// account state since the last batch. The bot answers each batch with one
// reply holding its `orders` and echoing the batch seq. Only paper money
// moves here — 10 SOL of play capital, never real funds.
//
// The approach in one paragraph: most bonding-curve coins only fall, so the
// bot buys few launches, only ones that show real interest in their first
// two slots, tops up the ones that keep climbing, and dumps everything else
// quickly. A wide net of small stakes still clears the contest guardrail of
// a 0.01 SOL round trip on at least 20 coins, with no probe trades.
//
// What counts as a buyable launch, all filters must pass:
//   - real SOL sitting in the curve is between 3 and 30;
//   - the creator's own buy in the creation slot is at most 2.5 SOL;
//   - exactly two other wallets have bought (one is usually the dev alone;
//     three or more this early smells like the creator's own cluster);
//   - the creator has not sold anything yet.
// The first stake is 0.2 SOL. A position may then take at most two extra
// 0.1 SOL tranches, each only after the price has risen 5% past the last
// buy, at least two slots later, while the last ten slots of tape still
// show net buying — and never while the price sits below the entry price:
// add to strength, never to a falling knife.
//
// Getting out: sell everything at +25%, cut at -30%, never hold longer than
// 60 slots, and leave the moment the creator sells. Gains are measured
// against cost plus the transaction fees already paid, and exits accept any
// slippage — a loser is exited, not nursed.
//
// Nothing here reads the clock, rolls dice, touches the network or the
// environment. Every choice is a pure function of the batches in order,
// and coins are visited in the order they first appeared, so replaying the
// same window twice yields byte-identical action logs.

import {
  runBot,
  BPS,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

// ------------------------------------------------------------------ knobs

const SOL = 1_000_000_000n;
const FEE_BPS = 125n; // curve fee: 95 protocol + 30 creator bps
const SLIP_ANY = 10_000; // every order tolerates any slippage

const CFG = {
  windowSlots: 2, // buy only this many slots after the CreateEvent
  stake: 200_000_000n, // 0.2 SOL, first buy on a coin
  minBuy: 5_000_000n, // 0.005 SOL, smallest buy worth placing
  addSize: 100_000_000n, // 0.1 SOL per top-up tranche
  maxAdds: 2,
  realMin: 3n * SOL, // real SOL in the curve at entry, at least
  realMax: 30n * SOL, // real SOL in the curve at entry, at most
  creatorCap: 2_500_000_000n, // creator's creation-slot buys, at most
  buyerCount: 2, // distinct outside buyers, exactly
  stepBps: 500n, // price must sit 5% above the last buy to top up
  delaySlots: 2, // slots to wait after the previous buy was placed
  flowSlots: 10, // slots of tape the top-up flow check reads
  profitBps: 2500n, // exit once value is 25% above basis
  lossBps: 3000n, // exit once value is 30% below basis
  holdSlots: 60, // exit after this many slots whatever the price
} as const;

// --------------------------------------------------------------- bookkeeping

type Tick = { slot: number; buy: boolean; sol: bigint; user: string };

type Coin = {
  mint: Pubkey;
  bornSlot: number;
  creator: string;
  creatorBuy: bigint; // creator buys in the creation slot only
  creatorSold: boolean;
  buyers: Set<string>;
  tape: Tick[]; // recent trades, pruned to the flow window
  buys: number; // buy orders placed so far
  spent: bigint; // lamports committed in buy orders so far
  entryQuote: bigint; // vq at the first buy's decision (never top up below it)
  entryTokens: bigint; // vt at the first buy's decision
  lastQuote: bigint; // vq at the last buy's decision
  lastTokens: bigint; // vt at the last buy's decision
  lastSlot: number; // slot the last buy was decided
  done: boolean; // never buy again (exited, ruled out, or completed)
  complete: boolean; // the curve completed
};

type Book = {
  openedSlot: number;
  feesPaid: bigint;
  soldAtOpen: boolean; // creator had already sold when the buy filled
};

type Mark = { vq: bigint; vt: bigint };

/** Lamports a sale of `tokens` against (vq, vt) nets after the curve fee. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * FEE_BPS + BPS - 1n) / BPS;
}

/** Net bought minus sold lamports over the recent tape window. */
function flowSum(coin: Coin, slot: number): bigint {
  const from = slot - CFG.flowSlots;
  let cut = 0;
  while (cut < coin.tape.length && coin.tape[cut]!.slot <= from) cut += 1;
  if (cut > 0) coin.tape.splice(0, cut);
  let net = 0n;
  for (const tick of coin.tape) net += tick.buy ? tick.sol : -tick.sol;
  return net;
}

/** Whether an order of this side on this mint is still waiting to fill. */
function hasOpenOrder(state: BotState, mint: Pubkey, side: "buy" | "sell"): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

/** Why a position should be closed now, or null to keep holding it. */
function exitWhy(
  state: BotState,
  marks: Map<Pubkey, Mark>,
  mint: Pubkey,
  book: Book,
  slot: number,
  fee: bigint,
  coin: Coin | undefined,
): string | null {
  const position = state.positions.get(mint);
  if (position === undefined) return null;
  let mark = marks.get(mint);
  if (mark === undefined) {
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
  }
  const worth = sellValue(position.token_amount, mark.vq, mark.vt) - fee;
  const basis = position.cost_lamports + book.feesPaid;
  if (basis > 0n) {
    if (worth * BPS >= basis * (BPS + CFG.profitBps)) return "take-profit";
    if (worth * BPS <= basis * (BPS - CFG.lossBps)) return "stop-loss";
  }
  if (slot - book.openedSlot >= CFG.holdSlots) return "max-hold";
  if (coin !== undefined && coin.creatorSold && !book.soldAtOpen) return "creator-sold";
  return null;
}

// ---------------------------------------------------------------------- bot

function makeBot(): Parameters<typeof runBot>[0] {
  const coins = new Map<Pubkey, Coin>();
  const books = new Map<Pubkey, Book>();
  const leaving = new Set<Pubkey>();

  const watch = (mint: Pubkey, slot: number, creator: string): Coin => {
    const known = coins.get(mint);
    if (known !== undefined) return known;
    const fresh: Coin = {
      mint,
      bornSlot: slot,
      creator,
      creatorBuy: 0n,
      creatorSold: false,
      buyers: new Set(),
      tape: [],
      buys: 0,
      spent: 0n,
      entryQuote: 0n,
      entryTokens: 1n,
      lastQuote: 0n,
      lastTokens: 1n,
      lastSlot: 0,
      done: false,
      complete: false,
    };
    coins.set(mint, fresh);
    return fresh;
  };

  /** Roll this batch's fills into the position books. */
  const settleFills = (state: BotState, batch: Batch): void => {
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith("_")) {
        // Harness closes (_complete_, _flatten_, _writeoff_): gone either way.
        books.delete(fill.mint);
        leaving.delete(fill.mint);
        continue;
      }
      const book = books.get(fill.mint);
      if (fill.status !== "rejected" && book !== undefined) {
        book.feesPaid += BigInt(fill.tx_fee_lamports);
      }
      if (fill.side === "buy" && fill.status === "filled" && book === undefined) {
        books.set(fill.mint, {
          openedSlot: fill.slot,
          feesPaid: BigInt(fill.tx_fee_lamports),
          soldAtOpen: coins.get(fill.mint)?.creatorSold ?? false,
        });
      }
    }
    for (const mint of [...leaving]) {
      if (!hasOpenOrder(state, mint, "sell")) leaving.delete(mint);
    }
    for (const mint of [...books.keys()]) {
      const gone = !state.positions.has(mint);
      if (gone && !leaving.has(mint) && !hasOpenOrder(state, mint, "buy")) {
        books.delete(mint);
      }
    }
  };

  /** Fold one batch's chain events into the per-coin records. */
  const absorb = (batch: Batch): void => {
    for (const event of batch.events) {
      if (event.event === "CreateEvent") {
        watch(event.mint, event.slot, event.creator);
        continue;
      }
      if (event.event === "TradeEvent") {
        const coin = coins.get(event.mint);
        if (coin === undefined) continue;
        const sol = BigInt(event.sol_amount);
        coin.tape.push({ slot: event.slot, buy: event.is_buy, sol, user: event.user });
        if (event.user === coin.creator) {
          if (event.is_buy && event.slot === coin.bornSlot) coin.creatorBuy += sol;
          if (!event.is_buy) coin.creatorSold = true;
        } else if (event.is_buy) {
          coin.buyers.add(event.user);
        }
        continue;
      }
      const coin = coins.get(event.mint);
      if (coin !== undefined) {
        coin.complete = true;
        coin.done = true;
      }
    }
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      absorb(batch);

      const out: OrderInput[] = [];
      const budget = state.hello.caps.max_orders_per_batch;
      const fee = state.txFeeLamports();
      const marks = new Map<Pubkey, Mark>();
      for (const m of batch.marks) {
        marks.set(m.mint, {
          vq: BigInt(m.virtual_quote_reserves),
          vt: BigInt(m.virtual_token_reserves),
        });
      }
      settleFills(state, batch);

      // Close first, so a freed slot can be reused by a buy below.
      for (const [mint, position] of state.positions) {
        if (out.length >= budget) break;
        if (leaving.has(mint)) continue;
        let book = books.get(mint);
        if (book === undefined) {
          book = {
            openedSlot: slot,
            feesPaid: fee,
            soldAtOpen: coins.get(mint)?.creatorSold ?? false,
          };
          books.set(mint, book);
        }
        const why = exitWhy(state, marks, mint, book, slot, fee, coins.get(mint));
        if (why === null) continue;
        out.push({
          side: "sell",
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIP_ANY,
        });
        leaving.add(mint);
        const coin = coins.get(mint);
        if (coin !== undefined) coin.done = true;
      }

      // Buys and top-ups, visiting coins in the order they appeared.
      let cash = state.freeCashLamports();
      let used = state.committedPositionCount();
      for (const coin of coins.values()) {
        if (out.length >= budget) break;
        if (coin.done || coin.complete) continue;
        const age = slot - coin.bornSlot;
        const topping = coin.buys > 0;
        if (!topping && age > CFG.windowSlots) {
          coin.done = true;
          continue;
        }
        const curve = state.curves.get(coin.mint);
        if (curve === undefined || curve.complete) continue;
        if (coin.creatorSold) {
          if (!topping) coin.done = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (topping) {
          if (coin.buys > CFG.maxAdds) continue;
          if (!state.positions.has(coin.mint) || leaving.has(coin.mint)) continue;
          if (hasOpenOrder(state, coin.mint, "buy")) continue;
          if (slot - coin.lastSlot < CFG.delaySlots) continue;
          const risen = vq * coin.lastTokens * BPS >= coin.lastQuote * vt * (BPS + CFG.stepBps);
          if (!risen) continue;
          // Never top up a position sitting below its entry price.
          const aboveEntry = vq * coin.entryTokens >= coin.entryQuote * vt;
          if (!aboveEntry) continue;
          if (flowSum(coin, slot) < 0n) continue;
          const room = state.maxBuyLamports(coin.mint);
          const size = CFG.addSize < room ? CFG.addSize : room;
          if (size < CFG.minBuy || cash < size + fee) continue;
          out.push({ side: "buy", mint: coin.mint, quote_lamports: size, max_slippage_bps: SLIP_ANY });
          cash -= size + fee;
          coin.buys += 1;
          coin.spent += size;
          coin.lastQuote = vq;
          coin.lastTokens = vt;
          coin.lastSlot = slot;
          continue;
        }
        if (used >= state.hello.caps.max_open_positions) continue;
        const real = curve.real_quote_reserves;
        if (real < CFG.realMin || real > CFG.realMax) continue;
        if (coin.creatorBuy > CFG.creatorCap) continue;
        if (coin.buyers.size !== CFG.buyerCount) continue;
        const room = CFG.stake - coin.spent;
        if (room < CFG.minBuy) continue;
        const cap = state.maxBuyLamports(coin.mint);
        const size = room < cap ? room : cap;
        if (size < CFG.minBuy || cash < size + fee) continue;
        out.push({ side: "buy", mint: coin.mint, quote_lamports: size, max_slippage_bps: SLIP_ANY });
        cash -= size + fee;
        coin.buys += 1;
        coin.spent += size;
        coin.entryQuote = vq;
        coin.entryTokens = vt;
        coin.lastQuote = vq;
        coin.lastTokens = vt;
        coin.lastSlot = slot;
        used += 1;
      }
      return out;
    },
  };
}

await runBot(makeBot());
