// Stocks 24h race bot: factor-trend basket core, oscillation harvest, dip and
// guardrail-insurance sleeves. Trades NVDAX, QQQX, SPYX, TSLAX on 1-minute bars.
//
// Why this shape (measured on the kit's dev window):
// - A round trip costs 30 bps before price impact (10 bps fee + 5 bps slippage
//   each way; ~32-42 all-in), so only 30-120 minute moves pay. Full-day
//   60-minute volatility (1-minute log-return stdev x sqrt(60)) is NVDAX 73,
//   TSLAX 38, QQQX 16, SPYX 11 bps: SPY/QQQ cannot pay for active trading;
//   NVDA/TSLA can. The core therefore holds a basket while the
//   equal-weight factor trend is up, sized by trend efficiency, instead of
//   trading each asset's noise (every active kit baseline fails the dev gate).
// - The dev day's money was session-shaped (premarket spike, regular-hours
//   grind, afterhours fade), so entry gates relax while the cash market is
//   open and the core banks at the 16:00 close, re-qualifying under the full
//   gates to hold through thin afterhours pools.
// - The 20-trade guardrail is met by harvesting oscillation around the held
//   core (sell a slice 60 bps over the 30-bar EMA, buy it back lower) and by
//   an insurance sleeve that makes small dip round trips when fill pace falls
//   behind, so a factor-off day still clears the bar.
// - Everything is a pure function of the bars seen: no clock, no randomness,
//   no environment. Two executions produce identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOTAL_BARS = 1440; // scored bars in the window (rules: 1,440 one-minute bars)
const MAX_SLIP = 300;

// Factor trend
const FAC_FAST = 60;
const FAC_SLOW = 240;
const FAC_BAND_BPS = 8;
const FAC_EXIT_FRAC = 0.5;
const FAC_TRAIL_BPS = 150;
const FAC_PERSIST = 5;
const ER_WINDOW = 180;
const ER_MIN = 0.2;
const ER_SCALE_REF = 0.35;
const DESPERATION_BAR = 900;
const DESPERATION_BAND_BPS = 5;
const DESPERATION_ER = 0.08;

// Core basket
const WEIGHTS: Record<string, number> = { NVDAX: 0.25, TSLAX: 0.4, QQQX: 0.2, SPYX: 0.15 };
const OVERNIGHT_SIZE = 0.4; // overnight pool prices sit stale for long stretches; size down
const SLICE_FRACS = [0.5, 0.3, 0.2];
const SLICE_GAP = 15;
const ASSET_OFF_BPS = 15;
const ASSET_STOP_BPS = 250;

// Harvest
const HARVEST_SELL_BPS = 60;
const HARVEST_SELL_BPS_PACE = 45;
const HARVEST_FRAC_NUM = 34n;
const HARVEST_FRAC_DEN = 100n;
const HARVEST_BACK_BPS = 5;
const HARVEST_TIMEOUT = 70;

// Dip sleeve
const DIP_ASSETS = new Set(['NVDAX', 'TSLAX']);
const DIP_DROP_BPS = 90;
const DIP_FACTOR_FRAC = 0.5;
const DIP_WEIGHT = 0.15;
const DIP_TARGET_BPS = 80;
const DIP_STOP_BPS = 90;
const DIP_TIMEOUT = 60;

// Insurance sleeve (guardrail fills)
const INS_TARGET_FILLS = 30;
const INS_START = 400;
const INS_BARS_PER_FILL = 55;
const INS_SIZE_USDC = 80;
const INS_DIP_MIN_BPS = 8;
const INS_DIP_VOL_MULT = 0.3;
const INS_TARGET_MIN_BPS = 40;
const INS_TARGET_VOL_MULT = 0.8;
const INS_STOP_MIN_BPS = 50;
const INS_STOP_VOL_MULT = 1.0;
const INS_TIMEOUT = 50;
const FREEFALL_BPS = 80;
const FREEFALL_WAIVE_BAR = 1250;

// Window discipline
const WARMUP = 60;
const NO_ENTRY_TAIL = 40;
const EXIT_TAIL = 15;
const PACE_TARGET = 32;
const PACE_START = 600;

// Regular-session rules: entry gates relax while the cash market is open
// (price discovery is live), and the core banks at the 16:00 close instead
// of carrying a decayed signal into thin afterhours pools; it must
// re-qualify under the full gates to hold overnight.
const RTH_BAND_BPS = 2;
const RTH_PERSIST = 3;

interface DipPos { px: number; bar: number }
interface InsPos { px: number; bar: number; target: number; stop: number }

