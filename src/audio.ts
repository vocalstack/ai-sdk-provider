import { InvalidArgumentError } from '@ai-sdk/provider';

export const ENGINE_RATE = 16_000;

export type InputEncoding = 'pcm_s16le' | 'pcm_s16be' | 'pcm_mulaw' | 'pcm_alaw';

export interface InputAudio {
  encoding: InputEncoding;
  rate: number;
  bytesPerSample: number;
}

const MIN_RATE = 8_000;
const MAX_RATE = 192_000;

export const SUPPORTED_INPUT =
  'audio/pcm (16-bit signed little-endian, mono), audio/L16 (16-bit signed big-endian, mono, RFC 2586), audio/pcmu (G.711 mu-law, mono) or audio/pcma (G.711 A-law, mono), at an integer sample rate from 8000 to 192000 Hz';

export function parseMediaType(type: string | undefined, argument = 'inputAudioFormat'): { type: string; rate?: number; others: string[] } {
  const [head, ...params] = (type ?? '').split(';');
  let rate: number | undefined;
  const others: string[] = [];
  for (const param of params) {
    const [key, raw] = param.split('=').map((s) => s.trim());
    const value = raw?.replace(/^"(.*)"$/, '$1');
    const name = key?.toLowerCase();
    if (name == null || name === '') continue;
    if (name !== 'rate' && name !== 'channels') others.push(param.trim());
    if (name === 'rate' && value != null && value !== '') rate = Number(value);
    if (name === 'channels' && value !== '1') {
      throw new InvalidArgumentError({
        argument,
        message: `VocalStack takes and sends mono audio only; got channels=${value} in '${type}'. Mix the audio down to one channel first.`,
      });
    }
  }
  return { type: head.trim().toLowerCase(), ...(rate != null && { rate }), others };
}

export function parseInputAudioFormat(format: { type: string; rate?: number } | undefined): InputAudio {
  const media = parseMediaType(format?.type);
  const type = media.type;
  const encoding: InputEncoding | undefined =
    type === 'audio/pcm'
      ? 'pcm_s16le'
      : type === 'audio/l16'
        ? 'pcm_s16be'
        : type === 'audio/pcmu' || type === 'audio/basic'
          ? 'pcm_mulaw'
          : type === 'audio/pcma'
            ? 'pcm_alaw'
            : undefined;
  if (media.others.length > 0) {
    throw new InvalidArgumentError({
      argument: 'inputAudioFormat',
      message: `VocalStack takes ${SUPPORTED_INPUT}, described by its type and rate only; '${format?.type}' has ${media.others.map((p) => `'${p}'`).join(', ')}, which it cannot honour.`,
    });
  }
  const rate = format?.rate ?? media.rate ?? (encoding === 'pcm_s16le' || encoding === 'pcm_s16be' ? ENGINE_RATE : 8_000);
  if (encoding == null || !Number.isInteger(rate) || rate < MIN_RATE || rate > MAX_RATE) {
    throw new InvalidArgumentError({
      argument: 'inputAudioFormat',
      message: `VocalStack takes ${SUPPORTED_INPUT}; got ${JSON.stringify(format ?? null)}.`,
    });
  }
  return { encoding, rate, bytesPerSample: encoding === 'pcm_s16le' || encoding === 'pcm_s16be' ? 2 : 1 };
}

function mulawToLinear(u: number): number {
  const v = ~u & 0xff;
  const exponent = (v >> 4) & 0x07;
  const mantissa = v & 0x0f;
  const magnitude = (((mantissa << 3) + 0x84) << exponent) - 0x84;
  if (magnitude === 0) return 0;
  return v & 0x80 ? -magnitude : magnitude;
}

function alawToLinear(a: number): number {
  const v = a ^ 0x55;
  const exponent = (v >> 4) & 0x07;
  const mantissa = v & 0x0f;
  const magnitude = exponent === 0 ? (mantissa << 4) + 8 : ((mantissa << 4) + 0x108) << (exponent - 1);
  return v & 0x80 ? magnitude : -magnitude;
}

const MULAW = Float32Array.from({ length: 256 }, (_, i) => mulawToLinear(i) / 32768);
const ALAW = Float32Array.from({ length: 256 }, (_, i) => alawToLinear(i) / 32768);

export const g711 = { mulawToLinear, alawToLinear };

export class SampleDecoder {
  #carry: Uint8Array = new Uint8Array(0);

  constructor(readonly format: InputAudio) {}

  decode(chunk: Uint8Array): Float32Array {
    let bytes = chunk;
    if (this.#carry.length > 0) {
      bytes = new Uint8Array(this.#carry.length + chunk.length);
      bytes.set(this.#carry);
      bytes.set(chunk, this.#carry.length);
    }
    const n = Math.floor(bytes.length / this.format.bytesPerSample);
    const used = n * this.format.bytesPerSample;
    this.#carry = bytes.slice(used);
    const out = new Float32Array(n);
    if (this.format.encoding === 'pcm_s16le' || this.format.encoding === 'pcm_s16be') {
      const little = this.format.encoding === 'pcm_s16le';
      const view = new DataView(bytes.buffer, bytes.byteOffset, used);
      for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, little) / 32768;
    } else {
      const table = this.format.encoding === 'pcm_mulaw' ? MULAW : ALAW;
      for (let i = 0; i < n; i++) out[i] = table[bytes[i]];
    }
    return out;
  }

  get leftoverBytes(): number {
    return this.#carry.length;
  }
}

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 64; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return sum;
}

const KAISER_BETA = 9;
const ZERO_CROSSINGS = 32;
const TABLE_STEPS = 512;
const PASSBAND = 0.96;

export class Resampler {
  readonly inRate: number;
  readonly outRate: number;
  readonly #half: number;
  readonly #table: Float32Array;
  readonly #tableScale: number;
  #buf: Float32Array = new Float32Array(0);
  #bufStart = 0;
  #received = 0;
  #produced = 0;
  #flushed = false;

