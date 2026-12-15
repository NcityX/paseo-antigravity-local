import { describe, expect, it } from "vitest";
import { agyUsageSource, parseAgyQuota } from "./usage.js";

describe("Antigravity account quota", () => {
  const now = Date.parse("2026-11-29T10:50:00Z");
  const reply = (groups: unknown[], turns = 0) => ({
    status: "SUCCESS",
    num_turns: turns,
    command: { name: "usage", data: { groups } },
  });
  const groups = [{
    name: "Gemini Models",
    buckets: [
      { id: "weekly", name: "Weekly Limit Remaining", remaining_fraction: 0.48, reset_time: "2026-12-03T13:36:29Z" },
      { id: "five-hour", name: "Five Hour Limit Remaining", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    ],
  }];

  it("maps the real limits and omits an inactive reset", () => {
    const report = parseAgyQuota(reply(groups), now);
    expect(report).toMatchObject({
      status: "available",
      windows: [
        { id: "weekly", label: "Gemini Models · Weekly Limit", remainingPct: 48, resetsAt: "2026-12-03T13:36:29.000Z" },
        { id: "five-hour", label: "Gemini Models · Five Hour Limit", remainingPct: 100, resetsAt: null },
      ],
    });
  });

  it("distinguishes missing limits from a malformed or generated response", () => {
    expect(parseAgyQuota(reply([]))).toMatchObject({ status: "unavailable", problem: { kind: "no_quota" } });
    expect(parseAgyQuota(reply(groups, 1))).toMatchObject({ status: "error" });
    expect(parseAgyQuota({ response: "100%" })).toMatchObject({ status: "error" });
  });

  it("does not attribute the host's account to an agent session", async () => {
    expect(await agyUsageSource.discover({ kind: "global" })).toHaveLength(1);
    expect(await agyUsageSource.discover({ kind: "session", provider: "antigravity-local-agy", env: {} })).toEqual([]);
  });
});

describe("Antigravity login shown with the quota", () => {
  it("reads the account from agy's own log and adds it as a detail", async () => {
    const { parseLoginEmail, withAccountDetail } = await import("./usage.js");
    const log = "I1203 server_oauth.go:221] applyAuthResult: email=someone@example.com, authMethod=consumer, quotaProject=\n";
    expect(parseLoginEmail(log)).toBe("someone@example.com");
    expect(parseLoginEmail("no login here")).toBeUndefined();
    expect(withAccountDetail({ status: "available", windows: [] }, "someone@example.com")).toEqual({
      status: "available", windows: [], details: [{ id: "account", label: "Account", value: "someone@example.com" }],
    });
    expect(withAccountDetail({ status: "error", error: "x" }, "someone@example.com")).toEqual({ status: "error", error: "x" });
  });
});
