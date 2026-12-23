import { Schema, type, MapSchema, ArraySchema } from "@colyseus/schema";
import { DEFAULT_TOTAL_ROUNDS } from "../matchLength";

/**
 * One player's merged drink total for this resolution.
 * A pass that lands on someone who already owes drinks is added to this total.
 * `LobbyState.drinkChains` is keyed by `holderId`.
 * Clients read `drinksToPass` for the PASS label (the amount the next Shield sends).
 */
export class DrinkChain extends Schema {
  /** Same as `holderId`. The map key on `drinkChains`. */
  @type("string") id: string = "";
  @type("string") holderId: string = "";
  /** Merged drinks this player currently owes for this resolution. */
  @type("number") drinks: number = 0;
  /** Deflections already included in this total. 0 means an untouched loss. */
  @type("number") deflections: number = 0;
  /**
   * Amount the holder's next Shield will pass.
   * An untouched loss passes `drinks`. Once any deflection is part of the total, the next pass is `drinks + 1`. No cap.
   */
  @type("number") drinksToPass: number = 0;
}

export class Player extends Schema {
  @type("string") id: string = "";
  @type("string") name: string = "";
  @type("boolean") isReady: boolean = false; // Lobby, chart (Ready to Spin), wheel, and resolution toggle
  @type("boolean") isHost: boolean = false;
  @type("number") score: number = 5;
  @type("number") drinks: number = 0;
  @type("number") gameScore: number = 0; // Transient scoring (taps, points)
  @type("string") gameData: string = ""; // Temporary JSON schema state
  @type("boolean") isConnected: boolean = true;
  @type(["string"]) cards = new ArraySchema<string>();
  /**
   * Same index as `cards`. The round that card was earned.
   * It can be played once the round in progress is greater than this value.
   * During `resolution` the round in progress is `roundCount`.
   * In every other phase it is `roundCount + 1`, because `roundCount` advances
   * at the start of resolution, which is also when cards are dealt.
   */
  @type(["number"]) earnedRounds = new ArraySchema<number>();
  @type("string") activeEffects: string = ""; // JSON string e.g. {"turbo":true,"doublePoints":true}
  /**
   * Points taken into the pot when a betting round starts. 0 on any other round.
   * Capped at min(3, the points the player had). Already removed from `score`.
   */
  @type("number") betWager: number = 0;
  /** Points paid back from the pot when the betting round resolves. 0 until then. */
  @type("number") betPayout: number = 0;
  /**
   * betPayout − betWager once the round resolves. While the round is still
   * being played this is −betWager, matching the points already removed from score.
   */
  @type("number") betNet: number = 0;
  /**
   * 1-based competition rank for this betting round. Ties share the best rank.
   * Set whenever the round has a placement, including a no-action board of
   * all zeros. 0 until then, and 0 after an abort clears the round.
   */
  @type("number") betRank: number = 0;
  /** Hand is over the 2-card cap until the player discards or the server does. */
  @type("boolean") pendingDiscard: boolean = false;
  /** Epoch ms when the server will discard the oldest card. 0 when not pending. */
  @type("number") pendingDiscardDeadline: number = 0;
  /**
   * Epoch ms when this online player will be idle-kicked for not readying up.
   * `0` when ready, paused, disconnected, or in-game. Party rooms leave this at 0.
   * Appended after every field current app builds already decode.
   */
  @type("number") readyDeadlineAt: number = 0;
  /**
   * Verified account id for online seat matching, rejoin, and Report & Block.
   * Synced to clients. Empty in party rooms.
   * Appended after every field current app builds already decode.
   */
  @type("string") userId: string = "";
}

/** One seat on the end-of-match podium. `place` is 1, 2, or 3. Ties share a place. */
export class PodiumEntry extends Schema {
  @type("number") place: number = 0;
  @type("string") playerId: string = "";
  @type("string") name: string = "";
  @type("number") score: number = 0;
}

/**
 * One row of the final standings. Every seat still held at Game Over.
 * `sessionId` is the Colyseus session id (`players` map key). `points` is
 * the final score. `place` is the competition rank. `tied` is true when
 * another row shares that place.
 */
export class StandingEntry extends Schema {
  @type("string") sessionId: string = "";
  @type("string") name: string = "";
  @type("number") points: number = 0;
  @type("number") place: number = 0;
  @type("boolean") tied: boolean = false;
}

