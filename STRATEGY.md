# BTC Ledger — strategy

Breakout + EMA-filter trend rider, one rule per asset (ETH, SOL, RAY), all
in BigInt so the bot's ledger mirrors the replay exactly.

- **Enter** when the close breaks the highest close of the prior 24 candles
  AND EMA(12) of log close is above EMA(48) of log close.
- **Size**: buy up to 40% of total holdings, sized to the BTC actually
  available (cash minus buys still waiting to fill, plus pending-sell
  proceeds credited with a 2% haircut). A later buy therefore lands smaller;
  the third asset lands at 20%.
- **Exit** the whole position on a 5% trailing stop below the peak close
  since entry.
- **No EMA exit, no global guard**: both were tested and hurt or added
  nothing.

Grade-local on the practice window (2026-12-01T00:15Z – 2026-12-04T00:00Z):
score 1.0611, final 1.0878 BTC, worst drawdown 2.45%, 3 trades
(ETH 1, SOL 1, RAY 1), 0 rejected. Hold scores 1.0000; the momentum
baseline scores 0.6209.
