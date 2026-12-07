import { db, getAllTrackedInstrumentTokens } from "../db/db";
import { kite } from "../kite/kiteClient";
import { getCachedLtp, unsubscribeTokens } from "../kite/ticker";
import { getSettlementUnderlying } from "../kite/instruments";
import { cancelOpenOrdersForInstrument, executeSystemOrder } from "./ordersService";
import { expiryExitTimeLabel, expiryState, isMarketOpen, todayIst } from "./marketHours";

/**
 * F&O expiry handling, run every 30 seconds:
 *
 * - On expiry day, at 15:25 IST for NFO/BFO and 23:25 IST for MCX, open positions in the
 *   expiring contract are closed at the market price, and any resting orders on it cancelled.
 * - A contract whose expiry has already passed (e.g. the server was off on expiry day) is
 *   settled at its final price instead: the underlying's closing price on expiry day for
 *   futures, and the intrinsic value for options (0 if out of the money).
 *
 * placeOrder separately blocks new trades in a contract once it reaches either state.
 */

// If no final price can be found this many days after expiry (e.g. historical data never
// becomes available), settle at the position's own average price — zero P&L — rather than
// leave a dead contract open forever.
const GIVE_UP_AFTER_DAYS = 7;

type ExpiringPosition = {
  user_id: number;
  instrument_token: number;
  tradingsymbol: string;
  exchange: string;
  product: "MIS" | "CNC" | "NRML";
  quantity: number;
  avg_price: number;
  name: string | null;
  instrument_type: "FUT" | "CE" | "PE";
  expiry: string;
  strike: number | null;
};

