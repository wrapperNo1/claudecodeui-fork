import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { readDraftText, resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

/** How live dictation shares the input box with text that was already typed there. */

const PROJECT: Project = { projectId: 'project-1', displayName: 'Project One', fullPath: '/tmp/project-one' };

const render = () => renderHook(
  ({ session }: { session: ProjectSession }) => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: session,
    currentSessionId: session.id ?? null,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'model-1',
    currentProviderEffort: 'medium',
    isLoading: false,
    processingSessions: undefined,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: () => undefined,
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }),
  { initialProps: { session: { id: 'session-1' } } },
);

beforeEach(() => {
  resetChatDrafts();
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetChatDrafts();
  localStorage.clear();
});

test('previews replace each other after the typed text, and the transcript replaces the last one', () => {
  const { result } = render();
  act(() => result.current.setInput('Typed first.'));

  act(() => result.current.handleVoicePreview('check the'));
  act(() => result.current.handleVoicePreview('check the prox mocks'));
  expect(result.current.input).toBe('Typed first. check the prox mocks');

  act(() => {
    result.current.handleVoiceTranscript('Check the Proxmox.');
    result.current.handleVoicePreview(null);
  });
  expect(result.current.input).toBe('Typed first. Check the Proxmox.');

  // The next dictation starts after the whole of the last one.
  act(() => result.current.handleVoicePreview('and then'));
  expect(result.current.input).toBe('Typed first. Check the Proxmox. and then');
});

test('opening another chat mid-dictation moves the words there and restores the first draft', () => {
  const { result, rerender } = render();
  act(() => result.current.setInput('First draft'));
  act(() => result.current.handleVoicePreview('hello'));

  rerender({ session: { id: 'session-2' } });
  act(() => result.current.handleVoicePreview('hello there'));

  expect(result.current.input).toBe('hello there');
  expect(readDraftText('session-1')).toBe('First draft');
});
