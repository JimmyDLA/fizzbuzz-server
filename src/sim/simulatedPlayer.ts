import { Client, type Room } from "@colyseus/sdk";
import { ONLINE_ROOM_NAME } from "../rooms/OnlineRoom";
import { signOnlineTestToken } from "../online/onlineTestAuth";
import { IDLE_KICK_EVENT } from "../online/onlineConstants";
import { toHttpEndpoint } from "./parseSimArgs";

export type SimulatedBehavior = "ready" | "unready" | "leave" | "idle" | "play";

export interface SimulatedPlayerOptions {
  url: string;
  userId: string;
  displayName: string;
  behavior?: SimulatedBehavior;
  playIndex?: number;
  log?: (line: string) => void;
}

interface LobbyLikeState {
  phase?: string;
  startsAt?: number;
  currentCategory?: string;
  selectedPlayers?: { toArray?: () => string[] } | string[];
  players?: {
    get?: (id: string) => { isReady?: boolean; gameData?: string } | undefined;
    forEach?: (cb: (player: { isReady?: boolean }, id: string) => void) => void;
  };
}

export class SimulatedPlayer {
  readonly userId: string;
  readonly displayName: string;
  readonly behavior: SimulatedBehavior;
  room: Room | null = null;
  leaveCode: number | null = null;
  leaveReason: string | undefined;
  idleKicked = false;
  private readonly url: string;
  private readonly playIndex: number;
  private readonly log: (line: string) => void;
  private playTimer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private lastReadyPhase = "";

  constructor(options: SimulatedPlayerOptions) {
    this.url = options.url;
    this.userId = options.userId;
    this.displayName = options.displayName;
    this.behavior = options.behavior ?? "ready";
    this.playIndex = options.playIndex ?? 0;
    this.log = options.log ?? ((line) => console.log(line));
  }

  get sessionId(): string {
    return this.room?.sessionId ?? "";
  }

  get roomId(): string {
    return this.room?.roomId ?? "";
  }

  async join(): Promise<void> {
    const token = await signOnlineTestToken({
      userId: this.userId,
      displayName: this.displayName,
    });
    const client = new Client(toHttpEndpoint(this.url));
    this.room = await client.joinOrCreate(ONLINE_ROOM_NAME, { accessToken: token });
    this.room.reconnection.enabled = false;
    this.log(`[sim] ${this.displayName} joined room ${this.room.roomId} as ${this.room.sessionId}`);

    this.room.onLeave((code, reason) => {
      this.leaveCode = code;
      this.leaveReason = reason;
      this.log(`[sim] ${this.displayName} left code=${code}${reason ? ` reason=${reason}` : ""}`);
      this.stopPlaying();
    });
    this.room.onDrop((code, reason) => {
      this.leaveCode = code;
      this.leaveReason = reason;
      this.stopPlaying();
    });
    this.room.onMessage(IDLE_KICK_EVENT, () => {
      this.idleKicked = true;
      this.log(`[sim] ${this.displayName} idle-kicked`);
    });
    this.room.onMessage("countdown_cancelled", (payload: { reason?: string }) => {
      this.log(`[sim] ${this.displayName} countdown cancelled: ${payload?.reason ?? ""}`);
    });
    this.room.onMessage("*", () => undefined);
    this.room.onStateChange(() => this.onState());
    this.onState();
  }

  ready(isReady = true): void {
    if (!this.room) return;
    this.room.send("ready", { isReady });
    this.log(`[sim] ${this.displayName} ${isReady ? "ready" : "un-ready"}`);
  }

  async leave(): Promise<void> {
    this.closed = true;
    this.stopPlaying();
    const room = this.room;
    this.room = null;
    if (!room) return;
    try {
      await Promise.race([
        room.leave(true),
        new Promise<void>((resolve) => setTimeout(resolve, 400)),
      ]);
    } catch {
      // The socket may already be closed after a kick or server shutdown.
    }
  }

