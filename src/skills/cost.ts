// Owner: S9. Contract stub: keep the signature, replace the body. Pure: no node:fs, no node:http.
import { notImplemented } from "./errors.js";
import type { BudgetSettings, CostReport, Inventory, ResolveResult } from "./model.js";

/** Listing cost per visible skill against the budget. Chars are primary; tokens are ceil(chars / 4) estimates. */
export function cost(inv: Inventory, res: ResolveResult, contextTokens: number, budget: BudgetSettings): CostReport {
  void inv;
  void res;
  void contextTokens;
  void budget;
  return notImplemented("cost", "S9");
}
