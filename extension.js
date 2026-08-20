const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const HOME = os.homedir();
const ROOT = path.join(HOME, '.claude-profiles');
const DEFAULT_VAULT = path.join(HOME, '.claude');
const LOCK_PATH = path.join(ROOT, '_bin', '.identity.lock');
const RATE_LIMIT_LOG = path.join(ROOT, '_bin', 'rate-limit-events.jsonl');

// Must match ClaudeWrapperNative.Sha1Hex16 exactly: SHA1 of the UTF8 bytes of
// the lowercased folder path, first 8 bytes, hex-encoded.
function folderKey(folderPath) {
  const hash = crypto.createHash('sha1').update(Buffer.from(folderPath.toLowerCase(), 'utf8')).digest();
  return hash.subarray(0, 8).toString('hex');
}

function liveDirFor(folderPath) {
  return path.join(ROOT, '_live', folderKey(folderPath));
}

// Cross-process lock shared with claude-wrapper-native.exe (same lock file
// path, same protocol: atomic exclusive create, stale-timeout steal). Both
// sides must hold this before touching any identity file, or concurrent
// chats can race on the same files -- that race is what corrupted real
// vault data before this existed.
function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

function acquireLock(maxWaitMs = 8000, staleMs = 20000) {
  const token = crypto.randomBytes(16).toString('hex');
  const start = Date.now();
  while (true) {
    try {
      const fd = fs.openSync(LOCK_PATH, 'wx');
      fs.writeSync(fd, token);
      fs.closeSync(fd);
      return token;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(LOCK_PATH);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(LOCK_PATH);
          continue;
        }
      } catch { /* lock vanished between checks; loop will retry create */ }
      if (Date.now() - start > maxWaitMs) return null;
      sleepSync(120);
    }
  }
}

function releaseLock(token) {
  if (!token) return;
  try {
    if (fs.existsSync(LOCK_PATH) && fs.readFileSync(LOCK_PATH, 'utf8') === token) {
      fs.unlinkSync(LOCK_PATH);
    }
  } catch { /* best-effort release */ }
}

function looksLikeValidCredentials(p) {
  try {
    if (!fs.existsSync(p)) return false;
    const c = fs.readFileSync(p, 'utf8');
    return c.length >= 80 && c.trimStart().startsWith('{') && c.includes('accessToken') && c.includes('refreshToken');
  } catch { return false; }
}

function looksLikeValidClaudeJson(p) {
  try {
    if (!fs.existsSync(p)) return false;
    const c = fs.readFileSync(p, 'utf8');
    return c.length >= 200 && c.trimStart().startsWith('{') && c.includes('emailAddress');
  } catch { return false; }
}

// Write-to-temp-then-rename so a concurrent reader can never observe a
// half-written file.
function atomicWriteFile(dest, content) {
  const tmp = dest + '.tmp-' + crypto.randomBytes(8).toString('hex');
  fs.writeFileSync(tmp, content);
  try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch { /* ignore */ }
  fs.renameSync(tmp, dest);
}

function safeCopyFile(src, dest) {
  atomicWriteFile(dest, fs.readFileSync(src));
}

