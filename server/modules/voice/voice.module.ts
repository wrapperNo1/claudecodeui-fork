import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import multer from 'multer';

import { createVoiceRouter } from './voice.routes.js';
import { createVoiceService } from './voice.service.js';

const DEFAULT_VOICE_TIMEOUT_MS = 300_000;
const parsedTimeoutMs = Number(process.env.VOICE_TIMEOUT_MS);
const voiceTimeoutMs = Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs > 0
  ? parsedTimeoutMs
  : DEFAULT_VOICE_TIMEOUT_MS;

const geminiApiKeyFile = process.env.VOICE_GEMINI_API_KEY_FILE || '';
const vocabularyFile = process.env.VOICE_VOCABULARY_FILE
  || path.join(os.homedir(), '.cloudcli', 'voice-vocabulary.txt');

// Both files are read per request, so a new key or word list needs no restart.
async function readOptionalFile(filePath: string): Promise<string> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

const voiceService = createVoiceService({
  gemini: geminiApiKeyFile
    ? {
        // Empty means automatic language detection.
        languageCodes: (process.env.VOICE_GEMINI_LANGUAGES || '')
          .split(',').map((code) => code.trim()).filter(Boolean),
        readApiKey: async () => (await readOptionalFile(geminiApiKeyFile)).trim(),
        // One term per line; blank lines and `#` comments are skipped.
        readVocabulary: async () => (await readOptionalFile(vocabularyFile))
          .split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')),
      }
    : undefined,
  defaults: {
    // The server-controlled URL is intentional: frontend-configured custom
    // backends are called directly by the browser and never become SSRF input.
    baseUrl: (process.env.VOICE_API_BASE_URL || '').replace(/\/$/, ''),
    apiKey: process.env.VOICE_API_KEY || '',
    sttModel: process.env.VOICE_STT_MODEL || 'whisper-1',
    ttsModel: process.env.VOICE_TTS_MODEL || 'tts-1',
    ttsVoice: process.env.VOICE_TTS_VOICE || 'alloy',
  },
  timeoutMs: voiceTimeoutMs,
  fetchBackend: async (url, options) => {
    const abortController = new AbortController();
    const timeoutHandle = setTimeout(() => abortController.abort(), voiceTimeoutMs);
    try {
      return await fetch(url, {
        redirect: 'manual',
        ...options,
        signal: options.signal
          ? AbortSignal.any([options.signal, abortController.signal])
          : abortController.signal,
      });
    } finally {
      clearTimeout(timeoutHandle);
    }
  },
});

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

/** Voice router assembled for the server entrypoint. */
export const voiceRoutes = createVoiceRouter({
  voiceService,
  parseAudioUpload: audioUpload.single('audio'),
});
