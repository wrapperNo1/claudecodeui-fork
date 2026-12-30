import { api } from '@/shared/api';
import type { VoiceLiveSession } from '@/shared/types';

// Shared with the server, so it lives outside src where the @/ alias cannot reach.
// oxlint-disable-next-line eslint/no-restricted-imports
import { joinSplitTerms } from '../../../../shared/voiceVocabulary.js';

/**
 * Live dictation over the Gemini Live API. The browser streams 16 kHz PCM straight
 * to Google with a single-use token from the CloudCLI server and gets the words
 * back while the user is still speaking.
 */

const SAMPLE_RATE = 16_000;
const CHUNK_SAMPLES = SAMPLE_RATE / 10;
const CHUNK_SECONDS = CHUNK_SAMPLES / SAMPLE_RATE;

// A dictation is a chain of short sessions. Google was seen to end one long turn by itself
// after 220 s and return only its first sentence, and it ignores a turn started right after
// another in the same session. From ROTATE_AFTER on, the next pause in speech moves to a
// fresh session; at ROTATE_LATEST it moves even without a pause.
const ROTATE_AFTER_SECONDS = 45;
const ROTATE_LATEST_SECONDS = 100;
// A pause is this many chunks in a row well below the loudness of the speech so far.
const PAUSE_CHUNKS = 3;
const PAUSE_LOUDNESS_RATIO = 0.2;
const PAUSE_MIN_RMS = 100;

const FINISH_TIMEOUT_MS = 8_000;

type ServerMessage = {
  setupComplete?: unknown;
  voiceActivity?: { type?: string };
  serverContent?: {
    interimInputTranscription?: { text?: string };
    inputTranscription?: { text?: string };
    generationComplete?: boolean;
  };
};

type Segment = {
  push: (chunk: Int16Array) => void;
  /** Marks the end of speech; `done` then settles with the final text. */
  end: () => void;
  close: () => void;
  text: () => string;
  seconds: () => number;
  done: Promise<string>;
};

export type LiveDictation = {
  /** Ends the dictation and resolves with everything said. Rejects if any part was lost. */
  finish: () => Promise<string>;
  cancel: () => void;
};

export type LiveTranscript = LiveDictation & { push: (chunk: Int16Array) => void };

function toBase64(chunk: Int16Array): string {
  const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function loudness(chunk: Int16Array): number {
  let sum = 0;
  for (const sample of chunk) sum += sample * sample;
  return Math.sqrt(sum / chunk.length);
}

async function requestSession(): Promise<VoiceLiveSession> {
  const response = await api.voice.liveSession();
  if (!response.ok) throw new Error(`live session ${response.status}`);
  return response.json() as Promise<VoiceLiveSession>;
}

/** One WebSocket session. Audio pushed before it is ready waits, so no words are lost. */
function openSegment(onText: () => void): Segment {
  let socket: WebSocket | null = null;
  let ready = false;
  let ended = false;
  let settled = false;
  let chunkCount = 0;
  let waiting: Int16Array[] = [];
  let finalText = '';
  let interimText = '';
  let vocabulary: string[] = [];

  let resolveDone: (text: string) => void = () => undefined;
  let rejectDone: (error: Error) => void = () => undefined;
  const done = new Promise<string>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  // The failure is reported when the dictation finishes, not as an unhandled rejection.
  done.catch(() => undefined);

  const text = () => joinSplitTerms(`${finalText} ${interimText}`.trim(), vocabulary);
  const settle = (error?: Error) => {
    if (settled) return;
    settled = true;
    waiting = [];
    socket?.close();
    if (error) rejectDone(error);
    else resolveDone(text());
  };

  const send = (realtimeInput: Record<string, unknown>) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ realtimeInput }));
  };
  const sendAudio = (chunk: Int16Array) => {
    send({ audio: { data: toBase64(chunk), mimeType: `audio/pcm;rate=${SAMPLE_RATE}` } });
  };

  const handleMessage = async (event: MessageEvent<string | Blob>) => {
    // Google sends its JSON in binary frames.
    const raw = typeof event.data === 'string' ? event.data : await event.data.text();
    if (settled) return;
    const message = JSON.parse(raw) as ServerMessage;

    if (message.setupComplete) {
      ready = true;
      send({ activityStart: {} });
      waiting.forEach(sendAudio);
      waiting = [];
      if (ended) send({ activityEnd: {} });
      return;
    }

    const content = message.serverContent;
    if (content?.inputTranscription) {
      finalText = `${finalText} ${content.inputTranscription.text ?? ''}`.trim();
      interimText = '';
      onText();
    } else if (content?.interimInputTranscription) {
      interimText = content.interimInputTranscription.text ?? '';
      onText();
    }

    // The final text comes before either signal. Silence only produces ACTIVITY_END.
    if (content?.generationComplete || message.voiceActivity?.type === 'ACTIVITY_END') {
      // Google closing the turn while the user is still talking means lost words.
      settle(ended ? undefined : new Error('live turn ended early'));
    }
  };

  requestSession()
    .then((session) => {
      if (settled) return;
      vocabulary = session.setup.inputAudioTranscription?.customVocabulary ?? [];
      socket = new WebSocket(session.websocketUrl);
      // Message bodies may need async decoding; the chain keeps them in order.
      let queue = Promise.resolve();
      socket.onopen = () => socket?.send(JSON.stringify({ setup: session.setup }));
      socket.onmessage = (event: MessageEvent<string | Blob>) => {
        queue = queue
          .then(() => handleMessage(event))
          .catch((error) => settle(error instanceof Error ? error : new Error(String(error))));
      };
      socket.onerror = () => settle(new Error('live connection failed'));
      socket.onclose = (event) => {
        void queue.then(() => settle(new Error(`live connection closed (${event.code}) ${event.reason}`)));
      };
    })
    .catch((error) => settle(error instanceof Error ? error : new Error(String(error))));

  return {
    push(chunk) {
      if (settled || ended) return;
      chunkCount += 1;
      if (ready) sendAudio(chunk);
      else waiting.push(chunk);
    },
    end() {
      if (ended) return;
      ended = true;
      if (ready) send({ activityEnd: {} });
      setTimeout(() => settle(new Error('live transcription timed out')), FINISH_TIMEOUT_MS);
    },
    close: () => settle(new Error('cancelled')),
    text,
    seconds: () => chunkCount * CHUNK_SECONDS,
    done,
  };
}

