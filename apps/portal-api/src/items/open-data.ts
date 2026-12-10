// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

interface OpenInput {
  access?: string | undefined;
  license?: string | null | undefined;
  openData?: boolean | undefined;
}
interface OpenItem {
  type: string;
  access: string;
  license: string | null;
  openData: boolean;
}

/**
 * The open data flag an item will have after an update.
 *
 * Only a public data layer with a license can be published as open
 * data (plan/open-data-pages-plan.md). Turning it on without those is
 * refused. The flag is cleared quietly when access leaves public, so an
 * unshared layer can never stay listed.
 */
export function resolveOpenData(input: OpenInput, item: OpenItem): boolean {
  const next = input.openData ?? item.openData;
  if (!next) return false;
  const access = input.access ?? item.access;
  if (access !== 'public') {
    if (input.openData === true) {
      throw new BadRequestException(
        'Open data needs the layer to be shared with everyone (public).',
      );
    }
    return false;
  }
  if (item.type !== 'data_layer') {
    throw new BadRequestException('Only data layers can be published as open data.');
  }
  const license = input.license !== undefined ? input.license : item.license;
  if (!license || license.trim() === '') {
    throw new BadRequestException('Choose a license before publishing as open data.');
  }
  return true;
}
