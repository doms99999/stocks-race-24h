# Stocks 24h Race Bot — hold the drift, harvest the wiggle

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/doms99999/stocks-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/doms99999/stocks-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot that trades NVDAx, QQQx, SPYx and TSLAx minute by minute for the 24-hour
live race: it holds a basket while the market's factor trend is up, sells slices
into strength and buys them back lower, and refuses to churn — so its fees stay
near $3 while its exposure sits in the drift that actually pays.

## Why this shape

A round trip costs 30 bps before price impact (10 bps fee + 5 bps slippage,
each way; about 32–42 bps all-in at this bot's sizes). On the dev window the
60-minute volatility of the four pools — full-day standard deviation of
1-minute log returns, scaled by √60 — is NVDAX 73 bps, TSLAX 38, QQQX 16,
SPYX 11, so only NVDA and TSLA move enough to trade actively, and even they
only pay on 30–120 minute holds. Every
active baseline in the kit fails the dev profit gate by churning against those
costs (momentum −$36.40 on 75 trades, ema-cross −$64.77 on 175). This bot
takes the other side: capture multi-hour drift at minimal cost, and generate
its guardrail trades by harvesting oscillation around positions it already
holds.

## Strategy

- **Factor-trend core.** An equal-weight index of the four closes drives one
  trend state: EMA(60) over EMA(240) by more than 8 bps for 5 straight bars,
  with a 180-bar efficiency ratio of at least 0.20. While on, the bot holds
  TSLAX 40%, NVDAX 25%, QQQX 20%, SPYX 15% of equity. Entry sizing scales
  down when the efficiency ratio is weak and to 40% overnight, when pool
  prices sit stale for long stretches; held positions are not trimmed back
  to target — exits come from the trend and stop rules below. Entries ramp
  in three slices 15 bars apart;
  an asset whose own EMA(60) falls 15 bps under its EMA(240) drops out of the
  basket until it recovers. The core exits when the factor gap breaks
  −4 bps, the factor draws down 150 bps from its peak, or an asset falls
  250 bps under its entry. Two session rules shape the core: while the cash
  market is open (09:30–16:00 New York), entry gates relax (2 bps band, no
  efficiency requirement, 3-bar persistence) because price discovery is
  live; and at the 16:00 close the core banks — sells out and must
  re-qualify under the full gates to hold through the thin afterhours
  pools, rather than carrying a decayed signal into the fade.
- **Oscillation harvest.** While holding, the bot sells a third of a position
  when its close runs 60 bps over the 30-bar EMA and buys it back under the
  EMA or after 70 bars. On the EMA-cross path a cycle grosses about 65 bps
  against roughly 30–35 bps of costs; a timeout buyback can repurchase above
  the sell price, which is the price of restoring core exposure. Either way
  the cycles supply guardrail fills at far better expectancy than paying
  spread for churn.
- **Dip sleeve.** On NVDAX/TSLAX only: an idiosyncratic drop of 90 bps in
  10 minutes that the factor did not share (factor down less than half as
  much) buys a 15% slice, exiting at +80 bps, −90 bps, or 60 bars.
- **Guardrail insurance.** If fill pace falls behind 30 fills, small $80 dip
  round trips with volatility-scaled entry and exit thresholds top the count
  up, so a day when the factor never trends still clears the 20-trade bar. Insurance
  pauses while the factor is in freefall (60-minute return under −80 bps)
  except as a last resort late in the window. If the factor has never turned
  on by bar 900, its entry gates relax (5 bps band, 0.08 efficiency).

Orders are decided on a bar's close and fill at the next open, exactly as the
replay prices them; a 300 bps slippage cap refuses fills in one-minute air
pockets. Every decision is a pure function of the bars seen — no clock, no
randomness — so two executions produce identical orders.

## Dev-window results (official local grade)

| Metric | This bot | buy-and-hold | momentum | ema-cross | adx-momentum | rsi-bollinger |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Net PnL (USDC) | **+12.25** | +1.96 | −36.40 | −64.77 | −54.51 | −31.87 |
| Trades | 30 | 4 | 75 | 175 | 126 | 77 |
| Max drawdown | 0.78% | 1.48% | 3.83% | 6.48% | 5.45% | 3.23% |
| Fees (USDC) | 2.90 | 2.00 | 25.40 | 43.10 | 31.67 | 19.26 |
| PnL at 2× fees | +9.34 | −0.04 | −60.76 | −106.60 | −85.26 | −50.80 |

This bot is the only entry in the table that both passes the dev profit gate
and meets the 20-trade / 25%-drawdown guardrails. The two executions of the
local grade reproduce byte for byte.

## Robustness (lab backtests, same fill model as the harness)

The lab simulator reproduces the official dev grade to the cent (+12.2508
lab vs +12.2507 official), so its stress numbers describe the shipped bot:

- **Mirrored path** (dev bars inverted into a down day): +0.19 USDC, 39
  trades, drawdown 0.51% — the factor gate keeps the bot mostly flat, and
  the overnight sizing (40%) cuts exposure into the mirrored regular-hours
  decline.
- **Block-shuffled chop** (4 seeds, 60-bar joint blocks): −7.08, −0.09,
  −4.80, −4.85; guardrails met on every seed, worst drawdown 1.04%.
- **Chop-half day** (the dev window's sideways second half doubled): −2.01,
  30 trades. **Trend-half day** (first half doubled): +0.84, 54 trades.
- **Rolling 720-bar windows** (PnL / trades): +11.70/20, +10.15/22,
  +4.10/20, +2.24/23, −1.82/14, −2.66/25, −1.19/14. The late windows are
  the factor-off chop, kept small by the insurance sleeve's $80 size. Their
  14-trade counts are a half-window artifact: the bot paces fills against
  the full 1,440-bar race window, and every full-length transform above
  lands at 30 trades or more.
- **Triple costs** (lab: fee and slippage both ×3): still +3.54 on dev.
- **Parameter sensitivity**: moving any one of eight key parameters ±30%
  from its shipped value (factor band, efficiency gate, harvest threshold,
  dip depth, insurance size, overnight size, TSLA weight, factor trail)
  keeps dev PnL between +9.28 and +14.02. Four of the eight never bind on
  the dev path itself — their ±30% probes return the identical +12.25 —
  but they move the mirrored and shuffled results, which is where they
  earn their place; the ones that bind on dev (factor band, harvest
  threshold, TSLA weight, dip depth) sit on a plateau, not a spike.

## Honest caveats

The dev window is one mild up day (TSLAX +1.33%, QQQX +0.54%, SPYX +0.22%,
NVDAX +0.21%), so its +12.25 flatters any long drift strategy; the mirrored
and shuffled paths are the counterweight, and they are why the efficiency
gate, the trailing factor exit and the small insurance size exist. On a hard
falling or chopping race day this bot finishes between +0.19 (the mirrored
down day) and −7.08 (the worst shuffled path) with drawdown under 2.3% —
every long-only bot gives something back on such days — while churn-heavy
entries bleed $19–43 in fees alone. The race ranking is relative: staying
near zero with guardrails met on a bad day, and capturing drift on a good
one, is where the paid places are decided.

## Layout

- `main.ts` — the strategy (Node 22, standard library only, deterministic).
- `vendor/makefun-bars.ts` — the bars-replay/v1 shim from the competition kit.
