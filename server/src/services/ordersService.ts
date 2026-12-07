import { EventEmitter } from "events";
import { db } from "../db/db";
import { config } from "../config";
import { kite } from "../kite/kiteClient";
import { getCachedLtp, subscribeTokens, tickerEvents, Tick } from "../kite/ticker";
import { getInstrumentByToken } from "../kite/instruments";
import { getFunds, adjustBalance, recordTransaction } from "./fundsService";
import {
  getHoldingQuantity,
  recordFillInPortfolio,
  getPositionMarginBlocked,
  getPositionQuantity,
  setPositionMargin,
} from "./portfolioService";
import { calculateOrderCosts } from "./marginService";
import { expiryExitTimeLabel, expiryState, isMarketOpen, marketClosedReason } from "./marketHours";

const FNO_TYPES = new Set(["FUT", "CE", "PE"]);

/**
 * The margin a F&O trade actually needs is not "fresh margin for this order in isolation" —
 * it's the margin for the *resulting net position* minus whatever's already blocked for it.
 * A trade that only reduces/closes existing exposure needs zero incremental margin (it
 * releases margin instead); only opening or adding to a position needs new margin. Without
 * this, exiting any F&O position — profitable or not — gets wrongly margin-checked as if it
 * were a brand new position, which can reject the exit even though it needs no more funds.
 */
export async function computeFnoMarginDelta(params: {
  userId: number;
  instrumentToken: number;
  product: "MIS" | "NRML";
  exchange: string;
  tradingsymbol: string;
  transactionType: "BUY" | "SELL";
  quantity: number;
  price: number;
}) {
  const currentQty = getPositionQuantity(params.instrumentToken, params.product, params.userId);
  const beforeMargin = getPositionMarginBlocked(params.instrumentToken, params.product, params.userId);
  const signedTradeQty = params.transactionType === "BUY" ? params.quantity : -params.quantity;
  const newQty = currentQty + signedTradeQty;
  const newQtyAbs = Math.abs(newQty);

  let newMargin = 0;
  if (newQtyAbs > 0) {
    try {
      newMargin = (
        await calculateOrderCosts({
          exchange: params.exchange,
          tradingsymbol: params.tradingsymbol,
          transactionType: newQty > 0 ? "BUY" : "SELL",
          product: params.product,
          orderType: "MARKET",
          quantity: newQtyAbs,
          price: params.price,
        })
      ).margin;
    } catch (err) {
      console.warn("[margin] recompute failed, falling back to full notional estimate", err);
      newMargin = newQtyAbs * params.price;
    }
  }

  // Pure reduction/close: same side (or flat) afterwards, with smaller exposure than before.
  const isReducing = currentQty !== 0 && currentQty * newQty >= 0 && newQtyAbs < Math.abs(currentQty);

  return {
    beforeMargin,
    newMargin,
    newQty,
    isReducing,
    incrementalMargin: Math.max(0, newMargin - beforeMargin),
  };
}

export const orderEvents = new EventEmitter();

export type OrderRow = {
  id: number;
  user_id: number;
  tradingsymbol: string;
  exchange: string;
  instrument_token: number;
  transaction_type: "BUY" | "SELL";
  order_type: "MARKET" | "LIMIT" | "SL" | "SL-M";
  product: "MIS" | "CNC" | "NRML";
  quantity: number;
  price: number | null;
  trigger_price: number | null;
  triggered: number;
  status: "OPEN" | "COMPLETE" | "CANCELLED" | "REJECTED";
  filled_price: number | null;
  reject_reason: string | null;
  bracket_stoploss: number | null;
  bracket_target: number | null;
  bracket_parent_id: number | null;
  bracket_role: "SL" | "TARGET" | null;
  position_exit: number;
  remarks: string | null;
  placed_at: string;
  updated_at: string;
  name?: string | null;
  instrument_type?: string | null;
  expiry?: string | null;
  strike?: number | null;
};

export class OrderValidationError extends Error {}

async function resolveLtp(instrumentToken: number, exchange: string, tradingsymbol: string): Promise<number> {
  const cached = getCachedLtp(instrumentToken);
  if (cached !== undefined) return cached;

  const key = `${exchange}:${tradingsymbol}`;
  const resp = await kite.getLTP([key]);
  const ltp = (resp as any)[key]?.last_price;
  if (typeof ltp !== "number") {
    throw new OrderValidationError("Could not resolve current market price for this instrument");
  }
  return ltp;
}

function insertOrderRow(order: {
  userId: number;
  tradingsymbol: string;
  exchange: string;
  instrumentToken: number;
  transactionType: "BUY" | "SELL";
  orderType: "MARKET" | "LIMIT" | "SL" | "SL-M";
  product: "MIS" | "CNC" | "NRML";
  quantity: number;
  price: number | null;
  triggerPrice?: number | null;
  bracketStoploss?: number | null;
  bracketTarget?: number | null;
  bracketParentId?: number | null;
  bracketRole?: "SL" | "TARGET" | null;
  positionExit?: boolean;
  remarks?: string | null;
}): OrderRow {
  const result = db
    .prepare(
      `INSERT INTO orders (user_id, tradingsymbol, exchange, instrument_token, transaction_type, order_type, product, quantity, price, trigger_price, bracket_stoploss, bracket_target, bracket_parent_id, bracket_role, position_exit, remarks)
       VALUES (@userId, @tradingsymbol, @exchange, @instrumentToken, @transactionType, @orderType, @product, @quantity, @price, @triggerPrice, @bracketStoploss, @bracketTarget, @bracketParentId, @bracketRole, @positionExit, @remarks)`
    )
    .run({
      triggerPrice: null,
      bracketStoploss: null,
      bracketTarget: null,
      bracketParentId: null,
      bracketRole: null,
      remarks: null,
      ...order,
      positionExit: order.positionExit ? 1 : 0,
    });

  return db.prepare("SELECT * FROM orders WHERE id = ?").get(result.lastInsertRowid) as OrderRow;
}

