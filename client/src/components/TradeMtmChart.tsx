import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BaselineSeries,
  createChart,
  createSeriesMarkers,
  IChartApi,
  ISeriesApi,
  LineSeries,
  LineStyle,
  SeriesMarker,
  Time,
  UTCTimestamp,
} from "lightweight-charts";
import { X } from "lucide-react";
import { TradeMtm } from "../api";
import { formatContractLabel } from "../formatContract";

const GAIN = "#00a862";
const LOSS = "#eb5b3c";
const IST = "Asia/Kolkata";
const TIMEFRAMES = [1, 2, 3, 5, 15];
const HELD = "#7c3aed"; // "if held" line after the exit
const SHOW_HELD_KEY = "mtmChart.showHeld"; // remembered on/off choice for the "if held" line

function istTime(t: number, withDate = false): string {
  return new Date(t * 1000).toLocaleString("en-IN", {
    timeZone: IST,
    ...(withDate ? { day: "2-digit", month: "short" } : {}),
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function money(n: number): string {
  return `${n < 0 ? "-" : ""}₹${Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

/** Thins 1-minute points to one per N-minute bucket (its last point), always keeping the entry
 * and exit points so the line still starts at 0 and ends at the booked P&L. */
function resample(points: TradeMtm["points"], minutes: number): TradeMtm["points"] {
  if (minutes <= 1 || points.length <= 2) return points;
  const size = minutes * 60;
  const out: TradeMtm["points"] = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const bucket = Math.floor(points[i].time / size);
    const nextBucket = Math.floor(points[i + 1].time / size);
    if (bucket !== nextBucket) out.push(points[i]);
  }
  out.push(points[points.length - 1]);
  return out;
}

type ContractInfo = Parameters<typeof formatContractLabel>[0] & { exchange: string };

// An open position's chart is rebuilt from Kite candles this often; in between, live ticks
// move its last point.
const LIVE_REFRESH_MS = 60_000;

/** Stockmock-style MTM chart for one trade: running P&L (green above 0, red below) on the right
 * axis, the underlying as a dotted line on the left axis, entry/exit markers. Works for an exited
 * trade (fixed) and for an open position (`load` returns `live` data; `ltp` moves it live). */
export function TradeMtmChart({
  contract,
  load,
  ltp,
  onClose,
}: {
  contract: ContractInfo;
  load: () => Promise<TradeMtm>;
  ltp?: number;
  onClose: () => void;
}) {
  const [data, setData] = useState<TradeMtm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [timeframe, setTimeframe] = useState(1);
  const [liveMtm, setLiveMtm] = useState<number | null>(null);
  const [showHeld, setShowHeldState] = useState(() => localStorage.getItem(SHOW_HELD_KEY) === "1");
  const setShowHeld = (on: boolean) => {
    setShowHeldState(on);
    localStorage.setItem(SHOW_HELD_KEY, on ? "1" : "0");
  };
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const mtmSeriesRef = useRef<ISeriesApi<"Baseline"> | null>(null);
  const lastTimeRef = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let cancelled = false;
    const fetchIt = () =>
      loadRef
        .current()
        .then((d) => !cancelled && (setData(d), setError(null)))
        .catch((e) => !cancelled && setError(e.message ?? "Failed to load"));
    fetchIt();
    const timer = setInterval(() => {
      if (dataRef.current?.live) fetchIt();
    }, LIVE_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  const dataRef = useRef<TradeMtm | null>(null);
  dataRef.current = data;

  const minTimeframe = data?.interval_minutes ?? 1;
  const points = useMemo(
    () => (data ? resample(data.points, Math.max(timeframe, minTimeframe)) : []),
    [data, timeframe, minTimeframe]
  );
  const heldPoints = useMemo(
    () =>
      data?.after_exit && !data.live && showHeld
        ? resample(data.after_exit.points, Math.max(timeframe, minTimeframe))
        : [],
    [data, timeframe, minTimeframe, showHeld]
  );

  useEffect(() => {
    if (!data || !containerRef.current) return;
    const el = containerRef.current;
    const chart = createChart(el, {
      width: el.clientWidth,
      height: el.clientHeight,
      layout: { background: { color: "#ffffff" }, textColor: "#5a5a5a" },
      grid: { vertLines: { visible: false }, horzLines: { color: "#eeeeee", style: LineStyle.Dashed } },
      leftPriceScale: { visible: data.underlying_symbol !== null, borderVisible: false },
      rightPriceScale: { visible: true, borderVisible: false },
      timeScale: {
        timeVisible: true,
        secondsVisible: true,
        tickMarkFormatter: (t: Time) => istTime(t as number),
      },
      localization: { timeFormatter: (t: Time) => istTime(t as number, true) },
      handleScroll: false,
      handleScale: false,
    });
    chartRef.current = chart;

    if (data.underlying_symbol) {
      const underlying = chart.addSeries(LineSeries, {
        priceScaleId: "left",
        color: "#6b7280",
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        priceLineVisible: false,
        lastValueVisible: false,
        title: data.underlying_symbol,
      });
      underlying.setData(
        [...points, ...heldPoints.slice(1)]
          .filter((p) => p.underlying !== null)
          .map((p) => ({ time: p.time as UTCTimestamp, value: p.underlying as number }))
      );
    }

    const mtm = chart.addSeries(BaselineSeries, {
      priceScaleId: "right",
      baseValue: { type: "price", price: 0 },
      topLineColor: GAIN,
      bottomLineColor: LOSS,
      topFillColor1: "rgba(0,168,98,0.08)",
      topFillColor2: "rgba(0,168,98,0.02)",
      bottomFillColor1: "rgba(235,91,60,0.02)",
      bottomFillColor2: "rgba(235,91,60,0.08)",
      lineWidth: 2,
      priceFormat: { type: "custom", formatter: (v: number) => Math.round(v).toLocaleString("en-IN") },
    });
    mtm.setData(points.map((p) => ({ time: p.time as UTCTimestamp, value: p.mtm })));
    mtmSeriesRef.current = mtm;
    lastTimeRef.current = points[points.length - 1]?.time ?? 0;
    mtm.createPriceLine({ price: 0, color: "#9ca3af", lineWidth: 1, lineStyle: LineStyle.Solid, axisLabelVisible: false });

    // Exited trade: what the MTM would have done had the position been held (starts at the exit).
    if (heldPoints.length > 1) {
      const held = chart.addSeries(LineSeries, {
        priceScaleId: "right",
        color: HELD,
        lineWidth: 2,
        lineStyle: LineStyle.Dashed,
        priceLineVisible: false,
        title: "If held",
        priceFormat: { type: "custom", formatter: (v: number) => Math.round(v).toLocaleString("en-IN") },
      });
      held.setData(heldPoints.map((p) => ({ time: p.time as UTCTimestamp, value: p.mtm })));
    }

    // Entry/exit markers, placed on the nearest plotted point at or before each fill.
    const markers: SeriesMarker<Time>[] = data.fills.map((f) => {
      const at = [...points].reverse().find((p) => p.time <= f.time) ?? points[0];
      return {
        time: at.time as UTCTimestamp,
        position: f.side === "BUY" ? "belowBar" : "aboveBar",
        shape: f.side === "BUY" ? "arrowUp" : "arrowDown",
        color: f.side === "BUY" ? "#387ed1" : LOSS,
        text: `${f.side === "BUY" ? "B" : "S"} ${f.quantity} @ ${f.price}`,
      };
    });
    createSeriesMarkers(mtm, markers);

    chart.timeScale().fitContent();
    const ro = new ResizeObserver(() => chart.applyOptions({ width: el.clientWidth, height: el.clientHeight }));
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
      mtmSeriesRef.current = null;
    };
  }, [data, points, heldPoints]);

  // Open position: move the last point with each live tick (one point per timeframe bucket).
  useEffect(() => {
    const live = data?.live;
    if (!live || ltp === undefined) return;
    const value = Math.round((live.realized + (ltp - live.avg_price) * live.quantity * live.multiplier) * 100) / 100;
    setLiveMtm(value);
    const series = mtmSeriesRef.current;
    if (!series) return;
    const size = Math.max(timeframe, minTimeframe) * 60;
    const now = Math.floor(Date.now() / 1000);
    const bucketEnd = Math.floor(now / size) * size + size - 1;
    const t = Math.max(bucketEnd, lastTimeRef.current);
    lastTimeRef.current = t;
    series.update({ time: t as UTCTimestamp, value });
  }, [ltp, data, timeframe, minTimeframe]);

  const isLive = !!data?.live;
  const currentMtm = isLive ? liveMtm ?? data!.final_mtm : data?.final_mtm ?? 0;
  const maxMtm = data ? Math.max(data.max_mtm, isLive ? currentMtm : -Infinity) : 0;
  const minMtm = data ? Math.min(data.min_mtm, isLive ? currentMtm : Infinity) : 0;

  const first = data?.points[0]?.time;
  const last = data?.points[data.points.length - 1]?.time;
  const afterExit = !isLive ? data?.after_exit ?? null : null;
  const heldUntil = afterExit?.until_date
    ? new Date(afterExit.until_date + "T00:00:00").toLocaleDateString("en-IN", { day: "2-digit", month: "short" })
    : "now";

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div
        className="flex h-[85vh] max-h-[720px] w-full max-w-[1200px] flex-col rounded-md bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center gap-3 border-b border-gray-100 px-4 py-3">
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-gray-800">
              {isLive && (
                <span className="mr-1.5 rounded bg-loss/10 px-1.5 py-0.5 text-[11px] font-semibold text-loss">LIVE</span>
              )}
              MTM · {formatContractLabel(contract)}{" "}
              <span className="font-normal text-gray-400">{contract.exchange}</span>
            </div>
            {first && last && (
              <div className="text-xs text-gray-400">
                {istTime(first, true)} → {isLive ? "now" : `${istTime(last, true)} IST`}
                {data?.underlying_symbol && <> · dotted line: {data.underlying_symbol}</>}
              </div>
            )}
          </div>


          <div className="ml-4 flex gap-1.5">
            {TIMEFRAMES.map((m) => (
              <button
                key={m}
                onClick={() => setTimeframe(m)}
                disabled={m < minTimeframe}
                className={`rounded px-2.5 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-30 ${
                  Math.max(timeframe, minTimeframe) === m ? "bg-link/10 text-link" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                }`}
              >
                {m}m
              </button>
            ))}
          </div>

          {data && !isLive && (
            <label
              className={`flex items-center gap-2 rounded border px-2.5 py-1 text-xs font-medium ${
                afterExit ? "cursor-pointer" : "cursor-not-allowed opacity-50"
              } ${showHeld && afterExit ? "border-violet-300 bg-violet-50 text-violet-700" : "border-gray-200 text-gray-600"}`}
              title={
                afterExit
                  ? "Show what the MTM would have done had you not exited (rest of that day + next trading session)"
                  : "Kite has no prices after this exit"
              }
            >
              <input
                type="checkbox"
                className="accent-violet-600"
                checked={showHeld && !!afterExit}
                disabled={!afterExit}
                onChange={(e) => setShowHeld(e.target.checked)}
              />
              <span className="inline-block h-0 w-4 border-t-2 border-dashed" style={{ borderColor: HELD }} />
              Show if held (next day)
            </label>
          )}

          {data && (
            <div className="ml-auto flex items-center gap-4 text-sm">
              <span className="text-gray-500">
                Max MTM : <span className="font-medium text-gain">{money(maxMtm)}</span>
              </span>
              <span className="text-gray-500">
                Min MTM : <span className="font-medium text-loss">{money(minMtm)}</span>
              </span>
              <span className="text-gray-500">
                {isLive ? "MTM now" : "Exit P&L"} :{" "}
                <span className={`font-medium ${currentMtm >= 0 ? "text-gain" : "text-loss"}`}>
                  {money(currentMtm)}
                </span>
              </span>
              {afterExit && showHeld && (
                <span
                  className="text-gray-500"
                  title={`Had you held to ${heldUntil}: max ${money(afterExit.max_mtm)}, min ${money(afterExit.min_mtm)}`}
                >
                  If held to {heldUntil} :{" "}
                  <span className="font-medium" style={{ color: HELD }}>
                    {money(afterExit.final_mtm)}
                  </span>{" "}
                  <span className="text-xs text-gray-400">
                    ({money(afterExit.min_mtm)} … {money(afterExit.max_mtm)})
                  </span>
                </span>
              )}
            </div>
          )}
          <button onClick={onClose} className="ml-2 text-gray-400 hover:text-gray-700" title="Close">
            <X size={18} />
          </button>
        </div>

        <div className="relative flex-1 p-3">
          {!data && !error && (
            <div className="absolute inset-0 flex items-center justify-center text-sm text-gray-400">Loading MTM…</div>
          )}
          {error && (
            <div className="absolute inset-0 flex items-center justify-center px-8 text-center text-sm text-loss">
              {error}
            </div>
          )}
          <div ref={containerRef} className="h-full w-full" />
        </div>
        <div className="border-t border-gray-100 px-4 py-2 text-[11px] text-gray-400">
          MTM is gross (before charges), marked at each candle close. Arrows mark the entry and exit fills.
          {isLive && " Live: the last point follows the market price; the history refreshes every minute."}
          {afterExit &&
            showHeld &&
            " Dashed purple: the MTM had you kept the position (as it was just before the exit) for the rest of that day and the next trading session."}
        </div>
      </div>
    </div>,
    document.body
  );
}
