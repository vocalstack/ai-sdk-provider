import type { JSONObject } from '@ai-sdk/provider';
import type { CommittedSegment, SentenceSegment, ServerFrame } from '@vocalstack/js-sdk';
import { fromVocalStackLanguage, joinText, separatorFor } from './languages';

export interface Line {
  seq: number;
  start: number;
  end: number;
  text: string;
  speaker: number;
  language?: string;
  confidence?: number;
  words: Array<{ text: string; start: number; end: number }>;
  translations?: Record<string, string>;
}

export type TranslationKeys = Map<string, string[]>;

export function rekey(translations: Record<string, string>, keys: TranslationKeys | undefined): Record<string, string> {
  if (keys == null) return { ...translations };
  const out: Record<string, string> = {};
  for (const [code, text] of Object.entries(translations)) {
    for (const tag of keys.get(code) ?? [fromVocalStackLanguage(code)]) out[tag] = text;
  }
  return out;
}

function lineOf(s: CommittedSegment, offset: number, keys: TranslationKeys | undefined): Line {
  return {
    seq: s.seq,
    start: s.start + offset,
    end: s.end + offset,
    text: s.text,
    speaker: s.speaker,
    ...(s.language != null && { language: fromVocalStackLanguage(s.language) }),
    ...(s.confidence != null && { confidence: s.confidence }),
    words: (s.words ?? [])
      .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end))
      .map((w) => ({ text: w.text, start: w.start + offset, end: w.end + offset })),
    ...(s.translations != null && { translations: rekey(s.translations, keys) }),
  };
}

export type TranscriptChange =
  | { kind: 'committed'; line: Line; again: boolean }
  | { kind: 'retracted'; seqs: number[] }
  | { kind: 'restarted' }
  | { kind: 'draft'; text: string; start?: number; language?: string }
  | { kind: 'sentence'; sentence: SentenceSegment }
  | { kind: 'speakers' }
  | { kind: 'none' };

export interface SpeakerLabel {
  number: number;
  name?: string;
}

export class Transcript {
  readonly lines = new Map<number, Line>();
  readonly sentences = new Map<number, SentenceSegment>();
  #retracted = new Set<number>();
  #seen = new Set<number>();
  #lastLanguage: string | undefined;
  #speakers = new Map<number, SpeakerLabel>();

  constructor(
    readonly runsWhole: boolean,
    readonly offset = 0,
    readonly languageHint?: string,
    readonly translationKeys?: TranslationKeys,
  ) {}

