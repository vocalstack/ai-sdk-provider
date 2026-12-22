import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APICallError, type JSONObject } from '@ai-sdk/provider';
import { streamSpeechTranslation, streamTranscription, transcribe } from 'ai';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createVocalStack } from '../src/index';
import { localLink } from '../src/links';
import { liveFeed } from '../src/session';
import { InputConverter, parseInputAudioFormat } from '../src/audio';
import { done, send, startFakeServer, type FakeServer, type Frame } from './fake-server';

const ogg = new Uint8Array(readFileSync(fileURLToPath(new URL('./fixtures/tone-440-1.5s.ogg', import.meta.url))));

function committed(seq: number, start: number, end: number, text: string, extra: Record<string, unknown> = {}): Frame {
  return {
    type: 'transcript.committed',
    segment: { seq, start, end, text, speaker: 0, language: 'en', confidence: 0.9, words: [], ...extra },
  };
}

function sentence(id: number, text: string, translations: Record<string, string>): Frame {
  return {
    type: 'transcript.sentence',
    sentence: { sentenceId: id, status: 'closed', text, seqs: [id], speaker: 0, start: id, end: id + 1, language: 'en', translations },
  };
}

function voice(sentenceId: number, audio: Uint8Array): Frame {
  return {
    type: 'transcript.voice',
    sentenceId,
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
    audio: Buffer.from(audio).toString('base64'),
  };
}

function silence(seconds: number): ReadableStream<Uint8Array> {
  let left = Math.round(seconds * 10);
  return new ReadableStream({
    pull(c) {
      if (left-- <= 0) return c.close();
      c.enqueue(new Uint8Array(3200));
    },
  });
}

let server: FakeServer;
const provider = () => createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url });

const ADDRESSES: Record<string, string[]> = {
  'media.example.com': ['93.184.215.14'],
  'cdn.example.com': ['2606:2800:21f:cb07:6820:80da:af6b:8b2c'],
  'sneaky.example.com': ['127.0.0.1'],
  'mixed.example.com': ['93.184.215.14', '10.1.2.3'],
};
const builtin = process.getBuiltinModule.bind(process);
let dnsAvailable = true;

beforeAll(async () => {
  server = await startFakeServer({ onEof: () => {} });
  vi.spyOn(process, 'getBuiltinModule').mockImplementation(((id: string) => {
    if (id !== 'node:dns') return builtin(id as never);
    if (!dnsAvailable) return undefined;
    return {
      promises: {
        lookup: async (host: string) => {
          const found = ADDRESSES[host];
          if (found == null) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
          return found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
        },
      },
    };
  }) as typeof process.getBuiltinModule);
});
afterAll(async () => {
  await server.close();
});
afterEach(() => {
  server.sessions.length = 0;
});

describe('links on your own network', () => {
  it('knows local and private hosts', () => {
    for (const url of [
      'http://localhost:3000/a.mp3',
      'http://api.localhost/a.mp3',
      'http://nas/a.mp3',
      'http://nas.local/a.mp3',
      'http://files.internal/a.mp3',
      'http://router.home.arpa/a.mp3',
      'http://10.0.0.5/a.mp3',
      'http://172.20.1.1/a.mp3',
      'http://192.168.1.20/a.mp3',
      'http://127.0.0.1/a.mp3',
      'http://169.254.169.254/latest',
      'http://100.100.100.200/a',
      'http://0.0.0.0/a',
      'http://[::1]/a.mp3',
      'http://[fd00::1]/a.mp3',
      'http://[fe80::1]/a.mp3',
      'http://[::ffff:192.168.1.1]/a.mp3',
      'http://[::127.0.0.1]/a.mp3',
      'http://[64:ff9b::a00:1]/a.mp3',
      'http://[2002:c0a8:101::1]/a.mp3',
      'http://[fec0::1]/a.mp3',
      'http://192.0.0.8/a.mp3',
    ]) {
      expect(localLink(new URL(url)), url).toBe(true);
    }
    for (const url of [
      'https://www.nasa.gov/a.mp3',
      'https://8.8.8.8/a.mp3',
      'https://172.32.0.1/a.mp3',
      'https://[2606:4700::1111]/a.mp3',
      'https://[64:ff9b::808:808]/a.mp3',
      'https://[2002:808:808::1]/a.mp3',
      'https://cdn.example.com/a.mp3',
    ]) {
      expect(localLink(new URL(url)), url).toBe(false);
    }
  });

  it('refuses a local link without sending it to VocalStack', async () => {
    server.script = { onEof: () => {} };
    await expect(provider().transcription().doGenerateFromUrl({ audio: new URL('http://192.168.1.20/a.mp3') })).rejects.toThrow(/own network/);
    expect(server.sessions).toHaveLength(0);
  });

  it('downloads a local link itself when asked to, with a warning', async () => {
    server.media.set('/local.wav', { type: 'audio/wav', body: new Uint8Array(64).fill(1) });
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'From the bytes.'));
        done(ws, 1);
      },
    };
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true });
    const result = await transcribe({ model: vs.transcription(), audio: new URL(`${server.url}/local.wav`) });
    expect(result.text).toBe('From the bytes.');
    expect(server.sessions[0].options.input).toMatchObject({ kind: 'file' });
    expect(result.warnings).toEqual([expect.objectContaining({ type: 'other', message: expect.stringMatching(/own network/) })]);
  });
});

describe('links VocalStack will not fetch', () => {
  const refuse = (status: number, code: string, message: string, details?: Record<string, unknown>) => ({
    create: (options: Record<string, unknown>) =>
      (options.input as { kind: string }).kind === 'url'
        ? { status, body: { code, status, message, data: { retryable: false, ...(details && { details }) } } }
        : undefined,
    onEof: (ws: import('ws').WebSocket) => {
      send(ws, committed(0, 0, 1, 'Downloaded.'));
      done(ws, 1);
    },
  });
  const link = (downloadLinksLocally = false) =>
    createVocalStack({
      apiKey: 'vs_key_test',
      baseURL: server.url,
      downloadLinksLocally,
      fetch: (input, init) => globalThis.fetch(String(input).replace('https://media.example.com', server.url), init),
    })
      .transcription()
      .doGenerateFromUrl({ audio: new URL('https://media.example.com/remote.mp3') });

  it('throws by default, whatever the reason', async () => {
    for (const reason of ['off', 'private', 'unresolved', 'invalid']) {
      server.script = refuse(400, 'invalid_options', 'Worded in any way.', { field: 'input.url', link: reason });
      await expect(link(), reason).rejects.toThrow(APICallError);
    }
  });

  it('downloads it itself, when asked to, only when links are off or nothing answered', async () => {
    server.media.set('/remote.mp3', { type: 'audio/mpeg', body: new Uint8Array(64).fill(1) });
    for (const reason of ['off', 'unresolved']) {
      server.script = refuse(400, 'invalid_options', 'Worded in any way.', { field: 'input.url', link: reason });
      const result = await link(true);
      expect(result?.text, reason).toBe('Downloaded.');
      expect(result?.warnings, reason).toEqual([expect.objectContaining({ type: 'other' })]);
    }
    server.script = refuse(403, 'forbidden', 'Links are switched off for this account. Upload the recording as a file.', { link: 'off' });
    expect((await link(true))?.warnings[0]).toMatchObject({ message: expect.stringMatching(/switched off/) });
  });

  it('never downloads a link VocalStack refused as private', async () => {
    server.media.set('/remote.mp3', { type: 'audio/mpeg', body: new Uint8Array(64).fill(1) });
    server.script = refuse(400, 'invalid_options', 'Worded in any way.', { field: 'input.url', link: 'private' });
    await expect(link(true)).rejects.toThrow(APICallError);
    server.script = refuse(400, 'invalid_options', "This link points to a private address VocalStack can't reach.");
    await expect(link(true)).rejects.toThrow(APICallError);
    expect(server.sessions.filter((s) => (s.options.input as { kind: string }).kind === 'file')).toHaveLength(0);
  });

  it('does not guess a reason from the wording when there is no reason code', async () => {
    server.media.set('/remote.mp3', { type: 'audio/mpeg', body: new Uint8Array(64).fill(1) });
    server.script = refuse(400, 'invalid_options', 'input.url: nothing answers at that address, check the link');
    await expect(link(true)).rejects.toThrow(/nothing answers/);
    server.script = refuse(403, 'forbidden', 'Links are switched off for this account.');
    await expect(link(true)).rejects.toThrow(/switched off/);
  });
});

