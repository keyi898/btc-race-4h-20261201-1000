# Long-biased clip oscillator for cbBTC 1-minute bars

![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)
![rank](https://make.fun/badge/btc-race-4h-20261201-1000/keyi898/btc-race-4h-20261201-1000/rank.svg)
![reward](https://make.fun/badge/btc-race-4h-20261201-1000/keyi898/btc-race-4h-20261201-1000/reward.svg)

Entry for the make.fun bounty [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000): a bot that trades Coinbase Wrapped BTC (CBBTC) against USDC, minute by minute, in the `agent-fun/bars-replay/v1` replay with 1,000 USDC of paper money. Nothing is traded for real.

## Strategy

On 1-minute bars with a one-bar fill latency, a fill pays a 4 bps fee, 2 bps of modelled slippage and constant-product price impact against the bar's open depth — and the impact share grows with order size. At the dev window's depth (~750k USDC), a minimum-size 100 USDC clip pays ~1.3 bps of impact where a 1,000 USDC order pays ~13 bps, so a clip round trip costs ~15 bps instead of ~26 bps full-size. One-minute closes move only ~5 bps on average, so the bot harvests multi-bar excursions around a moving average while staying mostly long:

- **Base weight 75%.** The bot holds about three quarters of equity in CBBTC, reached and maintained in 100 USDC clips, at most one order per batch.
- **Dip adds, pop trims.** A close at least 25 bps below the 20-bar SMA buys one clip (capped at 95% weight); a close at least 35 bps above it sells one clip (floored at 30% weight). Between signals it walks one clip per bar back toward the base weight.
- **Drawdown brake.** If equity falls under 90% of its peak, the base drops to 10% and dip adds stop — insurance for the race window's 25% max-drawdown guardrail.
- **Trade-count safeguard.** From bar 150, if filled trades lag the pace needed for 20 fills in a 240-bar window, the bot alternates minimum-size buys and sells on otherwise idle bars.
- **Thin-pool guard.** Buys are skipped when the latest close depth implies more than 30 bps of own impact for a clip.

The bot is deterministic: no wall clock, no environment reads, no randomness. The same bars always produce the same orders. Every order carries `max_slippage_bps` 150.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, standard library only).
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK shim, copied byte-for-byte from the competition kit.
- `.makefun/owner.json` — the entrant's payout wallet claim file.

## Running

The grader runs `node /bot/main.ts`; the bot speaks newline-delimited JSON on stdin/stdout (hello, then one batch per minute, then done). Locally, grade it with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## License

MIT. See `LICENSE`.
