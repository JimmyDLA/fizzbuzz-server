import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import {
  SERVER_SHUTTING_DOWN_EVENT,
  SERVER_SHUTTING_DOWN_MESSAGE,
  createShutdownController,
  registerShutdownSignals,
  runGracefulShutdown,
} from "../src/shutdown";

function fakeRoom() {
  const broadcasts: Array<{ type: string; message: unknown }> = [];
  return {
    broadcasts,
    broadcast(type: string, message: unknown) {
      broadcasts.push({ type, message });
    },
  };
}

describe("graceful shutdown", () => {
  it("marks shutting down, warns every room, waits the grace delay, then shuts down", async () => {
    const controller = createShutdownController();
    const lobby = fakeRoom();
    const practice = fakeRoom();
    const order: string[] = [];
    let slept = -1;

    await runGracefulShutdown({
      controller,
      graceMs: 3000,
      listRooms: () => {
        order.push("list");
        assert.equal(controller.isShuttingDown(), true);
        return [lobby, practice];
      },
      sleep: async (ms) => {
        slept = ms;
        order.push("sleep");
      },
      shutdown: async () => {
        order.push("shutdown");
      },
      exit: (code) => {
        order.push(`exit:${code}`);
      },
    });

    const notice = {
      type: SERVER_SHUTTING_DOWN_EVENT,
      message: SERVER_SHUTTING_DOWN_MESSAGE,
      graceMs: 3000,
    };
    assert.deepEqual(lobby.broadcasts, [{ type: SERVER_SHUTTING_DOWN_EVENT, message: notice }]);
    assert.deepEqual(practice.broadcasts, [{ type: SERVER_SHUTTING_DOWN_EVENT, message: notice }]);
    assert.equal(slept, 3000);
    assert.deepEqual(order, ["list", "sleep", "shutdown", "exit:0"]);
    assert.equal(controller.isShuttingDown(), true);
  });

  it("skips the grace delay when SHUTDOWN_GRACE_MS is 0", async () => {
    const controller = createShutdownController();
    let slept = false;
    let shutDown = false;
    await runGracefulShutdown({
      controller,
      graceMs: 0,
      listRooms: () => [fakeRoom()],
      sleep: async () => {
        slept = true;
      },
      shutdown: async () => {
        shutDown = true;
      },
    });
    assert.equal(slept, false);
    assert.equal(shutDown, true);
  });

  it("ignores a second shutdown request", async () => {
    const controller = createShutdownController();
    const room = fakeRoom();
    let shutdowns = 0;
    const options = {
      controller,
      graceMs: 0,
      listRooms: () => [room],
      shutdown: async () => {
        shutdowns += 1;
      },
    };
    await runGracefulShutdown(options);
    await runGracefulShutdown(options);
    assert.equal(shutdowns, 1);
    assert.equal(room.broadcasts.length, 1);
  });

  it("starts shutdown from SIGTERM and SIGINT", async () => {
    const controller = createShutdownController();
    const room = fakeRoom();
    const processRef = new EventEmitter() as NodeJS.Process;
    let shutDown = false;
    const unregister = registerShutdownSignals({
      controller,
      graceMs: 0,
      listRooms: () => [room],
      shutdown: async () => {
        shutDown = true;
      },
      processRef,
      log: () => undefined,
    });

    processRef.emit("SIGTERM");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(controller.isShuttingDown(), true);
    assert.equal(room.broadcasts.length, 1);
    assert.equal(shutDown, true);

    processRef.emit("SIGINT");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(room.broadcasts.length, 1);
    unregister();
  });
});
