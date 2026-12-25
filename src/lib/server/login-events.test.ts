import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/server/firebase-admin', () => ({ adminDb: () => ({}) }));

const { describeDevice, maskIdc, loginContext } = await import('./login-events');
const { buildLoginAlert } = await import('./login-alert');

describe("résumé de l'appareil", () => {
  it('reconnaît un téléphone Android avec Chrome', () => {
    const d = describeDevice(
      'Mozilla/5.0 (Linux; Android 14; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36'
    );
    expect(d.label).toBe('Android 14, Chrome (mobile)');
  });

  it('reconnaît un iPhone avec Safari', () => {
    const d = describeDevice(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'
    );
    expect(d.label).toBe('iOS 17, Safari (mobile)');
  });

  it('reconnaît un ordinateur Windows avec Edge', () => {
    const d = describeDevice(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0'
    );
    expect(d.label).toBe('Windows, Edge (ordinateur)');
  });

  it("signale un programme qui n'est pas un navigateur", () => {
    expect(describeDevice('curl/8.5.0').browser).toBe('Programme (pas un navigateur)');
  });
});

describe('données enregistrées', () => {
  it("ne garde que les 2 derniers caractères de l'IDC", () => {
    expect(maskIdc('ab12345')).toBe('•••••45');
    expect(maskIdc('x')).toBe('••');
  });

  it('lit la ville et le pays fournis par Vercel', () => {
    const req = new Request('http://localhost/api/auth/idc', {
      headers: { 'x-vercel-ip-city': 'Tengr%C3%A9la', 'x-vercel-ip-country': 'CI', 'user-agent': 'curl/8' },
    });
    const ctx = loginContext(req);
    expect(ctx.city).toBe('Tengréla');
    expect(ctx.country).toBe('CI');
  });
});

describe("e-mail d'alerte", () => {
  it("contient l'agent, l'appareil et le lieu, avec le HTML échappé", () => {
    const mail = buildLoginAlert({
      date: new Date('2026-12-21T19:00:00Z'),
      who: 'Kouassi <script>',
      roleLabel: 'Agent',
      method: 'password',
      city: 'Tengréla',
      country: 'CI',
      device: 'Android 14, Chrome (mobile)',
      userAgent: 'ua',
    });
    expect(mail.subject).toContain('Android 14, Chrome (mobile)');
    expect(mail.text).toContain('Tengréla, CI');
    expect(mail.html).not.toContain('<script>');
  });
});
