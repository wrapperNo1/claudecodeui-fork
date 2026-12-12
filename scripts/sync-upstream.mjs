#!/usr/bin/env node
// Private-fork updater: merges siteboon/claudecodeui (remote `upstream`) into this fork's main,
// reinstalls dependencies when needed, rebuilds, and pushes the merged main to `origin`.
//
// Phase 1 (default): fetch + merge. A merge conflict aborts cleanly and changes nothing.
//   - Dependencies unchanged: build in place and push. The running server keeps working; restart it afterwards.
//   - Dependencies changed:   `npm ci` cannot run next to a live server (Windows locks the loaded native
//     modules, and a half-finished install breaks the tree), so phase 2 is started detached.
// Phase 2 (`--apply`): holds ~/.cloudcli/update.lock (the Windows wrapper waits while it exists), stops the
//   server, runs `npm ci` + build, rolls back to the pre-merge commit if that fails, pushes, releases the lock.
//
// Flags: --inline   run everything in this process (server already stopped, e.g. from a terminal)
//        --apply    phase 2 only (internal; needs --before <sha>)
// Env:   CLOUDCLI_SERVER_PID  pid of the running server to stop in phase 2 (set by the server's Update button)
//        CLOUDCLI_START_COMMAND  optional command run after phase 2 to start the server again (Linux/systemd:
//                                e.g. `systemctl --user start cloudcli`); on Windows the wrapper restarts it.
import { execSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const flagValue = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const dataDir = path.join(os.homedir(), '.cloudcli');
const lockFile = path.join(dataDir, 'update.lock');
const logFile = path.join(dataDir, 'update.log');
const stampFile = path.join(root, 'node_modules', '.sync-lockfile-hash');
const lockfilePath = path.join(root, 'package-lock.json');

const log = (message) => {
  const line = `${new Date().toISOString()}  ${message}`;
  console.log(message);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(logFile, `${line}\n`);
  } catch { /* logging is best effort */ }
};
const run = (command, options = {}) => {
  log(`> ${command}`);
  return execSync(command, { cwd: root, stdio: 'inherit', ...options });
};
const read = (command) => execSync(command, { cwd: root, encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const lockfileHash = () => createHash('sha256').update(fs.readFileSync(lockfilePath)).digest('hex');
const writeStamp = () => fs.writeFileSync(stampFile, lockfileHash());

/** True when node_modules does not match package-lock.json (state based, so a retry after a half-done update still repairs it). */
function needsInstall() {
  const healthy = fs.existsSync(path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'vite.cmd' : 'vite'));
  if (!healthy) return true;
  if (fs.existsSync(stampFile)) return fs.readFileSync(stampFile, 'utf8').trim() !== lockfileHash();
  return false; // healthy tree without a stamp (first run after this fix): trust it, then stamp it
}

function installAndBuild() {
  run('npm ci --no-audit --no-fund');
  writeStamp();
  run('npm run build');
}

function pushOrigin() {
  try {
    // Never block on a credential prompt (the server has no terminal): fail fast and report instead.
    run('git push origin main', { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });
  } catch {
    log('Push to origin failed; the update is applied locally. Push main manually to back it up.');
  }
}

function stopServer(pid) {
  if (!pid) return;
  log(`Stopping server (pid ${pid}).`);
  try {
    if (process.platform === 'win32') execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
    else process.kill(Number(pid), 'SIGTERM');
  } catch { /* already gone */ }
}

async function apply(before) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(lockFile, String(Date.now()));
  let ok = false;
  try {
    await sleep(3000); // let the HTTP response that started us finish
    stopServer(process.env.CLOUDCLI_SERVER_PID);
    await sleep(3000); // release file handles
    try {
      installAndBuild();
      ok = true;
    } catch (error) {
      log(`Update failed (${error instanceof Error ? error.message : String(error)}); rolling back to ${before.slice(0, 8)}.`);
      run(`git reset --hard ${before}`);
      installAndBuild();
    }
    if (ok) pushOrigin();
  } catch (error) {
    log(`Rollback failed too: ${error instanceof Error ? error.message : String(error)}. Fix manually: npm ci && npm run build.`);
  } finally {
    fs.rmSync(lockFile, { force: true });
    log(ok ? 'Update applied. Releasing the start lock.' : 'Update did NOT apply (rolled back). Releasing the start lock.');
    if (process.env.CLOUDCLI_START_COMMAND) {
      try { execSync(process.env.CLOUDCLI_START_COMMAND, { stdio: 'inherit' }); } catch (error) { log(`Start command failed: ${String(error)}`); }
    }
  }
  process.exit(ok ? 0 : 1);
}

/** Starts phase 2 so it survives the server being stopped (on Windows, outside the server's process tree). */
function spawnDetachedApply(before) {
  const script = fileURLToPath(import.meta.url);
  const childArgs = [script, '--apply', '--before', before];
  if (process.platform === 'win32') {
    const quoted = childArgs.map((a) => `'${a.replace(/'/g, "''")}'`).join(',');
    const command = `Start-Process -WindowStyle Hidden -FilePath '${process.execPath.replace(/'/g, "''")}' -ArgumentList ${quoted} -WorkingDirectory '${root.replace(/'/g, "''")}'`;
    // Must wait for powershell to finish: if this process exits first, Windows tears powershell down before
    // Start-Process has launched the helper (the helper then never runs).
    const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { stdio: 'ignore', windowsHide: true });
    if (result.status !== 0) throw new Error(`Could not start the background updater (powershell exit ${result.status}).`);
  } else {
    spawn(process.execPath, childArgs, { cwd: root, detached: true, stdio: 'ignore' }).unref();
  }
}

try {
  if (flag('--apply')) {
    const before = flagValue('--before');
    if (!before) throw new Error('--apply needs --before <sha>.');
    await apply(before);
  }

  if (read('git status --porcelain --untracked-files=no')) {
    throw new Error('Working tree has uncommitted changes; commit or stash them first.');
  }
  run('git checkout main');
  try {
    run('git pull --ff-only origin main');
  } catch {
    console.warn('Could not fast-forward from origin (offline or diverged); continuing with the local main.');
  }

  const before = read('git rev-parse HEAD');
  run('git fetch upstream --tags');
  try {
    run('git merge upstream/main --no-edit');
  } catch {
    run('git merge --abort', { stdio: 'ignore' });
    throw new Error('Merge conflict with upstream/main. Aborted; resolve it manually with `git merge upstream/main`.');
  }
  const after = read('git rev-parse HEAD');
  const summary = before === after ? 'Already up to date with upstream.' : `Updated ${before.slice(0, 8)} -> ${after.slice(0, 8)}.`;

  if (!needsInstall()) {
    run('npm run build');
    if (!fs.existsSync(stampFile)) writeStamp();
    pushOrigin();
    console.log(`${summary} Rebuilt. Restart the server to apply.`);
  } else if (flag('--inline')) {
    installAndBuild();
    pushOrigin();
    console.log(`${summary} Dependencies reinstalled and rebuilt. Start the server.`);
  } else {
    spawnDetachedApply(before);
    log(`${summary} Dependencies changed: the server will stop, reinstall, rebuild and restart on its own in a few minutes (log: ${logFile}).`);
  }
} catch (error) {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