interface SymState {
  hist: number[];
  ema30: number | null;
  ema60: number | null;
  ema240: number | null;
  assetOff: boolean;
  slicesDone: number;
  entryPx: number | null;
  harvestOut: number | null;
  harvestQty: bigint;
  dip: DipPos | null;
  ins: InsPos | null;
}

const syms = new Map<string, SymState>();
let facHist: number[] = [];
let facF: number | null = null;
let facS: number | null = null;
let factorOn = false;
let factorEverOn = false;
let facPeak: number | null = null;
let coreSince: number | null = null;
let gapStreak = 0;
let fillsSeen = 0;

type BuyKind = 'core' | 'dip' | 'ins' | 'harvestBack';
interface PendingBuy { symbol: string; kind: BuyKind; harvestOutBar: number | null }
const pendingBuys = new Map<string, PendingBuy>();
const pendingHarvestSells = new Map<string, string>(); // client_id -> symbol
interface PendingExitSell { symbol: string; dip: DipPos | null; ins: InsPos | null }
const pendingExitSells = new Map<string, PendingExitSell>();

function ema(prev: number | null, x: number, span: number): number {
  if (prev === null) return x;
  return prev + (2 / (span + 1)) * (x - prev);
}

function efficiency(hist: number[], window: number): number {
  if (hist.length < window) return 0;
  const n = hist.length;
  const net = Math.abs(hist[n - 1]! - hist[n - window]!);
  let path = 0;
  for (let j = n - window + 1; j < n; j++) path += Math.abs(hist[j]! - hist[j - 1]!);
  return path > 0 ? net / path : 0;
}

function vol60Bps(st: SymState): number {
  const h = st.hist;
  if (h.length < 30) return 40;
  const from = Math.max(1, h.length - 120);
  const rets: number[] = [];
  for (let j = from; j < h.length; j++) rets.push(Math.log(h[j]! / h[j - 1]!));
  if (rets.length < 10) return 40;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0);
  return Math.sqrt(varSum / rets.length) * Math.sqrt(60) * 1e4;
}

/** New York minutes-of-day for a bar close time (US DST rule, pure function of t). */
function nyMinutes(tMs: number): number {
  const d = new Date(tMs);
  const y = d.getUTCFullYear();
  const nthSunday = (month: number, n: number): number => {
    const first = new Date(Date.UTC(y, month, 1));
    const firstSun = 1 + ((7 - first.getUTCDay()) % 7);
    return firstSun + 7 * (n - 1);
  };
  const dstStart = Date.UTC(y, 2, nthSunday(2, 2), 7);
  const dstEnd = Date.UTC(y, 10, nthSunday(10, 1), 6);
  const offsetH = tMs >= dstStart && tMs < dstEnd ? -4 : -5;
  const ny = new Date(tMs + offsetH * 3600_000);
  return ny.getUTCHours() * 60 + ny.getUTCMinutes();
}

function isOvernight(tMs: number): boolean {
  const m = nyMinutes(tMs);
  return !(m >= 4 * 60 && m < 20 * 60);
}

/** Regular session by bar close time: closes 09:31..15:59 New York. */
function isRegular(tMs: number): boolean {
  const m = nyMinutes(tMs);
  return m >= 9 * 60 + 30 && m < 16 * 60;
}

