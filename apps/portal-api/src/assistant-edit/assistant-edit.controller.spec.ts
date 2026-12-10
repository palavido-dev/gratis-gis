// SPDX-License-Identifier: AGPL-3.0-or-later
import { MCP_CAPABILITY_KEY, MCP_READABLE_KEY } from '../auth/mcp-decorators.js';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { AssistantEditController } from './assistant-edit.controller.js';

describe('assistant edit portal routes', () => {
  it('are for signed-in people only: no assistant credential, no public access', () => {
    const proto = AssistantEditController.prototype as unknown as Record<string, unknown>;
    const names = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor' && n !== 'record' && n !== 'audited');
    expect(names.sort()).toEqual(['approve', 'cancel', 'get', 'list', 'undo']);
    for (const name of names) {
      const handler = proto[name] as object;
      expect(Reflect.getMetadata(MCP_CAPABILITY_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(MCP_READABLE_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    }
  });
});