  apply(frame: ServerFrame): TranscriptChange {
    switch (frame.type) {
      case 'transcript.committed': {
        const line = lineOf(frame.segment, this.offset, this.translationKeys);
        let restarted = false;
        if (this.runsWhole && line.seq === 0 && this.lines.has(0) && !this.#retracted.has(0)) {
          this.lines.clear();
          this.sentences.clear();
          this.#seen.clear();
          restarted = true;
        }
        const again = this.#seen.has(line.seq) && !this.#retracted.has(line.seq);
        this.#retracted.delete(line.seq);
        this.#seen.add(line.seq);
        this.lines.set(line.seq, line);
        if (line.language != null) this.#lastLanguage = line.language;
        if (restarted) return { kind: 'restarted' };
        return { kind: 'committed', line, again };
      }
      case 'transcript.amended': {
        const line = this.lines.get(frame.seq);
        if (line) {
          line.text = frame.text;
          if (frame.speaker >= 0) line.speaker = frame.speaker;
          if (frame.language != null) line.language = fromVocalStackLanguage(frame.language);
          const tokens = frame.text.split(/\s+/).filter(Boolean);
          if (frame.tail != null && frame.tail.replaced <= line.words.length) {
            const kept = line.words.slice(0, line.words.length - frame.tail.replaced);
            line.words = [
              ...kept,
              ...frame.tail.words
                .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end))
                .map((w) => ({ text: w.text, start: w.start + this.offset, end: w.end + this.offset })),
            ];
          } else if (tokens.length === line.words.length) {
            line.words = line.words.map((w, i) => ({ ...w, text: tokens[i] }));
          } else if (line.words.length > 0) {
            line.words = spreadWords(tokens, line.words[0].start, line.words[line.words.length - 1].end);
          }
        }
        return { kind: 'none' };
      }
      case 'transcript.speaker': {
        const line = this.lines.get(frame.seq);
        if (line && frame.speaker >= 0) line.speaker = frame.speaker;
        return { kind: 'none' };
      }
      case 'transcript.translated': {
        const line = this.lines.get(frame.seq);
        if (line) line.translations = { ...(line.translations ?? {}), ...rekey(frame.translations, this.translationKeys) };
        return { kind: 'none' };
      }
      case 'transcript.retracted': {
        for (const seq of frame.seqs) {
          this.lines.delete(seq);
          this.#retracted.add(seq);
        }
        return { kind: 'retracted', seqs: frame.seqs };
      }
      case 'transcript.draft': {
        const parts = frame.segments.filter((s) => s.text.trim() !== '');
        return {
          kind: 'draft',
          text: joinText(
            parts.map((s) => ({ text: s.text })),
            this.#lastLanguage ?? this.languageHint,
          ),
          ...(parts.length > 0 && { start: parts[0].start + this.offset }),
        };
      }
      case 'transcript.speakerNumbers': {
        this.#speakers = new Map(
          frame.speakers.map((s) => [s.speaker, { number: s.number, ...(s.name != null && s.name !== '' && { name: s.name }) }]),
        );
        return { kind: 'speakers' };
      }
      case 'transcript.sentence': {
        if (frame.sentence.status === 'dropped') this.sentences.delete(frame.sentence.sentenceId);
        else
          this.sentences.set(frame.sentence.sentenceId, {
            ...frame.sentence,
            ...(frame.sentence.language != null && { language: fromVocalStackLanguage(frame.sentence.language) }),
            ...(frame.sentence.translations != null && this.translationKeys != null && { translations: rekey(frame.sentence.translations, this.translationKeys) }),
            start: frame.sentence.start + this.offset,
            end: frame.sentence.end + this.offset,
          });
        return { kind: 'sentence', sentence: frame.sentence };
      }
      default:
        return { kind: 'none' };
    }
  }

  ordered(): Line[] {
    return [...this.lines.values()].sort((a, b) => a.start - b.start || a.seq - b.seq);
  }

  orderedSentences(): SentenceSegment[] {
    return [...this.sentences.values()].sort((a, b) => a.sentenceId - b.sentenceId);
  }

  get nextSeq(): number {
    let max = -1;
    for (const seq of this.#seen) if (seq > max) max = seq;
    return max + 1;
  }

  text(): string {
    return joinText(this.ordered());
  }

  language(): string | undefined {
    const time = new Map<string, number>();
    for (const line of this.lines.values()) {
      if (line.language == null) continue;
      time.set(line.language, (time.get(line.language) ?? 0) + Math.max(0.01, line.end - line.start));
    }
    let best: string | undefined;
    let most = 0;
    for (const [lang, t] of time) {
      if (t > most) {
        best = lang;
        most = t;
      }
    }
    return best;
  }

  segments(): Array<{ text: string; startSecond: number; endSecond: number }> {
    return this.ordered()
      .filter((l) => l.text.trim() !== '')
      .map((l) => ({ text: l.text.trim(), startSecond: l.start, endSecond: l.end }));
  }

  words(): Array<{ text: string; startSecond: number; endSecond: number }> {
    const out: Array<{ text: string; startSecond: number; endSecond: number }> = [];
    for (const line of this.ordered()) {
      for (const w of line.words) {
        const text = w.text.trim();
        if (text !== '') out.push({ text, startSecond: w.start, endSecond: w.end });
      }
    }
    return out;
  }

  speakerLabel(speaker: number): SpeakerLabel | undefined {
    return speaker >= 0 ? this.#speakers.get(speaker) : undefined;
  }

  speakerFields(speaker: number): { speakerNumber?: number; speakerName?: string } {
    const label = this.speakerLabel(speaker);
    if (label == null) return {};
    return { speakerNumber: label.number, ...(label.name != null && { speakerName: label.name }) };
  }

  metadataSegments(): JSONObject[] {
    return this.ordered()
      .filter((l) => l.text.trim() !== '')
      .map((l) => ({
        seq: l.seq,
        start: l.start,
        end: l.end,
        text: l.text.trim(),
        speaker: l.speaker,
        ...this.speakerFields(l.speaker),
        ...(l.language != null && { language: l.language }),
        ...(l.confidence != null && { confidence: l.confidence }),
        ...(l.translations != null && { translations: l.translations }),
      }));
  }

  metadataSentences(): JSONObject[] {
    return this.orderedSentences().map((s) => ({
      sentenceId: s.sentenceId,
      start: s.start,
      end: s.end,
      text: s.text,
      speaker: s.speaker,
      ...this.speakerFields(s.speaker),
      ...(s.language != null && { language: fromVocalStackLanguage(s.language) }),
      ...(s.translations != null && { translations: s.translations }),
    }));
  }

  speakerCount(): number {
    const speakers = new Set<string>();
    for (const line of this.lines.values()) {
      if (line.speaker < 0 || line.text.trim() === '') continue;
      const label = this.speakerLabel(line.speaker);
      speakers.add(label != null ? `n${label.number}` : `s${line.speaker}`);
    }
    return speakers.size;
  }

  speakerList(): JSONObject[] {
    const out = new Map<number, JSONObject>();
    for (const line of this.lines.values()) {
      if (line.text.trim() === '') continue;
      const label = this.speakerLabel(line.speaker);
      if (label != null && !out.has(label.number)) out.set(label.number, { number: label.number, ...(label.name != null && { name: label.name }) });
    }
    return [...out.values()].sort((a, b) => (a.number as number) - (b.number as number));
  }
}

