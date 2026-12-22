import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ENSURE_EVERY_MS,
  STALE_MS,
  TICKER_ORIGIN,
  __resetTickerForTest,
  dailyAtMidnightUtc,
  ensureAlarm,
  everyMinutes,
  maybeEnsureTicker,
  tick,
  tickerFetch,
  type TickerNamespace,
} from "@worker/ticker";

// TickerDO is the Worker's clock: a Durable Object alarm, no Cron Trigger.
const T0 = Date.parse("2026-12-22T10:17:30Z");

function storage(alarm: number | null = null) {
  const alarms: number[] = [];
  let current = alarm;
  return {
    alarms,
    getAlarm: async () => current,
    setAlarm: async (t: number) => {
      current = t;
      alarms.push(t);
    },
  };
}

describe("schedules", () => {
  it("everyMinutes(10) runs on the next ten-minute boundary", () => {
    expect(everyMinutes(10).next(T0)).toBe(Date.parse("2026-12-22T10:20:00Z"));
    expect(everyMinutes(10).next(Date.parse("2026-12-22T10:20:00Z"))).toBe(Date.parse("2026-12-22T10:30:00Z"));
    expect(everyMinutes(10).label).toBe("*/10 * * * *");
  });

  it("dailyAtMidnightUtc runs at the next 00:00 UTC", () => {
    expect(dailyAtMidnightUtc.next(T0)).toBe(Date.parse("2026-12-23T00:00:00Z"));
    expect(dailyAtMidnightUtc.next(Date.parse("2026-12-23T00:00:00Z"))).toBe(Date.parse("2026-12-24T00:00:00Z"));
    expect(dailyAtMidnightUtc.label).toBe("0 0 * * *");
  });
});

describe("ensureAlarm", () => {
  it("sets the alarm when none is set, and only once", async () => {
    const s = storage();
    expect((await ensureAlarm(s, everyMinutes(10), T0)).started).toBe(true);
    expect((await ensureAlarm(s, everyMinutes(10), T0 + 1_000)).started).toBe(false);
    expect(s.alarms).toEqual([everyMinutes(10).next(T0)]);
  });

  it("replaces an alarm long past (a lost chain) but leaves one that is merely due", async () => {
    expect((await ensureAlarm(storage(T0 - STALE_MS - 1), dailyAtMidnightUtc, T0)).started).toBe(true);
    expect((await ensureAlarm(storage(T0 - 5_000), dailyAtMidnightUtc, T0)).started).toBe(false);
  });
});

describe("tick", () => {
  it("sets the next alarm before running the job", async () => {
    const s = storage();
    let alarmsWhenRun = -1;
    await tick(s, everyMinutes(10), T0, async () => {
      alarmsWhenRun = s.alarms.length;
    });
    expect(alarmsWhenRun).toBe(1);
  });

  it("a failing job neither rejects nor stops the chain", async () => {
    const s = storage();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(tick(s, everyMinutes(10), T0, async () => Promise.reject(new Error("boom")))).resolves.toBeUndefined();
    expect(s.alarms).toHaveLength(1);
    expect(error).toHaveBeenCalledWith("ticker: boom");
    error.mockRestore();
  });
});

describe("tickerFetch", () => {
  it("answers ensure, and nothing else", async () => {
    const s = storage();
    expect((await tickerFetch(s, everyMinutes(10), new Request(`${TICKER_ORIGIN}/ensure`, { method: "POST" }))).status).toBe(200);
    expect((await tickerFetch(s, everyMinutes(10), new Request(`${TICKER_ORIGIN}/ensure`))).status).toBe(404);
  });
});

describe("maybeEnsureTicker", () => {
  beforeEach(() => __resetTickerForTest());

  it("asks the ticker once per interval per isolate, after the response", async () => {
    const calls: string[] = [];
    const ns: TickerNamespace = {
      idFromName: (n) => n,
      get: () => ({
        fetch: async (input) => {
          calls.push(input);
          return new Response("{}");
        },
      }),
    };
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    expect(maybeEnsureTicker(ns, ctx, T0)).toBe(true);
    expect(maybeEnsureTicker(ns, ctx, T0 + ENSURE_EVERY_MS - 1)).toBe(false);
    expect(maybeEnsureTicker(ns, ctx, T0 + ENSURE_EVERY_MS)).toBe(true);
    await Promise.all(pending);
    expect(calls).toEqual([`${TICKER_ORIGIN}/ensure`, `${TICKER_ORIGIN}/ensure`]);
  });

  it("does nothing without a TICKER binding or an execution context", () => {
    expect(maybeEnsureTicker(undefined, { waitUntil: () => {} }, T0)).toBe(false);
    expect(maybeEnsureTicker({ idFromName: (n) => n, get: () => ({ fetch: async () => new Response() }) }, undefined, T0)).toBe(false);
  });
});
