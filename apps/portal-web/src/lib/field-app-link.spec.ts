// SPDX-License-Identifier: AGPL-3.0-or-later
import { collectionAppLink, collectionWebLink, isCollectionId } from './field-app-link';

const ID = '3f2b8c1e-9d4a-4e6b-8a1c-0f5d7e2b9a34';

describe('field app link', () => {
  it('builds the web link without a doubled slash', () => {
    expect(collectionWebLink('https://maps.example.org/', ID)).toBe(
      `https://maps.example.org/open-in-app/${ID}`,
    );
  });

  it('builds the app link with the portal origin and collection id', () => {
    expect(collectionAppLink('https://maps.example.org', ID)).toBe(
      `gratisgis://open?portal=https%3A%2F%2Fmaps.example.org&collection=${ID}`,
    );
  });

  it('drops any path on the portal address', () => {
    expect(collectionAppLink('https://maps.example.org/some/path', ID)).toContain(
      'portal=https%3A%2F%2Fmaps.example.org&',
    );
  });

  it('offers no app link for a plain http portal', () => {
    expect(collectionAppLink('http://192.168.1.5:3000', ID)).toBeNull();
  });

  it('offers no app link for something that is not a collection id', () => {
    expect(isCollectionId('../etc')).toBe(false);
    expect(collectionAppLink('https://maps.example.org', '../etc')).toBeNull();
  });
});
