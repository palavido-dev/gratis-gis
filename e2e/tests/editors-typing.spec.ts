// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Typing into the popup text editor and the field chip input, on /dev/editors-fixture (a local portal-web started
 * with GRATIS_UX_FIXTURE=1). Chromium runs this with the rest of the suite. Two more projects (desktop and iPhone
 * size WebKit) switch on with E2E_EDITORS_WEBKIT=1, so Safari's own editing behaviour gets checked on every pull
 * request. Playwright's WebKit is close to Safari, not the same thing.
 */
import { test, expect, type Page } from '@playwright/test';

const fixtureAvailable = !process.env.E2E_BASE_URL || process.env.E2E_UX_FIXTURE === '1';
test.skip(!fixtureAvailable, 'needs a local portal-web with GRATIS_UX_FIXTURE=1');

const open = async (page: Page, query: Record<string, string> = {}) => {
  const q = new URLSearchParams(query).toString();
  await page.goto('/dev/editors-fixture' + (q ? `?${q}` : ''));
  await expect(page.getByRole('textbox', { name: 'Popup text' })).toBeVisible();
};
const bodyBox = (page: Page) => page.getByRole('textbox', { name: 'Popup text' });
const titleBox = (page: Page) => page.getByRole('textbox', { name: 'Popup title' });
const stored = (page: Page, which: 'body' | 'title') => page.getByTestId(`${which}-value`);
const addField = async (page: Page, scope: 'body' | 'title', search: string) => {
  const section = page.locator('section').nth(scope === 'body' ? 0 : 1);
  await section.getByRole('button', { name: 'Add field' }).click();
  await page.getByRole('combobox', { name: 'Search fields' }).fill(search);
  await page.keyboard.press('Enter');
};

test('typed < and & are kept, stored escaped, and reopen as typed', async ({ page }) => {
  await open(page);
  await bodyBox(page).click();
  await page.keyboard.type('Depth <unknown> and <b>x</b> & Smith &amp; Sons');
  await expect(stored(page, 'body')).toHaveText('Depth &lt;unknown> and &lt;b>x&lt;/b> & Smith &amp;amp; Sons');
  const saved = (await stored(page, 'body').textContent()) ?? '';
  await open(page, { body: saved });
  await expect(bodyBox(page)).toHaveText('Depth <unknown> and <b>x</b> & Smith &amp; Sons');
  await expect(page.getByTestId('body-writes')).toHaveText('0');
});

test('old text with a bare & opens in the simple editor and is not rewritten', async ({ page }) => {
  await open(page, { body: 'Smith & Sons, AT&T' });
  await expect(bodyBox(page)).toHaveText('Smith & Sons, AT&T');
  await bodyBox(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect(stored(page, 'body')).toHaveText('Smith & Sons, AT&T!');
});

test('HTML the simple editor cannot show opens as HTML, untouched', async ({ page }) => {
  await page.goto('/dev/editors-fixture?body=' + encodeURIComponent('<ul><li>x</li></ul>'));
  await expect(page.getByRole('textbox', { name: 'Popup text' })).toHaveCount(0);
  await expect(page.locator('textarea')).toHaveValue('<ul><li>x</li></ul>');
  await expect(page.getByTestId('body-writes')).toHaveText('0');
});

test('Enter is one line break and Bold toggles', async ({ page }) => {
  await open(page);
  await bodyBox(page).click();
  await page.keyboard.type('Line one');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Line two');
  await expect(stored(page, 'body')).toHaveText('Line one<br>Line two');
  await expect(page.locator('[data-br]')).toHaveCount(1);
  await expect(page.locator('[data-br]')).toHaveAttribute('aria-label', 'Line break');
  await page.getByRole('button', { name: 'Bold', exact: true }).click();
  await page.keyboard.type('bold');
  await page.getByRole('button', { name: 'Bold', exact: true }).click();
  await page.keyboard.type(' plain');
  await expect(stored(page, 'body')).toHaveText('Line one<br>Line two<strong>bold</strong> plain');
});

test('a burst of typing undoes in one step', async ({ page }) => {
  await open(page);
  await bodyBox(page).click();
  await page.keyboard.type('Start ');
  await page.waitForTimeout(1200);
  await page.keyboard.type('abcdefghij');
  await expect(stored(page, 'body')).toHaveText('Start abcdefghij');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(stored(page, 'body')).toHaveText('Start');
});

test('a field goes in the middle of a word, in the text box and in the chip input', async ({ page }) => {
  await open(page);
  await bodyBox(page).click();
  await page.keyboard.type('Smithson');
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
  await addField(page, 'body', 'own');
  await expect(stored(page, 'body')).toHaveText('Smith{{owner}}son');

  await titleBox(page).click();
  await page.keyboard.type('Parcelof');
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowLeft');
  await addField(page, 'title', 'situs');
  await expect(stored(page, 'title')).toHaveText('Parcel{{situs}}of');
  const saved = (await stored(page, 'title').textContent()) ?? '';
  await open(page, { title: saved });
  await expect(titleBox(page).locator('[data-raw]')).toHaveCount(1);
  await expect(stored(page, 'title')).toHaveText(saved);
});

test('links: a typed address links the selected text, an empty selection adds the address, an edit changes it, a bad one is refused', async ({ page }) => {
  await open(page);
  await bodyBox(page).click();
  await page.keyboard.type('See the record now');
  // Select "record" (6 letters) and link it.
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft');
  for (let i = 0; i < 6; i++) await page.keyboard.press('Shift+ArrowLeft');
  await page.getByRole('button', { name: 'Link', exact: true }).click();
  const url = page.getByRole('textbox', { name: 'Web address (https://...)' });
  await url.fill('example.com/a');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(stored(page, 'body')).toHaveText('See the <a href="https://example.com/a">record</a> now');

  // A bad address is refused and nothing is written.
  await bodyBox(page).click();
  await page.keyboard.press('End');
  await page.getByRole('button', { name: 'Link', exact: true }).click();
  await url.fill('javascript:alert(1)');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText('Enter a web address that starts with http or https.')).toBeVisible();
  await expect(stored(page, 'body')).toHaveText('See the <a href="https://example.com/a">record</a> now');
  await page.getByRole('button', { name: 'Cancel' }).click();

  // Nothing selected: the address becomes the link text.
  await bodyBox(page).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' ');
  await page.getByRole('button', { name: 'Link', exact: true }).click();
  await url.fill('https://example.org/x');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(stored(page, 'body')).toContainText('<a href="https://example.org/x">https://example.org/x</a>');

  // Editing an existing link changes its address, and does not nest a second link.
  await bodyBox(page).locator('a', { hasText: 'record' }).click();
  await page.getByRole('button', { name: 'Link', exact: true }).click();
  await expect(url).toHaveValue('https://example.com/a');
  await url.fill('https://example.com/b');
  await page.getByRole('button', { name: 'Apply' }).click();
  const saved = (await stored(page, 'body').textContent()) ?? '';
  expect(saved).toContain('<a href="https://example.com/b">record</a>');
  expect(saved).not.toContain('example.com/a');
  expect((saved.match(/<a /g) ?? []).length).toBe(2);
});

