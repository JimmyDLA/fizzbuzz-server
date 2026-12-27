import type { BroadcastableRoom } from "./roomStats";

export const SERVER_SHUTTING_DOWN_EVENT = "server_shutting_down";
export const SERVER_SHUTTING_DOWN_MESSAGE =
  "Server is restarting for an update. Please reconnect in a moment.";

export interface ShutdownNotice {
  type: typeof SERVER_SHUTTING_DOWN_EVENT;
  message: string;
  graceMs: number;
}

export interface ShutdownController {
  isShuttingDown(): boolean;
  markShuttingDown(): void;
}

export interface GracefulShutdownOptions {
  controller: ShutdownController;
  graceMs: number;
  listRooms: () => BroadcastableRoom[] | Promise<BroadcastableRoom[]>;
  shutdown: () => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  exit?: (code: number) => void;
  log?: (message: string) => void;
}

export function createShutdownController(): ShutdownController {
  let shuttingDown = false;
  return {
    isShuttingDown: () => shuttingDown,
    markShuttingDown: () => {
      shuttingDown = true;
    },
  };
}

export function shutdownNotice(graceMs: number): ShutdownNotice {
  return {
    type: SERVER_SHUTTING_DOWN_EVENT,
    message: SERVER_SHUTTING_DOWN_MESSAGE,
    graceMs,
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Warn every active room, wait out the grace window, then shut Colyseus down.
 * A second call is a no-op so SIGTERM and SIGINT cannot start two shutdowns.
 */
export async function runGracefulShutdown(options: GracefulShutdownOptions): Promise<void> {
  if (options.controller.isShuttingDown()) return;
  options.controller.markShuttingDown();

  const notice = shutdownNotice(options.graceMs);
  const rooms = await options.listRooms();
  for (const room of rooms) {
    room.broadcast(SERVER_SHUTTING_DOWN_EVENT, notice);
  }

  if (options.graceMs > 0) {
    await (options.sleep ?? defaultSleep)(options.graceMs);
  }

  await options.shutdown();
  options.exit?.(0);
}

export interface RegisterShutdownSignalsOptions extends GracefulShutdownOptions {
  signals?: NodeJS.Signals[];
  processRef?: NodeJS.Process;
}

/** Attach SIGTERM/SIGINT handlers. Returns a function that removes them. */
export function registerShutdownSignals(options: RegisterShutdownSignalsOptions): () => void {
  const processRef = options.processRef ?? process;
  const signals = options.signals ?? ["SIGTERM", "SIGINT"];
  const log = options.log ?? ((message: string) => console.log(message));

  const onSignal = (signal: NodeJS.Signals) => {
    log(`[GameServer] Received ${signal}, starting graceful shutdown`);
    void runGracefulShutdown(options).catch((err: unknown) => {
      console.error("[GameServer] Graceful shutdown failed", err);
      options.exit?.(1);
    });
  };

  for (const signal of signals) {
    processRef.on(signal, onSignal);
  }

  return () => {
    for (const signal of signals) {
      processRef.off(signal, onSignal);
    }
  };
}