describe('aborting and cancelling while the session is starting', () => {
  it('rejects at once when aborted before the session is ready', async () => {
    server.script = { readyDelayMs: 3000, onEof: () => {} };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const t0 = Date.now();
    const err = await transcribe({
      model: provider().transcription(),
      audio: new Uint8Array(10).fill(1),
      abortSignal: controller.signal,
      maxRetries: 0,
    }).catch((e) => e);
    expect(err?.name).toBe('AbortError');
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('closes the connection at once when aborted before the session is ready', async () => {
    server.script = { readyDelayMs: 3000, onEof: () => {} };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const err = await transcribe({
      model: provider().transcription(),
      audio: new Uint8Array(10).fill(1),
      abortSignal: controller.signal,
      maxRetries: 0,
    }).catch((e) => e);
    expect(err?.name).toBe('AbortError');
    const session = server.sessions.at(-1)!;
    await vi.waitFor(() => expect(session.closedByClient).toBe(true), { timeout: 1000 });
  });

  it('cancels the input audio when the stream is cancelled before it is read', async () => {
    server.script = { readyDelayMs: 3000, onEof: () => {} };
    let audioCancelled = false;
    const audio = new ReadableStream<Uint8Array>({
      pull: () => new Promise(() => {}),
      cancel: () => {
        audioCancelled = true;
      },
    });
    const model = provider().transcription();
    const { stream } = await model.doStream({ audio, inputAudioFormat: { type: 'audio/pcm' } });
    await new Promise((r) => setTimeout(r, 100));
    await stream.cancel();
    expect(audioCancelled).toBe(true);
  });
});

describe('what the stream reports', () => {
  it('lists retracted lines and marks a line sent again', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, committed(1, 1, 2, 'Too.'));
        send(ws, { type: 'transcript.retracted', seqs: [1, 2] });
        send(ws, committed(1, 1, 2, 'Two.'));
      },
      onEof: (ws) => done(ws, 2),
    };
    const result = streamTranscription({ model: provider().transcription(), audio: silence(0.3), inputAudioFormat: { type: 'audio/pcm' } });
    const finals: Array<{ id?: string; text: string; providerMetadata?: unknown }> = [];
    const deltas: string[] = [];
    for await (const part of result.fullStream) {
      if (part.type === 'transcript-final') finals.push(part);
      if (part.type === 'transcript-delta') deltas.push(part.delta);
    }
    expect(finals.map((f) => f.text)).toEqual(['One.', 'Too.', 'Two.']);
    expect(deltas).toEqual(['One.', ' Too.']);
    expect(finals[2].id).toBe(finals[1].id);
    expect(finals[2].providerMetadata).toMatchObject({ vocalstack: { replaces: true } });
    expect(await result.text).toBe('One. Two.');
    expect((await result.providerMetadata).vocalstack).toMatchObject({ retracted: ['rs_0:2'] });
  });

  it('shows the draft of a line that says the same as the line before it, and no empty draft after a line', async () => {
    const draft = (text: string, start: number): Frame => ({ type: 'transcript.draft', segments: text === '' ? [] : [{ speaker: 0, start, end: start + 1, text }] });
    server.script = {
      onReady: (ws) => {
        send(ws, draft('Yes.', 0));
        send(ws, committed(0, 0, 1, 'Yes.'));
        send(ws, draft('', 1));
        send(ws, draft('Yes.', 1));
        send(ws, committed(1, 1, 2, 'Yes.'));
      },
      onEof: (ws) => done(ws, 2),
    };
    const result = streamTranscription({ model: provider().transcription(), audio: silence(0.3), inputAudioFormat: { type: 'audio/pcm', rate: 16000 } });
    const partials: Array<{ id: string; text: string }> = [];
    for await (const part of result.fullStream) if (part.type === 'transcript-partial') partials.push({ id: part.id ?? "", text: part.text });
    expect(partials.map((p) => p.text)).toEqual(['Yes.', 'Yes.']);
    expect(partials[0].id).not.toBe(partials[1].id);
  });

  it('warns when VocalStack ends the session before the end of the audio', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'Cut short.'));
        done(ws, 1, 'max_duration');
      },
    };
    const result = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1) });
    expect(result.warnings).toEqual([expect.objectContaining({ type: 'other', message: expect.stringMatching(/longest allowed length/) })]);
  });

  it('joins draft pieces without spaces for a language written without them', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, {
          type: 'transcript.draft',
          segments: [
            { speaker: 0, start: 0, end: 1, text: 'こんにちは' },
            { speaker: 0, start: 1, end: 2, text: '世界' },
          ],
        });
      },
      onEof: (ws) => {
        send(ws, committed(0, 0, 2, 'こんにちは世界。', { language: 'ja' }));
        done(ws, 2);
      },
    };
    const result = streamTranscription({
      model: provider().transcription(),
      audio: silence(0.3),
      inputAudioFormat: { type: 'audio/pcm' },
      providerOptions: { vocalstack: { spokenLanguage: 'ja' } },
    });
    const partials: string[] = [];
    for await (const part of result.fullStream) if (part.type === 'transcript-partial') partials.push(part.text);
    expect(partials).toEqual(['こんにちは世界']);
  });

  it('gives ISO language codes back', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'Sugeng enjing.', { language: 'jw' }));
        done(ws, 1);
      },
    };
    const result = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1) });
    expect(result.language).toBe('jv');
  });
});

