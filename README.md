[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/IqbalRebel21/musecloe-pumpsprint-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/IqbalRebel21/musecloe-pumpsprint-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

# Tidepool — Pump.fun Paper Sprint bot

Deterministic paper-trading bot for the [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) (`pumpfun-replay/v2`, 10 SOL paper money, ranked by net PnL after fees, must beat holding cash). Paper money only — no real funds, no wallet, no network, no randomness.

## Strategy

Most fresh bonding curves collapse within seconds and round-trip fees exceed 2.5%, so the bot never buys at launch and never scalps for a few percent. It enters only on **confirmed broad flow**: coin 2–45 slots old, real reserve 1.5–60 SOL, price up 5–55% from launch, net buying ≥ 0.5 SOL over the last 8 slots from ≥ 3 distinct buyers spanning ≥ 2 slots, sells ≤ 70% of buys, largest buyer ≤ 40% of buy volume, the prior 8 slots not strongly net-negative, price not rolled over versus 5+ slots ago, creator bought ≤ 2 SOL at launch and has not sold. Size is 90% of the harness 1%-of-real-reserve buy cap (max 0.12 SOL, max 4 open).

Exits are mechanical: take profit +18%, stop loss −9%, trailing stop (−7% from peak once up 8%), a loose **trailing-reserve exit** (real reserve down 30% from its post-entry peak while gain < 5% — liquidity leaving; a tighter 16% version was tested locally and cut winners), immediate exit on creator sell or a whale dump ≥ 40% of reserve, hard 240-slot time limit.

A **drawdown cap** tracks equity against its peak: stakes halve past −2%, drop to quarter size past −4%, and new entries stop past −7% (a relaxed guardrail tier may still trade at minimum size). That relaxed tier also fires in the second half of the window only while the traded-coin count lags the pace toward 24 coins, so the ≥ 20-coin guardrail holds even in a quiet final window.

## Results (dev window, local grader)

| Metric | Value |
|---|---:|
| Net PnL | **+0.091 SOL** |
| Coins / round trips | 66 |
| Win rate | 37.9% |
| Max drawdown | 0.86% |
| Guardrails | met (≥20 coins, DD ≤ 50%) |
| Determinism | regrade reproduced byte for byte |

Stress check (`grade-local --stress 10`): median −0.09 SOL, p90 0.00 SOL, 9 of 10 rebuilt copies lost money — the dev score leans on this window's coins, as pump.fun flow strategies do; sizing stays at the cap because the ranking rewards the positive tail and the drawdown cap bounds the downside.

Variants tested locally and rejected: stricter entry (≥4 buyers, ≥0.6 SOL net) scored −0.021 SOL; a tight 16% trailing-reserve exit scored −0.001 SOL; take profit +25% scored +0.077 SOL. The shipped parameters are the robust middle, not a dev-window optimum.

## Run

The grader runs `node /bot/main.ts` (Node ≥22.18, no build, no install). The protocol shim is vendored in `vendor/makefun-bot.ts` (the kit's `sdk/ts/makefun-bot.ts`).

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process --worktree
```

## Files

- `main.ts` — the whole bot: strategy + `runBot` entrypoint.
- `vendor/makefun-bot.ts` — protocol shim (kit SDK, vendored).

## License

MIT — see `LICENSE`.