function tsStamp() {
  const d = new Date();
  const p2 = n => String(n).padStart(2, '0');
  const p3 = n => String(n).padStart(3, '0');
  return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}-${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}${p3(d.getUTCMilliseconds())}`;
}

// Snapshot a vault's current identity file before ever overwriting it, so a
// bad write is always recoverable. Shares the _backups/<label>-<ts>/ pool
// (and prune-to-8 policy) with the wrapper's own backups.
function backupVaultFile(vaultDir, fileName) {
  try {
    const src = path.join(vaultDir, fileName);
    if (!fs.existsSync(src)) return;
    let label = path.basename(vaultDir.replace(/[\\/]+$/, ''));
    if (!label) label = 'default';
    const backupDir = path.join(ROOT, '_backups', `${label}-${tsStamp()}`);
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(src, path.join(backupDir, fileName));
    pruneOldBackups(label, 8);
  } catch { /* best-effort backup */ }
}

function pruneOldBackups(label, keep) {
  try {
    const backupsRoot_ = path.join(ROOT, '_backups');
    if (!fs.existsSync(backupsRoot_)) return;
    const dirs = fs.readdirSync(backupsRoot_).filter(d => d.startsWith(label + '-')).sort();
    while (dirs.length > keep) {
      const d = dirs.shift();
      fs.rmSync(path.join(backupsRoot_, d), { recursive: true, force: true });
    }
  } catch { /* best-effort prune */ }
}

function readEmail(vaultDir) {
  try {
    const raw = fs.readFileSync(path.join(vaultDir, '.claude.json'), 'utf8');
    const m = raw.match(/"emailAddress"\s*:\s*"([^"]*)"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function readRateLimitTier(vaultDir) {
  try {
    const raw = fs.readFileSync(path.join(vaultDir, '.claude.json'), 'utf8');
    const m = raw.match(/"userRateLimitTier"\s*:\s*"?([^",}]*)"?/);
    return m ? m[1] : null;
  } catch { return null; }
}

// Best-effort: the wrapper scans the CLI's own output for rate-limit phrases
// (there's no structured field for this anywhere on disk) and appends a
// breadcrumb here. Used to warn "this account may be rate-limited" in status
// and to offer a one-click switch right when it happens.
function readRateLimitEvents() {
  try {
    const raw = fs.readFileSync(RATE_LIMIT_LOG, 'utf8');
    return raw.split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

function lastRateLimitHit(vaultDir) {
  let latest = null;
  for (const ev of readRateLimitEvents()) {
    if (!ev.vault || path.normalize(ev.vault).toLowerCase() !== path.normalize(vaultDir).toLowerCase()) continue;
    if (!latest || ev.ts > latest) latest = ev.ts;
  }
  return latest;
}

function humanizeAgo(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (!isFinite(ms) || ms < 0) return null;
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

function listVaults() {
  const vaults = [{ name: 'default', dir: DEFAULT_VAULT, email: readEmail(DEFAULT_VAULT) }];
  let entries = [];
  try { entries = fs.readdirSync(ROOT, { withFileTypes: true }); } catch { return vaults; }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('_')) continue;
    const dir = path.join(ROOT, e.name);
    if (!fs.existsSync(path.join(dir, 'profile.json'))) continue;
    vaults.push({ name: e.name, dir, email: readEmail(dir) });
  }
  return vaults;
}

function addAccount() {
  vscode.window.showInputBox({
    title: 'Add account to Same-Chat Switcher',
    prompt: 'Choose a local profile name, then sign in in the terminal that opens.',
    placeHolder: 'e.g. personal or work',
    validateInput: value => {
      const name = value.trim();
      if (!name) return 'Enter a profile name.';
      if (!/^[a-zA-Z0-9._-]+$/.test(name)) return 'Use only letters, numbers, dots, hyphens, and underscores.';
      if (name.toLowerCase() === 'default') return '“default” is reserved for your existing default account.';
      if (fs.existsSync(path.join(ROOT, name))) return 'A profile with this name already exists.';
      return null;
    },
  }).then(value => {
    if (!value) return;
    const name = value.trim();
    const profileDir = path.join(ROOT, name);
    try {
      fs.mkdirSync(profileDir, { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'profile.json'), JSON.stringify({
        name,
        createdAt: new Date().toISOString(),
        schemaVersion: 2,
      }, null, 2) + '\n');

      const terminal = vscode.window.createTerminal({
        name: `Claude login: ${name}`,
        env: { CLAUDE_CONFIG_DIR: profileDir },
      });
      terminal.show(true);
      terminal.sendText('claude');
      vscode.window.showInformationMessage(`Profile “${name}” was added. Complete Claude login in the terminal, then close it and use the account picker.`);
      updateStatusBar();
    } catch (err) {
      vscode.window.showErrorMessage('Could not add account: ' + err.message);
    }
  });
}

// Best-guess folder for passive/read-only use (status bar, status command):
// prefers whichever root folder the active editor belongs to, so a
// multi-root workspace doesn't just always report folder 0.
function currentFolder() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  if (folders.length === 1) return folders[0].uri.fsPath;
  const activeUri = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri;
  if (activeUri) {
    const match = vscode.workspace.getWorkspaceFolder(activeUri);
    if (match) return match.uri.fsPath;
  }
  return folders[0].uri.fsPath;
}

// Folder resolution for the actual switch action: never silently guesses
// among multiple root folders, since switching the wrong one would swap
// credentials for a chat the user didn't mean to touch. Returns null if
// there's no workspace open, or undefined if the user cancelled the picker.
async function resolveFolderForSwitch() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  if (folders.length === 1) return folders[0].uri.fsPath;
  const picked = await vscode.window.showWorkspaceFolderPick({
    placeHolder: "Which workspace folder's chat do you want to switch?",
  });
  return picked ? picked.uri.fsPath : undefined;
}

function currentLiveInfo() {
  const folder = currentFolder();
  if (!folder) return null;
  const liveDir = liveDirFor(folder);
  const markerPath = path.join(liveDir, '.represents-vault');
  if (!fs.existsSync(markerPath)) return { folder, liveDir, active: false };
  const vaultDir = fs.readFileSync(markerPath, 'utf8').trim();
  const vaults = listVaults();
  const match = vaults.find(v => path.normalize(v.dir).toLowerCase() === path.normalize(vaultDir).toLowerCase());
  return { folder, liveDir, active: true, vaultDir, name: match ? match.name : vaultDir, email: match ? match.email : null };
}

async function switchThisChat() {
  const folder = await resolveFolderForSwitch();
  if (folder === undefined) return; // user cancelled the multi-root folder picker
  if (!folder) {
    vscode.window.showErrorMessage('Open a folder first — this switches the account for the chat tied to the current workspace folder.');
    return;
  }
  const liveDir = liveDirFor(folder);
  const markerPath = path.join(liveDir, '.represents-vault');
  if (!fs.existsSync(markerPath)) {
    const choice = await vscode.window.showWarningMessage(
      'No active Claude chat found for this folder yet. Start a chat first, or add a saved account now.',
      'Add account'
    );
    if (choice === 'Add account') addAccount();
    return;
  }

  const vaults = listVaults();
  const currentVault = path.normalize(fs.readFileSync(markerPath, 'utf8').trim()).toLowerCase();

  const items = vaults.map(v => ({
    label: (path.normalize(v.dir).toLowerCase() === currentVault ? '$(check) ' : '') + v.name,
    description: v.email || '',
    detail: path.normalize(v.dir).toLowerCase() === currentVault ? 'currently active in this chat' : undefined,
    vault: v,
  }));
  items.push({
    label: '$(add) Add account…',
    description: 'Create a saved local profile and sign in',
    addAccount: true,
  });

  const pick = await vscode.window.showQuickPick(items, {
    title: 'Switch this chat to which account? (takes effect on your NEXT message, same chat)',
    placeHolder: 'Choose an account',
  });
  if (!pick) return;
  if (pick.addAccount) {
    addAccount();
    return;
  }

  // Validate the target BEFORE taking the lock or touching anything. If this
  // vault has no valid login, completing the "switch" anyway would leave the
  // chat's actual live credentials untouched while the marker (and this
  // window's status bar) claimed it was now on the new account -- silently
  // misleading about which account is really answering.
  const targetCreds = path.join(pick.vault.dir, '.credentials.json');
  const targetClaudeJson = path.join(pick.vault.dir, '.claude.json');
  if (!looksLikeValidCredentials(targetCreds) || !looksLikeValidClaudeJson(targetClaudeJson)) {
    vscode.window.showErrorMessage(
      `Can't switch to ${pick.vault.name}: it has no valid login yet. Run "Claude: Add Account to Same-Chat Switcher" (or sign in to that profile) first — this chat stays on its current account.`
    );
    return;
  }

  const token = acquireLock();
  if (!token) {
    vscode.window.showErrorMessage('Switch failed: identity lock busy (another chat is switching right now). Try again in a moment.');
    return;
  }
  try {
    // Sync back whatever this chat's live copy currently holds into the
    // vault it currently represents -- but only if it actually looks like
    // a complete, valid identity, and only after backing up what's there.
    const priorVaultDir = fs.readFileSync(markerPath, 'utf8').trim();
    const priorLiveNorm = path.normalize(liveDir).toLowerCase();
    if (fs.existsSync(priorVaultDir) && path.normalize(priorVaultDir).toLowerCase() !== priorLiveNorm) {
      const liveCreds = path.join(liveDir, '.credentials.json');
      const liveClaudeJson = path.join(liveDir, '.claude.json');
      if (looksLikeValidCredentials(liveCreds)) {
        backupVaultFile(priorVaultDir, '.credentials.json');
        safeCopyFile(liveCreds, path.join(priorVaultDir, '.credentials.json'));
      }
      if (looksLikeValidClaudeJson(liveClaudeJson)) {
        backupVaultFile(priorVaultDir, '.claude.json');
        safeCopyFile(liveClaudeJson, path.join(priorVaultDir, '.claude.json'));
      }
    }

    safeCopyFile(targetCreds, path.join(liveDir, '.credentials.json'));
    safeCopyFile(targetClaudeJson, path.join(liveDir, '.claude.json'));
    atomicWriteFile(markerPath, Buffer.from(pick.vault.dir));

    // Persist the choice as this folder's new default, so the NEXT new chat
    // picks it up too, instead of resetting back to whatever it was before.
    fs.writeFileSync(path.join(folder, '.claude-profile'), pick.vault.name + '\n');

    vscode.window.showInformationMessage(
      `This chat now uses ${pick.vault.name}${pick.vault.email ? ' (' + pick.vault.email + ')' : ''} — send your next message to see it take effect. New chats in this folder will also default to it from now on. Conversation history so far is visible to that account (same chat).`
    );
    updateStatusBar();
  } catch (err) {
    vscode.window.showErrorMessage('Switch failed: ' + err.message);
  } finally {
    releaseLock(token);
  }
}

