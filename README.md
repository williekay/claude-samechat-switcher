# Claude Same-Chat Account Switcher

A VS Code extension that switches which Claude account an **already-open
chat** authenticates as, without starting a new chat or reloading the
window.

> **Unofficial.** Not made or endorsed by Anthropic. It only reads and
> writes local Claude config files (`.credentials.json`, `.claude.json`)
> under your profile directories — it never talks to any network service
> itself.

## How it works

The official Claude Code extension keeps live session state in a per-folder
directory. This extension keeps a set of named **account profiles** under
`~/.claude-profiles/<name>/`, each holding its own `.credentials.json` and
`.claude.json`. Switching accounts copies the chosen profile's credential
files into the current chat's live directory, so the **next message you
send** in that same chat authenticates as the new account — no new tab, no
reload.

Because it copies files into place rather than routing new processes to
separate config directories, only one account is "hot" per chat at a time.
If you want multiple accounts live and running **concurrently**, look at
[Account Switcher for Claude Code](https://github.com/FaisalSannan/account-switcher-for-claude-code),
which this project was originally adapted from and takes a different,
routing-based approach.

## Requirements

- VS Code 1.80 or later.
- Claude Code installed and available as the `claude` command in the
  integrated terminal.
- Windows. This version uses Windows-style Claude profile locations
  (`%USERPROFILE%\.claude`, `%USERPROFILE%\.claude-profiles`).

## Installation

This extension isn't published to the Marketplace. Install it from source:

1. Clone this repo.
2. Copy (or symlink) the folder into your VS Code extensions directory,
   e.g. `%USERPROFILE%\.vscode\extensions\claude-samechat-switcher`.
3. Reload VS Code (`Developer: Reload Window`).

## Commands

Open the Command Palette (`Ctrl+Shift+P`) and run one of:

| Command | Purpose |
| --- | --- |
| `Claude: Switch This Chat's CLI Account (Same Window)` | Pick which saved account this chat uses on its next message. |
| `Claude: Add Account to Same-Chat Switcher` | Create a named profile and open a terminal to log in to it. |
| `Claude: Show Same-Chat Account Status` | List every saved account, its email, login state, and which one this chat is on. |
| `Claude: Delete Account Profile (Same-Chat Switcher)` | Remove a saved profile (backs up its login files first). |
| `Claude: Backup All Logins (Same-Chat Switcher)` | Snapshot every profile's credential files under `_backups/`. |
| `Claude: Open Profiles Folder (Same-Chat Switcher)` | Open `~/.claude-profiles` in File Explorer. |

The status bar (bottom left) also shows the account the current chat is on,
and clicking it runs the switch command.

## Adding a saved account

1. Run **Claude: Add Account to Same-Chat Switcher**.
2. Enter a profile name, e.g. `personal` or `work`.
3. Complete the Claude login in the terminal that opens, then close it.
4. Run **Claude: Switch This Chat's CLI Account** to pick it for a chat.

The profile is stored locally under `~/.claude-profiles/<name>/`.

## Limitations

- Switching swaps credential files, so only one account is live per chat at
  a time — switching mid-conversation affects that chat's *next* message,
  not messages already sent.
- Profile folders contain Claude login credentials, exactly like `~/.claude`
  does. Don't share, commit, or sync them anywhere.
- Windows only, currently.

## Privacy

This extension does not send profile data, credentials, prompts, or account
details to any third-party service. It only reads and writes local Claude
profile files under `~/.claude` and `~/.claude-profiles`.

## License

MIT — see [LICENSE](LICENSE).
