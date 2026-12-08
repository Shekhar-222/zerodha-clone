import { Router } from "express";
import { getPositions, getHoldings, getPnlSummary } from "../services/portfolioService";
import { getFunds, getTransactions, resetAccount } from "../services/fundsService";
import { setPositionExits, OrderValidationError } from "../services/ordersService";
import { getTradeMtm, getPositionMtm, MtmUnavailableError } from "../services/mtmService";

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

// Minute-by-minute MTM of one exited trade (id = the exit's trade_history id), for its chart.
portfolioRouter.get("/trades/:id/mtm", async (req, res) => {
  try {
    res.json(await getTradeMtm(Number(req.params.id)));
  } catch (err: any) {
    if (err instanceof MtmUnavailableError) {
      res.status(404).json({ error: err.message });
    } else {
      console.error("[mtm] failed to build trade MTM", err);
      res.status(500).json({ error: "Failed to load the trade's MTM" });
    }
  }
});

// MTM so far of a still-open position (entry up to now), for its live chart.
portfolioRouter.get("/positions/:token/:product/mtm", async (req, res) => {
  try {
    res.json(await getPositionMtm(Number(req.params.token), req.params.product));
  } catch (err: any) {
    if (err instanceof MtmUnavailableError) {
      res.status(404).json({ error: err.message });
    } else {
      console.error("[mtm] failed to build position MTM", err);
      res.status(500).json({ error: "Failed to load the position's MTM" });
    }
  }
});

portfolioRouter.post("/reset", (_req, res) => {
  resetAccount();
  res.json({ ok: true });
});
