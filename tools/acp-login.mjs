#!/usr/bin/env node
// One-time Google sign-in for the official Antigravity ACP server (agy_acp_server), which keeps
// its own login separate from the agy CLI. The server itself runs the Google consent flow and
// stores its tokens; this script never reads, prints or copies credentials.
//
//   node tools/acp-login.mjs          sign in with "Log in with Google" (oauth-personal)
//   node tools/acp-login.mjs --check  report sign-in state; never shows or waits on a consent flow
//
// The check runs the server with BROWSER=/usr/bin/true and stops it as soon as it begins a login
// flow, so no consent link is shown and nothing waits for one.
//
// Server behaviour (1.4.5, observed): with no auth.type selected, session/new fails with
// "Authentication required" and `authenticate` starts the consent flow. Once
// ~/.gemini/antigravity-acp/settings.json selects auth.type, session/new itself starts the
// consent flow when credentials are missing.
//
// AGY_ACP_SERVER overrides the server path (default ~/.local/opt/agy-acp-server/1.4.5/agy_acp_server.par).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const server =
  process.env.AGY_ACP_SERVER ||
  path.join(os.homedir(), ".local", "opt", "agy-acp-server", "1.4.5", "agy_acp_server.par");
const check = process.argv.includes("--check");
const geminiHome = process.env.GEMINI_HOME || path.join(os.homedir(), ".gemini");
const settingsPath = path.join(geminiHome, "antigravity-acp", "settings.json");
const LOGIN_FLOW = /Launching browser login flow|Open the following link/;
const CONSENT_TIMEOUT_MS = 600_000;

if (!existsSync(server)) {
  console.error(`Antigravity ACP server not found at ${server}`);
  process.exit(2);
}

function selectedAuthType() {
  if (!existsSync(settingsPath)) return null;
  const auth = /auth["']?\s*:\s*\{([^}]*)\}/s.exec(readFileSync(settingsPath, "utf8"))?.[1] ?? "";
  return /["']?type["']?\s*:\s*["']?([a-z-]+)/.exec(auth)?.[1] ?? null;
}

/** Starts one server process. In check mode the browser is disabled and a login flow aborts it. */
function startServer({ quiet }) {
  const cwd = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agy-acp-login-")));
  const env = quiet ? { ...process.env, BROWSER: "/usr/bin/true" } : process.env;
  const child = spawn(server, [], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  let nextId = 0;
  const pending = new Map();
  let onLoginFlow = () => undefined;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && !message.method && pending.has(message.id)) {
        pending.get(message.id).resolve(message);
        pending.delete(message.id);
      } else if (message.method && message.id !== undefined) {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported by the login helper" } })}\n`);
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    for (const raw of String(chunk).split("\n")) {
      const line = raw.trim();
      if (!LOGIN_FLOW.test(line) && !/^https:\/\/accounts\.google\.com\//.test(line)) continue;
      if (quiet) onLoginFlow();
      // Show only the consent link the server prints, never its log or anything else.
      else console.log(line.replace(/^.*?(Open the following link)/, "$1"));
    }
  });
  const exited = new Promise((resolve) => child.on("close", resolve));
  return {
    cwd,
    call(method, params, timeoutMs) {
      const id = ++nextId;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      });
    },
    onLoginFlow(callback) {
      onLoginFlow = callback;
    },
    async stop() {
      child.kill("SIGTERM");
      const forced = setTimeout(() => child.kill("SIGKILL"), 2000);
      await exited;
      clearTimeout(forced);
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

const initializeParams = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } };
const errorText = (response) => response.error?.data?.message || response.error?.message || "unknown error";

async function checkState() {
  const instance = startServer({ quiet: true });
  try {
    const init = await instance.call("initialize", initializeParams, 60_000);
    console.log(`Antigravity ACP server ${init.result?.agentInfo?.version ?? "unknown"} (${server})`);
    const auth = selectedAuthType();
    const loginFlow = new Promise((resolve) => instance.onLoginFlow(() => resolve("login")));
    const session = instance.call("session/new", { cwd: instance.cwd, mcpServers: [] }, 60_000);
    session.catch(() => undefined);
    const outcome = await Promise.race([session, loginFlow]);
    if (outcome === "login")
      return { code: 3, text: `Not signed in: auth.type ${auth ?? "?"} is selected but credentials are missing; the server's login flow was stopped.` };
    if (outcome.error)
      return { code: 3, text: `Not signed in: ${errorText(outcome).split(".")[0]}.` };
    return { code: 0, text: "Signed in: a session can start." };
  } finally {
    await instance.stop();
  }
}

function rememberAuthType() {
  if (selectedAuthType() === "oauth-personal") return "auth.type already oauth-personal";
  if (existsSync(settingsPath))
    return `not changed; add auth.type = "oauth-personal" to ${settingsPath} if sessions still ask for authentication`;
  mkdirSync(path.dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, `${JSON.stringify({ auth: { type: "oauth-personal" } }, null, 2)}\n`, { mode: 0o600 });
  return `created ${settingsPath} with only auth.type = "oauth-personal"`;
}

async function signIn() {
  const state = await checkState();
  if (state.code === 0) return state;
  const instance = startServer({ quiet: false });
  try {
    await instance.call("initialize", initializeParams, 60_000);
    console.log("Starting the Google sign-in. Finish the consent in the browser; this waits up to 10 minutes.");
    if (selectedAuthType()) {
      // With a selected method the server runs its consent flow inside session/new.
      const session = await instance.call("session/new", { cwd: instance.cwd, mcpServers: [] }, CONSENT_TIMEOUT_MS);
      if (session.error) return { code: 4, text: `Sign-in did not finish: ${errorText(session)}` };
      return { code: 0, text: "Signed in. Verified: a session can start." };
    }
    const auth = await instance.call("authenticate", { methodId: "oauth-personal" }, CONSENT_TIMEOUT_MS);
    if (auth.error) return { code: 4, text: `Sign-in did not finish: ${errorText(auth)}` };
    console.log(`Signed in. Settings: ${rememberAuthType()}.`);
  } finally {
    await instance.stop();
  }
  // A fresh server, like a daemon-spawned one, must start a session without another consent.
  const after = await checkState();
  return after.code === 0
    ? { code: 0, text: "Verified with a fresh server: a session can start." }
    : { code: 4, text: `Sign-in finished but a fresh server still cannot start a session. ${after.text}` };
}

let result = { code: 1, text: "Login helper failed" };
try {
  result = check ? await checkState() : await signIn();
} catch (error) {
  result = { code: 1, text: `Login helper failed: ${error instanceof Error ? error.message : String(error)}` };
}
(result.code === 0 ? console.log : console.error)(result.text);
process.exit(result.code);
