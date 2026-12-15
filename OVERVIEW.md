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

The Usage view gains a Google Antigravity entry with model-group quotas and reset times. To
build it, the host runs the CLI's read-only quota command and reads the signed-in account email
from a temporary CLI log, which it shows as the account detail and then deletes. The plugin does
not read tokens and sends nothing itself; all network traffic comes from the CLI.

For advanced setups, each folder under `~/.agy-accounts/` that holds a separate CLI sign-in
becomes an extra provider and Usage entry. Preparing those folders is up to you.

Known limits: the terminal's interactive pickers and dashboards are not shown in Paseo, and
startup includes ACP initialization and model discovery. Use of Antigravity is subject to
Google's terms, and you use this plugin at your own risk.