/** When a stoploss/target exit order fills, the other one guarding the same position is no
 * longer needed, so cancel it too (one-cancels-other). Bracket legs pair up through their
 * entry order; stoploss/target set from the Positions tab pair up per position. Only a fill
 * does this — cancelling one leg by hand leaves the other in place. */
function cancelExitSiblings(order: OrderRow) {
  const reason = "Cancelled: the other stoploss/target order was filled";
  if (order.bracket_parent_id) {
    const siblings = db
      .prepare("SELECT id FROM orders WHERE bracket_parent_id = ? AND id != ? AND status = 'OPEN'")
      .all(order.bracket_parent_id, order.id) as { id: number }[];
    for (const s of siblings) markOrder(s.id, { status: "CANCELLED", reject_reason: reason });
  }
  if (order.position_exit) {
    const siblings = db
      .prepare(
        `SELECT id FROM orders WHERE user_id = ? AND instrument_token = ? AND product = ?
         AND position_exit = 1 AND id != ? AND status = 'OPEN'`
      )
      .all(order.user_id, order.instrument_token, order.product, order.id) as { id: number }[];
    for (const s of siblings) markOrder(s.id, { status: "CANCELLED", reject_reason: reason });
  }
}

/**
 * Keeps a position's open stoploss/target orders in step with what's actually left of it:
 * after a partial exit each role is trimmed so it only closes the remaining quantity, and
 * once the position is flat (or has flipped sides) they're cancelled — so an exit order can
 * never open fresh exposure on its own.
 */
function syncExitOrdersToPosition(userId: number, instrumentToken: number, product: string) {
  const qty = getPositionQuantity(instrumentToken, product, userId);
  const exitSide = qty > 0 ? "SELL" : "BUY";
  const exits = db
    .prepare(
      `SELECT * FROM orders WHERE user_id = ? AND instrument_token = ? AND product = ?
       AND status = 'OPEN' AND bracket_role IS NOT NULL ORDER BY id ASC`
    )
    .all(userId, instrumentToken, product) as OrderRow[];

  const remainingByRole: Record<string, number> = { SL: Math.abs(qty), TARGET: Math.abs(qty) };
  for (const o of exits) {
    if (qty === 0 || o.transaction_type !== exitSide) {
      markOrder(o.id, { status: "CANCELLED", reject_reason: "Cancelled: position was exited" });
      continue;
    }
    const role = o.bracket_role as string;
    const allowed = Math.min(o.quantity, remainingByRole[role]);
    remainingByRole[role] -= allowed;
    if (allowed === 0) {
      markOrder(o.id, { status: "CANCELLED", reject_reason: "Cancelled: position was exited" });
    } else if (allowed < o.quantity) {
      markOrder(o.id, { quantity: allowed });
    }
  }
}

/** Once a bracket entry order fills, spin up its SL/TARGET exit legs — sized and directioned
 * to close exactly the position the entry just opened, at the prices requested up front. */
async function createBracketLegs(entryOrder: OrderRow, fillPrice: number) {
  if (entryOrder.bracket_stoploss == null && entryOrder.bracket_target == null) return;

  const exitSide: "BUY" | "SELL" = entryOrder.transaction_type === "BUY" ? "SELL" : "BUY";
  const legs: { orderType: "SL-M" | "LIMIT"; price: number | null; triggerPrice: number | null; role: "SL" | "TARGET" }[] = [];
  if (entryOrder.bracket_stoploss != null) {
    legs.push({ orderType: "SL-M", price: null, triggerPrice: entryOrder.bracket_stoploss, role: "SL" });
  }
  if (entryOrder.bracket_target != null) {
    legs.push({ orderType: "LIMIT", price: entryOrder.bracket_target, triggerPrice: null, role: "TARGET" });
  }

  for (const leg of legs) {
    const child = insertOrderRow({
      userId: entryOrder.user_id,
      tradingsymbol: entryOrder.tradingsymbol,
      exchange: entryOrder.exchange,
      instrumentToken: entryOrder.instrument_token,
      transactionType: exitSide,
      orderType: leg.orderType,
      product: entryOrder.product,
      quantity: entryOrder.quantity,
      price: leg.price,
      triggerPrice: leg.triggerPrice,
      bracketParentId: entryOrder.id,
      bracketRole: leg.role,
    });

    const ltp = getCachedLtp(entryOrder.instrument_token) ?? fillPrice;
    await tryMatchOrder(child, ltp);
  }
}

