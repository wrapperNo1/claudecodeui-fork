import assert from 'node:assert/strict';
import test from 'node:test';

import { joinSplitTerms } from '../../../../shared/voiceVocabulary.js';
import { createVoiceService } from '../voice.service.js';

const defaults = {
  baseUrl: 'https://voice.example/v1',
  apiKey: 'server-key',
  sttModel: 'whisper-1',
  ttsModel: 'tts-1',
  ttsVoice: 'alloy',
};

test('reports whether the server-controlled backend is configured', () => {
  const service = createVoiceService({
    defaults: { ...defaults, baseUrl: '' },
    timeoutMs: 1_000,
    fetchBackend: async () => {
      throw new Error('fetch should not run');
    },
  });

  assert.deepEqual(service.getHealth(), { configured: false, dictation: false });

  const geminiOnly = createVoiceService({
    defaults: { ...defaults, baseUrl: '' },
    timeoutMs: 1_000,
    gemini: { languageCodes: [], readApiKey: async () => 'k', readVocabulary: async () => [] },
    fetchBackend: async () => new Response(),
  });
  assert.deepEqual(geminiOnly.getHealth(), { configured: false, dictation: true });
});

test('transcribes with injected fetch and request-level credential/model overrides', async () => {
  let requestedUrl = '';
  let requestedOptions: RequestInit | undefined;
  const service = createVoiceService({
    defaults,
    timeoutMs: 1_000,
    fetchBackend: async (url, options) => {
      requestedUrl = url;
      requestedOptions = options;
      return new Response(JSON.stringify({ text: 'hello' }), { status: 200 });
    },
  });

  const result = await service.transcribe({
    audio: {
      bytes: Buffer.from('audio'),
      mimeType: 'audio/webm',
      fileName: 'recording.webm',
    },
    overrides: { apiKey: 'request-key', sttModel: 'custom-whisper' },
  });

  assert.deepEqual(result, { ok: true, value: { text: 'hello' } });
  assert.equal(requestedUrl, 'https://voice.example/v1/audio/transcriptions');
  assert.ok(requestedOptions, 'fetchBackend should receive request options');
  assert.equal((requestedOptions.headers as Record<string, string>).Authorization, 'Bearer request-key');
  assert.equal((requestedOptions.body as FormData).get('model'), 'custom-whisper');
});

test('forwards the explicit TTS format and maps backend authentication failures', async () => {
  let requestBody = '';
  const service = createVoiceService({
    defaults,
    timeoutMs: 1_000,
    fetchBackend: async (_url, options) => {
      requestBody = String(options.body);
      return new Response('unauthorized', { status: 401 });
    },
  });

  const result = await service.synthesizeSpeech({
    text: 'Read this',
    overrides: { ttsFormat: 'wav' },
  });

  assert.deepEqual(JSON.parse(requestBody), {
    model: 'tts-1',
    voice: 'alloy',
    input: 'Read this',
    response_format: 'wav',
  });
  assert.deepEqual(result, {
    ok: false,
    status: 502,
    error: 'Voice backend rejected the request (check the API key).',
  });
});

test('blocks link-local metadata destinations before calling the fetch adapter', async () => {
  let fetchCalls = 0;
  const service = createVoiceService({
    defaults: { ...defaults, baseUrl: 'http://169.254.169.254/latest' },
    timeoutMs: 1_000,
    fetchBackend: async () => {
      fetchCalls += 1;
      return new Response();
    },
  });

  const result = await service.synthesizeSpeech({ text: 'hello', overrides: {} });

  assert.deepEqual(result, { ok: false, status: 400, error: 'Invalid voice backend URL.' });
  assert.equal(fetchCalls, 0);
});

test('answers 404 for a live session when no Gemini key is configured', async () => {
  const fetchBackend = async () => {
    throw new Error('fetch should not run');
  };
  const withoutLive = createVoiceService({ defaults, timeoutMs: 1_000, fetchBackend });
  const withEmptyKey = createVoiceService({
    defaults,
    timeoutMs: 1_000,
    fetchBackend,
    gemini: { languageCodes: [], readApiKey: async () => '', readVocabulary: async () => [] },
  });

  for (const service of [withoutLive, withEmptyKey]) {
    const result = await service.createLiveSession();
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.status, 404);
  }
});

