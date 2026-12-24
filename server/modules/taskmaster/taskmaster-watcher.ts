import path from 'node:path';

import chokidar, { type ChokidarOptions, type FSWatcher } from 'chokidar';

/**
 * Watches each viewed project's `.taskmaster` folder and reports changes.
 *
 * The Tasks panel only refreshed after edits made through its own routes
 * (add/update task, parse PRD), which broadcast `taskmaster-tasks-updated`.
 * Edits made by a chat session, the `task-master` CLI or the TaskMaster MCP
 * server write `tasks/tasks.json` directly, so the panel stayed stale until a
 * page reload. A watcher per project closes that gap.
 *
 * A project is watched from the first time its tasks are requested (the panel
 * opened it) until the server stops. The set is capped; the least recently
 * requested project is dropped first.
 */

type TaskmasterWatcherDependencies = {
  onTasksChanged(projectId: string): void;
  createWatcher?(paths: string[], options: ChokidarOptions): FSWatcher;
  debounceMs?: number;
  maxProjects?: number;
};

type WatchedProject = {
  projectPath: string;
  watcher: FSWatcher;
  timer: NodeJS.Timeout | null;
};

export type TaskmasterWatcher = {
  /** Starts watching (or refreshes the recency of) a project. Safe to call on every request. */
  watchProject(projectId: string, projectPath: string): void;
  /** Number of projects currently watched (for tests). */
  size(): number;
  close(): Promise<void>;
};

const DEFAULT_DEBOUNCE_MS = 400;
const DEFAULT_MAX_PROJECTS = 20;

/** Only task data matters: tasks/*.json and state.json (holds the current tag). */
function isRelevantPath(taskMasterPath: string, changedPath: string): boolean {
  const relative = path.relative(taskMasterPath, changedPath);
  if (relative === 'state.json') return true;
  const [first, ...rest] = relative.split(path.sep);
  return first === 'tasks' && rest.length === 1 && rest[0].endsWith('.json');
}

export function createTaskmasterWatcher(dependencies: TaskmasterWatcherDependencies): TaskmasterWatcher {
  const debounceMs = dependencies.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const maxProjects = dependencies.maxProjects ?? DEFAULT_MAX_PROJECTS;
  const createWatcher = dependencies.createWatcher
    ?? ((paths: string[], options: ChokidarOptions) => chokidar.watch(paths, options));
  // Map keeps insertion order; re-inserting on access makes it an LRU.
  const projects = new Map<string, WatchedProject>();

  function stop(projectId: string): void {
    const entry = projects.get(projectId);
    if (!entry) return;
    projects.delete(projectId);
    if (entry.timer) clearTimeout(entry.timer);
    void entry.watcher.close().catch(() => undefined);
  }

  function schedule(projectId: string): void {
    const entry = projects.get(projectId);
    if (!entry) return;
    // TaskMaster rewrites tasks.json and state.json in quick succession; one refresh is enough.
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      dependencies.onTasksChanged(projectId);
    }, debounceMs);
  }

  function watchProject(projectId: string, projectPath: string): void {
    const existing = projects.get(projectId);
    if (existing && existing.projectPath === projectPath) {
      projects.delete(projectId);
      projects.set(projectId, existing);
      return;
    }
    if (existing) stop(projectId);

    const taskMasterPath = path.join(projectPath, '.taskmaster');
    const watcher = createWatcher(
      [path.join(taskMasterPath, 'tasks'), path.join(taskMasterPath, 'state.json')],
      { ignoreInitial: true, depth: 0, persistent: true },
    );
    watcher.on('all', (_event: string, changedPath: string) => {
      if (isRelevantPath(taskMasterPath, changedPath)) schedule(projectId);
    });
    // A missing folder or a permission error must never take the server down.
    watcher.on('error', (error: unknown) => {
      console.warn(`[taskmaster-watcher] ${projectId}:`, error instanceof Error ? error.message : error);
    });
    projects.set(projectId, { projectPath, watcher, timer: null });

    while (projects.size > maxProjects) {
      const oldest = projects.keys().next().value;
      if (oldest === undefined) break;
      stop(oldest);
    }
  }

  return {
    watchProject,
    size: () => projects.size,
    async close() {
      for (const projectId of [...projects.keys()]) stop(projectId);
    },
  };
}
