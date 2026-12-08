import { useEffect, useState } from "react";
import { api, PnlSummaryItem } from "../api";
import { ContractLabel } from "./ContractLabel";
import { TradeMtmChart } from "./TradeMtmChart";
import { LineChart } from "lucide-react";

// NFO F&O quantity is real units (e.g. 500 shares = 1 lot of RELIANCE) — divide by lot_size
// to show lots. MCX quantity already IS a lot count (Kite's order/margin API treats it that
// way, even though its own lot_size field unhelpfully reports 1 there) — showing it as-is,
// just labelled "lot(s)", is correct; dividing it again would be wrong.
function formatQty(item: PnlSummaryItem): string {
  if (item.exchange === "MCX") {
    return `${item.quantity} lot${item.quantity === 1 ? "" : "s"}`;
  }
  if (item.lot_size && item.lot_size > 1) {
    const lots = item.quantity / item.lot_size;
    return `${lots} lot${lots === 1 ? "" : "s"}`;
  }
  return `${item.quantity}`;
}

function formatMoney(n: number): string {
  return `${n >= 0 ? "+" : "-"}₹${Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

// Same basis as the Positions tab's P&L% — net P&L against the margin that trade actually
// tied up. Equity has no margin concept (margin_used is null there, same as the column
// itself), so there's nothing meaningful to divide by.
function pnlPct(item: PnlSummaryItem): number | null {
  if (item.margin_used == null || item.margin_used === 0) return null;
  return (item.net_pnl / item.margin_used) * 100;
}

/** Closed trades only — a still-open position hasn't actually booked anything yet, so it
 * shouldn't count toward "booked" profit/loss. Uses net_pnl (after real trading charges),
 * the same figure the "Incl. charges" column already shows per row. */
function BookedSummary({ items }: { items: PnlSummaryItem[] }) {
  const closed = items.filter((i) => i.status === "closed");
  const totalProfit = closed.filter((i) => i.net_pnl > 0).reduce((sum, i) => sum + i.net_pnl, 0);
  const totalLoss = closed.filter((i) => i.net_pnl < 0).reduce((sum, i) => sum + i.net_pnl, 0);
  const netPnl = totalProfit + totalLoss;

  const totalTrades = closed.length;
  const winningTrades = closed.filter((i) => i.net_pnl > 0).length;
  const losingTrades = closed.filter((i) => i.net_pnl < 0).length;
  const winRate = totalTrades > 0 ? (winningTrades / totalTrades) * 100 : null;

  return (
    <div className="mb-4 grid grid-cols-1 gap-3 border-b border-gray-100 pb-4 sm:grid-cols-4">
      <div className="rounded border border-gray-100 p-4 text-center">
        <div className="text-2xl font-semibold text-gain">{formatMoney(totalProfit)}</div>
        <div className="text-xs text-gray-500">Total profit booked</div>
      </div>
      <div className="rounded border border-gray-100 p-4 text-center">
        <div className="text-2xl font-semibold text-loss">{formatMoney(totalLoss)}</div>
        <div className="text-xs text-gray-500">Total loss booked</div>
      </div>
      <div className="rounded border border-gray-100 p-4 text-center">
        <div className={`text-2xl font-semibold ${netPnl >= 0 ? "text-gain" : "text-loss"}`}>
          {formatMoney(netPnl)}
        </div>
        <div className="text-xs text-gray-500">Net P&amp;L</div>
      </div>
      <div className="rounded border border-gray-100 p-4">
        <div className="grid grid-cols-2 gap-y-2">
          <div className="text-center">
            <div className="text-lg font-semibold text-gray-800">{totalTrades}</div>
            <div className="text-xs text-gray-500">Total trades</div>
          </div>
          <div className="text-center">
            <div className="text-lg font-semibold text-gray-800">
              {winRate === null ? "—" : `${winRate.toFixed(1)}%`}
            </div>
            <div className="text-xs text-gray-500">Win rate</div>
          </div>
          <div className="text-center">
            <div className="text-lg font-semibold text-gain">{winningTrades}</div>
            <div className="text-xs text-gray-500">Profitable trades</div>
          </div>
          <div className="text-center">
            <div className="text-lg font-semibold text-loss">{losingTrades}</div>
            <div className="text-xs text-gray-500">Losing trades</div>
          </div>
        </div>
      </div>
    </div>
  );
}

const PAGE_SIZE = 20;

export function PnlSummary() {
  const [items, setItems] = useState<PnlSummaryItem[] | null>(null);
  const [page, setPage] = useState(1);
  const [mtmFor, setMtmFor] = useState<PnlSummaryItem | null>(null);

  useEffect(() => {
    api.getPnlSummary().then(setItems).catch(console.error);
  }, []);

  if (items === null) {
    return <div className="py-4 text-center text-sm text-gray-400">Loading…</div>;
  }

  if (items.length === 0) {
    return <div className="py-4 text-center text-sm text-gray-400">No profit or loss yet.</div>;
  }

  const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageItems = items.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  return (
    <div>
      <BookedSummary items={items} />

      <div className="flex items-center justify-between pb-1 text-xs text-gray-400">
        <span>Symbol</span>
        <div className="flex gap-6">
          <span className="w-20 whitespace-nowrap text-right">P&amp;L</span>
          <span className="w-24 whitespace-nowrap text-right">Incl. charges</span>
          <span className="w-20 whitespace-nowrap text-right">P&amp;L %</span>
          <span className="w-24 whitespace-nowrap text-right">Margin used</span>
          <span className="w-8" />
        </div>
      </div>
      <div className="divide-y divide-gray-100">
        {pageItems.map((item, i) => (
          <div key={i} className="flex items-center justify-between py-2 text-[15px]">
            <div>
              <ContractLabel item={item} className="text-gray-800" />
              <span className="ml-2 text-xs text-gray-400">
                {item.status === "open" ? `${formatQty(item)} open` : `${formatQty(item)} · ${item.product}`}
                {item.executed_at &&
                  ` · ${new Date(item.executed_at + "Z").toLocaleString("en-IN", {
                    day: "2-digit",
                    month: "short",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}`}
              </span>
            </div>
            <div className="flex gap-6">
              <span className={`w-20 text-right font-medium tabular-nums ${item.pnl >= 0 ? "text-gain" : "text-loss"}`}>
                {item.pnl >= 0 ? "+" : ""}
                {item.pnl.toLocaleString("en-IN", { maximumFractionDigits: 2 })}
              </span>
              <span className={`w-24 text-right tabular-nums ${item.net_pnl >= 0 ? "text-gain" : "text-loss"}`}>
                {item.net_pnl >= 0 ? "+" : ""}
                {item.net_pnl.toLocaleString("en-IN", { maximumFractionDigits: 2 })}
              </span>
              {(() => {
                const pct = pnlPct(item);
                return (
                  <span
                    className={`w-20 text-right tabular-nums ${
                      pct === null ? "text-gray-400" : pct >= 0 ? "text-gain" : "text-loss"
                    }`}
                  >
                    {pct === null ? "—" : `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`}
                  </span>
                );
              })()}
              <span className="w-24 text-right tabular-nums text-gray-500">
                {item.margin_used != null
                  ? `₹${item.margin_used.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`
                  : "—"}
              </span>
              <span className="flex w-8 justify-end">
                {item.status === "closed" && item.trade_id != null && (
                  <button
                    onClick={() => setMtmFor(item)}
                    title="MTM swings during this trade"
                    className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-link"
                  >
                    <LineChart size={15} />
                  </button>
                )}
              </span>
            </div>
          </div>
        ))}
      </div>

      {mtmFor && mtmFor.trade_id != null && (
        <TradeMtmChart
          contract={mtmFor}
          load={() => api.getTradeMtm(mtmFor.trade_id!)}
          onClose={() => setMtmFor(null)}
        />
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between pt-3 text-sm">
          <span className="text-xs text-gray-400">
            Showing {(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, items.length)} of{" "}
            {items.length}
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              className="rounded border border-gray-200 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Prev
            </button>
            <span className="text-xs text-gray-500">
              Page {currentPage} of {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
              className="rounded border border-gray-200 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