describe('translated speech as PCM', () => {
  it('skips a clip it cannot decode with an error part and goes on', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.'));
        send(ws, sentence(0, 'Hello.', { es: 'Hola.' }));
        send(ws, voice(0, new Uint8Array([1, 2, 3, 4, 5])));
        send(ws, committed(1, 1, 2, 'Thanks.'));
        send(ws, sentence(1, 'Thanks.', { es: 'Gracias.' }));
        send(ws, voice(1, ogg));
      },
      onEof: (ws) => done(ws, 2),
    };
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: silence(0.3),
      inputAudioFormat: { type: 'audio/pcm' },
      outputAudioFormat: { type: 'audio/pcm', rate: 24000 },
      targetLanguage: 'es',
    });
    const types: string[] = [];
    for await (const part of result.fullStream) types.push(part.type);
    expect(types.filter((t) => t === 'error')).toHaveLength(1);
    expect(types.filter((t) => t === 'audio')).toHaveLength(1);
    expect(await result.translationText).toBe('Hola. Gracias.');
  });

  it('sends audio/L16 as big-endian', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.'));
        send(ws, sentence(0, 'Hello.', { es: 'Hola.' }));
        send(ws, voice(0, ogg));
      },
      onEof: (ws) => done(ws, 1),
    };
    const run = async (type: string) => {
      const result = streamSpeechTranslation({
        model: provider().speechTranslation(),
        audio: silence(0.3),
        inputAudioFormat: { type: 'audio/pcm' },
        outputAudioFormat: { type },
        targetLanguage: 'es',
      });
      for await (const part of result.fullStream) {
        if (part.type === 'audio') return { bytes: part.audio as Uint8Array, meta: part.providerMetadata };
      }
      throw new Error('no audio');
    };
    const le = await run('audio/pcm;rate=24000');
    const be = await run('audio/L16;rate=24000');
    expect(be.meta).toMatchObject({ vocalstack: { format: 'pcm_s16be', sampleRate: 24000 } });
    expect(be.bytes.byteLength).toBe(le.bytes.byteLength);
    const i = le.bytes.findIndex((b, k) => k % 2 === 0 && b !== le.bytes[k + 1]);
    expect([be.bytes[i], be.bytes[i + 1]]).toEqual([le.bytes[i + 1], le.bytes[i]]);
  });
});

describe('sessions, retries and output', () => {
  it('does not retry a file once VocalStack has accepted it', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, { type: 'error', code: 'internal', message: 'something broke', retryable: true });
        ws.close(1011);
      },
    };
    const err = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1) }).catch((e) => e);
    expect(err).toBeDefined();
    expect(server.sessions).toHaveLength(1);
  });

  it('reads a fast source no further than 10 s ahead of real time, in small pieces', async () => {
    server.script = { onEof: (ws) => done(ws, 1) };
    const rate = 48000;
    const big = new Uint8Array(rate * 2 * 20);
    let pulls = 0;
    const audio = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulls++ === 0) c.enqueue(big);
        else c.close();
      },
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const t0 = Date.now();
    const result = streamTranscription({ model: provider().transcription(), audio, inputAudioFormat: { type: 'audio/pcm', rate } });
    await Promise.resolve(result.text).catch(() => {});
    clearInterval(timer);
    expect(Date.now() - t0).toBeGreaterThan(9000);
    expect(ticks).toBeGreaterThan(100);
    expect(server.sessions[0].binary.length).toBeGreaterThan(1);
  }, 30_000);

  it('gives the reason in the error when nothing was heard', async () => {
    server.script = { onEof: (ws) => done(ws, 1, 'max_silence') };
    const result = streamTranscription({ model: provider().transcription(), audio: silence(0.3), inputAudioFormat: { type: 'audio/pcm' } });
    const err = (await Promise.resolve(result.text).catch((e: unknown) => e)) as { cause?: { name?: string; info?: unknown } };
    expect(err?.cause?.name).toBe('VocalStackNothingHeardError');
    expect(err?.cause?.info).toMatchObject({ sessionId: 'rs_0', doneReason: 'max_silence' });
  });

  it('refuses audio with more than one channel', async () => {
    const model = provider().transcription();
    await expect(model.doStream({ audio: silence(0.1), inputAudioFormat: { type: 'audio/L16;rate=16000;channels=2' } })).rejects.toThrow(/mono/);
  });

  it('warns that a rate is not used for Ogg output', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.'));
        send(ws, sentence(0, 'Hello.', { es: 'Hola.' }));
      },
      onEof: (ws) => done(ws, 1),
    };
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: silence(0.3),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      outputAudioFormat: { type: 'audio/ogg', rate: 16000 },
      targetLanguage: 'es',
    });
    expect(await result.warnings).toEqual([expect.objectContaining({ feature: 'outputAudioFormat.rate' })]);
    expect(await result.translationText).toBe('Hola.');
  });

  it('passes voiceCloning on, reports voiceStatus and leaves out a dropped sentence', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.'));
        send(ws, sentence(0, 'Hello.', { es: 'Hola.' }));
        send(ws, committed(1, 1, 2, 'Um.'));
        send(ws, sentence(1, 'Um.', { es: 'Eh.' }));
        send(ws, { type: 'transcript.sentence', sentence: { sentenceId: 1, status: 'dropped', text: 'Um.', seqs: [1], speaker: 0, start: 1, end: 2, translations: null } });
        send(ws, { type: 'transcript.voiceStatus', lang: 'es', state: 'preparing', detail: 'voices start in a moment' });
      },
      onEof: (ws) => done(ws, 2),
    };
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: silence(0.3),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      targetLanguage: 'es',
      providerOptions: { vocalstack: { voiceCloning: true } },
    });
    expect(await result.translationText).toBe('Hola.');
    const meta = (await result.providerMetadata).vocalstack as { sentences: unknown[]; voiceStatus: unknown[] };
    expect(meta.sentences).toHaveLength(1);
    expect(meta.voiceStatus).toEqual([{ lang: 'es', state: 'preparing', detail: 'voices start in a moment' }]);
    expect(server.sessions[0].options).toMatchObject({ voiceCloning: true, voice: ['es'] });
  });

  it('leaves words out when there are none, and joins Thai without spaces', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'สวัสดี', { language: 'th' }));
        send(ws, committed(1, 1, 2, 'ครับ', { language: 'th' }));
        done(ws, 2);
      },
    };
    const result = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1) });
    expect(result.text).toBe('สวัสดีครับ');
    expect(result.words).toBeUndefined();
  });
});

describe('starting a session', () => {
  it('sends audio that piled up while the session started at once', async () => {
    const converter = new InputConverter(parseInputAudioFormat({ type: 'audio/pcm', rate: 16000 }));
    let sent = 0;
    let ended = false;
    const session = { sendAudio: (s: Float32Array) => (sent += s.length), eof: () => (ended = true) };
    const audio = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(16000 * 2 * 24));
        c.close();
      },
    });
    const t0 = performance.now();
    await liveFeed(audio, converter, t0 - 15_000)(session as never, new AbortController().signal);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(ended).toBe(true);
    expect(sent).toBeGreaterThan(16000 * 23);
  });

  it('says the stream started before the session is ready', async () => {
    server.script = { readyDelayMs: 1500, onEof: (ws) => {
      send(ws, committed(0, 0, 1, 'Late.'));
      done(ws, 1);
    } };
    const t0 = Date.now();
    const { stream } = await provider().transcription().doStream({ audio: silence(0.2), inputAudioFormat: { type: 'audio/pcm' } });
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.value?.type).toBe('stream-start');
    expect(Date.now() - t0).toBeLessThan(1000);
    while (!(await reader.read()).done);
  });

  it('does not retry when no machine became ready in time', async () => {
    server.script = { readyDelayMs: 5000, onEof: () => {} };
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, readyDeadlineMs: 300 });
    const err = await transcribe({ model: vs.transcription(), audio: new Uint8Array(10).fill(1) }).catch((e) => e);
    expect(err).toBeDefined();
    expect(server.sessions).toHaveLength(1);
  });

  it('refuses a locked audio stream before opening a session', async () => {
    const audio = silence(1);
    audio.getReader();
    await expect(provider().transcription().doStream({ audio, inputAudioFormat: { type: 'audio/pcm' } })).rejects.toThrow(/locked/);
    expect(server.sessions).toHaveLength(0);
  });

  it('gives a draft after a retraction the id of the line it replaces', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, { type: 'transcript.retracted', seqs: [0] });
        send(ws, { type: 'transcript.draft', segments: [{ speaker: 0, start: 0, end: 1, text: 'Won' }] });
        send(ws, committed(0, 0, 1, 'Won.'));
      },
      onEof: (ws) => done(ws, 1),
    };
    const result = streamTranscription({ model: provider().transcription(), audio: silence(0.3), inputAudioFormat: { type: 'audio/pcm' } });
    const ids: Record<string, string[]> = {};
    for await (const part of result.fullStream) {
      if (part.type === 'transcript-partial' || part.type === 'transcript-final') (ids[part.type] ??= []).push(part.id ?? '');
    }
    expect(ids['transcript-partial']).toEqual(['rs_0:0', 'rs_0:0']);
    expect(ids['transcript-final']).toEqual(['rs_0:0', 'rs_0:0']);
  });
});

