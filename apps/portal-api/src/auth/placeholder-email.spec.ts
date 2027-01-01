// SPDX-License-Identifier: AGPL-3.0-or-later
import { IsEmail, Matches, validateSync } from 'class-validator';

import { NOT_PLACEHOLDER_EMAIL, deliverableEmail, isPlaceholderEmail, placeholderEmail } from './placeholder-email.js';

class Typed {
  @IsEmail() @Matches(NOT_PLACEHOLDER_EMAIL, { message: 'email must be a real address' }) email!: string;
}
const problems = (email: string) => validateSync(Object.assign(new Typed(), { email })).length;

describe('placeholder email', () => {
  it('builds and recognises the placeholder, whatever the case or the number of @ signs', () => {
    expect(placeholderEmail('ana')).toBe('ana@local.gratisgis');
    expect(isPlaceholderEmail('ana@local.gratisgis')).toBe(true);
    expect(isPlaceholderEmail(' Ana@palavido.org@LOCAL.GratisGIS ')).toBe(true);
    expect(isPlaceholderEmail('ana@example.test')).toBe(false);
    expect(isPlaceholderEmail('ana@local.gratisgis.example.test')).toBe(false);
    expect(isPlaceholderEmail(null)).toBe(false);
    expect(isPlaceholderEmail(undefined)).toBe(false);
  });

  it('delivers to a real address only', () => {
    expect(deliverableEmail('ana@example.test')).toBe('ana@example.test');
    expect(deliverableEmail(' ana@example.test ')).toBe('ana@example.test');
    expect(deliverableEmail('ana@local.gratisgis')).toBeNull();
    expect(deliverableEmail('nope')).toBeNull();
    expect(deliverableEmail('')).toBeNull();
    expect(deliverableEmail(null)).toBeNull();
  });

  it('refuses the placeholder as a typed address and accepts real ones', () => {
    expect(problems('ana@local.gratisgis')).toBeGreaterThan(0);
    expect(problems('ANA@LOCAL.GRATISGIS')).toBeGreaterThan(0);
    expect(problems('ana@example.test')).toBe(0);
    expect(problems('ana@local.gratisgis.example.test')).toBe(0);
  });
});
