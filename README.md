# VocalStack provider for the AI SDK

[VocalStack](https://www.vocalstack.com) turns speech into text in about 100 languages, with speaker labels and translation. This package plugs it into the [AI SDK](https://ai-sdk.dev) so you can:

- **Transcribe a file or a link** with `transcribe()`
- **Transcribe live audio** with `streamTranscription()`, getting draft lines while someone speaks and final lines as they finish
- **Translate live speech** with `streamSpeechTranslation()`, as text and as spoken audio

## Install

```bash
npm install @vocalstack/ai-sdk-provider ai
```

Needs Node.js 22.12+ and AI SDK 7.1.4+. The package is ESM only: in a new project, run `npm pkg set type=module` or name your files `.mts`. Speech translation uses the AI SDK's experimental speech translation API, which may change between AI SDK releases.

Create an API key in the [VocalStack Dashboard](https://app.vocalstack.com) under **Developers** and set it as `VOCALSTACK_API_KEY`. Then import the default provider:

```ts
import { vocalstack } from '@vocalstack/ai-sdk-provider';
```

## Transcribe a file or a link

```ts
import { transcribe } from 'ai';
import { vocalstack } from '@vocalstack/ai-sdk-provider';
import { readFile } from 'node:fs/promises';

const { text, segments, language, durationInSeconds } = await transcribe({
  model: vocalstack.transcription(),
  audio: await readFile('meeting.mp3'),
});
```

Pass a URL instead and VocalStack downloads it:

```ts
import { transcribe } from 'ai';
import { vocalstack } from '@vocalstack/ai-sdk-provider';

const { text } = await transcribe({
  model: vocalstack.transcription(),
  audio: new URL('https://www.nasa.gov/wp-content/uploads/2015/01/590325main_ringtone_kennedy_WeChoose.mp3'),
});
```

VocalStack fetches links from its own servers, so a link on your private network won't work. Download the file yourself and pass the bytes, or set `downloadLinksLocally: true` (see [Provider settings](#provider-settings)). Links VocalStack refuses as private count against your account, and enough of them switch links off, so check links before you pass them on.

If no speech is heard in a file, you get empty text and a warning. If the session ends before the audio does (for example, it hit the maximum length), you get what was heard, a warning, and the reason in `providerMetadata.vocalstack.doneReason`.

## Transcribe live audio

```ts
import { streamTranscription } from 'ai';
import { vocalstack } from '@vocalstack/ai-sdk-provider';

declare const microphone: ReadableStream<Uint8Array>;

const result = streamTranscription({
  model: vocalstack.transcription('fast'),
  audio: microphone,
  inputAudioFormat: { type: 'audio/pcm', rate: 24000 },
});

for await (const part of result.fullStream) {
  if (part.type === 'transcript-partial') console.log('draft:', part.text);
  if (part.type === 'transcript-final') console.log('final:', part.text);
  if (part.type === 'error') console.error(part.error);
}

console.log(await result.text);
```

`audio` must be a `ReadableStream` of `Uint8Array` (or base64 string) chunks. If you have an async iterable, wrap it so it can be cancelled cleanly:

```ts
function toStream(chunks: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const it = chunks[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await it.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await it.return?.();
    },
  });
}
```

### Input audio formats

Audio must be mono.

| `inputAudioFormat.type` | Audio | Default rate |
| --- | --- | --- |
| `audio/pcm` | 16-bit little-endian PCM, 8 to 192 kHz | 16 kHz |
| `audio/L16` | 16-bit big-endian PCM, 8 to 192 kHz | 16 kHz |
| `audio/pcmu`, `audio/basic` | G.711 μ-law (phone audio) | 8 kHz |
| `audio/pcma` | G.711 A-law | 8 kHz |

Set `rate` to your real sample rate; PCM without one is read as 16 kHz, with a warning. You can also write it in the type (`audio/pcm;rate=24000`). Rates of 16 to 48 kHz use the least CPU.

### What to expect from a live stream

- **Start-up.** The stream opens at once, but the first lines can take up to `readyDeadlineMs` while VocalStack gets a machine ready. With `includeRawChunks: true`, `raw` parts show progress (`session.loading`, `session.queued`). If nothing is ready in time, the call fails.
- **Recorded audio.** You can pass a recorded file as a live stream; it is sent at about playback speed.
- **Corrections.** VocalStack may fix a line after sending it. Final parts in the stream don't change, but `result.text` and `result.segments` include the fixes.
- **Retracted lines.** VocalStack may take back a final line and send new text. You get a `transcript-partial` with that line's `id`, empty `text` and `providerMetadata.vocalstack.retracted: true`. The new text follows as final lines, under the same `id` (with `replaces: true`) or under new ones. Build your display from final parts by `id` (or use `result.text`), not from text deltas.
- **Slow readers.** If you fall more than 256 parts behind, draft lines are skipped. Final lines and errors are always kept.
- **Cancelling.** Cancel the stream or abort with `abortSignal` to end the session right away.
- **Translations.** With the `translate` option, translations arrive when the stream ends, in `providerMetadata.vocalstack.sentences`. For translated text line by line, use `streamSpeechTranslation()` with `voice: false`.

## Translate live speech

```ts
import { streamSpeechTranslation } from 'ai';
import { vocalstack } from '@vocalstack/ai-sdk-provider';

declare const microphone: ReadableStream<Uint8Array>;
declare function play(audio: Uint8Array | string): void;

const result = streamSpeechTranslation({
  model: vocalstack.speechTranslation(),
  audio: microphone,
  inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
  sourceLanguage: 'ro',
  targetLanguage: 'en',
  outputAudioFormat: { type: 'audio/pcm', rate: 24000 },
});

for await (const part of result.fullStream) {
  if (part.type === 'source-transcript-final') console.log('original:', part.text);
  if (part.type === 'output-text-final') console.log('translation:', part.text);
  if (part.type === 'audio') play(part.audio);
  if (part.type === 'error') console.error(part.error);
}
```

Clips can arrive faster than they play, so have `play` queue them and play one after another.

Each speaker's translated words are read in a stock voice that suits them. A speaker's first lines may use a different voice until VocalStack has heard enough of them. With `voiceCloning: true`, saved speakers listed in `identifySpeakers` who consented are read in their own cloned voice. Clips in a cloned voice have `providerMetadata.vocalstack.cloned: true`; tell your listeners the audio is synthetic.

Output formats (`outputAudioFormat.type`):

| Type | Audio |
| --- | --- |
| `audio/ogg`, `audio/opus` (default) | Ogg Opus; each `audio` part is one complete file holding one clip |
| `audio/pcm` | 16-bit little-endian PCM, 8 to 48 kHz, 24 kHz by default |
| `audio/L16` | Same, big-endian |

Good to know:

- Translated speech can take a minute or more to start, so a short session may end with text but no audio. `providerMetadata.vocalstack.voiceStatus` lists what VocalStack reported about the voices along the way, such as `preparing`. Entries stay in the list after the voices start.
- Not every language has voices. Check `voice: true` at https://api.vocalstack.com/v1/languages. For other languages you get text and a warning.
- A clip that can't be decoded or fetched is skipped with an `error` part (`VocalStackClipDecodeError`, `VocalStackClipFetchError`), and the stream goes on.
- Translated text comes in sentence order.

## Models

| Model | Use |
| --- | --- |
| `auto` (default) | VocalStack chooses |
| `fast` | Lowest delay, for live captions |
| `accuracy` | Best text, a little more delay |

`vocalstack.transcription(model)` and `vocalstack.speechTranslation(model)` take the same ids. Any other id throws `NoSuchModelError`.

## Options

Pass options under `providerOptions.vocalstack`. Unknown option names are refused, so a typo fails right away.

```ts
import { transcribe } from 'ai';
import { vocalstack } from '@vocalstack/ai-sdk-provider';
import { readFile } from 'node:fs/promises';

const { text, words, providerMetadata } = await transcribe({
  model: vocalstack.transcription('accuracy'),
  audio: await readFile('meeting.mp3'),
  timestampGranularities: ['word'],
  providerOptions: {
    vocalstack: {
      spokenLanguage: 'ro',
      speakerLabels: 'on',
      translate: ['en', 'de'],
      crop: { startS: 30, endS: 90 },
    },
  },
});

console.log(providerMetadata?.vocalstack?.sentences);
```

`timestampGranularities` is an argument of `transcribe()` itself, not a VocalStack option.

### Transcription options

For `transcribe()` and `streamTranscription()`.

| Option | Type | Meaning |
| --- | --- | --- |
| `spokenLanguage` | `string` | Language spoken, such as `'ro'`. Left out, VocalStack detects it per line |
| `speakerLabels` | `'auto' \| 'on' \| 'off'` | `auto` labels speakers only when there is more than one |
| `identifySpeakers` | `{ id, name, color? }[]` | Saved speakers to recognise by voice (ids from `GET /v1/speakers`). Needs `speakerLabels` not `off` |
| `translate` | `string[]` | Up to 10 languages to translate every line into |
| `crop` | `{ startS?, endS? }` | Files and links only. Transcribe only this window, in seconds. Times still count from the start of the file. The whole file is still billed |

### Speech translation options

For `streamSpeechTranslation()`.

| Option | Type | Meaning |
| --- | --- | --- |
| `voice` | `boolean` | `false` for text only |
| `voiceCloning` | `boolean` | Read saved speakers from `identifySpeakers` who consented in their own cloned voice; everyone else gets a stock voice |
| `speakerLabels` | `'auto' \| 'on' \| 'off'` | As above |
| `identifySpeakers` | `{ id, name, color? }[]` | As above |

Language tags may include a region (`en-US`). VocalStack uses the language part and adds a warning when it drops something.

## Results

- **Segments** always have times. Pass `timestampGranularities: ['word']` to `transcribe()` to get word timings in `words`; a warning says when none were sent.
- **Speakers.** Each segment and line has `speaker` (a raw index), and once known, `speakerNumber` and `speakerName` (for a recognised saved speaker). Show `speakerName`, else "Speaker `speakerNumber`".
- **`providerMetadata.vocalstack`** holds the session id, each segment's speaker and language, the speaker count (`speakers`, `speakerLabels`), and with `translate`, `sentences`: each sentence with its times, speaker and `translations` by language.

## Provider settings

To set the key or other settings in code, use `createVocalStack`:

```ts
import { createVocalStack } from '@vocalstack/ai-sdk-provider';

const vocalstack = createVocalStack({
  apiKey: process.env.VOCALSTACK_API_KEY,
});
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `apiKey` | `VOCALSTACK_API_KEY` | API key with the `write` scope |
| `baseURL` | `https://api.vocalstack.com` | API address (or `VOCALSTACK_BASE_URL`) |
| `headers` | | Extra headers on HTTP requests (`Authorization` is always the API key) |
| `fetch` | `globalThis.fetch` | Custom fetch for HTTP requests. The live WebSocket does not use it |
| `readyDeadlineMs` | `180000` | How long to wait for a live session to be ready |
| `downloadLinksLocally` | `false` | Download a link from your own machine when VocalStack can't reach it, and send the bytes |
| `downloadMaxBytes` | 512 MiB | Largest file `downloadLinksLocally` will download |

Only turn on `downloadLinksLocally` for links you trust. If your users supply links, download them with your own code instead.

## Errors

- Failures are `APICallError`s with a plain message and a `data.code`, such as `insufficient_credit`, `rate_limited` or `invalid_audio`. `isRetryable` tells you when a retry can help. Start-up refusals carry `data.requestId` and in-session errors `data.sessionId`; quote them to support.
- The AI SDK never retries a file VocalStack already accepted, because each new session is billed.
- Some problems arrive as `error` parts in `fullStream` without ending it: `VocalStackAudioLostError` (audio lost during a reconnect) and `VocalStackEndedEarlyError` (the session ended before the audio did).
- When a live stream hears no speech at all, the AI SDK throws `NoTranscriptGeneratedError` (or `NoTranslationGeneratedError`) with a `VocalStackNothingHeardError` as its `cause`.

All `VocalStack*Error` classes are exported.

## Pricing

VocalStack bills per second of audio transcribed. Translation and translated speech are included. Files and links use the file rate; live streams use the live rate. On Pay as you go, each session is billed at least 5 minutes, so one long call costs less than many short ones; Premium and Enterprise have no minimum. See [pricing](https://www.vocalstack.com/pricing).

`durationInSeconds` is the audio heard, not the amount billed.

VocalStack stores nothing from these sessions: no audio, no transcript.

## Tests

`npm test` runs the unit tests against a fake VocalStack server. `npm run test:live` runs against the real API and is for VocalStack's own use.

## License

Apache-2.0. See [SECURITY.md](SECURITY.md) to report a vulnerability.
