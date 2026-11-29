import assert from 'node:assert/strict';
import test from 'node:test';
import { commitTagValues, tagDraftToValues } from './tag-values.ts';

test('a trailing comma remains an in-progress empty array item', () => {
  assert.deepEqual(tagDraftToValues('Python,'), ['Python', '']);
  assert.deepEqual(tagDraftToValues('Python, ru'), ['Python', ' ru']);
});

test('commit trims items and removes only empty entries', () => {
  assert.deepEqual(commitTagValues([' Python ', '', '  field work  ', '   ']), ['Python', 'field work']);
  assert.deepEqual(commitTagValues(['']), []);
});

test('committed values stay arrays at the form boundary', () => {
  const values = commitTagValues(tagDraftToValues('climate science, public health,'));
  assert.deepEqual(values, ['climate science', 'public health']);
  assert.ok(Array.isArray(values));
});
