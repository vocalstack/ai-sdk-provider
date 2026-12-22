import { combineHeaders, resolve, withUserAgentSuffix, type FetchFunction } from '@ai-sdk/provider-utils';
import { InvalidArgumentError } from '@ai-sdk/provider';
import { convertBase64ToUint8Array } from '@ai-sdk/provider-utils';
import { VocalStack, VocalStackError, type AudioLost, type RealtimeSession, type ServerFrame, type SessionOptions } from '@vocalstack/js-sdk';
import type { InputConverter } from './audio';
import { VocalStackAudioLostError, VocalStackEndedEarlyError, abortError, toProviderError } from './errors';
import { VERSION } from './version';

export interface VocalStackConfig {
  provider: string;
  baseURL: string;
  apiKey: () => string;
  headers?: () => Record<string, string | undefined> | PromiseLike<Record<string, string | undefined>>;
  fetch?: FetchFunction;
  readyDeadlineMs: number;
  downloadLinksLocally?: boolean;
  downloadMaxBytes?: number;
  currentDate?: () => Date;
}

export async function clientFor(
  config: VocalStackConfig,
  callHeaders: Record<string, string | undefined> | undefined,
): Promise<{ client: VocalStack }> {
  const merged = withUserAgentSuffix(
    combineHeaders(await resolve(config.headers), callHeaders),
    `ai-sdk/vocalstack/${VERSION}`,
  );
  const extra: Record<string, string> = { 'x-vocalstack-client': `ai-sdk/${VERSION}` };
  for (const [key, value] of Object.entries(merged)) {
    if (value == null || key.toLowerCase() === 'authorization') continue;
    if (key.toLowerCase() === 'x-vocalstack-client') delete extra['x-vocalstack-client'];
    extra[key] = value;
  }
  const baseFetch: FetchFunction = config.fetch ?? globalThis.fetch;
  const fetchWithHeaders: FetchFunction = (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [key, value] of Object.entries(extra)) {
      if (key.toLowerCase() === 'user-agent' && headers.has('user-agent')) {
        headers.set('user-agent', `${headers.get('user-agent')} ${value}`);
      } else if (!headers.has(key)) {
        headers.set(key, value);
      }
    }
    return baseFetch(input, { ...init, headers });
  };
  const client = new VocalStack({
    baseUrl: config.baseURL,
    apiKey: config.apiKey(),
    fetch: fetchWithHeaders as typeof fetch,
    maxRetries: 0,
    readyDeadlineMs: config.readyDeadlineMs,
  });
  return { client };
}

export interface RunSessionArgs {
  client: VocalStack;
  baseURL: string;
  options: SessionOptions;
  refile?: boolean;
  abortSignal?: AbortSignal;
  readyDeadlineMs: number;
  onFrame: (frame: ServerFrame) => void;
  onSession?: (session: RealtimeSession) => void;
  onAudioLost?: (lost: AudioLost) => void;
  onLoading?: (info: Record<string, unknown>) => void;
  feed: (session: RealtimeSession, stop: AbortSignal) => Promise<void>;
}

export interface SessionEnd {
  sessionId: string;
  doneReason: string | null;
  stats: { audioS: number; processingS: number; realtimeFactor: number } | null;
}

