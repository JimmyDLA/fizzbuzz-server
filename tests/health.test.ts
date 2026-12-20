import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { describe, it } from "node:test";
import { createHttpApp } from "../src/httpApp";
import { aggregateRoomStats } from "../src/roomStats";

interface HealthBody {
  status: string;
  uptimeSeconds: number;
  rooms: number;
  players: number;
  shuttingDown: boolean;
}

async function withServer(
  app: ReturnType<typeof createHttpApp>,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP port");
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    await closeServer(server);
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function getHealth(base: string): Promise<{ status: number; body: HealthBody }> {
  const response = await fetch(`${base}/health`);
  return { status: response.status, body: (await response.json()) as HealthBody };
}

describe("GET /health", () => {
  it("returns 200 with live room and player counts", async () => {
    const startedAt = 1_000_000;
    const app = createHttpApp({
      startedAt,
      now: () => startedAt + 4500,
      getRoomStats: async () => ({ rooms: 2, players: 5 }),
    });
    await withServer(app, async (base) => {
      const result = await getHealth(base);
      assert.equal(result.status, 200);
      assert.deepEqual(result.body, {
        status: "ok",
        uptimeSeconds: 4,
        rooms: 2,
        players: 5,
        shuttingDown: false,
      });
    });
  });

  it("returns 503 once graceful shutdown has started", async () => {
    let shuttingDown = false;
    const app = createHttpApp({
      getRoomStats: async () => ({ rooms: 1, players: 3 }),
      isShuttingDown: () => shuttingDown,
    });
    await withServer(app, async (base) => {
      const healthy = await getHealth(base);
      assert.equal(healthy.status, 200);
      assert.equal(healthy.body.status, "ok");
      assert.equal(healthy.body.shuttingDown, false);

      shuttingDown = true;
      const draining = await getHealth(base);
      assert.equal(draining.status, 503);
      assert.deepEqual(
        {
          status: draining.body.status,
          rooms: draining.body.rooms,
          players: draining.body.players,
          shuttingDown: draining.body.shuttingDown,
        },
        { status: "shutting_down", rooms: 1, players: 3, shuttingDown: true },
      );
    });
  });

  it("does not serve the removed self-hosted /auth routes", async () => {
    await withServer(createHttpApp(), async (base) => {
      const login = await fetch(`${base}/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "user@example.com", password: "password123" }),
      });
      assert.equal(login.status, 404);
      const me = await fetch(`${base}/auth/me`);
      assert.equal(me.status, 404);
    });
  });

  it("aggregates room listings into room and player counts", () => {
    assert.deepEqual(aggregateRoomStats([]), { rooms: 0, players: 0 });
    assert.deepEqual(
      aggregateRoomStats([{ clients: 4 }, { clients: 1 }, { clients: 0 }, {}]),
      { rooms: 4, players: 5 },
    );
  });
});
