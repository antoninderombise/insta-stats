/**
 * Objectifs guidés, checkpoints par zone, statistiques de fin de partie.
 * Phase 4 — structure des statistiques suivies dès maintenant.
 */

export interface RunStats {
  startTime: number;
  stealthKills: number;
  combatKills: number;
  resourcesFound: number;
  deaths: number;
}

export function newRunStats(): RunStats {
  return { startTime: performance.now(), stealthKills: 0, combatKills: 0, resourcesFound: 0, deaths: 0 };
}
