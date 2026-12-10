// TideTurner v5 — selective launch sniper for the pump.fun 6H paper sprint.
//
// The harness speaks agent-fun/replay/v2: it opens with one `hello` (capital,
// caps, fees, latency in slots), then sends one `batch` per slot — that slot's
// chain events, the fills and account state since the previous batch. The bot
// answers every batch with its `orders`, one reply per batch, echoing the
// batch's seq. Paper money only: 10 SOL of play capital, no real funds.
//
// The idea — buy a few launches that prove themselves in their first slots,
// feed the ones that keep proving it, and cut everything else fast:
//
//   Entry. A coin is watched from its CreateEvent. Inside its first two
//   slots the bot buys only launches that clear every filter: real SOL
//   between 3 and 30 (real money is in, not a stillborn curve), the
//   creator's own create-slot buy at most 2.5 SOL, exactly two distinct
//   outside buyers (one buyer is a lonely dev wallet; three or more this
//   early is usually the creator's cluster waiting to dump), and the creator
//   has not sold a single token. One small stake per coin.
//
//   Adds. A live position gets at most two more tranches of 0.1 SOL, each
//   only once the price has stepped at least 5% above the last buy's
//   decision price, at least two slots later, and while the recent net flow
//   is still non-negative — feed strength, never average down.
//
//   Exit. Take profit at +25%, cut at -30%, never hold past 60 slots, and
//   leave at once when the creator sells. The exit basis is cost plus the
//   transaction fees already paid, and sells tolerate any slippage: a
//   bleeding coin is exited, never nursed while its sell orders bounce.
//   (60 slots, not 100: on the dev window the shorter hold kept +0.197 SOL
//   net against +0.127 at 100 slots — most coins that have not run by then
//   only bleed fees while they wait.)
//
//   Why selective: on bonding curves most coins only fall. A launch that is
//   going to run shows it in its first minutes; everything else is a slow
//   bleed, so the bot pays the smallest possible tuition on the losers and
//   lets the few runners carry the run. The wide-enough net (dozens of
//   coins) also clears the contest's guardrail of a 0.01 SOL round trip on
//   at least 20 coins, with no probe trades needed.
//
// Determinism: no clock, no randomness, no environment, no network. Every
// decision is a pure function of the batches in order, and iteration follows
// insertion order of the per-coin records, so two runs of the same window
// produce byte-identical action logs.

import {
  BPS,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning

const LAMPORTS_PER_SOL = 1_000_000_000n;
const CURVE_FEE_BPS = 125n; // 1.25% curve fee (95 protocol + 30 creator bps)
const ANY_SLIPPAGE = 10_000; // buys and sells tolerate any slippage

const TUNE = {
  entryWindowSlots: 2, // buy only within this many slots of the CreateEvent
  firstStakeLamports: 200_000_000n, // 0.2 SOL, first buy per coin
  smallestBuyLamports: 5_000_000n, // 0.005 SOL, smallest buy worth sending
  addLamports: 100_000_000n, // 0.1 SOL per add-on tranche
  maxAdds: 2,
  minRealSol: 3n * LAMPORTS_PER_SOL, // real SOL at entry, min
  maxRealSol: 30n * LAMPORTS_PER_SOL, // real SOL at entry, max
  maxCreatorBuy: 2_500_000_000n, // creator's create-slot buys, at most
  buyersExactly: 2, // distinct non-creator buyers, exactly
  addStepBps: 500n, // price must be 5% above the last buy's price
  addDelaySlots: 2, // slots after the previous buy was decided
  flowWindowSlots: 10, // slots of recent tape the add's flow reads
  takeProfitBps: 2500n, // sell when value >= basis * (1 + 25%)
  stopLossBps: 3000n, // sell when value <= basis * (1 - 30%)
  maxHoldSlots: 60, // slots; exit after this long whatever the price
} as const;

// ---------------------------------------------------------------- records

interface TapeTick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
}

/** Everything the bot remembers about one launch. */
interface Launch {
  mint: Pubkey;
  createdSlot: number;
  creator: string;
  /** Creator's buys in the create slot only (lamports). */
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  buyers: Set<string>;
  /** Trades of the last flow-window slots (older ones dropped). */
  tape: TapeTick[];
  buysSent: number;
  spentLamports: bigint;
  /** Decision price (vq/vt pair) and slot of the last buy sent. */
  lastBuyQuote: bigint;
  lastBuyTokens: bigint;
  lastBuySlot: number;
  /** Never buy it again (exited, filtered out for good, or completed). */
  closed: boolean;
  complete: boolean;
}

