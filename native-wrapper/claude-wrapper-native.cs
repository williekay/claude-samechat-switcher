// claude-wrapper-native.exe — native Windows process wrapper for the official
// Claude Code VS Code extension (claudeCode.claudeProcessWrapper setting).
//
// The official extension invokes: claude-wrapper-native.exe <real-claude-binary> [args...]
// via a raw CreateProcess call (no shell), which cannot run claude-wrapper.sh
// directly on plain Windows. This exe reimplements the same routing rules as
// ~/.claude-profiles/_bin/profile-env.sh natively, then launches the real
// binary with full stdio passthrough and forwards its exit code.
//
// Precedence (matches profile-env.sh):
//   1. CLAUDE_CONFIG_DIR already set  -> respected untouched
//   2. CLAUDE_PROFILE=<name>          -> that profile
//   3. nearest .claude-profile file from cwd up to home
//   4. longest matching prefix in map.conf
//   5. default account (no CLAUDE_CONFIG_DIR set)
//
// Not managed by the Account Switcher extension; safe to regenerate by
// re-running the build command if map.conf's location ever changes.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

class ClaudeWrapperNative
{
    // Resolved once from the environment rather than hardcoded, so this binary
    // isn't tied to one machine's user account.
    static readonly string Home = Environment.GetEnvironmentVariable("USERPROFILE") ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    static readonly string Root = Path.Combine(Home, ".claude-profiles");

