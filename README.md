# Quiet Drift + Selective Momentum — Pump.fun 6H Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Hagai17/pump-fun-6h-dec14-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Hagai17/pump-fun-6h-dec14-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`), built from scratch against the competition kit.

## What the dev data said

Buying excitement loses: forward returns after a burst of buying (high
decayed buy flow, many fresh buyers, reserve already pumped into the tens
of SOL) are reliably negative after the ~1.25%-per-side curve fees. Two
pockets looked different, so the bot runs two sleeves plus a guardrail
filler:

- **Quiet drift** — a curve holding 3–12 SOL of real reserve whose price
  crept up over the last ~4 minutes while almost nobody trades it (tiny
  decayed buy *and* sell flow), still near its peak, creator has not sold.
- **Young selective momentum** — under ~10 minutes old, reserve under
  20 SOL, decayed buy flow ≥ 4× sell flow, ≥ 9 distinct recent buyers,
  one-minute momentum positive but not vertical.
- **Guardrail filler** — only if the distinct-coin round-trip pace falls
  behind the 20-coin minimum: flip 0.011 SOL on a deep, calm curve and
  leave within ~100 seconds, so qualifying costs fees, not risk budget.

## Risk rules

- Stake follows the harness cap (1% of real reserve per batch) up to a
  ceiling; a core position may scale in over later batches (max 3 adds,
  0.30 SOL total cost) while its signal persists and it is not underwater.
- Exits are mechanical: sell half at +28%, full take-profit +55%,
  trailing stop after a real run, stop-loss −15%/−14%, reserve-collapse,
  quiet and time stops per sleeve.
- No clock, no randomness, no network: a pure function of the event
  stream, so the two graded executions agree byte for byte.

## Layout

- `main.ts` — entrypoint; wires the strategy to the protocol shim.
- `strategy.ts` — the whole strategy (parameters at the top).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` SDK shim.

Run with the kit grader: `node cli/makefun.mjs grade-local --kit <kit>
--bot . --driver process --worktree`.
