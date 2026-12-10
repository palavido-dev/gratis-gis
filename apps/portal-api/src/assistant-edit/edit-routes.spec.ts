// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every handler an assistant's edit credential can reach is listed here.
// Adding @McpEditable() anywhere is a security decision: this test fails
// until the new handler is added below on purpose and reviewed. An edit
// credential may only PLAN. Nothing that approves, applies, cancels or
// undoes an edit may ever carry the marker.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { MCP_CAPABILITY_KEY, MCP_READABLE_KEY } from '../auth/mcp-decorators.js';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { AssistantEditDoorController } from './assistant-edit-door.controller.js';
import { AssistantEditController } from './assistant-edit.controller.js';

const EXPECTED: Record<string, string[]> = {
  'assistant-edit/assistant-edit-door.controller.ts': ['plan', 'status'],
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) out.push(p);
  }
  return out;
}

describe('edit door route list', () => {
  const root = join(__dirname, '..');

  it('carries @McpEditable() on exactly the expected handlers, in the expected files', () => {
    const found: Record<string, string[]> = {};
    for (const file of sources(root)) {
      if (file.endsWith(join('auth', 'mcp-decorators.ts'))) continue;
      const lines = readFileSync(file, 'utf8').split('\n');
      const names: string[] = [];
      lines.forEach((line, i) => {
        if (line.trim() !== '@McpEditable()') return;
        for (let j = i + 1; j < lines.length; j += 1) {
          const m = /^\s+(?:async\s+)?([A-Za-z0-9_]+)\(/.exec(lines[j]!);
          if (m) {
            names.push(m[1]!);
            break;
          }
        }
      });
      if (names.length > 0) found[file.slice(root.length + 1)] = names;
    }
    expect(found).toEqual(EXPECTED);
  });

  it('marks each of them as edit, never public and never also a read route', () => {
    const proto = AssistantEditDoorController.prototype as unknown as Record<string, unknown>;
    for (const name of EXPECTED['assistant-edit/assistant-edit-door.controller.ts']!) {
      const handler = proto[name] as object;
      expect(Reflect.getMetadata(MCP_CAPABILITY_KEY, handler)).toBe('edit');
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(MCP_READABLE_KEY, handler)).toBeUndefined();
    }
  });

  it('keeps the portal approve, cancel and undo routes out of reach of any assistant credential', () => {
    const proto = AssistantEditController.prototype as unknown as Record<string, unknown>;
    for (const name of ['list', 'get', 'approve', 'cancel', 'undo']) {
      expect(Reflect.getMetadata(MCP_CAPABILITY_KEY, proto[name] as object)).toBeUndefined();
    }
  });
});