function istDateOf(value: unknown): string {
  return new Date(value as any).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

/** The day candle's close for an instrument on a given IST date (null if there's no candle).
 * `failed` marks a request error (not logged in, network) as opposed to a genuine "no data". */
async function closeOnDate(instrumentToken: number, date: string): Promise<{ close: number | null; failed: boolean }> {
  try {
    const candles = await kite.getHistoricalData(instrumentToken, "day", `${date} 00:00:00`, `${date} 23:59:59`);
    const candle = candles.find((c) => istDateOf(c.date) === date);
    return { close: candle && typeof candle.close === "number" ? candle.close : null, failed: false };
  } catch (err: any) {
    console.warn(`[expiry] historical close unavailable for token ${instrumentToken} on ${date}:`, err?.message ?? err);
    return { close: null, failed: true };
  }
}

function daysSince(date: string): number {
  return (Date.parse(todayIst()) - Date.parse(date)) / 86_400_000;
}

/** Final settlement price, or null to retry on a later sweep. */
async function finalSettlementPrice(pos: ExpiringPosition): Promise<{ price: number; basis: string } | null> {
  const underlying = getSettlementUnderlying(pos);
  const spotResult = underlying ? await closeOnDate(underlying.instrument_token, pos.expiry) : null;
  const spot = spotResult?.close ?? null;

  if (spot !== null && underlying) {
    if (pos.instrument_type === "FUT") {
      return { price: spot, basis: `${underlying.tradingsymbol} close ₹${spot.toFixed(2)}` };
    }
    const strike = pos.strike ?? 0;
    const intrinsic = Math.max(0, pos.instrument_type === "CE" ? spot - strike : strike - spot);
    return {
      price: Math.round(intrinsic * 100) / 100,
      basis: `intrinsic value at ${underlying.tradingsymbol} close ₹${spot.toFixed(2)}`,
    };
  }

  // Fallbacks: the contract's own last day candle, then the last price seen live.
  const ownResult =
    underlying?.instrument_token === pos.instrument_token ? null : await closeOnDate(pos.instrument_token, pos.expiry);
  const ownClose = ownResult?.close ?? null;
  if (ownClose !== null) return { price: ownClose, basis: `contract close ₹${ownClose.toFixed(2)}` };

  // A request error (e.g. no Kite session yet) means "try again later", never a fallback —
  // the underlying's real close may well be available once the session is back.
  if (spotResult?.failed) return null;

  const cached = getCachedLtp(pos.instrument_token);
  if (cached !== undefined) return { price: cached, basis: `last traded price ₹${cached.toFixed(2)}` };

  if (daysSince(pos.expiry) >= GIVE_UP_AFTER_DAYS) {
    return { price: pos.avg_price, basis: "no final price available, settled at average price" };
  }
  return null;
}

async function livePrice(pos: ExpiringPosition): Promise<number | null> {
  const cached = getCachedLtp(pos.instrument_token);
  if (cached !== undefined) return cached;
  try {
    const key = `${pos.exchange}:${pos.tradingsymbol}`;
    const resp = await kite.getLTP([key]);
    return resp[key]?.last_price ?? null;
  } catch {
    return null;
  }
}

let sweeping = false;

export async function runExpirySweep() {
  if (sweeping) return;
  sweeping = true;
  try {
    const today = todayIst();

    // Resting orders on contracts at/after their cut-off can never fill — cancel them.
    const openOrders = db
      .prepare(
        `SELECT DISTINCT o.user_id, o.instrument_token, o.exchange, i.expiry FROM orders o
         JOIN instruments i ON i.instrument_token = o.instrument_token
         WHERE o.status = 'OPEN' AND i.expiry IS NOT NULL AND i.expiry <= ?`
      )
      .all(today) as { user_id: number; instrument_token: number; exchange: string; expiry: string }[];
    for (const o of openOrders) {
      if (expiryState(o.expiry, o.exchange) === "live") continue;
      cancelOpenOrdersForInstrument(o.user_id, o.instrument_token, "Cancelled: contract expired");
    }

    const positions = db
      .prepare(
        `SELECT p.user_id, p.instrument_token, p.tradingsymbol, p.exchange, p.product, p.quantity, p.avg_price,
                i.name, i.instrument_type, i.expiry, i.strike
         FROM positions p JOIN instruments i ON i.instrument_token = p.instrument_token
         WHERE p.quantity != 0 AND i.instrument_type IN ('FUT','CE','PE') AND i.expiry IS NOT NULL AND i.expiry <= ?`
      )
      .all(today) as ExpiringPosition[];

    const closedTokens = new Set<number>();
    for (const pos of positions) {
      const state = expiryState(pos.expiry, pos.exchange);
      if (state === "live") continue;

      let price: number | null = null;
      let remarks: string;
      if (state === "past_exit_time" && isMarketOpen(pos.exchange)) {
        price = await livePrice(pos);
        remarks = `Auto-exit on expiry day at ${expiryExitTimeLabel(pos.exchange)} IST`;
      } else {
        const settlement = await finalSettlementPrice(pos);
        price = settlement?.price ?? null;
        remarks = `Expiry settlement (${settlement?.basis ?? ""})`;
      }
      if (price === null) continue; // no price yet — retried on the next sweep

      try {
        cancelOpenOrdersForInstrument(pos.user_id, pos.instrument_token, "Cancelled: contract expired");
        await executeSystemOrder({
          userId: pos.user_id,
          instrumentToken: pos.instrument_token,
          product: pos.product,
          transactionType: pos.quantity > 0 ? "SELL" : "BUY",
          quantity: Math.abs(pos.quantity),
          price,
          remarks,
        });
        closedTokens.add(pos.instrument_token);
        console.log(`[expiry] ${remarks}: closed ${pos.quantity} ${pos.tradingsymbol} (${pos.product}) @ ₹${price.toFixed(2)}`);
      } catch (err) {
        console.error(`[expiry] failed to close ${pos.tradingsymbol}`, err);
      }
    }

    // Stop streaming contracts nothing needs any more.
    if (closedTokens.size > 0) {
      const stillTracked = new Set(getAllTrackedInstrumentTokens());
      const unused = [...closedTokens].filter((t) => !stillTracked.has(t));
      if (unused.length > 0) unsubscribeTokens(unused);
    }
  } finally {
    sweeping = false;
  }
}

export function startExpiryWatcher() {
  const run = () => runExpirySweep().catch((err) => console.error("[expiry] sweep failed", err));
  run();
  setInterval(run, 30 * 1000);
}
