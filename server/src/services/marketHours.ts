/**
 * Exchange trading hours, holidays and F&O expiry cut-offs, all evaluated in IST regardless
 * of the server's own timezone (AWS runs UTC).
 *
 * - NSE / BSE / NFO / BFO: 09:15–15:30 IST, Monday–Friday, except exchange holidays.
 * - MCX: 09:00–23:30 IST, extended to 23:55 while the US is on daylight saving time
 *   (MCX follows the US commodity markets' evening session).
 *
 * Extra closure dates (newly announced holidays, next year's list before this file is
 * updated) can be added without a code change via the MARKET_HOLIDAYS setting in
 * server/.env — a comma-separated list of YYYY-MM-DD dates.
 */

// NSE/BSE trading holidays for equities & equity derivatives (weekday closures only —
// weekends are already closed). Source: NSE circular of 23 Dec 2025, plus 15 Jan 2026
// (municipal elections, declared later). Add next year's list here when it's published.
const EXCHANGE_HOLIDAYS = new Set<string>([
  // 2026
  "2026-01-15", // Municipal corporation elections (Maharashtra)
  "2026-01-26", // Republic Day
  "2026-03-03", // Holi
  "2026-03-26", // Shri Ram Navami
  "2026-03-31", // Shri Mahavir Jayanti
  "2026-04-03", // Good Friday
  "2026-04-14", // Dr. Baba Saheb Ambedkar Jayanti
  "2026-05-01", // Maharashtra Day
  "2026-05-28", // Bakri Id
  "2026-06-26", // Muharram
  "2026-09-14", // Ganesh Chaturthi
  "2026-10-02", // Mahatma Gandhi Jayanti
  "2026-10-20", // Dussehra
  "2026-11-10", // Diwali Balipratipada
  "2026-11-24", // Prakash Gurpurb Sri Guru Nanak Dev
  "2026-12-25", // Christmas
]);

function extraHolidays(): Set<string> {
  return new Set(
    (process.env.MARKET_HOLIDAYS ?? "")
      .split(",")
      .map((d) => d.trim())
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
  );
}

export function isHoliday(dateIst: string): boolean {
  return EXCHANGE_HOLIDAYS.has(dateIst) || extraHolidays().has(dateIst);
}

type IstParts = { date: string; minutes: number; weekday: number };

/** Current IST calendar date (YYYY-MM-DD), minutes since IST midnight, and weekday (0=Sun). */
export function istNow(now: Date = new Date()): IstParts {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
    weekday: weekdays.indexOf(get("weekday")),
  };
}

export function todayIst(now: Date = new Date()): string {
  return istNow(now).date;
}

/** Whether New York is currently on daylight saving time (EDT, UTC-4). */
function isUsDst(now: Date): boolean {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "short" })
    .formatToParts(now)
    .find((p) => p.type === "timeZoneName")?.value;
  return name === "EDT";
}

const hm = (h: number, m: number) => h * 60 + m;

function sessionFor(exchange: string, now: Date): { open: number; close: number } {
  if (exchange === "MCX") {
    return { open: hm(9, 0), close: isUsDst(now) ? hm(23, 55) : hm(23, 30) };
  }
  return { open: hm(9, 15), close: hm(15, 30) };
}

function fmt(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function isMarketOpen(exchange: string, now: Date = new Date()): boolean {
  const { date, minutes, weekday } = istNow(now);
  if (weekday === 0 || weekday === 6) return false;
  if (isHoliday(date)) return false;
  const { open, close } = sessionFor(exchange, now);
  return minutes >= open && minutes < close;
}

/** Human-readable reason the market is closed, for order rejection messages. */
export function marketClosedReason(exchange: string, now: Date = new Date()): string {
  const { date, weekday } = istNow(now);
  const { open, close } = sessionFor(exchange, now);
  const hours = `${fmt(open)}–${fmt(close)} IST`;
  if (weekday === 0 || weekday === 6) return `Market is closed for the weekend (${exchange} trades ${hours}, Mon–Fri)`;
  if (isHoliday(date)) return `Market is closed today (${date}) for an exchange holiday`;
  return `Market is closed (${exchange} trades ${hours})`;
}

/** On expiry day, F&O positions are squared off at this IST time. */
export function expiryExitMinutes(exchange: string): number {
  return exchange === "MCX" ? hm(23, 25) : hm(15, 25);
}

export function expiryExitTimeLabel(exchange: string): string {
  return fmt(expiryExitMinutes(exchange));
}

export type ExpiryState = "live" | "past_exit_time" | "expired";

/**
 * "expired": the expiry date is in the past (IST).
 * "past_exit_time": today is expiry day and the exchange's auto-exit time has passed.
 * "live": anything else, including instruments with no expiry (equities, indices).
 */
export function expiryState(expiry: string | null | undefined, exchange: string, now: Date = new Date()): ExpiryState {
  if (!expiry) return "live";
  const { date, minutes } = istNow(now);
  if (expiry < date) return "expired";
  if (expiry === date && minutes >= expiryExitMinutes(exchange)) return "past_exit_time";
  return "live";
}
