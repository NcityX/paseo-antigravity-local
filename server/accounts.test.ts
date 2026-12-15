import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { accountEnv, DEFAULT_ACCOUNT, extraAccounts, providerId, usageKey } from "./accounts.js";
import { createAgyAcpProvider } from "./agy-acp-provider.js";
import { createAgyUsageSource } from "./usage.js";

let home: string | undefined;
afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true });
  home = undefined;
});

it("finds only prepared extra account homes", async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "agy-accounts-"));
  await mkdir(path.join(home, ".agy-accounts", "work", ".gemini", "antigravity-cli"), { recursive: true });
  await mkdir(path.join(home, ".agy-accounts", "empty"), { recursive: true });
  await mkdir(path.join(home, ".agy-accounts", "Bad_Name", ".gemini", "antigravity-cli"), { recursive: true });
  const accounts = extraAccounts(home);
  expect(accounts).toEqual([{ name: "work", dir: path.join(home, ".agy-accounts", "work") }]);
  expect(extraAccounts(path.join(home, "missing"))).toEqual([]);
});

it("runs an extra account under its own HOME and leaves the default untouched", () => {
  const env = { HOME: "/home/me", PATH: "/bin" };
  expect(accountEnv(DEFAULT_ACCOUNT, env, "/home/me")).toEqual(env);
  expect(accountEnv({ name: "work", dir: "/home/me/.agy-accounts/work" }, env, "/home/me")).toEqual({
    HOME: "/home/me/.agy-accounts/work",
    PATH: "/bin",
    AGY_REAL_HOME: "/home/me",
    ZDOTDIR: "/home/me/.agy-accounts/work/.agy-shell",
  });
});

it("gives each account a distinct provider ID and usage key", async () => {
  const extra = { name: "work", dir: "/x/work" };
  expect([providerId(DEFAULT_ACCOUNT), providerId(extra)]).toEqual(["antigravity-local-agy", "antigravity-local-agy-work"]);
  expect(createAgyAcpProvider("agy", extra).id).toBe("antigravity-local-agy-work");
  const source = createAgyUsageSource([DEFAULT_ACCOUNT, extra]);
  expect(await source.discover({ kind: "global" })).toEqual([
    { key: usageKey(DEFAULT_ACCOUNT), harness: "Antigravity CLI", input: "local-agy" },
    { key: "local-agy-work", label: "work", harness: "Antigravity CLI", input: "local-agy-work" },
  ]);
  expect(source.input.safeParse("local-agy-other").success).toBe(false);
  await expect(source.fetch("local-agy-other")).resolves.toMatchObject({ status: "error" });
});
