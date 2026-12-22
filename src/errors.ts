import { APICallError } from '@ai-sdk/provider';
import { VocalStackError } from '@vocalstack/js-sdk';

function headersOf(h: Headers | undefined): Record<string, string> | undefined {
  if (!h) return undefined;
  const out: Record<string, string> = {};
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export function toProviderError(
  error: unknown,
  url: string,
  requestBodyValues: unknown,
  sessionId?: string,
  retryable?: boolean,
): unknown {
  if (APICallError.isInstance(error)) return error;
  if (error instanceof VocalStackError) {
    const requestId =
      error.requestId != null ? ` (request ${error.requestId})` : sessionId != null ? ` (session ${sessionId})` : '';
    return new APICallError({
      message: `VocalStack: ${error.message}${requestId}`,
      url,
      requestBodyValues,
      statusCode: error.status,
      responseHeaders: headersOf(error.headers),
      isRetryable: retryable ?? error.retryable,
      cause: error,
      data: {
        code: error.code,
        ...(error.details !== undefined && { details: error.details }),
        ...(error.requestId != null && { requestId: error.requestId }),
        ...(sessionId != null && { sessionId }),
      },
    });
  }
  return error;
}

export function abortError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const e = new Error(typeof reason === 'string' ? reason : 'The operation was aborted.');
  e.name = 'AbortError';
  return e;
}

export interface VocalStackSessionInfo {
  sessionId?: string;
  doneReason?: string | null;
  voiceStatus?: unknown;
}

export class VocalStackAudioLostError extends Error {
  readonly name = 'VocalStackAudioLostError';
  constructor(readonly lostBytes: number) {
    super(
      `VocalStack: ${lostBytes} bytes of audio were lost while the connection was restored; that part of the audio is not transcribed.`,
    );
  }
}

export class VocalStackEndedEarlyError extends Error {
  readonly name = 'VocalStackEndedEarlyError';
  constructor(
    message: string,
    readonly doneReason: string,
  ) {
    super(message);
  }
}

export class VocalStackClipFetchError extends Error {
  readonly name = 'VocalStackClipFetchError';
  constructor(
    readonly sentenceId: number,
    cause: unknown,
  ) {
    super(
      `VocalStack: the speech clip for sentence ${sentenceId} could not be fetched and was skipped: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

export class VocalStackClipDecodeError extends Error {
  readonly name = 'VocalStackClipDecodeError';
  constructor(
    readonly sentenceId: number,
    cause: unknown,
  ) {
    super(
      `VocalStack: the speech clip for sentence ${sentenceId} could not be decoded and was skipped: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

export class VocalStackNothingHeardError extends Error {
  readonly name = 'VocalStackNothingHeardError';
  constructor(
    message: string,
    readonly info: VocalStackSessionInfo,
  ) {
    super(message);
  }
}
