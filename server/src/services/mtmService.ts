import { db } from "../db/db";
import { config } from "../config";
import { kite } from "../kite/kiteClient";
import { getInstrumentByToken, getSettlementUnderlying } from "../kite/instruments";
import { mcxUnitMultiplier } from "./mcxLotSizes";
import { getCachedLtp } from "../kite/ticker";

/**
 * Minute-by-minute MTM of one exited trade, for the "MTM swings" chart: from the fill that
 * opened the position up to the exit fill, the running P&L (booked + open) marked against each
 * 1-minute candle close, plus the underlying's price on the same minutes.
 *
 * A "trade" is the round trip containing the exit: it starts at the last fill that took the
 * position from flat to open, and includes every fill in between (adds and partial exits).
 */

export class MtmUnavailableError extends Error {}

type Fill = {
  id: number;
  transaction_type: "BUY" | "SELL";
  quantity: number;
  price: number;
  executed_at: string;
};

export type MtmPoint = { time: number; mtm: number; underlying: number | null };

export type TradeMtm = {
  tradingsymbol: string;
  exchange: string;
  underlying_symbol: string | null;
  /** Candle interval the points were built from (minutes). 1 normally; 60 for very long trades. */
  interval_minutes: number;
  points: MtmPoint[];
  fills: { time: number; side: "BUY" | "SELL"; quantity: number; price: number }[];
  max_mtm: number;
  min_mtm: number;
  /** Exited trade: booked P&L. Open position: MTM at the last price. */
  final_mtm: number;
  /** Open positions only: what the client needs to move the last point with live ticks —
   * MTM = realized + (ltp - avg_price) * quantity * multiplier. */
  live: { instrument_token: number; realized: number; avg_price: number; quantity: number; multiplier: number } | null;
  /** Exited trades only: what the MTM would have done had the position been held, unchanged
   * from just before the exit, for the rest of the exit day and the next trading session.
   * Starts at the exit point. Empty when Kite has no prices after the exit. */
  after_exit: {
    points: MtmPoint[];
    /** Trading date (IST, YYYY-MM-DD) the window runs to; null if no later session yet. */
    until_date: string | null;
    max_mtm: number;
    min_mtm: number;
    final_mtm: number;
  } | null;
};

type PositionState = { position: number; avg: number; realized: number };

/** Applies one fill to a running position (average-price accounting, as the positions page). */
function applyFill(s: PositionState, f: Fill, multiplier: number): void {
  const signed = f.transaction_type === "BUY" ? f.quantity : -f.quantity;
  if (s.position === 0 || Math.sign(s.position) === Math.sign(signed)) {
    s.avg = (Math.abs(s.position) * s.avg + f.quantity * f.price) / Math.abs(s.position + signed);
  } else {
    const closing = Math.min(Math.abs(signed), Math.abs(s.position));
    s.realized += (s.position > 0 ? f.price - s.avg : s.avg - f.price) * closing * multiplier;
    if (Math.abs(signed) > Math.abs(s.position)) s.avg = f.price;
  }
  s.position += signed;
  if (s.position === 0) s.avg = 0;
}

// Kite serves at most ~60 days of 1-minute candles per request.
const MAX_MINUTE_SPAN_DAYS = 55;

// Exited trades never change, so their chart is cached once the "if held" window is complete
// (i.e. the next trading session after the exit has happened).
const cache = new Map<number, TradeMtm>();
const AFTER_EXIT_FETCH_DAYS = 6; // enough to reach the next session across weekends/holidays

/** trade_history times are SQLite UTC strings ("YYYY-MM-DD HH:MM:SS"). */
function utcSeconds(sqliteUtc: string): number {
  return Math.floor(Date.parse(sqliteUtc.replace(" ", "T") + "Z") / 1000);
}

/** Kite's historical API takes IST wall-clock times. */
function istString(epochSeconds: number): string {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(epochSeconds * 1000));
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "00";
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")}`;
}

async function candles(
  token: number,
  interval: "minute" | "60minute",
  from: number,
  to: number
): Promise<{ start: number; close: number }[]> {
  const rows = await kite.getHistoricalData(token, interval, istString(from), istString(to));
  return rows
    .map((c) => ({ start: Math.floor(new Date(c.date as any).getTime() / 1000), close: c.close }))
    .filter((c) => Number.isFinite(c.start) && typeof c.close === "number")
    .sort((a, b) => a.start - b.start);
}

type Fills = Fill[];

function loadFills(userId: number, instrumentToken: number, product: string): Fills {
  return db
    .prepare(
      `SELECT id, transaction_type, quantity, price, executed_at FROM trade_history
       WHERE user_id = ? AND instrument_token = ? AND product = ?
       ORDER BY executed_at ASC, id ASC`
    )
    .all(userId, instrumentToken, product) as Fills;
}

