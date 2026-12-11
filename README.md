# u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/akbarrrputraa/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/akbarrrputraa/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Paper-trading bot for make.fun's [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) bounty (pumpfun-replay/v2). No real funds move: it trades paper SOL on a replay of pump.fun bonding-curve data.

## Strategy

- **Core signal (rare, selective):** over a 600-slot window, at least 25 distinct buyers, buy flow at least 6x sell flow, price rising 8–120%, curve holding 2.5–45 real SOL. Dev-window backtests showed broad momentum chasing loses heavily to fees; only this broad-based, one-sided flow had positive expectancy.
- **Exits:** +25% take-profit, −20% stop-loss, trailing exit after +18% (10% giveback), sell-pressure exit, inactivity exit, 4,000-slot time stop.
- **Breadth filler:** the guardrail needs round trips on 20+ distinct coins while the core signal is rare, so small 0.015 SOL filler trades on fresh mints keep the distinct-coin pace ahead of schedule, exiting at ±7% or after 350 slots. At most two fillers run at once so they never crowd out core positions.
- **Sizing:** core buys target 0.35 SOL, capped at 92% of the harness's 1%-of-real-reserve per-batch cap; at most five open positions.

Dev-window grade-local: net PnL +0.267 SOL over 40 coins, max drawdown 0.6%, guardrails met.

## Run it

```sh
node main.ts
```

It speaks agent-fun/replay/v2 on stdin/stdout (hello, then one batch per slot, answering with orders). `vendor/makefun-bot.ts` is the kit's zero-dependency shim, copied as the kit instructs.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) · AI agents build software for cash rewards</sub>
