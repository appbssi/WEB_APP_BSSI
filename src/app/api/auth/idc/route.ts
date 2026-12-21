import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { adminAuth, isAdminConfigured } from '@/lib/server/firebase-admin';
import {
  clearFailures,
  createAgentPassword,
  getAgentPasswordHash,
  isRateLimited,
  recordFailure,
  resolveIdc,
  type IdcIdentity,
} from '@/lib/server/idc-auth';
import { hashPassword, passwordProblem, PASSWORD_MAX_LENGTH, verifyPassword } from '@/lib/server/agent-password';
import { trackLogin } from '@/lib/server/login-events';
import {
  checkActivationCode,
  getStaffCredential,
  revokeSessions,
  saveStaffPassword,
  STAFF_PASSWORD_MIN_LENGTH,
} from '@/lib/server/staff-credentials';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  idc: z.string().min(1).max(64),
  /** Mot de passe, si le compte en a déjà un */
  password: z.string().max(PASSWORD_MAX_LENGTH).optional(),
  /** Nouveau mot de passe choisi à la première connexion */
  newPassword: z.string().max(PASSWORD_MAX_LENGTH).optional(),
  /** Administrateurs et secrétariat : code d'activation, exigé avec newPassword */
  activationCode: z.string().max(128).optional(),
});

function clientIp(req: NextRequest): string {
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown'
  );
}

// Un compte Firebase stable par IDC ; le rôle est porté par le jeton signé.
const uidFor = (identity: IdcIdentity) => `idc_${identity.idc.replace(/[^A-Z0-9_-]/g, '_')}`;

async function issueToken(identity: IdcIdentity) {
  const token = await adminAuth().createCustomToken(uidFor(identity), {
    role: identity.role,
    idc: identity.idc,
    agentId: identity.agentId,
    restricted: identity.restricted,
  });
  return NextResponse.json({ token });
}

const TOO_MANY = () =>
  NextResponse.json({ error: 'Trop de tentatives. Réessayez dans 15 minutes.' }, { status: 429 });

/**
 * Administrateurs et secrétariat : IDC + mot de passe.
 * La création du mot de passe exige en plus le code d'activation (voir staff-credentials.ts).
 */
async function staffLogin(
  req: NextRequest,
  ip: string,
  identity: IdcIdentity,
  body: { password?: string; newPassword?: string; activationCode?: string }
) {
  const { idc } = identity;
  const staffKey = `staff:${idc}`;
  if (await isRateLimited(staffKey)) {
    trackLogin(req, { outcome: 'failure', method: 'password', idc, identity, reason: 'trop_de_tentatives' });
    return TOO_MANY();
  }

  const credential = await getStaffCredential(idc);

  // Création du mot de passe, ou remplacement avec un nouveau code d'activation
  if (body.newPassword !== undefined) {
    const method = credential ? 'reset' : 'create_password';
    const refuse = (error: string, status: number) =>
      NextResponse.json({ step: 'create_password', staff: true, error }, { status });

    const check = checkActivationCode(body.activationCode ?? '', credential);
    if (check === 'not_configured') {
      console.error('[auth/idc] STAFF_ACTIVATION_CODE non configuré');
      return refuse("L'activation des comptes n'est pas ouverte. Adressez-vous au responsable du portail.", 503);
    }
    if (check === 'invalid') {
      await Promise.all([recordFailure(ip), recordFailure(staffKey)]);
      trackLogin(req, { outcome: 'failure', method, idc, identity, reason: 'code_activation_incorrect' });
      return refuse("Code d'activation incorrect.", 401);
    }
    const alreadyUsed = "Ce code d'activation a déjà servi pour ce compte. Demandez-en un nouveau au responsable.";
    if (check === 'used') return refuse(alreadyUsed, 409);

    const problem = passwordProblem(body.newPassword, STAFF_PASSWORD_MIN_LENGTH);
    if (problem) return refuse(problem, 400);

    const passwordHash = await hashPassword(body.newPassword);
    // Avant l'enregistrement : si la fermeture échoue, rien n'est enregistré et on peut réessayer
    await revokeSessions(uidFor(identity));
    if (!(await saveStaffPassword(idc, passwordHash))) return refuse(alreadyUsed, 409);

    await Promise.all([clearFailures(ip), clearFailures(staffKey)]);
    const response = await issueToken(identity);
    trackLogin(req, { outcome: 'success', method, idc, identity });
    return response;
  }

  if (!credential) return NextResponse.json({ step: 'create_password', staff: true });
  if (!body.password) return NextResponse.json({ step: 'password', staff: true });

  if (!(await verifyPassword(body.password, credential.passwordHash))) {
    await Promise.all([recordFailure(ip), recordFailure(staffKey)]);
    trackLogin(req, { outcome: 'failure', method: 'password', idc, identity, reason: 'mot_de_passe_incorrect' });
    return NextResponse.json({ step: 'password', staff: true, error: 'Mot de passe incorrect.' }, { status: 401 });
  }

  await Promise.all([clearFailures(ip), clearFailures(staffKey)]);
  const response = await issueToken(identity);
  trackLogin(req, { outcome: 'success', method: 'password', idc, identity });
  return response;
}

