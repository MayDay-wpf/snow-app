import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { issue, openStore, relay } from "./server.mjs";

test("only initialize a dedicated relay database", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "snow-relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "app.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE chat_conversations(id TEXT)");
  db.close();
  assert.throws(() => openStore(path), /dedicated/);
});

test("device authorization, atomic appends, retries and revocation", async (t) => {
  const db = openStore(":memory:");
  const server = relay(db).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    db.close();
  });
  const url = "http://127.0.0.1:" + server.address().port + "/v1/";
  const a = issue(db, "office");
  const b = issue(db, "home");
  assert.notEqual(a, b);
  assert.notEqual(
    db.prepare("SELECT hash FROM devices WHERE name='office'").get().hash,
    a,
  );
  const proof = "a".repeat(64);
  const headers = (token) => ({
    authorization: "Bearer " + token,
    "x-snow-proof": proof,
  });
  assert.equal((await fetch(url + "vault")).status, 401);
  const init = (token, key) =>
    fetch(url + "vault", {
      method: "PUT",
      headers: { ...headers(token), "x-snow-proof": key },
    });
  assert.equal((await init(a, proof)).status, 200);
  assert.equal((await init(b, "b".repeat(64))).status, 403);
  const path = url + "1".repeat(64) + "/" + "2".repeat(64) + "/";
  const write = (token, rev, tag, body = Buffer.alloc(48, 1)) =>
    fetch(path + rev, {
      method: "PUT",
      headers: { ...headers(token), "x-snow-tag": tag },
      body,
    });
  const first = "3".repeat(64),
    second = "4".repeat(64);
  assert.equal((await write(a, 1, first, Buffer.alloc(28))).status, 400);
  assert.equal((await write(a, 2, first)).status, 409);
  const race = await Promise.all([write(a, 1, first), write(b, 1, second)]);
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
  const accepted = race[0].status === 201 ? first : second;
  assert.equal((await write(b, 1, accepted, Buffer.alloc(48, 2))).status, 200);
  const get = (token) => fetch(path + 1, { headers: headers(token) });
  const stored = await get(b);
  assert.equal(stored.headers.get("x-snow-tag"), accepted);
  assert.deepEqual(
    Buffer.from(await stored.arrayBuffer()),
    Buffer.alloc(48, 1),
  );
  db.exec("DELETE FROM devices WHERE name='office'");
  assert.equal((await get(a)).status, 401);
  assert.equal((await get(b)).status, 200);
});
