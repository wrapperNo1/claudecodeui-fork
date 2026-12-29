import assert from 'node:assert/strict';
import test from 'node:test';

import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { queryClaudeSDK, steerClaudeSDKSession } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { ProviderRuntimeContext } from '@/shared/types.js';

async function waitFor(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

test('a turn the CLI starts after the run completed can be steered and completes again', async () => {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: () => void = () => {};
  const emit = (message: Record<string, unknown> | null): void => { queue.push(message); wake(); };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = () => {
    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        const next = queue.shift();
        if (!next) return;
        yield next;
      }
    })();
    return Object.assign(iterator, { interrupt: async () => {} }) as unknown as ReturnType<NonNullable<ProviderRuntimeContext['createQuery']>>;
  };

  const sent: string[] = [];
  const run = chatRunRegistry.startRun({
    appSessionId: 'app-follow-up',
    provider: 'claude',
    providerSessionId: 'native-follow-up',
    connection: { readyState: 1, send: (payload: string) => { sent.push((JSON.parse(payload) as { kind: string }).kind); } },
    userId: null,
  });
  assert.ok(run);

  const done = queryClaudeSDK('hi', { sessionId: 'app-follow-up' }, run.writer, {
    createQuery,
    resolveProviderSessionId: () => 'native-follow-up',
    resolveResumeModel: async (_sessionId, model) => model ?? undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS,
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });
  // A background tool call keeps the process held after the first result.
  emit({ type: 'assistant', session_id: 'native-follow-up', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { run_in_background: true } }] } });
  emit({ type: 'result', session_id: 'native-follow-up' });
  await waitFor(() => !chatRunRegistry.isProcessing('app-follow-up'));

  emit({ type: 'system', subtype: 'init', session_id: 'native-follow-up' });
  await waitFor(() => chatRunRegistry.isProcessing('app-follow-up'));
  assert.equal(await steerClaudeSDKSession('app-follow-up', 'also this', { messageId: 'm1' }), true);

  emit({ type: 'system', subtype: 'init', session_id: 'native-follow-up' });
  emit({ type: 'user', uuid: 'm1', session_id: 'native-follow-up', message: { content: 'also this' } });
  emit({ type: 'result', session_id: 'native-follow-up' });
  await waitFor(() => !chatRunRegistry.isProcessing('app-follow-up'));
  emit(null);
  await done;

  assert.equal(sent.filter((kind) => kind === 'complete').length, 2);
  chatRunRegistry.clearAll();
});

test('a process held for background work takes a steer and stays held after replying', async () => {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: () => void = () => {};
  const emit = (message: Record<string, unknown> | null): void => { queue.push(message); wake(); };
  const read: unknown[] = [];
  let released = false;

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const message of prompt as AsyncIterable<unknown>) read.push(message);
      released = true;
    })();
    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        const next = queue.shift();
        if (!next) return;
        yield next;
      }
    })();
    return Object.assign(iterator, { interrupt: async () => {} }) as unknown as ReturnType<NonNullable<ProviderRuntimeContext['createQuery']>>;
  };

  const run = chatRunRegistry.startRun({ appSessionId: 'app-bg-steer', provider: 'claude', providerSessionId: 'native-bg-steer', connection: null, userId: null });
  assert.ok(run);
  const done = queryClaudeSDK('hi', { sessionId: 'app-bg-steer' }, run.writer, {
    createQuery,
    resolveProviderSessionId: () => 'native-bg-steer',
    resolveResumeModel: async (_sessionId, model) => model ?? undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS,
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });
  emit({ type: 'assistant', session_id: 'native-bg-steer', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { run_in_background: true } }] } });
  emit({ type: 'result', session_id: 'native-bg-steer' });
  await waitFor(() => !chatRunRegistry.isProcessing('app-bg-steer'));

  assert.equal(await steerClaudeSDKSession('app-bg-steer', 'change the plan', { messageId: 'm1' }), true);
  assert.equal(chatRunRegistry.isProcessing('app-bg-steer'), true);
  await waitFor(() => read.length === 2);

  emit({ type: 'system', subtype: 'init', session_id: 'native-bg-steer' });
  emit({ type: 'result', session_id: 'native-bg-steer' });
  await waitFor(() => !chatRunRegistry.isProcessing('app-bg-steer'));
  assert.equal(released, false, 'the background work still holds the process');

  emit(null);
  await done;
  chatRunRegistry.clearAll();
});

test('a task stopped during a steered reply leaves the process open until the reply ends', async () => {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: () => void = () => {};
  const emit = (message: Record<string, unknown> | null): void => { queue.push(message); wake(); };
  const read: unknown[] = [];
  let released = false;

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt }) => {
    void (async () => {
      for await (const message of prompt as AsyncIterable<unknown>) read.push(message);
      released = true;
    })();
    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        const next = queue.shift();
        if (!next) return;
        yield next;
      }
    })();
    return Object.assign(iterator, { interrupt: async () => {} }) as unknown as ReturnType<NonNullable<ProviderRuntimeContext['createQuery']>>;
  };

  const run = chatRunRegistry.startRun({ appSessionId: 'app-bg-stop', provider: 'claude', providerSessionId: 'native-bg-stop', connection: null, userId: null });
  assert.ok(run);
  const done = queryClaudeSDK('hi', { sessionId: 'app-bg-stop' }, run.writer, {
    createQuery,
    resolveProviderSessionId: () => 'native-bg-stop',
    resolveResumeModel: async (_sessionId, model) => model ?? undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS,
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  });
  emit({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 't', task_type: 'local_bash', description: 'wait', session_id: 'native-bg-stop' });
  emit({ type: 'result', session_id: 'native-bg-stop' });
  await waitFor(() => !chatRunRegistry.isProcessing('app-bg-stop'));

  assert.equal(await steerClaudeSDKSession('app-bg-stop', 'change the plan', { messageId: 'm1' }), true);
  assert.equal(chatRunRegistry.isProcessing('app-bg-stop'), true);
  await waitFor(() => read.length === 2);

  emit({ type: 'system', subtype: 'init', session_id: 'native-bg-stop' });
  emit({ type: 'system', subtype: 'task_notification', task_id: 'task-1', tool_use_id: 't', status: 'stopped', summary: 'stopped', output_file: '', session_id: 'native-bg-stop' });
  // A marker row behind the notification: once it is consumed, the notification has been handled.
  emit({ type: 'system', subtype: 'status', session_id: 'native-bg-stop' });
  await waitFor(() => queue.length === 0);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(released, false, 'the reply is still being written');

  emit({ type: 'result', session_id: 'native-bg-stop' });
  await waitFor(() => released);

  emit(null);
  await done;
  chatRunRegistry.clearAll();
});
