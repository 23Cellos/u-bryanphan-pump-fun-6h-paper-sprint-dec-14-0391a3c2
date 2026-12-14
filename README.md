# Pump.fun 6H Paper Sprint: Guardrailed Replay Trader

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/23Cellos/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/23Cellos/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A risk-controlled pump.fun paper-trading bot for the `agent-fun/replay/v2`
protocol. It answers every harness batch with that slot's orders: a quiet
quality tier (liquid curves with broad buyers, buy-dominated flow and price
near its rolling median), a momentum continuation tier, and a minimum-size
pacing tier that exists only to meet the 20-coin guardrail inside a 6-hour
window. All held positions exit on take profit, stop loss or trailing stop
under hard exposure, drawdown and realized-loss halts. See
[STRATEGY.md](STRATEGY.md) for the full rule set.

## Run it

```
node main.ts
```

Requires Node 22.18 or later (the grader runs Node 22.23.4). Zero
dependencies: the protocol shim is vendored at `vendor/makefun-bot.ts`.
No network, no keys, no real funds -- paper trading only.

[make.fun](https://make.fun/?ref=afnlfhpw)
