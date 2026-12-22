import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APICallError, InvalidArgumentError, LoadAPIKeyError, NoSuchModelError } from '@ai-sdk/provider';
import { streamSpeechTranslation, streamTranscription, transcribe } from 'ai';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { floatToPcm16 } from '../src/audio';
import { createVocalStack } from '../src/index';
import { done, f32Samples, send, startFakeServer, type FakeServer, type Frame } from './fake-server';

const ogg = new Uint8Array(readFileSync(fileURLToPath(new URL('./fixtures/tone-440-1.5s.ogg', import.meta.url))));
const KEY = 'vs_key_test';

function committed(seq: number, start: number, end: number, text: string, extra: Record<string, unknown> = {}): Frame {
  const words = text.split(' ').map((w, i, all) => ({
    text: w,
    start: start + ((end - start) * i) / all.length,
    end: start + ((end - start) * (i + 1)) / all.length,
  }));
  return {
    type: 'transcript.committed',
    segment: { seq, start, end, text, speaker: 0, language: 'en', confidence: 0.9, words, ...extra },
  };
}

function sentence(id: number, status: string, text: string, translations: Record<string, string> | null, extra: Record<string, unknown> = {}): Frame {
  return {
    type: 'transcript.sentence',
    sentence: { sentenceId: id, status, text, seqs: [id], speaker: 0, start: id, end: id + 1, language: 'en', translations, ...extra },
  };
}

function pcmStream(seconds: number, rate: number, chunkBytes: number, asBase64 = false): ReadableStream<Uint8Array | string> {
  const n = Math.round(seconds * rate);
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / rate);
  const bytes = floatToPcm16(f);
  let pos = 0;
  return new ReadableStream({
    pull(controller) {
      if (pos >= bytes.length) {
        controller.close();
        return;
      }
      const chunk = bytes.slice(pos, pos + chunkBytes);
      pos += chunkBytes;
      controller.enqueue(asBase64 ? Buffer.from(chunk).toString('base64') : chunk);
    },
  });
}

let server: FakeServer;
const provider = () => createVocalStack({ apiKey: KEY, baseURL: server.url, headers: { 'x-test': 'yes' } });

beforeAll(async () => {
  server = await startFakeServer({ onEof: () => {} });
});
afterAll(async () => {
  await server.close();
});
afterEach(() => {
  server.sessions.length = 0;
});

describe('provider', () => {
  it('has no language, embedding or image model', () => {
    const p = provider();
    expect(() => p.languageModel('x')).toThrow(NoSuchModelError);
    expect(() => p.embeddingModel('x')).toThrow(NoSuchModelError);
    expect(() => p.imageModel('x')).toThrow(NoSuchModelError);
    expect(p.transcription().modelId).toBe('auto');
    expect(p.transcriptionModel('fast').modelId).toBe('fast');
    expect(p.transcription().provider).toBe('vocalstack.transcription');
    expect(p.speechTranslation('accuracy').provider).toBe('vocalstack.speech-translation');
  });

  it('asks for an API key when none is given', async () => {
    const saved = process.env.VOCALSTACK_API_KEY;
    delete process.env.VOCALSTACK_API_KEY;
    try {
      const p = createVocalStack({ baseURL: server.url });
      await expect(transcribe({ model: p.transcription(), audio: new Uint8Array([1, 2, 3]), maxRetries: 0 })).rejects.toThrow(LoadAPIKeyError);
    } finally {
      if (saved != null) process.env.VOCALSTACK_API_KEY = saved;
    }
  });

  it('refuses a model it does not have when the model is made', () => {
    expect(() => provider().transcriptionModel('whisper-1')).toThrow(NoSuchModelError);
    expect(() => provider().speechTranslationModel('whisper-1')).toThrow(NoSuchModelError);
  });
});