describe('downloading a link locally', () => {
  const vs = (fetch: typeof globalThis.fetch, extra: Record<string, unknown> = {}) =>
    createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true, fetch, ...extra });
  const refusedUnresolved = {
    create: (options: Record<string, unknown>) =>
      (options.input as { kind: string }).kind === 'url'
        ? { status: 400, body: { code: 'invalid_options', status: 400, message: 'x', data: { retryable: false, details: { link: 'unresolved' } } } }
        : undefined,
    onEof: (ws: import('ws').WebSocket) => {
      send(ws, committed(0, 0, 1, 'Fetched.'));
      done(ws, 1);
    },
  };

  it('does not follow a redirect from a public link into your own network', async () => {
    server.script = refusedUnresolved;
    const fetch = async (input: unknown, init?: RequestInit) => {
      if (String(input).startsWith('https://media.example.com')) return new Response(null, { status: 302, headers: { location: 'http://10.0.0.5/secret' } });
      return globalThis.fetch(input as string, init);
    };
    const err = await vs(fetch as typeof globalThis.fetch)
      .transcription()
      .doGenerateFromUrl({ audio: new URL('https://media.example.com/a.mp3') })
      .catch((e) => e);
    expect(APICallError.isInstance(err)).toBe(true);
    expect(err.message).toBe('Could not download the audio link.');
  });

  it('follows an ordinary redirect and keeps to the size limit', async () => {
    server.script = refusedUnresolved;
    server.media.set('/real.mp3', { type: 'audio/mpeg', body: new Uint8Array(4096).fill(1) });
    const fetch = async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u === 'https://media.example.com/a.mp3') return new Response(null, { status: 301, headers: { location: 'https://cdn.example.com/real.mp3' } });
      return globalThis.fetch(u.replace('https://cdn.example.com', server.url), init);
    };
    const ok = await vs(fetch as typeof globalThis.fetch).transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/a.mp3') });
    expect(ok?.text).toBe('Fetched.');
    const small = vs(fetch as typeof globalThis.fetch, { downloadMaxBytes: 1000 });
    await expect(small.transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/a.mp3') })).rejects.toThrow();
  });
});

describe('where a downloaded link points', () => {
  const offRefusal = {
    create: (options: Record<string, unknown>) =>
      (options.input as { kind: string }).kind === 'url'
        ? { status: 403, body: { code: 'forbidden', status: 403, message: 'Links are switched off for this account.', data: { retryable: false, details: { link: 'off' } } } }
        : undefined,
    onEof: (ws: import('ws').WebSocket) => {
      send(ws, committed(0, 0, 1, 'Fetched.'));
      done(ws, 1);
    },
  };
  const fetched: string[] = [];
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const u = String(input);
    fetched.push(u);
    if (u === 'https://media.example.com/hop.mp3') return new Response(null, { status: 302, headers: { location: 'https://sneaky.example.com/x' } });
    return globalThis.fetch(u.replace(/^https:\/\/[a-z.]+/, server.url), init);
  }) as typeof globalThis.fetch;
  const vs = () => createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true, fetch });
  afterEach(() => {
    fetched.length = 0;
    dnsAvailable = true;
  });

  it('downloads a name that points into your own network as a local link, without asking VocalStack', async () => {
    server.script = offRefusal;
    server.media.set('/a.mp3', { type: 'audio/mpeg', body: new Uint8Array(64).fill(1) });
    for (const host of ['sneaky.example.com', 'mixed.example.com']) {
      const result = await vs().transcription().doGenerateFromUrl({ audio: new URL(`https://${host}/a.mp3`) });
      expect(result?.text, host).toBe('Fetched.');
      expect(result?.warnings, host).toEqual([expect.objectContaining({ message: expect.stringMatching(/points to an address on your own network/) })]);
    }
    expect(server.sessions.map((x) => (x.options.input as { kind: string }).kind)).toEqual(['file', 'file']);
  });

  it('does not download a name that does not resolve', async () => {
    server.script = offRefusal;
    const err = await vs().transcription().doGenerateFromUrl({ audio: new URL('https://nowhere.example.com/a.mp3') }).catch((e) => e);
    expect(APICallError.isInstance(err)).toBe(true);
    expect(err.isRetryable).toBe(false);
    expect(fetched.filter((u) => u.includes('nowhere'))).toEqual([]);
  });

  it('does not follow a redirect to a name that points into your own network', async () => {
    server.script = offRefusal;
    const err = await vs().transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/hop.mp3') }).catch((e) => e);
    expect(err.message).toBe('Could not download the audio link.');
    expect(fetched.filter((u) => u.includes('sneaky'))).toEqual([]);
  });

  it('downloads a public link only where it can look the address up', async () => {
    server.script = offRefusal;
    server.media.set('/a.mp3', { type: 'audio/mpeg', body: new Uint8Array(64).fill(1) });
    expect((await vs().transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/a.mp3') }))?.text).toBe('Fetched.');
    dnsAvailable = false;
    await expect(vs().transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/a.mp3') })).rejects.toThrow(/look up the address/);
    server.media.set('/local.wav', { type: 'audio/wav', body: new Uint8Array(64).fill(1) });
    const local = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true });
    expect((await local.transcription().doGenerateFromUrl({ audio: new URL(`${server.url}/local.wav`) }))?.text).toBe('Fetched.');
  });
});

