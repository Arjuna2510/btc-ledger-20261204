// BTC Ledger — breakout + EMA-filter trend rider (agent-fun/btc-ledger/v1).
//
// Protocol: one JSON candle line in per asset per 15-minute step (ETH, SOL, RAY),
// quoted in pBTC per whole unit; exactly one decision line out per line in.
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N in 20..100.
// Starts with 1 BTC of paper money. A buy spends floor(E * pct / 100) pBTC and fills
// at the asset's next open with a 0.3% fee; a sell fills the same way. Positions are
// closed at the latest close when the replay ends.
//
// Strategy, per asset:
//   - Enter when the close breaks the highest close of the prior 24 candles AND
//     EMA(12) of log close is above EMA(48) of log close.
//   - Buy up to 40% of total holdings, sized to the BTC actually available
//     (cash minus buys still waiting to fill); a later buy therefore lands smaller,
//     the third asset at 20%.
//   - Exit the whole position on a 5% trailing stop below the peak close since entry.
//   - No EMA exit, no global guard: both were tested and hurt or added nothing.
// The bot mirrors the replay ledger exactly in BigInt (BTC balance, quantities,
// latest closes, pending orders), so a buy it sizes is one the replay accepts and
// a rejected buy is never assumed filled.

const HOLD = '{"action":"hold"}\n';
const STEP_MS = 900000;
const PBTC = 10n ** 12n;
const START_BTC = PBTC;

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

// The protocol's price shape: a canonical non-negative integer string, no
// leading zeros, at most 20 digits. Anything else is not a candle: answer
// hold and feed nothing to history or the EMAs.
const isIntStr = (x: unknown): x is string =>
  typeof x === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(x);

interface AssetState {
  closes: bigint[];
  ema12: number;
  ema48: number;
  seeded: boolean;
  qty: bigint;
  latest: bigint;
  peak: bigint;
  pendingBuySpend: bigint;
  pendingBuyStep: number;
  pendingSellQty: bigint;
  pendingSellStep: number;
}

const state = new Map<string, AssetState>();
let btc = START_BTC;

function assetState(asset: string): AssetState {
  let s = state.get(asset);
  if (s === undefined) {
    s = {
      closes: [], ema12: 0, ema48: 0, seeded: false,
      qty: 0n, latest: 0n, peak: 0n,
      pendingBuySpend: 0n, pendingBuyStep: -1,
      pendingSellQty: 0n, pendingSellStep: -1,
    };
    state.set(asset, s);
  }
  return s;
}

function equity(): bigint {
  let e = btc;
  for (const s of state.values()) if (s.qty > 0n) e += value(s.qty, s.latest);
  return e;
}

function waitingBuySpend(): bigint {
  let w = 0n;
  for (const s of state.values()) w += s.pendingBuySpend;
  return w;
}

// A sell already decided will fill at the next open; credit its proceeds,
// haircut 2% against the open moving, when sizing a buy. (Final-window
// robustness: a buy decided in the same step as a sell is sized on the cash
// that will actually be there, not on cash still locked in the position
// being sold.)
function pendingSellProceeds(): bigint {
  let p = 0n;
  for (const s of state.values()) {
    if (s.pendingSellQty > 0n) p += (afterFee(value(s.pendingSellQty, s.latest)) * 98n) / 100n;
  }
  return p;
}

async function writeLine(line: string): Promise<void> {
  if (!process.stdout.write(line)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}

for await (const raw of stdinLines()) {
  let answer = HOLD;
  try {
    const msg = JSON.parse(raw) as { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
    const asset = typeof msg.asset === 'string' ? msg.asset : '';
    const t = typeof msg.t === 'number' ? msg.t : -1;
    const open = isIntStr(msg.open) ? BigInt(msg.open) : 0n;
    const close = isIntStr(msg.close) ? BigInt(msg.close) : 0n;
    if (asset !== '' && t >= 0 && t % STEP_MS === 0 && open > 0n && close > 0n) {
      const s = assetState(asset);
      // A pending order decided at the previous step fills at this candle's open;
      // one decided earlier was already rejected (no candle at the step it missed).
      if (s.pendingBuySpend > 0n) {
        if (t === s.pendingBuyStep + STEP_MS) {
          const q = (afterFee(s.pendingBuySpend) * PBTC) / open;
          if (q > 0n) {
            btc -= s.pendingBuySpend;
            s.qty += q;
            s.peak = close;
          }
        }
        s.pendingBuySpend = 0n;
        s.pendingBuyStep = -1;
      }
      if (s.pendingSellQty > 0n) {
        if (t === s.pendingSellStep + STEP_MS) {
          const gross = value(s.pendingSellQty, open);
          btc += afterFee(gross);
          s.qty -= s.pendingSellQty;
          if (s.qty === 0n) s.peak = 0n;
        }
        s.pendingSellQty = 0n;
        s.pendingSellStep = -1;
      }
      s.latest = close;
      s.closes.push(close);
      const logClose = Math.log(Number(close));
      if (!s.seeded) {
        s.ema12 = logClose;
        s.ema48 = logClose;
        s.seeded = true;
      } else {
        s.ema12 += (2 / 13) * (logClose - s.ema12);
        s.ema48 += (2 / 49) * (logClose - s.ema48);
      }
      if (s.qty > 0n) {
        if (close > s.peak) s.peak = close;
        if (close * 100n < s.peak * 95n) {
          s.pendingSellQty = s.qty;
          s.pendingSellStep = t;
          answer = '{"action":"sell","pct":100}\n';
        }
      } else if (s.pendingBuySpend === 0n && s.closes.length >= 25) {
        let highest = 0n;
        for (let i = s.closes.length - 25; i < s.closes.length - 1; i++) {
          if (s.closes[i]! > highest) highest = s.closes[i]!;
        }
        if (close > highest && s.ema12 > s.ema48) {
          const e = equity();
          const avail = btc - waitingBuySpend() + pendingSellProceeds();
          if (e > 0n && avail > 0n) {
            const pct = Math.min(40, Number((avail * 100n) / e));
            if (pct >= 20) {
              const spend = (e * BigInt(pct)) / 100n;
              if (spend > 0n && spend <= avail) {
                s.pendingBuySpend = spend;
                s.pendingBuyStep = t;
                answer = `{"action":"buy","pct":${pct}}\n`;
              }
            }
          }
        }
      }
    }
  } catch {
    // Unreadable line: a hold, never a crash.
  }
  await writeLine(answer);
}
