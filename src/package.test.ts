import assert from "node:assert/strict";
import { test } from "node:test";

import { channelOf, oldNodeRefusal, PACKAGE } from "./package.ts";

test("a prerelease version goes to next, a release to latest", () => {
  assert.equal(channelOf("2.0.0-rc.1"), "next");
  assert.equal(channelOf("2.0.0"), "latest");
});

test("the Node.js major version comes from the engines field of package.json", () => {
  assert.equal(PACKAGE.nodeMajor, 22);
});

test("an older Node.js is refused by name with the remedy, the required one and newer run", () => {
  assert.equal(oldNodeRefusal("20.19.0", 22), "c64-re-tools needs Node.js 22 or newer, and this is Node.js 20.19.0. Install Node.js 22 from https://nodejs.org/ and run the command again.");
  assert.equal(oldNodeRefusal("22.0.0", 22), undefined);
  assert.equal(oldNodeRefusal("26.1.0", 22), undefined);
  assert.equal(oldNodeRefusal(), undefined);
});
