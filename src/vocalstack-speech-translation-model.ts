import {
  InvalidArgumentError,
  type Experimental_SpeechTranslationModelV4 as SpeechTranslationModelV4,
  type Experimental_SpeechTranslationModelV4StreamOptions as SpeechTranslationModelV4StreamOptions,
  type Experimental_SpeechTranslationModelV4StreamPart as SpeechTranslationModelV4StreamPart,
  type Experimental_SpeechTranslationModelV4StreamResult as SpeechTranslationModelV4StreamResult,
  type JSONObject,
  type SharedV4Warning,
} from '@ai-sdk/provider';
import { convertBase64ToUint8Array, parseProviderOptions, readResponseWithSizeLimit } from '@ai-sdk/provider-utils';
import type { ServerFrame, SessionOptions } from '@vocalstack/js-sdk';
import { InputConverter, defaultedRateWarning, parseInputAudioFormat, parseMediaType, liveAudio } from './audio';
import { fromVocalStackLanguage, separatorFor, toVocalStackLanguage } from './languages';
import { OggOpusToPcm } from './ogg-opus';
import {
  identifyWarnings,
  knownSpeakers,
  speechTranslationOptionsSchema,
  type VocalStackModelId,
  type VocalStackSpeechTranslationOptions,
} from './options';
import { VocalStackClipDecodeError, VocalStackClipFetchError, VocalStackNothingHeardError } from './errors';
import { audioLostError, cancelAudio, clientFor, endedEarlyError, liveFeed, liveAudioUnlocked, runSession, type VocalStackConfig } from './session';
import { QUEUED_PARTS, LiveLines, Transcript } from './transcript';
import { latencyModeOf } from './vocalstack-transcription-model';

export type OutputAudio = { kind: 'ogg'; askedRate?: number } | { kind: 'pcm'; rate: number; littleEndian: boolean };

const PCM_RATES = { min: 8000, max: 48000 };

export function parseOutputAudioFormat(format: { type: string; rate?: number } | undefined): OutputAudio {
  if (format == null) return { kind: 'ogg' };
  const media = parseMediaType(format.type, 'outputAudioFormat');
  const type = media.type;
  const asked = format.rate ?? media.rate;
  if (type === 'audio/ogg' || type === 'audio/opus') {
    return { kind: 'ogg', ...(asked != null && { askedRate: asked }) };
  }
  if (type === 'audio/pcm' || type === 'audio/l16') {
    if (media.others.length > 0) {
      throw new InvalidArgumentError({
        argument: 'outputAudioFormat',
        message: `VocalStack sends ${type} as 16-bit mono PCM described by its rate only; '${format.type}' has ${media.others.map((p) => `'${p}'`).join(', ')}, which it cannot honour.`,
      });
    }
    const rate = asked ?? 24000;
    if (!Number.isInteger(rate) || rate < PCM_RATES.min || rate > PCM_RATES.max) {
      throw new InvalidArgumentError({
        argument: 'outputAudioFormat',
        message: `VocalStack can send audio/pcm at an integer sample rate from ${PCM_RATES.min} to ${PCM_RATES.max} Hz.`,
      });
    }
    return { kind: 'pcm', rate, littleEndian: type === 'audio/pcm' };
  }
  throw new InvalidArgumentError({
    argument: 'outputAudioFormat',
    message: `VocalStack sends translated speech as audio/ogg (Opus, one clip a part, the default) audio/pcm (16-bit little-endian, mono) or audio/L16 (16-bit big-endian, mono); got ${JSON.stringify(format)}.`,
  });
}

const CLIP_TIMEOUT_MS = 30_000;
const TRANSLATION_WAIT_MS = 5_000;
const CLIP_MAX_BYTES = 16 * 1024 * 1024;

export class VocalStackSpeechTranslationModel implements SpeechTranslationModelV4 {
  readonly specificationVersion = 'v4';

  constructor(
    readonly modelId: VocalStackModelId,
    private readonly config: VocalStackConfig & { voiceLanguages: (signal?: AbortSignal) => Promise<Set<string> | null> },
  ) {}

  get provider(): string {
    return this.config.provider;
  }

  async doStream(options: SpeechTranslationModelV4StreamOptions): Promise<SpeechTranslationModelV4StreamResult> {
    try {
      return await this.#openStream(options);
    } catch (e) {
      if (options.audio instanceof ReadableStream) cancelAudio(options.audio);
      throw e;
    }
  }