function hasLogin(vaultDir) {
  return fs.existsSync(path.join(vaultDir, '.credentials.json'));
}

function showStatus() {
  const info = currentLiveInfo();
  const vaults = listVaults();
  const activeDir = info && info.active ? path.normalize(info.vaultDir).toLowerCase() : null;
  const lines = vaults.map(v => {
    const marker = activeDir && path.normalize(v.dir).toLowerCase() === activeDir ? '➤ ' : '   ';
    const tier = readRateLimitTier(v.dir);
    const hitAgo = hasLogin(v.dir) ? humanizeAgo(lastRateLimitHit(v.dir)) : null;
    const extras = [
      hasLogin(v.dir) ? 'logged in' : 'no login',
      tier ? `tier: ${tier}` : null,
      hitAgo ? `rate-limited ${hitAgo}` : null,
    ].filter(Boolean).join(', ');
    return `${marker}${v.name}${v.email ? ' (' + v.email + ')' : ''} — ${extras}`;
  });
  const header = !info
    ? 'No folder open.'
    : info.active
      ? `${path.basename(info.folder)}: this chat is currently on ${info.name}.`
      : `${path.basename(info.folder)}: no active same-chat-switchable session yet. Start a chat first.`;
  vscode.window.showInformationMessage(header, { modal: true, detail: lines.join('\n') });
}

