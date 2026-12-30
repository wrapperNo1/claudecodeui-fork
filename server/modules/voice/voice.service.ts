import type {
  VoiceAudioUpload,
  VoiceLiveSession,
  VoiceRequestOverrides,
  VoiceService,
  VoiceServiceResult,
  VoiceSpeechPayload,
} from '@/shared/types.js';

import { joinSplitTerms } from '../../../shared/voiceVocabulary.js';

type VoiceServiceDependencies = {
  defaults: {
    baseUrl: string;
    apiKey: string;
    sttModel: string;
    ttsModel: string;
    ttsVoice: string;
  };
  /** Gemini transcription (live and recorded); absent when no key file is configured. */
  gemini?: {
    languageCodes: string[];
    readApiKey(): Promise<string>;
    readVocabulary(): Promise<string[]>;
  };
  timeoutMs: number;
  fetchBackend(url: string, options: RequestInit): Promise<Response>;
};

type ResolvedVoiceConfig = VoiceServiceDependencies['defaults'] & {
  ttsFormat: string;
};

const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_LIVE_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
const GEMINI_FILE_MODEL = 'models/gemini-transcribe-1';
const GEMINI_LIVE_MODEL = 'models/gemini-transcribe-live-1';
// Google closes a live session after 10 minutes; the token must outlast one.
const LIVE_TOKEN_LIFETIME_MS = 15 * 60_000;
const LIVE_TOKEN_TIMEOUT_MS = 8_000;
const FILE_TRANSCRIPTION_TIMEOUT_MS = 30_000;
const MAX_VOCABULARY_TERMS = 1_000;

type GeminiFileResponse = {
  candidates?: { content?: { parts?: { text?: string }[] } }[];
};

function buildTranscriptionConfig(languageCodes: string[], vocabulary: string[]): Record<string, unknown> {
  return {
    languageCodes,
    // Not SMART: it treats phrases such as "scratch that" as editing commands
    // and silently drops them, which loses instructions meant for the agent.
    mode: 'VERBATIM',
    ...(vocabulary.length > 0
      ? { customVocabulary: vocabulary.slice(0, MAX_VOCABULARY_TERMS) }
      : {}),
  };
}

function buildLiveSetup(languageCodes: string[], vocabulary: string[]): Record<string, unknown> {
  return {
    model: GEMINI_LIVE_MODEL,
    generationConfig: { responseModalities: ['TEXT'] },
    inputAudioTranscription: buildTranscriptionConfig(languageCodes, vocabulary),
    // The mic button marks the start and end of speech, so pauses never end a turn.
    realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
  };
}

function resolveVoiceConfig(
  defaults: VoiceServiceDependencies['defaults'],
  overrides: VoiceRequestOverrides,
): ResolvedVoiceConfig {
  return {
    baseUrl: defaults.baseUrl,
    apiKey: overrides.apiKey || defaults.apiKey,
    sttModel: overrides.sttModel || defaults.sttModel,
    ttsModel: overrides.ttsModel || defaults.ttsModel,
    ttsVoice: overrides.ttsVoice || defaults.ttsVoice,
    ttsFormat: overrides.ttsFormat?.trim() ?? '',
  };
}

function validateBackendBaseUrl(baseUrl: string): boolean {
  try {
    const parsedUrl = new URL(baseUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return false;
    }

    // Local and private backends are supported intentionally. Only link-local
    // metadata addresses remain blocked as a defense in depth measure.
    return parsedUrl.hostname !== '169.254.169.254'
      && !parsedUrl.hostname.startsWith('169.254.');
  } catch {
    return false;
  }
}

function authorizationHeader(apiKey: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

function backendFailure(status: number, responseText?: string): VoiceServiceResult<never> {
  if (status === 401 || status === 403) {
    return {
      ok: false,
      status: 502,
      error: 'Voice backend rejected the request (check the API key).',
    };
  }

  return {
    ok: false,
    status,
    error: responseText || 'voice backend error',
  };
}

function unreachableBackendFailure(error: unknown, timeoutMs: number): VoiceServiceResult<never> {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return {
      ok: false,
      status: 504,
      error: `Voice backend timed out after ${Math.round(timeoutMs / 1000)}s. Check your voice backend.`,
    };
  }

  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    status: 502,
    error: `Voice backend unreachable: ${message}`,
  };
}

function validateConfiguredBackend(config: ResolvedVoiceConfig): VoiceServiceResult<never> | null {
  if (!config.baseUrl) {
    return { ok: false, status: 503, error: 'No voice backend configured' };
  }

  if (!validateBackendBaseUrl(config.baseUrl)) {
    return { ok: false, status: 400, error: 'Invalid voice backend URL.' };
  }

  return null;
}

function createTranscriptionFormData(audio: VoiceAudioUpload, sttModel: string): FormData {
  const formData = new FormData();
  formData.append('file', new Blob([audio.bytes], { type: audio.mimeType }), audio.fileName);
  formData.append('model', sttModel);
  return formData;
}

/**
 * Creates the Voice application service used by the Voice composition root and
 * its unit tests. The outbound request function and server configuration are
 * required so the service never reads globals or creates production defaults.
 */
