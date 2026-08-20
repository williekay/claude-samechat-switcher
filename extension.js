const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const HOME = os.homedir();
const ROOT = path.join(HOME, '.claude-profiles');
const DEFAULT_VAULT = path.join(HOME, '.claude');
const LOCK_PATH = path.join(ROOT, '_bin', '.identity.lock');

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

function currentFolder() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  return folders[0].uri.fsPath;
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

function switchThisChat() {
  const folder = currentFolder();
  if (!folder) {
    vscode.window.showErrorMessage('Open a folder first — this switches the account for the chat tied to the current workspace folder.');
    return;
  }
  const liveDir = liveDirFor(folder);
  const markerPath = path.join(liveDir, '.represents-vault');
  if (!fs.existsSync(markerPath)) {
    vscode.window.showWarningMessage(
      'No active Claude chat found for this folder yet. Start a chat first, or add a saved account now.',
      'Add account'
    ).then(choice => { if (choice === 'Add account') addAccount(); });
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

  vscode.window.showQuickPick(items, {
    title: 'Switch this chat to which account? (takes effect on your NEXT message, same chat)',
    placeHolder: 'Choose an account',
  }).then(pick => {
    if (!pick) return;
    if (pick.addAccount) {
      addAccount();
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

      const targetCreds = path.join(pick.vault.dir, '.credentials.json');
      const targetClaudeJson = path.join(pick.vault.dir, '.claude.json');
      if (looksLikeValidCredentials(targetCreds)) safeCopyFile(targetCreds, path.join(liveDir, '.credentials.json'));
      if (looksLikeValidClaudeJson(targetClaudeJson)) safeCopyFile(targetClaudeJson, path.join(liveDir, '.claude.json'));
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
  });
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
    return `${marker}${v.name}${v.email ? ' (' + v.email + ')' : ''} — ${hasLogin(v.dir) ? 'logged in' : 'no login'}`;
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

let statusBarItem;
function updateStatusBar() {
  if (!statusBarItem) return;
  const info = currentLiveInfo();
  if (!info || !info.active) {
    statusBarItem.text = '$(arrow-swap) Claude chat: n/a';
  } else {
    statusBarItem.text = `$(arrow-swap) Claude chat: ${info.name}`;
  }
  statusBarItem.show();
}

function activate(context) {
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.switchThisChat', switchThisChat));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.showStatus', showStatus));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.addAccount', addAccount));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.deleteProfile', deleteProfile));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.backupLogins', backupLogins));
  context.subscriptions.push(vscode.commands.registerCommand('claudeSamechat.openProfilesFolder', openProfilesFolder));

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  statusBarItem.command = 'claudeSamechat.switchThisChat';
  statusBarItem.tooltip = 'Switch which account THIS chat authenticates as (same window, no new chat)';
  context.subscriptions.push(statusBarItem);
  updateStatusBar();

  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(updateStatusBar));
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(updateStatusBar));
}

function deactivate() {}

module.exports = { activate, deactivate };