export class LobbyState extends Schema {
  @type({ map: Player }) players = new MapSchema<Player>();
  /**
   * lobby, chart, wheel, countdown, playing, resolution, gameover.
   * `return_to_lobby` during gameover sets this back to `lobby` on every client.
   */
  @type("string") phase: string = "lobby";
  @type("string") currentGameType: string = "";
  @type("string") currentCategory: string = "";
  @type(["string"]) selectedPlayers = new ArraySchema<string>();
  @type("number") timer: number = 0; // Universal server clock
  @type(["string"]) lastWinners = new ArraySchema<string>();
  @type(["string"]) lastLosers = new ArraySchema<string>();
  /** One merged drink total per holder this resolution. Keyed by holder session id. */
  @type({ map: DrinkChain }) drinkChains = new MapSchema<DrinkChain>();
  @type("string") lastGameResult: string = "";
  /**
   * Resolutions that have started. Same increment as master: +1 at the
   * start of resolution, before specialty cards are dealt. Unchanged during
   * lobby, chart, wheel, countdown, and playing, and unchanged when a round
   * aborts before resolution. Round X/N is `roundCount` during resolution
   * and gameover, and `roundCount + 1` during chart, wheel, countdown, and playing.
   */
  @type("number") roundCount: number = 0;
  /** Host-chosen match length. Default 10. One of 10, 15, 20, 30, 40, 50. */
  @type("number") totalRounds: number = DEFAULT_TOTAL_ROUNDS;
  /** Empty until the match ends. Places 1–3, with tied players sharing a place. Cleared on return to the lobby. */
  @type([PodiumEntry]) podium = new ArraySchema<PodiumEntry>();
  /** Connected players with isReady. Chart shows readyCount/connectedCount. */
  @type("number") readyCount: number = 0;
  /** Connected players. Disconnected seats are excluded from the ready count. */
  @type("number") connectedCount: number = 0;
  /**
   * True while the round on screen is a betting round. Before resolution that
   * round is roundCount + 1. During resolution and gameover it is roundCount.
   * The app shows the "Betting round" banner from this flag.
   */
  @type("boolean") isBettingRound: boolean = false;
  /**
   * Sum of the stakes still in play. A player who left for good does not take
   * their stake with them: it stays here and is paid to the seats that remain.
   * 0 outside a locked betting round, and 0 again after an abort clears the display.
   */
  @type("number") bettingPot: number = 0;
  /**
   * True after a no-action betting round returns every wager.
   * Cleared when the next chart is shown, and kept on gameover so the podium
   * can still see that the last pot was returned.
   */
  @type("boolean") bettingRefunded: boolean = false;
  /**
   * True after this round's wheel has committed a result: a normal spin,
   * a Respin's replacement spin, a Wild Card, or a dev start.
   * False before that commit (lobby and chart), the instant a Respin is
   * accepted (until `startWheelPhase` commits the replacement), and again
   * when the next chart is shown or the round aborts back to the chart.
   * Stays true through countdown, playing, and resolution.
   * Respin is playable only while this is true and `phase` is `wheel` or `chart`.
   * The app dims Respin while this is false.
   */
  @type("boolean") wheelLanded: boolean = false;
  /**
   * Empty until the match ends. Every seat still in the room at Game Over,
   * including a reconnect-grace seat (`isConnected` false, not removed).
   * A consented leave is already gone, so that player is absent.
   * Competition ranking: tied points share a place and the next place skips
   * (1, 1, 3). Ordered by place, then session id.
   * Cleared together with `podium` and `hostPlayerId` when the room returns
   * to the lobby. Appended, with `hostPlayerId`, after every field current
   * app builds already decode, so those schema indexes stay the same.
   */
  @type([StandingEntry]) standings = new ArraySchema<StandingEntry>();
  /**
   * Session id of the one connected host at Game Over. Same id as
   * `standings[].sessionId`. Empty before then, and empty when nobody is
   * connected. Cleared with `standings` when the room returns to the lobby.
   * The Game Over footer reads this if the `players` map is not available.
   */
  @type("string") hostPlayerId: string = "";
  /**
   * Epoch ms when an online ready-up countdown will start the match.
   * `0` when no countdown is running. Party rooms leave this at 0.
   * Appended after every field current app builds already decode, so those
   * schema indexes stay the same.
   */
  @type("number") startsAt: number = 0;
  /**
   * True when an online match ended because fewer than 3 connected players
   * remained. Party rooms leave this false. Appended after every field
   * current app builds already decode, so those schema indexes stay the same.
   */
  @type("boolean") endedEarly: boolean = false;
}
