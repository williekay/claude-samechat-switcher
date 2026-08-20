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

### Safety

Switching touches the same identity files a companion native wrapper
(`claude-wrapper-native.exe`) also reads and writes, so a switch fired from
one chat while another chat is mid-request could otherwise race and corrupt
either account's files. To make that safe:

- **Locking.** A switch acquires a cross-process lock (shared with the
  native wrapper, same file, same protocol) before touching anything, and
  releases it when done. A stale lock (holder crashed) is stolen after 20s;
  a live one just makes the next switch wait briefly and retry.
- **Validation before trusting a write.** Before a file is copied into a
  vault or into a chat's live directory, its contents are checked for the
  shape of a real, complete credentials/`.claude.json` file. Partial or
  garbled data is never propagated. If the account you're switching *to*
  fails this check (no login yet), the whole switch is refused up front —
  it never half-completes and leaves the chat quietly still running on the
  old account while claiming to be on the new one.
- **Backup before overwrite.** Any vault file about to be overwritten is
  snapshotted first, under `~/.claude-profiles/_backups/<name>-<timestamp>/`
  (the 8 most recent per account are kept, older ones pruned automatically).
- **Atomic writes.** Every write goes to a temp file and is renamed into
  place, so a concurrent reader can never observe a half-written file.

### Multi-root workspaces

If your workspace has more than one root folder, running the switch command
asks which folder's chat you mean instead of guessing — switching the wrong
one would swap credentials for a chat you didn't intend to touch. Passive
things (status bar, status command) use a best guess — whichever root the
active editor belongs to — since nothing destructive hinges on getting that
one exactly right.

### Status across windows

If you switch accounts for a folder in one VS Code window, any other window
that also has that folder open updates its status bar immediately, not just
on its own next editor/folder-change event.

### Rate-limit detection

There's no structured "you're rate-limited" field anywhere Anthropic exposes
locally, so this is necessarily a heuristic: the companion native wrapper
watches the CLI's own output as it streams through for rate-limit phrasing,
and this extension offers a one-click "switch account" prompt when it sees
one for the current chat. It's best-effort text matching, not a guarantee —
treat it as a nudge, not a source of truth.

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
| `Claude: Diagnose Same-Chat Switcher` | Run a health check (stale locks, accounts with no login, orphaned sessions, duplicate installs, an out-of-date wrapper build) and print the results to an output channel. |

The status bar (bottom left) also shows the account the current chat is on,
and clicking it runs the switch command. Each account's status line also
shows its rate-limit tier and how recently it was last rate-limited, if
ever (see [Rate-limit detection](#rate-limit-detection)).

## Adding a saved account

1. Run **Claude: Add Account to Same-Chat Switcher**.
2. Enter a profile name, e.g. `personal` or `work`.
3. Complete the Claude login in the terminal that opens, then close it.
4. Run **Claude: Switch This Chat's CLI Account** to pick it for a chat.

The profile is stored locally under `~/.claude-profiles/<name>/`.

## The native wrapper

`extension.js` handles switching an account mid-chat. Staging a **new**
chat's credentials in the first place is done by a small companion native
process, `claude-wrapper-native.exe`, wired up via VS Code's
`claudeCode.claudeProcessWrapper` setting. Its source and build instructions
are in [`native-wrapper/`](native-wrapper/) — it shares this extension's
locking, validation, backup, and atomic-write rules against the same files,
so both halves need to change together.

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