function markOrder(id: number, fields: Partial<OrderRow>) {
  const sets = Object.keys(fields)
    .map((k) => `${k} = @${k}`)
    .join(", ");
  db.prepare(`UPDATE orders SET ${sets}, updated_at = datetime('now') WHERE id = @id`).run({
    id,
    ...fields,
  });
}

async function fillOrder(order: OrderRow, fillPrice: number, note?: string) {
  markOrder(order.id, { status: "COMPLETE", filled_price: fillPrice });

  db.prepare(
    `INSERT INTO trades (order_id, user_id, tradingsymbol, transaction_type, quantity, price)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(order.id, order.user_id, order.tradingsymbol, order.transaction_type, order.quantity, fillPrice);

  const instrument = getInstrumentByToken(order.instrument_token) as
    | { exchange: string; tradingsymbol: string; instrument_type: string; name: string | null }
    | undefined;
  const isFno = instrument !== undefined && FNO_TYPES.has(instrument.instrument_type);

  // Real charges (brokerage/STT/exchange/SEBI/stamp-duty/GST) apply to every fill regardless
  // of segment — computed once here and stored permanently on trade_history so per-symbol
  // P&L can be reported net of trading costs, not just gross price movement.
  let charges = 0;
  try {
    charges = (
      await calculateOrderCosts({
        exchange: order.exchange,
        tradingsymbol: order.tradingsymbol,
        transactionType: order.transaction_type,
        product: order.product,
        orderType: "MARKET",
        quantity: order.quantity,
        price: fillPrice,
      })
    ).charges;
  } catch (err) {
    console.warn("[charges] calculation failed for this fill, proceeding with zero charges", err);
  }

  const historyResult = db
    .prepare(
      `INSERT INTO trade_history (user_id, tradingsymbol, exchange, instrument_token, transaction_type, order_type, product, quantity, price, charges)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      order.user_id,
      order.tradingsymbol,
      order.exchange,
      order.instrument_token,
      order.transaction_type,
      order.order_type,
      order.product,
      order.quantity,
      fillPrice,
      charges
    );
  const historyId = historyResult.lastInsertRowid;

  if (isFno && instrument) {
    // F&O cash impact is a margin block/release, not the full contract value: recompute the
    // margin needed for the resulting net position and settle the difference, plus any
    // realized P&L from the portion of this trade that closed existing exposure. Computed
    // before recordFillInPortfolio so "current position" reflects the pre-trade state.
    const { beforeMargin, newMargin } = await computeFnoMarginDelta({
      userId: order.user_id,
      instrumentToken: order.instrument_token,
      product: order.product as "MIS" | "NRML",
      exchange: instrument.exchange,
      tradingsymbol: instrument.tradingsymbol,
      transactionType: order.transaction_type,
      quantity: order.quantity,
      price: fillPrice,
    });

    const { realizedPnlDelta } = recordFillInPortfolio({
      userId: order.user_id,
      tradingsymbol: order.tradingsymbol,
      exchange: order.exchange,
      instrumentToken: order.instrument_token,
      product: order.product,
      transactionType: order.transaction_type,
      quantity: order.quantity,
      fillPrice,
      name: instrument.name,
    });

    setPositionMargin(order.instrument_token, order.product, newMargin, order.user_id);
    // "Margin used for this trade" — for an opening/adding trade that's the fresh requirement
    // it just created (newMargin); for a trade that reduces/closes the position, newMargin
    // drops toward zero, so the meaningful number is what had been tied up in the position
    // this trade is releasing (beforeMargin). Taking the larger of the two covers both without
    // needing to special-case which kind of trade this is.
    const marginUsedForTrade = Math.max(beforeMargin, newMargin);
    db.prepare("UPDATE trade_history SET margin_used = ? WHERE id = ?").run(marginUsedForTrade, historyId);

    const cashDelta = -(newMargin - beforeMargin) + realizedPnlDelta - charges;
    adjustBalance(cashDelta, order.user_id);

    const marginDelta = newMargin - beforeMargin;
    const parts = [
      `${order.transaction_type} ${order.quantity} ${order.tradingsymbol} @ ₹${fillPrice.toFixed(2)}`,
    ];
    if (marginDelta > 0) parts.push(`margin blocked ₹${marginDelta.toFixed(2)}`);
    else if (marginDelta < 0) parts.push(`margin released ₹${Math.abs(marginDelta).toFixed(2)}`);
    if (realizedPnlDelta !== 0) {
      parts.push(`P&L ${realizedPnlDelta >= 0 ? "+" : ""}₹${realizedPnlDelta.toFixed(2)}`);
    }
    if (charges > 0) parts.push(`charges ₹${charges.toFixed(2)}`);
    recordTransaction({
      userId: order.user_id,
      orderId: order.id,
      type: order.transaction_type,
      amount: cashDelta,
      description: `${note ? `${note}: ` : ""}${parts[0]} (${parts.slice(1).join(", ") || "no margin change"})`,
    });
  } else {
    const notional = order.quantity * fillPrice;
    const cashDelta = (order.transaction_type === "BUY" ? -notional : notional) - charges;
    adjustBalance(cashDelta, order.user_id);

    recordFillInPortfolio({
      userId: order.user_id,
      tradingsymbol: order.tradingsymbol,
      exchange: order.exchange,
      instrumentToken: order.instrument_token,
      product: order.product,
      transactionType: order.transaction_type,
      quantity: order.quantity,
      fillPrice,
      name: instrument?.name,
    });

    recordTransaction({
      userId: order.user_id,
      orderId: order.id,
      type: order.transaction_type,
      amount: cashDelta,
      description: `${order.transaction_type} ${order.quantity} ${order.tradingsymbol} @ ₹${fillPrice.toFixed(2)} (${order.product})${
        charges > 0 ? ` · charges ₹${charges.toFixed(2)}` : ""
      }`,
    });
  }

  cancelExitSiblings(order);
  syncExitOrdersToPosition(order.user_id, order.instrument_token, order.product);
  await createBracketLegs(order, fillPrice);

  const updated = db.prepare("SELECT * FROM orders WHERE id = ?").get(order.id) as OrderRow;
  orderEvents.emit("fill", updated);
}

