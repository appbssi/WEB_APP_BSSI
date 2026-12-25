import { describe, it, expect } from 'vitest';
import { nextAgentIdcs } from './agent-idc';

describe('IDC automatiques des agents importés', () => {
  it('commence à AG0001 et incrémente', () => {
    expect(nextAgentIdcs(3, 0, new Set(['ZKATES']))).toEqual({
      idcs: ['AG0001', 'AG0002', 'AG0003'],
      last: 3,
    });
  });

  it("ne redonne pas l'IDC d'un agent supprimé", () => {
    expect(nextAgentIdcs(1, 5, new Set(['AG0004'])).idcs).toEqual(['AG0006']);
  });

  it('dépasse les IDC et matricules déjà utilisés', () => {
    expect(nextAgentIdcs(2, 0, new Set(['AG0009', 'AG12', 'MAT-001'])).idcs).toEqual(['AG0010', 'AG0011']);
  });

  it('garde toujours 6 caractères, sinon refuse', () => {
    expect(nextAgentIdcs(1, 9998, new Set()).idcs).toEqual(['AG9999']);
    expect(() => nextAgentIdcs(1, 9999, new Set())).toThrow();
  });
});
