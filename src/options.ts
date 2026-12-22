import { lazySchema, zodSchema } from '@ai-sdk/provider-utils';
import { z } from 'zod/v4';

export type VocalStackModelId = 'auto' | 'fast' | 'accuracy';

export const MODEL_IDS = ['auto', 'fast', 'accuracy'] as const;

const speakerLabels = () => z.enum(['auto', 'on', 'off']);

const identifySpeakers = () =>
  z.array(
    z
      .object({
        id: z.string().min(1),
        name: z.string().min(1),
        color: z.string().nullish(),
      })
      .strict(),
  );

const transcriptionOptions = () =>
  z
    .object({
      spokenLanguage: z.string().min(1).nullish(),
      speakerLabels: speakerLabels().nullish(),
      identifySpeakers: identifySpeakers().nullish(),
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
      identifySpeakers: identifySpeakers().nullish(),
      voice: z.boolean().nullish(),
      voiceCloning: z.boolean().nullish(),
    })
    .strict();

export type VocalStackTranscriptionOptions = z.input<ReturnType<typeof transcriptionOptions>>;
export type VocalStackSpeechTranslationOptions = z.input<ReturnType<typeof speechTranslationOptions>>;

export const transcriptionOptionsSchema = lazySchema(() => zodSchema(transcriptionOptions()));
export const speechTranslationOptionsSchema = lazySchema(() => zodSchema(speechTranslationOptions()));

export function identifyWarnings(opts: { speakerLabels?: string | null; identifySpeakers?: unknown[] | null }): Array<{ type: 'unsupported'; feature: string; details: string }> {
  if (opts.identifySpeakers == null || opts.identifySpeakers.length === 0 || opts.speakerLabels !== 'off') return [];
  return [{ type: 'unsupported', feature: 'identifySpeakers', details: 'speakerLabels is off, so no speaker is told apart and nobody is recognised as a saved speaker.' }];
}

export function knownSpeakers(list: Array<{ id: string; name: string; color?: string | null }> | null | undefined) {
  return list == null || list.length === 0 ? undefined : list.map((k) => ({ id: k.id, name: k.name, ...(k.color != null && { color: k.color }) }));
}
