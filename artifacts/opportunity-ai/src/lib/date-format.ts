import type { Locale } from './i18n-messages';

export type DateInput = Date | string | number;

const defaultDateOptions: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
};

const kazakhMonths = [
  'қаңтар', 'ақпан', 'наурыз', 'сәуір', 'мамыр', 'маусым',
  'шілде', 'тамыз', 'қыркүйек', 'қазан', 'қараша', 'желтоқсан',
] as const;

export function formatLocalizedDate(
  locale: Locale,
  value: DateInput,
  options: Intl.DateTimeFormatOptions = defaultDateOptions,
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === 'string' ? value : '';
  }
  const parts = new Intl.DateTimeFormat(locale, {
    ...options,
    calendar: 'gregory',
    timeZone: 'Asia/Almaty',
  }).formatToParts(date);
  const monthPart = parts.find(part => part.type === 'month')?.value;
  if (locale !== 'kk' || !monthPart || !/^M\d{1,2}$/.test(monthPart)) {
    return parts.map(part => part.value).join('');
  }

  // Some browsers expose Kazakh stand-alone months only as M01-style markers.
  const monthIndex = Number(monthPart.slice(1)) - 1;
  return parts.map(part => part.type === 'month' ? kazakhMonths[monthIndex]! : part.value).join('');
}