/** Joins the sessions of one dictation into a single transcript. Exported for its tests. */
export function createLiveTranscript(onText: (text: string) => void): LiveTranscript {
  const segments: Segment[] = [];
  // Loudness of the current session's speech, which the pause detection compares against.
  let totalLoudness = 0;
  let quietChunks = 0;
  const report = () => onText(segments.map((segment) => segment.text()).filter(Boolean).join(' '));
  segments.push(openSegment(report));

  return {
    push(chunk) {
      const current = segments[segments.length - 1];
      current.push(chunk);
      const seconds = current.seconds();
      const level = loudness(chunk);
      totalLoudness += level;
      const average = (totalLoudness * CHUNK_SECONDS) / seconds;
      quietChunks = level < Math.max(PAUSE_MIN_RMS, average * PAUSE_LOUDNESS_RATIO) ? quietChunks + 1 : 0;
      if (seconds >= ROTATE_LATEST_SECONDS || (seconds >= ROTATE_AFTER_SECONDS && quietChunks >= PAUSE_CHUNKS)) {
        current.end();
        segments.push(openSegment(report));
        totalLoudness = 0;
        quietChunks = 0;
      }
    },
    async finish() {
      segments[segments.length - 1].end();
      const texts = await Promise.all(segments.map((segment) => segment.done));
      return texts.filter(Boolean).join(' ');
    },
    cancel: () => segments.forEach((segment) => segment.close()),
  };
}

// Runs in the audio thread: groups samples into 100 ms chunks of 16-bit PCM. A message
// from the page flushes the part-filled last chunk, then answers null.
const WORKLET_SOURCE = `
registerProcessor('pcm-capture', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Int16Array(${CHUNK_SAMPLES});
    this.filled = 0;
    this.port.onmessage = () => {
      if (this.filled) this.port.postMessage(this.chunk.slice(0, this.filled));
      this.filled = 0;
      this.port.postMessage(null);
    };
  }
  process(inputs) {
    const samples = inputs[0][0];
    if (samples) {
      for (const sample of samples) {
        this.chunk[this.filled++] = Math.max(-1, Math.min(1, sample)) * 32767;
        if (this.filled === this.chunk.length) {
          this.port.postMessage(this.chunk.slice());
          this.filled = 0;
        }
      }
    }
    return true;
  }
});`;

type PcmCapture = { flush: () => Promise<void>; close: () => void };

async function capturePcm(stream: MediaStream, onChunk: (chunk: Int16Array) => void): Promise<PcmCapture> {
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    const moduleUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
    await context.audioWorklet.addModule(moduleUrl).finally(() => URL.revokeObjectURL(moduleUrl));
    const node = new AudioWorkletNode(context, 'pcm-capture', { channelCount: 1, channelCountMode: 'explicit' });
    let flushed: () => void = () => undefined;
    node.port.onmessage = (event: MessageEvent<Int16Array | null>) => {
      if (event.data) onChunk(event.data);
      else flushed();
    };
    context.createMediaStreamSource(stream).connect(node);
    // Without a path to the output some browsers never run the node; it plays silence.
    node.connect(context.destination);
    await context.resume();
    return {
      flush: () => new Promise((resolve) => {
        flushed = resolve;
        node.port.postMessage('flush');
        setTimeout(resolve, 500);
      }),
      close: () => void context.close().catch(() => undefined),
    };
  } catch (error) {
    void context.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Starts live dictation on an open mic stream. Used by useVoiceInput, which keeps its own
 * recording and transcribes that instead when `finish` rejects.
 */
export function startLiveDictation(stream: MediaStream, onText: (text: string) => void): LiveDictation {
  const transcript = createLiveTranscript(onText);
  const capture = capturePcm(stream, transcript.push);
  capture.catch(() => transcript.cancel());

  return {
    async finish() {
      try {
        const pcm = await capture;
        await pcm.flush();
        pcm.close();
        return await transcript.finish();
      } catch (error) {
        transcript.cancel();
        throw error;
      }
    },
    cancel() {
      transcript.cancel();
      capture.then((pcm) => pcm.close(), () => undefined);
    },
  };
}
