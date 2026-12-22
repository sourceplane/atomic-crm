// The Worker's scheduled-job clock: one SQLite Durable Object (TickerDO,
// exported from the Worker's entry and bound as TICKER) whose alarm runs the
// job on a schedule — instead of a Cron Trigger.
//
// Why: Workers Free allows five Cron Triggers per ACCOUNT, across every Worker
// and every environment. This baseline deploys stage and prod from one
// template, so one trigger cost two of the five every product in the account
// shares. An alarm costs none.
//
// The alarm sets the next alarm BEFORE it runs the job, so a run that throws
// cannot stop the chain. The Worker's fetch starts the chain
// (maybeEnsureTicker): at most once per isolate every ten minutes, after the
// response. The deploy's smoke requests the Worker, so a deploy starts it; an
// alarm survives redeploys.
//
// Typed structurally: the Worker is type-checked without
// @cloudflare/workers-types as a global.

export const TICKER_NAME = "ticker";
export const TICKER_ORIGIN = "https://ticker.internal";
export const ENSURE_PATH = "/ensure";
/** An alarm this far in the past is treated as lost and set again. */
export const STALE_MS = 10 * 60_000;
/** How often one isolate asks the ticker to make sure its alarm is set. */
export const ENSURE_EVERY_MS = 10 * 60_000;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** When the job runs next, strictly after `nowMs`. */
export interface Schedule {
  readonly label: string;
  next(nowMs: number): number;
}

/** Every `n` minutes, on the minute (cron `*\/n * * * *`). */
export function everyMinutes(n: number): Schedule {
  const step = n * MINUTE_MS;
  return { label: `*/${n} * * * *`, next: (nowMs) => Math.floor(nowMs / step) * step + step };
}

/** Daily at 00:00 UTC (cron `0 0 * * *`). */
export const dailyAtMidnightUtc: Schedule = {
  label: "0 0 * * *",
  next: (nowMs) => Math.floor(nowMs / DAY_MS) * DAY_MS + DAY_MS,
};

/** The part of a Durable Object's storage a ticker uses. */
export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}

/** The part of a Durable Object namespace a Worker uses to reach its ticker. */
export interface TickerNamespace {
  idFromName(name: string): unknown;
  get(id: never): { fetch(input: string, init?: RequestInit): Promise<Response> };
}

/** Set the alarm unless a live one is already set. Idempotent. */
export async function ensureAlarm(
  storage: AlarmStorage,
  schedule: Schedule,
  nowMs: number,
): Promise<{ started: boolean; nextRunAt: number; schedule: string }> {
  const current = await storage.getAlarm();
  if (current !== null && current >= nowMs - STALE_MS) {
    return { started: false, nextRunAt: current, schedule: schedule.label };
  }
  const nextRunAt = schedule.next(nowMs);
  await storage.setAlarm(nextRunAt);
  return { started: true, nextRunAt, schedule: schedule.label };
}

/**
 * One alarm: schedule the next run, then run the job. Never rejects — a
 * rejected alarm is retried by the runtime, which would run the job twice —
 * so a failure is logged instead.
 */
export async function tick(
  storage: AlarmStorage,
  schedule: Schedule,
  nowMs: number,
  run: () => Promise<void>,
): Promise<void> {
  await storage.setAlarm(schedule.next(nowMs));
  try {
    await run();
  } catch (error) {
    console.error(`ticker: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The Durable Object's one route: start the clock. */
export async function tickerFetch(storage: AlarmStorage, schedule: Schedule, request: Request): Promise<Response> {
  if (request.method === "POST" && new URL(request.url).pathname === ENSURE_PATH) {
    return Response.json(await ensureAlarm(storage, schedule, Date.now()));
  }
  return new Response("not found", { status: 404 });
}

let lastEnsuredAt = 0;

/** Ask the ticker to make sure its alarm is set, at most once per interval per isolate. */
export function maybeEnsureTicker(
  ns: TickerNamespace | undefined,
  ctx: { waitUntil(promise: Promise<unknown>): void } | undefined,
  nowMs = Date.now(),
): boolean {
  if (!ns || !ctx || nowMs - lastEnsuredAt < ENSURE_EVERY_MS) return false;
  lastEnsuredAt = nowMs;
  ctx.waitUntil(
    ns
      .get(ns.idFromName(TICKER_NAME) as never)
      .fetch(`${TICKER_ORIGIN}${ENSURE_PATH}`, { method: "POST" })
      .then((res) => {
        if (!res.ok) console.warn(`ticker: ensure answered ${res.status}`);
      })
      .catch((error: unknown) => {
        console.warn(`ticker: ensure failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
  );
  return true;
}

/** Test-only: forget the last ensure. */
export function __resetTickerForTest(): void {
  lastEnsuredAt = 0;
}
