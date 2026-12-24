/**
 * Fair contestant selection when a round seats only part of the roster.
 *
 * Players who sat out previous round(s) are chosen before players who just
 * played. Ties among equal sit-out streaks shuffle with `rng`.
 */

export interface FairTurnPlayer {
  id: string;
  /** Consecutive rounds this player has sat out. 0 means they played last round, or have not sat out yet. */
  sitOutStreak: number;
  /** Last round number they were selected. 0 if they have never played. */
  lastPlayedRound: number;
}

export interface FairTurnRecord {
  sitOutStreak: number;
  lastPlayedRound: number;
}

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}

/**
 * Pick `count` contestants. Sit-out streaks win first, then the player who
 * last played longest ago. Equal-priority players are shuffled.
 */
export function pickFairContestants(
  players: readonly FairTurnPlayer[],
  count: number,
  rng: () => number = Math.random,
): string[] {
  if (count <= 0) return [];
  if (count >= players.length) return players.map((player) => player.id);

  const ranked = [...players];
  shuffleInPlace(ranked, rng);
  ranked.sort((a, b) => {
    if (b.sitOutStreak !== a.sitOutStreak) return b.sitOutStreak - a.sitOutStreak;
    if (a.lastPlayedRound !== b.lastPlayedRound) return a.lastPlayedRound - b.lastPlayedRound;
    return 0;
  });
  return ranked.slice(0, count).map((player) => player.id);
}

/** Update sit-out history after a round's contestants are chosen. */
export function applyFairTurnRound(
  records: Map<string, FairTurnRecord>,
  playerIds: readonly string[],
  selectedIds: ReadonlySet<string>,
  round: number,
): void {
  for (const id of playerIds) {
    const current = records.get(id) ?? { sitOutStreak: 0, lastPlayedRound: 0 };
    if (selectedIds.has(id)) {
      records.set(id, { sitOutStreak: 0, lastPlayedRound: round });
    } else {
      records.set(id, {
        sitOutStreak: current.sitOutStreak + 1,
        lastPlayedRound: current.lastPlayedRound,
      });
    }
  }
}

export function fairTurnPlayersFromRecords(
  ids: readonly string[],
  records: ReadonlyMap<string, FairTurnRecord>,
): FairTurnPlayer[] {
  return ids.map((id) => {
    const record = records.get(id);
    return {
      id,
      sitOutStreak: record?.sitOutStreak ?? 0,
      lastPlayedRound: record?.lastPlayedRound ?? 0,
    };
  });
}
