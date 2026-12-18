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
import { InputConverter, parseInputAudioFormat, liveAudio } from './audio';
import { LinkLookupUnavailable, localLink, pointsInside } from './links';
import { fromVocalStackLanguage, separatorFor, toVocalStackLanguage } from './languages';
import {
  MODEL_IDS,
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
import { LineIds, Transcript } from './transcript';

const DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024;
const DOWNLOAD_REDIRECTS = 5;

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
  if (error.code === 'forbidden') return /links are switched off/i.test(error.message) ? 'off' : undefined;
  if (error.code === 'invalid_options') {
    if (/private (or loopback )?address|metadata or internal address/i.test(error.message)) return 'private';
    if (/nothing answers at/i.test(error.message)) return 'unresolved';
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
    const translate = (opts.translate ?? []).map((t) => toVocalStackLanguage(t, 'translate', warnings)).filter((t) => t !== '');
    const session: SessionOptions = {
      latencyMode,
      ...(opts.spokenLanguage != null && {
        spokenLanguage: toVocalStackLanguage(opts.spokenLanguage, 'spokenLanguage', warnings),
      }),
      ...(opts.speakerLabels != null && { speakerLabels: opts.speakerLabels }),
      ...(translate.length > 0 && { translate: [...new Set(translate)] }),
    };
    return { opts, warnings, session };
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
          ...(request.translate != null && {
            sentences: sentences.map((s) => ({
              sentenceId: s.sentenceId,
              start: s.start,
              end: s.end,
              text: s.text,
              speaker: s.speaker,
              ...transcript.speakerFields(s.speaker),
              ...(s.language != null && { language: fromVocalStackLanguage(s.language) }),
              ...(s.translations != null && { translations: s.translations }),
            })),
          }),
          ...(end.stats != null && { stats: end.stats as unknown as JSONObject }),
        },
      },
    };
  }

  async doGenerate(options: TranscriptionModelV4CallOptions): Promise<TranscriptionModelV4Result> {
    const started = this.config.currentDate?.() ?? new Date();
    const { opts, warnings, session: base } = await this.#prepare(options);
    const bytes = audioToBytes(options.audio);
    if (bytes.byteLength === 0) {
      throw new InvalidArgumentError({ argument: 'audio', message: 'The audio is empty.' });
    }
    const request: SessionOptions = {
      ...base,
      input: { kind: 'file', ...(opts.crop != null && { crop: { startS: opts.crop.startS, ...(opts.crop.endS != null && { endS: opts.crop.endS }) } }) },
      events: { drafts: false, words: false },
    };
    const transcript = new Transcript(true, opts.crop?.startS ?? 0, base.spokenLanguage ?? undefined);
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
    if (localLink(options.audio)) {
      if (!this.config.downloadLinksLocally) {
        throw new InvalidArgumentError({
          argument: 'audio',
          message: `${options.audio.hostname} is on your own network, which VocalStack cannot reach. Download the file and pass its bytes, or set downloadLinksLocally: true in createVocalStack() to have the provider download it.`,
        });
      }
      return this.#downloadAndTranscribe(options, 'The link is on your own network, so the provider downloaded it and sent the bytes.');
    }
    const started = this.config.currentDate?.() ?? new Date();
    const { opts, warnings, session: base } = await this.#prepare(options);
    const request: SessionOptions = {
      ...base,
      input: {
        kind: 'url',
        url: options.audio.href,
        ...(opts.crop != null && { crop: { startS: opts.crop.startS, ...(opts.crop.endS != null && { endS: opts.crop.endS }) } }),
      },
      events: { drafts: false, words: false },
    };
    const transcript = new Transcript(true, opts.crop?.startS ?? 0, base.spokenLanguage ?? undefined);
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

  async #downloadAndTranscribe(options: GenerateOptions & { audio: URL }, why: string): Promise<TranscriptionModelV4Result> {
    const url = options.audio.href;
    const f = this.config.fetch ?? globalThis.fetch;
    const failed = (cause: unknown, statusCode?: number, retryable = statusCode == null || statusCode >= 500) =>
      new APICallError({
        message: 'Could not download the audio link.',
        url,
        requestBodyValues: {},
        cause,
        ...(statusCode != null && { statusCode }),
        isRetryable: retryable,
      });
    const startsLocal = localLink(options.audio);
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
        throw failed(e, undefined, (e as { code?: unknown })?.code === 'EAI_AGAIN');
      }
    };
    let at = options.audio;
    let response: Response | undefined;
    for (let hop = 0; hop <= DOWNLOAD_REDIRECTS; hop++) {
      if ((at.protocol !== 'https:' && at.protocol !== 'http:') || (!startsLocal && (await inside(at)))) {
        throw failed(undefined, response?.status, false);
      }
      try {
        response = await f(at.href, { signal: options.abortSignal, redirect: 'manual' });
      } catch (e) {
        if (options.abortSignal?.aborted) throw e;
        throw failed(e);
      }
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
      if (location == null) break;
      at = new URL(location, at);
    }
    if (response == null || (response.status >= 300 && response.status < 400)) throw failed(undefined, response?.status, false);
    if (!response.ok) throw failed(undefined, response.status);
    const audio = await readResponseWithSizeLimit({ response, url, maxBytes: this.config.downloadMaxBytes ?? DOWNLOAD_MAX_BYTES });
    const result = await this.doGenerate({ ...options, audio, mediaType: response.headers.get('content-type') ?? 'application/octet-stream' });
    return { ...result, warnings: [...result.warnings, { type: 'other', message: why }] };
  }

  async doStream(options: TranscriptionModelV4StreamOptions): Promise<TranscriptionModelV4StreamResult> {
    const started = this.config.currentDate?.() ?? new Date();
    const format = parseInputAudioFormat(options.inputAudioFormat);
    const { opts, warnings, session: base } = await this.#prepare(options);
    if (opts.crop != null) {
      throw new InvalidArgumentError({
        argument: 'providerOptions.vocalstack.crop',
        message: 'crop applies to files and links only; a live stream is transcribed from its first chunk to its last.',
      });
    }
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
        const transcript = new Transcript(false, 0, base.spokenLanguage ?? undefined);
        const converter = new InputConverter(format);
        const retracted = new Set<string>();
        let sessionId = 'session';
        const ids = new LineIds(transcript, () => sessionId);
        let lastDraft = '';
        let deltas = 0;
        enqueue({ type: 'stream-start', warnings });
        const onFrame = (frame: ServerFrame) => {
          if (done) return;
          if (includeRaw) enqueue({ type: 'raw', rawValue: frame });
          const change = transcript.apply(frame);
          if (change.kind === 'retracted') {
            ids.retracted(change.seqs);
            lastDraft = '';
            for (const seq of change.seqs) {
              retracted.add(ids.id(seq));
              enqueue({ type: 'transcript-partial', id: ids.id(seq), text: '', providerMetadata: { vocalstack: { retracted: true } } });
            }
            return;
          }
          if (change.kind === 'draft') {
            if (change.text === lastDraft) return;
            lastDraft = change.text;
            enqueue({
              type: 'transcript-partial',
              id: ids.draft(),
              text: change.text,
              ...(change.start != null && { startSecond: change.start }),
            });
          } else if (change.kind === 'committed' && !change.again) {
            const text = change.line.text.trim();
            if (text === '') return;
            const { stale } = ids.committed(change.line.seq);
            if (stale != null) {
              lastDraft = '';
              enqueue({ type: 'transcript-partial', id: stale, text: '' });
            }
            const again = retracted.delete(ids.id(change.line.seq));
            if (!again) {
              enqueue({
                type: 'transcript-delta',
                id: `${sessionId}:${change.line.seq}`,
                delta: deltas === 0 ? text : `${separatorFor(change.line.language)}${text}`,
              });
              deltas++;
            }
            enqueue({
              type: 'transcript-final',
              id: `${sessionId}:${change.line.seq}`,
              text,
              startSecond: change.line.start,
              endSecond: change.line.end,
              providerMetadata: {
                vocalstack: {
                  seq: change.line.seq,
                  speaker: change.line.speaker,
                  ...transcript.speakerFields(change.line.speaker),
                  ...(change.line.language != null && { language: change.line.language }),
                  ...(change.line.confidence != null && { confidence: change.line.confidence }),
                  ...(again && { replaces: true }),
                },
              },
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
    });

    return {
      stream,
      request: { body: request },
      response: { timestamp: started, modelId },
    };
  }
}