describe('lines taken back', () => {
  it('clears taken-back lines at once and gives later drafts fresh ids when the new lines get new numbers', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, committed(1, 1, 2, 'Two.'));
        send(ws, { type: 'transcript.retracted', seqs: [0, 1], fromMediaS: 0 });
        send(ws, { type: 'transcript.draft', segments: [{ speaker: 0, start: 0, end: 1, text: 'Uno' }] });
        send(ws, committed(2, 0, 1, 'Uno.'));
        send(ws, { type: 'transcript.draft', segments: [{ speaker: 0, start: 1, end: 2, text: 'Dos' }] });
        send(ws, committed(3, 1, 2, 'Dos.'));
      },
      onEof: (ws) => done(ws, 2),
    };
    const result = streamTranscription({ model: provider().transcription(), audio: silence(0.3), inputAudioFormat: { type: 'audio/pcm' } });
    const parts: Array<{ type: string; id?: string; text?: string }> = [];
    let meta: Record<string, unknown> | undefined;
    for await (const part of result.fullStream) {
      if (part.type === 'transcript-partial' || part.type === 'transcript-final') parts.push({ type: part.type, id: part.id, text: part.text });
    }
    meta = (await result.providerMetadata)?.vocalstack as Record<string, unknown>;
    expect(parts).toEqual([
      { type: 'transcript-final', id: 'rs_0:0', text: 'One.' },
      { type: 'transcript-final', id: 'rs_0:1', text: 'Two.' },
      { type: 'transcript-partial', id: 'rs_0:0', text: '' },
      { type: 'transcript-partial', id: 'rs_0:1', text: '' },
      { type: 'transcript-partial', id: 'rs_0:0', text: 'Uno' },
      { type: 'transcript-partial', id: 'rs_0:0', text: '' },
      { type: 'transcript-final', id: 'rs_0:2', text: 'Uno.' },
      { type: 'transcript-partial', id: 'rs_0:3', text: 'Dos' },
      { type: 'transcript-final', id: 'rs_0:3', text: 'Dos.' },
    ]);
    expect(meta?.retracted).toEqual(['rs_0:0', 'rs_0:1']);
    expect(await result.text).toBe('Uno. Dos.');
  });
});

describe('speaker numbers and names', () => {
  it('uses the numbers and names VocalStack sends, not the raw speaker index', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.', { speaker: 4 }));
        send(ws, committed(1, 1, 2, 'Hi.', { speaker: 7 }));
        send(ws, committed(2, 2, 3, 'Again.', { speaker: 9 }));
        send(ws, {
          type: 'transcript.speakerNumbers',
          speakers: [
            { speaker: 4, number: 1, name: 'Ana' },
            { speaker: 7, number: 2 },
            { speaker: 9, number: 1, name: 'Ana' },
          ],
        });
        done(ws, 3);
      },
    };
    const result = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1) });
    const meta = result.providerMetadata?.vocalstack as Record<string, unknown>;
    expect(meta.speakers).toBe(2);
    expect(meta.speakerLabels).toEqual([{ number: 1, name: 'Ana' }, { number: 2 }]);
    expect((meta.segments as Array<Record<string, unknown>>).map((s) => [s.speaker, s.speakerNumber, s.speakerName])).toEqual([
      [4, 1, 'Ana'],
      [7, 2, undefined],
      [9, 1, 'Ana'],
    ]);
  });
});

describe('options a call cannot use', () => {
  it('refuses crop on a live stream', async () => {
    await expect(
      provider()
        .transcription()
        .doStream({ audio: silence(0.1), inputAudioFormat: { type: 'audio/pcm' }, providerOptions: { vocalstack: { crop: { startS: 1 } } } }),
    ).rejects.toThrow(/crop applies to files and links only/);
    expect(server.sessions).toHaveLength(0);
  });

  it('warns when word timings were asked for and none came', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'No words.'));
        done(ws, 1);
      },
    };
    const result = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), timestampGranularities: ['word'] } as Parameters<typeof transcribe>[0]);
    expect(result.warnings).toEqual([expect.objectContaining({ type: 'unsupported', feature: 'timestampGranularities' })]);
  });
});

describe('connections that drop', () => {
  it('sends a file again when VocalStack restarts during it, with no second session', async () => {
    let eofs = 0;
    server.script = {
      onEof: (ws) => {
        if (eofs++ === 0) {
          ws.close(1012, 'restart');
          return;
        }
        send(ws, committed(0, 0, 1, 'After the restart.'));
        done(ws, 1);
      },
    };
    const audio = new Uint8Array(1000).fill(7);
    const result = await transcribe({ model: provider().transcription(), audio });
    expect(result.text).toBe('After the restart.');
    expect(server.sessions).toHaveLength(1);
    expect(eofs).toBe(2);
  });

  it('carries a live stream on after VocalStack restarts, keeping what it heard before', async () => {
    let closed = false;
    server.script = {
      onReady: (ws) => {
        if (closed) return;
        closed = true;
        send(ws, committed(0, 0, 1, 'Before.'));
        setTimeout(() => ws.close(1012, 'restart; taken=0'), 50);
      },
      onEof: (ws) => {
        send(ws, committed(1, 1, 2, 'After.'));
        done(ws, 2);
      },
    };
    const result = streamTranscription({ model: provider().transcription(), audio: silence(0.5), inputAudioFormat: { type: 'audio/pcm' } });
    const errors: unknown[] = [];
    for await (const part of result.fullStream) if (part.type === 'error') errors.push(part.error);
    expect(await result.text).toBe('Before. After.');
    expect(errors).toEqual([]);
    expect(server.sessions).toHaveLength(1);
  });
});

