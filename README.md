# VocalStack provider for the AI SDK

[VocalStack](https://www.vocalstack.com) transcribes and translates speech in about 100 languages, from files, links and live audio, with speaker labels. This package adds VocalStack to the [AI SDK](https://ai-sdk.dev) for:

- `transcribe()`: an audio or video file, or a link to one
- `streamTranscription()`: live audio, with partial lines while someone speaks and final lines as they finish
- `streamSpeechTranslation()`: live audio translated into another language, as text and as speech in a matching voice

## Setup

> Not on npm yet: the first release, 0.0.1, is coming soon.

```bash
npm install @vocalstack/ai-sdk-provider ai
```

The package is ESM only and needs Node.js 22.12 or later (it is tested on Node.js 22 and 24) and AI SDK 7.1.4 or later. Speech translation is built on the AI SDK's experimental speech translation interface (`streamSpeechTranslation`), which may change between AI SDK releases; this package takes only patch updates of the AI SDK provider packages it was tested with (`~` ranges), and a weekly check runs the tests against the newest of them.

Create an API key in the [VocalStack Dashboard](https://app.vocalstack.com) under Developers, then set it as `VOCALSTACK_API_KEY`.

```ts
import { vocalstack } from '@vocalstack/ai-sdk-provider';
```

To set the key or other options in code:

```ts
import { createVocalStack } from '@vocalstack/ai-sdk-provider';

const vocalstack = createVocalStack({
  apiKey: process.env.VOCALSTACK_API_KEY,
});
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `apiKey` | `VOCALSTACK_API_KEY` | API key with the `write` scope |
| `baseURL` | `https://api.vocalstack.com` | API address (`VOCALSTACK_BASE_URL`) |
| `headers` | | Extra headers on every HTTP request (`Authorization` is always the API key and is not taken from here) |
| `fetch` | `globalThis.fetch` | Custom fetch |
| `readyDeadlineMs` | `180000` | How long to wait for a session to be ready before giving up |
| `downloadLinksLocally` | `false` | Let the provider download a link itself when VocalStack can't (see below) |
| `downloadMaxBytes` | 512 MiB | The largest file `downloadLinksLocally` downloads |

The provider sends `x-vocalstack-client: ai-sdk/<version>` so VocalStack can tell its sessions apart; a header of that name in `headers` wins. The language list (fetched once an hour for speech translation, starting when the model is made) gets the provider's `headers`, not a call's own. `headers` and `fetch` apply to the HTTP requests (starting a session, the language list). The live connection is a WebSocket opened directly to VocalStack, so a proxy set up through `fetch` does not carry it.

## Models

| Model | Use |
| --- | --- |
| `auto` (default) | VocalStack chooses |
| `fast` | Lowest delay, for live captions |
| `accuracy` | Best text, a little more delay |

`vocalstack.transcription(model)` and `vocalstack.speechTranslation(model)` take the same ids.

## Transcribing a file or a link

```ts
import { transcribe } from 'ai';
import { vocalstack } from '@vocalstack/ai-sdk-provider';
import { readFile } from 'node:fs/promises';

const { text, segments, language, durationInSeconds } = await transcribe({
  model: vocalstack.transcription(),
  audio: await readFile('meeting.mp3'),
});
```

Pass a URL and VocalStack fetches it itself:

```ts
const { text } = await transcribe({
  model: vocalstack.transcription(),
  audio: new URL('https://www.nasa.gov/wp-content/uploads/2015/01/590325main_ringtone_kennedy_WeChoose.mp3'),
});
```

VocalStack fetches links from its own servers, so it can't reach a link on your own network, and it refuses some links: one that resolves to a private address, one whose host doesn't answer, or any link when links are switched off for your account. By default `transcribe()` then throws, and a link to your own network is refused before anything is sent to VocalStack: `localhost`, a private, link-local or reserved address, a host name with no dot, a `.local`, `.localhost`, `.localdomain`, `.internal`, `.lan`, `.home`, `.home.arpa`, `.intranet`, `.corp`, `.test`, `.example`, `.invalid` or `.svc` name. Download such a file yourself and pass the bytes.

With `downloadLinksLocally: true` the provider downloads it from where your code runs (through your `fetch` if you set one, following up to 5 redirects but never from https to http, up to `downloadMaxBytes`) and sends the bytes instead, with a warning in the result: for a link on your own network, a host VocalStack found no answer at, and when links are switched off for your account (the warning carries VocalStack's message, so you learn about it). It never does so for a link VocalStack refused as a private address. Where Node.js can look addresses up, it also downloads a link whose name points to such an address on your side (an intranet name, say) instead of sending it. Without `downloadLinksLocally`, such a link is sent to VocalStack, since your network may answer differently from the internet (a VPN or a proxy that hands out its own addresses); if VocalStack too finds a private address, it refuses the link. Before downloading a public link, and before following each redirect, the provider looks up the address the name points to and refuses one on your own network or a name that doesn't resolve; this needs Node.js (`process.getBuiltinModule`), so where there is no DNS lookup, as on edge runtimes, it downloads only links that are on your own network by name. The lookup is a check, not a guarantee: the download looks the name up again, so a name that changes its answer in between can still reach your network. Only turn it on when you trust the links you pass: if your app takes links from its users, download them with your own code instead. A failed download says only "Could not download the audio link.", with the status in `statusCode`, the reason in `data.reason` (`inside`, `redirect_inside`, `downgrade`, `dns`, `network`, `status`, `too_large`, `too_many_redirects`, `bad_redirect` or `scheme`) and no underlying `cause`; the error still names the link you passed. To control the download yourself instead, download the file with your own code, or with the AI SDK's `download` option on `transcribe()`, and pass the bytes.

A link VocalStack refused as private also counts against your account, and enough of them switch links off; check the links you pass on.

If VocalStack hears no speech in a file, `transcribe()` returns empty text with a warning.

If VocalStack ends a session before the end of the audio (it reached the longest allowed length, say), `transcribe()` returns what was heard with a warning, and `providerMetadata.vocalstack.doneReason` says why.

### Options

```ts
await transcribe({
  model: vocalstack.transcription('accuracy'),
  audio,
  providerOptions: {
    vocalstack: {
      spokenLanguage: 'ro',
      speakerLabels: 'on',
      translate: ['en', 'de'],
      crop: { startS: 30, endS: 90 },
    },
  },
});
```

| Option | Meaning |
| --- | --- |
| `spokenLanguage` | The language spoken. Left out, VocalStack detects it, per line |
| `speakerLabels` | `auto` (labels when there is more than one speaker), `on` or `off` |
| `identifySpeakers` | Saved speakers who may be speaking, as `[{ id, name, color? }]` (ids from `GET /v1/speakers`). VocalStack recognises them by voice and sends their `name` as `speakerName`. Empty or left out, nobody is recognised. Needs `speakerLabels` other than `off` |
| `translate` | Up to 10 languages to translate every line into. Translations come back under the tags you passed (`pt-BR`, `nb`), even where VocalStack uses another code for them |
| `crop` | Files and links only (refused on a live stream). Transcribe only from `startS` (default 0) to `endS` seconds; times in the result still count from the start of the file and `durationInSeconds` is the window's length. The whole file or link is still billed: cut the audio yourself to pay for less |

Language tags may carry a region (`en-US`); VocalStack uses the language part and reports a warning when it drops one, or when it knows the language by another code (`nb` is `no`). Unknown option names are refused, so a typo fails at once instead of being ignored.

Segments always come with their times. With `timestampGranularities: ['word']`, word timings come in `words` when VocalStack sends them; when it sends none, a warning says so.

`providerMetadata.vocalstack` carries the session id, the speaker and language of every segment, the number of speakers and, with `translate`, `sentences`: each sentence with its start, end, speaker and its `translations` by language.

## Live transcription

```ts
import { streamTranscription } from 'ai';
import { vocalstack } from '@vocalstack/ai-sdk-provider';

const result = streamTranscription({
  model: vocalstack.transcription('fast'),
  audio: microphoneChunks,
  inputAudioFormat: { type: 'audio/pcm', rate: 24000 },
});

for await (const part of result.fullStream) {
  if (part.type === 'transcript-partial') showDraft(part.text);
  if (part.type === 'transcript-final') commitLine(part.text);
}

console.log(await result.text);
```

`audio` must be a `ReadableStream` of `Uint8Array` or base64 string chunks. The AI SDK cancels it when a session fails, so an async iterable passed as is hangs or crashes there; wrap it first:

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

Input formats:

| `inputAudioFormat.type` | Audio |
| --- | --- |
| `audio/pcm` | 16-bit little-endian PCM, mono, any rate from 8 to 192 kHz (default 16 kHz) |
| `audio/L16` | 16-bit big-endian PCM (RFC 2586), mono, same rates |
| `audio/pcmu`, `audio/basic` | G.711 μ-law, as phone systems send it (default 8 kHz) |
| `audio/pcma` | G.711 A-law (default 8 kHz) |

The rate may also be given in the type, as in `audio/pcm;rate=24000`; `inputAudioFormat.rate` wins when both are set. PCM with no rate is read as 16 kHz, with a warning in the result's `warnings`: set the rate your audio really has. Audio must be mono: a type with `channels` other than 1 is refused, and so is any other parameter (`encoding=float32`, say), since only the type says how the samples are written. The provider converts the audio to 16 kHz on your side; this costs more CPU the higher the rate (a few hundredths of a second per second of 192 kHz audio on a laptop), so prefer 16 to 48 kHz.

Live audio goes up as 16 kHz 32-bit float PCM, about 512 kbit/s per stream, whatever the input format.

The provider reads the audio no further than 10 seconds ahead of real time, counted from when you start the stream, in half-second pieces: audio that piled up while the session was starting goes out at once, and a recorded file passed as a live stream is sent at about the speed it plays without blocking your app.

The stream starts at once, before VocalStack has a machine ready, which can take up to `readyDeadlineMs`, so the first transcript parts can take that long. With `includeRawChunks: true`, `raw` parts carry the start-up progress (`session.loading` with its `stage`, `session.queued` with your place in line) before the first transcript frames. If no machine is ready in time, the call fails and the AI SDK does not retry it.

With `translate`, the translations come with the stream's end, in `providerMetadata.vocalstack.sentences` (each sentence with its `translations`, under the tags you asked for). To get translated text line by line while someone speaks, use `streamSpeechTranslation()` with `voice: false`.

VocalStack can correct a line after it was sent, when later words change its meaning or it turns out another speaker said it. The stream's final lines are not changed afterwards; `result.text`, `result.segments` and `providerMetadata.vocalstack.segments` include the corrections. When a correction changes the number of words in a line and VocalStack sends no new timings for it, the new words share out the line's old time by their length.

VocalStack can also take a final line back when it hears that part again. At that moment a `transcript-partial` with the line's `id`, empty `text` and `providerMetadata.vocalstack.retracted: true` says to remove it. The new text follows as final lines, under the same `id` (its `providerMetadata.vocalstack.replaces` is `true`) or under new ids; `providerMetadata.vocalstack.retracted` at the end lists the ids taken back and never replaced. A partial whose line ended up under another id is cleared the same way, with an empty `text`. The deltas, which only ever append, keep the text as first sent, so build your display from the final parts by id, or use `result.text`.

If your code reads the stream more slowly than parts arrive, partial lines are skipped while more than 256 parts wait to be read; final lines, errors and audio are always kept.

Cancelling the stream, or aborting with `abortSignal`, ends the session and cancels the input audio. The call returns at once and the connection closes at once, also while the session is still starting.

Some things are reported as `error` parts in `fullStream` without ending the stream: audio lost while the connection was restored (`VocalStackAudioLostError`), and a session that VocalStack ended before the end of the audio (`VocalStackEndedEarlyError`). When no speech was heard at all, the AI SDK ends with `NoTranscriptGeneratedError` (or `NoTranslationGeneratedError`); its `cause` is a `VocalStackNothingHeardError` whose `info` carries the session id, why the session ended and, for translation, `voiceStatus`. All of these error classes are exported.

### Speakers

Each segment, final line and sentence carries `speaker`, VocalStack's raw speaker index, and, once VocalStack has numbered the speakers, `speakerNumber` and `speakerName` (when a speaker is recognised as one of the saved speakers in `identifySpeakers`). Show `speakerName`, else "Speaker `speakerNumber`": the numbers follow the order people first spoke and stay with a speaker, and two raw indexes that turn out to be one person share a number. `providerMetadata.vocalstack.speakerLabels` lists them at the end, and `speakers` counts them. A final line carries the number known when it was sent; the result's segments carry the final ones.

## Live speech translation

```ts
import { streamSpeechTranslation } from 'ai';
import { vocalstack } from '@vocalstack/ai-sdk-provider';

const result = streamSpeechTranslation({
  model: vocalstack.speechTranslation(),
  audio: microphoneChunks,
  inputAudioFormat: { type: 'audio/pcm', rate: 16000 },
  sourceLanguage: 'ro',
  targetLanguage: 'en',
  outputAudioFormat: { type: 'audio/pcm', rate: 24000 },
});

for await (const part of result.fullStream) {
  if (part.type === 'source-transcript-final') showOriginal(part.text);
  if (part.type === 'output-text-final') showTranslation(part.text);
  if (part.type === 'audio') play(part.audio);
}
```

Translated speech is the speaker's own words in the target language, read in a stock voice chosen to suit them (it settles once VocalStack has heard enough of a speaker, so a speaker's first lines may use another voice), or in their own cloned voice with `voiceCloning: true` (only for saved speakers listed in `identifySpeakers` who have consented to cloning in VocalStack). `outputAudioFormat` is `audio/ogg` or `audio/opus` (Ogg Opus, the default), `audio/pcm` (16-bit little-endian PCM, 8 to 48 kHz, 24 kHz unless you set `rate`) or `audio/L16` (the same, big-endian). With Ogg, each `audio` part is one complete Ogg Opus file holding one clip, and a `rate` is not used (a warning says so). With PCM out, a clip that cannot be decoded is skipped with a `VocalStackClipDecodeError` `error` part and the stream goes on; a clip that VocalStack sends as a link and that cannot be fetched is skipped the same way, with a `VocalStackClipFetchError`. Clips arrive in the order VocalStack sends them. Translated text comes in sentence order: a sentence translated early waits for the ones before it, for at most five seconds each, and a translation that comes later than that is sent when it comes. The languages with voices are those with `voice: true` in https://api.vocalstack.com/v1/languages; for the others you get the translated text and a warning.

Translated speech starts once VocalStack has a machine ready to read it for the session, which can take a minute or more, so a short session may end before any audio arrives. The translated text comes either way, and `providerMetadata.vocalstack.voiceStatus` says why there was no audio. Like the source lines, `output-text-final` parts are not changed afterwards; `providerMetadata.vocalstack.sentences` (each with its `speaker`, times, `sourceText` and translated `text`) carries the corrected speakers.

| Option | Meaning |
| --- | --- |
| `voice` | `false` for text only |
| `voiceCloning` | Read each speaker recognised as one of the saved speakers in `identifySpeakers` in their own cloned voice, where they consented; everyone else, and everyone when `identifySpeakers` is empty (a warning says so), is read in a stock voice. A clip in a cloned voice has `providerMetadata.vocalstack.cloned: true`: tell your listeners that it is synthetic speech in that speaker's voice |
| `speakerLabels` | `auto`, `on` or `off` |
| `identifySpeakers` | Saved speakers who may be speaking, as `[{ id, name, color? }]` (ids from `GET /v1/speakers`). VocalStack recognises them by voice and sends their `name` as `speakerName`. Empty or left out, nobody is recognised. Needs `speakerLabels` other than `off` |

## Errors

Failures are `APICallError`s with a plain message and `data.code` (for example `insufficient_credit`, `rate_limited`, `invalid_audio`). A refusal when the session starts carries the HTTP status and `data.requestId`; an error during a session (a file that turns out not to be audio, say) has no HTTP status and carries `data.sessionId` instead. `isRetryable` is set when trying again can help. A file that VocalStack already accepted is never retried by the AI SDK, since each new session is billed again; a refusal before the session starts can be. A model id other than `auto`, `fast` or `accuracy` throws `NoSuchModelError` when the model is made.

## Pricing

VocalStack bills the seconds of audio transcribed; translation and translated speech are included. `transcribe()` (files and links) is billed at the file rate and live streams at the live rate; a cropped file or link is billed for its whole length. On Pay as you go each session is billed at least 5 minutes, so many short `transcribe()` calls cost more than one long one; Premium and Enterprise plans have no minimum. See [pricing](https://www.vocalstack.com/pricing).

`durationInSeconds` and `providerMetadata.vocalstack.stats.audioS` (and `usage.inputAudioSeconds` for speech translation) are the audio heard, not what is billed: a cropped file is billed for its whole length, and the Pay as you go minimum applies.

VocalStack stores nothing from these sessions: no audio, no transcript.

## Tests

`npm test` runs the unit tests against a fake VocalStack server. `npm run test:live` runs against the real API and is for VocalStack's own use: it needs an API key and the private test recordings (`VS_RECORDINGS`), plus ffmpeg.

## License

Apache-2.0. See [SECURITY.md](SECURITY.md) to report a vulnerability.
