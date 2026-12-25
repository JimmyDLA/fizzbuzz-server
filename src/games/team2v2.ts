import { GameResult } from "./IMiniGame";
import { LobbyState } from "../rooms/schema/LobbyState";

export const TEAM_1_INDEX = 0 as const;
export const TEAM_2_INDEX = 1 as const;
export const TEAM_1_LABEL = "TEAM 1" as const;
export const TEAM_2_LABEL = "TEAM 2" as const;

export type TeamIndex = typeof TEAM_1_INDEX | typeof TEAM_2_INDEX;
export type TeamLabel = typeof TEAM_1_LABEL | typeof TEAM_2_LABEL;

export interface Team2v2MemberScore {
  scoreValue: number;
  scoreLabel: string;
}

export interface Team2v2Member {
  playerId: string;
  playerName: string;
  scoreValue: number;
  scoreLabel: string;
}

export interface Team2v2Row {
  teamIndex: TeamIndex;
  teamLabel: TeamLabel;
  members: Team2v2Member[];
  teamScore: number;
  teamScoreLabel: string;
  isWinner: boolean;
}

export interface Team2v2Result {
  type: "leaderboard" | "timeline";
  mode: "2v2";
  title: string;
  teams: Team2v2Row[];
}

export interface TeamDecision {
  winners: string[];
  losers: string[];
  tiedIds: string[];
}

/** Connected contestants still in `selectedPlayers`. */
export function connectedSelectedIds(state: LobbyState): string[] {
  return state.selectedPlayers
    .toArray()
    .filter((id) => state.players.has(id) && state.players.get(id)?.isConnected);
}

/**
 * 2v2 is live only with exactly 4 connected contestants.
 * Team 1 is selectedPlayers[0] + [1]; Team 2 is [2] + [3].
 */
export function is2v2Round(state: LobbyState, ids: readonly string[] = connectedSelectedIds(state)): boolean {
  return state.currentGameType === "2v2" && ids.length === 4;
}

export function team1Ids(ids: readonly string[]): [string, string] {
  return [ids[0], ids[1]];
}

export function team2Ids(ids: readonly string[]): [string, string] {
  return [ids[2], ids[3]];
}

export function teamIndexOf(ids: readonly string[], playerId: string): TeamIndex | null {
  if (playerId === ids[0] || playerId === ids[1]) return TEAM_1_INDEX;
  if (playerId === ids[2] || playerId === ids[3]) return TEAM_2_INDEX;
  return null;
}

export function teammateOf(ids: readonly string[], playerId: string): string | null {
  if (playerId === ids[0]) return ids[1] ?? null;
  if (playerId === ids[1]) return ids[0] ?? null;
  if (playerId === ids[2]) return ids[3] ?? null;
  if (playerId === ids[3]) return ids[2] ?? null;
  return null;
}

export function teamLabelOf(teamIndex: TeamIndex): TeamLabel {
  return teamIndex === TEAM_1_INDEX ? TEAM_1_LABEL : TEAM_2_LABEL;
}

export function memberScoresOf(
  ids: readonly string[],
  scoreOf: (playerId: string) => Team2v2MemberScore,
): Record<string, Team2v2MemberScore> {
  return Object.fromEntries(ids.map((id) => [id, scoreOf(id)]));
}

export function membersOf(
  state: LobbyState,
  pair: readonly [string, string],
  memberScores: Readonly<Record<string, Team2v2MemberScore>>,
): Team2v2Member[] {
  return pair.map((playerId) => {
    const score = memberScores[playerId];
    return {
      playerId,
      playerName: state.players.get(playerId)?.name || "Unknown",
      scoreValue: score?.scoreValue ?? 0,
      scoreLabel: score?.scoreLabel ?? "0",
    };
  });
}

/**
 * Higher combined score wins. Equal scores above 0 make both teams win.
 * A 0–0 board has no winners.
 */
export function decideHigherTeamScore(
  ids: readonly string[],
  team1Score: number,
  team2Score: number,
): TeamDecision {
  const winners: string[] = [];
  if (team1Score >= team2Score && team1Score > 0) winners.push(ids[0], ids[1]);
  if (team2Score >= team1Score && team2Score > 0) winners.push(ids[2], ids[3]);
  const tiedIds = team1Score === team2Score && team1Score > 0 ? [...winners] : [];
  const losers = ids.filter((id) => !winners.includes(id));
  return { winners, losers, tiedIds };
}

/**
 * Lower combined score wins (Cyclone miss totals).
 * Both teams timing out (`timeoutScore`) has no winners.
 */
export function decideLowerTeamScore(
  ids: readonly string[],
  team1Score: number,
  team2Score: number,
  timeoutScore: number,
): TeamDecision {
  const winners: string[] = [];
  const losers: string[] = [];
  if (team1Score < timeoutScore || team2Score < timeoutScore) {
    if (team1Score <= team2Score) winners.push(ids[0], ids[1]);
    else losers.push(ids[0], ids[1]);
    if (team2Score <= team1Score) winners.push(ids[2], ids[3]);
    else losers.push(ids[2], ids[3]);
    const tiedIds = team1Score === team2Score ? [...winners] : [];
    return { winners, losers, tiedIds };
  }
  return { winners: [], losers: [...ids], tiedIds: [] };
}

