import 'server-only';
import { createHash, timingSafeEqual } from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { adminAuth, adminDb } from './firebase-admin';

/**
 * Mots de passe des administrateurs et du secrétariat.
 *
 * Pour créer (ou remplacer) son mot de passe, il faut l'IDC ET le code d'activation
 * défini dans la variable d'environnement STAFF_ACTIVATION_CODE : connaître un IDC
 * ne suffit donc pas pour s'approprier un compte avant son titulaire.
 *
 * Un même code ne sert qu'une fois par IDC. Mot de passe oublié : le responsable
 * change le code dans Vercel et le remet à la personne, qui choisit un nouveau mot de passe.
 *
 * Collection « _staff_credentials » : réservée au serveur (les règles Firestore refusent
 * tout accès navigateur aux collections dont le nom commence par « _ »).
 */
export const STAFF_PASSWORD_MIN_LENGTH = 12;
const ACTIVATION_CODE_MIN_LENGTH = 12;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export interface StaffCredential {
  passwordHash: string;
  /** Empreinte du code d'activation déjà utilisé pour ce compte. */
  activationCodeHash: string;
}

function staffRef(idc: string) {
  // L'IDC n'apparaît pas en clair dans la base et peut contenir n'importe quel caractère.
  return adminDb().collection('_staff_credentials').doc(sha256(`sbssi-staff:${idc}`));
}

/** Empreinte du code d'activation en vigueur, ou null s'il est absent ou trop court. */
function currentCodeHash(): string | null {
  const code = process.env.STAFF_ACTIVATION_CODE?.trim() ?? '';
  if (!code) return null;
  if (code.length < ACTIVATION_CODE_MIN_LENGTH) {
    console.error(`[auth] STAFF_ACTIVATION_CODE ignoré : ${ACTIVATION_CODE_MIN_LENGTH} caractères minimum`);
    return null;
  }
  return sha256(`sbssi-activation:${code}`);
}

export type ActivationCheck = 'ok' | 'invalid' | 'used' | 'not_configured';

export function checkActivationCode(code: string, credential: StaffCredential | null): ActivationCheck {
  const expected = currentCodeHash();
  if (!expected) return 'not_configured';
  const given = sha256(`sbssi-activation:${code.trim()}`);
  if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(given, 'hex'))) return 'invalid';
  return credential?.activationCodeHash === expected ? 'used' : 'ok';
}

export async function getStaffCredential(idc: string): Promise<StaffCredential | null> {
  const snap = await staffRef(idc).get();
  const passwordHash = snap.exists ? snap.get('passwordHash') : null;
  if (typeof passwordHash !== 'string' || !passwordHash) return null;
  return { passwordHash, activationCodeHash: String(snap.get('activationCodeHash') ?? '') };
}

/**
 * Enregistre le mot de passe et marque le code d'activation comme utilisé pour cet IDC.
 * Renvoie false si ce code vient déjà d'être utilisé (envois simultanés).
 */
export async function saveStaffPassword(idc: string, passwordHash: string): Promise<boolean> {
  const activationCodeHash = currentCodeHash();
  if (!activationCodeHash) return false;
  const ref = staffRef(idc);
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && snap.get('activationCodeHash') === activationCodeHash) return false;
    tx.set(ref, { passwordHash, activationCodeHash, updatedAt: FieldValue.serverTimestamp() });
    return true;
  });
}

/**
 * Ferme les sessions déjà ouvertes avec ce compte (par exemple celles ouvertes avec l'IDC seul).
 * Un navigateur déjà connecté perd l'accès au plus tard au bout d'une heure.
 */
export async function revokeSessions(uid: string): Promise<void> {
  try {
    await adminAuth().revokeRefreshTokens(uid);
  } catch (err) {
    // Compte jamais connecté : aucune session à fermer
    if ((err as { code?: string }).code !== 'auth/user-not-found') throw err;
  }
}
