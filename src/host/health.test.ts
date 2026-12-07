import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";

import { acceptsConnections } from "./health.ts";

test("a listener that accepts is healthy, and no port is not", async () => {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  assert.equal(await acceptsConnections(address.port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await acceptsConnections(address.port), false);
});