function backupsRoot() {
  return path.join(ROOT, '_backups');
}

function backupVaultLogins(vault, backupDir) {
  const dest = path.join(backupDir, vault.name);
  fs.mkdirSync(dest, { recursive: true });
  for (const f of ['.credentials.json', '.claude.json']) {
    const src = path.join(vault.dir, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dest, f));
  }
}

function backupLogins() {
  const vaults = listVaults();
  const dir = path.join(backupsRoot(), `${new Date().toISOString().replace(/[:.]/g, '-')}-logins`);
  try {
    for (const v of vaults) backupVaultLogins(v, dir);
    vscode.window.showInformationMessage(`Backed up ${vaults.length} account(s) to ${dir}`);
  } catch (err) {
    vscode.window.showErrorMessage('Backup failed: ' + err.message);
  }
}

function deleteProfile() {
  const vaults = listVaults().filter(v => v.name !== 'default');
  if (vaults.length === 0) {
    vscode.window.showInformationMessage('No saved profiles to delete (the default account can’t be removed here).');
    return;
  }
  const items = vaults.map(v => ({ label: v.name, description: v.email || '', vault: v }));
  vscode.window.showQuickPick(items, {
    title: 'Delete which account profile? (a login backup is taken first)',
    placeHolder: 'Choose a profile to delete',
  }).then(pick => {
    if (!pick) return;
    vscode.window.showWarningMessage(
      `Delete profile "${pick.vault.name}"? A login backup will be saved first.`,
      { modal: true }, 'Delete'
    ).then(choice => {
      if (choice !== 'Delete') return;
      try {
        const dir = path.join(backupsRoot(), `${new Date().toISOString().replace(/[:.]/g, '-')}-logins`);
        backupVaultLogins(pick.vault, dir);
        fs.rmSync(pick.vault.dir, { recursive: true, force: true });
        vscode.window.showInformationMessage(`Deleted profile "${pick.vault.name}" (backup saved to ${dir}).`);
        updateStatusBar();
      } catch (err) {
        vscode.window.showErrorMessage('Delete failed: ' + err.message);
      }
    });
  });
}

