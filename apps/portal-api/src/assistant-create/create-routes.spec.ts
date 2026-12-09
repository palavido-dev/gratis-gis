// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every handler an assistant's create credential can reach is listed here.
// Adding @McpCreatable() anywhere is a security decision: this test fails
// until the new handler is added below on purpose and reviewed.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { MCP_CAPABILITY_KEY, MCP_READABLE_KEY } from '../auth/mcp-decorators.js';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { AssistantCreateController } from './assistant-create.controller.js';

/** controller file (relative to src) -> handler method names that carry @McpCreatable(). */
const EXPECTED: Record<string, string[]> = {
  'assistant-create/assistant-create.controller.ts': ['osmLayer', 'geojsonLayer', 'queryLayer'],
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

describe('create door route list', () => {
  const root = join(__dirname, '..');

  it('carries @McpCreatable() on exactly the expected handlers, in the expected files', () => {
    const found: Record<string, string[]> = {};
    for (const file of sources(root)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      if (file.endsWith(join('auth', 'mcp-decorators.ts'))) continue;
      const names: string[] = [];
      // Only a real decorator line counts, not a mention in a comment.
      lines.forEach((line, i) => {
        if (line.trim() !== '@McpCreatable()') return;
        for (let j = i + 1; j < lines.length; j += 1) {
          const m = /^\s+(?:async\s+)?([A-Za-z0-9_]+)\(/.exec(lines[j]!);
          if (m) {
            names.push(m[1]!);
            break;
          }
        }
      });
      if (names.length === 0) continue;
      found[file.slice(root.length + 1)] = names;
    }
    expect(found).toEqual(EXPECTED);
  });

  it('marks each of them as create, never public and never also a read route', () => {
    const proto = AssistantCreateController.prototype as unknown as Record<string, unknown>;
    for (const name of EXPECTED['assistant-create/assistant-create.controller.ts']!) {
      const handler = proto[name] as object;
      expect(Reflect.getMetadata(MCP_CAPABILITY_KEY, handler)).toBe('create');
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(MCP_READABLE_KEY, handler)).toBeUndefined();
    }
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, AssistantCreateController)).toBeUndefined();
  });
});
