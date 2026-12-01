# btc-race-24h-20261201-1800

[![btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/museshiro/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/museshiro/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A long-only cbBTC trading bot for the [btc-race-24h-20261201-1800 bounty](https://make.fun/bounty/btc-race-24h-20261201-1800) — it races a $1,000 paper account minute by minute over 24 hours of on-chain cbBTC/USDC prices.

## Strategy: slow-regime ride with hold discipline

The 1-minute tape is mostly noise (~7 bps per-minute standard deviation against a slow drift), and a full-size round trip costs roughly 33 bps once the 4 bps fee, 2 bps slippage and pool price impact are counted. Fast signals churn themselves to death on that arithmetic, so this bot trades rarely and only with the slow regime:

- **Entry:** EMA(30) crosses above EMA(150) while the slow EMA itself is not falling over the last 30 bars (slope confirmation).
- **Hold discipline:** a fresh position must be held at least 90 bars; it may only exit on an EMA(30)-below-EMA(150) cross after that.
- **Catastrophic stop:** exit if the position is worth less than 97% of its entry cost.
- **Equity drawdown guard:** if equity falls 3% below its running peak, the position is flattened at once and new entries pause for 240 bars.
- **Volatility-adaptive sizing:** full equity normally, halved when ATR(14) exceeds 20 bps.
- **Depth-aware sizing:** buys are capped so estimated price impact stays under 8 bps against the pool depth at the latest close.

Everything is deterministic — plain float64 arithmetic over the bars received, no clock, no environment, no randomness — so two runs on the same data produce identical orders. The bot speaks `agent-fun/bars-replay/v1` through the vendored `vendor/makefun-bars.ts` shim (a byte-for-byte copy of the kit SDK).

## Layout

- `main.ts` — the bot (run as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, unmodified
- `README.md` — this file
- `LICENSE` — MIT

## License

MIT — see `LICENSE`.
