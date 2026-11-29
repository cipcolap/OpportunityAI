export const PLURAL_CATEGORIES = Object.freeze([
  'one',
  'few',
  'many',
  'other',
]);

function englishRule(count) {
  return count === 1 ? 'one' : 'other';
}

function russianRule(count) {
  if (!Number.isInteger(count)) return 'many';

  const lastDigit = count % 10;
  const lastTwoDigits = count % 100;
  if (lastDigit === 1 && lastTwoDigits !== 11) return 'one';
  if (
    lastDigit >= 2 &&
    lastDigit <= 4 &&
    (lastTwoDigits < 12 || lastTwoDigits > 14)
  ) {
    return 'few';
  }
  return 'many';
}

function kazakhRule(count) {
  return count === 1 ? 'one' : 'many';
}

const rules = {
  en: englishRule,
  ru: russianRule,
  kk: kazakhRule,
};

/**
 * Returns the cardinal plural category for a whole-number UI count.
 * Negative counts use their absolute value; non-finite counts use "other".
 */
export function getPluralCategory(locale, count) {
  if (!Number.isFinite(count)) return 'other';
  const normalized = Math.abs(count);
  const rule = rules[locale];
  return rule ? rule(normalized) : 'other';
}

/** Selects a supplied form, falling back to "other". */
export function selectPluralForm(category, forms) {
  if (forms && Object.prototype.hasOwnProperty.call(forms, category)) {
    return forms[category];
  }
  return forms?.other;
}
