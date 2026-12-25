# Antigravity Local (Paseo plugin)

Unofficial [Paseo](https://github.com/getpaseo/paseo) plugin that runs Google's Antigravity CLI
(`agy`) as a Paseo agent provider over the CLI's official ACP mode (`agy acp --stdio`).

![Demo](docs/demo.gif)

| Provider ID | Label | Transport |
| --- | --- | --- |
| `antigravity-local-agy` | Antigravity Local (agy ACP) | Official `agy acp --stdio` from Antigravity CLI 1.5.13 or later |

## What it does

- **Same CLI, same sign-in.** The provider launches the `agy` binary already installed on the
  Paseo host and reuses the sign-in you made in the terminal. It never reads, copies or stores
  Google credentials.
- **Models and thinking.** The ACP session supplies the model list. Model variants reported by
  `agy models` add model-specific thinking choices where available. The agent publishes the
  current options again after each model change.
- **Permission approvals.** New sessions start in **Default**: Antigravity applies your own
  Antigravity permission rules (including grants already saved there) and Paseo shows its
  approval requests as permission cards. **Accept edits**, **Auto** and **Plan** keep their
  native Antigravity meaning. Plan is a planning mode, not a read-only sandbox.
- **No permission bypass.** The provider refuses to start when the launch arguments contain
  `--dangerously-skip-permissions` in any spelling, and refuses Paseo hosts that cannot display
  permission requests.
- **Conversation in Paseo.** Paseo shows the ACP conversation, attachments, tool cards and
  approval cards it receives. The terminal TUI (its pickers and dashboards) stays a separate
  interface. Startup includes ACP initialization and model discovery; the runtime is reused
  within each open conversation.
- **Quota view.** Paseo's **Usage** view gets a **Google Antigravity** source with model-group
  quotas and reset times, also available through `paseo usage ls`. The plugin warms an
  in-memory cache for each account at startup and refreshes it in the background about once
  a minute. Usage returns the last report immediately, or a refreshing notice on a cold start.
  The primary check is `agy usage --json`. Only an explicit unsupported usage command error
  triggers `agy -p /quota --output-format json --print-timeout 12s --log-file <log>` on older
  releases. The fallback requires a zero-turn usage report.
- **Session instructions.** On open or resume, the plugin prepends Paseo's optional
  `config.systemPrompt` to the first regular ACP message. Commands do not consume it.
  This is visible conversation content and may be saved in history. Keep secrets out of it.

### Optional ACP settings

Open the plugin's **Settings** tab and select **ACP** to change these two switches. Both default to `false` and apply on the next
connection. Explicit flags in custom launch arguments take precedence.

| Setting | CLI flag | Effect |
| --- | --- | --- |
| `processPerSession` | `--process-per-session` | Run each ACP session in a separate worker process. Requires agy 1.6.4 or later. |
| `sandbox` | `--sandbox` | Enable Antigravity terminal sandbox restrictions. |

### Data the plugin reads

- Only the legacy quota check reads the signed-in email from a temporary CLI log for the
  **Account** detail. It deletes the private temporary directory after the check.
- Model discovery runs `agy models` and `agy --version`. Nothing is sent anywhere by the plugin
  itself; all network traffic is made by `agy`.

## Requirements

- Paseo daemon 0.14.0 or later with plugins enabled (`pluginsEnabled: true`). The plugin pins
  `@getpaseo/plugin` 0.14.0.
- Antigravity CLI (`agy`) 1.5.13 or later on the Paseo host, signed in through the CLI.
  The provider prefers `~/.local/bin/agy` (the official installer's location, often missing
  from a daemon's `PATH`) and otherwise runs `agy` from `PATH`.

## Extra accounts (advanced, experimental)

`agy` keeps its sign-in under `$HOME` and has no account switch. The plugin therefore also
registers one extra provider (`antigravity-local-agy-<name>`) and one Usage entry for every
directory `~/.agy-accounts/<name>/` (lowercase letters and digits only) that contains
`.gemini/antigravity-cli/`. Those sessions run `agy` with `HOME` set to that directory,
`AGY_REAL_HOME` set to your real home, and `ZDOTDIR` set to `<dir>/.agy-shell`, so a
`.zshenv` there can restore the real `HOME` for shell commands the agent runs.

Preparing such a directory (signing `agy` in under it, linking the files `agy` needs, and any
OS keychain handling) is up to you and is not covered by this project. If no
`~/.agy-accounts` directory exists, only the default provider is registered. Each account must
be your own, and its use must follow Google's terms.

## Develop

```bash
npm ci
npm run typecheck
npm test
```

Tests use `test/acp-agent.mjs` (a fake ACP agent) and `test/agy.mjs` (a fake CLI). They never
run the real binaries or contact Google.

### Source layout

- `index.client.tsx` and `settings.ts`: the ACP settings screen and shared schema.
- `index.server.ts`: registers the agy ACP provider(s) and the Usage source.
- `server/agy-acp-provider.ts`, `server/usage.ts`, `server/accounts.ts`: the active provider,
  the quota source and the extra-account discovery.
- `server/acp-provider.ts`: shared ACP helpers (mode risk tiers, connection guard, native edit
  cards). It also still contains an adapter for Google's retired standalone ACP server
  (`agy_acp_server.par` 1.4.5, signed in with `tools/acp-login.mjs`). That adapter is not
  registered with Paseo.
- `server/provider.ts`, `server/internal/*`: a headless `agy -p` stream adapter derived from
  Paseo's upstream Antigravity provider. It is not registered with Paseo (Google's consumer-plan
  FAQ does not support wrapping `agy -p` in third-party coding apps), but its catalog, process
  and command helpers are shared with the active provider.

## Upstream base

Parts of this plugin are derived from Paseo's `plugins/antigravity-provider` at
`https://github.com/getpaseo/paseo/tree/8018231a00a6b45ed6cda1856f954ba14b4824c0/plugins/antigravity-provider`
(Apache-2.0, see `LICENSE` and `NOTICE`). Every modified file starts with a header naming the
local changes.

Import receipt (sha256 of the upstream files at that commit):

```text
96cd72b6f1fa293eb36c19903b7b7a0685048d9d04e5ba7e0b7adb7d06d9d31c  server/internal/catalog.ts
f1040d0e8cdebd917d04d226d98d2afaaf9f5b519202f4cefcf865c8059dd69e  server/internal/process.ts
e72dbc2896bd873b536f885a17db5c2f7fb41b9528e36c4ac0769649ecacec12  server/internal/prompt.ts
c6b8b50a380ef47ef5f14a9d343a4dde8b4540a8a10005217ddee257f27e1fc4  server/internal/session.ts
d30f7656d1ffe462cad1014bdace5df7544e52588235b6e53d4bd68857b08ad8  server/internal/signals.ts (unchanged)
b574824cfc1afff9405a965970c080660557cad446dd5e8db28102ed1bafd5a2  server/internal/timeline.ts
2bd42b61992fc2af8730939dee0b651dda6cc172d333821f923a28c54fb67ce0  server/internal/wire.ts
84b0a5c8f75d8ba4aa549da2d79aaac6f17266c73a5edcd4054ee429f65ec50c  server/provider.ts
4caf7cb6be61d070e3e62bfb6102165322789f00d1499a056fa5869cdb7ccce3  icon.svg (unchanged)
```

To compare against a newer upstream revision, download the same files at the new commit into an
empty directory, check them against the receipt above, diff the upstream change set, re-apply
the local changes described in each file header, then update the receipt and `NOTICE` and run
`npm run typecheck` and `npm test`.

## Disclaimer

- This is an **unofficial, independent** plugin. It is not affiliated with, endorsed by or
  sponsored by the Paseo project or Google LLC. "Antigravity" and "Google" are trademarks of
  Google LLC; they are used here only to describe what the plugin works with.
- The software is provided **"AS IS", without warranty of any kind**, express or implied. See
  [`LICENSE`](LICENSE) (Apache License, Version 2.0), sections 7 and 8.
- **Use at your own risk.** The author and contributors are not responsible or liable for any
  Google account warnings, restrictions or suspensions, quota or billing impact, unintended
  actions taken by the agent or its tools, data loss, or any other damages arising from its use.
- You are solely responsible for complying with the Terms of Service of Paseo and Google,
  including any terms that apply to your Antigravity plan and to any account you use with it.

## License

Apache License, Version 2.0. See [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE).
