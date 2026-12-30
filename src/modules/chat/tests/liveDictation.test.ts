import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { createLiveTranscript } from '@/modules/chat/utils/liveDictation';
import { api } from '@/shared/api';

/** A stand-in for Google's end of the live connection, driven by each test. */
class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }

  send(raw: string) {
    const message = JSON.parse(raw);
    this.sent.push(message.realtimeInput ?? message);
  }

  close() {
    this.readyState = 3;
  }

  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  interim(text: string) {
    this.receive({ serverContent: { interimInputTranscription: { text } } });
  }

  final(text: string) {
    this.receive({ serverContent: { inputTranscription: { text } } });
  }

  kinds() {
    return this.sent.map((message) => Object.keys(message)[0]);
  }
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const loud = () => new Int16Array(1_600).fill(8_000);
const quiet = () => new Int16Array(1_600);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.spyOn(api.voice, 'liveSession').mockImplementation(async () => (
    new Response(JSON.stringify({ websocketUrl: 'wss://live.example', setup: { model: 'm' } }))
  ));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openSocket(index = 0): Promise<FakeSocket> {
  await flush();
  const socket = FakeSocket.all[index];
  socket.onopen?.();
  socket.receive({ setupComplete: {} });
  await flush();
  return socket;
}

test('holds audio until the session is ready, then sends it in order', async () => {
  const transcript = createLiveTranscript(() => undefined);
  transcript.push(loud());
  transcript.push(loud());
  const socket = await openSocket();
  transcript.push(loud());

  expect(socket.kinds()).toEqual(['setup', 'activityStart', 'audio', 'audio', 'audio']);
});

test('previews interim words and resolves with the final text', async () => {
  const previews: string[] = [];
  const transcript = createLiveTranscript((text) => previews.push(text));
  const socket = await openSocket();
  socket.interim('check the');
  socket.interim('check the prox mocks');
  await flush();

  const finished = transcript.finish();
  expect(socket.kinds().at(-1)).toBe('activityEnd');
  socket.final('Check the Proxmox.');
  socket.receive({ serverContent: { generationComplete: true } });

  await expect(finished).resolves.toBe('Check the Proxmox.');
  expect(previews).toEqual(['check the', 'check the prox mocks', 'Check the Proxmox.']);
});

test('a stop before the session is ready still sends everything', async () => {
  const transcript = createLiveTranscript(() => undefined);
  transcript.push(loud());
  const finished = transcript.finish();
  const socket = await openSocket();
  expect(socket.kinds()).toEqual(['setup', 'activityStart', 'audio', 'activityEnd']);

  socket.final('Yes.');
  socket.receive({ voiceActivity: { type: 'ACTIVITY_END' } });
  await expect(finished).resolves.toBe('Yes.');
});

test('silence resolves to an empty transcript', async () => {
  const transcript = createLiveTranscript(() => undefined);
  const socket = await openSocket();
  const finished = transcript.finish();
  socket.receive({ serverContent: {}, voiceActivity: { type: 'ACTIVITY_END' } });
  await expect(finished).resolves.toBe('');
});

test('rejects when the server has no live transcription, the link drops, or no answer comes', async () => {
  vi.mocked(api.voice.liveSession).mockResolvedValueOnce(new Response('{}', { status: 404 }));
  await expect(createLiveTranscript(() => undefined).finish()).rejects.toThrow('404');

  const dropped = createLiveTranscript(() => undefined);
  const socket = await openSocket();
  socket.interim('half a sent');
  socket.onclose?.({ code: 1011, reason: 'gone' });
  await flush();
  await expect(dropped.finish()).rejects.toThrow('1011');

  const stalled = createLiveTranscript(() => undefined);
  await openSocket(1);
  const finished = expect(stalled.finish()).rejects.toThrow('timed out');
  await vi.advanceTimersByTimeAsync(10_000);
  await finished;
});

test('a long dictation moves to a new session at a pause and keeps both parts', async () => {
  const transcript = createLiveTranscript(() => undefined);
  const first = await openSocket();
  for (let i = 0; i < 460; i += 1) transcript.push(loud());
  transcript.push(quiet());
  transcript.push(loud());
  await flush();
  expect(FakeSocket.all).toHaveLength(1);

  for (let i = 0; i < 3; i += 1) transcript.push(quiet());
  expect(first.kinds().at(-1)).toBe('activityEnd');
  transcript.push(loud());
  const second = await openSocket(1);
  expect(second.kinds()).toEqual(['setup', 'activityStart', 'audio']);

  const finished = transcript.finish();
  second.final('Part two.');
  second.receive({ serverContent: { generationComplete: true } });
  first.final('Part one.');
  first.receive({ serverContent: { generationComplete: true } });
  await expect(finished).resolves.toBe('Part one. Part two.');
});

test('without a pause the session still changes before Google would end it', async () => {
  const transcript = createLiveTranscript(() => undefined);
  await openSocket();
  for (let i = 0; i < 1_001; i += 1) transcript.push(loud());
  await flush();
  expect(FakeSocket.all).toHaveLength(2);
  transcript.cancel();
});

test('a turn Google ends while the user is still talking counts as a failure', async () => {
  const transcript = createLiveTranscript(() => undefined);
  const socket = await openSocket();
  socket.final('Only the first sentence.');
  socket.receive({ serverContent: { generationComplete: true } });
  await flush();
  await expect(transcript.finish()).rejects.toThrow('ended early');
});

test('names the recogniser splits are rejoined in previews and in the final text', async () => {
  vi.mocked(api.voice.liveSession).mockResolvedValueOnce(new Response(JSON.stringify({
    websocketUrl: 'wss://live.example',
    setup: { inputAudioTranscription: { customVocabulary: ['CloudCLI'] } },
  })));
  const previews: string[] = [];
  const transcript = createLiveTranscript((text) => previews.push(text));
  const socket = await openSocket();
  socket.interim('open cloud CLI');
  await flush();
  const finished = transcript.finish();
  socket.final('Open Cloud CLI.');
  socket.receive({ serverContent: { generationComplete: true } });
  await expect(finished).resolves.toBe('Open CloudCLI.');
  expect(previews).toEqual(['open CloudCLI', 'Open CloudCLI.']);
});
