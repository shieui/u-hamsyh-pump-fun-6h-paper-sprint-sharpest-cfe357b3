# Pump.fun 6h Paper Sprint — selective momentum bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/shieui/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/shieui/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Entry for the make.fun bounty
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).

`main.ts` is a deterministic, stdlib-only Node 22 bot speaking the
`agent-fun/replay/v2` protocol: it reads the harness `hello` line, then
answers every `batch` (slot, events, marks, fills, account) with a `reply`
carrying its `orders`.

## Strategy

Most fresh pump.fun coins die; a few run. The bot only buys coins that
already show paid-for demand:

- real SOL in the curve between 5 and 40, at least 6 distinct buyers;
- price up 4–50% over the last ~80 slots, but not spiking vertically in
  the last 10 slots (fills land 2 slots later, at the top of a spike);
- buyers dominating at least 82% of recent (600-slot) flow volume;
- price within 6% of its recent peak, not already up 4x in 6 minutes.

Positions are sized just under the per-order cap (1% of real reserves,
max 0.4 SOL). Exits are mechanical: +45% take profit, −12% stop loss, a
trailing stop once a position is up 22%, and a time stop for coins that
stall. Each coin is traded at most once.

Because the guardrails require round trips on 20+ coins in a 6-hour
window, a pacing rule adds tiny filler trades (0.022 SOL, looser filters)
only when the round-trip pace falls behind target; core positions always
get first claim on the 5 position slots.

No network, no randomness, no external binaries, no dependencies.
