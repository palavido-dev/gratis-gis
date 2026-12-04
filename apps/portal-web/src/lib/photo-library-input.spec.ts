// SPDX-License-Identifier: AGPL-3.0-or-later
// Guards the photo pickers against a quiet regression: an
// <input type="file" capture> opens ONLY the camera on iOS Safari and
// Android Chrome, so a form whose photo question has just that input
// cannot take a photo that already exists on the phone. (Survey123
// shipped that gap in 2026 and users went back to paper.) Every photo
// question must also carry an image input WITHOUT `capture`.
//
// jest here runs on node with no DOM (see jest.config.cjs), so this
// reads the component source rather than rendering it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..');

function imageInputs(file: string): string[] {
  const src = readFileSync(join(root, file), 'utf8');
  return src.match(/<input\b[^>]*?accept="image\/\*"[^>]*?>/gs) ?? [];
}

describe.each([
  'components/form-runtime.tsx',
  'app/items/[id]/field/field-attachments.tsx',
])('%s photo input', (file) => {
  it('offers the camera', () => {
    const inputs = imageInputs(file);
    expect(inputs.some((i) => /capture=/.test(i))).toBe(true);
  });

  it('also offers the photo library, with no capture attribute', () => {
    const inputs = imageInputs(file);
    // A literal capture="environment" forces the camera; the shared
    // runtime input takes it from PHOTO_SOURCES instead.
    expect(inputs.some((i) => !/capture="/.test(i))).toBe(true);
  });
});

it('form-runtime lists a library source that does not capture', () => {
  const src = readFileSync(join(root, 'components/form-runtime.tsx'), 'utf8');
  expect(src).toMatch(/id: 'library', capture: false/);
});