export function createVoiceService(dependencies: VoiceServiceDependencies): VoiceService {
  /** Transcribes a recording with Gemini. Null means "not available, use the voice backend". */
  async function transcribeWithGemini(audio: VoiceAudioUpload): Promise<string | null> {
    const { gemini } = dependencies;
    if (!gemini) return null;
    try {
      const [apiKey, vocabulary] = await Promise.all([gemini.readApiKey(), gemini.readVocabulary()]);
      if (!apiKey) return null;
      const response = await dependencies.fetchBackend(`${GEMINI_API_URL}/${GEMINI_FILE_MODEL}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{
            role: 'user',
            parts: [{
              inlineData: {
                // Browsers add the codec ("audio/webm;codecs=opus"); Gemini wants the bare type.
                mimeType: audio.mimeType.split(';')[0],
                data: audio.bytes.toString('base64'),
              },
            }],
          }],
          generationConfig: {
            audioTranscriptionConfig: buildTranscriptionConfig(gemini.languageCodes, vocabulary),
          },
        }),
        signal: AbortSignal.timeout(FILE_TRANSCRIPTION_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const parts = ((await response.json()) as GeminiFileResponse).candidates?.[0]?.content?.parts ?? [];
      // An empty answer goes to the voice backend too: it may be silence, or a refusal.
      const text = parts.map((part) => part.text ?? '').join('').trim();
      return joinSplitTerms(text, vocabulary) || null;
    } catch (error) {
      console.warn('[voice] Gemini transcription failed, using the voice backend:', error instanceof Error ? error.message : error);
      return null;
    }
  }

  return {
    getHealth: () => {
      const configured = Boolean(dependencies.defaults.baseUrl);
      return { configured, dictation: configured || Boolean(dependencies.gemini) };
    },

    async createLiveSession() {
      const { gemini } = dependencies;
      if (!gemini) {
        return { ok: false, status: 404, error: 'Live transcription is not configured' };
      }

      try {
        const [apiKey, vocabulary] = await Promise.all([gemini.readApiKey(), gemini.readVocabulary()]);
        if (!apiKey) {
          return { ok: false, status: 404, error: 'Live transcription is not configured' };
        }

        const setup = buildLiveSetup(gemini.languageCodes, vocabulary);
        const response = await dependencies.fetchBackend(`${GEMINI_API_URL}/auth_tokens`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({
            uses: 1,
            expireTime: new Date(Date.now() + LIVE_TOKEN_LIFETIME_MS).toISOString(),
            bidiGenerateContentSetup: setup,
          }),
          signal: AbortSignal.timeout(LIVE_TOKEN_TIMEOUT_MS),
        });
        const responseText = await response.text();
        if (!response.ok) {
          return backendFailure(response.status, responseText);
        }

        const token = (JSON.parse(responseText) as { name?: unknown }).name;
        if (typeof token !== 'string' || !token) {
          return { ok: false, status: 502, error: 'Gemini returned no session token' };
        }
        const value: VoiceLiveSession = {
          websocketUrl: `${GEMINI_LIVE_URL}?access_token=${encodeURIComponent(token)}`,
          setup,
        };
        return { ok: true, value };
      } catch (error) {
        return unreachableBackendFailure(error, LIVE_TOKEN_TIMEOUT_MS);
      }
    },

    async transcribe(input) {
      const geminiText = await transcribeWithGemini(input.audio);
      if (geminiText) {
        return { ok: true, value: { text: geminiText } };
      }

      const config = resolveVoiceConfig(dependencies.defaults, input.overrides);
      const configurationFailure = validateConfiguredBackend(config);
      if (configurationFailure) {
        return configurationFailure;
      }

      try {
        const response = await dependencies.fetchBackend(
          `${config.baseUrl}/audio/transcriptions`,
          {
            method: 'POST',
            headers: authorizationHeader(config.apiKey),
            body: createTranscriptionFormData(input.audio, config.sttModel),
          },
        );
        const responseText = await response.text();
        if (!response.ok) {
          return backendFailure(response.status, responseText);
        }

        try {
          const parsed = JSON.parse(responseText) as { text?: unknown };
          return {
            ok: true,
            value: { text: typeof parsed.text === 'string' ? parsed.text : '' },
          };
        } catch {
          return { ok: true, value: { text: responseText } };
        }
      } catch (error) {
        return unreachableBackendFailure(error, dependencies.timeoutMs);
      }
    },

    async synthesizeSpeech(input) {
      const config = resolveVoiceConfig(dependencies.defaults, input.overrides);
      const configurationFailure = validateConfiguredBackend(config);
      if (configurationFailure) {
        return configurationFailure;
      }

      try {
        const response = await dependencies.fetchBackend(`${config.baseUrl}/audio/speech`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authorizationHeader(config.apiKey),
          },
          body: JSON.stringify({
            model: config.ttsModel,
            voice: config.ttsVoice,
            input: input.text,
            ...(config.ttsFormat ? { response_format: config.ttsFormat } : {}),
          }),
        });

        if (!response.ok) {
          const responseText = await response.text().catch(() => 'tts failed');
          return backendFailure(response.status, responseText);
        }

        const value: VoiceSpeechPayload = {
          contentType: response.headers.get('content-type') || 'audio/mpeg',
          body: response.body,
        };
        return { ok: true, value };
      } catch (error) {
        return unreachableBackendFailure(error, dependencies.timeoutMs);
      }
    },
  };
}
