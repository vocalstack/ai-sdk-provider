import { lazySchema, zodSchema } from '@ai-sdk/provider-utils';
import { z } from 'zod/v4';

export type VocalStackModelId = 'auto' | 'fast' | 'accuracy';

export const MODEL_IDS = ['auto', 'fast', 'accuracy'] as const;

const speakerLabels = () => z.enum(['auto', 'on', 'off']);

const transcriptionOptions = () =>
  z
    .object({
      spokenLanguage: z.string().min(1).nullish(),
      speakerLabels: speakerLabels().nullish(),
      translate: z.array(z.string().min(1)).max(10).nullish(),
      crop: z
        .object({
          startS: z.number().min(0).nullish(),
          endS: z.number().positive().nullish(),
        })
        .strict()
        .nullish(),
    })
    .strict();

const speechTranslationOptions = () =>
  z
    .object({
      speakerLabels: speakerLabels().nullish(),
      voice: z.boolean().nullish(),
      voiceCloning: z.boolean().nullish(),
    })
    .strict();

export type VocalStackTranscriptionOptions = z.input<ReturnType<typeof transcriptionOptions>>;
export type VocalStackSpeechTranslationOptions = z.input<ReturnType<typeof speechTranslationOptions>>;

export const transcriptionOptionsSchema = lazySchema(() => zodSchema(transcriptionOptions()));
export const speechTranslationOptionsSchema = lazySchema(() => zodSchema(speechTranslationOptions()));
