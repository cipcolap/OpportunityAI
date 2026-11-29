import assert from 'node:assert/strict';
import test from 'node:test';

import { clerkLocalizations } from './clerk-localizations.ts';

test('Clerk authentication resources cover every supported locale', () => {
  assert.deepEqual(Object.keys(clerkLocalizations).sort(), ['en', 'kk', 'ru']);
  for (const [locale, resource] of Object.entries(clerkLocalizations)) {
    assert.ok(resource.locale.startsWith(`${locale}-`), `${locale} locale`);
    assert.ok(resource.formFieldLabel__emailAddress.trim());
    assert.ok(resource.formFieldLabel__password.trim());
    assert.ok(resource.formButtonPrimary.trim());
    assert.ok(resource.signIn.start.title.trim());
    assert.ok(resource.signIn.start.actionLink.trim());
    assert.ok(resource.signIn.password.title.trim());
    assert.ok(resource.signUp.start.title.trim());
    assert.ok(resource.signUp.continue.title.trim());
    assert.ok(resource.unstable__errors.form_password_or_identifier_incorrect.trim());
  }
});

test('Clerk translations stay distinct across locales', () => {
  const titles = Object.values(clerkLocalizations).map(resource => resource.signIn.start.title);
  assert.equal(new Set(titles).size, 3);
  const continueLabels = Object.values(clerkLocalizations).map(resource => resource.formButtonPrimary);
  assert.equal(new Set(continueLabels).size, 3);
});