  private onState(): void {
    if (this.closed || !this.room) return;
    const state = this.room.state as LobbyLikeState;
    const phase = state?.phase ?? "";

    if (this.behavior === "idle") return;

    if (this.behavior === "play") {
      this.autoReady(phase);
      this.autoPlay(state, phase);
      return;
    }

    if (phase === "lobby" && this.behavior === "ready" && this.lastReadyPhase !== "lobby-ready") {
      this.lastReadyPhase = "lobby-ready";
      this.ready(true);
    }
  }

  private autoReady(phase: string): void {
    if (!this.room) return;
    if (phase !== "lobby" && phase !== "chart" && phase !== "wheel" && phase !== "resolution") {
      this.lastReadyPhase = phase;
      return;
    }
    const me = readPlayer(this.room.state as LobbyLikeState, this.room.sessionId);
    if (me?.isReady) {
      this.lastReadyPhase = phase;
      return;
    }
    if (this.lastReadyPhase === `${phase}-sent`) return;
    this.lastReadyPhase = `${phase}-sent`;
    this.ready(true);
  }

  private autoPlay(state: LobbyLikeState, phase: string): void {
    if (phase !== "playing") {
      this.stopPlaying();
      return;
    }
    if (this.playTimer) return;
    // Stay under ON-19 tap (25/s), pump (16/s), and message refill (40/s) caps.
    this.playTimer = setInterval(() => this.sendPlayAction(state), 80);
    this.sendPlayAction(state);
  }

  private sendPlayAction(state: LobbyLikeState): void {
    if (!this.room || this.closed) return;
    const live = this.room.state as LobbyLikeState;
    if ((live.phase ?? state.phase) !== "playing") {
      this.stopPlaying();
      return;
    }
    const category = live.currentCategory ?? "";
    if (category === "Tapping Race" || category === "Lumber Cut" || category === "Screen Painting") {
      this.room.send("game_action", { action: "tap" });
      return;
    }
    if (category === "Balloon Inflate") {
      this.room.send("game_action", { action: "pump" });
      return;
    }
    if (category === "Rock Paper Scissors") {
      const selected = selectedIds(live);
      const seat = selected.indexOf(this.room.sessionId);
      const choice = seat <= 0 ? "rock" : "paper";
      this.room.send("game_action", { action: "pick", choice });
      return;
    }
    if (category === "Stake Your Claim") {
      this.room.send("game_action", { action: "pick", sectionId: this.playIndex % 4 });
      return;
    }
    if (category === "Cyclone") {
      this.room.send("game_action", { action: "stop" });
      return;
    }
    if (category === "Hot Potato") {
      this.room.send("game_action", { action: "pass" });
      return;
    }
    if (category === "Simon Says") {
      const color = readSimonColor(live, this.room.sessionId);
      if (color !== null) this.room.send("game_action", { action: "tap", color });
    }
  }

  private stopPlaying(): void {
    if (!this.playTimer) return;
    clearInterval(this.playTimer);
    this.playTimer = null;
  }
}

function readPlayer(state: LobbyLikeState, sessionId: string): { isReady?: boolean; gameData?: string } | undefined {
  return state.players?.get?.(sessionId);
}

function readSimonColor(state: LobbyLikeState, sessionId: string): number | null {
  const selected = selectedIds(state);
  const holderId = selected[0];
  if (!holderId) return null;
  const holder = state.players?.get?.(holderId);
  if (!holder?.gameData) return null;
  try {
    const data = JSON.parse(holder.gameData) as {
      phase?: string;
      sequence?: number[];
      progress?: Record<string, number>;
    };
    if (data.phase !== "go" && data.phase !== "input") return null;
    const sequence = data.sequence ?? [];
    const progress = data.progress?.[sessionId] ?? 0;
    if (progress >= sequence.length) return null;
    const color = sequence[progress];
    return typeof color === "number" ? color : null;
  } catch {
    return null;
  }
}

function selectedIds(state: LobbyLikeState): string[] {
  const selected = state.selectedPlayers;
  if (!selected) return [];
  if (Array.isArray(selected)) return selected;
  return selected.toArray?.() ?? [];
}