/** The round trip ending at fills[endIdx]: from the last fill that opened the position from
 * flat, through every add and partial exit, up to and including fills[endIdx]. */
function roundTrip(fills: Fills, endIdx: number): Fills {
  let qty = 0;
  let startIdx = 0;
  for (let i = 0; i <= endIdx; i++) {
    if (qty === 0) startIdx = i;
    qty += fills[i].transaction_type === "BUY" ? fills[i].quantity : -fills[i].quantity;
  }
  return fills.slice(startIdx, endIdx + 1);
}

/** MTM chart for one exited trade (its exit's trade_history id). Cached: it never changes. */
export async function getTradeMtm(tradeId: number, userId: number = config.defaultUserId): Promise<TradeMtm> {
  const cached = cache.get(tradeId);
  if (cached) return cached;

  const exit = db
    .prepare("SELECT * FROM trade_history WHERE id = ? AND user_id = ?")
    .get(tradeId, userId) as (Fill & { instrument_token: number; product: string }) | undefined;
  if (!exit) throw new MtmUnavailableError("Trade not found");

  const fills = loadFills(userId, exit.instrument_token, exit.product);
  const tripFills = roundTrip(fills, fills.findIndex((f) => f.id === exit.id));
  if (tripFills.length < 2) throw new MtmUnavailableError("This exit has no matching entry to chart");

  const result = await buildMtm(exit.instrument_token, tripFills, utcSeconds(exit.executed_at), null);
  if (result.after_exit?.until_date || Date.now() / 1000 - utcSeconds(exit.executed_at) > (AFTER_EXIT_FETCH_DAYS + 1) * 86400) {
    cache.set(tradeId, result);
  }
  return result;
}

/** MTM chart for a still-open position: from its entry up to now, last point at the live price. */
export async function getPositionMtm(
  instrumentToken: number,
  product: string,
  userId: number = config.defaultUserId
): Promise<TradeMtm> {
  const fills = loadFills(userId, instrumentToken, product);
  const qty = fills.reduce((q, f) => q + (f.transaction_type === "BUY" ? f.quantity : -f.quantity), 0);
  if (fills.length === 0 || qty === 0) throw new MtmUnavailableError("No open position to chart");
  const tripFills = roundTrip(fills, fills.length - 1);

  const ltp = getCachedLtp(instrumentToken);
  return buildMtm(instrumentToken, tripFills, Math.floor(Date.now() / 1000), ltp ?? null);
}

/**
 * Replays the round trip's fills against the instrument's candles from the entry fill up to
 * `endTime`. For an exited trade `endTime` is the exit fill and the last point is the booked
 * P&L; for an open position it's now, and the last point is marked at `liveLtp` (or the last
 * candle close if no live price is known).
 */
