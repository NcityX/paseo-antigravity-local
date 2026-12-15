import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { unavailable, windowFromUsedPct, type UsageReport, type UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { probe } from "./internal/process.js";
import { defaultCommand } from "./provider.js";
import { accountEnv, DEFAULT_ACCOUNT, extraAccounts, hostEnv, usageKey, type AgyAccount } from "./accounts.js";

const quotaOutput = z.object({
  status: z.literal("SUCCESS"),
  num_turns: z.literal(0),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(z.object({
        name: z.string().min(1),
        buckets: z.array(z.object({
          id: z.string().min(1),
          name: z.string().min(1),
          remaining_fraction: z.number().min(0).max(1),
          reset_time: z.string().nullish(),
        })),
      })),
    }),
  }),
});

/** agy logs the signed-in Google account when it applies its login; tokens are never logged there. */
export function parseLoginEmail(log: string): string | undefined {
  return /applyAuthResult: email=([^,\s]+@[^,\s]+)/.exec(log)?.[1];
}

export function withAccountDetail(report: UsageReport, email: string | undefined): UsageReport {
  if (report.status !== "available" || !email) return report;
  return { ...report, details: [...(report.details ?? []), { id: "account", label: "Account", value: email }] };
}

export function parseAgyQuota(output: unknown, now = Date.now()): UsageReport {
  const result = quotaOutput.safeParse(output);
  if (!result.success) return { status: "error", error: "agy did not return a structured /quota report." };

  const windows = result.data.command.data.groups.flatMap((group) => group.buckets.map((bucket) => {
    const resetsAt = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
    return windowFromUsedPct({
      id: bucket.id,
      label: `${group.name} · ${bucket.name.replace(/ Remaining$/, "")}`,
      summary: group.name === "Gemini Models",
      utilizationPct: (1 - bucket.remaining_fraction) * 100,
      resetsAt: resetsAt > now ? new Date(resetsAt).toISOString() : null,
    });
  }));
  if (!windows.length) {
    return unavailable({ kind: "no_quota", detail: "agy did not report any account quota windows." });
  }
  return { status: "available", windows };
}

export function createAgyUsageSource(accounts: readonly AgyAccount[] = [DEFAULT_ACCOUNT, ...extraAccounts()]): UsageSourceRegistration {
  const byKey = new Map(accounts.map((account) => [usageKey(account), account]));
  return {
    id: "antigravity-local-quota",
    label: "Google Antigravity",
    icon: "icon.svg",
    input: z.string().refine((key) => byKey.has(key)),
    async discover(scope) {
      if (scope.kind !== "global") return [];
      return accounts.map((account) => ({
        key: usageKey(account),
        ...(account.name ? { label: account.name } : {}),
        harness: "Antigravity CLI",
        input: usageKey(account),
      }));
    },
    async fetch(input) {
      const account = typeof input === "string" ? byKey.get(input) : undefined;
      if (!account) return { status: "error", error: "Unknown Antigravity account." };
      try {
        const cwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-quota-"));
        const log = path.join(cwd, "agy.log");
        try {
          const output = await probe({
            launch: { command: defaultCommand(), args: [], env: accountEnv(account, hostEnv()) },
            args: ["-p", "/quota", "--output-format", "json", "--print-timeout", "12s", "--log-file", log],
            cwd,
            timeoutMs: 15_000,
            env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
          });
          const email = parseLoginEmail(await readFile(log, "utf8").catch(() => ""));
          return withAccountDetail(parseAgyQuota(JSON.parse(output)), email);
        } finally {
          await rm(cwd, { recursive: true, force: true });
        }
      } catch {
        return { status: "error", error: "Could not read Antigravity quota. Check that agy is installed and signed in on the Paseo host." };
      }
    },
  };
}

export const agyUsageSource = createAgyUsageSource([DEFAULT_ACCOUNT]);
