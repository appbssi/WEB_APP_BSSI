import { describe, expect, it, vi } from 'vitest';

let stored: Record<string, unknown> | null = null;
vi.mock('./firebase-admin', () => ({
  adminDb: () => ({
    collection: () => ({
      doc: () => ({ get: async () => ({ exists: !!stored, get: (f: string) => stored?.[f] }) }),
    }),
  }),
}));

const { hasPendingResetCode, RESET_MAX_ATTEMPTS } = await import('./password-reset');

describe('code en attente', () => {
  it.each([
    ['absent', null, false],
    ['valable', { expiresAt: Date.now() + 60_000, attempts: 0 }, true],
    ['expiré', { expiresAt: Date.now() - 1, attempts: 0 }, false],
    ['bloqué', { expiresAt: Date.now() + 60_000, attempts: RESET_MAX_ATTEMPTS }, false],
  ])('%s', async (_label, doc, expected) => {
    stored = doc;
    expect(await hasPendingResetCode('agent-1')).toBe(expected);
  });
});
