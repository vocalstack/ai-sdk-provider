import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { OggOpusToPcm, readOggOpus } from '../src/ogg-opus';

const fixture = fileURLToPath(new URL('./fixtures/tone-440-1.5s.ogg', import.meta.url));
const clip = new Uint8Array(readFileSync(fixture));

function samplesOf(pcm: Uint8Array): Int16Array {
  return new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
}

function zeroCrossingRate(x: Int16Array, rate: number): number {
  let c = 0;
  for (let i = 1; i < x.length; i++) if (x[i - 1] < 0 && x[i] >= 0) c++;
  return (c * rate) / x.length;
}

function ffmpegLength(rate: number): number | null {
  try {
    const out = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', fixture, '-f', 's16le', '-ac', '1', '-ar', String(rate), '-'], {
      maxBuffer: 1 << 24,
    });
    return out.length / 2;
  } catch {
    return null;
  }
}

describe('readOggOpus', () => {
  it('reads the header and the audio packets', () => {
    const ogg = readOggOpus(clip);
    expect(ogg.channels).toBe(1);
    expect(ogg.preSkip).toBeGreaterThan(0);
    expect(ogg.packets.length).toBeGreaterThan(50);
    expect(ogg.lastGranule).toBeGreaterThan(48000);
  });
  it('refuses what is not Ogg Opus', () => {
    expect(() => readOggOpus(new Uint8Array([1, 2, 3, 4]))).toThrow();
    expect(() => readOggOpus(clip.subarray(0, 40))).toThrow();
  });
});

describe('OggOpusToPcm', () => {
  for (const rate of [24000, 16000, 48000, 44100, 22050]) {
    it(`decodes a clip to ${rate} Hz 16-bit PCM of the right length and pitch`, async () => {
      const d = new OggOpusToPcm(rate);
      const pcm = await d.decode(clip);
      d.close();
      const s = samplesOf(pcm);
      const expected = ffmpegLength(rate) ?? Math.round(1.5 * rate);
      expect(Math.abs(s.length - expected)).toBeLessThanOrEqual(Math.ceil(rate / 1000));
      expect(Math.abs(zeroCrossingRate(s.subarray(Math.round(rate * 0.1), Math.round(rate * 1.4)), rate) - 440)).toBeLessThan(3);
      let peak = 0;
      for (const v of s) peak = Math.max(peak, Math.abs(v));
      expect(peak / 32768).toBeGreaterThan(0.05);
      expect(peak / 32768).toBeLessThan(0.08);
    });
  }
  it('decodes clip after clip with one decoder', async () => {
    const d = new OggOpusToPcm(24000);
    const a = await d.decode(clip);
    const b = await d.decode(clip);
    d.close();
    expect(b).toEqual(a);
  });
});