/** An open position's bookkeeping, keyed by mint. */
interface OpenTrade {
  openedSlot: number;
  feesPaidLamports: bigint;
  creatorSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function proceedsAfterFees(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

/** Net lamports bought minus sold over the last flow-window slots. */
function recentInflow(launch: Launch, slot: number): bigint {
  const from = slot - TUNE.flowWindowSlots;
  let drop = 0;
  while (drop < launch.tape.length && launch.tape[drop]!.slot <= from) drop++;
  if (drop > 0) launch.tape.splice(0, drop);
  let net = 0n;
  for (const tick of launch.tape) net += tick.buy ? tick.sol : -tick.sol;
  return net;
}

function createBot(): Parameters<typeof runBot>[0] {
  const launches = new Map<Pubkey, Launch>();
  const open = new Map<Pubkey, OpenTrade>();
  const exiting = new Set<Pubkey>();

  const launchOf = (mint: Pubkey, slot: number, creator: string): Launch => {
    let found = launches.get(mint);
    if (found === undefined) {
      found = {
        mint,
        createdSlot: slot,
        creator,
        creatorBuyLamports: 0n,
        creatorSold: false,
        buyers: new Set(),
        tape: [],
        buysSent: 0,
        spentLamports: 0n,
        lastBuyQuote: 0n,
        lastBuyTokens: 1n,
        lastBuySlot: 0,
        closed: false,
        complete: false,
      };
      launches.set(mint, found);
    }
    return found;
  };

  const pendingSide = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  };

  /** Fold this batch's fills into the open-trade bookkeeping. */
  const reconcileFills = (state: BotState, batch: Batch): void => {
    for (const fill of batch.fills) {
      // Harness closes (`_complete_`, `_flatten_`, `_writeoff_`) arrive as
      // sell fills too: the position is gone either way.
      if (fill.client_id.startsWith('_')) {
        open.delete(fill.mint);
        exiting.delete(fill.mint);
        continue;
      }
      const trade = open.get(fill.mint);
      if (fill.status !== 'rejected' && trade !== undefined) {
        trade.feesPaidLamports += BigInt(fill.tx_fee_lamports);
      }
      if (fill.side === 'buy' && fill.status === 'filled' && trade === undefined) {
        open.set(fill.mint, {
          openedSlot: fill.slot,
          feesPaidLamports: BigInt(fill.tx_fee_lamports),
          creatorSoldAtOpen: launches.get(fill.mint)?.creatorSold ?? false,
        });
      }
    }
    for (const mint of [...exiting]) {
      if (!pendingSide(state, mint, 'sell')) exiting.delete(mint);
    }
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint) && !exiting.has(mint) && !pendingSide(state, mint, 'buy')) {
        open.delete(mint);
      }
    }
  };

  /** The exit reason for a position, or null when it should be held. */
  const exitReason = (
    state: BotState,
    mint: Pubkey,
    trade: OpenTrade,
    now: number,
    txFee: bigint,
  ): string | null => {
    const position = state.positions.get(mint);
    if (position === undefined) return null;
    const launch = launches.get(mint);
    let mark = batchMarks.get(mint);
    if (mark === undefined) {
      const curve = state.curves.get(mint);
      if (curve === undefined) return null;
      mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
    }
    const value = proceedsAfterFees(position.token_amount, mark.vq, mark.vt) - txFee;
    const basis = position.cost_lamports + trade.feesPaidLamports;
    if (basis > 0n) {
      if (value * BPS >= basis * (BPS + TUNE.takeProfitBps)) return 'take-profit';
      if (value * BPS <= basis * (BPS - TUNE.stopLossBps)) return 'stop-loss';
    }
    if (now - trade.openedSlot >= TUNE.maxHoldSlots) return 'max-hold';
    if (launch !== undefined && launch.creatorSold && !trade.creatorSoldAtOpen) return 'creator-sold';
    return null;
  };

  // Marks of the batch being answered; refreshed on every batch.
  let batchMarks = new Map<Pubkey, { vq: bigint; vt: bigint }>();

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;

      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          launchOf(event.mint, event.slot, event.creator);
        } else if (event.event === 'TradeEvent') {
          const launch = launches.get(event.mint);
          if (launch === undefined) continue;
          const sol = BigInt(event.sol_amount);
          launch.tape.push({ slot: event.slot, buy: event.is_buy, sol, user: event.user });
          const isCreator = event.user === launch.creator;
          if (event.is_buy) {
            if (isCreator && event.slot === launch.createdSlot) launch.creatorBuyLamports += sol;
            else if (!isCreator) launch.buyers.add(event.user);
          } else if (isCreator) {
            launch.creatorSold = true;
          }
        } else {
          const launch = launches.get(event.mint);
          if (launch !== undefined) {
            launch.complete = true;
            launch.closed = true;
          }
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      batchMarks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        batchMarks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      reconcileFills(state, batch);

      // Exits first, so a freed slot can be reused by an entry below.
      for (const [mint, position] of state.positions) {
        if (orders.length >= cap) break;
        if (exiting.has(mint)) continue;
        let trade = open.get(mint);
        if (trade === undefined) {
          trade = {
            openedSlot: now,
            feesPaidLamports: txFee,
            creatorSoldAtOpen: launches.get(mint)?.creatorSold ?? false,
          };
          open.set(mint, trade);
        }
        if (exitReason(state, mint, trade, now, txFee) === null) continue;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: ANY_SLIPPAGE });
        exiting.add(mint);
        const launch = launches.get(mint);
        if (launch !== undefined) launch.closed = true;
      }

      // Entries and adds, in first-seen launch order.
      let free = state.freeCashLamports();
      let openCount = state.committedPositionCount();
      for (const launch of launches.values()) {
        if (orders.length >= cap) break;
        if (launch.closed || launch.complete) continue;
        const age = now - launch.createdSlot;
        const isAdd = launch.buysSent > 0;
        if (!isAdd && age > TUNE.entryWindowSlots) {
          launch.closed = true;
          continue;
        }
        if (isAdd) {
          if (launch.buysSent > TUNE.maxAdds) continue;
          if (!state.positions.has(launch.mint) || exiting.has(launch.mint)) continue;
          if (pendingSide(state, launch.mint, 'buy')) continue;
        } else if (openCount >= state.hello.caps.max_open_positions) {
          continue;
        }
        const curve = state.curves.get(launch.mint);
        if (curve === undefined || curve.complete) continue;
        if (launch.creatorSold) {
          if (!isAdd) launch.closed = true;
          continue;
        }
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (isAdd) {
          // A further tranche once the launch has shown it is not an instant dump.
          if (now - launch.lastBuySlot < TUNE.addDelaySlots) continue;
          if (vq * launch.lastBuyTokens * BPS < launch.lastBuyQuote * vt * (BPS + TUNE.addStepBps)) continue;
          if (recentInflow(launch, now) < 0n) continue;
          const sizeCap = state.maxBuyLamports(launch.mint);
          const amount = TUNE.addLamports < sizeCap ? TUNE.addLamports : sizeCap;
          if (amount < TUNE.smallestBuyLamports || free < amount + txFee) continue;
          orders.push({ side: 'buy', mint: launch.mint, quote_lamports: amount, max_slippage_bps: ANY_SLIPPAGE });
          free -= amount + txFee;
          launch.buysSent += 1;
          launch.spentLamports += amount;
          launch.lastBuyQuote = vq;
          launch.lastBuyTokens = vt;
          launch.lastBuySlot = now;
          continue;
        }
        // Launch filters: real money in, a modest creator buy, exactly two
        // outside buyers, and no creator sell before entry.
        const realQuote = curve.real_quote_reserves;
        if (realQuote < TUNE.minRealSol || realQuote > TUNE.maxRealSol) continue;
        if (launch.creatorBuyLamports > TUNE.maxCreatorBuy) continue;
        if (launch.buyers.size !== TUNE.buyersExactly) continue;
        const room = TUNE.firstStakeLamports - launch.spentLamports;
        if (room < TUNE.smallestBuyLamports) continue;
        const sizeCap = state.maxBuyLamports(launch.mint);
        const amount = room < sizeCap ? room : sizeCap;
        if (amount < TUNE.smallestBuyLamports || free < amount + txFee) continue;
        orders.push({ side: 'buy', mint: launch.mint, quote_lamports: amount, max_slippage_bps: ANY_SLIPPAGE });
        free -= amount + txFee;
        launch.buysSent += 1;
        launch.spentLamports += amount;
        launch.lastBuyQuote = vq;
        launch.lastBuyTokens = vt;
        launch.lastBuySlot = now;
        openCount += 1;
      }
      return orders;
    },
  };
}

await runBot(createBot());
