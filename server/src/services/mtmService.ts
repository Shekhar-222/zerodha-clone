import { db } from "../db/db";
import { config } from "../config";
import { kite } from "../kite/kiteClient";
import { getInstrumentByToken, getSettlementUnderlying } from "../kite/instruments";
import { mcxUnitMultiplier } from "./mcxLotSizes";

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
  final_mtm: number;
};

// Kite serves at most ~60 days of 1-minute candles per request.
const MAX_MINUTE_SPAN_DAYS = 55;

// Exited trades never change, so their chart is cached after the first build.
const cache = new Map<number, TradeMtm>();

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

export async function getTradeMtm(tradeId: number, userId: number = config.defaultUserId): Promise<TradeMtm> {
  const cached = cache.get(tradeId);
  if (cached) return cached;

  const exit = db
    .prepare("SELECT * FROM trade_history WHERE id = ? AND user_id = ?")
    .get(tradeId, userId) as (Fill & { instrument_token: number; product: string }) | undefined;
  if (!exit) throw new MtmUnavailableError("Trade not found");

  const fills = db
    .prepare(
      `SELECT id, transaction_type, quantity, price, executed_at FROM trade_history
       WHERE user_id = ? AND instrument_token = ? AND product = ?
       ORDER BY executed_at ASC, id ASC`
    )
    .all(userId, exit.instrument_token, exit.product) as Fill[];

  // Find the round trip: walk the running quantity up to the exit fill, remembering the last
  // fill that opened the position from flat.
  const exitIdx = fills.findIndex((f) => f.id === exit.id);
  let qty = 0;
  let startIdx = 0;
  for (let i = 0; i <= exitIdx; i++) {
    if (qty === 0) startIdx = i;
    qty += fills[i].transaction_type === "BUY" ? fills[i].quantity : -fills[i].quantity;
  }
  const tripFills = fills.slice(startIdx, exitIdx + 1);
  if (tripFills.length < 2) throw new MtmUnavailableError("This exit has no matching entry to chart");

  const instrument = getInstrumentByToken(exit.instrument_token) as
    | { tradingsymbol: string; exchange: string; name: string | null; instrument_type: string; expiry: string | null }
    | undefined;
  if (!instrument) throw new MtmUnavailableError("Unknown instrument");
  const multiplier = mcxUnitMultiplier(instrument.exchange, instrument.name);

  const entryTime = utcSeconds(tripFills[0].executed_at);
  const exitTime = utcSeconds(exit.executed_at);
  const spanDays = (exitTime - entryTime) / 86400;
  const interval = spanDays > MAX_MINUTE_SPAN_DAYS ? "60minute" : "minute";
  const step = interval === "minute" ? 60 : 3600;
  const from = entryTime - (entryTime % step);

  let own: { start: number; close: number }[];
  try {
    own = await candles(exit.instrument_token, interval, from, exitTime);
  } catch (err: any) {
    throw new MtmUnavailableError(
      `Kite has no minute prices for ${instrument.tradingsymbol}` +
        (instrument.expiry ? " (it has expired — Kite doesn't keep history for expired contracts)" : "") +
        (err?.message ? `: ${err.message}` : "")
    );
  }
  if (own.length === 0) {
    throw new MtmUnavailableError(`Kite returned no minute prices for ${instrument.tradingsymbol} in this period`);
  }

  // Underlying (dotted line): the spot index/stock for F&O; none for equity (it *is* the price).
  const isFno = ["FUT", "CE", "PE"].includes(instrument.instrument_type);
  const underlying = isFno ? getSettlementUnderlying(instrument) : undefined;
  let underlyingCandles: { start: number; close: number }[] = [];
  if (underlying && underlying.instrument_token !== exit.instrument_token) {
    try {
      underlyingCandles = await candles(underlying.instrument_token, interval, from, exitTime);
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
  let position = 0;
  let avg = 0;
  let realized = 0;
  let next = 0;
  const applyFillsUntil = (t: number) => {
    while (next < tripFills.length && utcSeconds(tripFills[next].executed_at) <= t) {
      const f = tripFills[next++];
      const signed = f.transaction_type === "BUY" ? f.quantity : -f.quantity;
      if (position === 0 || Math.sign(position) === Math.sign(signed)) {
        avg = (Math.abs(position) * avg + f.quantity * f.price) / Math.abs(position + signed);
      } else {
        const closing = Math.min(Math.abs(signed), Math.abs(position));
        realized += (position > 0 ? f.price - avg : avg - f.price) * closing * multiplier;
        if (Math.abs(signed) > Math.abs(position)) avg = f.price;
      }
      position += signed;
      if (position === 0) avg = 0;
    }
  };
  const mtmAt = (mark: number) => realized + (mark - avg) * position * multiplier;
  const round = (n: number) => Math.round(n * 100) / 100;

  const points: MtmPoint[] = [];
  applyFillsUntil(entryTime);
  points.push({ time: entryTime, mtm: round(mtmAt(tripFills[0].price)), underlying: underlyingAt(entryTime) });
  for (const c of own) {
    const markTime = c.start + step - 1;
    if (markTime <= entryTime || markTime >= exitTime) continue;
    applyFillsUntil(markTime);
    points.push({ time: markTime, mtm: round(mtmAt(c.close)), underlying: underlyingAt(c.start) });
  }
  applyFillsUntil(exitTime);
  const finalMtm = round(realized);
  if (exitTime > points[points.length - 1].time) {
    points.push({ time: exitTime, mtm: finalMtm, underlying: underlyingAt(exitTime) });
  }

  const result: TradeMtm = {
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
  };
  cache.set(tradeId, result);
  return result;
}
