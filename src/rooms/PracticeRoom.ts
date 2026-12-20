import { Room, Client, ServerError } from "@colyseus/core";
import { LobbyState, Player } from "./schema/LobbyState";
import { IMiniGame } from "../games/IMiniGame";
import { TappingRace } from "../games/TappingRace";
import { MathProblem } from "../games/MathProblem";
import { HotPotato } from "../games/HotPotato";
import { LumberCut } from "../games/LumberCut";
import { Trivia } from "../games/Trivia";
import { RockPaperScissors } from "../games/RockPaperScissors";
import { Cyclone } from "../games/Cyclone";
import { BalloonInflate } from "../games/BalloonInflate";
import { SimonSays } from "../games/SimonSays";
import { Scrabble } from "../games/Scrabble";
import { StakeYourClaim } from "../games/StakeYourClaim";
import { ScreenPainting } from "../games/ScreenPainting";
import { Perfection } from "../games/Perfection";
import {
  ConnectionMessageRateLimiter,
  wrapOnMessageWithRateLimit,
} from "../security/messageRateLimit";
import { throttleJoinFromAuth } from "../security/joinThrottle";

export class PracticeRoom extends Room {
  state!: LobbyState;
  maxClients = 1;
  gameLoopInterval: any;
  activeGame: IMiniGame | null = null;
  private messageRateLimiter = new ConnectionMessageRateLimiter();

  onAuth(_client: Client, options: any, context: any): boolean {
    throttleJoinFromAuth({
      context,
      partyName: typeof options?.name === "string" ? options.name : undefined,
    });
    return true;
  }

  onCreate(options: any) {
    this.setState(new LobbyState());
    wrapOnMessageWithRateLimit(this, {
      allow: (client, messageType) => this.messageRateLimiter.allow(client, messageType),
    });
    
    // Set game parameters explicitly
    this.state.phase = "playing";
    this.state.currentGameType = "1v1"; // Mock it as 1v1 for standard behavior
    this.state.currentCategory = options.category || "Tapping Race";
    this.state.timer = 10; // Practice duration

    this.onMessage("action", (client, message) => {
      if (this.activeGame && this.state.phase === "playing") {
        this.activeGame.onMessage(client, message, this.state);
      }
    });

    this.instantiateGame();
  }

  onJoin(client: Client, options: any) {
    const p = new Player();
    p.id = client.sessionId;
    p.name = options.name || "Practice Player";
    p.isReady = true;
    p.isHost = true;
    this.state.players.set(client.sessionId, p);
    this.state.selectedPlayers.push(client.sessionId);

    // After the player has officially joined and state is set, trigger init
    if (this.activeGame) {
      this.activeGame.onInit(this.state);
    }
  }

  onLeave(client: Client, code?: number) {
    this.messageRateLimiter.forget(client.sessionId);
    this.state.players.delete(client.sessionId);
    this.disconnect();
  }

  onDispose() {
    this.messageRateLimiter.clear();
    if (this.gameLoopInterval) clearInterval(this.gameLoopInterval);
  }

  instantiateGame() {
    switch (this.state.currentCategory) {
      case "Tapping Race": this.activeGame = new TappingRace(); break;
      case "Math Problem": this.activeGame = new MathProblem(); break;
      case "Hot Potato": this.activeGame = new HotPotato(); break;
      case "Lumber Cut": this.activeGame = new LumberCut(); break;
      case "Trivia": this.activeGame = new Trivia(); break;
      case "Rock Paper Scissors": this.activeGame = new RockPaperScissors(); break;
      case "Cyclone": this.activeGame = new Cyclone(); break;
      case "Balloon Inflate": this.activeGame = new BalloonInflate(); break;
      case "Simon Says": this.activeGame = new SimonSays(); break;
      case "Scrabble": this.activeGame = new Scrabble(); break;
      case "Screen Painting": this.activeGame = new ScreenPainting(); break;
      case "Perfection": this.activeGame = new Perfection(); break;
      case "Stake Your Claim": this.activeGame = new StakeYourClaim(); break;
      default: this.activeGame = new TappingRace(); break;
    }
  }
}