async function validateAffordability(params: {
  userId: number;
  transactionType: "BUY" | "SELL";
  product: "MIS" | "CNC" | "NRML";
  instrumentToken: number;
  exchange: string;
  tradingsymbol: string;
  instrumentType: string;
  orderType: "MARKET" | "LIMIT" | "SL" | "SL-M";
  quantity: number;
  estimatedPrice: number;
  triggerPrice?: number;
}) {
  const {
    userId,
    transactionType,
    product,
    instrumentToken,
    exchange,
    tradingsymbol,
    instrumentType,
    orderType,
    quantity,
    estimatedPrice,
    triggerPrice,
  } = params;

  // Futures/options margin is SPAN+exposure (typically ~10-20% of notional for futures,
  // just the premium for buying options) — nowhere near the full contract value, so this
  // needs Kite's real margin calculator rather than a naive qty*price estimate. And a trade
  // that closes/reduces an existing position needs no *new* margin at all — only the
  // incremental margin for the resulting net position (if any) is actually required.
  if (FNO_TYPES.has(instrumentType)) {
    let charges = 0;
    try {
      charges = (
        await calculateOrderCosts({
          exchange,
          tradingsymbol,
          transactionType,
          product: product as "MIS" | "NRML",
          orderType,
          quantity,
          price: estimatedPrice,
          triggerPrice,
        })
      ).charges;
    } catch (err) {
      console.warn("[charges] Kite charges API call failed, proceeding without charges in the check", err);
    }

    const { incrementalMargin, isReducing } = await computeFnoMarginDelta({
      userId,
      instrumentToken,
      product: product as "MIS" | "NRML",
      exchange,
      tradingsymbol,
      transactionType,
      quantity,
      price: estimatedPrice,
    });
    // Exiting/reducing a position must always be allowed, even when the account balance is
    // negative from losses — like a real broker, square-off is never blocked on funds; the
    // charges are simply debited from the balance.
    if (isReducing) return;

    const required = incrementalMargin + charges;

    const funds = getFunds(userId);
    if (!funds || funds.available_balance < required) {
      throw new OrderValidationError(
        `Insufficient margin: need ~₹${required.toFixed(2)}, available ₹${(funds?.available_balance ?? 0).toFixed(2)}`
      );
    }
    return;
  }

  if (transactionType === "BUY") {
    let charges = 0;
    try {
      charges = (
        await calculateOrderCosts({
          exchange,
          tradingsymbol,
          transactionType,
          product,
          orderType,
          quantity,
          price: estimatedPrice,
          triggerPrice,
        })
      ).charges;
    } catch (err) {
      console.warn("[charges] Kite charges API call failed, proceeding without charges in the check", err);
    }

    const funds = getFunds(userId);
    const required = quantity * estimatedPrice + charges;
    if (!funds || funds.available_balance < required) {
      throw new OrderValidationError(
        `Insufficient funds: need ~₹${required.toFixed(2)}, available ₹${(funds?.available_balance ?? 0).toFixed(2)}`
      );
    }
  } else if (transactionType === "SELL" && product === "CNC") {
    const held = getHoldingQuantity(instrumentToken, userId);
    if (held < quantity) {
      throw new OrderValidationError(
        `Cannot sell ${quantity} — only ${held} held in delivery holdings for this stock`
      );
    }
  }
}