    static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--diag-map")
        {
            string mapFile2 = Path.Combine(Root, "map.conf");
            Console.WriteLine("cwd=" + Environment.CurrentDirectory);
            string cwd2 = Path.GetFullPath(Environment.CurrentDirectory).TrimEnd('\\');
            foreach (var rawLine in File.ReadAllLines(mapFile2))
            {
                string line = rawLine.TrimEnd('\r');
                if (line.Length == 0 || line.TrimStart().StartsWith("#")) continue;
                int sep = line.IndexOf('|');
                if (sep < 0) { Console.WriteLine("NO-PIPE: [" + line + "]"); continue; }
                string prefix = line.Substring(0, sep).Trim();
                string profile = line.Substring(sep + 1).Trim();
                prefix = prefix.TrimEnd('\\', '/');
                bool m = string.Equals(cwd2, prefix, StringComparison.OrdinalIgnoreCase)
                    || cwd2.StartsWith(prefix + "\\", StringComparison.OrdinalIgnoreCase)
                    || cwd2.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase);
                Console.WriteLine("prefix=[" + prefix + "] len=" + prefix.Length + " profile=[" + profile + "] match=" + m);
            }
            Console.WriteLine("RESOLVED=" + ResolveProfile(Root, Home));
            return 0;
        }
        if (args.Length < 1)
        {
            Console.Error.WriteLine("claude-wrapper-native: expected the Claude binary as first argument.");
            return 127;
        }

        string realBinary = args[0];
        string[] realArgs = new string[args.Length - 1];
        Array.Copy(args, 1, realArgs, 0, realArgs.Length);

        string configDir = Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR");
        bool ownRouting = string.IsNullOrEmpty(configDir);

        string vaultDir = Path.Combine(Home, ".claude");
        string folderKey = null;
        if (ownRouting)
        {
            string resolvedName = ResolveProfile(Root, Home);
            if (!string.IsNullOrEmpty(resolvedName))
            {
                string label = ReadFirstLine(Path.Combine(Root, "_default.label"));
                bool isDefault = string.Equals(resolvedName, "default", StringComparison.OrdinalIgnoreCase)
                    || (!string.IsNullOrEmpty(label) && string.Equals(resolvedName, label, StringComparison.Ordinal));
                if (!isDefault)
                {
                    string profileDir = Path.Combine(Root, resolvedName);
                    if (Directory.Exists(profileDir))
                        vaultDir = profileDir;
                    else
                        Console.Error.WriteLine("claude-profiles: unknown profile '" + resolvedName + "'; using default account");
                }
            }

            // Stage a per-folder "live" copy so mid-chat account switches (via the
            // companion switch-account extension) only ever touch this one chat's
            // process, never the vault or any other concurrently-open chat.
            try
            {
                folderKey = Sha1Hex16(Environment.CurrentDirectory.ToLowerInvariant());
                configDir = EnsureLiveDir(Root, folderKey, vaultDir);
                if (string.IsNullOrEmpty(configDir))
                    configDir = vaultDir;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("claude-wrapper-native: live staging failed (" + ex.Message + "); using vault directly");
                configDir = vaultDir;
            }

            // The folder-key hash is a pure function of the OS-reported cwd string;
            // if that string ever shifts (rename, drive remap, case-normalization
            // change) a session created under the old hash becomes unreachable from
            // the new one, and --resume fails with "No conversation found". Before
            // launching, make sure a requested --resume session's transcript is
            // actually present under the resolved live dir; if not, look for it in
            // sibling live dirs and vaults and pull it over.
            try
            {
                RecoverResumeSessionIfMissing(Root, configDir, realArgs);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("claude-wrapper-native: resume recovery check failed (" + ex.Message + ")");
            }
        }

        LogBreadcrumb(Root, configDir);

        var psi = new ProcessStartInfo
        {
            FileName = realBinary,
            Arguments = BuildArgumentString(realArgs),
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        if (!string.IsNullOrEmpty(configDir))
            psi.EnvironmentVariables["CLAUDE_CONFIG_DIR"] = configDir;

        // Best-effort: Anthropic doesn't expose a structured "you're rate
        // limited" signal anywhere on disk, so the only place that
        // information genuinely exists is in the CLI's own output. Scan it
        // as it passes through and drop a breadcrumb the extension can react
        // to (offer a one-click account switch) -- never alters the stream.
        Action<byte[], int> rateLimitScan = (ownRouting && !string.IsNullOrEmpty(folderKey))
            ? MakeRateLimitScanner(Root, folderKey, vaultDir)
            : null;

        try
        {
            using (var proc = Process.Start(psi))
            {
                var stdinThread = new Thread(() => PumpStream(Console.OpenStandardInput(), proc.StandardInput.BaseStream, null));
                stdinThread.IsBackground = true;
                stdinThread.Start();

                var stdoutThread = new Thread(() => PumpStream(proc.StandardOutput.BaseStream, Console.OpenStandardOutput(), rateLimitScan));
                stdoutThread.Start();

                var stderrThread = new Thread(() => PumpStream(proc.StandardError.BaseStream, Console.OpenStandardError(), rateLimitScan));
                stderrThread.Start();

                proc.WaitForExit();
                stdoutThread.Join();
                stderrThread.Join();
                return proc.ExitCode;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("claude-wrapper-native: failed to launch '" + realBinary + "': " + ex.Message);
            return 127;
        }
    }

    static void PumpStream(Stream src, Stream dst, Action<byte[], int> onChunk)
    {
        try
        {
            byte[] buffer = new byte[8192];
            int n;
            while ((n = src.Read(buffer, 0, buffer.Length)) > 0)
            {
                dst.Write(buffer, 0, n);
                dst.Flush();
                if (onChunk != null)
                {
                    try { onChunk(buffer, n); } catch { }
                }
            }
        }
        catch { }
    }

    static readonly string[] RateLimitPhrases = new[]
    {
        "rate limit",
        "usage limit",
        "quota exceeded",
        "limit reached",
    };

    // Returns a closure that accumulates a rolling window of recently-seen
    // output text (across both stdout and stderr, hence the lock -- both
    // pump threads call into the same scanner) and drops a breadcrumb at
    // most once a minute if a rate-limit phrase appears in it.
    static Action<byte[], int> MakeRateLimitScanner(string root, string folderKey, string vaultDir)
    {
        var sb = new StringBuilder();
        DateTime lastHit = DateTime.MinValue;
        return (buffer, n) =>
        {
            bool hit = false;
            lock (sb)
            {
                sb.Append(Encoding.UTF8.GetString(buffer, 0, n));
                if (sb.Length > 4000)
                    sb.Remove(0, sb.Length - 4000);
                string lower = sb.ToString().ToLowerInvariant();
                foreach (var phrase in RateLimitPhrases)
                {
                    if (lower.Contains(phrase)) { hit = true; break; }
                }
                if (hit)
                {
                    if ((DateTime.UtcNow - lastHit).TotalSeconds <= 60) hit = false;
                    else lastHit = DateTime.UtcNow;
                }
            }
            if (hit) RecordRateLimitEvent(root, folderKey, vaultDir);
        };
    }

    static void RecordRateLimitEvent(string root, string folderKey, string vaultDir)
    {
        try
        {
            string path = Path.Combine(root, "_bin", "rate-limit-events.jsonl");
            string line = "{\"ts\":\"" + DateTime.UtcNow.ToString("o") + "\",\"folderKey\":\"" + folderKey +
                "\",\"vault\":\"" + vaultDir.Replace("\\", "\\\\") + "\"}";
            File.AppendAllText(path, line + Environment.NewLine);

            var lines = File.ReadAllLines(path);
            if (lines.Length > 200)
            {
                var trimmed = new string[100];
                Array.Copy(lines, lines.Length - 100, trimmed, 0, 100);
                File.WriteAllLines(path, trimmed);
            }
        }
        catch { }
    }

    static string ResolveProfile(string root, string home)
    {
        string profileEnv = Environment.GetEnvironmentVariable("CLAUDE_PROFILE");
        if (!string.IsNullOrEmpty(profileEnv))
            return profileEnv.Trim();

        string d = Environment.CurrentDirectory;
        try { d = Path.GetFullPath(d); } catch { }

        while (true)
        {
            string candidate = Path.Combine(d, ".claude-profile");
            if (File.Exists(candidate))
            {
                string name = ReadFirstLine(candidate);
                if (!string.IsNullOrEmpty(name))
                    return name.Trim();
                break;
            }
            bool atBoundary = string.Equals(d.TrimEnd('\\'), home.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
            string parent = null;
            try { parent = Path.GetDirectoryName(d); } catch { }
            if (atBoundary || string.IsNullOrEmpty(parent))
                break;
            d = parent;
        }

        string mapFile = Path.Combine(root, "map.conf");
        if (!File.Exists(mapFile))
            return null;

        string cwd = Environment.CurrentDirectory;
        try { cwd = Path.GetFullPath(cwd); } catch { }
        string cwdTrim = cwd.TrimEnd('\\');

        string best = null;
        int bestLen = -1;
        foreach (var rawLine in File.ReadAllLines(mapFile))
        {
            string line = rawLine.TrimEnd('\r');
            if (line.Length == 0 || line.TrimStart().StartsWith("#"))
                continue;
            int sep = line.IndexOf('|');
            if (sep < 0) continue;
            string prefix = line.Substring(0, sep).Trim();
            string profile = line.Substring(sep + 1).Trim();
            if (prefix.Length == 0) continue;
            if (prefix.StartsWith("~"))
                prefix = home + prefix.Substring(1);
            prefix = prefix.TrimEnd('\\', '/');
            if (prefix.Length == 0) continue;

            bool matches = string.Equals(cwdTrim, prefix, StringComparison.OrdinalIgnoreCase)
                || cwdTrim.StartsWith(prefix + "\\", StringComparison.OrdinalIgnoreCase)
                || cwdTrim.StartsWith(prefix + "/", StringComparison.OrdinalIgnoreCase);

            if (matches && prefix.Length > bestLen)
            {
                best = profile;
                bestLen = prefix.Length;
            }
        }
        return best;
    }

    // Ensures ~/.claude-profiles/_live/<folderKey> exists as a full, independent
    // CLAUDE_CONFIG_DIR (its own projects/sessions/settings), and that its two
    // identity files (.credentials.json, .claude.json) currently match vaultDir.
    // - First time for this folder: full clone of vaultDir.
    // - Later times (a new chat starting): sync any refreshed token in the live
    //   copy back to whichever vault it last represented (best-effort, keeps
    //   that vault's own token from going stale), then re-stamp identity to
    //   match this new chat's resolved vaultDir. Session history under
    //   projects/ is left alone, so it accumulates per-folder across chats.
    // Returns null (never partially applies) if the cross-process identity
    // lock can't be acquired in time -- caller falls back to using vaultDir
    // directly for this one chat rather than risking an unlocked read/write.
    static string EnsureLiveDir(string root, string folderKey, string vaultDir)
    {
        string liveDir = Path.Combine(root, "_live", folderKey);
        string markerPath = Path.Combine(liveDir, ".represents-vault");

        string lockToken = AcquireLock(root);
        if (lockToken == null)
        {
            Console.Error.WriteLine("claude-profiles: identity lock busy; using vault directly for this chat");
            return null;
        }
        try
        {
            if (!Directory.Exists(liveDir))
            {
                CopyDirectory(vaultDir, liveDir);
                File.WriteAllText(markerPath, vaultDir);
                return liveDir;
            }

            string currentVault = File.Exists(markerPath) ? File.ReadAllText(markerPath).Trim() : null;
            string liveNorm = Path.GetFullPath(liveDir).TrimEnd('\\');
            if (!string.IsNullOrEmpty(currentVault) && Directory.Exists(currentVault)
                && !string.Equals(Path.GetFullPath(currentVault).TrimEnd('\\'), liveNorm, StringComparison.OrdinalIgnoreCase))
            {
                // Sync back whatever this chat's live copy currently holds into
                // the vault it represents -- but only if it actually looks like
                // a complete, valid identity. Never let a torn/partial read
                // overwrite a real vault. Always back up what's there first.
                string liveCreds = Path.Combine(liveDir, ".credentials.json");
                string liveClaudeJson = Path.Combine(liveDir, ".claude.json");
                if (LooksLikeValidCredentials(liveCreds))
                {
                    BackupVaultFile(root, currentVault, ".credentials.json");
                    SafeCopyFile(liveCreds, Path.Combine(currentVault, ".credentials.json"));
                }
                if (LooksLikeValidClaudeJson(liveClaudeJson))
                {
                    BackupVaultFile(root, currentVault, ".claude.json");
                    SafeCopyFile(liveClaudeJson, Path.Combine(currentVault, ".claude.json"));
                }
            }

            // If the newly-resolved profile has no valid login yet, do NOT
            // restamp the marker to point at it -- that would leave this
            // chat's live credentials silently unchanged while claiming (via
            // the marker the extension reads) that it's now on a different,
            // login-less account. Bail out and let the caller fall back to
            // using vaultDir directly for this one process instead.
            string vaultCreds = Path.Combine(vaultDir, ".credentials.json");
            string vaultClaudeJson = Path.Combine(vaultDir, ".claude.json");
            if (!LooksLikeValidCredentials(vaultCreds) || !LooksLikeValidClaudeJson(vaultClaudeJson))
            {
                Console.Error.WriteLine("claude-profiles: profile '" + vaultDir + "' has no valid login yet; using it directly for this chat instead of restaging the live copy");
                return null;
            }
            SafeCopyFile(vaultCreds, Path.Combine(liveDir, ".credentials.json"));
            SafeCopyFile(vaultClaudeJson, Path.Combine(liveDir, ".claude.json"));

            File.WriteAllText(markerPath, vaultDir);
            return liveDir;
        }
        finally
        {
            ReleaseLock(root, lockToken);
        }
    }

    // Cross-process lock: both this wrapper and the companion VS Code
    // extension acquire the SAME lock file before touching any identity file
    // (vault or live), serializing all such reads/writes system-wide. Six
    // concurrent chats racing on unlocked identity files is exactly what
    // corrupted real vault data before this existed -- this is the fix.
    static string AcquireLock(string root, int maxWaitMs = 8000, int staleMs = 20000)
    {
        string lockPath = Path.Combine(root, "_bin", ".identity.lock");
        string token = Guid.NewGuid().ToString("N");
        var sw = Stopwatch.StartNew();
        while (true)
        {
            try
            {
                using (var fs = new FileStream(lockPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                using (var w = new StreamWriter(fs))
                    w.Write(token);
                return token;
            }
            catch (IOException)
            {
                try
                {
                    if (File.Exists(lockPath) && (DateTime.UtcNow - File.GetLastWriteTimeUtc(lockPath)).TotalMilliseconds > staleMs)
                    {
                        File.Delete(lockPath);
                        continue;
                    }
                }
                catch { }
                if (sw.ElapsedMilliseconds > maxWaitMs)
                    return null;
                Thread.Sleep(120);
            }
        }
    }

    static void ReleaseLock(string root, string token)
    {
        if (token == null) return;
        try
        {
            string lockPath = Path.Combine(root, "_bin", ".identity.lock");
            if (File.Exists(lockPath) && File.ReadAllText(lockPath) == token)
                File.Delete(lockPath);
        }
        catch { }
    }

    static bool LooksLikeValidCredentials(string path)
    {
        try
        {
            if (!File.Exists(path)) return false;
            string c = File.ReadAllText(path);
            return c.Length >= 80 && c.TrimStart().StartsWith("{")
                && c.IndexOf("accessToken", StringComparison.Ordinal) >= 0
                && c.IndexOf("refreshToken", StringComparison.Ordinal) >= 0;
        }
        catch { return false; }
    }

    static bool LooksLikeValidClaudeJson(string path)
    {
        try
        {
            if (!File.Exists(path)) return false;
            string c = File.ReadAllText(path);
            return c.Length >= 200 && c.TrimStart().StartsWith("{")
                && c.IndexOf("emailAddress", StringComparison.Ordinal) >= 0;
        }
        catch { return false; }
    }

    // Write-to-temp-then-move so a concurrent reader (another wrapper, or the
    // claude process itself) can never observe a half-written file.
    static void AtomicWriteFile(string dest, byte[] content)
    {
        string tmp = dest + ".tmp-" + Guid.NewGuid().ToString("N");
        File.WriteAllBytes(tmp, content);
        try { if (File.Exists(dest)) File.Delete(dest); } catch { }
        File.Move(tmp, dest);
    }

    static void SafeCopyFile(string src, string dest)
    {
        AtomicWriteFile(dest, File.ReadAllBytes(src));
    }

    // Snapshot a vault's current identity file before we ever overwrite it,
    // so a bad write is always recoverable -- this did not exist before and
    // is exactly what turned the last incident from "fixable" into "lost".
    static void BackupVaultFile(string root, string vaultDir, string fileName)
    {
        try
        {
            string src = Path.Combine(vaultDir, fileName);
            if (!File.Exists(src)) return;
            string label = Path.GetFileName(vaultDir.TrimEnd('\\'));
            if (string.IsNullOrEmpty(label)) label = "default";
            string backupDir = Path.Combine(root, "_backups", label + "-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmssfff"));
            Directory.CreateDirectory(backupDir);
            File.Copy(src, Path.Combine(backupDir, fileName), true);
            PruneOldBackups(root, label, 8);
        }
        catch { }
    }

    static void PruneOldBackups(string root, string label, int keep)
    {
        try
        {
            string backupsRoot = Path.Combine(root, "_backups");
            if (!Directory.Exists(backupsRoot)) return;
            var dirs = new List<string>(Directory.GetDirectories(backupsRoot, label + "-*"));
            dirs.Sort(StringComparer.Ordinal);
            while (dirs.Count > keep)
            {
                try { Directory.Delete(dirs[0], true); } catch { }
                dirs.RemoveAt(0);
            }
        }
        catch { }
    }

    // Matches the Claude CLI's own convention for naming a project's session
    // folder under <configDir>/projects/: cwd with ':' and path separators
    // turned into '-'.
    static string ProjectSlug(string cwd)
    {
        var sb = new StringBuilder(cwd.Length);
        foreach (char c in cwd)
            sb.Append(c == ':' || c == '\\' || c == '/' ? '-' : c);
        return sb.ToString();
    }

    static string FindResumeSessionId(string[] args)
    {
        for (int i = 0; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], "--resume", StringComparison.Ordinal))
                return args[i + 1];
        }
        return null;
    }

    static void RecoverResumeSessionIfMissing(string root, string configDir, string[] args)
    {
        string sessionId = FindResumeSessionId(args);
        if (string.IsNullOrEmpty(sessionId) || string.IsNullOrEmpty(configDir))
            return;

        string projSlug = ProjectSlug(Environment.CurrentDirectory);
        string wantedFile = Path.Combine(Path.Combine(Path.Combine(configDir, "projects"), projSlug), sessionId + ".jsonl");
        if (File.Exists(wantedFile))
            return;

        foreach (string candidateRoot in CandidateConfigDirs(root, configDir))
        {
            string candidateFile = Path.Combine(Path.Combine(Path.Combine(candidateRoot, "projects"), projSlug), sessionId + ".jsonl");
            if (!File.Exists(candidateFile))
                continue;

            Directory.CreateDirectory(Path.GetDirectoryName(wantedFile));
            File.Copy(candidateFile, wantedFile, false);

            string fhSrc = Path.Combine(Path.Combine(candidateRoot, "file-history"), sessionId);
            string fhDst = Path.Combine(Path.Combine(configDir, "file-history"), sessionId);
            if (Directory.Exists(fhSrc) && !Directory.Exists(fhDst))
                CopyDirectory(fhSrc, fhDst);

            Console.Error.WriteLine("claude-profiles: recovered session " + sessionId + " from " + candidateRoot + " (was unreachable from " + configDir + ")");
            LogRecovery(root, sessionId, candidateRoot, configDir);
            return;
        }
    }

    // Every other live dir, plus every named profile vault, plus the default
    // vault -- anywhere EnsureLiveDir could plausibly have written this
    // project's session history under a different folder-key hash.
    static IEnumerable<string> CandidateConfigDirs(string root, string excludeDir)
    {
        string liveRoot = Path.Combine(root, "_live");
        if (Directory.Exists(liveRoot))
        {
            foreach (var dir in Directory.GetDirectories(liveRoot))
            {
                if (!string.Equals(Path.GetFullPath(dir).TrimEnd('\\'), Path.GetFullPath(excludeDir).TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
                    yield return dir;
            }
        }

        if (Directory.Exists(root))
        {
            foreach (var dir in Directory.GetDirectories(root))
            {
                string name = Path.GetFileName(dir);
                if (name.StartsWith("_")) continue;
                if (File.Exists(Path.Combine(dir, "profile.json")))
                    yield return dir;
            }
        }

        string defaultVault = Path.Combine(Home, ".claude");
        if (Directory.Exists(defaultVault))
            yield return defaultVault;
    }

    static void LogRecovery(string root, string sessionId, string from, string to)
    {
        try
        {
            string log = Path.Combine(root, "_bin", "resume-recovery.log");
            string line = DateTime.Now.ToString("yyyy-MM-ddTHH:mm:sszzz") +
                " session=" + sessionId + " from=" + from + " to=" + to + Environment.NewLine;
            File.AppendAllText(log, line);
        }
        catch { }
    }

    static void CopyDirectory(string src, string dst)
    {
        Directory.CreateDirectory(dst);
        foreach (var dir in Directory.GetDirectories(src, "*", SearchOption.AllDirectories))
            Directory.CreateDirectory(dst + dir.Substring(src.Length));
        foreach (var file in Directory.GetFiles(src, "*", SearchOption.AllDirectories))
        {
            try { File.Copy(file, dst + file.Substring(src.Length), true); } catch { }
        }
    }

    static string Sha1Hex16(string s)
    {
        using (var sha1 = System.Security.Cryptography.SHA1.Create())
        {
            byte[] hash = sha1.ComputeHash(Encoding.UTF8.GetBytes(s));
            var sb = new StringBuilder();
            for (int i = 0; i < 8; i++) sb.Append(hash[i].ToString("x2"));
            return sb.ToString();
        }
    }

    static string ReadFirstLine(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            using (var sr = new StreamReader(path))
            {
                string line = sr.ReadLine();
                return line == null ? null : line.TrimEnd('\r');
            }
        }
        catch { return null; }
    }

    static void LogBreadcrumb(string root, string configDir)
    {
        try
        {
            string log = Path.Combine(root, "_bin", "resolve.log");
            string line = DateTime.Now.ToString("yyyy-MM-ddTHH:mm:sszzz") +
                " pwd=" + Environment.CurrentDirectory +
                " config=" + (string.IsNullOrEmpty(configDir) ? "default" : configDir) + Environment.NewLine;
            File.AppendAllText(log, line);

            var lines = File.ReadAllLines(log);
            if (lines.Length > 500)
            {
                var trimmed = new string[250];
                Array.Copy(lines, lines.Length - 250, trimmed, 0, 250);
                File.WriteAllLines(log, trimmed);
            }
        }
        catch { }
    }

    static string BuildArgumentString(string[] args)
    {
        var sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++)
        {
            if (i > 0) sb.Append(' ');
            sb.Append(QuoteArgument(args[i]));
        }
        return sb.ToString();
    }

    static string QuoteArgument(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0)
            return arg;

        var sb = new StringBuilder();
        sb.Append('"');
        for (int i = 0; i < arg.Length; )
        {
            int backslashes = 0;
            while (i < arg.Length && arg[i] == '\\')
            {
                backslashes++;
                i++;
            }
            if (i == arg.Length)
            {
                sb.Append('\\', backslashes * 2);
                break;
            }
            else if (arg[i] == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                i++;
            }
            else
            {
                sb.Append('\\', backslashes);
                sb.Append(arg[i]);
                i++;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }
}
