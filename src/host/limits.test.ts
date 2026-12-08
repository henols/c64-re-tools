import assert from "node:assert/strict";
import { test } from "node:test";

import { describeLimits, readLimits } from "./limits.ts";

test("without variables the limits are the defaults", () => {
  assert.deepEqual(readLimits({}), { maxSessions: 4, idleTimeoutMs: 900_000, sessionMaxMs: 14_400_000 });
});

test("the variables set the limits and 0 means no limit", () => {
  const limits = readLimits({ C64RT_MAX_SESSIONS: "0", C64RT_IDLE_TIMEOUT_S: "30", C64RT_SESSION_MAX_S: "0" });
  assert.deepEqual(limits, { maxSessions: 0, idleTimeoutMs: 30_000, sessionMaxMs: 0 });
  assert.equal(describeLimits(limits), "limits: no limit, idle 30 s, session time no limit");
});

test("a value that is not a whole number names its variable", () => {
  for (const [name, value] of [["C64RT_MAX_SESSIONS", "two"], ["C64RT_IDLE_TIMEOUT_S", "-1"], ["C64RT_SESSION_MAX_S", "1.5"]] as const) {
    assert.throws(() => readLimits({ [name]: value }), new RegExp(name));
  }
});
