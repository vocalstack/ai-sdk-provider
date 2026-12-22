import {
  APICallError,
  InvalidArgumentError,
  type JSONObject,
  type SharedV4Warning,
  type TranscriptionModelV4,
  type TranscriptionModelV4CallOptions,
  type TranscriptionModelV4Result,
  type TranscriptionModelV4StreamOptions,
  type TranscriptionModelV4StreamPart,
  type TranscriptionModelV4StreamResult,
} from '@ai-sdk/provider';
import { convertBase64ToUint8Array, parseProviderOptions, readResponseWithSizeLimit } from '@ai-sdk/provider-utils';
import { VocalStackError, type ServerFrame, type SessionOptions } from '@vocalstack/js-sdk';
import { InputConverter, defaultedRateWarning, parseInputAudioFormat, liveAudio } from './audio';
import { LinkLookupUnavailable, localLink, pointsInside, resolvesInside } from './links';
import { fromVocalStackLanguage, toVocalStackLanguage } from './languages';
import {
  MODEL_IDS,
  identifyWarnings,
  knownSpeakers,
  transcriptionOptionsSchema,
  type VocalStackModelId,
  type VocalStackTranscriptionOptions,
} from './options';
import { VocalStackNothingHeardError } from './errors';
import {
  audioLostError,
  cancelAudio,
  clientFor,
  endedEarly,
  endedEarlyError,
  liveFeed,
  liveAudioUnlocked,
  runSession,
  type SessionEnd,
  type VocalStackConfig,
} from './session';
import { QUEUED_PARTS, LiveLines, Transcript, type TranslationKeys } from './transcript';

const DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024;
const DOWNLOAD_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

type DownloadFailure = 'dns' | 'scheme' | 'downgrade' | 'inside' | 'redirect_inside' | 'network' | 'bad_redirect' | 'too_many_redirects' | 'status' | 'too_large';

type GenerateOptions = Omit<TranscriptionModelV4CallOptions, 'audio' | 'mediaType'>;

export function latencyModeOf(modelId: string): 'auto' | 'fast' | 'accuracy' {
  if ((MODEL_IDS as readonly string[]).includes(modelId)) return modelId as 'auto' | 'fast' | 'accuracy';
  throw new InvalidArgumentError({
    argument: 'modelId',
    message: `Unknown VocalStack model '${modelId}'. Use 'auto' (default), 'fast' or 'accuracy'.`,
  });
}

export type LinkRefusal = 'off' | 'private' | 'unresolved' | 'invalid' | undefined;

export function linkRefusal(error: VocalStackError): LinkRefusal {
  const details = error.details as { link?: unknown } | null | undefined;
  if (details?.link === 'off' || details?.link === 'private' || details?.link === 'unresolved' || details?.link === 'invalid') {
    return details.link;
  }
  return undefined;
}

export function audioToBytes(audio: Uint8Array | string): Uint8Array {
  return typeof audio === 'string' ? convertBase64ToUint8Array(audio) : audio;
}

export class VocalStackTranscriptionModel implements TranscriptionModelV4 {
  readonly specificationVersion = 'v4';

  constructor(
    readonly modelId: VocalStackModelId,
    private readonly config: VocalStackConfig,
  ) {}

  get provider(): string {
    return this.config.provider;
  }