describe('languages, crop, start-up and reserved addresses', () => {
  it('returns translations under the tags that were asked for', async () => {
    server.script = {
      onEof: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.', { translations: { pt: 'Olá.', no: 'Hei.', jw: 'Halo.' } }));
        send(ws, sentence(0, 'Hello.', { pt: 'Olá.', no: 'Hei.', jw: 'Halo.' }));
        done(ws, 1);
      },
    };
    const result = await transcribe({
      model: provider().transcription(),
      audio: new Uint8Array(10).fill(1),
      providerOptions: { vocalstack: { translate: ['pt-BR', 'nb', 'jv'] } },
    });
    const meta = result.providerMetadata?.vocalstack as { segments: Array<{ translations: unknown }>; sentences: Array<{ translations: unknown }> };
    const want = { 'pt-BR': 'Olá.', nb: 'Hei.', jv: 'Halo.' };
    expect(meta.segments[0].translations).toEqual(want);
    expect(meta.sentences[0].translations).toEqual(want);
    expect(server.sessions[0].options.translate).toEqual(['pt', 'no', 'jw']);
  });

  it('warns when the spoken language is known by another code', async () => {
    server.script = { onEof: (ws) => { send(ws, committed(0, 0, 1, 'Hei.', { language: 'no' })); done(ws, 1); } };
    const result = await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), providerOptions: { vocalstack: { spokenLanguage: 'nb' } } });
    expect(result.warnings).toEqual([expect.objectContaining({ type: 'compatibility', feature: 'spokenLanguage' })]);
  });

  it('takes crop with only an end, and refuses an end before the start', async () => {
    server.script = { onEof: (ws) => { send(ws, committed(0, 0, 1, 'Cropped.')); done(ws, 1); } };
    await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), providerOptions: { vocalstack: { crop: { endS: 90 } } } });
    expect(server.sessions[0].options.input).toEqual({ kind: 'file', crop: { startS: 0, endS: 90 } });
    await expect(
      transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), providerOptions: { vocalstack: { crop: { startS: 30, endS: 10 } } } }),
    ).rejects.toThrow(/must be after/);
  });

  it('cancels the input audio when the stream cannot start', async () => {
    let cancelled = false;
    const audio = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } });
    await expect(
      provider().transcription().doStream({ audio, inputAudioFormat: { type: 'audio/pcm' }, providerOptions: { vocalstack: { nope: 1 } } }),
    ).rejects.toThrow();
    expect(cancelled).toBe(true);
  });

  it('sends VocalStack a public name that only your own lookup puts inside your network', async () => {
    server.script = { onReady: (ws) => { send(ws, committed(0, 0, 1, 'Through a VPN.')); done(ws, 1); }, onEof: () => {} };
    const result = await provider().transcription().doGenerateFromUrl({ audio: new URL('https://sneaky.example.com/a.mp3') });
    expect(result?.text).toBe('Through a VPN.');
    expect(server.sessions[0].options.input).toMatchObject({ kind: 'url', url: 'https://sneaky.example.com/a.mp3' });
  });

  it('leaves out a blank spoken language and reads a quoted rate', async () => {
    server.script = { onEof: (ws) => { send(ws, committed(0, 0, 1, 'Hi.')); done(ws, 1); } };
    await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), providerOptions: { vocalstack: { spokenLanguage: '  ' } } });
    expect(server.sessions[0].options).not.toHaveProperty('spokenLanguage');
    expect(parseInputAudioFormat({ type: 'audio/pcm;rate="24000"' }).rate).toBe(24000);
  });

  it('skips drafts, never finals, while the reader is behind', async () => {
    server.script = {
      onReady: (ws) => {
        for (let i = 0; i < 400; i++) send(ws, { type: 'transcript.draft', segments: [{ speaker: 0, start: 0, end: 1, text: `draft ${i}` }] });
        for (let i = 0; i < 300; i++) send(ws, committed(i, i, i + 1, `Line ${i}.`));
      },
      onEof: (ws) => done(ws, 300),
    };
    const { stream } = await provider().transcription().doStream({ audio: silence(0.2), inputAudioFormat: { type: 'audio/pcm' } });
    await new Promise((r) => setTimeout(r, 800));
    const reader = stream.getReader();
    let drafts = 0;
    let finals = 0;
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      if (value.type === 'transcript-partial') drafts++;
      if (value.type === 'transcript-final') finals++;
    }
    expect(finals).toBe(300);
    expect(drafts).toBeLessThan(400);
  });

  it('does not follow a redirect from https to http, and the error carries no cause', async () => {
    server.script = {
      create: (options: Record<string, unknown>) =>
        (options.input as { kind: string }).kind === 'url'
          ? { status: 403, body: { code: 'forbidden', status: 403, message: 'off', data: { retryable: false, details: { link: 'off' } } } }
          : undefined,
      onEof: (ws) => done(ws, 1),
    };
    const fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith('https://media.example.com')) return new Response(null, { status: 302, headers: { location: 'http://cdn.example.com/a.mp3' } });
      if (u.startsWith('http://cdn.example.com')) throw new Error('should not be fetched');
      return globalThis.fetch(input as string, init);
    }) as typeof globalThis.fetch;
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true, fetch });
    const err = await vs.transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/a.mp3') }).catch((e) => e);
    expect(err.message).toBe('Could not download the audio link.');
    expect(err.cause).toBeUndefined();
  });

  it('knows the reserved names and ranges as your own network', () => {
    for (const u of ['http://[3fff::1]/a', 'http://[2001:10::1]/a', 'http://[2001:2::1]/a', 'http://[5f00::1]/a', 'http://localhost.localdomain/a', 'http://box.test/a', 'http://a.example/a', 'http://x.invalid/a', 'http://192.88.99.1/a', 'http://[::ffff:0:a00:1]/a', 'http://[100::1]/a']) {
      expect(localLink(new URL(u)), u).toBe(true);
    }
  });

  it('clears a shown draft when an empty line takes its place', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, { type: 'transcript.retracted', seqs: [0], fromMediaS: 0 });
        send(ws, { type: 'transcript.draft', segments: [{ speaker: 0, start: 0, end: 1, text: 'Uh' }] });
        send(ws, committed(5, 0, 1, ' '));
        send(ws, committed(6, 1, 2, 'Real.'));
      },
      onEof: (ws) => done(ws, 1),
    };
    const result = streamTranscription({ model: provider().transcription(), audio: silence(0.3), inputAudioFormat: { type: 'audio/pcm' } });
    const partials: Array<[string | undefined, string]> = [];
    for await (const part of result.fullStream) if (part.type === 'transcript-partial') partials.push([part.id, part.text]);
    expect(partials).toEqual([['rs_0:0', ''], ['rs_0:0', 'Uh'], ['rs_0:0', '']]);
  });

  it('refuses audio parameters it cannot honour', async () => {
    await expect(
      provider().transcription().doStream({ audio: silence(0.1), inputAudioFormat: { type: 'audio/pcm;encoding=float32' } }),
    ).rejects.toThrow(/encoding=float32/);
  });

  it('names the model kind in an unknown model error', () => {
    expect(() => provider().speechTranslation('nova' as never)).toThrow(/speech translation model 'nova'/);
  });
});

describe('translations, options and clips', () => {
  const sentenceFrame = (id: number, text: string, translations: Record<string, string>) => sentence(id, text, translations);

  it('returns live translations with the finish metadata, from sentence frames as the server sends them', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Good morning.'));
        send(ws, sentenceFrame(0, 'Good morning.', { es: 'Buenos días.' }));
      },
      onEof: (ws) => done(ws, 1),
    };
    const result = streamTranscription({
      model: provider().transcription(),
      audio: silence(0.3),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      providerOptions: { vocalstack: { translate: ['es-MX'] } },
    });
    for await (const _ of result.fullStream);
    const meta = (await result.providerMetadata)?.vocalstack as { sentences: Array<{ translations: unknown }> };
    expect(meta.sentences).toEqual([expect.objectContaining({ text: 'Good morning.', translations: { 'es-MX': 'Buenos días.' } })]);
  });

  it('refuses a mistyped crop field', async () => {
    await expect(
      transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), providerOptions: { vocalstack: { crop: { startS: 30, ends: 90 } } } }),
    ).rejects.toThrow();
    expect(server.sessions).toHaveLength(0);
  });

  it('warns when PCM has no rate', async () => {
    server.script = { onEof: (ws) => { send(ws, committed(0, 0, 1, 'Hi.')); done(ws, 1); } };
    const { stream } = await provider().transcription().doStream({ audio: silence(0.1), inputAudioFormat: { type: 'audio/pcm' } });
    const first = (await stream.getReader().read()).value as { type: string; warnings: Array<{ message?: string }> };
    expect(first.warnings).toEqual([expect.objectContaining({ message: expect.stringMatching(/read as 16 kHz/) })]);
  });

  it('warns when a file had no speech', async () => {
    server.script = { onEof: (ws) => done(ws, 1) };
    const result = await provider().transcription().doGenerate({ audio: new Uint8Array(10).fill(1), mediaType: 'audio/mpeg' });
    expect(result.text).toBe('');
    expect(result.warnings).toEqual([expect.objectContaining({ message: expect.stringMatching(/heard no speech/) })]);
  });

  it('does not treat object keys as language codes', async () => {
    server.script = { onEof: (ws) => { send(ws, committed(0, 0, 1, 'Hi.')); done(ws, 1); } };
    await transcribe({ model: provider().transcription(), audio: new Uint8Array(10).fill(1), providerOptions: { vocalstack: { spokenLanguage: 'constructor' } } });
    expect(server.sessions[0].options.spokenLanguage).toBe('constructor');
  });

  it('fetches a speech clip sent as a link', async () => {
    server.media.set('/clip.ogg', { type: 'audio/ogg', body: ogg });
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.'));
        send(ws, sentence(0, 'Hello.', { es: 'Hola.' }));
        const frame = voice(0, ogg) as Record<string, unknown>;
        delete frame.audio;
        send(ws, { ...frame, type: 'transcript.voice', oggUrl: '/clip.ogg' });
      },
      onEof: (ws) => done(ws, 1),
    };
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: silence(0.3),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      targetLanguage: 'es',
    });
    const clips: Uint8Array[] = [];
    for await (const part of result.fullStream) if (part.type === 'audio') clips.push(part.audio as Uint8Array);
    expect(clips).toHaveLength(1);
    expect(clips[0].byteLength).toBe(ogg.byteLength);
  });
});

