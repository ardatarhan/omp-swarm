export const languageModes = ['tr', 'en', 'auto'] as const;
export type LanguageMode = typeof languageModes[number];
export type Language = Exclude<LanguageMode, 'auto'>;

export function t(language: Language, tr: string, en: string): string {
  return language === 'en' ? en : tr;
}

export function resolveLanguage(mode: LanguageMode, goal: string): Language {
  if (mode !== 'auto') return mode;
  if (!goal || /[çğıİöşü]|(?<![\p{L}\p{N}_'’])(?:ve|veya|bir|ile|yeni|yap|ekle|yaz|bak|kontrol et|test et|incele|uygula|yenile|tamamla|projeyi|tara)\b/iu.test(goal)) return 'tr';
  return 'en';
}

export function observerBrief(language: Language, role: 'monitor' | 'narrator') {
  return role === 'monitor'
    ? t(language, 'İlerleme durduğunda engeli bildir.', 'Report a stall only when progress has stopped.')
    : t(language, 'Ortak ilerlemeyi özetle.', 'Summarize public progress.');
}