export async function placeOrder(input: {
  userId?: number;
  instrumentToken: number;
  transactionType: "BUY" | "SELL";
  orderType: "MARKET" | "LIMIT" | "SL" | "SL-M";
  product: "MIS" | "CNC" | "NRML";
  quantity: number;
  price?: number;
  triggerPrice?: number;
  bracketStoploss?: number;
  bracketTarget?: number;
}): Promise<OrderRow> {
  const userId = input.userId ?? config.defaultUserId;

  if (input.quantity <= 0) {
    throw new OrderValidationError("Quantity must be greater than zero");
  }
  if ((input.orderType === "LIMIT" || input.orderType === "SL") && (!input.price || input.price <= 0)) {
    throw new OrderValidationError(`${input.orderType === "SL" ? "Stop-loss" : "Limit"} orders require a positive price`);
  }
  if ((input.orderType === "SL" || input.orderType === "SL-M") && (!input.triggerPrice || input.triggerPrice <= 0)) {
    throw new OrderValidationError("Stop-loss orders require a positive trigger price");
  }
  if ((input.bracketStoploss || input.bracketTarget) && input.orderType !== "MARKET" && input.orderType !== "LIMIT") {
    throw new OrderValidationError("A bracket stoploss/target can only be attached to a Market or Limit entry order");
  }

  // A bracket exit only makes sense on the opposite side of the entry price: a BUY entry's
  // stoploss must sit below (protects against a fall) and target above (locks in a rise);
  // it's the mirror image for a SELL entry.
  function validateBracketPrices(referencePrice: number) {
    if (input.bracketStoploss != null && input.bracketStoploss <= 0) {
      throw new OrderValidationError("Stoploss price must be greater than zero");
    }
    if (input.bracketTarget != null && input.bracketTarget <= 0) {
      throw new OrderValidationError("Target price must be greater than zero");
    }
    if (input.transactionType === "BUY") {
      if (input.bracketStoploss != null && input.bracketStoploss >= referencePrice) {
        throw new OrderValidationError("Stoploss price must be below the entry price for a buy order");
      }
      if (input.bracketTarget != null && input.bracketTarget <= referencePrice) {
        throw new OrderValidationError("Target price must be above the entry price for a buy order");
      }
    } else {
      if (input.bracketStoploss != null && input.bracketStoploss <= referencePrice) {
        throw new OrderValidationError("Stoploss price must be above the entry price for a sell order");
      }
      if (input.bracketTarget != null && input.bracketTarget >= referencePrice) {
        throw new OrderValidationError("Target price must be below the entry price for a sell order");
      }
    }
  }

  const instrument = getInstrumentByToken(input.instrumentToken) as
    | {
        tradingsymbol: string;
        exchange: string;
        lot_size: number;
        instrument_type: string;
        segment: string | null;
        expiry: string | null;
      }
    | undefined;
  if (!instrument) {
    throw new OrderValidationError("Unknown instrument");
  }

  const expiry = expiryState(instrument.expiry, instrument.exchange);
  if (expiry === "expired") {
    throw new OrderValidationError(`${instrument.tradingsymbol} expired on ${instrument.expiry} and can no longer be traded`);
  }
  if (expiry === "past_exit_time") {
    throw new OrderValidationError(
      `${instrument.tradingsymbol} expires today — trading stopped at ${expiryExitTimeLabel(instrument.exchange)} IST`
    );
  }

  // Indices aren't tradable instruments — only their futures/options are. The one exception
  // is squaring off an index position that already exists (e.g. from before this rule).
  if (instrument.segment === "INDICES") {
    const currentQty = getPositionQuantity(input.instrumentToken, input.product, userId);
    const signed = input.transactionType === "BUY" ? input.quantity : -input.quantity;
    const onlyCloses = currentQty !== 0 && Math.sign(signed) !== Math.sign(currentQty) && input.quantity <= Math.abs(currentQty);
    if (!onlyCloses) {
      throw new OrderValidationError(
        `${instrument.tradingsymbol} is an index and can't be bought or sold directly — trade its futures or options instead`
      );
    }
  }

  // Market orders need a live market to fill against. Limit/stoploss orders are accepted any
  // time and simply wait on the book until the market opens (see tryMatchOrder).
  if (input.orderType === "MARKET" && !isMarketOpen(instrument.exchange)) {
    throw new OrderValidationError(`${marketClosedReason(instrument.exchange)} — market orders can't be placed now`);
  }

  if (FNO_TYPES.has(instrument.instrument_type)) {
    if (input.quantity % instrument.lot_size !== 0) {
      throw new OrderValidationError(
        `Quantity must be a multiple of the lot size (${instrument.lot_size}) for ${instrument.tradingsymbol}`
      );
    }
    if (input.product === "CNC") {
      throw new OrderValidationError("CNC (delivery) is not valid for futures/options — use MIS or NRML");
    }
  }

  subscribeTokens([input.instrumentToken]);

  if (input.orderType === "MARKET") {
    const ltp = await resolveLtp(input.instrumentToken, instrument.exchange, instrument.tradingsymbol);
    validateBracketPrices(ltp);
    await validateAffordability({
      userId,
      transactionType: input.transactionType,
      product: input.product,
      instrumentToken: input.instrumentToken,
      exchange: instrument.exchange,
      tradingsymbol: instrument.tradingsymbol,
      instrumentType: instrument.instrument_type,
      orderType: input.orderType,
      quantity: input.quantity,
      estimatedPrice: ltp,
    });

    const order = insertOrderRow({
      userId,
      tradingsymbol: instrument.tradingsymbol,
      exchange: instrument.exchange,
      instrumentToken: input.instrumentToken,
      transactionType: input.transactionType,
      orderType: input.orderType,
      product: input.product,
      quantity: input.quantity,
      price: null,
      bracketStoploss: input.bracketStoploss ?? null,
      bracketTarget: input.bracketTarget ?? null,
    });

    await fillOrder(order, ltp);
    return db.prepare("SELECT * FROM orders WHERE id = ?").get(order.id) as OrderRow;
  }

  // LIMIT / SL / SL-M — rests on the book until price action triggers/crosses it.
  if (input.orderType === "SL" || input.orderType === "SL-M") {
    // A stop-loss only makes sense on the opposite side of the current price: a BUY stop
    // waits for the price to rise through the trigger, a SELL stop waits for it to fall
    // through — matching real Kite's SL/SL-M validation.
    const ltp = await resolveLtp(input.instrumentToken, instrument.exchange, instrument.tradingsymbol);
    if (input.transactionType === "BUY" && input.triggerPrice! <= ltp) {
      throw new OrderValidationError(
        `Trigger price must be above the current market price (₹${ltp.toFixed(2)}) for a buy stop-loss`
      );
    }
    if (input.transactionType === "SELL" && input.triggerPrice! >= ltp) {
      throw new OrderValidationError(
        `Trigger price must be below the current market price (₹${ltp.toFixed(2)}) for a sell stop-loss`
      );
    }
    if (input.orderType === "SL") {
      if (input.transactionType === "BUY" && input.price! < input.triggerPrice!) {
        throw new OrderValidationError("Limit price must be at or above the trigger price for a buy stop-loss");
      }
      if (input.transactionType === "SELL" && input.price! > input.triggerPrice!) {
        throw new OrderValidationError("Limit price must be at or below the trigger price for a sell stop-loss");
      }
    }
  }

  if (input.orderType === "LIMIT") {
    validateBracketPrices(input.price!);
  }

  const estimatedPrice = input.orderType === "SL-M" ? input.triggerPrice! : input.price!;
  await validateAffordability({
    userId,
    transactionType: input.transactionType,
    product: input.product,
    instrumentToken: input.instrumentToken,
    exchange: instrument.exchange,
    tradingsymbol: instrument.tradingsymbol,
    instrumentType: instrument.instrument_type,
    orderType: input.orderType,
    quantity: input.quantity,
    estimatedPrice,
    triggerPrice: input.triggerPrice,
  });

  const order = insertOrderRow({
    userId,
    tradingsymbol: instrument.tradingsymbol,
    exchange: instrument.exchange,
    instrumentToken: input.instrumentToken,
    transactionType: input.transactionType,
    orderType: input.orderType,
    product: input.product,
    quantity: input.quantity,
    price: input.orderType === "SL-M" ? null : input.price!,
    triggerPrice: input.triggerPrice ?? null,
    bracketStoploss: input.bracketStoploss ?? null,
    bracketTarget: input.bracketTarget ?? null,
  });

  // In case a plain LIMIT is already crossable against the last known price (SL/SL-M can't
  // be, since the direction check above guarantees the trigger hasn't already passed).
  // tryMatchOrder itself leaves it waiting if the market is closed.
  const ltp = getCachedLtp(input.instrumentToken);
  if (ltp !== undefined) {
    await tryMatchOrder(order, ltp);
  }

  return order;
}

