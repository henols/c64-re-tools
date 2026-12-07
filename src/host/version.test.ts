import assert from "node:assert/strict";
import { test } from "node:test";

import { versionLine } from "./version.ts";

test("the version line carries service, protocol, VICE version and revision", () => {
  assert.deepEqual(JSON.parse(versionLine("2.1.0", 5, { major: 3, minor: 10, revision: 46290 })), { service: "2.1.0", protocol: 5, vice: "3.10", viceRevision: 46290 });
});

test("a VICE build without a revision gives null", () => {
  assert.equal(JSON.parse(versionLine("2.1.0", 5, { major: 3, minor: 10 })).viceRevision, null);
});
