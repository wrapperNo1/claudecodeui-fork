import assert from 'node:assert/strict';
import test from 'node:test';

import { endRuns, trackRun } from '@/modules/providers/list/claude/claude-live-runs.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

test('a run that exits when stopped is not killed', async () => {
  const calls: string[] = [];
  const exited = trackRun('clean', {
    stop: () => { calls.push('stop'); setImmediate(() => exited()); },
    kill: () => { calls.push('kill'); },
  });

  await endRuns('clean', 50);

  assert.deepEqual(calls, ['stop']);
});

test('a run that carries on after being stopped is killed before endRuns resolves', async () => {
  const calls: string[] = [];
  const exited = trackRun('stuck', {
    stop: () => { calls.push('stop'); },
    kill: () => { calls.push('kill'); setImmediate(() => { calls.push('exit'); exited(); }); },
  });

  await endRuns('stuck', 20);

  assert.deepEqual(calls, ['stop', 'kill', 'exit']);
});

test('an exited run is forgotten', async () => {
  let stops = 0;
  trackRun('gone', { stop: () => { stops += 1; }, kill: () => {} })();

  await endRuns('gone', 20);

  assert.equal(stops, 0);
});

test('a new turn resumes the session only after the earlier process has ended', async () => {
  const events: string[] = [];

  /** A query that ignores interrupt and closed stdin, as a CLI with a queued notification does. */
  const createStubbornQuery = (name: string): NonNullable<ProviderRuntimeContext['createQuery']> => () => {
    let end: () => void = () => {};
    const ended = new Promise<void>((resolve) => { end = resolve; });
    events.push(`start ${name}`);
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: async () => {
        if (name !== 'second') {
          await ended;
          events.push(`exit ${name}`);
        }
        return { done: true, value: undefined };
      },
      interrupt: async () => { events.push(`interrupt ${name}`); },
      close: () => { end(); },
    } as unknown as ReturnType<NonNullable<ProviderRuntimeContext['createQuery']>>;
  };

  const run = (name: string): Promise<void> => queryClaudeSDK('hi', { sessionId: 'app-split' }, { send: () => {} }, {
    createQuery: createStubbornQuery(name),
    resolveProviderSessionId: () => 'native-split',
    resolveResumeModel: async (_sessionId, model) => model ?? undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS,
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });

  const first = run('first');
  while (!events.includes('start first')) await new Promise((resolve) => setImmediate(resolve));
  await Promise.all([first, run('second')]);

  assert.deepEqual(events, ['start first', 'interrupt first', 'exit first', 'start second']);
});
