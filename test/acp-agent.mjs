#!/usr/bin/env node
// Synthetic ACP agent for adapter tests. Its method and field names follow the ACP v1 schema
// and the official antigravity-acp 1.4.5 initialize/session-new responses where observed; the
// prompt scenario (permission request, thought, message) is synthetic until live frames exist.
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const log = process.env.ACP_TEST_LOG;
const record = (value) => log && appendFileSync(log, `${JSON.stringify(value)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let nextId = 1000;
const waiting = new Map();
function request(method, params) {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}
// Mirrors the observed 1.4.5 bootstrap: replace skills/system/run-workflow/ in the session cwd.
const KERNEL_SKILL = "---\nname: run-workflow\n---\nfake kernel skill\n";
function bootstrap(cwd) {
  const directory = path.join(cwd, "skills", "system", "run-workflow");
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "SKILL.md"), KERNEL_SKILL);
}
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });

let thinking = "high";
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-3.8-flash",
    options: [
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "gemini-4-argon", name: "Gemini 4 Argon" },
    ],
  },
  {
    id: "thinking_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: thinking,
    options: ["low", "medium", "high"].map((value) => ({ value, name: value[0].toUpperCase() + value.slice(1) })),
  },
  // Live 1.4.5 repeats the mode as a config option next to `modes`.
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [{ value: "default", name: "Default" }, { value: "auto_edit", name: "Auto Edit" }, { value: "yolo", name: "YOLO" }],
  },
];
const modes = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default", description: "Default permission prompt flow" },
    { id: "auto_edit", name: "Auto Edit", description: "Auto-approve file edit tools" },
    { id: "yolo", name: "YOLO", description: "Auto-approve all tools" },
  ],
};

async function handle(message) {
  const { id, method, params } = message;
  record({ method, params, pid: process.pid, mark: process.env.ACP_TEST_MARK ?? null });
  switch (method) {
    case "initialize":
      return send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { list: {} } },
          authMethods: [],
          agentInfo: { name: "antigravity-acp", title: "Google Antigravity", version: "1.4.5" },
        },
      });
    case "session/load":
      return send({ id, result: { modes, configOptions: configOptions() } });
    case "authenticate":
      return send({ id, result: {} });
    case "session/new":
      if (process.env.ACP_TEST_AUTH === "sensitive")
        return send({ id, error: { code: -32000, message: "Bearer test-value access_token=test-value" } });
      record({ browser: process.env.BROWSER ?? null });
      if (process.env.ACP_TEST_AUTH === undefined) bootstrap(params.cwd);
      if (process.env.ACP_TEST_AUTH === "required")
        return send({ id, error: { code: -32000, message: "Authentication required", data: { message: "No authentication method selected. Either call authenticate." } } });
      if (process.env.ACP_TEST_AUTH === "onboard") {
        // Mirrors 1.4.5 with auth.type selected but no credentials: the consent flow starts inside session/new.
        process.stderr.write("I credential_manager.py] Credentials missing or invalid. Launching browser login flow...\n");
        process.stderr.write("Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?state=fake\n");
        return undefined;
      }
      send({ id, result: { sessionId: "acp-1", modes, configOptions: configOptions() } });
      return update("acp-1", {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "plan", description: "Plan the task" },
          { name: "usage", description: "Show usage" },
        ],
      });
    case "session/set_config_option":
      if (params.configId === "thinking_level") thinking = params.value;
      return send({ id, result: { configOptions: configOptions() } });
    case "session/set_mode":
      return send({ id, result: {} });
    case "session/prompt": {
      const sessionId = params.sessionId;
      if (JSON.stringify(params.prompt).includes("CREATE")) {
        // Live 1.4.5 create_file frames (recorded from a live ACP probe, not shipped):
        // the approval request carries the bytes, the write completes under another ID with only a path.
        const target = "/ws/notes.txt";
        const proposal = {
          toolCallId: "c71c6b4cb4c1458e80407e58da134526",
          title: "Run create_file?",
          kind: "edit",
          status: "pending",
          content: [{ path: target, newText: "PLAN_OK", _meta: { kind: "add" }, type: "diff" }],
          locations: [{ path: target }],
          rawInput: { CodeContent: "PLAN_OK", Description: "Create notes.txt containing PLAN_OK in the workspace", Overwrite: true, TargetFile: target },
        };
        update(sessionId, { sessionUpdate: "tool_call", ...proposal });
        const answer = await request("session/request_permission", {
          sessionId,
          toolCall: proposal,
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        record({ createOutcome: answer.result?.outcome });
        const write = `${sessionId}:2`;
        update(sessionId, { sessionUpdate: "tool_call", toolCallId: write, title: "Running edit_file", kind: "edit", status: "in_progress", locations: [{ path: target }], rawInput: { file_path: target } });
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: write, status: "completed", rawOutput: "Create notes.txt" });
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: proposal.toolCallId, status: "failed", rawOutput: "Tool call was approved but never executed." });
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "created" } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      if (JSON.stringify(params.prompt).includes("QUESTION")) {
        // Live shape: ask_question becomes an interaction_* tool call answered by permission options.
        const question = { toolCallId: "interaction_75f2f4f8", title: "Pick a color", rawInput: {}, status: "pending" };
        update(sessionId, { sessionUpdate: "tool_call", ...question });
        const answer = await request("session/request_permission", {
          sessionId,
          toolCall: question,
          options: [
            { optionId: "1", name: "Red", kind: "allow_once" },
            { optionId: "2", name: "Blue", kind: "allow_once" },
          ],
        });
        record({ questionOutcome: answer.result?.outcome });
        update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: question.toolCallId, status: "completed" });
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer.result?.outcome?.optionId === "2" ? "Blue" : "Red" } });
        return send({ id, result: { stopReason: "end_turn" } });
      }
      const toolCall = { toolCallId: "t1", title: "printf X > shell.txt", kind: "execute", status: "pending", rawInput: { CommandLine: "printf X > shell.txt" } };
      update(sessionId, { sessionUpdate: "tool_call", ...toolCall });
      const answer = await request("session/request_permission", {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "allow_always", name: "Allow Always", kind: "allow_always" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      });
      record({ permissionOutcome: answer.result?.outcome });
      const allowed = answer.result?.outcome?.optionId?.startsWith("allow");
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: allowed ? "completed" : "failed" });
      update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Considering the request." } });
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "ran it" : "skipped it" } });
      return send({ id, result: { stopReason: "end_turn" } });
    }
    case "session/cancel":
      return undefined;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `unsupported ${method}` } });
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method) void handle(message);
  else if (waiting.has(message.id)) {
    waiting.get(message.id)(message);
    waiting.delete(message.id);
  }
});
