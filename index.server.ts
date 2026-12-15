import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAgyAcpProvider } from "./server/agy-acp-provider.js";
import { createAgyUsageSource } from "./server/usage.js";
import { DEFAULT_ACCOUNT, extraAccounts } from "./server/accounts.js";
import { defaultCommand } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  const accounts = [DEFAULT_ACCOUNT, ...extraAccounts()];
  for (const account of accounts) server.registerProvider(createAgyAcpProvider(defaultCommand(), account));
  server.registerUsageSource(createAgyUsageSource(accounts));
  return () => {};
}