function openProfilesFolder() {
  vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(ROOT));
}

// Runs the same class of checks this project's incidents kept turning up by
// hand -- stale locks, accounts with no login, orphaned live sessions,
// duplicate installs, a wrapper binary older than its own source -- as one
// on-demand report instead of a fresh debugging session each time.
function diagnose() {
  const lines = [];
  const ok = s => lines.push('✓ ' + s);
  const warn = s => lines.push('⚠ ' + s);

  try {
    const st = fs.statSync(LOCK_PATH);
    const ageSec = Math.round((Date.now() - st.mtimeMs) / 1000);
    if (ageSec > 20) warn(`Identity lock file is ${ageSec}s old (stale-timeout is 20s) — likely left behind by a crashed process; it will self-clear on the next switch.`);
    else warn(`Identity lock is currently held (created ${ageSec}s ago) — a switch may be in progress right now.`);
  } catch { ok('No stale identity lock.'); }

  const vaults = listVaults();
  const noLogin = vaults.filter(v => !hasLogin(v.dir));
  if (noLogin.length) warn(`${noLogin.length} account(s) with no login yet: ${noLogin.map(v => v.name).join(', ')}.`);
  else ok(`All ${vaults.length} account(s) have a login.`);

  let orphans = 0, liveCount = 0;
  try {
    const liveRoot = path.join(ROOT, '_live');
    for (const key of fs.readdirSync(liveRoot)) {
      const markerPath = path.join(liveRoot, key, '.represents-vault');
      if (!fs.existsSync(markerPath)) continue;
      liveCount++;
      const vaultDir = fs.readFileSync(markerPath, 'utf8').trim();
      if (!fs.existsSync(vaultDir)) orphans++;
    }
  } catch { /* no live dirs yet */ }
  if (orphans) warn(`${orphans} of ${liveCount} live chat session(s) point at a vault that no longer exists (its profile was probably deleted).`);
  else ok(`${liveCount} live chat session(s), none orphaned.`);

  try {
    const count = fs.readdirSync(backupsRoot()).length;
    ok(`${count} backup snapshot(s) under _backups/ (auto-pruned to 8 most recent per account).`);
  } catch { /* none yet */ }

  try {
    const extRoot = path.join(HOME, '.vscode', 'extensions');
    const dupes = fs.readdirSync(extRoot).filter(d => d.startsWith('local.claude-samechat-switcher-'));
    if (dupes.length > 1) warn(`${dupes.length} copies of this extension are installed side-by-side (${dupes.join(', ')}) — only one is actually active; the others are stale leftovers that can hide which code is really running.`);
    else ok('Only one copy of this extension is installed.');
  } catch { /* non-standard extensions location */ }

  try {
    const binDir = path.join(ROOT, '_bin');
    const stray = fs.readdirSync(binDir).filter(f => /wrapper.*(BROKEN|\.bak|\.old)/i.test(f));
    if (stray.length) warn(`Stray wrapper build artifact(s) in _bin/: ${stray.join(', ')}.`);
    else ok('No stray wrapper build artifacts.');

    const csPath = path.join(binDir, 'claude-wrapper-native.cs');
    const exePath = path.join(binDir, 'claude-wrapper-native-locked.exe');
    if (fs.existsSync(csPath) && fs.existsSync(exePath)) {
      if (fs.statSync(csPath).mtimeMs > fs.statSync(exePath).mtimeMs) {
        warn('claude-wrapper-native.cs has been edited more recently than the compiled claude-wrapper-native-locked.exe — rebuild it, or the running wrapper is out of date with its own source.');
      } else {
        ok('Wrapper exe is up to date with its source.');
      }
    }
  } catch { /* _bin not found */ }

  const channel = getOutputChannel();
  channel.clear();
  channel.appendLine('Claude Same-Chat Switcher — diagnostics');
  channel.appendLine('');
  for (const l of lines) channel.appendLine(l);
  channel.show(true);
}

