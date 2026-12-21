import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Base et Firebase Auth simulées : aucun accès au vrai projet pendant les tests
const credentials = new Map<string, string>();
const failures = new Map<string, number>();
const revoked: string[] = [];
let revokeError: (Error & { code?: string }) | null = null;

// Fausse collection « _staff_credentials » : le vrai module staff-credentials est testé
const staffDocs = new Map<string, Record<string, unknown>>();
const staffSnap = (id: string) => ({
  exists: staffDocs.has(id),
  get: (field: string) => staffDocs.get(id)?.[field],
});
const fakeDb = {
  collection: (name: string) => ({
    doc: (id: string) => ({ id: `${name}/${id}`, get: async () => staffSnap(`${name}/${id}`) }),
  }),
  runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      get: async (ref: { id: string }) => staffSnap(ref.id),
      set: (ref: { id: string }, data: Record<string, unknown>) => void staffDocs.set(ref.id, data),
    }),
};

vi.mock('@/lib/server/firebase-admin', () => ({
  isAdminConfigured: () => true,
  adminAuth: () => ({
    createCustomToken: async (uid: string) => `token-for-${uid}`,
    revokeRefreshTokens: async (uid: string) => {
      if (revokeError) throw revokeError;
      revoked.push(uid);
    },
  }),
  adminDb: () => fakeDb,
}));

// Journal des connexions simulé : les tentatives sont relevées sans base ni e-mail
const loginEvents: Array<{ outcome: string; method: string; reason?: string }> = [];
vi.mock('@/lib/server/login-events', () => ({
  trackLogin: (_req: unknown, e: { outcome: string; method: string; reason?: string }) =>
    void loginEvents.push({ outcome: e.outcome, method: e.method, reason: e.reason }),
}));

vi.mock('@/lib/server/idc-auth', () => ({
  resolveIdc: async (raw: string) => {
    const idc = raw.trim().toUpperCase();
    if (idc === 'ADM001') return { role: 'admin', idc, agentId: null, restricted: false };
    if (idc === 'SEC001') return { role: 'secretariat', idc, agentId: null, restricted: false };
    if (idc === 'MAT-001') return { role: 'observer', idc, agentId: 'agent-1', restricted: false };
    return null;
  },
  isRateLimited: async (key: string) => (failures.get(key) ?? 0) >= 10,
  recordFailure: async (key: string) => void failures.set(key, (failures.get(key) ?? 0) + 1),
  clearFailures: async (key: string) => void failures.delete(key),
  getAgentPasswordHash: async (id: string) => credentials.get(id) ?? null,
}));

let codePending = false;
vi.mock('@/lib/server/password-reset', () => ({ hasPendingResetCode: async () => codePending }));

const { hashPassword } = await import('@/lib/server/agent-password');
const { POST } = await import('./route');

const setAgentPassword = async (password: string) =>
  void credentials.set('agent-1', await hashPassword(password));