describe('clip order, download reasons and the language list', () => {
  it('keeps clips in order when some come inline and some as links', async () => {
    server.media.set('/clip0.ogg', { type: 'audio/ogg', body: ogg });
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, sentence(0, 'One.', { es: 'Uno.' }));
        const linked = voice(0, ogg) as Record<string, unknown>;
        delete linked.audio;
        send(ws, { ...linked, type: 'transcript.voice', oggUrl: '/clip0.ogg' });
        send(ws, committed(1, 1, 2, 'Two.'));
        send(ws, sentence(1, 'Two.', { es: 'Dos.' }));
        send(ws, voice(1, ogg));
      },
      onEof: (ws) => done(ws, 2),
    };
    const result = streamSpeechTranslation({
      model: provider().speechTranslation(),
      audio: silence(0.3),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      targetLanguage: 'es',
    });
    const ids: string[] = [];
    for await (const part of result.fullStream) if (part.type === 'audio') ids.push(String(part.id));
    expect(ids).toEqual(['rs_0:s0:0', 'rs_0:s1:0']);
  });

  it('says why a download failed', async () => {
    server.script = {
      create: (options: Record<string, unknown>) =>
        (options.input as { kind: string }).kind === 'url'
          ? { status: 403, body: { code: 'forbidden', status: 403, message: 'off', data: { retryable: false, details: { link: 'off' } } } }
          : undefined,
      onEof: (ws) => done(ws, 1),
    };
    const fetch = (async (input: unknown, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith('https://media.example.com')) return new Response(null, { status: 302, headers: { location: 'http://[bad' } });
      return globalThis.fetch(input as string, init);
    }) as typeof globalThis.fetch;
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true, fetch });
    const err = await vs.transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/a.mp3') }).catch((e) => e);
    expect(APICallError.isInstance(err)).toBe(true);
    expect(err.data).toEqual({ reason: 'bad_redirect' });
  });

  it('asks for the language list with the client header and never a second authorization', async () => {
    const seen: Headers[] = [];
    const fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/v1/languages')) seen.push(new Headers(init?.headers));
      return globalThis.fetch(input as string, init);
    }) as typeof globalThis.fetch;
    server.script = { onReady: (ws) => { send(ws, committed(0, 0, 1, 'Hi.')); send(ws, sentence(0, 'Hi.', { es: 'Hola.' })); }, onEof: (ws) => done(ws, 1) };
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, fetch, headers: { Authorization: 'Bearer other', 'x-team': 'a' } });
    const result = streamSpeechTranslation({ model: vs.speechTranslation(), audio: silence(0.2), inputAudioFormat: { type: 'audio/pcm', rate: 16000 }, targetLanguage: 'es' });
    for await (const _ of result.fullStream);
    expect(seen).toHaveLength(1);
    expect(seen[0].get('authorization')).toBeNull();
    expect(seen[0].get('x-team')).toBe('a');
    expect(seen[0].get('x-vocalstack-client')).toMatch(/^ai-sdk\//);
  });
});

describe('the order of translated text', () => {
  const untranslated = (id: number, text: string): Frame => ({
    type: 'transcript.sentence',
    sentence: { sentenceId: id, status: 'closed', text, seqs: [id], speaker: 0, start: id, end: id + 1, language: 'en', translations: null },
  });
  const run = async () => {
    const result = streamSpeechTranslation({ model: provider().speechTranslation(), audio: silence(0.2), inputAudioFormat: { type: 'audio/pcm', rate: 16000 }, targetLanguage: 'es', providerOptions: { vocalstack: { voice: false } } });
    const deltas: Array<{ delta: string; at: number }> = [];
    const t0 = Date.now();
    for await (const part of result.fullStream) if (part.type === 'output-text-delta') deltas.push({ delta: part.delta, at: Date.now() - t0 });
    return deltas;
  };

  it('sends translations in sentence order when a later one is translated first', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, committed(1, 1, 2, 'Two.'));
        send(ws, untranslated(0, 'One.'));
        send(ws, sentence(1, 'Two.', { es: 'Dos.' }));
        setTimeout(() => send(ws, sentence(0, 'One.', { es: 'Uno.' })), 100);
      },
      onEof: (ws) => void setTimeout(() => done(ws, 2), 300),
    };
    const deltas = await run();
    expect(deltas.map((d) => d.delta).join('')).toBe('Uno. Dos.');
  });

  it('sends a held translation at once when the sentence it waits behind is dropped', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Um.'));
        send(ws, committed(1, 1, 2, 'Two.'));
        send(ws, untranslated(0, 'Um.'));
        send(ws, sentence(1, 'Two.', { es: 'Dos.' }));
        setTimeout(() => send(ws, { type: 'transcript.sentence', sentence: { sentenceId: 0, status: 'dropped', text: 'Um.', seqs: [0], speaker: 0, start: 0, end: 1, translations: null } }), 100);
      },
      onEof: (ws) => void setTimeout(() => done(ws, 2), 2000),
    };
    const deltas = await run();
    expect(deltas.map((d) => d.delta)).toEqual(['Dos.']);
    expect(deltas[0].at).toBeLessThan(1500);
  });

  it('asks VocalStack to recognise the saved speakers given, and warns that voiceCloning needs them', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Hello.'));
        send(ws, sentence(0, 'Hello.', { es: 'Hola.' }));
      },
      onEof: (ws) => done(ws, 1),
    };
    const go = async (vocalstack: JSONObject) => {
      const result = streamSpeechTranslation({ model: provider().speechTranslation(), audio: silence(0.2), inputAudioFormat: { type: 'audio/pcm', rate: 16000 }, targetLanguage: 'es', providerOptions: { vocalstack } });
      for await (const _ of result.fullStream);
      return (await result.warnings) as unknown[];
    };
    expect(await go({ voiceCloning: true })).toContainEqual(expect.objectContaining({ type: 'unsupported', feature: 'voiceCloning' }));
    expect(await go({ voiceCloning: true, identifySpeakers: [{ id: 'spk_1', name: 'Ana', color: '#c0ffee' }] })).not.toContainEqual(expect.objectContaining({ feature: 'voiceCloning' }));
    expect(server.sessions.at(-1)!.options).toMatchObject({ voiceCloning: true, identifySpeakers: [{ id: 'spk_1', name: 'Ana', color: '#c0ffee' }] });
  });

  it('leaves no timer running when the stream fails while a translation is held', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, committed(1, 1, 2, 'Two.'));
        send(ws, untranslated(0, 'One.'));
        send(ws, sentence(1, 'Two.', { es: 'Dos.' }));
        setTimeout(() => send(ws, { type: 'error', code: 'invalid_audio', message: 'not audio', retryable: false }), 100);
      },
      onEof: () => {},
    };
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const result = streamSpeechTranslation({ model: provider().speechTranslation(), audio: silence(0.3), inputAudioFormat: { type: 'audio/pcm', rate: 16000 }, targetLanguage: 'es', providerOptions: { vocalstack: { voice: false } } });
    const errors: unknown[] = [];
    try {
      for await (const part of result.fullStream) if (part.type === 'error') errors.push(part.error);
    } catch (e) {
      errors.push(e);
    }
    const held = set.mock.results.filter((r, i) => set.mock.calls[i][1] != null && Number(set.mock.calls[i][1]) > 4000 && Number(set.mock.calls[i][1]) <= 5000).map((r) => r.value);
    set.mockRestore();
    expect(errors.length).toBeGreaterThan(0);
    expect(held.length).toBeGreaterThan(0);
    expect(clear.mock.calls.map((c) => c[0])).toContain(held.at(-1));
    clear.mockRestore();
  });

  it('does not hold later translations for more than five seconds behind one that never comes', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'One.'));
        send(ws, committed(1, 1, 2, 'Two.'));
        send(ws, untranslated(0, 'One.'));
        send(ws, sentence(1, 'Two.', { es: 'Dos.' }));
      },
      onEof: (ws) => void setTimeout(() => done(ws, 2), 6500),
    };
    const deltas = await run();
    expect(deltas.map((d) => d.delta)).toEqual(['Dos.']);
    expect(deltas[0].at).toBeGreaterThan(4500);
    expect(deltas[0].at).toBeLessThan(6500);
  }, 15_000);
});