function symState(symbol: string): SymState {
  let st = syms.get(symbol);
  if (st === undefined) {
    st = {
      hist: [], ema30: null, ema60: null, ema240: null, assetOff: false,
      slicesDone: 0, entryPx: null, harvestOut: null, harvestQty: 0n, dip: null, ins: null,
    };
    syms.set(symbol, st);
  }
  return st;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const orders: OrderInput[] = [];
    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / quoteScale;
    const equity = Number(state.equity) / quoteScale;
    let cashLeft = Number(state.cash) / quoteScale;
    const idx = batch.seq - state.warmupBars; // scored bar index
    const trading = !state.warmingUp;

    const price = (symbol: string): number | null => {
      const c = state.close(symbol);
      if (c === null) return null;
      return Number(c) / 10 ** state.symbols.get(symbol)!.price_scale;
    };
    const heldQty = (symbol: string): bigint => state.positions.get(symbol)?.qty ?? 0n;
    const heldVal = (symbol: string): number => {
      const p = price(symbol);
      if (p === null) return 0;
      return Number(state.value(symbol, heldQty(symbol))) / quoteScale;
    };

    // Reconcile last batch's orders: a rejected buy rolls its sleeve state back
    // so a missing bar or a slippage refusal cannot wedge a sleeve.
    for (const f of batch.fills) {
      if (f.status === 'filled') fillsSeen++;
      const pb = pendingBuys.get(f.client_id);
      if (pb !== undefined) {
        pendingBuys.delete(f.client_id);
        if (f.status === 'rejected') {
          const st = symState(pb.symbol);
          if (pb.kind === 'dip') st.dip = null;
          else if (pb.kind === 'ins') st.ins = null;
          else if (pb.kind === 'core') {
            st.slicesDone = Math.max(0, st.slicesDone - 1);
            if (heldQty(pb.symbol) === 0n) st.entryPx = null;
          } else if (pb.kind === 'harvestBack') st.harvestOut = pb.harvestOutBar;
        }
      }
      const hs = pendingHarvestSells.get(f.client_id);
      if (hs !== undefined) {
        pendingHarvestSells.delete(f.client_id);
        if (f.status === 'rejected') symState(hs).harvestOut = null;
      }
      const es = pendingExitSells.get(f.client_id);
      if (es !== undefined) {
        pendingExitSells.delete(f.client_id);
        if (f.status === 'rejected') {
          const st = symState(es.symbol);
          if (es.dip !== null && st.dip === null) st.dip = es.dip;
          if (es.ins !== null && st.ins === null) st.ins = es.ins;
        }
      }
    }

    const boughtThisBatch = new Set<string>();
    const soldThisBatch = new Map<string, bigint>();
    const buy = (symbol: string, usdc: number, kind: BuyKind, harvestOutBar: number | null = null): boolean => {
      const room = Number(state.weightRoom(symbol)) / quoteScale;
      const spend = Math.min(usdc, cashLeft, room);
      if (!(spend >= Math.max(5, minNotional))) return false;
      const clientId = `b${batch.seq}-${symbol}-${orders.length}`;
      orders.push({
        side: 'buy', symbol, client_id: clientId,
        notional_quote_units: BigInt(Math.floor(spend * quoteScale)),
        max_slippage_bps: MAX_SLIP,
      });
      cashLeft -= spend;
      boughtThisBatch.add(symbol);
      pendingBuys.set(clientId, { symbol, kind, harvestOutBar });
      return true;
    };
    const sellQty = (symbol: string, qty: bigint, tag: 'harvest' | 'exit' | null = null): void => {
      const room = heldQty(symbol) - (soldThisBatch.get(symbol) ?? 0n);
      const q = qty > room ? room : qty;
      if (q <= 0n) return;
      const clientId = `s${batch.seq}-${symbol}-${orders.length}`;
      orders.push({ side: 'sell', symbol, client_id: clientId, qty: q, max_slippage_bps: MAX_SLIP });
      soldThisBatch.set(symbol, (soldThisBatch.get(symbol) ?? 0n) + q);
      if (tag === 'harvest') pendingHarvestSells.set(clientId, symbol);
      if (tag === 'exit') {
        const st = symState(symbol);
        pendingExitSells.set(clientId, { symbol, dip: st.dip, ins: st.ins });
      }
    };
    const sellAll = (symbol: string): void => sellQty(symbol, heldQty(symbol));
    const sellSleeveExit = (symbol: string): void => sellQty(symbol, heldQty(symbol), 'exit');

    // --- indicators (a symbol with no bar this batch keeps its last close for
    // pricing but does not advance its indicator history) ---
    const present = new Set(batch.bars.map((b) => b.symbol));
    for (const { symbol } of state.hello.symbols) {
      if (!present.has(symbol)) continue;
      const p = price(symbol);
      if (p === null) continue;
      const st = symState(symbol);
      st.hist.push(p);
      st.ema30 = ema(st.ema30, p, 30);
      st.ema60 = ema(st.ema60, p, 60);
      st.ema240 = ema(st.ema240, p, 240);
    }
    if (state.hello.symbols.every(({ symbol }) => symState(symbol).hist.length > 0)) {
      let logSum = 0;
      for (const { symbol } of state.hello.symbols) {
        const h = symState(symbol).hist;
        logSum += Math.log(h[h.length - 1]! / h[0]!);
      }
      const idxVal = Math.exp(logSum / state.hello.symbols.length);
      facHist.push(idxVal);
      facF = ema(facF, idxVal, FAC_FAST);
      facS = ema(facS, idxVal, FAC_SLOW);
    }
    if (facF === null || facS === null) return orders;

    const facGap = (facF / facS - 1) * 1e4;
    const facEr = efficiency(facHist, ER_WINDOW);
    const regular = isRegular(batch.t);
    const desperation = !factorEverOn && idx >= DESPERATION_BAR;
    const rthRelax = regular && !factorOn;
    const band = desperation ? DESPERATION_BAND_BPS : rthRelax ? RTH_BAND_BPS : FAC_BAND_BPS;
    const erMin = desperation ? DESPERATION_ER : rthRelax ? 0 : ER_MIN;
    const persist = rthRelax ? RTH_PERSIST : FAC_PERSIST;
    if (facGap > band) gapStreak++; else gapStreak = 0;

    // --- factor state ---
    if (!factorOn) {
      if (trading && idx >= WARMUP && facGap > band && facEr >= erMin && gapStreak >= persist) {
        factorOn = true;
        factorEverOn = true;
        coreSince = idx;
        facPeak = facHist[facHist.length - 1]!;
        for (const { symbol } of state.hello.symbols) symState(symbol).slicesDone = 0;
      }
    } else {
      facPeak = Math.max(facPeak ?? facHist[facHist.length - 1]!, facHist[facHist.length - 1]!);
      const facDd = ((facPeak - facHist[facHist.length - 1]!) / facPeak) * 1e4;
      if (facGap < -band * FAC_EXIT_FRAC || facDd > FAC_TRAIL_BPS || idx >= TOTAL_BARS - EXIT_TAIL) {
        factorOn = false;
        coreSince = null;
      }
    }

    // --- per-asset kill switch ---
    for (const { symbol } of state.hello.symbols) {
      const st = symState(symbol);
      if (st.ema60 === null || st.ema240 === null) continue;
      const gap = (st.ema60 / st.ema240 - 1) * 1e4;
      if (gap < -ASSET_OFF_BPS) st.assetOff = true;
      else if (gap > 0) st.assetOff = false;
    }

    const fac10 = facHist.length > 10 ? (facHist[facHist.length - 1]! / facHist[facHist.length - 11]! - 1) * 1e4 : null;
    const fac60 = facHist.length > 60 ? (facHist[facHist.length - 1]! / facHist[facHist.length - 61]! - 1) * 1e4 : null;
    const overnight = isOvernight(batch.t);
    const sizeScale = Math.min(1, facEr / ER_SCALE_REF) * (overnight ? OVERNIGHT_SIZE : 1);
    const lastEntry = TOTAL_BARS - NO_ENTRY_TAIL;
    const fillsNow = fillsSeen + orders.length;

    if (!trading) return orders;

    // --- per-symbol sleeves ---
    for (const { symbol } of state.hello.symbols) {
      const st = symState(symbol);
      const c = price(symbol);
      if (c === null) continue;
      const qty = heldQty(symbol);
      const val = heldVal(symbol);

      // dip position: exits only; core logic waits while a dip is open
      if (st.dip !== null) {
        const move = (c / st.dip.px - 1) * 1e4;
        if (qty > 0n && (move >= DIP_TARGET_BPS || move <= -DIP_STOP_BPS || idx - st.dip.bar >= DIP_TIMEOUT || idx >= TOTAL_BARS - EXIT_TAIL)) {
          sellSleeveExit(symbol);
          st.dip = null;
        }
        continue;
      }
      // insurance position: managed below; core logic waits
      if (st.ins !== null) continue;

      const targetW = factorOn && !st.assetOff ? (WEIGHTS[symbol] ?? 0) * sizeScale : 0;
      const targetVal = equity * targetW;

      // core exit
      if (qty > 0n && targetW === 0) {
        sellAll(symbol);
        st.harvestOut = null;
        st.slicesDone = 0;
        st.entryPx = null;
        continue;
      }

      if (qty > 0n && factorOn) {
        // per-asset hard stop
        if (st.entryPx !== null && ((st.entryPx - c) / st.entryPx) * 1e4 > ASSET_STOP_BPS) {
          sellAll(symbol);
          st.entryPx = null;
          st.slicesDone = 0;
          st.harvestOut = null;
          continue;
        }
        // harvest: sell a slice into strength
        if (st.harvestOut === null && st.ema30 !== null) {
          const paceBehind = fillsNow < PACE_TARGET * (idx / TOTAL_BARS) && idx > PACE_START;
          const thr = paceBehind ? HARVEST_SELL_BPS_PACE : HARVEST_SELL_BPS;
          if (c > st.ema30 * (1 + thr / 1e4) && val > 60) {
            const slice = (qty * HARVEST_FRAC_NUM) / HARVEST_FRAC_DEN;
            if (slice > 0n) {
              sellQty(symbol, slice, 'harvest');
              st.harvestOut = idx;
              st.harvestQty = slice;
              continue;
            }
          }
        }
        // harvest buy-back
        if (st.harvestOut !== null) {
          const back = (st.ema30 !== null && c < st.ema30 * (1 - HARVEST_BACK_BPS / 1e4)) || idx - st.harvestOut >= HARVEST_TIMEOUT;
          if (back && idx < lastEntry) {
            const backVal = Number(state.value(symbol, st.harvestQty)) / quoteScale;
            if (buy(symbol, backVal * 1.02, 'harvestBack', st.harvestOut)) st.harvestOut = null;
            continue;
          }
        }
      }

      // core entry slices
      if (targetW > 0 && idx < lastEntry && val < targetVal * 0.97) {
        const sliceIdx = st.slicesDone;
        const due = sliceIdx === 0 || (coreSince !== null && idx - coreSince >= SLICE_GAP * sliceIdx);
        if (due && sliceIdx < SLICE_FRACS.length) {
          let cum = 0;
          for (let k = 0; k <= sliceIdx; k++) cum += SLICE_FRACS[k]!;
          const want = equity * targetW * cum - val;
          if (buy(symbol, want, 'core')) {
            st.slicesDone++;
            if (st.entryPx === null) st.entryPx = c;
            continue;
          }
        }
      }

      // dip sleeve entry
      if (DIP_ASSETS.has(symbol) && idx < lastEntry && idx >= WARMUP && qty === 0n && fac10 !== null && !st.assetOff) {
        const h = st.hist;
        if (h.length > 10) {
          const own10 = (h[h.length - 1]! / h[h.length - 11]! - 1) * 1e4;
          if (own10 <= -DIP_DROP_BPS && fac10 > own10 * DIP_FACTOR_FRAC) {
            if (buy(symbol, equity * DIP_WEIGHT, 'dip')) {
              st.dip = { px: c, bar: idx };
            }
          }
        }
      }
    }

    // --- insurance sleeve ---
    for (const { symbol } of state.hello.symbols) {
      const st = symState(symbol);
      if (st.ins === null) continue;
      const c = price(symbol);
      if (c === null) continue;
      const move = (c / st.ins.px - 1) * 1e4;
      if (heldQty(symbol) > 0n && (move >= st.ins.target || move <= -st.ins.stop || idx - st.ins.bar >= INS_TIMEOUT || idx >= TOTAL_BARS - EXIT_TAIL)) {
        sellSleeveExit(symbol);
        st.ins = null;
      }
    }
    const need = INS_TARGET_FILLS - (fillsSeen + orders.length);
    const paceDue = fillsSeen + orders.length < INS_TARGET_FILLS * (idx / TOTAL_BARS) - 1;
    const freefall = fac60 !== null && fac60 < -FREEFALL_BPS && idx < FREEFALL_WAIVE_BAR;
    if (need > 0 && idx >= INS_START && idx < lastEntry && paceDue && !freefall) {
      const maxNew = TOTAL_BARS - idx <= need * INS_BARS_PER_FILL ? 2 : 1;
      let made = 0;
      for (const { symbol } of state.hello.symbols) {
        if (made >= maxNew) break;
        const st = symState(symbol);
        if (st.ins !== null || st.dip !== null || heldQty(symbol) > 0n || boughtThisBatch.has(symbol)) continue;
        const c = price(symbol);
        if (c === null || st.ema30 === null) continue;
        const vol = vol60Bps(st);
        const dipThr = Math.max(INS_DIP_MIN_BPS, INS_DIP_VOL_MULT * vol);
        if (c < st.ema30 * (1 - dipThr / 1e4)) {
          if (buy(symbol, INS_SIZE_USDC, 'ins')) {
            st.ins = {
              px: c, bar: idx,
              target: Math.max(INS_TARGET_MIN_BPS, INS_TARGET_VOL_MULT * vol),
              stop: Math.max(INS_STOP_MIN_BPS, INS_STOP_VOL_MULT * vol),
            };
            made++;
          }
        }
      }
    }

    // --- 16:00 close: bank the core, re-qualify under full gates afterhours ---
    if (regular && !isRegular(batch.t + 60_000) && factorOn) {
      for (const { symbol } of state.hello.symbols) {
        const st = symState(symbol);
        if (heldQty(symbol) > 0n && st.dip === null && st.ins === null) {
          sellAll(symbol);
          st.harvestOut = null;
          st.slicesDone = 0;
          st.entryPx = null;
        }
      }
      factorOn = false;
      coreSince = null;
    }

    return orders;
  },
});
