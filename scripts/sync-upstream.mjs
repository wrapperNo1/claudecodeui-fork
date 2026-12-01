#!/usr/bin/env node
// Private-fork updater: merges siteboon/claudecodeui (remote `upstream`) into this fork's main,
// reinstalls dependencies when the lockfile changed, rebuilds, and pushes the merged main to `origin`.
// A merge conflict aborts cleanly and leaves the running build untouched. Restart the server afterwards.
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (command, options = {}) => {
  console.log(`> ${command}`);
  return execSync(command, { cwd: root, stdio: 'inherit', ...options });
};
const read = (command) => execSync(command, { cwd: root, encoding: 'utf8' }).trim();

try {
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
  } catch (error) {
    run('git merge --abort', { stdio: 'ignore' });
    throw new Error('Merge conflict with upstream/main. Aborted; resolve it manually with `git merge upstream/main`.');
  }

  const after = read('git rev-parse HEAD');
  const lockChanged = before !== after && read(`git diff --name-only ${before} ${after} -- package-lock.json`) !== '';
  if (lockChanged) run('npm ci --no-audit --no-fund');
  run('npm run build');

  try {
    run('git push origin main');
  } catch {
    console.warn('Push to origin failed; the update is applied locally. Push main manually to back it up.');
  }
  console.log(before === after ? 'Already up to date with upstream. Rebuilt.' : `Updated ${before.slice(0, 8)} -> ${after.slice(0, 8)}.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
