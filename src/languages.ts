import type { SharedV4Warning } from '@ai-sdk/provider';

const ALIASES: Record<string, string> = {
  jv: 'jw',
  nb: 'no',
  iw: 'he',
  in: 'id',
  ji: 'yi',
  fil: 'tl',
  'zh-yue': 'yue',
};

const NO_SPACE = new Set(['zh', 'ja', 'yue', 'th', 'lo', 'km', 'my', 'bo']);

const TO_ISO: Record<string, string> = { jw: 'jv' };

export function fromVocalStackLanguage(code: string): string;
export function fromVocalStackLanguage(code: string | null | undefined): string | undefined;
export function fromVocalStackLanguage(code: string | null | undefined): string | undefined {
  if (code == null) return undefined;
  return Object.hasOwn(TO_ISO, code) ? TO_ISO[code] : code;
}

export function toVocalStackLanguage(
  tag: string,
  setting: string,
  warnings: SharedV4Warning[],
): string {
  const clean = tag.trim().replace(/_/g, '-').toLowerCase();
  if (clean === '') return clean;
  if (Object.hasOwn(ALIASES, clean)) {
    const code = ALIASES[clean];
    if (setting !== 'translate' && fromVocalStackLanguage(code) !== clean) {
      warnings.push({
        type: 'compatibility',
        feature: setting,
        details: `VocalStack knows '${tag}' as '${code}': results name the language '${fromVocalStackLanguage(code)}'.`,
      });
    }
    return code;
  }
  const primary = clean.split('-')[0];
  const code = Object.hasOwn(ALIASES, primary) ? ALIASES[primary] : primary;
  if (code !== clean) {
    warnings.push({
      type: 'compatibility',
      feature: setting,
      details: `VocalStack uses the language without a region or script: '${tag}' is read as '${code}'.`,
    });
  }
  return code;
}

export function joinText(parts: Array<{ text: string; language?: string | null }>, fallbackLanguage?: string): string {
  let out = '';
  for (const part of parts) {
    const text = part.text.trim();
    if (text === '') continue;
    if (out === '') {
      out = text;
      continue;
    }
    const lang = part.language ?? fallbackLanguage;
    out += lang != null && NO_SPACE.has(lang) ? text : ` ${text}`;
  }
  return out;
}

export function separatorFor(language: string | undefined): string {
  return language != null && NO_SPACE.has(language) ? '' : ' ';
}