async function tryMatchOrder(order: OrderRow, ltp: number) {
  if (order.status !== "OPEN") return;

  // Re-check against the DB: a bracket sibling processed earlier in the same tick batch may
  // have just cancelled this order, and the in-memory snapshot passed in wouldn't reflect it.
  const fresh = db.prepare("SELECT status, quantity FROM orders WHERE id = ?").get(order.id) as
    | { status: string; quantity: number }
    | undefined;
  if (!fresh || fresh.status !== "OPEN") return;
  // A partial exit may have trimmed this stoploss/target since the snapshot was taken.
  order = { ...order, quantity: fresh.quantity };

  // Resting orders only fill while the exchange is open, and never on a contract that has
  // reached its expiry cut-off (the expiry job cancels those).
  if (!isMarketOpen(order.exchange)) return;
  const instrument = getInstrumentByToken(order.instrument_token) as { expiry: string | null } | undefined;
  if (expiryState(instrument?.expiry, order.exchange) !== "live") return;

  if (order.order_type === "LIMIT") {
    if (order.price === null) return;
    const crosses = order.transaction_type === "BUY" ? ltp <= order.price : ltp >= order.price;
    if (crosses) await fillOrder(order, order.price);
    return;
  }

  if (order.order_type === "SL-M") {
    if (order.trigger_price === null) return;
    const triggered = order.transaction_type === "BUY" ? ltp >= order.trigger_price : ltp <= order.trigger_price;
    if (triggered) await fillOrder(order, ltp);
    return;
  }

  if (order.order_type === "SL") {
    if (order.trigger_price === null || order.price === null) return;
    const limitPrice = order.price;
    if (!order.triggered) {
      const crossedTrigger =
        order.transaction_type === "BUY" ? ltp >= order.trigger_price : ltp <= order.trigger_price;
      if (!crossedTrigger) return;
      markOrder(order.id, { triggered: 1 });
    }
    // Once triggered, an SL order behaves exactly like a resting limit order at `price`.
    const crossesLimit = order.transaction_type === "BUY" ? ltp <= limitPrice : ltp >= limitPrice;
    if (crossesLimit) await fillOrder(order, limitPrice);
  }
}

tickerEvents.on("ticks", async (ticks: Tick[]) => {
  for (const tick of ticks) {
    const openOrders = db
      .prepare(
        "SELECT * FROM orders WHERE status = 'OPEN' AND order_type IN ('LIMIT','SL','SL-M') AND instrument_token = ?"
      )
      .all(tick.instrument_token) as OrderRow[];

    for (const order of openOrders) {
      await tryMatchOrder(order, tick.last_price);
    }
  }

  await enforceRiskLimits();
});

/**
 * RMS auto square-off, like a real broker's risk desk: once running F&O losses have eaten
 * all free cash (available balance ≤ 0), open F&O positions are closed at market — most
 * recently opened first, one at a time, until the balance is positive again — before the loss
 * can run past the margin still blocked for them. Releasing that margin is what keeps the
 * account from going negative.
 */