describe('transcribe (file)', () => {
  it('keeps word timings in step with a correction that changes the number of words', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 3, 'I scream today'));
        send(ws, { type: 'transcript.amended', seq: 0, text: 'Ice cream is served today', speaker: 0, fixes: [] });
        done(ws, 3);
      },
    };
    const result = await transcribe({ model: provider().transcription(), audio: new Uint8Array(64).fill(1) });
    const words = result.words ?? [];
    expect(words.map((w) => w.text)).toEqual(['Ice', 'cream', 'is', 'served', 'today']);
    expect(words[0].startSecond).toBe(0);
    expect(words[4].endSecond).toBeCloseTo(3);
    for (let i = 1; i < words.length; i++) expect(words[i].startSecond).toBeCloseTo(words[i - 1].endSecond);
  });

  it('keeps the metadata segments in step with the segments when a line is blank', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, committed(1, 1, 2, ' ', { speaker: 1 }));
        send(ws, committed(2, 2, 3, 'Three. '));
        done(ws, 3);
      },
    };
    const result = await transcribe({ model: provider().transcription(), audio: new Uint8Array(64).fill(1) });
    const meta = result.providerMetadata?.vocalstack as { segments: Array<{ text: string }>; speakers: number };
    expect(result.segments.map((s) => s.text)).toEqual(['One.', 'Three.']);
    expect(meta.segments.map((s) => s.text)).toEqual(['One.', 'Three.']);
    expect(meta.speakers).toBe(1);
  });

  it('sends the saved speakers to recognise, and warns when speaker labels are off', async () => {
    server.script = { onEof: (ws) => { send(ws, committed(0, 0, 1, 'Hi.')); done(ws, 1); } };
    const result = await transcribe({
      model: provider().transcription(),
      audio: new Uint8Array(64).fill(1),
      providerOptions: { vocalstack: { speakerLabels: 'off', identifySpeakers: [{ id: 'spk_1', name: 'Ana', color: null }] } },
    });
    expect(server.sessions.at(-1)!.options.identifySpeakers).toEqual([{ id: 'spk_1', name: 'Ana' }]);
    expect(result.warnings).toEqual([expect.objectContaining({ type: 'unsupported', feature: 'identifySpeakers' })]);
  });
  it('sends the file, reads back the transcript with corrections applied, and maps options', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, { type: 'transcript.progress', processedS: 1, totalS: 6 });
        send(ws, committed(0, 0, 2, 'Hello there.'));
        send(ws, committed(1, 2, 4, 'This is a tset.'));
        send(ws, committed(2, 4, 5, 'Wrong language bit.'));
        send(ws, { type: 'transcript.amended', seq: 1, text: 'This is a test.', speaker: 1, fixes: [] });
        send(ws, { type: 'transcript.retracted', seqs: [2], fromMediaS: 4 });
        send(ws, committed(3, 4, 6, 'Goodbye.', { speaker: 1 }));
        done(ws, 6.25);
      },
    };
    const audio = new Uint8Array(4096).map((_, i) => i % 251);
    const result = await transcribe({
      model: provider().transcription('accuracy'),
      audio,
      providerOptions: { vocalstack: { spokenLanguage: 'en-US', speakerLabels: 'on' } },
    });
    expect(result.text).toBe('Hello there. This is a test. Goodbye.');
    expect(result.segments).toEqual([
      { text: 'Hello there.', startSecond: 0, endSecond: 2 },
      { text: 'This is a test.', startSecond: 2, endSecond: 4 },
      { text: 'Goodbye.', startSecond: 4, endSecond: 6 },
    ]);
    expect(result.words?.map((w) => w.text)).toEqual(['Hello', 'there.', 'This', 'is', 'a', 'test.', 'Goodbye.']);
    expect(result.language).toBe('en');
    expect(result.durationInSeconds).toBe(6.25);
    expect(result.warnings).toEqual([
      expect.objectContaining({ type: 'compatibility', feature: 'spokenLanguage' }),
    ]);
    const meta = result.providerMetadata?.vocalstack as Record<string, unknown>;
    expect(meta.speakers).toBe(2);
    expect(meta.doneReason).toBe('eof');
    const s = server.sessions[0];
    expect(s.options).toEqual({
      latencyMode: 'accuracy',
      spokenLanguage: 'en',
      speakerLabels: 'on',
      input: { kind: 'file' },
      events: { drafts: false, words: false },
    });
    expect(s.postHeaders.authorization).toBe(`Bearer ${KEY}`);
    expect(s.postHeaders['x-test']).toBe('yes');
    expect(String(s.postHeaders['user-agent'])).toMatch(/ai-sdk\/vocalstack\//);
    expect(String(s.postHeaders['x-vocalstack-client'])).toMatch(/^ai-sdk\/\d+\.\d+\.\d+/);
    expect(s.socketHeaders?.authorization).toBeUndefined();
    const sent = Buffer.concat(s.binary.map((b) => Buffer.from(b)));
    expect(new Uint8Array(sent)).toEqual(audio);
  });

  it('returns translations by line when asked', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 2, 'Good morning.'));
        send(ws, { type: 'transcript.translated', seq: 0, translations: { es: 'Buenos días.' } });
        send(ws, sentence(0, 'closed', 'Good morning.', { es: 'Buenos días.' }));
        done(ws, 2);
      },
    };
    const result = await transcribe({
      model: provider().transcription(),
      audio: new Uint8Array(100).fill(1),
      providerOptions: { vocalstack: { translate: ['es-ES', 'es'] } },
    });
    const meta = result.providerMetadata?.vocalstack as { segments: Array<{ translations?: Record<string, string> }>; sentences: unknown[] };
    expect(meta.segments[0].translations).toEqual({ 'es-ES': 'Buenos días.', es: 'Buenos días.' });
    expect(meta.sentences).toEqual([expect.objectContaining({ translations: { 'es-ES': 'Buenos días.', es: 'Buenos días.' } })]);
    expect(server.sessions[0].options.translate).toEqual(['es']);
  });

  it('turns a refusal into an APICallError with the status and code', async () => {
    server.script = {
      create: () => ({
        status: 402,
        body: { code: 'insufficient_credit', status: 402, message: 'out of credit', data: { retryable: false, details: { balance: 0 } } },
      }),
      onEof: () => {},
    };
    const err = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), maxRetries: 0 }).catch((e) => e);
    expect(APICallError.isInstance(err)).toBe(true);
    expect(err.statusCode).toBe(402);
    expect(err.isRetryable).toBe(false);
    expect(err.message).toMatch(/out of credit/);
    expect(err.data).toMatchObject({ code: 'insufficient_credit', details: { balance: 0 } });
  });

  it('turns an error frame into an APICallError', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, { type: 'error', code: 'invalid_audio', message: 'the file is not audio', retryable: false });
        ws.close(1000);
      },
    };
    const err = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), maxRetries: 0 }).catch((e) => e);
    expect(APICallError.isInstance(err)).toBe(true);
    expect(err.message).toMatch(/the file is not audio \(session rs_0\)/);
    expect(err.data).toMatchObject({ code: 'invalid_audio', sessionId: 'rs_0' });
  });

  it('stops the session when aborted', async () => {
    let cancelled = false;
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 2, 'Partial.'));
      },
      onCancel: () => {
        cancelled = true;
      },
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const err = await transcribe({
      model: provider().transcription(),
      audio: new Uint8Array(10).fill(1),
      abortSignal: controller.signal,
      maxRetries: 0,
    }).catch((e) => e);
    expect(err?.name).toBe('AbortError');
    await new Promise((r) => setTimeout(r, 100));
    expect(cancelled).toBe(true);
  });
});