export class LineIds {
  #retakes = new Set<number>();
  #shown: string | undefined;

  constructor(
    private readonly transcript: Transcript,
    private readonly session: () => string,
  ) {}

  id(seq: number): string {
    return `${this.session()}:${seq}`;
  }

  retracted(seqs: number[]): void {
    for (const seq of seqs) this.#retakes.add(seq);
    this.#shown = undefined;
  }

  draft(): string {
    const seq = this.#retakes.size > 0 ? Math.min(...this.#retakes) : this.transcript.nextSeq;
    this.#shown = this.id(seq);
    return this.#shown;
  }

  committed(seq: number): { stale?: string } {
    if (this.#retakes.has(seq)) this.#retakes.delete(seq);
    else this.#retakes.clear();
    const shown = this.#shown;
    this.#shown = undefined;
    return shown != null && shown !== this.id(seq) ? { stale: shown } : {};
  }
}

export interface LiveLineParts {
  partial(id: string, text: string, extra: { startSecond?: number; providerMetadata?: { vocalstack: JSONObject } }): void;
  delta(id: string, delta: string): void;
  final(id: string, line: Line, text: string, replaces: boolean): void;
}

export const QUEUED_PARTS = 256;

export class LiveLines {
  readonly retracted = new Set<string>();
  readonly #ids: LineIds;
  #lastDraft = '';
  #deltas = 0;

  constructor(
    transcript: Transcript,
    session: () => string,
    private readonly behind: () => boolean,
    private readonly parts: LiveLineParts,
  ) {
    this.#ids = new LineIds(transcript, session);
  }

  handle(change: TranscriptChange): void {
    const ids = this.#ids;
    if (change.kind === 'retracted') {
      ids.retracted(change.seqs);
      this.#lastDraft = '';
      for (const seq of change.seqs) {
        this.retracted.add(ids.id(seq));
        this.parts.partial(ids.id(seq), '', { providerMetadata: { vocalstack: { retracted: true } } });
      }
      return;
    }
    if (change.kind === 'draft') {
      if (change.text === this.#lastDraft || this.behind()) return;
      this.#lastDraft = change.text;
      this.parts.partial(ids.draft(), change.text, change.start != null ? { startSecond: change.start } : {});
      return;
    }
    if (change.kind !== 'committed' || change.again) return;
    const { stale } = ids.committed(change.line.seq);
    this.#lastDraft = '';
    if (stale != null) this.parts.partial(stale, '', {});
    const text = change.line.text.trim();
    if (text === '') return;
    const id = ids.id(change.line.seq);
    const replaces = this.retracted.delete(id);
    if (!replaces) {
      this.parts.delta(id, this.#deltas === 0 ? text : `${separatorFor(change.line.language)}${text}`);
      this.#deltas++;
    }
    this.parts.final(id, change.line, text, replaces);
  }
}

function spreadWords(tokens: string[], start: number, end: number): Array<{ text: string; start: number; end: number }> {
  const total = tokens.reduce((n, t) => n + t.length, 0);
  let at = start;
  return tokens.map((text) => {
    const from = at;
    at += total === 0 ? 0 : ((end - start) * text.length) / total;
    return { text, start: from, end: at };
  });
}
