// SPDX-License-Identifier: AGPL-3.0-or-later
import { Injectable } from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service.js';
import type { AiProviderId } from './providers.js';

export interface AiAssistantSettings {
  /** The org admin has turned the tool-backed assistant on. */
  chatEnabled: boolean;
  /** The admin's answer to "this model can call tools", or null for the default. */
  toolsSupported: boolean | null;
  /** Context window in tokens, or null for the default. */
  contextTokens: number | null;
  /** The org's own daily AI call caps, or null for none of its own. */
  orgDailyCalls: number | null;
  userDailyCalls: number | null;
}

export const DEFAULT_CONTEXT_TOKENS = 8192;
const MIN_CONTEXT_TOKENS = 2048;
const MAX_CONTEXT_TOKENS = 2_000_000;

export const DEFAULT_ASSISTANT_SETTINGS: AiAssistantSettings = {
  chatEnabled: false,
  toolsSupported: null,
  contextTokens: null,
  orgDailyCalls: null,
  userDailyCalls: null,
};

/** Whether the saved model can be given tools. Local models are off until the admin says otherwise. */
export function toolsAvailable(provider: AiProviderId, s: AiAssistantSettings): boolean {
  return s.toolsSupported ?? provider !== 'openai-compatible';
}

/**
 * How much tool text one assistant turn may carry, in characters. A
 * vendor model gets the full budget. A local model gets a share of its
 * own context window (about four characters a token), so the turn fits.
 */
export function turnBudgets(
  provider: AiProviderId,
  s: AiAssistantSettings,
): { perResultChars: number; perTurnChars: number } {
  const full = { perResultChars: 16_000, perTurnChars: 60_000 };
  if (provider !== 'openai-compatible') return full;
  const tokens = s.contextTokens ?? DEFAULT_CONTEXT_TOKENS;
  return {
    perResultChars: Math.min(full.perResultChars, Math.max(2_000, Math.floor(tokens * 4 * 0.15))),
    perTurnChars: Math.min(full.perTurnChars, Math.max(6_000, Math.floor(tokens * 4 * 0.4))),
  };
}

/**
 * Characters of earlier conversation a chat turn may carry. A local
 * model's window is shared with tool text and the answer, so history
 * gets about 30 percent of it. Hosted providers take the full 24 KB.
 */
export function historyBudgetChars(provider: AiProviderId, s: AiAssistantSettings): number {
  if (provider !== 'openai-compatible') return Number.POSITIVE_INFINITY;
  return Math.max(2_000, Math.floor((s.contextTokens ?? DEFAULT_CONTEXT_TOKENS) * 4 * 0.3));
}

const MAX_DAILY_CALLS = 1_000_000;

export function clampDailyCalls(n: number): number {
  return Math.min(MAX_DAILY_CALLS, Math.max(1, Math.floor(n)));
}

/**
 * The cap that applies: the org's own, held under the server's value
 * when the server sets one. 0 means unlimited on the server side.
 */
export function effectiveCap(env: number, own: number | null): number {
  if (own === null) return env;
  return env > 0 ? Math.min(env, own) : own;
}

export function clampContextTokens(n: number): number {
  return Math.min(MAX_CONTEXT_TOKENS, Math.max(MIN_CONTEXT_TOKENS, Math.floor(n)));
}

/** Per-org assistant switches. Row-level security scopes every read to the caller's org. */
@Injectable()
export class AiSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async get(orgId: string): Promise<AiAssistantSettings> {
    const row = await this.prisma.orgAiSettings.findFirst({ where: { orgId } });
    if (!row) return { ...DEFAULT_ASSISTANT_SETTINGS };
    return {
      chatEnabled: row.chatEnabled,
      toolsSupported: row.toolsSupported,
      contextTokens: row.contextTokens,
      orgDailyCalls: row.orgDailyCalls,
      userDailyCalls: row.userDailyCalls,
    };
  }

  async save(
    orgId: string,
    userId: string,
    patch: Partial<AiAssistantSettings>,
  ): Promise<AiAssistantSettings> {
    const current = await this.get(orgId);
    const next: AiAssistantSettings = {
      chatEnabled: patch.chatEnabled ?? current.chatEnabled,
      toolsSupported: patch.toolsSupported !== undefined ? patch.toolsSupported : current.toolsSupported,
      contextTokens:
        patch.contextTokens !== undefined
          ? patch.contextTokens === null
            ? null
            : clampContextTokens(patch.contextTokens)
          : current.contextTokens,
      orgDailyCalls:
        patch.orgDailyCalls !== undefined
          ? patch.orgDailyCalls === null
            ? null
            : clampDailyCalls(patch.orgDailyCalls)
          : current.orgDailyCalls,
      userDailyCalls:
        patch.userDailyCalls !== undefined
          ? patch.userDailyCalls === null
            ? null
            : clampDailyCalls(patch.userDailyCalls)
          : current.userDailyCalls,
    };
    await this.prisma.orgAiSettings.upsert({
      where: { orgId },
      create: { orgId, ...next, updatedBy: userId },
      update: { ...next, updatedBy: userId },
    });
    return next;
  }
}
