import { Resampler, floatToPcm16 } from './audio';

export interface OggOpusPackets {
  channels: number;
  preSkip: number;
  lastGranule: number;
  packets: Uint8Array[];
}

export function readOggOpus(bytes: Uint8Array): OggOpusPackets {
  const packets: Uint8Array[] = [];
  let pending: Uint8Array[] = [];
  let lastGranule = -1;
  let pos = 0;
  while (pos + 27 <= bytes.length) {
    if (bytes[pos] !== 0x4f || bytes[pos + 1] !== 0x67 || bytes[pos + 2] !== 0x67 || bytes[pos + 3] !== 0x53) {
      throw new Error(`not an Ogg page at byte ${pos}`);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 27);
    const granuleLo = view.getUint32(6, true);
    const granuleHi = view.getInt32(10, true);
    const granule = granuleHi * 2 ** 32 + granuleLo;
    const segments = bytes[pos + 26];
    const tableEnd = pos + 27 + segments;
    if (tableEnd > bytes.length) throw new Error('truncated Ogg page header');
    let dataPos = tableEnd;
    for (let s = 0; s < segments; s++) {
      const lace = bytes[pos + 27 + s];
      if (dataPos + lace > bytes.length) throw new Error('truncated Ogg page');
      pending.push(bytes.subarray(dataPos, dataPos + lace));
      dataPos += lace;
      if (lace < 255) {
        const total = pending.reduce((n, p) => n + p.length, 0);
        const packet = new Uint8Array(total);
        let o = 0;
        for (const p of pending) {
          packet.set(p, o);
          o += p.length;
        }
        packets.push(packet);
        pending = [];
      }
    }
    if (granule >= 0 && !(granuleHi === -1 && granuleLo === 0xffffffff)) lastGranule = granule;
    pos = dataPos;
  }
  const head = packets[0];
  if (!head || head.length < 19 || new TextDecoder().decode(head.subarray(0, 8)) !== 'OpusHead') {
    throw new Error('not an Ogg Opus stream (no OpusHead)');
  }
  const channels = head[9];
  const preSkip = head[10] | (head[11] << 8);
  const tags = packets[1];
  const audioFrom = tags && new TextDecoder().decode(tags.subarray(0, 8)) === 'OpusTags' ? 2 : 1;
  return { channels, preSkip, lastGranule, packets: packets.slice(audioFrom) };
}

type Decoder = {
  ready: Promise<void>;
  reset: () => Promise<void>;
  free: () => void;
  decodeFrame: (frame: Uint8Array) => { channelData: Float32Array[]; samplesDecoded: number };
};

const NATIVE_RATES = new Set([8000, 12000, 16000, 24000, 48000]);

export class OggOpusToPcm {
  readonly #rate: number;
  readonly #decodeRate: number;
  readonly #littleEndian: boolean;
  #decoders = new Map<number, Decoder>();
  #closed = false;

  constructor(rate: number, littleEndian = true) {
    this.#rate = rate;
    this.#littleEndian = littleEndian;
    this.#decodeRate = NATIVE_RATES.has(rate) ? rate : 48000;
  }

  async #decoder(channels: number): Promise<Decoder> {
    let d = this.#decoders.get(channels);
    if (!d) {
      const { OpusDecoder } = (await import('opus-decoder')) as unknown as {
        OpusDecoder: new (o: { sampleRate: number; channels: number; preSkip: number }) => Decoder;
      };
      d = new OpusDecoder({ sampleRate: this.#decodeRate, channels, preSkip: 0 });
      await d.ready;
      this.#decoders.set(channels, d);
    } else {
      await d.reset();
    }
    return d;
  }

  async decode(clip: Uint8Array): Promise<Uint8Array> {
    if (this.#closed) throw new Error('the decoder is closed');
    const ogg = readOggOpus(clip);
    const decoder = await this.#decoder(ogg.channels);
    if (this.#closed) {
      this.close();
      throw new Error('the decoder is closed');
    }
    const scale = this.#decodeRate / 48000;
    const parts: Float32Array[] = [];
    let total = 0;
    for (const packet of ogg.packets) {
      const { channelData, samplesDecoded, errors } = decoder.decodeFrame(packet) as {
        channelData: Float32Array[];
        samplesDecoded: number;
        errors?: Array<{ message?: string }>;
      };
      if (errors != null && errors.length > 0) throw new Error(`Opus decoding failed: ${errors[0]?.message ?? 'bad packet'}`);
      if (samplesDecoded === 0) continue;
      let mono: Float32Array;
      if (channelData.length === 1) mono = channelData[0].subarray(0, samplesDecoded);
      else {
        mono = new Float32Array(samplesDecoded);
        for (const ch of channelData) for (let i = 0; i < samplesDecoded; i++) mono[i] += ch[i] / channelData.length;
      }
      parts.push(mono);
      total += mono.length;
    }
    const all = new Float32Array(total);
    let o = 0;
    for (const p of parts) {
      all.set(p, o);
      o += p.length;
    }
    const skip = Math.min(all.length, Math.round(ogg.preSkip * scale));
    const end = ogg.lastGranule >= 0 ? Math.min(all.length, Math.round(ogg.lastGranule * scale)) : all.length;
    let pcm = all.subarray(skip, Math.max(skip, end));
    if (this.#decodeRate !== this.#rate) {
      const r = new Resampler(this.#decodeRate, this.#rate);
      const a = r.process(pcm);
      const b = r.flush();
      const joined = new Float32Array(a.length + b.length);
      joined.set(a);
      joined.set(b, a.length);
      pcm = joined;
    }
    return floatToPcm16(pcm, this.#littleEndian);
  }

  close(): void {
    this.#closed = true;
    for (const d of this.#decoders.values()) {
      try {
        d.free();
      } catch {}
    }
    this.#decoders.clear();
  }
}
