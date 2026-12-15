import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Extra agy logins live in ~/.agy-accounts/<name> (see README, "Extra accounts").
 * agy has no account switch or data-directory option; it keeps its login under $HOME,
 * so an extra account runs agy with HOME=<account dir>. ZDOTDIR points zsh at a
 * .zshenv that restores the real HOME for agent shell commands.
 */
export interface AgyAccount {
  /** Undefined for the default login. */
  name?: string;
  dir?: string;
}

export const DEFAULT_ACCOUNT: AgyAccount = {};

const NAME = /^[a-z0-9]+$/;

export function extraAccounts(home = os.homedir()): AgyAccount[] {
  const root = path.join(home, ".agy-accounts");
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((name) => NAME.test(name) && existsSync(path.join(root, name, ".gemini", "antigravity-cli")))
    .sort()
    .map((name) => ({ name, dir: path.join(root, name) }));
}

export function accountEnv(
  account: AgyAccount,
  env: Readonly<Record<string, string>>,
  home = os.homedir(),
): Record<string, string> {
  if (!account.dir) return { ...env };
  return { ...env, HOME: account.dir, AGY_REAL_HOME: home, ZDOTDIR: path.join(account.dir, ".agy-shell") };
}

export function providerId(account: AgyAccount): string {
  return account.name ? `antigravity-local-agy-${account.name}` : "antigravity-local-agy";
}

export function usageKey(account: AgyAccount): string {
  return account.name ? `local-agy-${account.name}` : "local-agy";
}

export function hostEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
