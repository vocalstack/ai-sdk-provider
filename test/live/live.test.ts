import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APICallError } from '@ai-sdk/provider';
import { streamSpeechTranslation, streamTranscription, transcribe } from 'ai';
import { beforeAll, describe, expect, it } from 'vitest';
import { createVocalStack } from '../../src/index';
import { OggOpusToPcm } from '../../src/ogg-opus';

const OUT = fileURLToPath(new URL('./out/', import.meta.url));
const RECORDINGS = process.env.VS_RECORDINGS ?? '';
const report: string[] = [];

function note(line: string) {
  report.push(line);
  writeFileSync(`${OUT}report.md`, report.join('\n') + '\n');
  console.log(line);
}

function words(s: string): string[] {
  return s
    .toLowerCase()
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function wer(reference: string, hypothesis: string): number {
  const r = words(reference);
  const h = words(hypothesis);
  const d: number[][] = Array.from({ length: r.length + 1 }, (_, i) => [i, ...new Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0][j] = j;
  for (let i = 1; i <= r.length; i++) {
    for (let j = 1; j <= h.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    }
  }
  return d[r.length][h.length] / Math.max(1, r.length);
}

function bestPrefixWer(expectedLines: string[], hypothesis: string): number {
  let best = Infinity;
  let text = '';
  for (const line of expectedLines) {
    text = text ? `${text} ${line}` : line;
    best = Math.min(best, wer(text, hypothesis));
  }
  return best;
}

function expectedOf(name: string): string[] {
  const rows = JSON.parse(readFileSync(`${RECORDINGS}/${name}.expected.json`, 'utf8')) as Array<[number, string]>;
  return rows.map((r) => r[1]);
}

function decode(input: string[], args: string[]): Buffer {
  return execFileSync('ffmpeg', ['-loglevel', 'error', ...input, ...args, '-'], { maxBuffer: 1 << 28 });
}

function wav(pcm16: Buffer, rate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm16.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([h, pcm16]);
}

function paced(pcm: Buffer, rate: number, chunkMs: number, speed = 1, asBase64 = false): ReadableStream<Uint8Array | string> {
  const chunk = Math.round((rate * chunkMs) / 1000) * 2;
  let pos = 0;
  const start = performance.now();
  return new ReadableStream({
    async pull(c) {
      if (pos >= pcm.length) {
        c.close();
        return;
      }
      const due = start + (pos / 2 / rate) * (1000 / speed);
      const wait = due - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const piece = new Uint8Array(pcm.subarray(pos, pos + chunk));
      pos += chunk;
      c.enqueue(asBase64 ? Buffer.from(piece).toString('base64') : piece);
    },
  });
}

const key = (() => {
  if (process.env.VOCALSTACK_API_KEY) return process.env.VOCALSTACK_API_KEY;
  const file = fileURLToPath(new URL('../../.env.live', import.meta.url));
  if (!existsSync(file)) return undefined;
  const m = /VOCALSTACK_API_KEY=(\S+)/.exec(readFileSync(file, 'utf8'));
  return m?.[1];
})();

const vs = createVocalStack({ apiKey: key, ...(process.env.VOCALSTACK_BASE_URL && { baseURL: process.env.VOCALSTACK_BASE_URL }) });

let en60: Buffer;
let ro35: Buffer;

beforeAll(() => {
  if (!key) throw new Error('Put VOCALSTACK_API_KEY in the environment or in .env.live');
  if (!RECORDINGS) throw new Error('Set VS_RECORDINGS to a folder with test-podcast (16 kHz mono f32le), test-1.wav (Romanian) and their .expected.json transcripts');
  mkdirSync(OUT, { recursive: true });
  note(`# Live run ${new Date().toISOString()}`);
  en60 = decode(['-f', 'f32le', '-ar', '16000', '-ac', '1', '-i', `${RECORDINGS}/test-podcast`], ['-t', '60', '-f', 'wav', '-ac', '1', '-ar', '16000']);
  ro35 = readFileSync(`${RECORDINGS}/test-1.wav`);
  writeFileSync(`${OUT}en60.wav`, en60);
});

describe('live: transcribe', () => {
  it('a 60 s English file', async () => {
    const t0 = performance.now();
    const r = await transcribe({ model: vs.transcription(), audio: en60 });
    const s = (performance.now() - t0) / 1000;
    const w = bestPrefixWer(expectedOf('test-podcast'), r.text);
    note(`- file en 60 s: ${s.toFixed(1)} s wall, WER ${(w * 100).toFixed(1)}%, ${r.segments.length} segments, ${r.words?.length} words, language ${r.language}, duration ${r.durationInSeconds}`);
    note(`  text: ${r.text.slice(0, 300)}…`);
    expect(w).toBeLessThan(0.12);
    expect(r.language).toBe('en');
    expect(r.durationInSeconds).toBeGreaterThan(59);
    expect(r.durationInSeconds).toBeLessThan(61);
    for (let i = 1; i < r.segments.length; i++) expect(r.segments[i].startSecond).toBeGreaterThanOrEqual(r.segments[i - 1].startSecond);
    for (const word of r.words ?? []) {
      expect(word.endSecond).toBeGreaterThanOrEqual(word.startSecond);
      expect(word.endSecond).toBeLessThanOrEqual(61);
    }
  });

  it('a 35 s Romanian file with English translations', async () => {
    const r = await transcribe({
      model: vs.transcription(),
      audio: ro35,
      providerOptions: { vocalstack: { spokenLanguage: 'ro', translate: ['en'], speakerLabels: 'on' } },
    });
    const w = bestPrefixWer(expectedOf('test-1'), r.text);
    const meta = r.providerMetadata?.vocalstack as { segments: Array<{ translations?: Record<string, string> }>; sentences: Array<{ translations?: Record<string, string> }>; speakers: number };
    const translated = meta.sentences.filter((s) => s.translations?.en).length;
    note(`- file ro 35 s: WER ${(w * 100).toFixed(1)}%, ${meta.speakers} speakers, ${translated}/${meta.sentences.length} sentences translated`);
    note(`  en: ${meta.sentences.map((s) => s.translations?.en).join(' ')}`);
    expect(w).toBeLessThan(0.25);
    expect(r.language).toBe('ro');
    expect(meta.sentences.length).toBeGreaterThanOrEqual(5);
    expect(translated).toBe(meta.sentences.length);
    expect(meta.speakers).toBeGreaterThanOrEqual(2);
  });

  it('a link to an audio file', async () => {
    const r = await transcribe({ model: vs.transcription(), audio: new URL('https://raw.githubusercontent.com/openai/whisper/main/tests/jfk.flac') });
    note(`- link jfk.flac: ${r.text}`);
    expect(r.text.toLowerCase()).toContain('ask not what your country can do for you');
  });

  it('a link to an MP3 on nasa.gov', async () => {
    const t0 = performance.now();
    const r = await transcribe({ model: vs.transcription(), audio: new URL('https://www.nasa.gov/wp-content/uploads/2015/01/590325main_ringtone_kennedy_WeChoose.mp3') });
    note(`- link nasa.gov MP3 (20 s): ${((performance.now() - t0) / 1000).toFixed(1)} s wall: ${r.text}`);
    expect(r.text.toLowerCase()).toContain('moon');
  });

  it('a bad key gives a 401 APICallError', async () => {
    const bad = createVocalStack({ apiKey: 'vs_key_invalid', ...(process.env.VOCALSTACK_BASE_URL && { baseURL: process.env.VOCALSTACK_BASE_URL }) });
    const err = await transcribe({ model: bad.transcription(), audio: ro35, maxRetries: 0 }).catch((e) => e);
    note(`- bad key: ${err?.statusCode} ${err?.message}`);
    expect(APICallError.isInstance(err)).toBe(true);
    expect(err.statusCode).toBe(401);
  });
});

describe('live: streamTranscription', () => {
  it('60 s of English at real time, 24 kHz PCM in 100 ms chunks', async () => {
    const pcm = decode(['-i', `${OUT}en60.wav`], ['-f', 's16le', '-ac', '1', '-ar', '24000']);
    const t0 = performance.now();
    const result = streamTranscription({
      model: vs.transcription(),
      audio: paced(pcm, 24000, 100),
      inputAudioFormat: { type: 'audio/pcm', rate: 24000 },
      providerOptions: { vocalstack: { spokenLanguage: 'en' } },
    });
    let firstPartial = 0;
    let firstFinal = 0;
    let finals = 0;
    let partials = 0;
    const lags: number[] = [];
    for await (const part of result.fullStream) {
      const at = (performance.now() - t0) / 1000;
      if (part.type === 'transcript-partial' && part.text) {
        partials++;
        if (!firstPartial) firstPartial = at;
      }
      if (part.type === 'transcript-final') {
        finals++;
        if (!firstFinal) firstFinal = at;
        if (part.endSecond != null) lags.push(at - part.endSecond);
      }
    }
    const text = await result.text;
    const w = bestPrefixWer(expectedOf('test-podcast'), text);
    lags.sort((a, b) => a - b);
    note(
      `- stream en 60 s: first partial ${firstPartial.toFixed(1)} s, first final ${firstFinal.toFixed(1)} s, ${partials} partials, ${finals} finals, final lag median ${lags[Math.floor(lags.length / 2)]?.toFixed(1)} s / max ${lags.at(-1)?.toFixed(1)} s, WER ${(w * 100).toFixed(1)}%, duration ${await result.durationInSeconds}`,
    );
    expect(w).toBeLessThan(0.15);
    expect(finals).toBeGreaterThan(5);
    expect(partials).toBeGreaterThan(finals);
    expect(await result.durationInSeconds).toBeGreaterThan(59);
  }, 300_000);

  it('stops at once when aborted', async () => {
    const pcm = decode(['-i', `${OUT}en60.wav`], ['-f', 's16le', '-ac', '1', '-ar', '16000']);
    const controller = new AbortController();
    const result = streamTranscription({
      model: vs.transcription(),
      audio: paced(pcm, 16000, 100),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      abortSignal: controller.signal,
    });
    setTimeout(() => controller.abort(), 8000);
    const t0 = performance.now();
    const err = await Promise.resolve(result.text).catch((e) => e);
    const s = (performance.now() - t0) / 1000;
    note(`- abort after 8 s: ended after ${s.toFixed(1)} s with ${err?.name}`);
    expect(err?.name).toBe('AbortError');
    expect(s).toBeLessThan(12);
  }, 120_000);
});

describe('live: streamSpeechTranslation', () => {
  it('35 s of Romanian to English with speech, Ogg clips', async () => {
    const pcm = decode(['-i', `${RECORDINGS}/test-1.wav`], ['-f', 's16le', '-ac', '1', '-ar', '16000']);
    const t0 = performance.now();
    const result = streamSpeechTranslation({
      model: vs.speechTranslation(),
      audio: paced(pcm, 16000, 100),
      inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
      targetLanguage: 'en',
      sourceLanguage: 'ro',
    });
    let firstText = 0;
    let firstAudio = 0;
    const clips: Uint8Array[] = [];
    const finals: string[] = [];
    for await (const part of result.fullStream) {
      const at = (performance.now() - t0) / 1000;
      if (part.type === 'output-text-final') {
        finals.push(part.text);
        if (!firstText) firstText = at;
      }
      if (part.type === 'audio') {
        clips.push(part.audio as Uint8Array);
        if (!firstAudio) firstAudio = at;
      }
    }
    const meta = (await result.providerMetadata).vocalstack as Record<string, unknown>;
    note(
      `- translate ro→en 35 s: first translation ${firstText.toFixed(1)} s, first clip ${firstAudio ? firstAudio.toFixed(1) : 'none'} s, ${finals.length} sentences, ${clips.length} clips, meta ${JSON.stringify({ clips: meta.clips, clipSeconds: meta.clipSeconds, voiceStatus: meta.voiceStatus, doneReason: meta.doneReason })}`,
    );
    note(`  en: ${await result.translationText}`);
    const decoder = new OggOpusToPcm(24000);
    const pcmOut: Uint8Array[] = [];
    for (const [i, clip] of clips.entries()) {
      writeFileSync(`${OUT}ro-en-${i}.ogg`, clip);
      pcmOut.push(await decoder.decode(clip));
    }
    decoder.close();
    if (pcmOut.length) writeFileSync(`${OUT}ro-en-all.wav`, wav(Buffer.concat(pcmOut.map((p) => Buffer.from(p))), 24000));
    expect(finals.length).toBeGreaterThanOrEqual(5);
    expect(words(await result.translationText).length).toBeGreaterThan(30);
    expect(clips.length).toBeGreaterThan(0);
  }, 600_000);

  it('60 s of English to Spanish with speech as 24 kHz PCM', async () => {
    const pcm = decode(['-i', `${OUT}en60.wav`], ['-f', 's16le', '-ac', '1', '-ar', '48000']);
    const t0 = performance.now();
    const result = streamSpeechTranslation({
      model: vs.speechTranslation(),
      audio: paced(pcm, 48000, 20, 1, true),
      inputAudioFormat: { type: 'audio/pcm', rate: 48000 },
      outputAudioFormat: { type: 'audio/pcm', rate: 24000 },
      targetLanguage: 'es',
    });
    let firstAudio = 0;
    const out: Buffer[] = [];
    let sentences = 0;
    for await (const part of result.fullStream) {
      if (part.type === 'output-text-final') sentences++;
      if (part.type === 'audio') {
        out.push(Buffer.from(part.audio as Uint8Array));
        if (!firstAudio) firstAudio = (performance.now() - t0) / 1000;
      }
    }
    const all = Buffer.concat(out);
    writeFileSync(`${OUT}en-es.wav`, wav(all, 24000));
    const meta = (await result.providerMetadata).vocalstack as Record<string, unknown>;
    note(`- translate en→es 60 s, PCM out: first clip ${firstAudio ? firstAudio.toFixed(1) : 'none'} s, ${sentences} sentences, ${(all.length / 2 / 24000).toFixed(1)} s of speech, voiceStatus ${JSON.stringify(meta.voiceStatus ?? null)}`);
    note(`  es: ${(await result.translationText).slice(0, 400)}…`);
    expect(sentences).toBeGreaterThan(5);
    expect(all.length).toBeGreaterThan(0);
  }, 600_000);
});
