// Fake agy for adapter tests. Frame shapes follow the live agy 1.4.12 captures in
// test/fixtures/live-1.4.12; scenarios are synthetic and selected by keywords in the prompt.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const log = process.env.AGY_TEST_LOG;
function record(value) {
  if (log) appendFileSync(log, `${JSON.stringify(value)}\n`);
}
record({ args, pid: process.pid, env: process.env.AGY_SESSION_VALUE });

const MODELS = [
  ["gemini-4-argon-medium", "Gemini 4 Argon (Medium)"],
  ["gemini-4-argon-high", "Gemini 4 Argon (High)"],
  ["gemini-4-argon-low", "Gemini 4 Argon (Low)"],
  ["gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"],
  ["gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"],
  ["gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"],
  ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"],
];
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
function printJson(payload, code = 0) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(code);
}

if (args.includes("--version")) {
  process.stdout.write(`${process.env.AGY_TEST_VERSION || "1.4.12"}\n`);
  process.exit(0);
}
if (args.includes("models")) {
  process.stdout.write(`${MODELS.map((row) => row.join("\t")).join("\n")}\n`);
  process.exit(0);
}
if (args.includes("-p")) {
  const command = value("-p");
  const model = value("--model");
  if (command === "/effort") {
    if (process.env.AGY_TEST_EFFORT_PROBE === "fail") process.exit(1);
    const family = MODELS.some(([slug]) => slug.startsWith(`${model}-`));
    printJson({
      status: "SUCCESS",
      response: "medium\n",
      command: {
        name: "effort",
        data: family
          ? { adjustable: true, current: "medium", available: ["low", "medium", "high"] }
          : { adjustable: false },
      },
    });
  }
  if (command === "/usage")
    printJson({ status: "SUCCESS", response: "Gemini Models\tWeekly Limit Remaining\t99%\n" });
  if (command === "/permissions")
    printJson({ status: "SUCCESS", response: `settings\t${value("--settings") ?? "none"}\n` });
  printJson({ status: "ERROR", error: `unknown command ${command}` }, 1);
}

const conversationId = value("--conversation") || "9d33f8bf-c34e-49da-8c22-1b214eda65d3";
const permissionMode =
  process.env.AGY_TEST_PERMISSION_MODE ||
  (args.includes("--dangerously-skip-permissions") ? "always-proceed" : "request-review");
function emit(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}
function step(index, fields) {
  emit({
    event: "step_update",
    step_update: { conversation_id: conversationId, step_index: index, state: "DONE", ...fields },
  });
}
function result(fields = {}) {
  emit({
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "SUCCESS",
      response: "ok",
      duration_seconds: 1,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 12 },
      ...fields,
    },
  });
}
function reply(index, text) {
  step(index, {
    step_type: "agent_response",
    text_delta: text,
    usage: { input_tokens: 10, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 1, total_tokens: 12 },
  });
}

if (process.env.AGY_TEST_STARTUP === "model-error") {
  emit({
    event: "result",
    result: {
      conversation_id: "",
      status: "ERROR",
      error: `invalid model selection (--model "${value("--model")}" --effort "${value("--effort") ?? ""}")`,
    },
  });
  process.exit(1);
}

emit({
  event: "init",
  conversation_id: conversationId,
  init: {
    model: process.env.AGY_TEST_INIT_MODEL || value("--model") || "gemini-4-argon-medium",
    cwd: process.cwd(),
    tools: ["read_file", "write_file", "run_command", "ask_question"],
    permission_mode: permissionMode,
  },
});

let hanging = false;
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const input = JSON.parse(line);
  record({ input });
  const text = input.message.content;
  step(0, { step_type: "user_input" });
  if (text.includes("DENY_RULE")) {
    step(1, {
      step_type: "tool",
      state: "ERROR",
      tool_name: "write_file",
      tool_info: {
        name: "write_file",
        parameters: { Path: "/ws/out.txt" },
        error: {
          type: "TOOL_ERROR",
          message:
            'permission check failed for write_file "/ws/out.txt": Permission denied for write_file(/ws/out.txt). Matches user-configured deny rule.',
        },
      },
    });
    reply(2, "refused");
    result({ response: "refused" });
  } else if (text.includes("SOFT_DENY")) {
    step(1, {
      step_type: "tool",
      state: "ERROR",
      tool_name: "write_file",
      tool_info: {
        name: "write_file",
        parameters: { Path: "/outside.txt" },
        error: {
          type: "TOOL_ERROR",
          message:
            'permission check failed for write_file "/outside.txt": user denied permission for write_file(/outside.txt)\nDo not attempt to circumvent this denial.',
        },
      },
    });
    // Live `we` order: ACTIVE then DONE for a shell step that never ran.
    for (const state of ["ACTIVE", "DONE"])
      step(2, {
        step_type: "tool",
        state,
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "printf X > shell.txt" } },
      });
    process.stderr.write(
      'jetski: no output produced — a tool required the "write_file" permission that headless mode cannot prompt for, so it was auto-denied.\n',
    );
    result({ response: "", denied_actions: [{ action: "write_file", display_name: "WriteFile" }] });
  } else if (text.includes("SUBAGENTS")) {
    const child = (name) => ({
      type_name: name,
      role: name,
      initial_prompt: `task for ${name}`,
      conversation_id: `${name}-id`,
      log_uri: `file:///logs/${name}.jsonl`,
      workspace_uris: [],
    });
    step(1, { step_type: "subagent", tool_name: "invoke_subagent", subagent_info: { subagents: [child("a"), child("b")] } });
    reply(2, "done");
    result();
  } else if (text.includes("QUESTION")) {
    step(1, { step_type: "tool", tool_name: "ask_question", tool_info: { name: "ask_question", parameters: {} } });
    reply(2, "chose myself");
    result();
  } else if (text.includes("HANG")) {
    hanging = true;
    emit({
      event: "step_update",
      step_update: { conversation_id: conversationId, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "work" },
    });
  } else {
    reply(1, "ok");
    result();
  }
});
process.on("SIGINT", () => {
  record({ signal: "SIGINT" });
  if (hanging)
    result({ status: "ERROR", finished_reason: "interrupted", error: "turn interrupted", response: "work" });
  process.exit(1);
});
process.on("SIGTERM", () => {
  record({ signal: "SIGTERM" });
  process.exit(1);
});
lines.on("close", () => process.exit(0));
