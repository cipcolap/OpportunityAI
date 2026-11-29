import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

import {
  catalogs,
  type Locale,
  type PluralBaseKey,
  type TranslationKey,
} from './i18n-messages';
import { getPluralCategory } from './i18n-plural.mjs';
import { formatLocalizedDate, type DateInput } from './date-format';

export type { DateInput } from './date-format';

export type { Locale } from './i18n-messages';
export type {
  PluralBaseKey,
  TranslationCatalog,
  TranslationKey,
} from './i18n-messages';
export type { PluralCategory } from './i18n-plural.mjs';

export const LOCALE_STORAGE_KEY = 'opportunityai.locale';

export type TranslationParams = Record<string, string | number>;

export interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: TranslationKey, params?: TranslationParams) => string;
  plural: (
    key: PluralBaseKey,
    count: number,
    params?: TranslationParams,
  ) => string;
  formatDate: (
    value: DateInput,
    options?: Intl.DateTimeFormatOptions,
  ) => string;
  formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
}

export interface I18nProviderProps {
  children: ReactNode;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function isLocale(value: unknown): value is Locale {
  return value === 'en' || value === 'ru' || value === 'kk';
}

function navigatorLocale(): Locale {
  if (typeof navigator === 'undefined') return 'en';
  const language = navigator.language?.trim().toLowerCase();
  const base = language?.split(/[-_]/)[0];
  return isLocale(base) ? base : 'en';
}

function initialLocale(): Locale {
  if (typeof window === 'undefined') return 'en';

  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (stored !== null) return isLocale(stored) ? stored : 'en';
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }

  return navigatorLocale();
}

function interpolate(
  template: string,
  params?: TranslationParams,
): string {
  if (!params) return template;

  return template.replace(/\{([^{}]+)\}/g, (placeholder, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name)
      ? String(params[name])
      : placeholder,
  );
}

export function I18nProvider({ children }: I18nProviderProps) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);

  const setLocale = useCallback((next: Locale) => {
    const normalized: Locale = isLocale(next) ? next : 'en';
    setLocaleState(normalized);

    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, normalized);
      }
    } catch {
      // The in-memory choice still works when persistence is unavailable.
    }

    if (typeof document !== 'undefined') {
      document.documentElement.lang = normalized;
    }
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams): string => {
      const template =
        catalogs[locale][key] ?? catalogs.en[key] ?? key;
      return interpolate(template, params);
    },
    [locale],
  );

  const formatNumber = useCallback(
    (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(locale, options).format(value),
    [locale],
  );

  const plural = useCallback(
    (
      key: PluralBaseKey,
      count: number,
      params?: TranslationParams,
    ): string => {
      const category = getPluralCategory(locale, count);
      const pluralKey = `${key}.${category}` as TranslationKey;
      return t(pluralKey, { ...params, count: formatNumber(count) });
    },
    [locale, t, formatNumber],
  );

  const formatDate = useCallback(
    (value: DateInput, options?: Intl.DateTimeFormatOptions) =>
      formatLocalizedDate(locale, value, options),
    [locale],
  );

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      setLocale,
      t,
      plural,
      formatDate,
      formatNumber,
    }),
    [locale, setLocale, t, plural, formatDate, formatNumber],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return context;
}