export async function runSession(args: RunSessionArgs): Promise<SessionEnd> {
  const { client, options, abortSignal } = args;
  const url = `${args.baseURL}/v1/realtime/sessions`;
  if (abortSignal?.aborted) throw abortError(abortSignal);
  let session: RealtimeSession;
  let delivering = false;
  const early: ServerFrame[] = [];
  const onFrame = (frame: ServerFrame) => {
    if (delivering) args.onFrame(frame);
    else early.push(frame);
  };
  const connectOptions = {
    onFrame,
    readyDeadlineMs: args.readyDeadlineMs,
    ...(abortSignal != null && { signal: abortSignal }),
    ...(args.refile != null && { refile: args.refile }),
    ...(args.onAudioLost != null && { onAudioLost: args.onAudioLost }),
    ...(args.onLoading != null && {
      onLoading: (stage: unknown) => args.onLoading!({ type: 'session.loading', stage }),
      onQueued: (queued: unknown) => args.onLoading!({ type: 'session.queued', ...(queued as Record<string, unknown>) }),
    }),
  };
  const connecting = client.realtime.connect(options, connectOptions);
  try {
    session = await untilAborted(connecting, abortSignal);
  } catch (e) {
    if (abortSignal?.aborted) {
      connecting.then(
        (late) => {
          try {
            late.cancel();
          } catch {}
          late.close();
        },
        () => {},
      );
      throw abortError(abortSignal);
    }
    throw toProviderError(e, url, options, undefined, readyTimedOut(e) ? false : undefined);
  }
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try {
      session.cancel();
    } catch {}
    session.close();
  };
  if (abortSignal?.aborted) onAbort();
  else abortSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    args.onSession?.(session);
    delivering = true;
    for (const frame of early.splice(0)) {
      if (args.onLoading != null && (frame.type === 'session.loading' || frame.type === 'session.queued')) continue;
      args.onFrame(frame);
    }
    let fed: unknown;
    let feedFailed = false;
    const stop = new AbortController();
    const feeding = aborted
      ? Promise.resolve()
      : args.feed(session, stop.signal).catch((e) => {
          feedFailed = true;
          fed = e instanceof VocalStackError ? toProviderError(e, url, options, session.sessionId, args.refile === true ? false : undefined) : e;
          try {
            session.cancel();
          } catch {}
          session.close();
        });
    try {
      for await (const _ of session) {
        if (aborted) break;
      }
    } catch (e) {
      stop.abort();
      if (!aborted) throw toProviderError(e, url, options, session.sessionId, args.refile === true ? false : undefined);
    }
    stop.abort();
    await feeding;
    if (aborted) throw abortError(abortSignal);
    if (feedFailed) throw fed;
    return { sessionId: session.sessionId, doneReason: session.doneReason, stats: session.stats };
  } finally {
    abortSignal?.removeEventListener('abort', onAbort);
    session.close();
  }
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal == null) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

const LEAD_S = 10;
const PIECE_S = 0.5;

function pause(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (stop.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    stop.addEventListener('abort', done, { once: true });
  });
}

export function liveFeed(audio: ReadableStream<Uint8Array | string>, converter: InputConverter, started = performance.now()) {
  const bytesPerSecond = converter.format.rate * converter.format.bytesPerSample;
  const piece = Math.max(converter.format.bytesPerSample, Math.floor(bytesPerSecond * PIECE_S));
  return async (session: RealtimeSession, stop: AbortSignal): Promise<void> => {
    const reader = audio.getReader();
    const onStop = () => void reader.cancel().catch(() => {});
    stop.addEventListener('abort', onStop, { once: true });
    let sentS = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || stop.aborted) break;
        const bytes = typeof value === 'string' ? convertBase64ToUint8Array(value) : value;
        for (let offset = 0; offset < bytes.byteLength && !stop.aborted; offset += piece) {
          const part = bytes.subarray(offset, offset + piece);
          const samples = converter.push(part);
          if (samples.length > 0) session.sendAudio(samples);
          sentS += part.byteLength / bytesPerSecond;
          const ahead = sentS - (performance.now() - started) / 1000;
          if (ahead > LEAD_S) await pause((ahead - LEAD_S) * 1000, stop);
          else if (offset + piece < bytes.byteLength) await pause(0, stop);
        }
      }
    } finally {
      stop.removeEventListener('abort', onStop);
      reader.releaseLock();
    }
    if (stop.aborted) return;
    const tail = converter.end();
    if (tail.length > 0) session.sendAudio(tail);
    session.eof();
  };
}

export function cancelAudio(audio: ReadableStream<unknown>): void {
  if (!audio.locked) void audio.cancel().catch(() => {});
}

export function audioLostError(lost: AudioLost): Error {
  return new VocalStackAudioLostError(lost.bytes);
}

const ENDED_EARLY: Record<string, string> = {
  max_duration: 'the session reached its longest allowed length',
  max_silence: 'nothing was heard for too long',
  cancelled: 'it was cancelled',
};

export function endedEarly(doneReason: string | null): string | undefined {
  if (doneReason == null || doneReason === 'eof') return undefined;
  const why = ENDED_EARLY[doneReason] ?? `it ended with '${doneReason}'`;
  return `VocalStack ended the session before the end of the audio: ${why}. The transcript covers only the audio heard until then (providerMetadata.vocalstack.doneReason).`;
}

export function endedEarlyError(doneReason: string | null): Error | undefined {
  const message = endedEarly(doneReason);
  return message == null || doneReason == null ? undefined : new VocalStackEndedEarlyError(message, doneReason);
}

export function readyTimedOut(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const details = (error as { details?: { reason?: unknown } }).details;
  return details?.reason === 'ready_timeout' || /within \d+ ?ms/.test(error.message);
}

export function liveAudioUnlocked(audio: ReadableStream<unknown>): void {
  if (audio.locked) {
    throw new InvalidArgumentError({
      argument: 'audio',
      message: 'The audio stream is already being read (it is locked); pass a stream nothing else reads.',
    });
  }
}
