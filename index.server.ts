import { acpSettings } from "./settings.js";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAgyAcpProvider } from "./server/agy-acp-provider.js";
import { createAgyUsageSource } from "./server/usage.js";
import { DEFAULT_ACCOUNT, extraAccounts } from "./server/accounts.js";
import { defaultCommand } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(acpSettings);
  const readFlags = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error("Invalid Antigravity ACP settings.");
    return state.values;
  };
  const accounts = [DEFAULT_ACCOUNT, ...extraAccounts()];
  for (const account of accounts) server.registerProvider(createAgyAcpProvider(defaultCommand(), account, readFlags));
  const usage = createAgyUsageSource(accounts);
  server.registerUsageSource(usage);
  return usage.start();
}
