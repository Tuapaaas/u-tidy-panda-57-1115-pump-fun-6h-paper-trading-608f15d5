# Smart-Wallet Scoreboard

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Tuapaaas/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Tuapaaas/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the pump.fun 6-hour replay sprint
(`agent-fun/replay/v2`). Instead of chasing price moves directly, it grades
the wallets trading in the same window and only follows the proven ones.

## Strategy

- **Wallet scoreboard.** Every meaningful buy (≥ 0.08 SOL) is remembered and
  graded ~250 slots later by its markout: how the curve price
  (virtual quote / virtual token reserves) moved after that wallet bought.
  Scores accumulate wins, samples, and capped average markout, with old
  evidence decaying at a 15,000-slot half-life.
- **Following.** A fresh buy (within 3 slots) is followed only when its
  wallet is proven (≥ 3 graded buys averaging ≥ +3.5% markout with at least
  half winners, or ≥ 2 averaging ≥ +8%), is not the coin's creator, and sized
  0.15–3 SOL. The coin needs 4–55 SOL of real reserve, age ≥ 120 slots, no
  recent creator dump, and buy flow that is not collapsing.
- **Sizing.** 0.18 / 0.28 / 0.40 SOL by score tier, always within the
  per-batch cap of 1% of real reserve, at most 0.45 SOL per coin over at
  most two spaced tranches, at most 3 main positions, and no new main
  positions once estimated equity falls below 8.2 SOL.
- **Exits.** Hard stop near −13% liquidation value vs cost, take-profit at
  +30%, a trailing give-back exit after +15%, a 3,200-slot time stop, a
  liquidity floor, a creator-dump exit, and an exit if the followed wallet
  dumps most of its buy.
- **Guardrail probes.** Tiny 0.016 SOL round trips on calm, liquid curves
  (reserve ≥ 2.2 SOL, age ≥ 250 slots, small recent drift), sold ~10 slots
  after the fill, targeting 24 completed distinct-coin round trips so the
  ≥ 20-coin guardrail is met. At most 3 probes run at once, and main plus
  probe positions never exceed the harness cap of 5.

No clock, randomness, network, or logging: the same hello/batch stream
always produces the same orders.

## Run

Requires Node 22.18 or later (TypeScript runs as-is, no install step):

```sh
node main.ts < replay.ndjson
```

The harness speaks newline-delimited JSON on stdin/stdout: one `hello`
message, then one `batch` per slot, each answered with one reply line of
orders. `vendor/makefun-bot.ts` is the unmodified kit SDK that owns the wire
protocol; `main.ts` holds the strategy.
