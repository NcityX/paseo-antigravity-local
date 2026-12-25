Antigravity Local lets you chat with Google's Antigravity agent inside Paseo. It adds the
provider **Antigravity Local (agy ACP)**, which runs the Antigravity CLI you already have
installed in its official Agent Client Protocol mode and reuses the sign-in you made in the
terminal. This is an unofficial plugin, not made or endorsed by Paseo or Google.

The provider starts `agy acp --stdio` on the Paseo host for each conversation. Paseo then shows
the conversation, tool cards, attachments and approval requests that the agent sends.

Setup needs the Antigravity CLI 1.5.13 or later on the Paseo host, signed in with your Google
account by running `agy` once in a terminal. The plugin looks for `agy` in `~/.local/bin` first
and then on the daemon's PATH.

Models come from the CLI and your account. Thinking levels are offered per model where the CLI
lists variants for it. New sessions start in Default mode, where your own Antigravity permission
rules decide what needs approval and Paseo shows each request as a card you can allow or deny.
You can switch to Accept edits, Auto or Plan, which keep their Antigravity meaning. Plan is a
planning mode, not a read-only sandbox. The provider refuses to start with the CLI's
permission bypass flag.

The Usage view shows cached model quotas and reset times while the host refreshes them in the
background with `agy usage --json`. Older versions that lack this command use the read-only
`/quota` command. Only that fallback reads the account email from a temporary CLI log for
display and deletes the log afterwards.

If Paseo supplies a system prompt, the plugin includes it in the first regular message after
opening or resuming a conversation. It can appear in conversation history.

Two host settings are off by default. Enable `processPerSession` to run each session in its
own worker process with CLI 1.6.4 or later. Enable `sandbox` to restrict terminal commands
with Antigravity's sandbox.

For advanced setups, each folder under `~/.agy-accounts/` that holds a separate CLI sign-in
becomes an extra provider and Usage entry. Preparing those folders is up to you.

Known limits: the terminal's interactive pickers and dashboards are not shown in Paseo, and
startup includes ACP initialization and model discovery. Use of Antigravity is subject to
Google's terms, and you use this plugin at your own risk.
