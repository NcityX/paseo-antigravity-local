import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { unavailable, windowFromUsedPct, type UsageReport, type UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { AntigravityError } from "./internal/wire.js";
import { probe } from "./internal/process.js";
import { defaultCommand } from "./provider.js";
import { accountEnv, DEFAULT_ACCOUNT, extraAccounts, hostEnv, usageKey, type AgyAccount } from "./accounts.js";

const quotaData = z.object({
  groups: z.array(z.object({
    name: z.string().min(1),
    buckets: z.array(z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      remaining_fraction: z.number().min(0).max(1),
      reset_time: z.string().nullish(),
    })),
  })),
});

const quotaOutput = z.object({
  status: z.literal("SUCCESS"),
  num_turns: z.literal(0),
  command: z.object({ name: z.literal("usage"), data: quotaData }),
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

  return quotaReport(result.data.command.data, now);
}

function quotaReport(data: z.infer<typeof quotaData>, now: number): UsageReport {
  const windows = data.groups.flatMap((group) => group.buckets.map((bucket) => {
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

const REFRESH_MS = 60_000;

async function readQuota(account: AgyAccount): Promise<UsageReport> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "paseo-agy-quota-"));
  const options = {
    launch: { command: defaultCommand(), args: [], env: accountEnv(account, hostEnv()) },
    cwd,
    timeoutMs: 15_000,
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
  };
  try {
    let output: string | undefined;
    try {
      output = await probe({ ...options, args: ["usage", "--json"] });
    } catch (error) {
      // Never start a print session for auth failures, timeouts or malformed output.
      const unsupported = /(?:unexpected argument|(?:unknown|unrecognized|unsupported|invalid) (?:sub)?command):?\s+["']?usage["']?(?:\s|$|[.:])/i;
      if (!(error instanceof AntigravityError) || error.code !== "PROBE_ERROR" || !unsupported.test(error.message)) {
        throw error;
      }
    }
    if (output === undefined || /^\s*Usage(?: of agy)?:/i.test(output)) {
      const log = path.join(cwd, "agy.log");
      const legacy = await probe({
        ...options,
        args: ["-p", "/quota", "--output-format", "json", "--print-timeout", "12s", "--log-file", log],
      });
      const email = parseLoginEmail(await readFile(log, "utf8").catch(() => ""));
      return withAccountDetail(parseAgyQuota(JSON.parse(legacy)), email);
    }
    const json = JSON.parse(output);
    const direct = quotaData.safeParse(json);
    return direct.success ? quotaReport(direct.data, Date.now()) : parseAgyQuota(json);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function createAgyUsageSource(
  accounts: readonly AgyAccount[] = [DEFAULT_ACCOUNT, ...extraAccounts()],
): UsageSourceRegistration & { start(): () => void } {
  const byKey = new Map(accounts.map((account) => [usageKey(account), account]));
  const cache = new Map<string, { report: UsageReport; expires: number }>();
  const pending = new Set<string>();

  function refresh(account: AgyAccount) {
    const key = usageKey(account);
    if (pending.has(key) || (cache.get(key)?.expires ?? 0) > Date.now()) return;
    pending.add(key);
    void readQuota(account)
      .catch((): UsageReport => ({
        status: "error", error: "Could not read Antigravity quota. Check that agy is installed and signed in on the Paseo host.",
      }))
      .then(report => {
        cache.set(key, { report, expires: Date.now() + REFRESH_MS });
        pending.delete(key);
      });
  }

  return {
    start() {
      const warm = () => accounts.forEach(refresh);
      warm();
      const timer = setInterval(warm, 15_000);
      timer.unref();
      return () => clearInterval(timer);
    },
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
      refresh(account);
      return cache.get(usageKey(account))?.report ??
        unavailable({ kind: "no_quota", detail: "Refreshing Antigravity quota." });
    },
  };
}

export const agyUsageSource = createAgyUsageSource([DEFAULT_ACCOUNT]);