async function login(body: Record<string, unknown>) {
  const req = new Request('http://localhost/api/auth/idc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const res = await POST(req as unknown as Parameters<typeof POST>[0]);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('connexion IDC + mot de passe', () => {
  beforeEach(() => {
    credentials.clear();
    failures.clear();
    loginEvents.length = 0;
  });

  it('un IDC inconnu est refusé', async () => {
    expect((await login({ idc: 'INCONNU' })).status).toBe(401);
  });

  it("sans mot de passe, l'agent doit passer par le code d'un administrateur", async () => {
    codePending = false;
    expect((await login({ idc: 'MAT-001' })).body).toEqual({ step: 'activate', codePending: false });
    codePending = true;
    expect((await login({ idc: 'MAT-001' })).body).toEqual({ step: 'activate', codePending: true });
    codePending = false;
  });

  it("connaître le matricule d'un collègue ne permet pas de créer son mot de passe", async () => {
    const r = await login({ idc: 'MAT-001', newPassword: 'Pirate999', password: 'Pirate999' });
    expect(r.body).toEqual({ step: 'activate', codePending: false });
    expect(credentials.size).toBe(0);
  });

  it('connexion avec IDC + mot de passe', async () => {
    await setAgentPassword('Secret123');
    expect((await login({ idc: 'MAT-001' })).body).toEqual({ step: 'password' });

    const wrong = await login({ idc: 'MAT-001', password: 'Mauvais99' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.token).toBeUndefined();

    const ok = await login({ idc: 'MAT-001', password: 'Secret123' });
    expect(ok.body.token).toBeTruthy();
  });

  it("ne remplace pas un mot de passe existant", async () => {
    await setAgentPassword('Secret123');
    const again = await login({ idc: 'MAT-001', newPassword: 'Pirate999' });
    expect(again.body).toEqual({ step: 'password' });
    expect((await login({ idc: 'MAT-001', password: 'Pirate999' })).status).toBe(401);
  });

  it('bloque le compte après 10 mauvais mots de passe', async () => {
    await setAgentPassword('Secret123');
    for (let i = 0; i < 10; i++) await login({ idc: 'MAT-001', password: `Faux${i}xxxx` });
    expect((await login({ idc: 'MAT-001', password: 'Secret123' })).status).toBe(429);
  });
});

describe('journal des connexions', () => {
  beforeEach(() => {
    credentials.clear();
    failures.clear();
    loginEvents.length = 0;
  });

  it('enregistre un IDC inconnu comme échec', async () => {
    await login({ idc: 'INCONNU' });
    expect(loginEvents).toEqual([{ outcome: 'failure', method: 'idc', reason: 'idc_inconnu' }]);
  });

  it("enregistre l'échec puis la réussite d'un agent", async () => {
    await setAgentPassword('Secret123');
    await login({ idc: 'MAT-001', password: 'Mauvais99' });
    await login({ idc: 'MAT-001', password: 'Secret123' });
    expect(loginEvents.map((e) => `${e.outcome}:${e.method}`)).toEqual([
      'failure:password',
      'success:password',
    ]);
  });

  it("n'enregistre rien quand l'agent doit seulement saisir son mot de passe", async () => {
    await login({ idc: 'MAT-001' });
    expect(loginEvents).toEqual([]);
  });
});

describe('administrateurs et secrétariat', () => {
  const CODE = 'code-activation-1';
  const PASSWORD = 'MotDePasse-2026';
  const activate = (extra: Record<string, unknown> = {}) =>
    login({ idc: 'ADM001', newPassword: PASSWORD, activationCode: CODE, ...extra });

  beforeEach(() => {
    process.env.STAFF_ACTIVATION_CODE = CODE;
    staffDocs.clear();
    failures.clear();
    revoked.length = 0;
    revokeError = null;
    loginEvents.length = 0;
  });
  afterEach(() => {
    delete process.env.STAFF_ACTIVATION_CODE;
  });

  it.each(['ADM001', 'SEC001'])("l'IDC seul n'ouvre plus de session (%s)", async (idc) => {
    expect((await login({ idc })).body).toEqual({ step: 'create_password', staff: true });
    await activate({ idc });
    expect((await login({ idc })).body).toEqual({ step: 'password', staff: true });
  });

  it("sans le bon code d'activation, personne ne peut créer le mot de passe", async () => {
    for (const activationCode of [undefined, '', 'mauvais-code-1']) {
      const r = await activate({ activationCode });
      expect(r.status).toBe(401);
      expect(r.body.token).toBeUndefined();
    }
    expect(staffDocs.size).toBe(0);
    expect(loginEvents[0]).toEqual({
      outcome: 'failure', method: 'create_password', reason: 'code_activation_incorrect',
    });
  });

  it.each(['', 'court'])('code absent ou trop court dans la configuration (« %s ») : création refusée', async (code) => {
    process.env.STAFF_ACTIVATION_CODE = code;
    const r = await activate({ activationCode: code });
    expect(r.status).toBe(503);
    expect(r.body.token).toBeUndefined();
    expect(staffDocs.size).toBe(0);
  });

  it('exige 12 caractères', async () => {
    const r = await activate({ newPassword: 'Secret123' });
    expect(r.status).toBe(400);
    expect(staffDocs.size).toBe(0);
  });

  it('activation, puis connexion par IDC + mot de passe', async () => {
    expect((await activate()).body.token).toBe('token-for-idc_ADM001');
    expect((await login({ idc: 'ADM001', password: 'Mauvais-2026' })).status).toBe(401);
    expect((await login({ idc: 'adm001', password: PASSWORD })).body.token).toBe('token-for-idc_ADM001');
    expect(loginEvents.map((e) => `${e.outcome}:${e.method}`)).toEqual([
      'success:create_password',
      'failure:password',
      'success:password',
    ]);
    // Ni le mot de passe ni l'IDC en clair dans la base
    expect(JSON.stringify([...staffDocs])).not.toMatch(/MotDePasse|ADM001|code-activation/);
  });

  it("ferme les sessions ouvertes avant l'activation", async () => {
    await activate();
    expect(revoked).toEqual(['idc_ADM001']);
  });

  it("un compte jamais connecté peut s'activer", async () => {
    revokeError = Object.assign(new Error('absent'), { code: 'auth/user-not-found' });
    expect((await activate()).body.token).toBeTruthy();
  });

  it("n'enregistre rien si les anciennes sessions n'ont pas pu être fermées", async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    revokeError = new Error('panne');
    expect((await activate()).status).toBe(503);
    expect(staffDocs.size).toBe(0);
    log.mockRestore();
  });

  it('le même code ne remplace pas un mot de passe existant ; un nouveau code le peut', async () => {
    await activate();
    const replay = await activate({ newPassword: 'Pirate-2026-xx' });
    expect(replay.status).toBe(409);
    expect((await login({ idc: 'ADM001', password: PASSWORD })).body.token).toBeTruthy();

    process.env.STAFF_ACTIVATION_CODE = 'code-activation-2';
    const reset = await activate({ newPassword: 'Nouveau-2026-xx', activationCode: 'code-activation-2' });
    expect(reset.body.token).toBeTruthy();
    expect((await login({ idc: 'ADM001', password: PASSWORD })).status).toBe(401);
    expect((await login({ idc: 'ADM001', password: 'Nouveau-2026-xx' })).body.token).toBeTruthy();
  });

  it('bloque le compte après 10 échecs, même depuis une autre adresse', async () => {
    await activate();
    for (let i = 0; i < 10; i++) {
      await login({ idc: 'ADM001', password: `Faux-${i}` });
      failures.delete('unknown'); // nouvelle adresse IP à chaque essai
    }
    expect((await login({ idc: 'ADM001', password: PASSWORD })).status).toBe(429);
  });
});