const squaringOffUsers = new Set<number>();

async function enforceRiskLimits() {
  const users = db
    .prepare(
      `SELECT DISTINCT p.user_id FROM positions p
       JOIN instruments i ON i.instrument_token = p.instrument_token
       WHERE p.quantity != 0 AND i.instrument_type IN ('FUT','CE','PE')`
    )
    .all() as { user_id: number }[];

  for (const { user_id: userId } of users) {
    if (squaringOffUsers.has(userId)) continue;
    const funds = getFunds(userId);
    if (!funds || funds.available_balance > 0) continue;

    squaringOffUsers.add(userId);
    try {
      // Newest position first: exit the most recently opened one, re-check funds, and stop
      // as soon as the account is back above zero so older positions are left untouched.
      const positions = db
        .prepare(
          `SELECT p.instrument_token, p.product, p.quantity, p.tradingsymbol, p.exchange, i.expiry FROM positions p
           JOIN instruments i ON i.instrument_token = p.instrument_token
           WHERE p.user_id = ? AND p.quantity != 0 AND i.instrument_type IN ('FUT','CE','PE')
           ORDER BY p.opened_at DESC, p.id DESC`
        )
        .all(userId) as {
        instrument_token: number;
        product: "MIS" | "NRML";
        quantity: number;
        tradingsymbol: string;
        exchange: string;
        expiry: string | null;
      }[];

      for (const pos of positions) {
        const current = getFunds(userId);
        if (current && current.available_balance > 0) break;
        // Square-off is a market order, so it waits for this exchange to open; contracts at
        // their expiry cut-off are closed by the expiry job instead.
        if (!isMarketOpen(pos.exchange)) continue;
        if (expiryState(pos.expiry, pos.exchange) !== "live") continue;

        console.warn(
          `[rms] user ${userId}: available ₹${(current?.available_balance ?? 0).toFixed(2)} ≤ 0, auto squaring off ${pos.tradingsymbol} (${pos.product})`
        );

        // Cancel this position's pending orders (e.g. its bracket SL/target legs) so they
        // can't fire against a position that no longer exists and reopen exposure.
        const pending = db
          .prepare(
            "SELECT id FROM orders WHERE user_id = ? AND status = 'OPEN' AND instrument_token = ? AND product = ?"
          )
          .all(userId, pos.instrument_token, pos.product) as { id: number }[];
        for (const { id } of pending) {
          try {
            cancelOrder(id, userId);
          } catch {
            // Already cancelled as a bracket sibling earlier in this loop.
          }
        }

        try {
          await placeOrder({
            userId,
            instrumentToken: pos.instrument_token,
            transactionType: pos.quantity > 0 ? "SELL" : "BUY",
            orderType: "MARKET",
            product: pos.product,
            quantity: Math.abs(pos.quantity),
          });
        } catch (err) {
          console.error(`[rms] failed to square off ${pos.tradingsymbol}`, err);
        }
      }
    } finally {
      squaringOffUsers.delete(userId);
    }
  }
}

export function cancelOrder(orderId: number, userId: number = config.defaultUserId): OrderRow {
  const order = db
    .prepare("SELECT * FROM orders WHERE id = ? AND user_id = ?")
    .get(orderId, userId) as OrderRow | undefined;

  if (!order) throw new OrderValidationError("Order not found");
  if (order.status !== "OPEN") throw new OrderValidationError("Only open orders can be cancelled");

  // Cancelling one of a stoploss/target pair leaves the other in place — the position is
  // still open, so it may still want the remaining protection.
  markOrder(orderId, { status: "CANCELLED" });
  return db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId) as OrderRow;
}

/** Cancels every open order on one instrument for a user (all products), with a reason. */
export function cancelOpenOrdersForInstrument(userId: number, instrumentToken: number, reason: string) {
  db.prepare(
    `UPDATE orders SET status = 'CANCELLED', reject_reason = ?, updated_at = datetime('now')
     WHERE user_id = ? AND instrument_token = ? AND status = 'OPEN'`
  ).run(reason, userId, instrumentToken);
}

/**
 * A market order the system places on the user's behalf at a known price — the expiry
 * auto-exit and final settlement. Bypasses placeOrder's checks on purpose: these run exactly
 * when ordinary trading is blocked (past the expiry cut-off, or after the contract expired).
 */
export async function executeSystemOrder(params: {
  userId: number;
  instrumentToken: number;
  product: "MIS" | "CNC" | "NRML";
  transactionType: "BUY" | "SELL";
  quantity: number;
  price: number;
  remarks: string;
}): Promise<OrderRow> {
  const instrument = getInstrumentByToken(params.instrumentToken) as
    | { tradingsymbol: string; exchange: string }
    | undefined;
  if (!instrument) throw new OrderValidationError("Unknown instrument");

  const order = insertOrderRow({
    userId: params.userId,
    tradingsymbol: instrument.tradingsymbol,
    exchange: instrument.exchange,
    instrumentToken: params.instrumentToken,
    transactionType: params.transactionType,
    orderType: "MARKET",
    product: params.product,
    quantity: params.quantity,
    price: null,
    remarks: params.remarks,
  });
  await fillOrder(order, params.price, params.remarks);
  return db.prepare("SELECT * FROM orders WHERE id = ?").get(order.id) as OrderRow;
}

