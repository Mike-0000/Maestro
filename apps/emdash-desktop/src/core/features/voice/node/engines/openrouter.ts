import type { Secret } from '@emdash/shared';
import {
  openRouterChat,
  OpenRouterError,
  openRouterTranscribe,
} from '@core/primitives/chorus-host/node/openrouter';
import { SttEngineError, STT_TIMEOUT_MS, type SttEngine, type SttRequest } from './engine';

const INSTRUCTIONS =
  'You are a speech-to-text engine. Transcribe the audio exactly as spoken, in the spoken language. ' +
  'Output only the transcript: no quotes, labels, commentary, or translation. ' +
  'If nothing intelligible is said, output nothing.';

/**
 * Model ids (or prefixes) that only transcribe: OpenRouter refuses them on chat completions and
 * serves them on `/audio/transcriptions`. A model missing here still works: the chat endpoint's
 * refusal sends the request on to the transcription endpoint.
 */
const TRANSCRIPTION_MODEL_PREFIXES = [
  'microsoft/azure-llm-speech',
  'microsoft/mai-transcribe',
  'openai/whisper',
];

/** Whether OpenRouter serves this model only on its transcription endpoint. */
export function isTranscriptionModel(model: string): boolean {
  const id = model.trim().toLowerCase();
  return TRANSCRIPTION_MODEL_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/** The chat endpoint's answer for a model that only transcribes. */
function refusedAsTranscriptionModel(error: unknown): boolean {
  return (
    error instanceof OpenRouterError &&
    error.status === 400 &&
    /transcription model|audio\/transcriptions/i.test(error.message)
  );
}

/** The ISO-639-1 code the transcription endpoint takes ("en" from "en-US"), or none. */
function isoLanguage(language: string): string | undefined {
  const code = /^([a-z]{2})(?:[-_]|$)/i.exec(language.trim())?.[1];
  return code?.toLowerCase();
}

/**
 * Speech-to-text through OpenRouter, so one OpenRouter key can run voice and the conductor: an
 * audio-input chat model (chat completions with `input_audio`), or a transcription model such as
 * microsoft/azure-llm-speech on `/audio/transcriptions`.
 */
export class OpenRouterSttEngine implements SttEngine {
  readonly id = 'openrouter' as const;

  constructor(
    private readonly apiKey: () => Promise<Secret<string> | null>,
    private readonly model: () => Promise<string>
  ) {}

  async transcribe(request: SttRequest): Promise<string> {
    const key = await this.apiKey();
    if (!key) {
      throw new SttEngineError(
        'not-configured',
        'Add an OpenRouter API key in Settings → Voice & Conductor.'
      );
    }
    const model = await this.model();
    const vocabulary = [...new Set(request.vocabulary.map((word) => word.trim()).filter(Boolean))]
      .slice(0, 60)
      .join(', ');
    let binary = '';
    for (let i = 0; i < request.audio.length; i += 0x8000) {
      binary += String.fromCharCode(...request.audio.subarray(i, i + 0x8000));
    }
    const audio = btoa(binary);
    try {
      if (isTranscriptionModel(model)) {
        return await this.transcribeOnly(key, model, audio, vocabulary, request);
      }
      try {
        return await this.transcribeByChat(key, model, audio, vocabulary, request);
      } catch (error) {
        if (!refusedAsTranscriptionModel(error)) throw error;
        return await this.transcribeOnly(key, model, audio, vocabulary, request);
      }
    } catch (error) {
      if (error instanceof OpenRouterError) {
        const kind =
          error.kind === 'rejected-key'
            ? 'not-configured'
            : error.kind === 'unreachable'
              ? 'unreachable'
              : 'engine-failed';
        throw new SttEngineError(kind, error.message);
      }
      throw error;
    }
  }

  private async transcribeByChat(
    key: Secret<string>,
    model: string,
    audio: string,
    vocabulary: string,
    request: SttRequest
  ): Promise<string> {
    const hint = vocabulary ? ` Names that may be spoken: ${vocabulary}.` : '';
    const response = await openRouterChat(
      key,
      {
        model,
        temperature: 0,
        max_tokens: 1024,
        messages: [
          { role: 'system', content: INSTRUCTIONS + hint },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: `Transcribe this audio${request.language ? ` (${request.language})` : ''}.`,
              },
              { type: 'input_audio', input_audio: { data: audio, format: 'wav' } },
            ],
          },
        ],
      },
      { signal: request.signal, timeoutMs: STT_TIMEOUT_MS }
    );
    const text = response.choices?.[0]?.message?.content ?? '';
    return text
      .trim()
      .replace(/^["“](.*)["”]$/s, '$1')
      .trim();
  }

  private async transcribeOnly(
    key: Secret<string>,
    model: string,
    audio: string,
    vocabulary: string,
    request: SttRequest
  ): Promise<string> {
    const language = isoLanguage(request.language);
    const response = await openRouterTranscribe(
      key,
      {
        model,
        input_audio: { data: audio, format: 'wav' },
        ...(language ? { language } : {}),
        ...(vocabulary ? { prompt: `Names that may be spoken: ${vocabulary}.` } : {}),
      },
      { signal: request.signal, timeoutMs: STT_TIMEOUT_MS }
    );
    return (response.text ?? '').trim();
  }
}
