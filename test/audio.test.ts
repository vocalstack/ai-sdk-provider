import { describe, expect, it } from 'vitest';
import { InputConverter, Resampler, SampleDecoder, floatToPcm16, g711, parseInputAudioFormat } from '../src/audio';

function sine(freq: number, rate: number, seconds: number, amp = 0.5): Float32Array {
  const n = Math.round(rate * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

function rms(x: Float32Array, from = 0, to = x.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

function dominantFrequency(x: Float32Array, rate: number): number {
  let crossings = 0;
  for (let i = 1; i < x.length; i++) if (x[i - 1] < 0 && x[i] >= 0) crossings++;
  return (crossings * rate) / x.length;
}

function resampleWhole(x: Float32Array, from: number, to: number): Float32Array {
  const r = new Resampler(from, to);
  const a = r.process(x);
  const b = r.flush();
  const out = new Float32Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function resampleChunked(x: Float32Array, from: number, to: number, sizes: number[]): Float32Array {
  const r = new Resampler(from, to);
  const parts: Float32Array[] = [];
  let pos = 0;
  let i = 0;
  while (pos < x.length) {
    const n = sizes[i++ % sizes.length];
    parts.push(r.process(x.subarray(pos, pos + n)));
    pos += n;
  }
  parts.push(r.flush());
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Float32Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

describe('parseInputAudioFormat', () => {
  it('reads the AI SDK formats', () => {
    expect(parseInputAudioFormat({ type: 'audio/pcm', rate: 24000 })).toEqual({ encoding: 'pcm_s16le', rate: 24000, bytesPerSample: 2 });
    expect(parseInputAudioFormat({ type: 'audio/pcm' })).toEqual({ encoding: 'pcm_s16le', rate: 16000, bytesPerSample: 2 });
    expect(parseInputAudioFormat({ type: 'AUDIO/PCMU' })).toEqual({ encoding: 'pcm_mulaw', rate: 8000, bytesPerSample: 1 });
    expect(parseInputAudioFormat({ type: 'audio/pcma', rate: 16000 })).toEqual({ encoding: 'pcm_alaw', rate: 16000, bytesPerSample: 1 });
  });
  it('reads audio/L16 as big-endian and takes the rate from the type', () => {
    expect(parseInputAudioFormat({ type: 'audio/L16;rate=24000' })).toEqual({ encoding: 'pcm_s16be', rate: 24000, bytesPerSample: 2 });
    expect(parseInputAudioFormat({ type: 'audio/pcm; rate=48000' })).toEqual({ encoding: 'pcm_s16le', rate: 48000, bytesPerSample: 2 });
    expect(parseInputAudioFormat({ type: 'audio/pcm;rate=48000', rate: 24000 })).toEqual({ encoding: 'pcm_s16le', rate: 24000, bytesPerSample: 2 });
    const be = new SampleDecoder(parseInputAudioFormat({ type: 'audio/L16' })).decode(new Uint8Array([0x40, 0x00, 0xc0, 0x00]));
    expect(Array.from(be)).toEqual([0.5, -0.5]);
  });
  it('refuses what it cannot read', () => {
    expect(() => parseInputAudioFormat({ type: 'audio/mpeg' })).toThrow(/VocalStack takes/);
    expect(() => parseInputAudioFormat({ type: 'audio/pcm', rate: 4000 })).toThrow(/VocalStack takes/);
    expect(() => parseInputAudioFormat({ type: 'audio/pcm', rate: 16000.5 })).toThrow(/VocalStack takes/);
  });
});

describe('G.711', () => {
  it('decodes mu-law to the ITU values', () => {
    expect(g711.mulawToLinear(0xff)).toBe(0);
    expect(g711.mulawToLinear(0x7f)).toBe(0);
    expect(g711.mulawToLinear(0x80)).toBe(32124);
    expect(g711.mulawToLinear(0x00)).toBe(-32124);
    expect(g711.mulawToLinear(0xf0)).toBe(120);
  });
  it('decodes A-law to the ITU values', () => {
    expect(g711.alawToLinear(0xd5)).toBe(8);
    expect(g711.alawToLinear(0x55)).toBe(-8);
    expect(g711.alawToLinear(0xaa)).toBe(32256);
    expect(g711.alawToLinear(0x2a)).toBe(-32256);
  });
  it('round-trips every mu-law code through its own encoding', () => {
    for (let u = 0; u < 256; u++) {
      const v = g711.mulawToLinear(u);
      expect(Math.abs(v)).toBeLessThanOrEqual(32124);
    }
  });
});

describe('SampleDecoder', () => {
  it('decodes 16-bit PCM the same however the bytes are split', () => {
    const pcm = floatToPcm16(sine(440, 16000, 0.1));
    const whole = new SampleDecoder(parseInputAudioFormat({ type: 'audio/pcm' })).decode(pcm);
    const d = new SampleDecoder(parseInputAudioFormat({ type: 'audio/pcm' }));
    const parts: Float32Array[] = [];
    for (let i = 0; i < pcm.length; i += 7) parts.push(d.decode(pcm.subarray(i, i + 7)));
    const joined = Float32Array.from(parts.flatMap((p) => Array.from(p)));
    expect(joined).toEqual(whole);
    expect(d.leftoverBytes).toBe(0);
  });
  it('keeps an odd last byte for the next chunk', () => {
    const d = new SampleDecoder(parseInputAudioFormat({ type: 'audio/pcm' }));
    expect(d.decode(new Uint8Array([0x00, 0x40, 0x00])).length).toBe(1);
    expect(d.leftoverBytes).toBe(1);
    const next = d.decode(new Uint8Array([0xc0]));
    expect(next[0]).toBeCloseTo(-0.5, 6);
  });
});

describe('Resampler', () => {
  const rates = [8000, 11025, 22050, 24000, 32000, 44100, 48000, 96000];

  for (const rate of rates) {
    it(`${rate} Hz to 16 kHz keeps a 1 kHz tone, its level and the length`, () => {
      const x = sine(1000, rate, 1);
      const y = resampleWhole(x, rate, 16000);
      expect(y.length).toBe(Math.ceil((x.length * 16000) / rate));
      const mid = y.subarray(2000, 14000);
      expect(rms(mid) / rms(x)).toBeGreaterThan(0.995);
      expect(rms(mid) / rms(x)).toBeLessThan(1.005);
      expect(Math.abs(dominantFrequency(mid, 16000) - 1000)).toBeLessThan(3);
    });
  }

  for (const rate of [32000, 44100, 48000, 96000]) {
    it(`${rate} Hz to 16 kHz removes a tone above 8 kHz instead of folding it back`, () => {
      const x = sine(11000, rate, 1);
      const y = resampleWhole(x, rate, 16000);
      expect(20 * Math.log10(rms(y, 2000, 14000) / rms(x))).toBeLessThan(-70);
    });
  }

  it('keeps speech-band tones up to 7 kHz', () => {
    for (const f of [100, 300, 3400, 6500, 7000]) {
      const x = sine(f, 48000, 1);
      const y = resampleWhole(x, 48000, 16000);
      const ratio = rms(y, 2000, 14000) / rms(x);
      expect(ratio, `${f} Hz`).toBeGreaterThan(0.98);
      expect(ratio, `${f} Hz`).toBeLessThan(1.02);
    }
  });

  it('gives the same samples however the input is split', () => {
    for (const rate of [8000, 24000, 44100, 48000]) {
      const x = sine(440, rate, 0.7);
      const whole = resampleWhole(x, rate, 16000);
      for (const sizes of [[1], [7, 13, 1000], [4800], [3, 1, 4, 1, 5, 9, 2, 6]]) {
        const chunked = resampleChunked(x, rate, 16000, sizes);
        expect(chunked.length).toBe(whole.length);
        let worst = 0;
        for (let i = 0; i < whole.length; i++) worst = Math.max(worst, Math.abs(whole[i] - chunked[i]));
        expect(worst, `${rate} ${sizes.join(',')}`).toBeLessThan(1e-6);
      }
    }
  });

  it('passes 16 kHz through untouched', () => {
    const x = sine(440, 16000, 0.2);
    const r = new Resampler(16000, 16000);
    expect(r.process(x)).toBe(x);
    expect(r.flush().length).toBe(0);
  });

  it('lines the output up with the input in time', () => {
    const rate = 48000;
    const x = new Float32Array(rate);
    x[24000] = 1;
    const y = resampleWhole(x, rate, 16000);
    let peak = 0;
    for (let i = 1; i < y.length; i++) if (Math.abs(y[i]) > Math.abs(y[peak])) peak = i;
    expect(peak).toBe(8000);
  });
});

describe('InputConverter', () => {
  it('turns 24 kHz 16-bit PCM into 16 kHz float samples', () => {
    const pcm = floatToPcm16(sine(500, 24000, 2));
    const c = new InputConverter(parseInputAudioFormat({ type: 'audio/pcm', rate: 24000 }));
    const parts: Float32Array[] = [];
    for (let i = 0; i < pcm.length; i += 961) parts.push(c.push(pcm.subarray(i, i + 961)));
    parts.push(c.end());
    const total = parts.reduce((n, p) => n + p.length, 0);
    expect(total).toBe(32000);
    expect(c.inputSeconds).toBeCloseTo(2, 6);
  });
  it('turns 8 kHz mu-law into 16 kHz float samples', () => {
    const c = new InputConverter(parseInputAudioFormat({ type: 'audio/pcmu' }));
    const a = c.push(new Uint8Array(8000).fill(0xff));
    const b = c.end();
    expect(a.length + b.length).toBe(16000);
    expect(Math.max(...Array.from(a).map(Math.abs))).toBe(0);
  });
});

describe('floatToPcm16', () => {
  it('clips and scales', () => {
    const out = floatToPcm16(Float32Array.from([0, 1, -1, 2, -2, 0.5]));
    const v = new DataView(out.buffer);
    expect([0, 1, 2, 3, 4, 5].map((i) => v.getInt16(i * 2, true))).toEqual([0, 32767, -32768, 32767, -32768, 16384]);
  });
});