let outputChannel;
function getOutputChannel() {
  if (!outputChannel) outputChannel = vscode.window.createOutputChannel('Claude Same-Chat Switcher');
  return outputChannel;
}

let statusBarItem;
function updateStatusBar() {
  if (!statusBarItem) return;
  watchLiveRoot();
  const info = currentLiveInfo();
  if (!info || !info.active) {
    statusBarItem.text = '$(arrow-swap) Claude chat: n/a';
  } else {
    statusBarItem.text = `$(arrow-swap) Claude chat: ${info.name}`;
  }
  statusBarItem.show();
}

let liveWatcher;
let statusRefreshTimer;
function scheduleStatusRefresh() {
  if (statusRefreshTimer) return;
  statusRefreshTimer = setTimeout(() => {
    statusRefreshTimer = undefined;
    updateStatusBar();
  }, 150);
}

// Keeps the status bar correct even when a DIFFERENT VS Code window switches
// the account for a folder this window also has open. Without this, only
// this window's own folder/editor-change events ever trigger a refresh, so a
// switch made elsewhere could sit stale here indefinitely. Self-heals: if
// _live/ doesn't exist yet (no chat started anywhere), it just retries next
// time the status bar refreshes for any other reason.
function watchLiveRoot() {
  if (liveWatcher) return;
  try {
    const liveRoot = path.join(ROOT, '_live');
    if (!fs.existsSync(liveRoot)) return;
    liveWatcher = fs.watch(liveRoot, { recursive: true }, () => scheduleStatusRefresh());
    liveWatcher.on('error', () => {
      try { liveWatcher.close(); } catch { /* ignore */ }
      liveWatcher = undefined;
    });
  } catch { /* recursive watch unsupported here; passive refresh triggers still work */ }
}

let binWatcher;
let rateLimitOffset = null;

function checkRateLimitEvents() {
  try {
    const st = fs.statSync(RATE_LIMIT_LOG);
    if (rateLimitOffset === null) { rateLimitOffset = st.size; return; } // don't replay history from before this window started watching
    if (st.size <= rateLimitOffset) { rateLimitOffset = st.size; return; }
    const fd = fs.openSync(RATE_LIMIT_LOG, 'r');
    const len = st.size - rateLimitOffset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, rateLimitOffset);
    fs.closeSync(fd);
    rateLimitOffset = st.size;

    const folder = currentFolder();
    if (!folder) return;
    const myKey = folderKey(folder);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.folderKey === myKey) onRateLimitDetected();
    }
  } catch { /* log doesn't exist yet -- nothing detected so far */ }
}

function onRateLimitDetected() {
  vscode.window.showWarningMessage(
    "Claude's output in this chat looked like a usage/rate limit message. Switch to another account?",
    'Switch account', 'Dismiss'
  ).then(choice => { if (choice === 'Switch account') switchThisChat(); });
}

function watchBinDir() {
  if (binWatcher) return;
  try {
    const binDir = path.join(ROOT, '_bin');
    if (!fs.existsSync(binDir)) return;
    binWatcher = fs.watch(binDir, (eventType, filename) => {
      if (filename === 'rate-limit-events.jsonl') checkRateLimitEvents();
    });
    binWatcher.on('error', () => {
      try { binWatcher.close(); } catch { /* ignore */ }
      binWatcher = undefined;
    });
  } catch { /* watch unsupported; rate-limit prompts just won't fire live */ }
}

function activate(context) {
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.switchThisChat', switchThisChat));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.showStatus', showStatus));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.addAccount', addAccount));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.deleteProfile', deleteProfile));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.backupLogins', backupLogins));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.openProfilesFolder', openProfilesFolder));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.diagnose', diagnose));

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  statusBarItem.command = 'claudeSamechat.switchThisChat';
  statusBarItem.tooltip = 'Switch which account THIS chat authenticates as (same window, no new chat)';
  context.subscriptions.push(statusBarItem);
  updateStatusBar();
  watchBinDir();

  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(updateStatusBar));
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(updateStatusBar));
  context.subscriptions.push({ dispose: () => { if (liveWatcher) liveWatcher.close(); if (binWatcher) binWatcher.close(); } });
}

function deactivate() {}

module.exports = { activate, deactivate };