describe('transcribe (link)', () => {
  it('hands an http link to VocalStack to fetch', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 3, 'From a link.'));
        done(ws, 3);
      },
      onEof: () => {},
    };
    const result = await transcribe({
      model: provider().transcription(),
      audio: new URL('https://www.nasa.gov/wp-content/uploads/2015/01/590325main_ringtone_kennedy_WeChoose.mp3'),
      providerOptions: { vocalstack: { crop: { startS: 10, endS: 20 } } },
    });
    expect(result.text).toBe('From a link.');
    expect(result.segments[0]).toMatchObject({ startSecond: 10, endSecond: 13 });
    expect(server.sessions[0].options.input).toEqual({
      kind: 'url',
      url: 'https://www.nasa.gov/wp-content/uploads/2015/01/590325main_ringtone_kennedy_WeChoose.mp3',
      crop: { startS: 10, endS: 20 },
    });
    expect(server.sessions[0].binary).toHaveLength(0);
  });

  it('does not decline other refusals', async () => {
    server.script = {
      create: () => ({ status: 402, body: { code: 'insufficient_credit', status: 402, message: 'out of credit', data: { retryable: false } } }),
      onEof: () => {},
    };
    await expect(provider().transcription().doGenerateFromUrl({ audio: new URL('https://example.com/a.mp3') })).rejects.toThrow(/out of credit/);
  });
});

