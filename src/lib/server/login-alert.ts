import 'server-only';

/**
 * Alerte par e-mail à chaque connexion réussie au portail.
 *
 * Envoi par l'API HTTP de Resend (https://resend.com), sans dépendance supplémentaire.
 * Variables d'environnement (Vercel > Project > Settings > Environment Variables) :
 *   LOGIN_ALERT_RESEND_API_KEY : clé d'API Resend (type « Sensitive »)
 *   LOGIN_ALERT_EMAIL_FROM     : expéditeur, sur un domaine vérifié chez Resend
 *                                (pour un essai : onboarding@resend.dev)
 *   LOGIN_ALERT_EMAIL_TO       : adresse(s) qui reçoivent l'alerte, séparées par des virgules
 * Si l'une manque, aucune alerte n'est envoyée et la connexion fonctionne normalement.
 */

export interface LoginAlert {
  date: Date;
  who: string;
  roleLabel: string;
  method: string;
  city: string | null;
  country: string | null;
  device: string;
  userAgent: string;
}

const METHOD_LABELS: Record<string, string> = {
  idc: 'IDC seul',
  password: 'IDC et mot de passe',
  create_password: 'Première connexion (création du mot de passe)',
  reset: 'Après réinitialisation du mot de passe',
};

export function isLoginAlertConfigured(): boolean {
  return !!(
    process.env.LOGIN_ALERT_RESEND_API_KEY?.trim() &&
    process.env.LOGIN_ALERT_EMAIL_FROM?.trim() &&
    process.env.LOGIN_ALERT_EMAIL_TO?.trim()
  );
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Date et heure à Abidjan (UTC+0). */
export function formatAbidjan(date: Date): string {
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Africa/Abidjan',
    dateStyle: 'full',
    timeStyle: 'medium',
  }).format(date);
}

export function buildLoginAlert(alert: LoginAlert): { subject: string; text: string; html: string } {
  const place = [alert.city, alert.country].filter(Boolean).join(', ') || 'Lieu inconnu';
  const when = formatAbidjan(alert.date);
  const rows: [string, string][] = [
    ['Qui', alert.who],
    ['Rôle', alert.roleLabel],
    ['Quand', `${when} (heure d'Abidjan)`],
    ['Où (approximatif, d’après le réseau)', place],
    ['Appareil', alert.device],
    ['Méthode', METHOD_LABELS[alert.method] ?? alert.method],
    ['Détail technique', alert.userAgent || 'non fourni'],
  ];
  const subject = `sBSSI : connexion de ${alert.who} (${alert.device})`;
  const text =
    rows.map(([k, v]) => `${k} : ${v}`).join('\n') +
    "\n\nSi cette connexion ne vous semble pas normale, prévenez l'administrateur du portail.";
  const html =
    '<p>Nouvelle connexion au portail sBSSI.</p><table cellpadding="4">' +
    rows.map(([k, v]) => `<tr><td><strong>${escapeHtml(k)}</strong></td><td>${escapeHtml(v)}</td></tr>`).join('') +
    "</table><p>Si cette connexion ne vous semble pas normale, prévenez l'administrateur du portail.</p>";
  return { subject, text, html };
}

export async function sendLoginAlert(alert: LoginAlert): Promise<void> {
  if (!isLoginAlertConfigured()) return;

  const to = process.env
    .LOGIN_ALERT_EMAIL_TO!.split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  const { subject, text, html } = buildLoginAlert(alert);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.LOGIN_ALERT_RESEND_API_KEY!.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: process.env.LOGIN_ALERT_EMAIL_FROM!.trim(),
        to,
        subject,
        text,
        html,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`[login-alert] Envoi refusé (${res.status})`);
    }
  } finally {
    clearTimeout(timer);
  }
}
