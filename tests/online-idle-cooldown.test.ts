import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  ONLINE_IDLE_STRIKE_LIMIT,
  ONLINE_IDLE_STRIKE_WINDOW_MS,
  ONLINE_REQUEUE_COOLDOWN_MS,
} from "../src/online/onlineConstants";
import {
  formatRequeueCooldownMessage,
  getCooldownRemainingMs,
  recordIdleKick,
  resetOnlineIdleCooldownForTests,
  setOnlineIdleCooldownNowForTests,
} from "../src/online/onlineIdleCooldown";

describe("online idle cooldown registry", () => {
  afterEach(() => {
    resetOnlineIdleCooldownForTests();
  });

  it("starts a 5-minute cooldown on the 3rd idle kick inside 10 minutes", () => {
    let now = 1_000_000;
    setOnlineIdleCooldownNowForTests(() => now);

    assert.equal(recordIdleKick("user-a", now).cooldownUntil, null);
    now += 1_000;
    assert.equal(recordIdleKick("user-a", now).remainingMs, 0);
    now += 1_000;
    const third = recordIdleKick("user-a", now);
    assert.equal(ONLINE_IDLE_STRIKE_LIMIT, 3);
    assert.equal(third.remainingMs, ONLINE_REQUEUE_COOLDOWN_MS);
    assert.equal(third.cooldownUntil, now + ONLINE_REQUEUE_COOLDOWN_MS);
    assert.equal(getCooldownRemainingMs("user-a", now), ONLINE_REQUEUE_COOLDOWN_MS);

    now += ONLINE_REQUEUE_COOLDOWN_MS - 1;
    assert.equal(getCooldownRemainingMs("user-a", now), 1);
    now += 1;
    assert.equal(getCooldownRemainingMs("user-a", now), 0);
  });

  it("ignores idle kicks that fall outside the 10-minute strike window", () => {
    let now = 5_000_000;
    setOnlineIdleCooldownNowForTests(() => now);
    recordIdleKick("user-b", now);
    now += ONLINE_IDLE_STRIKE_WINDOW_MS;
    recordIdleKick("user-b", now);
    now += 1_000;
    const third = recordIdleKick("user-b", now);
    assert.equal(third.cooldownUntil, null);
    assert.equal(getCooldownRemainingMs("user-b", now), 0);
  });

  it("formats the remaining cooldown for the join error", () => {
    assert.equal(
      formatRequeueCooldownMessage(4 * 60_000 + 12_000),
      "You're on a short cooldown for not readying up. Try again in 4m 12s.",
    );
    assert.equal(
      formatRequeueCooldownMessage(5 * 60_000),
      "You're on a short cooldown for not readying up. Try again in 5m.",
    );
  });
});
