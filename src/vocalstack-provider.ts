import { NoSuchModelError, type ProviderV4 } from '@ai-sdk/provider';
import { loadApiKey, loadOptionalSetting, withoutTrailingSlash, type FetchFunction } from '@ai-sdk/provider-utils';
import { abortError } from './errors';
import { VERSION } from './version';
import { MODEL_IDS, type VocalStackModelId } from './options';
import type { VocalStackConfig } from './session';
import { VocalStackSpeechTranslationModel } from './vocalstack-speech-translation-model';
import { VocalStackTranscriptionModel } from './vocalstack-transcription-model';

export interface VocalStackProviderSettings {
  apiKey?: string;
  baseURL?: string;
  headers?: Record<string, string>;
  fetch?: FetchFunction;
  readyDeadlineMs?: number;
  downloadLinksLocally?: boolean;
  downloadMaxBytes?: number;
}

export interface VocalStackProvider extends ProviderV4 {
  transcription(modelId?: VocalStackModelId): VocalStackTranscriptionModel;
  transcriptionModel(modelId?: string): VocalStackTranscriptionModel;
  speechTranslation(modelId?: VocalStackModelId): VocalStackSpeechTranslationModel;
  speechTranslationModel(modelId?: string): VocalStackSpeechTranslationModel;
}

const DEFAULT_BASE_URL = 'https://api.vocalstack.com';
const DEFAULT_READY_DEADLINE_MS = 180_000;
const LANGUAGES_TIMEOUT_MS = 5_000;
const LANGUAGES_KEPT_MS = 60 * 60 * 1000;
const LANGUAGES_RETRY_MS = 60 * 1000;
const LANGUAGES_WAIT_MS = 1_000;

function languageHeaders(given: Record<string, string> | undefined): Record<string, string> {
  const own = Object.entries(given ?? {}).filter(([k]) => k.toLowerCase() !== 'authorization');
  const named = (name: string) => own.some(([k]) => k.toLowerCase() === name);
  return {
    ...(!named('x-vocalstack-client') && { 'x-vocalstack-client': `ai-sdk/${VERSION}` }),
    ...Object.fromEntries(own),
    ...(!named('accept') && { accept: 'application/json' }),
  };
}

export function createVocalStack(settings: VocalStackProviderSettings = {}): VocalStackProvider {
  const baseURLNow = () =>
    withoutTrailingSlash(
      loadOptionalSetting({ settingValue: settings.baseURL, environmentVariableName: 'VOCALSTACK_BASE_URL' }),
    ) ?? DEFAULT_BASE_URL;
  const apiKey = () =>
    loadApiKey({
      apiKey: settings.apiKey,
      environmentVariableName: 'VOCALSTACK_API_KEY',
      description: 'VocalStack',
    });
  let voiced: Promise<Set<string> | null> | null = null;
  let voicedAt = 0;
  const lookup = (): Promise<Set<string> | null> => {
    if (voiced && Date.now() - voicedAt < LANGUAGES_KEPT_MS) return voiced;
    voicedAt = Date.now();
    const f = settings.fetch ?? globalThis.fetch;
    const attempt = (async () => {
      try {
        const res = await f(`${baseURLNow()}/v1/languages`, {
          headers: languageHeaders(settings.headers),
          signal: AbortSignal.timeout(LANGUAGES_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const body = (await res.json()) as { languages?: Array<{ code?: string; voice?: boolean }> };
        if (!Array.isArray(body.languages)) return null;
        return new Set(body.languages.filter((l) => l.voice === true && typeof l.code === 'string').map((l) => l.code!));
      } catch {
        return null;
      }
    })();
    voiced = attempt.then((set) => {
      if (set == null) voicedAt = Date.now() - LANGUAGES_KEPT_MS + LANGUAGES_RETRY_MS;
      return set;
    });
    return voiced;
  };
  const voiceLanguages = (signal?: AbortSignal): Promise<Set<string> | null> => {
    const work = Promise.race([lookup(), new Promise<null>((r) => setTimeout(() => r(null), LANGUAGES_WAIT_MS).unref?.())]);
    if (signal == null) return work;
    if (signal.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      void work.then((set) => {
        signal.removeEventListener('abort', onAbort);
        resolve(set);
      });
    });
  };
  const config = (): VocalStackConfig => ({
    provider: 'vocalstack',
    baseURL: baseURLNow(),
    apiKey,
    headers: () => ({ ...settings.headers }),
    fetch: settings.fetch,
    readyDeadlineMs: settings.readyDeadlineMs ?? DEFAULT_READY_DEADLINE_MS,
    downloadLinksLocally: settings.downloadLinksLocally === true,
    ...(settings.downloadMaxBytes != null && { downloadMaxBytes: settings.downloadMaxBytes }),
  });
  const known = (modelId: string, modelType: 'transcriptionModel' | 'speechModel') => {
    if (!(MODEL_IDS as readonly string[]).includes(modelId)) {
      throw new NoSuchModelError({
        modelId,
        modelType,
        message: `Unknown VocalStack ${modelType === 'speechModel' ? 'speech translation' : 'transcription'} model '${modelId}'. Use 'auto' (default), 'fast' or 'accuracy'.${modelType === 'speechModel' ? " (The AI SDK has no model type for speech translation, so this error's modelType says 'speechModel'.)" : ''}`,
      });
    }
  };
  const transcription = (modelId: string = 'auto') => {
    known(modelId, 'transcriptionModel');
    return new VocalStackTranscriptionModel(modelId as VocalStackModelId, { ...config(), provider: 'vocalstack.transcription' });
  };
  const speechTranslation = (modelId: string = 'auto') => {
    known(modelId, 'speechModel');
    void lookup();
    return new VocalStackSpeechTranslationModel(modelId as VocalStackModelId, { ...config(), provider: 'vocalstack.speech-translation', voiceLanguages });
  };
  const none = (modelType: 'languageModel' | 'embeddingModel' | 'imageModel') => (modelId: string) => {
    throw new NoSuchModelError({
      modelId,
      modelType,
      message: `VocalStack has no ${modelType}: it offers transcription and speech translation models.`,
    });
  };
  return {
    specificationVersion: 'v4',
    transcription,
    transcriptionModel: transcription,
    speechTranslation,
    speechTranslationModel: speechTranslation,
    languageModel: none('languageModel'),
    embeddingModel: none('embeddingModel'),
    imageModel: none('imageModel'),
  } as VocalStackProvider;
}

export const vocalstack = createVocalStack();
