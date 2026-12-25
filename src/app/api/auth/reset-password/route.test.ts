import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];

vi.mock('@/lib/server/firebase-admin', () => ({
  isAdminConfigured: () => true,
  adminAuth: () => ({ verifyIdToken: async (token: string) => ({ role: token }) }),
}));
vi.mock('@/lib/server/idc-auth', () => ({
  resetAgentPassword: async (id: string) => void calls.push(`reset:${id}`),
}));
vi.mock('@/lib/server/password-reset', () => ({
  getAgentResetInfo: async (id: string) => (id === 'agent-1' ? { agentId: id, contact: '' } : null),
  createResetRequest: async (info: { agentId: string }) => {
    calls.push(`code:${info.agentId}`);
    return '123456';
  },
}));

const { POST } = await import('./route');

async function call(role: string | null, agentId = 'agent-1') {
  const res = await POST(
    new Request('http://localhost/api/auth/reset-password', {
      method: 'POST',
      headers: role ? { Authorization: `Bearer ${role}` } : {},
      body: JSON.stringify({ agentId }),
    }) as unknown as Parameters<typeof POST>[0]
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("code de connexion créé par l'administrateur", () => {
  beforeEach(() => void (calls.length = 0));

  it("renvoie le code et annule l'ancien mot de passe, même sans contact sur la fiche", async () => {
    expect(await call('admin')).toEqual({ status: 200, body: { code: '123456' } });
    expect(calls).toEqual(['code:agent-1', 'reset:agent-1']);
  });

  it.each([[null, 401], ['observer', 403], ['secretariat', 403]])('refuse %s', async (role, status) => {
    const r = await call(role as string | null);
    expect(r.status).toBe(status);
    expect(r.body.code).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('refuse un agent inconnu', async () => {
    expect((await call('admin', 'absent')).status).toBe(404);
    expect(calls).toEqual([]);
  });
});
