import { expect, it, vi } from "vitest";
import { createAgyUsageSource } from "./usage.js";
import { probe } from "./internal/process.js";
import { AntigravityError } from "./internal/wire.js";
import { acpArgs } from "./agy-acp-provider.js";
import { acpSettings } from "../settings.js";

vi.mock("./internal/process.js", () => ({ probe: vi.fn() }));
const groups = [{ name: "Models", buckets: [{ id: "day", name: "Day", remaining_fraction: 0.5 }] }];

it("returns immediately, coalesces probes and serves cached quota while revalidating", async () => {
  const run = vi.mocked(probe).mockReset();
  let finish!: (value: string) => void;
  run.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const source = createAgyUsageSource([{}]);
  const fetch = () => source.fetch("local-agy");
  try {
    const first = fetch();
    await vi.waitFor(() => expect(run.mock.calls[0]?.[0].args).toEqual(["usage", "--json"]));
    expect((await first).status).toBe("unavailable");
    await fetch();
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    finish(JSON.stringify({ groups }));
  }
  await vi.waitFor(async () => expect((await fetch()).status).toBe("available"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600000);
  try {
    run.mockResolvedValueOnce(JSON.stringify({ groups: [] }));
    expect((await fetch()).status).toBe("available");
    await vi.waitFor(async () => expect((await fetch()).status).toBe("unavailable"));
    expect(run).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});

it.each([
  { error: 'unknown command "usage" for "agy"', legacy: true },
  { error: 'Error: unexpected argument "usage".', legacy: true },
  { output: "  Usage of agy: [flags]", legacy: true },
  { output: "Usage: agy [options]", legacy: true },
  { error: "authentication failed", legacy: false },
  { output: '{"groups":', legacy: false },
])("limits legacy fallback for %o", async ({ error, output, legacy }) => {
    const run = vi.mocked(probe).mockReset();
    if (output !== undefined) run.mockResolvedValueOnce(output);
    else run.mockRejectedValueOnce(new AntigravityError(error, "PROBE_ERROR"));
    run.mockResolvedValueOnce(JSON.stringify({ status: "SUCCESS", num_turns: 0, command: { name: "usage", data: { groups } } }));
    const source = createAgyUsageSource([{}]);
    await vi.waitFor(async () => expect((await source.fetch("local-agy")).status).toBe(legacy ? "available" : "error"));
    expect(run.mock.calls[0][0].args).toEqual(["usage", "--json"]);
    expect(run).toHaveBeenCalledTimes(legacy ? 2 : 1);
    if (legacy) expect(run.mock.calls[1][0].args).toEqual(["-p", "/quota", "--output-format", "json", "--print-timeout", "12s", "--log-file", expect.any(String)]);
  });

it("defaults both flags off and preserves explicit custom flags", () => {
  const defaults = acpSettings.schema.parse({});
  expect(defaults).toEqual({ processPerSession: false, sandbox: false });
  expect(acpArgs(["acp"], defaults)).toEqual(["acp"]);
  const both = { processPerSession: true, sandbox: true };
  expect(acpArgs(["acp"], both)).toEqual(["acp", "--process-per-session", "--sandbox"]);
  const custom = ["acp", "--sandbox=false", "--process-per-session"];
  expect(acpArgs(custom, both)).toEqual(custom);
});

it("does not mistake a directory named sandbox for a flag", () => {
  const args = ["acp", "--add-dir", "sandbox"];
  expect(acpArgs(args, { processPerSession: false, sandbox: true })).toEqual([...args, "--sandbox"]);
});

it("warms each account independently and stops polling on cleanup", async () => {
  const run = vi.mocked(probe).mockReset().mockResolvedValue(JSON.stringify({ groups }));
  const source = createAgyUsageSource([{}, { name: "work", dir: "/example/work" }]);
  vi.useFakeTimers();
  const stop = source.start();
  try {
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(run.mock.calls.some(([options]) => options.launch.env.HOME === "/example/work")).toBe(true);
    await vi.waitFor(async () => expect((await source.fetch("local-agy-work")).status).toBe("available"));
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