test('links: one can wrap a field chip, and an address with & is kept and reopens unchanged', async ({ page }) => {
  await open(page);
  await bodyBox(page).click();
  await page.keyboard.type('Owner: ');
  await addField(page, 'body', 'own');
  await page.keyboard.type(' end');
  // Select the chip and the word after it, then link them.
  for (let i = 0; i < 6; i++) await page.keyboard.press('Shift+ArrowLeft');
  await page.getByRole('button', { name: 'Link', exact: true }).click();
  const url = page.getByRole('textbox', { name: 'Web address (https://...)' });
  await url.fill('https://example.com/find?a=1&b=2');
  await page.getByRole('button', { name: 'Apply' }).click();
  const saved = (await stored(page, 'body').textContent()) ?? '';
  // The field stays a {{field}} inside the link, and the address keeps its & (written as &amp; in the markup).
  expect(saved).toMatch(/<a href="https:\/\/example\.com\/find\?a=1&(amp;)?b=2">[^<]*\{\{[a-z_]+\}\}[^<]*<\/a>/);
  expect(saved).not.toContain('&amp;amp;');
  // Reopen from what was stored: same text, still a link, nothing rewritten.
  await open(page, { body: saved });
  await expect(bodyBox(page).locator('a')).toHaveAttribute('href', 'https://example.com/find?a=1&b=2');
  await expect(stored(page, 'body')).toHaveText(saved);
  await expect(page.getByTestId('body-writes')).toHaveText('0');
});

test('links: a field chip on its own can be linked, and the link reopens as stored', async ({ page }) => {
  await open(page);
  await bodyBox(page).click();
  await page.keyboard.type('Owner: ');
  await addField(page, 'body', 'own');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.getByRole('button', { name: 'Link', exact: true }).click();
  await page.getByRole('textbox', { name: 'Web address (https://...)' }).fill('example.com/o');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(stored(page, 'body')).toHaveText('Owner: <a href="https://example.com/o">{{owner}}</a>');
  const saved = (await stored(page, 'body').textContent()) ?? '';
  await open(page, { body: saved });
  await expect(bodyBox(page).locator('a')).toHaveAttribute('href', 'https://example.com/o');
  await expect(stored(page, 'body')).toHaveText(saved);
  await expect(page.getByTestId('body-writes')).toHaveText('0');
});

test('links: undoing a link made around a field chip is one step', async ({ page }) => {
  await open(page);
  await bodyBox(page).click();
  await page.keyboard.type('Owner: ');
  await addField(page, 'body', 'own');
  await page.keyboard.type(' end');
  const before = (await stored(page, 'body').textContent()) ?? '';
  for (let i = 0; i < 6; i++) await page.keyboard.press('Shift+ArrowLeft');
  await page.getByRole('button', { name: 'Link', exact: true }).click();
  await page.getByRole('textbox', { name: 'Web address (https://...)' }).fill('example.com/o');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(stored(page, 'body')).toContainText('<a href="https://example.com/o">');
  await bodyBox(page).click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(stored(page, 'body')).toHaveText(before);
});
