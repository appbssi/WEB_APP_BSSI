import 'server-only';
import { createHash } from 'crypto';
import { after, type NextRequest } from 'next/server';
import { FieldValue } from 'firebase-admin/firestore';
import { adminDb } from './firebase-admin';
import type { IdcIdentity } from './idc-auth';
import { sendLoginAlert } from './login-alert';

/**
 * Journal des connexions au portail.
 *
 * Chaque tentative (réussie ou non) est enregistrée côté serveur dans la collection
 * « _login_events ». Comme toutes les collections commençant par « _ », elle est
 * fermée à tous les navigateurs par les règles Firestore, administrateurs compris.
 *
 * À chaque connexion réussie, une alerte est envoyée par e-mail (voir login-alert.ts)
 * si les variables d'environnement d'envoi sont définies.
 *
 * L'enregistrement et l'e-mail sont faits après l'envoi de la réponse (after) :
 * ils ne ralentissent pas la connexion et une panne d'envoi ne la bloque jamais.
 */

export type LoginMethod = 'idc' | 'password' | 'create_password' | 'reset';
export type LoginOutcome = 'success' | 'failure';

export interface LoginContext {
  ip: string;
  userAgent: string;
  country: string | null;
  city: string | null;
  device: DeviceSummary;
}

export interface DeviceSummary {
  /** « mobile », « tablette » ou « ordinateur » */
  type: string;
  /** Système, par exemple « Android 14 », « iOS 17 », « Windows » */
  os: string;
  /** Navigateur, par exemple « Chrome », « Safari », « Firefox » */
  browser: string;
  /** Résumé lisible : « Android 14, Chrome (mobile) » */
  label: string;
}

/** Résumé lisible de l'appareil à partir de l'en-tête User-Agent. */
export function describeDevice(userAgent: string): DeviceSummary {
  const ua = userAgent || '';

  let os = 'Système inconnu';
  let m: RegExpMatchArray | null;
  if ((m = ua.match(/Android\s([\d.]+)/i))) os = `Android ${m[1].split('.')[0]}`;
  else if (/Android/i.test(ua)) os = 'Android';
  else if ((m = ua.match(/(?:iPhone|CPU) OS (\d+)/i))) os = `iOS ${m[1]}`;
  else if (/iPad/i.test(ua)) os = 'iPadOS';
  else if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Navigateur inconnu';
  if (/Edg(?:e|A|iOS)?\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser/i.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox|FxiOS/i.test(ua)) browser = 'Firefox';
  else if (/Chrome|CriOS/i.test(ua)) browser = 'Chrome';
  else if (/Safari/i.test(ua)) browser = 'Safari';
  else if (/curl|python|node|axios|postman|wget/i.test(ua)) browser = 'Programme (pas un navigateur)';

  let type = 'ordinateur';
  if (/iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) type = 'tablette';
  else if (/Mobi|iPhone|Android/i.test(ua)) type = 'mobile';

  return { type, os, browser, label: `${os}, ${browser} (${type})` };
}

function decodeHeader(value: string | null): string | null {
  if (!value) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Informations sur l'appareil et le lieu, lues dans la requête (en-têtes fournis par Vercel). */
export function loginContext(req: NextRequest | Request): LoginContext {
  const h = req.headers;
  const ip = h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip') || 'unknown';
  const userAgent = (h.get('user-agent') || '').slice(0, 400);
  return {
    ip,
    userAgent,
    country: decodeHeader(h.get('x-vercel-ip-country')),
    city: decodeHeader(h.get('x-vercel-ip-city')),
    device: describeDevice(userAgent),
  };
}

/** L'IDC saisi n'est jamais conservé en entier : seuls ses 2 derniers caractères restent visibles. */
export function maskIdc(idc: string): string {
  const v = (idc || '').trim().toUpperCase();
  if (v.length <= 2) return '••';
  return `${'•'.repeat(Math.min(v.length - 2, 6))}${v.slice(-2)}`;
}

function hashIp(ip: string): string {
  return createHash('sha256').update(`sbssi-login-event:${ip}`).digest('hex').slice(0, 32);
}

async function agentName(agentId: string | null): Promise<string | null> {
  if (!agentId) return null;
  try {
    const snap = await adminDb().collection('agents').doc(agentId).get();
    const name = snap.get('fullName');
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

export function roleLabel(identity: Pick<IdcIdentity, 'role' | 'restricted'> | null): string {
  if (!identity) return 'Inconnu';
  if (identity.role === 'admin') return identity.restricted ? 'Administrateur (accès limité)' : 'Administrateur';
  if (identity.role === 'secretariat') return 'Secrétariat';
  return 'Agent';
}

export interface LoginEventInput {
  outcome: LoginOutcome;
  method: LoginMethod;
  /** IDC tel que saisi (normalisé) ; il est masqué avant enregistrement. */
  idc: string;
  identity: IdcIdentity | null;
  /** Motif d'échec court : « idc_inconnu », « mot_de_passe_incorrect »… */
  reason?: string;
}

async function recordAndAlert(ctx: LoginContext, input: LoginEventInput): Promise<void> {
  const name = await agentName(input.identity?.agentId ?? null);
  const event = {
    at: FieldValue.serverTimestamp(),
    outcome: input.outcome,
    method: input.method,
    reason: input.reason ?? null,
    role: input.identity?.role ?? null,
    roleLabel: roleLabel(input.identity),
    restricted: input.identity?.restricted ?? false,
    agentId: input.identity?.agentId ?? null,
    agentName: name,
    idcMasked: maskIdc(input.idc),
    ipHash: hashIp(ctx.ip),
    country: ctx.country,
    city: ctx.city,
    userAgent: ctx.userAgent,
    deviceType: ctx.device.type,
    deviceOs: ctx.device.os,
    deviceBrowser: ctx.device.browser,
    deviceLabel: ctx.device.label,
  };

  // Ligne visible dans les journaux Vercel (sans IP ni IDC complet)
  console.info(
    '[login]',
    JSON.stringify({
      outcome: event.outcome,
      method: event.method,
      reason: event.reason,
      role: event.role,
      agentId: event.agentId,
      idc: event.idcMasked,
      city: event.city,
      country: event.country,
      device: event.deviceLabel,
    })
  );

  try {
    await adminDb().collection('_login_events').add(event);
  } catch (err) {
    console.error('[login] Enregistrement du journal impossible', err);
  }

  if (input.outcome === 'success') {
    try {
      await sendLoginAlert({
        date: new Date(),
        who: name ?? `${roleLabel(input.identity)} (IDC ${event.idcMasked})`,
        roleLabel: event.roleLabel,
        method: input.method,
        city: ctx.city,
        country: ctx.country,
        device: ctx.device.label,
        userAgent: ctx.userAgent,
      });
    } catch (err) {
      console.error("[login] Envoi de l'alerte impossible", err);
    }
  }
}

/**
 * Enregistre une tentative de connexion et, si elle a réussi, envoie l'alerte.
 * Ne lève jamais d'erreur et ne retarde pas la réponse.
 */
export function trackLogin(req: NextRequest | Request, input: LoginEventInput): void {
  const ctx = loginContext(req);
  const task = () => recordAndAlert(ctx, input).catch((err) => console.error('[login] Erreur', err));
  try {
    after(task);
  } catch {
    // Hors du cycle d'une requête Next.js (tests, scripts) : exécution immédiate
    void task();
  }
}
