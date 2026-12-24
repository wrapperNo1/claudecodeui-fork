import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { createTaskmasterWatcher, type TaskmasterWatcher } from '../taskmaster-watcher.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let root = '';
let watcher: TaskmasterWatcher;
const notified: string[] = [];

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'tm-watch-'));
  await mkdir(path.join(root, 'p1', '.taskmaster', 'tasks'), { recursive: true });
  await writeFile(path.join(root, 'p1', '.taskmaster', 'tasks', 'tasks.json'), '{}');
  watcher = createTaskmasterWatcher({
    onTasksChanged: (projectId) => notified.push(projectId),
    debounceMs: 50,
    maxProjects: 2,
  });
});

after(async () => {
  await watcher.close();
  await rm(root, { recursive: true, force: true });
});

test('reports a direct write and an atomic rename of tasks.json once per burst', async () => {
  const tasksDir = path.join(root, 'p1', '.taskmaster', 'tasks');
  watcher.watchProject('p1', path.join(root, 'p1'));
  await sleep(300);
  notified.length = 0;

  await writeFile(path.join(tasksDir, 'tasks.json'), '{"master":{"tasks":[]}}');
  await writeFile(path.join(tasksDir, 'tasks.json.tmp'), '{"master":{"tasks":[{"id":1}]}}');
  await rename(path.join(tasksDir, 'tasks.json.tmp'), path.join(tasksDir, 'tasks.json'));
  await sleep(400);
  assert.deepEqual(notified, ['p1']);
});

test('ignores files outside tasks/*.json and state.json', async () => {
  notified.length = 0;
  await writeFile(path.join(root, 'p1', '.taskmaster', 'config.json'), '{}');
  await sleep(300);
  assert.deepEqual(notified, []);
});

test('caps the number of watched projects, dropping the least recently used', async () => {
  watcher.watchProject('p2', path.join(root, 'p2'));
  watcher.watchProject('p1', path.join(root, 'p1'));
  watcher.watchProject('p3', path.join(root, 'p3'));
  assert.equal(watcher.size(), 2);

  notified.length = 0;
  await writeFile(path.join(root, 'p1', '.taskmaster', 'state.json'), '{"currentTag":"master"}');
  await sleep(400);
  assert.deepEqual(notified, ['p1']);
});