  async #openStream(options: SpeechTranslationModelV4StreamOptions): Promise<SpeechTranslationModelV4StreamResult> {
    const started = this.config.currentDate?.() ?? new Date();
    if (options.targetLanguage == null || options.targetLanguage.trim() === '') {
      throw new InvalidArgumentError({ argument: 'targetLanguage', message: 'targetLanguage is required.' });
    }
    const latencyMode = latencyModeOf(this.modelId);
    const format = parseInputAudioFormat(options.inputAudioFormat);
    const output = parseOutputAudioFormat(options.outputAudioFormat);
    const opts =
      (await parseProviderOptions<VocalStackSpeechTranslationOptions>({
        provider: 'vocalstack',
        providerOptions: options.providerOptions,
        schema: speechTranslationOptionsSchema,
      })) ?? {};
    const warnings: SharedV4Warning[] = [];
    const target = toVocalStackLanguage(options.targetLanguage, 'targetLanguage', warnings);
    const source =
      options.sourceLanguage != null && options.sourceLanguage.trim() !== ''
        ? toVocalStackLanguage(options.sourceLanguage, 'sourceLanguage', warnings)
        : undefined;
    let speak = opts.voice ?? true;
    if (speak) {
      const voiced = await this.config.voiceLanguages(options.abortSignal);
      if (voiced != null && !voiced.has(target)) {
        speak = false;
        warnings.push({
          type: 'unsupported',
          feature: 'audio output',
          details: `VocalStack has no voice for '${target}' yet: the translation comes as text only.`,
        });
      }
    }
    if (speak && output.kind === 'ogg' && output.askedRate != null) {
      warnings.push({
        type: 'unsupported',
        feature: 'outputAudioFormat.rate',
        details: 'Ogg Opus clips are sent as VocalStack makes them; the rate is not used. Ask for audio/pcm to get a set sample rate.',
      });
    }
    if (!speak && opts.voiceCloning === true) {
      warnings.push({ type: 'unsupported', feature: 'voiceCloning', details: 'No translated speech is made in this stream, so voiceCloning is not used.' });
    } else if (opts.voiceCloning === true && knownSpeakers(opts.identifySpeakers) == null) {
      warnings.push({
        type: 'unsupported',
        feature: 'voiceCloning',
        details: 'Only speakers recognised as saved speakers are read in a cloned voice, and identifySpeakers lists none, so everyone is read in a stock voice.',
      });
    }
    warnings.push(...identifyWarnings(opts));
    if (!speak && options.outputAudioFormat != null) {
      warnings.push({
        type: 'unsupported',
        feature: 'outputAudioFormat',
        details: 'No translated speech is made in this stream, so outputAudioFormat is not used.',
      });
    }
    const unrated = defaultedRateWarning(options.inputAudioFormat);
    if (unrated != null) warnings.push(unrated);
    const request: SessionOptions = {
      latencyMode,
      input: { kind: 'live' },
      events: { drafts: true, words: false },
      translate: [target],
      sentences: { enabled: true },
      ...(source != null && { spokenLanguage: source }),
      ...(opts.speakerLabels != null && { speakerLabels: opts.speakerLabels }),
      ...(knownSpeakers(opts.identifySpeakers) != null && { identifySpeakers: knownSpeakers(opts.identifySpeakers) }),
      ...(speak && { voice: [target] }),
      ...(speak && opts.voiceCloning != null && { voiceCloning: opts.voiceCloning }),
    };

    const config = this.config;
    const audio = liveAudio(options.audio);
    liveAudioUnlocked(audio);
    const clock = performance.now();
    const includeRaw = options.includeRawChunks === true;
    const cancelled = new AbortController();
    const abortSignal = options.abortSignal
      ? AbortSignal.any([options.abortSignal, cancelled.signal])
      : cancelled.signal;
    const { client } = await clientFor(config, options.headers);
    const pcm = output.kind === 'pcm' ? new OggOpusToPcm(output.rate, output.littleEndian) : null;

