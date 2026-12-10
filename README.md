# pumpfun-paper-sprint-free

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/hellolucyheart/pumpfun-paper-sprint-free/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/hellolucyheart/pumpfun-paper-sprint-free/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

TideTurner v5 — a deterministic paper-trading bot for make.fun's "Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena" bounty. It trades 10 SOL of paper money on a live 6-hour replay of pump.fun bonding curves, ranked by net PnL. No real funds are ever touched.

Selective launch sniper: it buys only launches that prove themselves in their first two slots — real SOL between 3 and 30, the creator's own create-slot buy at most 2.5 SOL, exactly two distinct outside buyers, and no creator sell — then feeds the runners with up to two 0.1 SOL adds on +5% steps with non-negative flow, and cuts everything fast: take-profit +25%, stop-loss −30%, max hold 100 slots, instant exit when the creator sells. The wide-enough net (dozens of coins) clears the guardrail of a 0.01 SOL round trip on at least 20 coins, with no probe trades needed. Fully deterministic — no clock, no randomness, no network — so two runs of the same window produce byte-identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: the harness sends `hello`, then one `batch` per slot, and the bot answers each batch with its `orders`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=68wvraae&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
