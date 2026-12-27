/**
 * Persist a finished online match through the Supabase RPC
 * `record_online_match_result`. Party lobbies never call this.
 *
 * Missing `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` is a no-op with a
 * warning so local `npm start` and `npm test` stay offline. Writes run after
 * the podium is already on the wire; failures retry, then log, and never throw.
 */

export interface OnlineMatchPlayerResult {
  userId: string;
  placement: number;
  score: number;
  roundsWon: number;
  leftEarly: boolean;
}

export interface OnlineMatchResult {
  matchId: string;
  roomId: string;
  startedAt: string;
  endedAt: string;
  roundsPlayed: number;
  endedEarly: boolean;
  players: OnlineMatchPlayerResult[];
}

export interface MatchResultLogger {
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface MatchResultsDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  baseDelayMs?: number;
  logger?: MatchResultLogger;
}

export const RECORD_ONLINE_MATCH_RPC = "record_online_match_result";
export const DEFAULT_MATCH_RESULT_ATTEMPTS = 3;
export const DEFAULT_MATCH_RESULT_BACKOFF_MS = 50;

const recordedMatchIds = new Set<string>();
const inFlightMatchIds = new Set<string>();

let recorderOverride: ((result: OnlineMatchResult) => Promise<void>) | null = null;

/** Test hook. Pass null to restore the real recorder. */
export function setOnlineMatchResultRecorderForTests(
  fn: ((result: OnlineMatchResult) => Promise<void>) | null,
): void {
  recorderOverride = fn;
}

export function resetMatchResultsForTests(): void {
  recordedMatchIds.clear();
  inFlightMatchIds.clear();
  recorderOverride = null;
}

export function hasRecordedOnlineMatch(matchId: string): boolean {
  return recordedMatchIds.has(matchId);
}

/**
 * Fire-and-forget entry used by OnlineRoom. Never throws to the caller.
 */
export function enqueueOnlineMatchResult(
  result: OnlineMatchResult,
  deps: MatchResultsDeps = {},
): void {
  void recordOnlineMatchResult(result, deps).catch((error) => {
    const logger = deps.logger ?? console;
    logger.error("[OnlineMatch] recordOnlineMatchResult crashed", error);
  });
}

export async function recordOnlineMatchResult(
  result: OnlineMatchResult,
  deps: MatchResultsDeps = {},
): Promise<void> {
  if (recorderOverride) {
    await recorderOverride(result);
    return;
  }

  const matchId = result.matchId?.trim();
  if (!matchId) {
    (deps.logger ?? console).warn("[OnlineMatch] skip recording: missing matchId");
    return;
  }
  if (recordedMatchIds.has(matchId) || inFlightMatchIds.has(matchId)) {
    return;
  }

  const env = deps.env ?? process.env;
  const baseUrl = env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceRoleKey) {
    (deps.logger ?? console).warn(
      "[OnlineMatch] SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing; skipping match result save",
    );
    return;
  }

  inFlightMatchIds.add(matchId);
  try {
    await writeMatchResultWithRetry(result, {
      ...deps,
      env,
      baseUrl,
      serviceRoleKey,
    });
    recordedMatchIds.add(matchId);
  } catch (error) {
    (deps.logger ?? console).error(
      `[OnlineMatch] failed to record match ${matchId} after retries`,
      error,
    );
  } finally {
    inFlightMatchIds.delete(matchId);
  }
}

async function writeMatchResultWithRetry(
  result: OnlineMatchResult,
  deps: MatchResultsDeps & { baseUrl: string; serviceRoleKey: string },
): Promise<void> {
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MATCH_RESULT_ATTEMPTS);
  const baseDelayMs = Math.max(0, deps.baseDelayMs ?? DEFAULT_MATCH_RESULT_BACKOFF_MS);
  const sleep = deps.sleep ?? defaultSleep;
  const logger = deps.logger ?? console;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await postMatchResultRpc(result, deps);
      return;
    } catch (error) {
      lastError = error;
      logger.error(
        `[OnlineMatch] record attempt ${attempt}/${maxAttempts} failed for match ${result.matchId}`,
        error,
      );
      if (attempt < maxAttempts) {
        await sleep(baseDelayMs * 2 ** (attempt - 1));
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function postMatchResultRpc(
  result: OnlineMatchResult,
  deps: MatchResultsDeps & { baseUrl: string; serviceRoleKey: string },
): Promise<void> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const response = await fetchImpl(`${deps.baseUrl}/rest/v1/rpc/${RECORD_ONLINE_MATCH_RPC}`, {
    method: "POST",
    headers: {
      apikey: deps.serviceRoleKey,
      Authorization: `Bearer ${deps.serviceRoleKey}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({
      p_match_id: result.matchId,
      p_room_id: result.roomId,
      p_started_at: result.startedAt,
      p_ended_at: result.endedAt,
      p_rounds_played: result.roundsPlayed,
      p_ended_early: result.endedEarly,
      p_players: result.players.map((player) => ({
        user_id: player.userId,
        placement: player.placement,
        score: player.score,
        rounds_won: player.roundsWon,
        left_early: player.leftEarly,
      })),
    }),
  });

  if (!response.ok) {
    const detail = await readErrorBody(response);
    throw new Error(
      `Supabase RPC ${RECORD_ONLINE_MATCH_RPC} failed with ${response.status}${detail ? `: ${detail}` : ""}`,
    );
  }
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    return text.slice(0, 300);
  } catch {
    return "";
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
