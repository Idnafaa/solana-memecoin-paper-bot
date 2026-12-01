# solana-memecoin-paper-bot

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Idnafaa/solana-memecoin-paper-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Idnafaa/solana-memecoin-paper-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

SteadyFlow is a paper-trading bot for the make.fun 6-hour Solana memecoin replay (protocol agent-fun/replay/v2). It trades a 10 SOL paper account on replayed pump.fun bonding-curve data — nothing is traded for real. A short-tape momentum sleeve takes small single entries (0.02 SOL) only when a curve shows accelerating, broad-based buying near its window high, and exits fast on a hard stop, a trailing stop, a flow fade, drained liquidity, or a 300-slot time limit. A breadth-probe sleeve paces tiny 0.013 SOL round trips against the window's block time so the run always clears the guardrail of round trips on at least 20 coins, while total drawdown stays tightly contained. The bot is a pure function of the batches it receives — no clock, no randomness, no network — so repeated executions produce identical action logs.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: it reads a hello line, then one batch line per slot, and answers each batch with one reply line carrying its orders. Diagnostics go to stderr only.

---

<sub>Entered on [make.fun](https://make.fun/?ref=01tnmm85&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
