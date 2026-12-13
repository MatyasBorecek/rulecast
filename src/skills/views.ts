// Owner: S9. Contract stub: keep the signatures, replace the bodies. Pure: no node:fs, no node:http.
import { notImplemented } from "./errors.js";
import type { Inventory, ListDoc, ResolveResult, ShowDoc } from "./model.js";

/** Payload of `skills list --json` and `GET /api/inventory`. */
export function listDoc(inv: Inventory, res: ResolveResult): ListDoc {
  void inv;
  void res;
  return notImplemented("listDoc", "S9");
}

/** Payload of `skills show --json` and `GET /api/skills/:id`. Throws like `findEntry`. */
export function showDoc(inv: Inventory, res: ResolveResult, nameOrId: string): ShowDoc {
  void inv;
  void res;
  void nameOrId;
  return notImplemented("showDoc", "S9");
}