  constructor(inRate: number, outRate: number, shape: { zeroCrossings?: number; passband?: number; beta?: number } = {}) {
    this.inRate = inRate;
    this.outRate = outRate;
    const beta = shape.beta ?? KAISER_BETA;
    const fc = 0.5 * Math.min(1, outRate / inRate) * (shape.passband ?? PASSBAND);
    this.#half = (shape.zeroCrossings ?? ZERO_CROSSINGS) / (2 * fc);
    this.#tableScale = TABLE_STEPS;
    const size = Math.ceil(this.#half * TABLE_STEPS) + 2;
    this.#table = new Float32Array(size);
    const i0b = besselI0(beta);
    for (let k = 0; k < size; k++) {
      const x = k / TABLE_STEPS;
      if (x > this.#half) {
        this.#table[k] = 0;
        continue;
      }
      const arg = 2 * fc * x;
      const sinc = arg === 0 ? 1 : Math.sin(Math.PI * arg) / (Math.PI * arg);
      const r = x / this.#half;
      const window = besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
      this.#table[k] = 2 * fc * sinc * window;
    }
  }

  get passthrough(): boolean {
    return this.inRate === this.outRate;
  }

  #kernel(distance: number): number {
    const x = Math.abs(distance) * this.#tableScale;
    const i = Math.floor(x);
    if (i + 1 >= this.#table.length) return 0;
    const f = x - i;
    return this.#table[i] + (this.#table[i + 1] - this.#table[i]) * f;
  }

  #append(samples: Float32Array): void {
    const keepFrom = Math.max(0, Math.floor(this.#timeOf(this.#produced) - this.#half) - 1 - this.#bufStart);
    const kept = this.#buf.subarray(Math.min(keepFrom, this.#buf.length));
    const next = new Float32Array(kept.length + samples.length);
    next.set(kept);
    next.set(samples, kept.length);
    this.#bufStart += this.#buf.length - kept.length;
    this.#buf = next;
  }

  #timeOf(n: number): number {
    return (n * this.inRate) / this.outRate;
  }

  #sampleAt(index: number): number {
    if (index < 0) return 0;
    const i = index - this.#bufStart;
    if (i < 0 || i >= this.#buf.length) return 0;
    return this.#buf[i];
  }

  #render(limit: number): Float32Array {
    const out: number[] = [];
    for (;;) {
      const t = this.#timeOf(this.#produced);
      if (t >= limit) break;
      const lo = Math.ceil(t - this.#half);
      const hi = Math.floor(t + this.#half);
      let acc = 0;
      for (let k = lo; k <= hi; k++) acc += this.#sampleAt(k) * this.#kernel(t - k);
      out.push(acc);
      this.#produced++;
    }
    return Float32Array.from(out);
  }

  process(samples: Float32Array): Float32Array {
    if (this.#flushed) throw new Error('Resampler already flushed');
    if (this.passthrough) {
      this.#received += samples.length;
      this.#produced += samples.length;
      return samples;
    }
    this.#append(samples);
    this.#received += samples.length;
    return this.#render(this.#received - this.#half - 1);
  }

  flush(): Float32Array {
    if (this.#flushed) return new Float32Array(0);
    this.#flushed = true;
    if (this.passthrough) return new Float32Array(0);
    return this.#render(this.#received);
  }

  get inputSamples(): number {
    return this.#received;
  }

  get outputSamples(): number {
    return this.#produced;
  }
}

export class InputConverter {
  readonly #decoder: SampleDecoder;
  readonly #resampler: Resampler;

  constructor(readonly format: InputAudio) {
    this.#decoder = new SampleDecoder(format);
    this.#resampler = new Resampler(format.rate, ENGINE_RATE);
  }

  push(chunk: Uint8Array): Float32Array {
    return this.#resampler.process(this.#decoder.decode(chunk));
  }

  end(): Float32Array {
    return this.#resampler.flush();
  }

  get inputSeconds(): number {
    return this.#resampler.inputSamples / this.format.rate;
  }
}

export function floatToPcm16(samples: Float32Array, littleEndian = true): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), littleEndian);
  }
  return out;
}

export function liveAudio(audio: unknown): ReadableStream<Uint8Array | string> {
  if (audio instanceof ReadableStream) return audio as ReadableStream<Uint8Array | string>;
  throw new InvalidArgumentError({
    argument: 'audio',
    message:
      'Live audio must be a ReadableStream of Uint8Array or base64 string chunks; wrap an async iterable in a ReadableStream first (see the README).',
  });
}

export function defaultedRateWarning(format: { type: string; rate?: number } | undefined): { type: 'other'; message: string } | undefined {
  const media = parseMediaType(format?.type);
  if ((media.type !== 'audio/pcm' && media.type !== 'audio/l16') || format?.rate != null || media.rate != null) return undefined;
  return {
    type: 'other',
    message: `No sample rate was given for ${media.type}, so the audio is read as 16 kHz. If it is recorded at another rate (24 kHz is common), set inputAudioFormat.rate or the transcript will be wrong.`,
  };
}
