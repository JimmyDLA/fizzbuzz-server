import { SimulatedPlayer, type SimulatedBehavior } from "./simulatedPlayer";
import { parseSimArgs, simUsage, type SimScenario } from "./parseSimArgs";

const players: SimulatedPlayer[] = [];
let shuttingDown = false;

async function main(): Promise<void> {
  const args = parseSimArgs();
  if (args.help) {
    console.log(simUsage());
    return;
  }

  if (process.env.NODE_ENV !== "test") {
    console.warn("[sim] NODE_ENV is not \"test\". Test tokens are signed anyway, but the server will reject them unless it is also running with NODE_ENV=test.");
  }

  console.log(`[sim] connecting ${args.players} players to ${args.url} scenario=${args.scenario}`);
  installShutdownHandlers();

  if (args.scenario === "join-late") {
    await runJoinLate(args.players, args.url);
  } else {
    await runScenario(args.players, args.url, args.scenario);
  }

  if (args.scenario === "idle") {
    console.log("[sim] idle players seated; waiting for ready deadlines or Ctrl+C");
    await waitUntilInterrupted();
    return;
  }

  if (args.scenario === "ready" || args.scenario === "mixed") {
    console.log("[sim] players are in; waiting for matches or Ctrl+C");
    await waitUntilInterrupted();
    return;
  }

  await delay(1500);
  await shutdown(0);
}

async function runScenario(count: number, url: string, scenario: SimScenario): Promise<void> {
  for (let index = 0; index < count; index++) {
    const player = makePlayer(index, url, behaviorFor(scenario, index, count));
    players.push(player);
    await player.join();
  }

  if (scenario === "unready") {
    await delay(200);
    players[0]?.ready(false);
  }

  if (scenario === "leave") {
    await delay(200);
    await players[players.length - 1]?.leave();
  }
}

async function runJoinLate(count: number, url: string): Promise<void> {
  const early = Math.max(3, count - 1);
  for (let index = 0; index < early; index++) {
    const player = makePlayer(index, url, "ready");
    players.push(player);
    await player.join();
  }
  console.log("[sim] waiting for the ready-up countdown before the late join");
  await waitFor(() => players.some((player) => ((player.room?.state as { startsAt?: number } | undefined)?.startsAt ?? 0) > 0), 8000);
  if (count > early) {
    const late = makePlayer(early, url, "ready");
    players.push(late);
    await late.join();
    console.log("[sim] late player joined");
  }
}

function makePlayer(index: number, url: string, behavior: SimulatedBehavior): SimulatedPlayer {
  return new SimulatedPlayer({
    url,
    userId: `sim-user-${index + 1}`,
    displayName: `Sim${String(index + 1).padStart(2, "0")}`,
    behavior,
    playIndex: index,
  });
}

function behaviorFor(scenario: SimScenario, index: number, count: number): SimulatedBehavior {
  if (scenario === "idle") return "idle";
  if (scenario === "unready") return "ready";
  if (scenario === "leave") return "ready";
  if (scenario === "mixed") {
    if (index === count - 1) return "idle";
    return "play";
  }
  if (scenario === "ready") return "play";
  return "ready";
}

function installShutdownHandlers(): void {
  const stop = () => {
    void shutdown(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function shutdown(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[sim] shutting down simulated players");
  await Promise.all(players.map((player) => player.leave()));
  players.length = 0;
  process.exit(code);
}

async function waitUntilInterrupted(): Promise<void> {
  await new Promise<void>(() => undefined);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await delay(25);
  }
  throw new Error("timed out waiting for simulated scenario condition");
}

void main().catch(async (error) => {
  console.error("[sim] failed", error);
  await shutdown(1);
});
