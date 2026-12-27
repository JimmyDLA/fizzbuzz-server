export const SIM_SCENARIOS = ["ready", "unready", "leave", "join-late", "idle", "mixed"] as const;
export type SimScenario = (typeof SIM_SCENARIOS)[number];

export interface SimArgs {
  players: number;
  url: string;
  scenario: SimScenario;
  help: boolean;
}

const DEFAULT_PLAYERS = 6;
const DEFAULT_URL = "ws://localhost:2567";
const DEFAULT_SCENARIO: SimScenario = "ready";

export function parseSimArgs(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): SimArgs {
  const flags = parseFlags(argv);
  if (flags.help === "true" || flags.h === "true") {
    return { players: DEFAULT_PLAYERS, url: DEFAULT_URL, scenario: DEFAULT_SCENARIO, help: true };
  }

  const players = readPositiveInt(flags.players ?? env.SIM_PLAYERS, DEFAULT_PLAYERS, "players");
  const url = (flags.url ?? env.SIM_URL ?? DEFAULT_URL).trim() || DEFAULT_URL;
  const scenarioRaw = (flags.scenario ?? env.SIM_SCENARIO ?? DEFAULT_SCENARIO).trim();
  if (!isSimScenario(scenarioRaw)) {
    throw new Error(`Unknown scenario "${scenarioRaw}". Use one of: ${SIM_SCENARIOS.join(", ")}`);
  }
  return { players, url, scenario: scenarioRaw, help: false };
}

export function simUsage(): string {
  return [
    "Usage: npm run sim -- [--players N] [--url ws://localhost:2567] [--scenario ready]",
    "",
    "Connect simulated online players with NODE_ENV=test tokens.",
    "The local server must also run with NODE_ENV=test so onAuth accepts those tokens.",
    "",
    "Flags / env:",
    "  --players N          SIM_PLAYERS     player count (default 6)",
    "  --url URL            SIM_URL         ws:// or http:// server URL",
    "  --scenario NAME      SIM_SCENARIO    ready | unready | leave | join-late | idle | mixed",
    "  --help",
    "",
    "Example:",
    "  ALLOW_DEV_TOOLS=1 NODE_ENV=test PORT=2567 npm start",
    "  npm run sim -- --players 6 --url ws://localhost:2567 --scenario ready",
  ].join("\n");
}

function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      flags.help = "true";
      continue;
    }
    if (!token.startsWith("--")) continue;
    const trimmed = token.slice(2);
    const eq = trimmed.indexOf("=");
    if (eq >= 0) {
      flags[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[trimmed] = next;
      i += 1;
    } else {
      flags[trimmed] = "true";
    }
  }
  return flags;
}

function readPositiveInt(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function isSimScenario(value: string): value is SimScenario {
  return (SIM_SCENARIOS as readonly string[]).includes(value);
}

export function toHttpEndpoint(url: string): string {
  if (url.startsWith("ws://")) return `http://${url.slice("ws://".length)}`;
  if (url.startsWith("wss://")) return `https://${url.slice("wss://".length)}`;
  return url;
}
