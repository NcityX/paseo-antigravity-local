import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { PROVIDER_CAPABILITIES, type ProviderEvent } from "@getpaseo/plugin/server/provider";
import { createAgyAcpProvider, isPermissionBypass, withModelThinking } from "./agy-acp-provider.js";

it("assigns only confirmed thinking choices to each advertised ACP model", () => {
  const catalog = withModelThinking({
    models: [
      { id: "gemini-4-neon", label: "Neon" },
      { id: "gemini-4-argon", label: "Argon" },
      { id: "orchestrator", label: "Orchestrator" },
    ],
    modes: [{ id: "default", label: "Default" }, { id: "auto", label: "Auto" }],
    defaultModel: "gemini-4-neon",
    defaultMode: "auto",
    thinkingOptions: [{ id: "high", label: "High" }, { id: "xhigh", label: "Extra" }],
    defaultThinkingOption: "high",
  }, [
    { slug: "gemini-4-argon-low", label: "Argon (Low)" },
    { slug: "gemini-4-argon-high", label: "Argon (High)" },
    { slug: "cli-only", label: "CLI only" },
  ]);
  expect(catalog.defaultMode).toBe("default");
  expect(catalog.thinkingOptions).toEqual([]);
  expect(catalog.models.map((model) => [model.id, model.thinkingOptions?.map((option) => option.id)])).toEqual([
    ["gemini-4-neon", ["high", "xhigh"]],
    ["gemini-4-argon", ["low", "high"]],
    ["orchestrator", undefined],
  ]);
});

it("blocks permission bypass even if an override injects it", async () => {
  const provider = createAgyAcpProvider();
  const launch = { command: "agy", args: ["acp", "--dangerously-skip-permissions=true"], env: {} };
  await expect(provider.status!({ launch })).resolves.toMatchObject({ available: false });
  await expect(provider.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch })).rejects.toThrow(/Permission bypass/);
  await expect(provider.connect({ versions: [1], capabilities: [] })).rejects.toThrow(/permission requests/);
});

it("recognizes every spelling of the permission bypass flag", async () => {
  for (const arg of ["--dangerously-skip-permissions", "-dangerously-skip-permissions", "--dangerously_skip_permissions=true", "-dangerously_skip_permissions=1"]) {
    expect(isPermissionBypass(arg)).toBe(true);
  }
  for (const arg of ["acp", "--stdio", "--dangerously-skip-permissionsx", "dangerously-skip-permissions"]) {
    expect(isPermissionBypass(arg)).toBe(false);
  }
  const provider = createAgyAcpProvider();
  const launch = { command: "agy", args: ["acp", "-dangerously-skip-permissions"], env: {} };
  await expect(provider.status!({ launch })).resolves.toMatchObject({ available: false });
  await expect(provider.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES, launch })).rejects.toThrow(/Permission bypass/);
});

it.each([false, true])("bridges instructions and delivers a denial (resume %s)", async resume => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "agy-acp-mode-"));
  const log = path.join(cwd, "requests.ndjson");
  const fake = fileURLToPath(new URL("../test/acp-agent.mjs", import.meta.url));
  try {
    const provider = createAgyAcpProvider();
    const connection = await provider.connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
      launch: { command: process.execPath, args: [fake], env: { ACP_TEST_AUTH: "authenticated", ACP_TEST_LOG: log } },
    });
    try {
      const events: ProviderEvent[] = [];
      const off = connection.onEvent((event) => events.push(event));
      await connection.send({
        type: "session.open", requestId: "open", sessionId: "s", history: "skip",
        persistence: resume ? { version: 1, data: { sessionId: "acp-1" } } : undefined,
        config: { cwd, systemPrompt: "Use metric units.", env: {}, settings: { mode: "yolo" }, mcpServers: {}, persist: false },
      });
      await expect.poll(() => events.find((event) => event.type === "session.ready")).toBeTruthy();
      expect((await readFile(log, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line))
        .filter((row) => ["session/set_mode", "session/set_config_option"].includes(row.method))
        .map((row) => [row.method, row.params.modeId]))
        .toEqual([["session/set_mode", "default"]]);
      expect(await readdir(cwd)).toEqual(["requests.ndjson"]);
      await connection.send({
        type: "session.prompt", sessionId: "s",
        prompt: { clientMessageId: "deny", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Run test" }] } },
      });
      const findPermission = () => events.find((event) => event.type === "session.permission");
      await expect.poll(findPermission).toBeTruthy();
      const rows = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      expect(rows.find(row => row.method === "session/prompt").params.prompt.map((part: { text: string }) => part.text).join(" ")).toMatch(/Use metric units[.][\s\S]*Run test/);
      const permission = findPermission();
      if (!permission) throw new Error("No permission request");
      await connection.send({ type: "session.permission", sessionId: "s", permissionId: permission.request.id, response: { behavior: "deny" } });
      await expect.poll(() => readFile(log, "utf8")).toContain('"permissionOutcome":{"outcome":"selected","optionId":"reject_once"}');
      off();
    } finally {
      await connection.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("preserves commands and forwards context once only to its own session", async () => {
  const { systemPromptBridge } = await import("./system-prompt-bridge.js");
  const bridge = systemPromptBridge();
  bridge({
    type: "session.open", requestId: "open", sessionId: "one", history: "skip",
    config: { cwd: "/", env: {}, settings: {}, mcpServers: {}, persist: false, systemPrompt: "Brief replies." },
  });
  const command = {
    type: "session.prompt", sessionId: "one",
    prompt: { clientMessageId: "cmd", delivery: "auto", input: { type: "command", name: "help", arguments: "" } },
  } as const;
  expect(bridge(command)).toBe(command);
  const message = {
    ...command,
    prompt: { ...command.prompt, input: { type: "message" as const, content: [{ type: "text" as const, text: "Hello" }] } },
  };
  const other = { ...message, sessionId: "two" };
  expect(bridge(other)).toBe(other);
  expect(bridge(message)).not.toBe(message);
  expect(bridge(message)).toBe(message);
});
