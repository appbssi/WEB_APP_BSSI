import { doc, runTransaction, type Firestore } from 'firebase/firestore';

/**
 * IDC attribués automatiquement aux agents importés : AG0001, AG0002, AG0003…
 *
 * L'IDC d'un agent correspond aux 6 premiers caractères de l'identifiant de sa fiche.
 * L'IDC attribué sert donc d'identifiant à la nouvelle fiche et doit faire 6 caractères.
 */
const PREFIX = 'AG';
const DIGITS = 4;
const MAX_NUMBER = 10 ** DIGITS - 1;
const IDC_PATTERN = new RegExp(`^${PREFIX}(\\d{${DIGITS}})$`);

/**
 * Calcule les `count` IDC qui suivent le dernier numéro attribué.
 * `taken` contient les IDC et matricules déjà utilisés (les deux servent à se connecter).
 */
export function nextAgentIdcs(count: number, lastNumber: number, taken: Set<string>) {
  let last = lastNumber;
  for (const value of taken) {
    const match = IDC_PATTERN.exec(value);
    if (match) last = Math.max(last, Number(match[1]));
  }
  if (last + count > MAX_NUMBER) {
    throw new Error('Plus assez de numéros IDC disponibles.');
  }
  const idcs = Array.from(
    { length: count },
    (_, i) => PREFIX + String(last + i + 1).padStart(DIGITS, '0'),
  );
  return { idcs, last: last + count };
}

/**
 * Réserve `count` IDC. Le dernier numéro est conservé dans settings/agentIdc : deux imports
 * simultanés ne reçoivent pas les mêmes, et l'IDC d'un agent supprimé n'est jamais redonné
 * (le nouvel agent hériterait de son mot de passe et de son historique).
 */
export async function reserveAgentIdcs(
  firestore: Firestore,
  count: number,
  taken: Set<string>,
): Promise<string[]> {
  if (count === 0) return [];
  const counterRef = doc(firestore, 'settings', 'agentIdc');
  return runTransaction(firestore, async (tx) => {
    const snap = await tx.get(counterRef);
    const { idcs, last } = nextAgentIdcs(count, Number(snap.data()?.lastNumber) || 0, taken);
    tx.set(counterRef, { lastNumber: last });
    return idcs;
  });
}