test('exchanges the Gemini key for a token locked to the returned setup', async () => {
  let requestedUrl = '';
  let requestedOptions: RequestInit | undefined;
  const service = createVoiceService({
    defaults,
    timeoutMs: 1_000,
    gemini: {
      languageCodes: ['en-US'],
      readApiKey: async () => 'gemini-secret',
      readVocabulary: async () => ['CloudCLI', 'Proxmox'],
    },
    fetchBackend: async (url, options) => {
      requestedUrl = url;
      requestedOptions = options;
      return new Response(JSON.stringify({ name: 'auth_tokens/a+b' }), { status: 200 });
    },
  });

  const result = await service.createLiveSession();

  assert.ok(result.ok);
  assert.ok(requestedUrl.endsWith('/v1beta/auth_tokens'));
  assert.equal(new Headers(requestedOptions?.headers).get('x-goog-api-key'), 'gemini-secret');
  const body = JSON.parse(String(requestedOptions?.body));
  assert.equal(body.uses, 1);
  assert.deepEqual(body.bidiGenerateContentSetup, result.value.setup);
  assert.deepEqual(result.value.setup.inputAudioTranscription, {
    languageCodes: ['en-US'],
    mode: 'VERBATIM',
    customVocabulary: ['CloudCLI', 'Proxmox'],
  });
  assert.ok(result.value.websocketUrl.endsWith('?access_token=auth_tokens%2Fa%2Bb'));
  assert.ok(!JSON.stringify(result.value).includes('gemini-secret'));
});

test('reports a rejected Gemini key and a missing token as failures', async () => {
  const respondWith = (response: Response) => createVoiceService({
    defaults,
    timeoutMs: 1_000,
    gemini: { languageCodes: [], readApiKey: async () => 'k', readVocabulary: async () => [] },
    fetchBackend: async () => response,
  }).createLiveSession();

  for (const response of [new Response('denied', { status: 403 }), new Response('{}', { status: 200 })]) {
    const result = await respondWith(response);
    assert.equal(!result.ok && result.status, 502);
  }
});

test('transcribes a recording with Gemini first and falls back to the voice backend', async () => {
  const run = async (geminiResponse: () => Response) => {
    const urls: string[] = [];
    let geminiBody = '';
    const service = createVoiceService({
      defaults,
      timeoutMs: 1_000,
      gemini: { languageCodes: ['en-US'], readApiKey: async () => 'k', readVocabulary: async () => ['ML2', 'CloudCLI'] },
      fetchBackend: async (url, options) => {
        urls.push(url);
        if (!url.includes('generativelanguage')) return new Response(JSON.stringify({ text: 'from whisper' }));
        geminiBody = String(options.body);
        return geminiResponse();
      },
    });
    const result = await service.transcribe({
      audio: { bytes: Buffer.from('audio'), mimeType: 'audio/webm;codecs=opus', fileName: 'recording.webm' },
      overrides: {},
    });
    return { result, urls, geminiBody };
  };

  const answer = { candidates: [{ content: { parts: [{ text: 'Cloud CLI from ' }, { text: 'gemini' }] } }] };
  const good = await run(() => new Response(JSON.stringify(answer)));
  assert.deepEqual(good.result, { ok: true, value: { text: 'CloudCLI from gemini' } });
  assert.equal(good.urls.length, 1);
  assert.equal(JSON.parse(good.geminiBody).contents[0].parts[0].inlineData.mimeType, 'audio/webm');

  for (const failure of [() => new Response('busy', { status: 503 }), () => new Response('{}')]) {
    const fallback = await run(failure);
    assert.deepEqual(fallback.result, { ok: true, value: { text: 'from whisper' } });
    assert.equal(fallback.urls.length, 2);
  }
});

test('rejoins only names with an inner capital, and only as whole words', () => {
  const terms = ['CloudCLI', 'ComfyUI', 'GitHub', 'Notion', 'Home Assistant', 'n8n'];
  assert.equal(
    joinSplitTerms("Cloud CLI's Comfy UI, git hub and cloud-cli", terms),
    "CloudCLI's ComfyUI, GitHub and CloudCLI",
  );
  const untouched = 'the notion of cloud clients and digit hub';
  assert.equal(joinSplitTerms(untouched, terms), untouched);
});
