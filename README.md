# Steady Turtle — predicted-crypto-week-02

![make.fun](https://make.fun/badge/predicted-crypto-week-02.svg)
![rank](https://make.fun/badge/predicted-crypto-week-02/bbb-hh/steady-tide-bot/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-week-02/bbb-hh/steady-tide-bot/reward.svg)

Entry for [Race a live crypto bot on predicted.gg](https://make.fun/bounty/predicted-crypto-week-02) on make.fun.
<!-- Before submitting: replace bbb-hh/steady-tide-bot above with the real GitHub owner/repo, set repo About website to the bounty URL and topic `makefun`. -->

Low-drawdown spot trend bot for MPPM(gamma=10): BTC/ETH/SOL spot only (no leverage,
no liquidation risk), max 30% of equity invested, EMA trend filter on hourly closes,
dip-buying only inside uptrends, per-position 4% stop-loss, portfolio drawdown
circuit breaker (halt buys at -3%, go flat at -5%), tranche entries. Every order
carries `client_order_id = mf1.<commit8>.<n>`.

Run: `cd node && CT_API_KEY=... RACE_COMMIT8=<8 hex of submitted commit> node bot.mjs`