export function writeRoundOutcome(state: LobbyState, ids: readonly string[], winners: readonly string[]): void {
  state.lastWinners.clear();
  state.lastLosers.clear();
  for (const id of winners) state.lastWinners.push(id);
  for (const id of ids) {
    if (!winners.includes(id)) state.lastLosers.push(id);
  }
}

export interface Build2v2ResultOptions {
  type: "leaderboard" | "timeline";
  title: string;
  state: LobbyState;
  ids: readonly string[];
  team1Score: number;
  team2Score: number;
  team1ScoreLabel: string;
  team2ScoreLabel: string;
  winners: readonly string[];
  /** Per-player score shown on each 2v2 team card. */
  memberScores: Readonly<Record<string, Team2v2MemberScore>>;
  /** Cyclone: lower teamScore is better, so losers sort ascending after winners. */
  lowerIsBetter?: boolean;
}

/**
 * Unified 2v2 results payload. Winning team(s) come first, then teamScore.
 * Each member carries that player's individual scoreValue and scoreLabel.
 */
export function build2v2Result(options: Build2v2ResultOptions): Team2v2Result {
  const {
    type,
    title,
    state,
    ids,
    team1Score,
    team2Score,
    team1ScoreLabel,
    team2ScoreLabel,
    winners,
    memberScores,
    lowerIsBetter = false,
  } = options;
  const winnerSet = new Set(winners);
  const teams: Team2v2Row[] = [
    {
      teamIndex: TEAM_1_INDEX,
      teamLabel: TEAM_1_LABEL,
      members: membersOf(state, team1Ids(ids), memberScores),
      teamScore: team1Score,
      teamScoreLabel: team1ScoreLabel,
      isWinner: winnerSet.has(ids[0]) || winnerSet.has(ids[1]),
    },
    {
      teamIndex: TEAM_2_INDEX,
      teamLabel: TEAM_2_LABEL,
      members: membersOf(state, team2Ids(ids), memberScores),
      teamScore: team2Score,
      teamScoreLabel: team2ScoreLabel,
      isWinner: winnerSet.has(ids[2]) || winnerSet.has(ids[3]),
    },
  ];
  teams.sort((a, b) => {
    if (a.isWinner !== b.isWinner) return a.isWinner ? -1 : 1;
    if (a.teamScore !== b.teamScore) {
      return lowerIsBetter ? a.teamScore - b.teamScore : b.teamScore - a.teamScore;
    }
    return a.teamIndex - b.teamIndex;
  });
  return { type, mode: "2v2", title, teams };
}

export function write2v2Result(state: LobbyState, options: Build2v2ResultOptions): void {
  state.lastGameResult = JSON.stringify(build2v2Result(options));
}

function connected2v2Ids(state: LobbyState): string[] | null {
  const ids = connectedSelectedIds(state);
  return is2v2Round(state, ids) ? ids : null;
}

function expandTeamIds(ids: readonly string[], listed: readonly string[]): string[] {
  const expanded = new Set(listed);
  for (const id of listed) {
    const mate = teammateOf(ids, id);
    if (mate) expanded.add(mate);
  }
  return ids.filter((id) => expanded.has(id));
}

function patch2v2Payload(state: LobbyState, ids: readonly string[], winners: readonly string[]): void {
  if (!state.lastGameResult) return;
  let parsed: any;
  try {
    parsed = JSON.parse(state.lastGameResult);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const winnerSet = new Set(winners);
  if (Array.isArray(parsed.teams)) {
    for (const team of parsed.teams) {
      if (!team || typeof team !== "object" || !Array.isArray(team.members)) continue;
      team.isWinner = team.members.some((member: { playerId?: unknown }) => (
        typeof member?.playerId === "string" && winnerSet.has(member.playerId)
      ));
    }
  }
  for (const key of ["leaderboard", "timeline"] as const) {
    const rows = parsed[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (row && typeof row === "object" && typeof row.playerId === "string") {
        row.isWinner = winnerSet.has(row.playerId);
      }
    }
  }
  state.lastGameResult = JSON.stringify(parsed);
}

/**
 * If either teammate is a winner, both receive the win.
 * Keeps lastWinners, lastLosers, and lastGameResult isWinner flags aligned
 * so both teammates get the +3 round points.
 */
export function apply2v2WinnerSafetyNet(state: LobbyState, result: GameResult): GameResult {
  const ids = connected2v2Ids(state);
  if (!ids) return result;

  const winners = expandTeamIds(ids, result.winners);
  const losers = ids.filter((id) => !winners.includes(id));
  const tiedIds = result.tiedIds.length > 0 ? expandTeamIds(ids, result.tiedIds) : result.tiedIds;

  writeRoundOutcome(state, ids, winners);
  patch2v2Payload(state, ids, winners);

  return {
    ...result,
    winners,
    losers,
    tiedIds,
  };
}
