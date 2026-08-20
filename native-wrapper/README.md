# claude-wrapper-native

A native Windows process wrapper for the official Claude Code VS Code
extension's `claudeCode.claudeProcessWrapper` setting.

The official extension launches your `claude` binary via a raw `CreateProcess`
call with no shell, so it can't run a `.sh` router directly on plain Windows.
This wrapper reimplements the same per-folder account routing natively, then
launches the real `claude` binary with full stdio passthrough.

It's the other half of this extension: `extension.js` handles switching an
account **mid-chat**, and this wrapper handles staging each **new** chat's
live credentials, keeping both in sync via the same cross-process identity
lock (`_bin/.identity.lock`) and the same validate-before-write / backup-
before-overwrite / atomic-write rules.

## What it does

- Resolves which saved profile a chat should use, in order: an explicit
  `CLAUDE_CONFIG_DIR`, `CLAUDE_PROFILE`, the nearest `.claude-profile` file
  walking up from the current directory, a prefix match in `map.conf`, or
  the default account.
- Stages a per-folder "live" copy of that profile's credentials under
  `_live/<folder-hash>/`, so a same-chat switch only ever touches this one
  chat's live copy — never the vault, never another concurrently-open chat.
- Recovers a `--resume` session's transcript from a sibling live dir or vault
  if the current directory's hash ever changes (rename, drive remap, etc.)
  and the transcript would otherwise be unreachable.
- Scans the CLI's own output (best-effort text match; there's no structured
  field for this anywhere) for rate-limit phrasing and drops a breadcrumb
  to `_bin/rate-limit-events.jsonl` that `extension.js` reads to offer a
  one-click account switch.

## Building

Needs a C# compiler. The classic Framework compiler that ships with Windows
works fine for this file (no external dependencies):

```
csc -nologo -out:claude-wrapper-native.exe claude-wrapper-native.cs
```

`csc.exe` is normally at
`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` (or the `dotnet`
SDK's `csc` if you have one installed). Copy the resulting `.exe` into
`~/.claude-profiles/_bin/` and point
`claudeCode.claudeProcessWrapper` in VS Code settings at it.

If you rebuild while a `claude` chat is actively running through the old
exe, the file will be locked — build to a new filename, then rename it over
the old one (Windows allows renaming an in-use exe; new invocations pick up
the replacement immediately).

## Diagnostics

`claude-wrapper-native.exe --diag-map` prints how `map.conf` resolves for
the current directory without launching anything — useful for debugging
routing.