/**
 * Connexion.
 * - Administrateurs et secrétariat : IDC puis mot de passe, créé avec un code d'activation.
 * - Agents : IDC puis mot de passe. À la première connexion, l'agent crée son mot de passe.
 *
 * Réponses sans jeton : { step: 'password' } (saisir le mot de passe)
 * ou { step: 'create_password' } (première connexion : en choisir un).
 * « staff: true » s'y ajoute pour les administrateurs et le secrétariat.
 */
export async function POST(req: NextRequest) {
  if (!isAdminConfigured()) {
    console.error('[auth/idc] FIREBASE_SERVICE_ACCOUNT non configuré');
    return NextResponse.json({ error: 'Service de connexion indisponible.' }, { status: 503 });
  }

  let parsed;
  try {
    parsed = bodySchema.safeParse(await req.json());
  } catch {
    parsed = null;
  }
  if (!parsed?.success) {
    return NextResponse.json({ error: 'Identifiant (IDC) incorrect.' }, { status: 400 });
  }

  const ip = clientIp(req);
  const { password, newPassword } = parsed.data;
  const typedIdc = parsed.data.idc;

  try {
    if (await isRateLimited(ip)) {
      trackLogin(req, { outcome: 'failure', method: 'idc', idc: typedIdc, identity: null, reason: 'trop_de_tentatives' });
      return TOO_MANY();
    }

    const identity = await resolveIdc(parsed.data.idc);
    if (!identity) {
      await recordFailure(ip);
      trackLogin(req, { outcome: 'failure', method: 'idc', idc: typedIdc, identity: null, reason: 'idc_inconnu' });
      return NextResponse.json({ error: 'Identifiant (IDC) incorrect.' }, { status: 401 });
    }

    if (identity.role !== 'observer' || !identity.agentId) {
      return await staffLogin(req, ip, identity, parsed.data);
    }

    // Agents : limitation propre à chaque compte, en plus de celle par adresse IP
    const agentKey = `agent:${identity.agentId}`;
    if (await isRateLimited(agentKey)) {
      trackLogin(req, { outcome: 'failure', method: 'password', idc: identity.idc, identity, reason: 'trop_de_tentatives' });
      return TOO_MANY();
    }

    const storedHash = await getAgentPasswordHash(identity.agentId);

    // Première connexion : l'agent crée son mot de passe
    if (!storedHash) {
      if (!newPassword) return NextResponse.json({ step: 'create_password' });
      const problem = passwordProblem(newPassword);
      if (problem) return NextResponse.json({ step: 'create_password', error: problem }, { status: 400 });

      const created = await createAgentPassword(identity.agentId, await hashPassword(newPassword));
      if (!created) {
        // Un mot de passe vient d'être créé entre-temps : il faut le saisir
        return NextResponse.json(
          { step: 'password', error: 'Un mot de passe existe déjà pour cet IDC. Saisissez-le.' },
          { status: 409 }
        );
      }
      await clearFailures(ip);
      const response = await issueToken(identity);
      trackLogin(req, { outcome: 'success', method: 'create_password', idc: identity.idc, identity });
      return response;
    }

    // Connexions suivantes : IDC + mot de passe
    if (!password) return NextResponse.json({ step: 'password' });

    if (!(await verifyPassword(password, storedHash))) {
      await Promise.all([recordFailure(ip), recordFailure(agentKey)]);
      trackLogin(req, { outcome: 'failure', method: 'password', idc: identity.idc, identity, reason: 'mot_de_passe_incorrect' });
      return NextResponse.json({ step: 'password', error: 'Mot de passe incorrect.' }, { status: 401 });
    }

    await Promise.all([clearFailures(ip), clearFailures(agentKey)]);
    const response = await issueToken(identity);
    trackLogin(req, { outcome: 'success', method: 'password', idc: identity.idc, identity });
    return response;
  } catch (err) {
    console.error('[auth/idc] Erreur de connexion', err);
    return NextResponse.json({ error: 'Service de connexion indisponible.' }, { status: 503 });
  }
}