describe('streamTranscription', () => {
  for (const [label, rate, base64] of [
    ['24 kHz bytes', 24000, false],
    ['48 kHz base64', 48000, true],
    ['16 kHz bytes', 16000, false],
  ] as const) {
    it(`streams ${label} as 16 kHz audio and returns partial and final lines`, async () => {
      server.script = {
        onReady: (ws) => {
          send(ws, { type: 'transcript.draft', segments: [{ speaker: 0, start: 0, text: 'Hel', tentative: true }] });
          send(ws, { type: 'transcript.draft', segments: [{ speaker: 0, start: 0, text: 'Hello wor', tentative: true }] });
          send(ws, committed(0, 0, 1.2, 'Hello world.'));
          send(ws, { type: 'transcript.draft', segments: [] });
        },
        onEof: (ws) => {
          send(ws, committed(1, 1.3, 2, 'Second line.'));
          send(ws, committed(1, 1.3, 2, 'Second line.'));
          send(ws, { type: 'transcript.amended', seq: 0, text: 'Hello, world.', speaker: 0 });
          done(ws, 2);
        },
      };
      const result = streamTranscription({
        model: provider().transcription('fast'),
        audio: pcmStream(2, rate, 3333, base64),
        inputAudioFormat: { type: 'audio/pcm', rate },
        providerOptions: { vocalstack: { spokenLanguage: 'en' } },
      });
      const parts: Array<{ type: string; [k: string]: unknown }> = [];
      for await (const part of result.fullStream) parts.push(part as never);
      const types = parts.map((p) => p.type);
      expect(types.filter((t) => t === 'transcript-final')).toHaveLength(2);
      expect(parts.filter((p) => p.type === 'transcript-partial').map((p) => p.text)).toEqual(['Hel', 'Hello wor']);
      expect(parts.filter((p) => p.type === 'transcript-delta').map((p) => p.delta).join('')).toBe('Hello world. Second line.');
      expect(parts.find((p) => p.type === 'transcript-final')).toMatchObject({ id: 'rs_0:0', text: 'Hello world.', startSecond: 0, endSecond: 1.2 });
      expect(await result.text).toBe('Hello, world. Second line.');
      expect(await result.durationInSeconds).toBe(2);
      const s = server.sessions[0];
      expect(s.options).toMatchObject({ latencyMode: 'fast', input: { kind: 'live' }, spokenLanguage: 'en' });
      expect(f32Samples(s.binary).length).toBe(32000);
      expect(s.texts.at(-1)).toEqual({ type: 'eof' });
    });
  }

  it('emits stream-start first and finish last, and nothing after finish', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, { type: 'transcript.draft', segments: [{ speaker: 0, start: 0, text: 'Early', tentative: true }] });
        send(ws, committed(0, 0, 1, 'Early line.'));
      },
      onEof: (ws) => {
        send(ws, committed(1, 1, 2, 'Last line.'));
        done(ws, 2);
      },
    };
    const { stream } = await provider()
      .transcription()
      .doStream({ audio: pcmStream(1, 16000, 1600), inputAudioFormat: { type: 'audio/pcm' }, includeRawChunks: true });
    const parts: Array<{ type: string; [k: string]: unknown }> = [];
    for await (const part of stream) parts.push(part as never);
    const types = parts.map((p) => p.type);
    expect(types[0]).toBe('stream-start');
    expect(types.at(-1)).toBe('finish');
    expect(types.filter((t) => t === 'finish')).toHaveLength(1);
    expect(types.filter((t) => t === 'raw').length).toBeGreaterThan(3);
    expect(parts.at(-1)).toMatchObject({
      text: 'Early line. Last line.',
      segments: [
        { text: 'Early line.', startSecond: 0, endSecond: 1 },
        { text: 'Last line.', startSecond: 1, endSecond: 2 },
      ],
      language: 'en',
      durationInSeconds: 2,
      usage: { audioSeconds: 2 },
    });
  });

  it('takes 8 kHz mu-law from a phone line', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'Phone call.'));
        done(ws, 1);
      },
    };
    const audio = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(4000).fill(0xff));
        c.enqueue(new Uint8Array(4000).fill(0xff));
        c.close();
      },
    });
    const result = streamTranscription({ model: provider().transcription(), audio, inputAudioFormat: { type: 'audio/pcmu' } });
    expect(await result.text).toBe('Phone call.');
    expect(f32Samples(server.sessions[0].binary).length).toBe(16000);
  });

  it('refuses an audio format it cannot read before connecting', async () => {
    const result = streamTranscription({
      model: provider().transcription(),
      audio: pcmStream(1, 16000, 1000),
      inputAudioFormat: { type: 'audio/mpeg' },
    });
    await expect(result.text).rejects.toThrow(/VocalStack takes/);
    expect(server.sessions).toHaveLength(0);
  });

  it('refuses live audio that is not a ReadableStream, with a typed error', async () => {
    async function* chunks() {
      yield new Uint8Array(3200);
    }
    await expect(
      provider().transcription().doStream({ audio: chunks() as never, inputAudioFormat: { type: 'audio/pcm', rate: 16000 } }),
    ).rejects.toThrow(/ReadableStream/);
    await expect(
      provider().transcription().doStream({ audio: 42 as never, inputAudioFormat: { type: 'audio/pcm', rate: 16000 } }),
    ).rejects.toThrow(InvalidArgumentError);
    await expect(
      provider().speechTranslation().doStream({ audio: 42 as never, inputAudioFormat: { type: 'audio/pcm', rate: 16000 }, targetLanguage: 'es' } as never),
    ).rejects.toThrow(InvalidArgumentError);
    expect(server.sessions).toHaveLength(0);
  });

  it('ends with an error when the server sends one', async () => {
    server.script = {
      onReady: (ws) => {
        setTimeout(() => {
          send(ws, { type: 'error', code: 'capacity_exceeded', message: 'busy', retryable: true });
          ws.close(1011);
        }, 50);
      },
      onEof: () => {},
    };
    const audio = new ReadableStream<Uint8Array>({ start() {} });
    const result = streamTranscription({ model: provider().transcription(), audio, inputAudioFormat: { type: 'audio/pcm' } });
    const err = (await Promise.resolve(result.text).catch((e: unknown) => e)) as { cause?: unknown };
    expect(APICallError.isInstance(err) || APICallError.isInstance(err?.cause)).toBe(true);
  });

  it('stops sending and cancels the session when the reader cancels', async () => {
    let cancelled = false;
    server.script = {
      onReady: (ws) => send(ws, committed(0, 0, 1, 'First.')),
      onEof: () => {},
      onCancel: () => {
        cancelled = true;
      },
    };
    const audio = new ReadableStream<Uint8Array>({
      pull(c) {
        return new Promise((r) => setTimeout(() => {
          try {
            c.enqueue(new Uint8Array(640));
          } catch {}
          r();
        }, 20));
      },
    });
    const result = streamTranscription({ model: provider().transcription(), audio, inputAudioFormat: { type: 'audio/pcm' } });
    const reader = result.fullStream.getReader();
    for (;;) {
      const { value } = await reader.read();
      if ((value as { type: string }).type === 'transcript-final') break;
    }
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 200));
    expect(cancelled).toBe(true);
  });
});