  async #prepare(options: { providerOptions?: TranscriptionModelV4CallOptions['providerOptions'] }) {
    const latencyMode = latencyModeOf(this.modelId);
    const opts = (await parseProviderOptions<VocalStackTranscriptionOptions>({
      provider: 'vocalstack',
      providerOptions: options.providerOptions,
      schema: transcriptionOptionsSchema,
    })) ?? {};
    const warnings: SharedV4Warning[] = [];
    const keys: TranslationKeys = new Map();
    for (const tag of opts.translate ?? []) {
      const code = toVocalStackLanguage(tag, 'translate', warnings);
      if (code === '') continue;
      const asked = keys.get(code) ?? [];
      if (!asked.includes(tag)) asked.push(tag);
      keys.set(code, asked);
    }
    const translate = [...keys.keys()];
    const session: SessionOptions = {
      latencyMode,
      ...(opts.spokenLanguage != null && opts.spokenLanguage.trim() !== '' && {
        spokenLanguage: toVocalStackLanguage(opts.spokenLanguage, 'spokenLanguage', warnings),
      }),
      ...(opts.speakerLabels != null && { speakerLabels: opts.speakerLabels }),
      ...(knownSpeakers(opts.identifySpeakers) != null && { identifySpeakers: knownSpeakers(opts.identifySpeakers) }),
      ...(translate.length > 0 && { translate }),
    };
    warnings.push(...identifyWarnings(opts));
    const crop = opts.crop == null ? undefined : { startS: opts.crop.startS ?? 0, ...(opts.crop.endS != null && { endS: opts.crop.endS }) };
    if (crop?.endS != null && crop.endS <= crop.startS) {
      throw new InvalidArgumentError({
        argument: 'providerOptions.vocalstack.crop',
        message: `crop.endS (${crop.endS}) must be after crop.startS (${crop.startS}).`,
      });
    }
    return { opts, warnings, session, keys: keys.size > 0 ? keys : undefined, crop };
  }

  #result(
    transcript: Transcript,
    end: SessionEnd,
    warnings: SharedV4Warning[],
    request: SessionOptions,
    started: Date,
    granularities: TranscriptionModelV4CallOptions['timestampGranularities'],
  ): TranscriptionModelV4Result {
    const durationInSeconds = end.stats?.audioS;
    const sentences = transcript.orderedSentences();
    const early = endedEarly(end.doneReason);
    if (early != null) warnings.push({ type: 'other', message: early });
    if (transcript.text() === '') {
      warnings.push({ type: 'other', message: `VocalStack heard no speech in session ${end.sessionId}.` });
    }
    if (granularities?.includes('word') && transcript.words().length === 0) {
      warnings.push({
        type: 'unsupported',
        feature: 'timestampGranularities',
        details: 'VocalStack sent no word timings for this audio; the result has segment timings only.',
      });
    }
    return {
      text: transcript.text(),
      segments: transcript.segments(),
      ...(transcript.words().length > 0 && { words: transcript.words() }),
      language: transcript.language(),
      durationInSeconds,
      warnings,
      ...(durationInSeconds != null && { usage: { audioSeconds: durationInSeconds } }),
      request: { body: JSON.stringify(request) },
      response: { timestamp: started, modelId: this.modelId },
      providerMetadata: {
        vocalstack: {
          sessionId: end.sessionId,
          ...(end.doneReason != null && { doneReason: end.doneReason }),
          speakers: transcript.speakerCount(),
          ...(transcript.speakerList().length > 0 && { speakerLabels: transcript.speakerList() }),
          segments: transcript.metadataSegments(),
          ...(request.translate != null && { sentences: transcript.metadataSentences() }),
          ...(end.stats != null && { stats: end.stats as unknown as JSONObject }),
        },
      },
    };
  }

  async doGenerate(options: TranscriptionModelV4CallOptions): Promise<TranscriptionModelV4Result> {
    const started = this.config.currentDate?.() ?? new Date();
    const { warnings, session: base, keys, crop } = await this.#prepare(options);
    const bytes = audioToBytes(options.audio);
    if (bytes.byteLength === 0) {
      throw new InvalidArgumentError({ argument: 'audio', message: 'The audio is empty.' });
    }
    const request: SessionOptions = {
      ...base,
      input: { kind: 'file', ...(crop != null && { crop }) },
      events: { drafts: false, words: false },
    };
    const transcript = new Transcript(true, crop?.startS ?? 0, base.spokenLanguage ?? undefined, keys);
    const { client } = await clientFor(this.config, options.headers);
    const end = await runSession({
      client,
      baseURL: this.config.baseURL,
      options: request,
      refile: true,
      abortSignal: options.abortSignal,
      readyDeadlineMs: this.config.readyDeadlineMs,
      onFrame: (frame) => transcript.apply(frame),
      feed: (s) => s.sendFile(bytes),
    });
    return this.#result(transcript, end, warnings, request, started, options.timestampGranularities);
  }

  async doGenerateFromUrl(options: GenerateOptions & { audio: URL }): Promise<TranscriptionModelV4Result | undefined> {
    if (options.audio.protocol !== 'https:' && options.audio.protocol !== 'http:') return undefined;
    const prepared = await this.#prepare(options);
    if (localLink(options.audio)) {
      if (!this.config.downloadLinksLocally) {
        throw new InvalidArgumentError({
          argument: 'audio',
          message: `${options.audio.hostname} is on your own network, which VocalStack cannot reach. Download the file and pass its bytes, or set downloadLinksLocally: true in createVocalStack() to have the provider download it.`,
        });
      }
      return this.#downloadAndTranscribe(options, 'The link is on your own network, so the provider downloaded it and sent the bytes.', true);
    }
    if (this.config.downloadLinksLocally && (await resolvesInside(options.audio))) {
      return this.#downloadAndTranscribe(options, 'The link points to an address on your own network, so the provider downloaded it and sent the bytes.', true);
    }
    const started = this.config.currentDate?.() ?? new Date();
    const { warnings, session: base, keys, crop } = prepared;
    const request: SessionOptions = {
      ...base,
      input: { kind: 'url', url: options.audio.href, ...(crop != null && { crop }) },
      events: { drafts: false, words: false },
    };
    const transcript = new Transcript(true, crop?.startS ?? 0, base.spokenLanguage ?? undefined, keys);
    const { client } = await clientFor(this.config, options.headers);
    let end: SessionEnd;
    try {
      end = await runSession({
        client,
        baseURL: this.config.baseURL,
        options: request,
        refile: true,
        abortSignal: options.abortSignal,
        readyDeadlineMs: this.config.readyDeadlineMs,
        onFrame: (frame) => transcript.apply(frame),
        feed: async () => {},
      });
    } catch (e) {
      const cause = (e as { cause?: unknown })?.cause;
      const refusal = cause instanceof VocalStackError && transcript.lines.size === 0 ? linkRefusal(cause) : undefined;
      if (this.config.downloadLinksLocally && (refusal === 'off' || refusal === 'unresolved')) {
        return this.#downloadAndTranscribe(
          options,
          refusal === 'off'
            ? `VocalStack did not fetch the link: ${(cause as VocalStackError).message} The provider downloaded it and sent the bytes.`
            : 'VocalStack could not reach the link, so the provider downloaded it and sent the bytes.',
        );
      }
      throw e;
    }
    return this.#result(transcript, end, warnings, request, started, options.timestampGranularities);
  }

  async #downloadAndTranscribe(options: GenerateOptions & { audio: URL }, why: string, startsLocal = false): Promise<TranscriptionModelV4Result> {
    const url = options.audio.href;
    const f = this.config.fetch ?? globalThis.fetch;
    const failed = (reason: DownloadFailure, statusCode?: number, retryable = statusCode == null || statusCode >= 500 || statusCode === 408 || statusCode === 429) =>
      new APICallError({
        message: 'Could not download the audio link.',
        url,
        requestBodyValues: {},
        ...(statusCode != null && { statusCode }),
        isRetryable: retryable,
        data: { reason },
      });
    const inside = async (link: URL): Promise<boolean> => {
      try {
        return await pointsInside(link);
      } catch (e) {
        if (e instanceof LinkLookupUnavailable) {
          throw new InvalidArgumentError({
            argument: 'audio',
            message:
              'downloadLinksLocally can download a public link only where the provider can look up the address it points to (Node.js 22.12 or later). Download the file yourself and pass its bytes.',
          });
        }
        throw failed('dns', undefined, (e as { code?: unknown })?.code === 'EAI_AGAIN');
      }
    };
    let at = options.audio;
    let previous: URL | undefined;
    let response: Response | undefined;
    for (let hop = 0; hop <= DOWNLOAD_REDIRECTS; hop++) {
      if (at.protocol !== 'https:' && at.protocol !== 'http:') throw failed('scheme', response?.status, false);
      if (previous?.protocol === 'https:' && at.protocol === 'http:') throw failed('downgrade', response?.status, false);
      if (!startsLocal && (await inside(at))) throw failed(hop === 0 ? 'inside' : 'redirect_inside', response?.status, false);
      try {
        const limit = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
        response = await f(at.href, { signal: options.abortSignal ? AbortSignal.any([options.abortSignal, limit]) : limit, redirect: 'manual' });
      } catch (e) {
        if (options.abortSignal?.aborted) throw e;
        throw failed('network');
      }
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (location == null) {
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => {});
          throw failed('status', response.status, false);
        }
        break;
      }
      await response.body?.cancel().catch(() => {});
      previous = at;
      try {
        at = new URL(location, at);
      } catch {
        throw failed('bad_redirect', response.status, false);
      }
    }
    if (response == null || (response.status >= 300 && response.status < 400)) throw failed('too_many_redirects', response?.status, false);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw failed('status', response.status);
    }
    let audio: Uint8Array;
    try {
      audio = await readResponseWithSizeLimit({ response, url, maxBytes: this.config.downloadMaxBytes ?? DOWNLOAD_MAX_BYTES });
    } catch (e) {
      if (options.abortSignal?.aborted) throw e;
      const tooLarge = (e as { name?: unknown })?.name === 'AI_DownloadError' && /exceed|size|limit/i.test(String((e as Error)?.message));
      throw tooLarge ? failed('too_large', response.status, false) : failed('network', response.status, true);
    }
    const result = await this.doGenerate({ ...options, audio, mediaType: response.headers.get('content-type') ?? 'application/octet-stream' });
    return { ...result, warnings: [...result.warnings, { type: 'other', message: why }] };
  }

  async doStream(options: TranscriptionModelV4StreamOptions): Promise<TranscriptionModelV4StreamResult> {
    try {
      return await this.#openStream(options);
    } catch (e) {
      if (options.audio instanceof ReadableStream) cancelAudio(options.audio);
      throw e;
    }
  }

  async #openStream(options: TranscriptionModelV4StreamOptions): Promise<TranscriptionModelV4StreamResult> {
    const started = this.config.currentDate?.() ?? new Date();
    const format = parseInputAudioFormat(options.inputAudioFormat);
    const { opts, warnings, session: base, keys } = await this.#prepare(options);
    if (opts.crop != null) {
      throw new InvalidArgumentError({
        argument: 'providerOptions.vocalstack.crop',
        message: 'crop applies to files and links only; a live stream is transcribed from its first chunk to its last.',
      });
    }
    const unrated = defaultedRateWarning(options.inputAudioFormat);
    if (unrated != null) warnings.push(unrated);
    const request: SessionOptions = {
      ...base,
      input: { kind: 'live' },
      events: { drafts: true, words: false },
    };
    const config = this.config;
    const modelId = this.modelId;
    const audio = liveAudio(options.audio);
    liveAudioUnlocked(audio);
    const clock = performance.now();
    const includeRaw = options.includeRawChunks === true;
    const cancelled = new AbortController();
    const abortSignal = options.abortSignal
      ? AbortSignal.any([options.abortSignal, cancelled.signal])
      : cancelled.signal;
    const { client } = await clientFor(config, options.headers);

    let done = false;
    const stream = new ReadableStream<TranscriptionModelV4StreamPart>({
      start: (controller) => {
        const enqueue = (part: TranscriptionModelV4StreamPart) => {
          if (!done) controller.enqueue(part);
        };
        const transcript = new Transcript(false, 0, base.spokenLanguage ?? undefined, keys);
        const converter = new InputConverter(format);
        let sessionId = 'session';
        const behind = () => (controller.desiredSize ?? 1) <= 0;
        const lines = new LiveLines(transcript, () => sessionId, behind, {
          partial: (id, text, extra) => enqueue({ type: 'transcript-partial', id, text, ...extra }),
          delta: (id, delta) => enqueue({ type: 'transcript-delta', id, delta }),
          final: (id, line, text, replaces) =>
            enqueue({
              type: 'transcript-final',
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
                  ...(line.confidence != null && { confidence: line.confidence }),
                  ...(replaces && { replaces: true }),
                },
              },
            }),
        });
        const retracted = lines.retracted;
        enqueue({ type: 'stream-start', warnings });
        const onFrame = (frame: ServerFrame) => {
          if (done) return;
          if (includeRaw) enqueue({ type: 'raw', rawValue: frame });
          lines.handle(transcript.apply(frame));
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
            if (done) return;
            const early = endedEarlyError(end.doneReason);
            if (early != null) enqueue({ type: 'error', error: early });
            if (transcript.text() === '') {
              enqueue({
                type: 'error',
                error: new VocalStackNothingHeardError(
                  `VocalStack heard no speech in session ${end.sessionId}${end.doneReason != null ? ` (it ended with '${end.doneReason}')` : ''}.`,
                  { sessionId: end.sessionId, doneReason: end.doneReason },
                ),
              });
            }
            const durationInSeconds = end.stats?.audioS ?? converter.inputSeconds;
            enqueue({
              type: 'finish',
              text: transcript.text(),
              segments: transcript.segments(),
              language: transcript.language(),
              durationInSeconds,
              usage: { audioSeconds: durationInSeconds },
              providerMetadata: {
                vocalstack: {
                  sessionId: end.sessionId,
                  ...(end.doneReason != null && { doneReason: end.doneReason }),
                  speakers: transcript.speakerCount(),
                  ...(transcript.speakerList().length > 0 && { speakerLabels: transcript.speakerList() }),
                  segments: transcript.metadataSegments(),
                  ...(request.translate != null && { sentences: transcript.metadataSentences() }),
                  ...(retracted.size > 0 && { retracted: [...retracted] }),
                  ...(end.stats != null && { stats: end.stats as unknown as JSONObject }),
                },
              },
            });
            done = true;
            controller.close();
          } catch (e) {
            if (done) return;
            done = true;
            void audio.cancel().catch(() => {});
            controller.error(e);
          }
        })();
      },
      cancel: () => {
        done = true;
        cancelled.abort();
        cancelAudio(audio);
      },
    }, { highWaterMark: QUEUED_PARTS });

    return {
      stream,
      request: { body: request },
      response: { timestamp: started, modelId },
    };
  }
}