    let done = false;
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    const stream = new ReadableStream<SpeechTranslationModelV4StreamPart>({
      start: (controller) => {
        const enqueue = (part: SpeechTranslationModelV4StreamPart) => {
          if (!done) controller.enqueue(part);
        };
        const transcript = new Transcript(false, 0, source);
        const targetIso = fromVocalStackLanguage(target);
        const converter = new InputConverter(format);
        const spoken = new Set<number>();
        const voiceStatus: JSONObject[] = [];
        let sessionId = 'session';
        let outputDeltas = 0;
        let clips = 0;
        let clipSeconds = 0;
        let audioChain: Promise<void> = Promise.resolve();

        const translationOf = (s: { translations?: Record<string, string> | null; language?: string | null; text: string }) => {
          const t = s.translations?.[target];
          if (t != null && t.trim() !== '') return t.trim();
          if (s.language != null && fromVocalStackLanguage(s.language) === targetIso && s.text.trim() !== '') return s.text.trim();
          return undefined;
        };

        const behind = () => (controller.desiredSize ?? 1) <= 0;
        const lines = new LiveLines(transcript, () => sessionId, behind, {
          partial: (id, text, extra) => enqueue({ type: 'source-transcript-partial', id, text, ...extra }),
          delta: (id, delta) => enqueue({ type: 'source-transcript-delta', id, delta }),
          final: (id, line, text, replaces) =>
            enqueue({
              type: 'source-transcript-final',
              id,
              text,
              startSecond: line.start,
              endSecond: line.end,
              providerMetadata: {
                vocalstack: {
                  seq: line.seq,
                  speaker: line.speaker,
                  ...transcript.speakerFields(line.speaker),
                  ...(line.language != null && { language: line.language }),
                  ...(replaces && { replaces: true }),
                },
              },
            }),
        });
        const retracted = lines.retracted;

        const speakSentence = (s: { sentenceId: number; speaker: number; start: number; end: number; text: string; language?: string | null; translations?: Record<string, string> | null }) => {
          if (spoken.has(s.sentenceId)) return;
          const text = translationOf(s);
          if (text == null) return;
          spoken.add(s.sentenceId);
          const id = `${sessionId}:s${s.sentenceId}`;
          enqueue({ type: 'output-text-delta', id, delta: outputDeltas === 0 ? text : `${separatorFor(target)}${text}` });
          outputDeltas++;
          enqueue({
            type: 'output-text-final',
            id,
            text,
            providerMetadata: {
              vocalstack: {
                sentenceId: s.sentenceId,
                speaker: s.speaker,
                ...transcript.speakerFields(s.speaker),
                start: s.start,
                end: s.end,
                sourceText: s.text,
                ...(s.language != null && { sourceLanguage: fromVocalStackLanguage(s.language) }),
              },
            },
          });
        };

        const heldSince = new Map<number, number>();
        const release = () => {
          if (releaseTimer != null) clearTimeout(releaseTimer);
          releaseTimer = undefined;
          if (done) return;
          const now = Date.now();
          for (const s of transcript.orderedSentences()) {
            if (spoken.has(s.sentenceId)) continue;
            const closed = s.status === 'closed' && s.provisional !== true;
            if (closed && translationOf(s) != null) {
              speakSentence(s);
              continue;
            }
            if (s.status !== 'closed') return;
            if (s.text.trim() === '') continue;
            const since = heldSince.get(s.sentenceId) ?? now;
            heldSince.set(s.sentenceId, since);
            if (now - since >= TRANSLATION_WAIT_MS) continue;
            releaseTimer = setTimeout(release, since + TRANSLATION_WAIT_MS - now);
            releaseTimer.unref?.();
            return;
          }
        };

        enqueue({ type: 'stream-start', warnings });
        const onFrame = (frame: ServerFrame) => {
          if (done) return;
          if (includeRaw) enqueue({ type: 'raw', rawValue: frame });
          const change = transcript.apply(frame);
          lines.handle(change);
          if (change.kind === 'sentence') {
            release();
            return;
          }
          if (frame.type === 'transcript.voice') {
            if (frame.lang !== target) return;
            const link = frame.oggUrl ?? frame.url;
            const inline = frame.audio != null && frame.audio !== '';
            if (!inline && (link == null || link === '')) return;
            const clipOf = async (): Promise<Uint8Array> => {
              if (inline) return convertBase64ToUint8Array(frame.audio!);
              const at = new URL(link!, config.baseURL);
              const own = at.origin === new URL(config.baseURL).origin && frame.oggUrl == null;
              const res = await (config.fetch ?? globalThis.fetch)(at.href, {
                signal: AbortSignal.any([abortSignal, AbortSignal.timeout(CLIP_TIMEOUT_MS)]),
                ...(own && { headers: { authorization: `Bearer ${config.apiKey()}` } }),
              });
              if (!res.ok) {
                await res.body?.cancel().catch(() => {});
                throw new Error(`the clip link answered ${res.status}`);
              }
              return readResponseWithSizeLimit({ response: res, url: at.href, maxBytes: CLIP_MAX_BYTES });
            };
            const meta: JSONObject = {
              sentenceId: frame.sentenceId,
              part: frame.part ?? 0,
              ...(frame.parts != null && { parts: frame.parts }),
              ...(frame.more === true && { more: true }),
              durationS: frame.durationS,
              ...(frame.voice != null && { voice: frame.voice }),
              cloned: frame.cloned === true,
              format: output.kind === 'pcm' ? (output.littleEndian ? 'pcm_s16le' : 'pcm_s16be') : 'ogg_opus',
              ...(output.kind === 'pcm' && { sampleRate: output.rate }),
              ...(output.kind === 'pcm' && !output.littleEndian && { byteOrder: 'big-endian' }),
            };
            const id = `${sessionId}:s${frame.sentenceId}:${frame.part ?? 0}`;
            const fetched = inline ? null : clipOf();
            fetched?.catch(() => {});
            audioChain = audioChain.then(async () => {
              if (done) return;
              let clip: Uint8Array;
              try {
                clip = fetched != null ? await fetched : await clipOf();
              } catch (e) {
                enqueue({ type: 'error', error: new VocalStackClipFetchError(frame.sentenceId, e) });
                return;
              }
              try {
                const bytes = pcm == null ? clip : await pcm.decode(clip);
                if (bytes.byteLength > 0) {
                  enqueue({ type: 'audio', id, audio: bytes, providerMetadata: { vocalstack: meta } });
                  clips++;
                  clipSeconds += Number.isFinite(frame.durationS) ? frame.durationS : 0;
                }
              } catch (e) {
                enqueue({ type: 'error', error: new VocalStackClipDecodeError(frame.sentenceId, e) });
              }
            });
            return;
          }
          if (frame.type === 'transcript.voiceStatus' && frame.state !== 'done') {
            voiceStatus.push({
              lang: frame.lang,
              state: frame.state,
              ...(frame.detail != null && frame.detail !== '' && { detail: frame.detail }),
            });
          }
        };

        const feed = liveFeed(audio, converter, clock);

        void (async () => {
          try {
            const end = await runSession({
              client,
              baseURL: config.baseURL,
              options: request,
              abortSignal,
              readyDeadlineMs: config.readyDeadlineMs,
              onFrame,
              onSession: (s) => {
                sessionId = s.sessionId;
              },
              ...(includeRaw && { onLoading: (info: Record<string, unknown>) => enqueue({ type: 'raw', rawValue: info }) }),
              onAudioLost: (lost) => enqueue({ type: 'error', error: audioLostError(lost) }),
              feed,
            });
            await audioChain;
            if (releaseTimer != null) clearTimeout(releaseTimer);
            if (done) return;
            for (const s of transcript.orderedSentences()) if (s.status === 'closed') speakSentence(s);
            const early = endedEarlyError(end.doneReason);
            if (early != null) enqueue({ type: 'error', error: early });
            const outputText = transcript
              .orderedSentences()
              .filter((s) => s.status === 'closed')
              .map((s) => translationOf(s))
              .filter((t): t is string => t != null)
              .join(separatorFor(target));
            if (outputText === '' && clips === 0) {
              enqueue({
                type: 'error',
                error: new VocalStackNothingHeardError(
                  transcript.text() === ''
                    ? `VocalStack heard no speech in session ${end.sessionId}.`
                    : `VocalStack heard speech in session ${end.sessionId} but no sentence was translated before it ended.`,
                  {
                    sessionId: end.sessionId,
                    doneReason: end.doneReason,
                    ...(voiceStatus.length > 0 && { voiceStatus }),
                  },
                ),
              });
            }
            const durationInSeconds = end.stats?.audioS ?? converter.inputSeconds;
            enqueue({
              type: 'finish',
              sourceText: transcript.text(),
              outputText,
              durationInSeconds,
              usage: { inputAudioSeconds: durationInSeconds },
              providerMetadata: {
                vocalstack: {
                  sessionId: end.sessionId,
                  ...(end.doneReason != null && { doneReason: end.doneReason }),
                  targetLanguage: targetIso,
                  ...(transcript.language() != null && { sourceLanguage: transcript.language()! }),
                  speakers: transcript.speakerCount(),
                  ...(transcript.speakerList().length > 0 && { speakerLabels: transcript.speakerList() }),
                  ...(retracted.size > 0 && { retracted: [...retracted] }),
                  sentences: transcript
                    .orderedSentences()
                    .filter((s) => s.status === 'closed' && translationOf(s) != null)
                    .map((s) => ({
                      sentenceId: s.sentenceId,
                      speaker: s.speaker,
                      ...transcript.speakerFields(s.speaker),
                      start: s.start,
                      end: s.end,
                      sourceText: s.text,
                      text: translationOf(s)!,
                    })),
                  clips,
                  clipSeconds,
                  ...(voiceStatus.length > 0 && { voiceStatus }),
                  ...(end.stats != null && { stats: end.stats as unknown as JSONObject }),
                },
              },
            });
            done = true;
            controller.close();
          } catch (e) {
            if (releaseTimer != null) clearTimeout(releaseTimer);
            if (done) return;
            done = true;
            cancelled.abort();
            void audio.cancel().catch(() => {});
            controller.error(e);
          } finally {
            pcm?.close();
          }
        })();
      },
      cancel: () => {
        done = true;
        if (releaseTimer != null) clearTimeout(releaseTimer);
        cancelled.abort();
        cancelAudio(audio);
      },
    }, { highWaterMark: QUEUED_PARTS });

    return {
      stream,
      request: { body: request },
      response: { timestamp: started, modelId: this.modelId },
    };
  }
}
