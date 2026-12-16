// SPDX-License-Identifier: AGPL-3.0-or-later
import { renderMarkdown } from './markdown';

describe('renderMarkdown images and links', () => {
  it('renders a help figure as an image element', () => {
    const html = renderMarkdown(
      '![New item wizard](/help/getting-started/creating-your-first-map-new-item.png)\n',
    );
    expect(html).toBe(
      '<p><img src="/help/getting-started/creating-your-first-map-new-item.png" alt="New item wizard"></p>',
    );
  });

  it('renders a link without escaping the anchor', () => {
    const html = renderMarkdown('See [the map](/help/items/map).\n');
    expect(html).toBe(
      '<p>See <a href="/help/items/map">the map</a>.</p>',
    );
  });

  it('keeps bold inside a link and code beside an image', () => {
    const html = renderMarkdown(
      'Use [`lat`](/help/uploading-csv) or ![pin](/help/getting-started/uploading-csv-import.png).\n',
    );
    expect(html).toContain('<a href="/help/uploading-csv"><code>lat</code></a>');
    expect(html).toContain(
      '<img src="/help/getting-started/uploading-csv-import.png" alt="pin">',
    );
    expect(html).not.toContain('&lt;img');
  });

  it('drops a javascript URL', () => {
    const html = renderMarkdown('[click](javascript:alert(1))\n');
    expect(html).toContain('href="#"');
  });
});

describe('renderMarkdown HTML comments', () => {
  it('passes a plain one-line comment through', () => {
    expect(renderMarkdown('<!-- note for editors -->\n')).toBe('<!-- note for editors -->');
  });

  it('does not pass through a line that hides markup behind a comment', () => {
    const html = renderMarkdown('<!-- a --!><img src=x onerror=alert(1)> -->\n');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
});
