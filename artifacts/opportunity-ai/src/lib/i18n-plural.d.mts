export type PluralCategory = 'one' | 'few' | 'many' | 'other';
export type PluralLocale = 'en' | 'ru' | 'kk';
export type PluralForms<T = string> = Partial<Record<PluralCategory, T>>;

export const PLURAL_CATEGORIES: readonly PluralCategory[];

/** Cardinal plural rules for the supported UI locales. */
export function getPluralCategory(locale: PluralLocale, count: number): PluralCategory;

/** Selects an exact form when present, otherwise the "other" form. */
export function selectPluralForm<T>(
  category: PluralCategory,
  forms?: PluralForms<T>,
): T | undefined;
