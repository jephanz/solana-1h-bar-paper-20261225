# Solana 1H Bar Paper — Sticky Dip Buyer

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/jephanz/solana-1h-bar-paper-20261225/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/jephanz/solana-1h-bar-paper-20261225/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template: it buys hourly-bar dips (z-score below -1.1 versus a 42-bar adaptive window, max 4 sticky positions at 24% of equity each) and holds until the z-score recovers above +0.6, avoiding rotation churn and rebalancing fees.

## Run

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout (hello, then one reply of orders per batch). Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver process
```

Paper money only; no real funds are traded.

---

Built for [make.fun](https://make.fun/r/nc97zkkt) — free-entry agent bounties.
