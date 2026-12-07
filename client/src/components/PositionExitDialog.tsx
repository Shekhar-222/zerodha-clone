import { FormEvent, useState } from "react";
import { createPortal } from "react-dom";
import { api, Position } from "../api";
import { formatContractLabel } from "../formatContract";
import { mcxUnitMultiplier } from "../mcxLotSizes";

function parsePrice(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : NaN;
}

const inr = (n: number) => `${n >= 0 ? "+" : "−"}₹${Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

/**
 * Add / change / remove the stoploss and target on a position that's already open. Either can
 * be left blank. Saving replaces whatever was set before; whichever one fills first cancels
 * the other.
 */
export function PositionExitDialog({
  position,
  ltp,
  onClose,
  onSaved,
}: {
  position: Position;
  ltp: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [stoploss, setStoploss] = useState(position.stoploss != null ? String(position.stoploss) : "");
  const [target, setTarget] = useState(position.target != null ? String(position.target) : "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const isLong = position.quantity > 0;
  const multiplier = mcxUnitMultiplier(position.exchange, position.name);
  const pnlAt = (price: number) => (price - position.avg_price) * position.quantity * multiplier;
  const hasExisting = position.stoploss != null || position.target != null;

  const sl = parsePrice(stoploss);
  const tgt = parsePrice(target);

  // Same rules the server enforces, checked live against the moving price so mistakes show
  // before Save.
  let slProblem: string | null = null;
  if (sl !== null) {
    if (Number.isNaN(sl) || sl <= 0) slProblem = "Enter a valid price";
    else if (isLong && sl >= ltp) slProblem = "Must be below the current price";
    else if (!isLong && sl <= ltp) slProblem = "Must be above the current price";
  }
  let tgtProblem: string | null = null;
  if (tgt !== null) {
    if (Number.isNaN(tgt) || tgt <= 0) tgtProblem = "Enter a valid price";
    else if (isLong && tgt <= ltp) tgtProblem = "Must be above the current price";
    else if (!isLong && tgt >= ltp) tgtProblem = "Must be below the current price";
  }

  async function save(stoplossValue: number | null, targetValue: number | null) {
    setError(null);
    setBusy(true);
    try {
      await api.setPositionExits({
        instrument_token: position.instrument_token,
        product: position.product,
        stoploss: stoplossValue,
        target: targetValue,
      });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save");
    } finally {
      setBusy(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (slProblem || tgtProblem) return;
    if (sl === null && tgt === null) {
      setError("Enter a stoploss, a target, or both");
      return;
    }
    save(sl, tgt);
  }

  const inputClass = (bad: boolean) =>
    `w-full rounded border px-3 py-2 text-sm tabular-nums outline-none focus:ring-1 ${
      bad ? "border-loss focus:ring-loss" : "border-gray-300 focus:border-link focus:ring-link"
    }`;

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-[400px] rounded-md bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-1 text-base font-semibold text-gray-800">Stoploss / Target</div>
        <div className="mb-4 text-sm text-gray-500">
          <span className="font-medium text-gray-700">{formatContractLabel(position)}</span> ·{" "}
          <span className={isLong ? "text-link" : "text-loss"}>
            {isLong ? "BUY" : "SELL"} {Math.abs(position.quantity)}
          </span>{" "}
          · Avg {position.avg_price.toFixed(2)} · LTP <span className="tabular-nums">{ltp.toFixed(2)}</span>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="sl" className="mb-1 block text-xs text-gray-600">
              Stoploss {isLong ? "(below LTP)" : "(above LTP)"}
            </label>
            <input
              id="sl"
              inputMode="decimal"
              className={inputClass(!!slProblem)}
              value={stoploss}
              onChange={(e) => setStoploss(e.target.value)}
              placeholder="None"
              autoFocus
            />
            <div className="mt-1 min-h-[1rem] text-xs">
              {slProblem ? (
                <span className="text-loss">{slProblem}</span>
              ) : sl !== null ? (
                <span className={pnlAt(sl) >= 0 ? "text-gain" : "text-loss"}>P&L {inr(pnlAt(sl))}</span>
              ) : null}
            </div>
          </div>
          <div>
            <label htmlFor="target" className="mb-1 block text-xs text-gray-600">
              Target {isLong ? "(above LTP)" : "(below LTP)"}
            </label>
            <input
              id="target"
              inputMode="decimal"
              className={inputClass(!!tgtProblem)}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder="None"
            />
            <div className="mt-1 min-h-[1rem] text-xs">
              {tgtProblem ? (
                <span className="text-loss">{tgtProblem}</span>
              ) : tgt !== null ? (
                <span className={pnlAt(tgt) >= 0 ? "text-gain" : "text-loss"}>P&L {inr(pnlAt(tgt))}</span>
              ) : null}
            </div>
          </div>
        </div>

        <p className="mt-2 text-xs text-gray-400">
          When hit, the whole position is exited. If both are set, whichever is hit first cancels the other.
        </p>

        {error && <p className="mt-3 text-sm text-loss">{error}</p>}

        <div className="mt-5 flex items-center justify-between gap-2">
          {hasExisting ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => save(null, null)}
              className="text-sm text-loss hover:underline disabled:opacity-60"
            >
              Remove both
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-gray-300 px-4 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-100"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || !!slProblem || !!tgtProblem}
              className="rounded bg-link px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-600 disabled:opacity-60"
            >
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </form>
    </div>,
    document.body
  );
}
