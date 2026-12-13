// Owner: S12. Contract stub: keep the signatures, replace the body. Pure-ish router: no node:fs, no node:http.
// Rules (design §17.12): no API parameter is a filesystem path (repos are `repo=<RepoRef.id>`); plans are single
// use, 5 minutes, at most 20, bound to the session.
import { notImplemented } from "../skills/errors.js";
import type { DiscoverOptions, ErrDoc, OkDoc, SkillsEnv } from "../skills/model.js";

export interface UiDeps {
  env: SkillsEnv;
  discoverOpts: DiscoverOptions;
  /** Session token, checked against the `X-Rulecast-Token` header by the server. */
  token: string;
}

export interface ApiRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: unknown;
}

/**
 * Routes (design §17.12): GET /api/repos, /api/inventory, /api/skills/<id>, /api/skills/<id>/skill-md, /api/doctor,
 * /api/cost, /api/usage, /api/runs; POST /api/plan, /api/apply, /api/shutdown. `POST /api/session` and static files
 * are handled by `server.ts`. `body` is a string only for `skill-md` (text/plain, truncated to 256 KiB).
 */
export interface ApiResponse {
  status: number;
  body: OkDoc<unknown> | ErrDoc<unknown> | string;
}

export function createApi(deps: UiDeps): (req: ApiRequest) => Promise<ApiResponse> {
  void deps;
  return notImplemented("createApi", "S12");
}
