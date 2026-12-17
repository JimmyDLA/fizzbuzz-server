/**
 * Match length and the end-of-match podium.
 *
 * `roundCount` advances only when resolution starts. `upcomingRoundNumber`
 * is the 1-based round a chart spin will play (`roundCount + 1`). Betting
 * (every 5th round, including a final multiple of 5) reads that value before
 * the wheel and does not change `roundCount`. Wagers and the pot live in
 * `betting.ts`. This module does not move points.
 */

export const ROUND_CHOICES = [10, 15, 20, 30, 40, 50] as const;
export type RoundChoice = (typeof ROUND_CHOICES)[number];
export const DEFAULT_TOTAL_ROUNDS: RoundChoice = 10;

export const SET_ROUNDS_MESSAGE = "set_rounds";
export const GAME_OVER_EVENT = "GameOverEvent";

/**
 * The connected host may send this after Game Over. There is no payload.
 * The room ignores it unless `phase` is `gameover`, and ignores it from
 * anyone who is not that host. No reply is sent in either case.
 * On accept, `phase` becomes `lobby` for every client still in the room.
 */
export const RETURN_TO_LOBBY_MESSAGE = "return_to_lobby";

export function isRoundChoice(value: unknown): value is RoundChoice {
  return typeof value === "number"
    && Number.isInteger(value)
    && (ROUND_CHOICES as readonly number[]).includes(value);
}

/**
 * 1-based round the next chart spin will play.
 * `roundCount` is the number of resolutions that have started, so during
 * chart, wheel, countdown, and playing the round on screen is `roundCount + 1`.
 * Betting (every 5th round, including a final multiple of 5) reads this value
 * before the wheel. It does not change `roundCount`.
 */
export function upcomingRoundNumber(roundCount: number): number {
  return roundCount + 1;
}

export interface RankedPlayer {
  /** Colyseus session id. The `players` map key, also stored on `Player.id`. */
  id: string;
  name: string;
  /** Final points. `Player.score` once the last resolution has finished. */
  score: number;
}

export interface PodiumSeat {
  place: number;
  playerId: string;
  name: string;
  score: number;
}

/**
 * One row of the final standings.
 * `sessionId` is the Colyseus session id so a client can mark YOU without
 * comparing names. `points` is that seat's final score. `place` is the
 * competition rank (1, 1, 3). `tied` is true when another row shares `place`,
 * so the client can show T-1ST without scanning the list.
 */
export interface Standing {
  sessionId: string;
  name: string;
  points: number;
  place: number;
  tied: boolean;
}

export interface GameOverPayload {
  roundCount: number;
  totalRounds: number;
  /** Places 1–3 of `standings`, with the podium's existing field names. */
  podium: PodiumSeat[];
  /** Every seat still held at Game Over. Same ranking as `podium`. */
  standings: Standing[];
  /**
   * Session id of the one connected host at Game Over.
   * Same id as `standings[].sessionId` and `podium[].playerId`.
   * Empty when nobody is connected. The footer uses this if `players` is gone.
   */
  hostPlayerId: string;
}

/**
 * Final standings for the seats the caller still holds at Game Over.
 *
 * Competition ranking: equal points share a place, and the next place skips
 * by the size of the tie (1, 1, 3). Rows are ordered by place, then by
 * session id ascending (`a.id < b.id`). That id order is a stable tie-break,
 * not a further rank. Names are not compared. Points are the only rank input.
 * An all-zero board is one shared place 1, still ordered by session id.
 * `tied` is true on every row of a place that more than one seat holds,
 * and false when a seat is alone in its place, including a one-player match.
 *
 * Who is passed in:
 * - A player connected at Game Over is included.
 * - A player who disconnected mid-game and still holds a seat (reconnect
 *   grace: `isConnected === false`, still in `players`) is included, with
 *   the points still on that seat.
 * - A consented leave, or a grace window that already expired, has removed
 *   the seat. That player is omitted, and places are computed only among
 *   the seats that remain.
 */
export function buildStandings(players: readonly RankedPlayer[]): Standing[] {
  const ranked = [...players].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });

  const rows: Standing[] = [];
  let index = 0;
  while (index < ranked.length) {
    const points = ranked[index].score;
    let end = index + 1;
    while (end < ranked.length && ranked[end].score === points) end += 1;
    const place = index + 1;
    const tied = end - index > 1;
    for (let cursor = index; cursor < end; cursor += 1) {
      const player = ranked[cursor];
      rows.push({
        sessionId: player.id,
        name: player.name,
        points,
        place,
        tied,
      });
    }
    index = end;
  }
  return rows;
}

/**
 * Places 1, 2, and 3 from `buildStandings`, mapped onto the podium fields.
 * Tied scores share a place and the next place skips by the size of the tie:
 * two players on the top score are both place 1, and the next score is place 3.
 * Everyone on a place of 1, 2, or 3 is included, so a tie can put more than
 * three players on the podium. A place above 3 is omitted. Fewer than three
 * distinct places omit the missing ones. Within a shared place, seats stay
 * in session-id order. That order is not a rank. Points are the only input.
 */
export function buildPodium(players: readonly RankedPlayer[]): PodiumSeat[] {
  return buildStandings(players)
    .filter((row) => row.place <= 3)
    .map((row) => ({
      place: row.place,
      playerId: row.sessionId,
      name: row.name,
      score: row.points,
    }));
}
