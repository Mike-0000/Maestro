import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { secret } from '@emdash/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { encodeWav } from '../../api/wav';
import { isTranscriptionModel, OpenRouterSttEngine } from './openrouter';

type Seen = { path: string; body: Record<string, unknown> };

let server: Server;
let seen: Seen[] = [];
let reply = '"tell Codex 1 to run the tests"';
let transcript = 'tell Codex 1 to run the tests';
/** When set, chat completions answer 400 with OpenRouter's refusal of a transcription model. */
let chatRefusesTranscriptionModel = false;
const savedBase = process.env.OPENROUTER_BASE_URL;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      seen.push({ path, body });
      res.setHeader('content-type', 'application/json');
      if (path === '/audio/transcriptions') {
        res.writeHead(200);
        res.end(JSON.stringify({ text: transcript, usage: { seconds: 1.2 } }));
        return;
      }
      if (chatRefusesTranscriptionModel) {
        res.writeHead(400);
        res.end(
          JSON.stringify({
            error: {
              code: 400,
              message: `${String(body.model)} is a transcription model and cannot be used with the chat/completions endpoint. Use the /api/v1/audio/transcriptions endpoint instead.`,
            },
          })
        );
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.OPENROUTER_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  if (savedBase === undefined) delete process.env.OPENROUTER_BASE_URL;
  else process.env.OPENROUTER_BASE_URL = savedBase;
});

beforeEach(() => {
  seen = [];
  chatRefusesTranscriptionModel = false;
});

function engineFor(model: string): OpenRouterSttEngine {
  return new OpenRouterSttEngine(
    async () => secret('sk-or-test', 'openrouter'),
    async () => model
  );
}

function isWav(base64: unknown): boolean {
  return Buffer.from(String(base64), 'base64').subarray(0, 4).toString() === 'RIFF';
}

describe('OpenRouterSttEngine', () => {
  it('sends base64 WAV as input_audio with vocabulary hints and strips quotes', async () => {
    const engine = engineFor('google/gemini-3.5-flash-lite');
    const audio = encodeWav(new Float32Array(1600));
    const text = await engine.transcribe({ audio, vocabulary: ['Codex 1'], language: 'en' });
    expect(text).toBe('tell Codex 1 to run the tests');
    expect(seen.map((request) => request.path)).toEqual(['/chat/completions']);
    const body = seen[0]?.body;
    expect(body?.model).toBe('google/gemini-3.5-flash-lite');
    const messages = body?.messages as { role: string; content: unknown }[];
    expect(String(messages[0]?.content)).toContain('Codex 1');
    const parts = messages[1]?.content as {
      type: string;
      input_audio?: { data: string; format: string };
    }[];
    const audioPart = parts.find((part) => part.type === 'input_audio');
    expect(audioPart?.input_audio?.format).toBe('wav');
    expect(isWav(audioPart?.input_audio?.data)).toBe(true);
  });

  it('sends a transcription model to /audio/transcriptions and reads its text', async () => {
    transcript = '  open the dictation settings ';
    const engine = engineFor('microsoft/azure-llm-speech');
    const audio = encodeWav(new Float32Array(1600));
    const text = await engine.transcribe({ audio, vocabulary: ['Codex 1'], language: 'en-US' });
    expect(text).toBe('open the dictation settings');
    expect(seen.map((request) => request.path)).toEqual(['/audio/transcriptions']);
    const body = seen[0]?.body as {
      model: string;
      input_audio: { data: string; format: string };
      language?: string;
      prompt?: string;
      messages?: unknown;
    };
    expect(body.model).toBe('microsoft/azure-llm-speech');
    expect(body.input_audio.format).toBe('wav');
    expect(isWav(body.input_audio.data)).toBe(true);
    expect(body.input_audio.data.startsWith('data:')).toBe(false);
    expect(body.language).toBe('en');
    expect(body.prompt).toContain('Codex 1');
    expect(body.messages).toBeUndefined();
  });

  it('leaves out a language that is not an ISO-639-1 code', async () => {
    const engine = engineFor('microsoft/azure-llm-speech');
    await engine.transcribe({ audio: new Uint8Array(100), vocabulary: [], language: '' });
    const body = seen[0]?.body;
    expect(body && 'language' in body).toBe(false);
    expect(body && 'prompt' in body).toBe(false);
  });

  it('retries on /audio/transcriptions when chat refuses an unlisted transcription model', async () => {
    transcript = 'run the tests';
    chatRefusesTranscriptionModel = true;
    const engine = engineFor('acme/new-speech-model');
    const text = await engine.transcribe({
      audio: new Uint8Array(100),
      vocabulary: [],
      language: 'en',
    });
    expect(text).toBe('run the tests');
    expect(seen.map((request) => request.path)).toEqual([
      '/chat/completions',
      '/audio/transcriptions',
    ]);
  });

  it('requires a key', async () => {
    reply = 'x';
    const engine = new OpenRouterSttEngine(
      async () => null,
      async () => 'm'
    );
    await expect(
      engine.transcribe({ audio: new Uint8Array(100), vocabulary: [], language: 'en' })
    ).rejects.toMatchObject({ kind: 'not-configured' });
  });
});

describe('isTranscriptionModel', () => {
  it('knows the transcription-only models', () => {
    expect(isTranscriptionModel('microsoft/azure-llm-speech')).toBe(true);
    expect(isTranscriptionModel(' Microsoft/Azure-LLM-Speech ')).toBe(true);
    expect(isTranscriptionModel('openai/whisper-large-v3')).toBe(true);
    expect(isTranscriptionModel('microsoft/mai-transcribe-2')).toBe(true);
    expect(isTranscriptionModel('google/gemini-3.5-flash-lite')).toBe(false);
    expect(isTranscriptionModel('openai/gpt-4o-audio-preview')).toBe(false);
  });
});