async function buildMtm(instrumentToken: number, tripFills: Fills, endTime: number, liveLtp: number | null): Promise<TradeMtm> {
  const instrument = getInstrumentByToken(instrumentToken) as
    | { tradingsymbol: string; exchange: string; name: string | null; instrument_type: string; expiry: string | null }
    | undefined;
  if (!instrument) throw new MtmUnavailableError("Unknown instrument");
  const multiplier = mcxUnitMultiplier(instrument.exchange, instrument.name);
  const isOpen = tripFills.reduce((q, f) => q + (f.transaction_type === "BUY" ? f.quantity : -f.quantity), 0) !== 0;

  const entryTime = utcSeconds(tripFills[0].executed_at);
  const spanDays = (endTime - entryTime) / 86400;
  const interval = spanDays > MAX_MINUTE_SPAN_DAYS ? "60minute" : "minute";
  const step = interval === "minute" ? 60 : 3600;
  const from = entryTime - (entryTime % step);
  // Exited trades also fetch past the exit, for the "if held" line.
  const nowSec = Math.floor(Date.now() / 1000);
  const fetchTo = isOpen ? endTime : Math.min(endTime + AFTER_EXIT_FETCH_DAYS * 86400, nowSec);

  let own: { start: number; close: number }[];
  try {
    own = await candles(instrumentToken, interval, from, fetchTo);
  } catch (err: any) {
    throw new MtmUnavailableError(
      `Kite has no minute prices for ${instrument.tradingsymbol}` +
        (instrument.expiry && instrument.expiry < new Date().toISOString().slice(0, 10)
          ? " (it has expired — Kite doesn't keep history for expired contracts)"
          : "") +
        (err?.message ? `: ${err.message}` : "")
    );
  }
  if (own.length === 0 && !isOpen) {
    throw new MtmUnavailableError(`Kite returned no minute prices for ${instrument.tradingsymbol} in this period`);
  }

  // Underlying (dotted line): the spot index/stock for F&O; none for equity (it *is* the price).
  const isFno = ["FUT", "CE", "PE"].includes(instrument.instrument_type);
  const underlying = isFno ? getSettlementUnderlying(instrument) : undefined;
  let underlyingCandles: { start: number; close: number }[] = [];
  if (underlying && underlying.instrument_token !== instrumentToken) {
    try {
      underlyingCandles = await candles(underlying.instrument_token, interval, from, fetchTo);
    } catch {
      // The MTM line is still useful without the underlying.
    }
  }
  const underlyingAt = (t: number): number | null => {
    let found: number | null = null;
    for (const c of underlyingCandles) {
      if (c.start <= t) found = c.close;
      else break;
    }
    return found ?? underlyingCandles[0]?.close ?? null;
  };

  // Replay fills against the timeline. Each candle is marked at its last second (e.g. 10:46:59),
  // and includes every fill made before then.
  const state: PositionState = { position: 0, avg: 0, realized: 0 };
  let next = 0;
  const applyFillsUntil = (t: number) => {
    while (next < tripFills.length && utcSeconds(tripFills[next].executed_at) <= t) {
      applyFill(state, tripFills[next++], multiplier);
    }
  };
  const mtmAt = (mark: number) => state.realized + (mark - state.avg) * state.position * multiplier;
  const round = (n: number) => Math.round(n * 100) / 100;

  const points: MtmPoint[] = [];
  applyFillsUntil(entryTime);
  points.push({ time: entryTime, mtm: round(mtmAt(tripFills[0].price)), underlying: underlyingAt(entryTime) });
  for (const c of own) {
    const markTime = c.start + step - 1;
    if (markTime <= entryTime || markTime >= endTime) continue;
    applyFillsUntil(markTime);
    points.push({ time: markTime, mtm: round(mtmAt(c.close)), underlying: underlyingAt(c.start) });
  }
  applyFillsUntil(endTime);

  let finalMtm: number;
  if (isOpen) {
    const mark = liveLtp ?? own[own.length - 1]?.close ?? state.avg;
    finalMtm = round(mtmAt(mark));
  } else {
    finalMtm = round(state.realized);
  }
  if (endTime > points[points.length - 1].time) {
    points.push({ time: endTime, mtm: finalMtm, underlying: underlyingAt(endTime) });
  }

  // "If held": the position as it stood just before the exit fill, marked against the candles
  // after the exit — rest of the exit day plus the next session that has prices.
  let afterExit: TradeMtm["after_exit"] = null;
  if (!isOpen) {
    const held: PositionState = { position: 0, avg: 0, realized: 0 };
    for (const f of tripFills.slice(0, -1)) applyFill(held, f, multiplier);
    const exitDate = istString(endTime).slice(0, 10);
    const later = own.filter((c) => c.start + step - 1 > endTime);
    const untilDate = later.map((c) => istString(c.start).slice(0, 10)).find((d) => d > exitDate) ?? null;
    const lastDate = untilDate ?? exitDate;
    const pts: MtmPoint[] = [{ time: endTime, mtm: finalMtm, underlying: underlyingAt(endTime) }];
    for (const c of later) {
      if (istString(c.start).slice(0, 10) > lastDate) break;
      pts.push({
        time: c.start + step - 1,
        mtm: round(held.realized + (c.close - held.avg) * held.position * multiplier),
        underlying: underlyingAt(c.start),
      });
    }
    if (pts.length > 1) {
      afterExit = {
        points: pts,
        until_date: untilDate,
        max_mtm: Math.max(...pts.map((p) => p.mtm)),
        min_mtm: Math.min(...pts.map((p) => p.mtm)),
        final_mtm: pts[pts.length - 1].mtm,
      };
    }
  }

  return {
    tradingsymbol: instrument.tradingsymbol,
    exchange: instrument.exchange,
    underlying_symbol: underlyingCandles.length > 0 ? underlying!.tradingsymbol : null,
    interval_minutes: step / 60,
    points,
    fills: tripFills.map((f) => ({
      time: utcSeconds(f.executed_at),
      side: f.transaction_type,
      quantity: f.quantity,
      price: f.price,
    })),
    max_mtm: Math.max(...points.map((p) => p.mtm)),
    min_mtm: Math.min(...points.map((p) => p.mtm)),
    final_mtm: finalMtm,
    live: isOpen
      ? {
          instrument_token: instrumentToken,
          realized: round(state.realized),
          avg_price: state.avg,
          quantity: state.position,
          multiplier,
        }
      : null,
    after_exit: afterExit,
  };
}
