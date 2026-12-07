import { Router } from "express";
import { getPositions, getHoldings, getPnlSummary } from "../services/portfolioService";
import { getFunds, getTransactions, resetAccount } from "../services/fundsService";
import { setPositionExits, OrderValidationError } from "../services/ordersService";

export const portfolioRouter = Router();

portfolioRouter.get("/positions", (_req, res) => {
  res.json(getPositions());
});

// Set, change or remove the stoploss/target on an open position. A null (or missing) price
// removes that one.
portfolioRouter.put("/positions/exits", async (req, res) => {
  const { instrument_token, product, stoploss, target } = req.body ?? {};
  const toPrice = (v: unknown) => (v === null || v === undefined || v === "" ? null : Number(v));
  try {
    await setPositionExits({
      instrumentToken: Number(instrument_token),
      product,
      stoploss: toPrice(stoploss),
      target: toPrice(target),
    });
    res.json({ ok: true });
  } catch (err: any) {
    if (err instanceof OrderValidationError) {
      res.status(400).json({ error: err.message });
    } else {
      console.error("[positions] set stoploss/target failed", err);
      res.status(500).json({ error: "Failed to update stoploss/target" });
    }
  }
});

portfolioRouter.get("/holdings", (_req, res) => {
  res.json(getHoldings());
});

portfolioRouter.get("/funds", (_req, res) => {
  res.json(getFunds());
});

portfolioRouter.get("/transactions", (_req, res) => {
  res.json(getTransactions());
});

portfolioRouter.get("/pnl-summary", (_req, res) => {
  res.json(getPnlSummary());
});

portfolioRouter.post("/reset", (_req, res) => {
  resetAccount();
  res.json({ ok: true });
});