/**
 * Sets, changes or removes the stoploss and target on an open position (Positions tab).
 * Each is a single exit order sized to the whole position: stoploss as SL-M at the trigger,
 * target as a LIMIT. Passing null for one removes it. Any existing stoploss/target orders on
 * the position (including bracket legs) are replaced, so the position has at most one of each.
 */
export async function setPositionExits(params: {
  userId?: number;
  instrumentToken: number;
  product: "MIS" | "CNC" | "NRML";
  stoploss: number | null;
  target: number | null;
}) {
  const userId = params.userId ?? config.defaultUserId;
  const { instrumentToken, product, stoploss, target } = params;

  const qty = getPositionQuantity(instrumentToken, product, userId);
  if (qty === 0) throw new OrderValidationError("No open position to protect");

  const instrument = getInstrumentByToken(instrumentToken) as
    | { tradingsymbol: string; exchange: string; expiry: string | null }
    | undefined;
  if (!instrument) throw new OrderValidationError("Unknown instrument");
  if (expiryState(instrument.expiry, instrument.exchange) !== "live") {
    throw new OrderValidationError(`${instrument.tradingsymbol} has reached its expiry cut-off`);
  }

  const isLong = qty > 0;
  const exitSide: "BUY" | "SELL" = isLong ? "SELL" : "BUY";
  if (stoploss !== null || target !== null) {
    const ltp = await resolveLtp(instrumentToken, instrument.exchange, instrument.tradingsymbol);
    if (stoploss !== null) {
      if (!(stoploss > 0)) throw new OrderValidationError("Stoploss price must be greater than zero");
      if (isLong && stoploss >= ltp)
        throw new OrderValidationError(`Stoploss must be below the current price (₹${ltp.toFixed(2)}) for a buy position`);
      if (!isLong && stoploss <= ltp)
        throw new OrderValidationError(`Stoploss must be above the current price (₹${ltp.toFixed(2)}) for a sell position`);
    }
    if (target !== null) {
      if (!(target > 0)) throw new OrderValidationError("Target price must be greater than zero");
      if (isLong && target <= ltp)
        throw new OrderValidationError(`Target must be above the current price (₹${ltp.toFixed(2)}) for a buy position`);
      if (!isLong && target >= ltp)
        throw new OrderValidationError(`Target must be below the current price (₹${ltp.toFixed(2)}) for a sell position`);
    }
  }

  const applyRole = (role: "SL" | "TARGET", value: number | null) => {
    const existing = db
      .prepare(
        `SELECT * FROM orders WHERE user_id = ? AND instrument_token = ? AND product = ?
         AND status = 'OPEN' AND bracket_role = ?`
      )
      .all(userId, instrumentToken, product, role) as OrderRow[];

    if (value === null) {
      for (const o of existing) {
        markOrder(o.id, { status: "CANCELLED", reject_reason: `${role === "SL" ? "Stoploss" : "Target"} removed` });
      }
      return;
    }

    const priceFields =
      role === "SL"
        ? { order_type: "SL-M" as const, trigger_price: value, price: null }
        : { order_type: "LIMIT" as const, trigger_price: null, price: value };

    if (existing.length === 1 && existing[0].position_exit === 1) {
      markOrder(existing[0].id, { ...priceFields, quantity: Math.abs(qty), transaction_type: exitSide, triggered: 0 });
      return;
    }
    for (const o of existing) {
      markOrder(o.id, { status: "CANCELLED", reject_reason: "Replaced by the position's new stoploss/target" });
    }
    insertOrderRow({
      userId,
      tradingsymbol: instrument.tradingsymbol,
      exchange: instrument.exchange,
      instrumentToken,
      transactionType: exitSide,
      orderType: priceFields.order_type,
      product,
      quantity: Math.abs(qty),
      price: priceFields.price,
      triggerPrice: priceFields.trigger_price,
      bracketRole: role,
      positionExit: true,
    });
  };

  db.transaction(() => {
    applyRole("SL", stoploss);
    applyRole("TARGET", target);
  })();

  subscribeTokens([instrumentToken]);
}

export function listOrders(userId: number = config.defaultUserId): OrderRow[] {
  return db
    .prepare(
      `SELECT o.*, i.name, i.instrument_type, i.expiry, i.strike
       FROM orders o
       LEFT JOIN instruments i ON i.instrument_token = o.instrument_token
       WHERE o.user_id = ?
       ORDER BY o.placed_at DESC`
    )
    .all(userId) as OrderRow[];
}

export function listTrades(userId: number = config.defaultUserId) {
  return db
    .prepare("SELECT * FROM trades WHERE user_id = ? ORDER BY executed_at DESC")
    .all(userId);
}

export function listTradeHistory(userId: number = config.defaultUserId, limit = 500) {
  return db
    .prepare(
      `SELECT th.*, i.name, i.instrument_type, i.expiry, i.strike
       FROM trade_history th
       LEFT JOIN instruments i ON i.instrument_token = th.instrument_token
       WHERE th.user_id = ?
       ORDER BY th.executed_at DESC, th.id DESC
       LIMIT ?`
    )
    .all(userId, limit);
}
