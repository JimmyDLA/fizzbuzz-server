# FizzBuzz Server 🍻🎮

The real-time multiplayer backend for **FizzBuzz**, built with [Colyseus](https://colyseus.io/) and Node.js.

FizzBuzz is an interactive multiplayer party game where players connect to a shared lobby, spin the wheel to select a mini-game, and battle it out in 1v1, 2v2, or Battle Royale modes. Winners earn points to climb the leaderboard, while losers are penalized with drinks!

## Features

- **Real-time State Synchronization:** Powered by Colyseus for ultra-low latency multiplayer game loops.
- **Dynamic Game Modes:** Supports 1v1, 2v2 Team Battles, and Free-for-all Battle Royale (BR).
- **Practice Mode:** A dedicated, consequence-free practice state that allows players to try out games together before putting drinks on the line.
- **13 Interactive Mini-Games:**
  - 🏎️ **Tapping Race**: Mash the button as fast as possible.
  - 🧠 **Trivia**: Answer general knowledge questions correctly.
  - ➕ **Math Problem**: Solve rapid-fire math equations.
  - 🌪️ **Cyclone**: Stop the light exactly on the bullseye.
  - 🎈 **Balloon Inflate**: Pump the balloon to 100% to win—but don't wait too long!
  - 🪓 **Lumber Cut**: Coordinate with a partner to saw logs (2v2 focus).
  - 🥔 **Hot Potato**: Pass the bomb before it explodes (1v1 focus).
  - ✂️ **Rock Paper Scissors**: A classic showdown (1v1 focus).
  - 🔴 **Simon Says**: Repeat a growing sequence of lights and sounds.
  - 🔤 **Scrabble (Anagram Sprint)**: Unscramble letter tiles into valid words.
  - 🎨 **Screen Painting**: Swipe to cover the screen in paint before anyone else.
  - 🧩 **Perfection**: Drag shapes into their cutouts before the pop timer springs.
  - 📍 **Stake Your Claim**: Claim one of four territories on the grid. Bigger territories pay more, and a shared claim pays in full.
- **Automated Leaderboards:** Computes individual and team tallies instantly at the end of each round.

## Tech Stack

- **Framework:** [Colyseus](https://colyseus.io/)
- **Runtime:** Node.js
- **Language:** TypeScript
- **Client Sync:** Native Colyseus `@type` schema definitions

## Getting Started

### Prerequisites

- Node.js (v20 or higher recommended)
- npm or yarn

### Installation

1. Clone the repository:

   ```bash
   git clone https://github.com/your-username/fizzbuzz-server.git
   cd fizzbuzz-server
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Start the development server:
   ```bash
   npm start
   ```
   The server will typically start on `http://localhost:2567`.

### Simulated online players

Online rooms authenticate with Supabase JWTs. For local harness runs, start the server with `NODE_ENV=test` so `onAuth` accepts test-signed tokens, then connect simulated players:

```bash
ALLOW_DEV_TOOLS=1 NODE_ENV=test PORT=2567 npm start
npm run sim -- --players 6 --url ws://localhost:2567 --scenario ready
```

`--scenario` can be `ready`, `unready`, `leave`, `join-late`, `idle`, or `mixed`. Test-signed tokens are rejected unless `NODE_ENV` is exactly `test`.

### Production

```bash
npm ci
npm run build
NODE_ENV=production npm run start:prod
```

`PORT` (default `2567`), `NODE_ENV`, and `SHUTDOWN_GRACE_MS` (default `3000`) come from the environment. `GET /health` reports room and player counts and returns `503` once graceful shutdown starts. `GET /privacy` and `GET /account-deletion` serve the public privacy policy and account-deletion pages. Signed-in players delete their account with `DELETE /api/account`. A container image is defined in `Dockerfile` for hosts such as Colyseus Cloud or Fly.io.

## Architecture Overview

- **`src/rooms/LobbyRoom.ts`**: The core room where all players connect. Handles the wheel spinning, player readiness, mode selections, and phase transitions (chart -> wheel -> ready -> playing -> resolution).
- **Room codes:** Each live lobby gets a unique code from `1000` to `9999`. Reservations are per process, in memory. Running multiple server processes would need a shared store such as Redis or Colyseus presence to guarantee unique codes.
- **`src/rooms/schema/LobbyState.ts`**: The synchronized schema that tracks the players, scores, active game phase, and practice states.
- **`src/games/`**: Contains the isolated logic for each of the 13 mini-games, implementing the `IMiniGame` interface for consistent `onInit`, `onMessage`, `onTick`, and `onEnd` lifecycle hooks.

## License

MIT