describe('the end of a session and option checks', () => {
  it('sends a translated sentence that was still provisional at the end as a final part', async () => {
    server.script = {
      onReady: (ws) => {
        send(ws, committed(0, 0, 1, 'Last words.'));
        send(ws, { type: 'transcript.sentence', sentence: { sentenceId: 0, status: 'closed', provisional: true, text: 'Last words.', seqs: [0], speaker: 0, start: 0, end: 1, language: 'en', translations: { es: 'Últimas palabras.' } } });
      },
      onEof: (ws) => done(ws, 1),
    };
    const result = streamSpeechTranslation({ model: provider().speechTranslation(), audio: silence(0.2), inputAudioFormat: { type: 'audio/pcm', rate: 16000 }, targetLanguage: 'es', providerOptions: { vocalstack: { voice: false } } });
    const finals: string[] = [];
    for await (const part of result.fullStream) if (part.type === 'output-text-final') finals.push(part.text);
    expect(finals).toEqual(['Últimas palabras.']);
  });

  it('checks the options before downloading a local link', async () => {
    let fetched = 0;
    const fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('/local.wav')) fetched++;
      return globalThis.fetch(input as string, init);
    }) as typeof globalThis.fetch;
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true, fetch });
    await expect(
      vs.transcription().doGenerateFromUrl({ audio: new URL(`${server.url}/local.wav`), providerOptions: { vocalstack: { speakerLabel: 'on' } } }),
    ).rejects.toThrow();
    expect(fetched).toBe(0);
  });

  it('reports a redirect with no Location as a status failure', async () => {
    const fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('/nolocation')) return new Response(null, { status: 302 });
      return globalThis.fetch(input as string, init);
    }) as typeof globalThis.fetch;
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true, fetch });
    const err = await vs.transcription().doGenerateFromUrl({ audio: new URL(`${server.url}/nolocation`) }).catch((e) => e);
    expect(err.data).toEqual({ reason: 'status' });
    expect(err.statusCode).toBe(302);
  });

  it('lets a client header in headers win on the language list too', async () => {
    const seen: Headers[] = [];
    const fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).endsWith('/v1/languages')) seen.push(new Headers(init?.headers));
      return globalThis.fetch(input as string, init);
    }) as typeof globalThis.fetch;
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, fetch, headers: { 'X-VocalStack-Client': 'mine/1' } });
    vs.speechTranslation();
    await new Promise((r) => setTimeout(r, 200));
    expect(seen[0]?.get('x-vocalstack-client')).toBe('mine/1');
  });
});

describe('download bodies and output options', () => {
  const offRefused = {
    create: (options: Record<string, unknown>) =>
      (options.input as { kind: string }).kind === 'url'
        ? { status: 403, body: { code: 'forbidden', status: 403, message: 'off', data: { retryable: false, details: { link: 'off' } } } }
        : undefined,
    onEof: (ws: import('ws').WebSocket) => done(ws, 1),
  };

  it('says too_large or network when the body fails after the headers', async () => {
    server.script = offRefused;
    const broken = (async (input: unknown, init?: RequestInit) => {
      if (String(input).startsWith('https://media.example.com/big')) return new Response(new Uint8Array(5000), { status: 200 });
      if (String(input).startsWith('https://media.example.com/cut')) {
        const body = new ReadableStream({ pull: (c) => c.error(new Error('socket hang up at 10.1.2.3')) });
        return new Response(body, { status: 200 });
      }
      return globalThis.fetch(input as string, init);
    }) as typeof globalThis.fetch;
    const vs = createVocalStack({ apiKey: 'vs_key_test', baseURL: server.url, downloadLinksLocally: true, fetch: broken, downloadMaxBytes: 1000 });
    const big = await vs.transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/big.mp3') }).catch((e) => e);
    expect([big.message, big.data, big.isRetryable]).toEqual(['Could not download the audio link.', { reason: 'too_large' }, false]);
    const cut = await vs.transcription().doGenerateFromUrl({ audio: new URL('https://media.example.com/cut.mp3') }).catch((e) => e);
    expect([cut.message, cut.data, cut.isRetryable, cut.cause]).toEqual(['Could not download the audio link.', { reason: 'network' }, true, undefined]);
  });

  it('refuses parameters on PCM output it cannot honour, and warns when voiceCloning has no speech to use', async () => {
    await expect(
      provider().speechTranslation().doStream({ audio: silence(0.1), inputAudioFormat: { type: 'audio/pcm', rate: 16000 }, targetLanguage: 'es', outputAudioFormat: { type: 'audio/pcm;encoding=float32' } }),
    ).rejects.toThrow(/encoding=float32/);
    server.script = { onReady: (ws) => { send(ws, committed(0, 0, 1, 'Hi.')); send(ws, sentence(0, 'Hi.', { es: 'Hola.' })); }, onEof: (ws) => done(ws, 1) };
    const { stream } = await provider().speechTranslation().doStream({
      audio: silence(0.2),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      targetLanguage: 'es',
      providerOptions: { vocalstack: { voice: false, voiceCloning: true } },
    });
    const reader = stream.getReader();
    const first = (await reader.read()).value as { warnings: Array<{ feature?: string }> };
    expect(first.warnings).toEqual([expect.objectContaining({ feature: 'voiceCloning' })]);
    while (!(await reader.read()).done);
    expect(server.sessions.at(-1)?.options).not.toHaveProperty('voiceCloning');
  });
});