describe('streamSpeechTranslation', () => {
  const script = (clip: Uint8Array) => ({
    onReady: (ws: import('ws').WebSocket) => {
      send(ws, committed(0, 0, 1.5, 'Good morning, everyone.'));
      send(ws, sentence(0, 'open', 'Good morning, everyone.', { es: 'Buenos días' }, { provisional: true }));
      send(ws, sentence(0, 'closed', 'Good morning, everyone.', { es: 'Buenos días a todos.' }));
      send(ws, {
        type: 'transcript.voice',
        sentenceId: 0,
        generation: 0,
        lang: 'es',
        voice: 'es_stock',
        format: 'ogg',
        durationS: 1.5,
        synthS: 0.3,
        part: 0,
        parts: 1,
        voiceKey: '',
        cloned: false,
        audio: Buffer.from(clip).toString('base64'),
      });
      send(ws, sentence(0, 'closed', 'Good morning, everyone.', { es: 'Buenos días a todos.' }, { settled: true }));
    },
    onEof: (ws: import('ws').WebSocket) => {
      send(ws, committed(1, 1.6, 3, 'Thank you.'));
      send(ws, sentence(1, 'closed', 'Thank you.', { es: 'Gracias.' }));
      done(ws, 3);
    },
  });

  it('streams source lines, the translation once per sentence, and the Ogg clips', async () => {
    server.script = script(ogg);
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: pcmStream(3, 24000, 4800),
      inputAudioFormat: { type: 'audio/pcm', rate: 24000 },
      targetLanguage: 'es-MX',
      sourceLanguage: 'en',
    });
    const parts: Array<{ type: string; [k: string]: unknown }> = [];
    for await (const part of result.fullStream) parts.push(part as never);
    expect(parts.filter((p) => p.type === 'output-text-final').map((p) => p.text)).toEqual(['Buenos días a todos.', 'Gracias.']);
    expect(parts.filter((p) => p.type === 'output-text-delta').map((p) => p.delta).join('')).toBe('Buenos días a todos. Gracias.');
    expect(parts.filter((p) => p.type === 'source-transcript-final').map((p) => p.text)).toEqual(['Good morning, everyone.', 'Thank you.']);
    const audio = parts.filter((p) => p.type === 'audio');
    expect(audio).toHaveLength(1);
    expect(audio[0].audio).toEqual(ogg);
    expect(audio[0].providerMetadata).toMatchObject({ vocalstack: { sentenceId: 0, format: 'ogg_opus', cloned: false } });
    expect(await result.translationText).toBe('Buenos días a todos. Gracias.');
    expect(await result.sourceText).toBe('Good morning, everyone. Thank you.');
    expect(await result.warnings).toEqual([expect.objectContaining({ type: 'compatibility', feature: 'targetLanguage' })]);
    expect(server.sessions[0].options).toMatchObject({
      translate: ['es'],
      voice: ['es'],
      spokenLanguage: 'en',
      sentences: { enabled: true },
      input: { kind: 'live' },
    });
  });

  it('emits stream-start first and finish last from the model itself', async () => {
    server.script = script(ogg);
    const { stream } = await provider()
      .speechTranslation()
      .doStream({ audio: pcmStream(3, 16000, 3200), inputAudioFormat: { type: 'audio/pcm' }, targetLanguage: 'es' });
    const parts: Array<{ type: string; [k: string]: unknown }> = [];
    for await (const part of stream) parts.push(part as never);
    expect(parts[0].type).toBe('stream-start');
    expect(parts.at(-1)).toMatchObject({
      type: 'finish',
      sourceText: 'Good morning, everyone. Thank you.',
      outputText: 'Buenos días a todos. Gracias.',
      durationInSeconds: 3,
      usage: { inputAudioSeconds: 3 },
      providerMetadata: { vocalstack: { targetLanguage: 'es', clips: 1, clipSeconds: 1.5 } },
    });
  });

  it('keeps a streamed final as sent and gives the corrected speaker in the finish sentences', async () => {
    server.script = {
      onEof: (ws: import('ws').WebSocket) => {
        send(ws, committed(0, 0, 1.5, 'Good morning, everyone.'));
        send(ws, sentence(0, 'closed', 'Good morning, everyone.', { es: 'Buenos días a todos.' }));
        send(ws, sentence(0, 'closed', 'Good morning, everyone.', { es: 'Buenos días a todos.' }, { speaker: 1, settled: true }));
        done(ws, 2);
      },
    };
    const { stream } = await provider()
      .speechTranslation()
      .doStream({ audio: pcmStream(2, 16000, 3200), inputAudioFormat: { type: 'audio/pcm' }, targetLanguage: 'es' });
    const parts: Array<{ type: string; [k: string]: unknown }> = [];
    for await (const part of stream) parts.push(part as never);
    const finals = parts.filter((p) => p.type === 'output-text-final');
    expect(finals).toHaveLength(1);
    expect(finals[0].providerMetadata).toMatchObject({ vocalstack: { sentenceId: 0, speaker: 0 } });
    expect(parts.at(-1)).toMatchObject({
      type: 'finish',
      providerMetadata: {
        vocalstack: {
          sentences: [{ sentenceId: 0, speaker: 1, start: 0, end: 1, sourceText: 'Good morning, everyone.', text: 'Buenos días a todos.' }],
        },
      },
    });
  });

  it('decodes the clips to 16-bit PCM at the rate asked for', async () => {
    server.script = script(ogg);
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: pcmStream(3, 16000, 3200),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      outputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      targetLanguage: 'es',
    });
    const parts: Array<{ type: string; [k: string]: unknown }> = [];
    for await (const part of result.fullStream) parts.push(part as never);
    const audio = parts.filter((p) => p.type === 'audio');
    expect(audio).toHaveLength(1);
    const bytes = audio[0].audio as Uint8Array;
    expect(Math.abs(bytes.byteLength / 2 - 1.5 * 16000)).toBeLessThan(200);
    expect(audio[0].providerMetadata).toMatchObject({ vocalstack: { format: 'pcm_s16le', sampleRate: 16000 } });
    expect(await result.translationText).toBe('Buenos días a todos. Gracias.');
  });

  it('gives text only, with a warning, for a language with no voice', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.'));
        send(ws, sentence(0, 'closed', 'Hello.', { af: 'Hallo.' }));
        done(ws, 1);
      },
    };
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: pcmStream(1, 16000, 3200),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      targetLanguage: 'af',
    });
    expect(await result.translationText).toBe('Hallo.');
    expect(await result.warnings).toEqual([expect.objectContaining({ type: 'unsupported', feature: 'audio output' })]);
    expect(server.sessions[0].options.voice).toBeUndefined();
  });

  it('can be asked for text only', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.'));
        send(ws, sentence(0, 'closed', 'Hello.', { fr: 'Bonjour.' }));
        done(ws, 1);
      },
    };
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: pcmStream(1, 16000, 3200),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      targetLanguage: 'fr',
      providerOptions: { vocalstack: { voice: false } },
    });
    expect(await result.translationText).toBe('Bonjour.');
    expect(server.sessions[0].options.voice).toBeUndefined();
  });

  it('refuses an output format it cannot make', async () => {
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: pcmStream(1, 16000, 3200),
      inputAudioFormat: { type: 'audio/pcm' },
      outputAudioFormat: { type: 'audio/mpeg' },
      targetLanguage: 'fr',
    });
    await expect(result.translationText).rejects.toThrow(/audio\/ogg/);
  });

  it('refuses an unknown provider option', async () => {
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: pcmStream(1, 16000, 3200),
      inputAudioFormat: { type: 'audio/pcm' },
      targetLanguage: 'fr',
      providerOptions: { vocalstack: { voices: true } },
    });
    await expect(result.translationText).rejects.toThrow();
  });
});
