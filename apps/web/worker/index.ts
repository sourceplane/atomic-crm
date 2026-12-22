// The CRM's Worker. Its Static Assets are the single-page app Vite builds
// (dist/), served without running this code; what does run here is what
// wrangler.jsonc's `run_worker_first` sends: the six Supabase edge functions
// upstream deploys to the Supabase project, as this Worker's own routes at the
// same /functions/v1/<name> paths (supabase.functions.invoke is pointed at
// this origin, src/components/crm/providers/supabase/supabase.ts), and the
// health check the deploy smoke-tests. Every ten minutes TickerDO's alarm
// (ticker.ts) drains the queue of note attachments to delete (cleanup.ts); a
// Cron Trigger would cost two of the free plan's five per account.
import { handler as deleteNoteAttachments } from "./functions/delete_note_attachments/index";
import { handler as mcp } from "./functions/mcp/index";
import { handler as mergeContacts } from "./functions/merge_contacts/index";
import { handler as postmark } from "./functions/postmark/index";
import { handler as updatePassword } from "./functions/update_password/index";
import { handler as users } from "./functions/users/index";
import { drainNoteAttachmentCleanups } from "./cleanup";
import {
  everyMinutes,
  maybeEnsureTicker,
  tick,
  tickerFetch,
  type AlarmStorage,
  type TickerNamespace,
} from "./ticker";

type Handler = (req: Request) => Response | Promise<Response>;

export interface Env {
  ASSETS: { fetch(req: Request): Promise<Response> };
  HYPERDRIVE?: { connectionString: string };
  SUPABASE_URL?: string;
  SB_PUBLISHABLE_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  /** The clean-up's clock: TickerDO (ticker.ts). Absent in local dev. */
  TICKER?: TickerNamespace;
}

/** How often the note-attachment clean-up runs. */
export const CLEANUP_SCHEDULE = everyMinutes(10);

/** Drain the note-attachment clean-up queue once. */
async function runCleanup(env: Env): Promise<void> {
  if (!env.HYPERDRIVE) return;
  const r = await drainNoteAttachmentCleanups();
  if (r.failed || r.skipped) console.warn("note attachments clean-up", JSON.stringify(r));
}

/** The clean-up's clock: a Durable Object alarm every ten minutes. */
export class TickerDO {
  constructor(
    private readonly state: { storage: AlarmStorage },
    private readonly env: Env,
  ) {}

  fetch(request: Request): Promise<Response> {
    return tickerFetch(this.state.storage, CLEANUP_SCHEDULE, request);
  }

  alarm(): Promise<void> {
    return tick(this.state.storage, CLEANUP_SCHEDULE, Date.now(), () => runCleanup(this.env));
  }
}

export const functions: Record<string, Handler> = {
  delete_note_attachments: deleteNoteAttachments,
  mcp,
  merge_contacts: mergeContacts,
  postmark,
  update_password: updatePassword,
  users,
};

const FUNCTION_PATH = /^\/functions\/v1\/([a-z_]+)(?:\/.*)?$/;

/** The function a path names, or undefined. */
export function functionFor(pathname: string): Handler | undefined {
  const name = FUNCTION_PATH.exec(pathname)?.[1];
  return name && Object.hasOwn(functions, name) ? functions[name] : undefined;
}

/** What the deploy's smoke test reads: the Worker answers, and is wired. */
export function health(env: Env) {
  return {
    ok: true,
    supabase: Boolean(env.SUPABASE_URL && env.SB_PUBLISHABLE_KEY),
    database: Boolean(env.HYPERDRIVE),
    admin: Boolean(env.SUPABASE_SERVICE_ROLE_KEY),
  };
}

export default {
  async fetch(
    req: Request,
    env: Env,
    ctx?: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<Response> {
    maybeEnsureTicker(env.TICKER, ctx);
    const { pathname } = new URL(req.url);
    const fn = functionFor(pathname);
    if (fn) return fn(req);
    if (pathname.startsWith("/functions/")) {
      return Response.json({ status: 404, message: "No such function" }, { status: 404 });
    }
    if (pathname === "/api/health") return Response.json(health(env));
    return env.ASSETS.fetch(req);
  },

  // Kept so a Cron Trigger added on a paid account runs the same clean-up.
  async scheduled(
    _controller: unknown,
    env: Env,
    ctx: { waitUntil(promise: Promise<unknown>): void },
  ): Promise<void> {
    if (!env.HYPERDRIVE) return;
    ctx.waitUntil(runCleanup(env));
  },
};
