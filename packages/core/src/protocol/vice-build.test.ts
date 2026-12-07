import assert from "node:assert/strict";
import { test } from "node:test";

import { checkViceBuild, tokenMatches } from "./messages.ts";

test("a VICE build older than r45971 is refused, and the override admits it", () => {
  assert.equal(checkViceBuild(undefined, {}), undefined);
  assert.equal(checkViceBuild({ major: 3, minor: 10, revision: 45971 }, {}), undefined);
  assert.equal(checkViceBuild({ major: 3, minor: 11 }, {}), undefined);
  assert.equal(checkViceBuild({ major: 3, minor: 10, revision: 45970 }, {})?.code, "installation-incomplete");
  assert.equal(checkViceBuild({ major: 3, minor: 10 }, {}), undefined);
  assert.equal(checkViceBuild({ major: 3, minor: 9 }, {}), undefined);
  assert.equal(checkViceBuild({ major: 3, minor: 10, revision: 45970 }, { C64RT_ALLOW_OLD_VICE: "1" }), undefined);
});

test("a token matches only an equal token", () => {
  assert.equal(tokenMatches("abc", "abc"), true);
  assert.equal(tokenMatches("abd", "abc"), false);
  assert.equal(tokenMatches(undefined, "abc"), false);
});
