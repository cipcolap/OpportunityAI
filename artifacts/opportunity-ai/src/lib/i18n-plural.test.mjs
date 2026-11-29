import assert from 'node:assert/strict';
import test from 'node:test';

import { getPluralCategory, selectPluralForm } from './i18n-plural.mjs';

test('English uses one only for exactly one', () => {
  const cases = [
    [0, 'other'],
    [1, 'one'],
    [2, 'other'],
    [11, 'other'],
    [21, 'other'],
    [-1, 'one'],
    [1.5, 'other'],
  ];

  for (const [count, expected] of cases) {
    assert.equal(getPluralCategory('en', count), expected, `English count ${count}`);
  }
});

test('Russian distinguishes one, few, and many, including 11–14 exceptions', () => {
  const cases = [
    [0, 'many'],
    [1, 'one'],
    [2, 'few'],
    [4, 'few'],
    [5, 'many'],
    [11, 'many'],
    [12, 'many'],
    [14, 'many'],
    [21, 'one'],
    [22, 'few'],
    [24, 'few'],
    [25, 'many'],
    [101, 'one'],
    [111, 'many'],
    [112, 'many'],
    [-2, 'few'],
    [1.5, 'many'],
  ];

  for (const [count, expected] of cases) {
    assert.equal(getPluralCategory('ru', count), expected, `Russian count ${count}`);
  }
});

test('Kazakh uses one for exactly one and many for every other finite count', () => {
  const cases = [
    [0, 'many'],
    [1, 'one'],
    [2, 'many'],
    [5, 'many'],
    [11, 'many'],
    [21, 'many'],
    [-1, 'one'],
    [1.5, 'many'],
  ];

  for (const [count, expected] of cases) {
    assert.equal(getPluralCategory('kk', count), expected, `Kazakh count ${count}`);
  }
});

test('unsupported locales and non-finite counts safely use other', () => {
  assert.equal(getPluralCategory('fr', 1), 'other');
  assert.equal(getPluralCategory('en', Number.NaN), 'other');
  assert.equal(getPluralCategory('ru', Number.POSITIVE_INFINITY), 'other');
});

test('plural form selection uses an exact form before the other fallback', () => {
  const forms = { one: 'single', few: 'a few', other: 'fallback' };
  assert.equal(selectPluralForm('few', forms), 'a few');
  assert.equal(selectPluralForm('many', forms), 'fallback');
  assert.equal(selectPluralForm('one', undefined), undefined);
});
