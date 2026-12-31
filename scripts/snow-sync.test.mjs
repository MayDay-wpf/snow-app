import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { issue, openStore, relay } from "../deploy/snow-sync/server.mjs";
import { synchronize } from "../src/main/snowSync/engine.ts";
import { connect, validate } from "../src/main/snowSync/transport.ts";

function device(path, dir) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE workspace_directories(directory_id TEXT,kind TEXT,path_state TEXT DEFAULT 'ok');
  CREATE TABLE deleted_conversations(conversation_id TEXT);
  CREATE TABLE sub_agent_sessions(conversation_id TEXT);
  CREATE TABLE workflow_node_sessions(conversation_id TEXT);
  CREATE TABLE chat_conversations(id TEXT PRIMARY KEY,conversation_id TEXT UNIQUE,directory_id TEXT,title TEXT DEFAULT '',summary TEXT DEFAULT '',status TEXT DEFAULT 'active',created_at TEXT DEFAULT '2026',updated_at TEXT,message_count INTEGER,last_message_preview TEXT,last_response_id TEXT,api_profile_name TEXT);
  CREATE TABLE chat_messages(id TEXT PRIMARY KEY,message_id TEXT UNIQUE,conversation_id TEXT,role TEXT,origin TEXT DEFAULT 'user',content TEXT,status TEXT DEFAULT 'sent',created_at TEXT DEFAULT '2026',tool_calls_json TEXT DEFAULT '[]',raw_json TEXT DEFAULT '{}',response_id TEXT DEFAULT '');`);
  db.prepare(
    "INSERT INTO workspace_directories(directory_id,kind) VALUES(?,'local')",
  ).run(dir);
  return db;
}
function message(db, cid, text) {
  db.prepare(
    `INSERT INTO chat_messages(id,conversation_id,role,content) VALUES(?,?,'user',?)`,
  ).run(
    String(
      BigInt(
        db.prepare("SELECT max(id) last FROM chat_messages").get().last ?? "0",
      ) + 1n,
    ).padStart(19, "0"),
    cid,
    text,
  );
}

test("two devices: encrypted append, resume, branches, active and deleted sessions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "snow-sync-"));
  const store = openStore(join(dir, "relay.db"));
  const server = relay(store).listen(0, "127.0.0.1");
  await once(server, "listening");
  const a = join(dir, "a.db"),
    b = join(dir, "b.db");
  const left = device(a, "work"),
    right = device(b, "home");
  t.after(() => {
    server.close();
    left.close();
    right.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = (id) => ({
    url: "http://127.0.0.1:" + server.address().port,
    projects: [{ directoryId: id, alias: "project" }],
    passphrase: "test-only high entropy secret",
    automatic: false,
    token: issue(store, id),
  });
  const A = config("work"),
    B = config("home");
  assert.throws(() => validate({ ...A, url: "http://example.org" }));
  assert.throws(() => validate({ ...A, projects: [] }));
  left.exec(`INSERT INTO chat_conversations(id,conversation_id,directory_id,title,summary,api_profile_name)
    VALUES('1','original','work','project title','context','private-profile'),('2','private','other','private','private','private');`);
  message(
    left,
    "original",
    "sensitive question @@image:data:image/png;base64,AAAA@@",
  );
  left.exec(
    "INSERT INTO chat_conversations(id,conversation_id,directory_id) VALUES('3','tombstone','work'); INSERT INTO deleted_conversations VALUES('tombstone');",
  );
  message(left, "tombstone", "stale data");
  message(left, "original", "assistant");
  message(left, "original", "result");
  message(left, "original", "compressed");
  const ids = left
    .prepare(
      "SELECT id FROM chat_messages WHERE conversation_id='original' ORDER BY id",
    )
    .all();
  left
    .prepare(
      "UPDATE chat_messages SET role='assistant',tool_calls_json=? WHERE id=?",
    )
    .run('[{"id":"x","name":"echo"}]', ids[1].id);
  left
    .prepare("UPDATE chat_messages SET role='tool',raw_json=? WHERE id=?")
    .run('[{"name":"echo","callId":"x","result":"secret output"}]', ids[2].id);
  left
    .prepare(
      "UPDATE chat_messages SET origin='internal',status='context_compaction',raw_json=? WHERE id=?",
    )
    .run(
      JSON.stringify({
        contextFold: { seq: 1, tier: 1, startId: ids[0].id, endId: ids[2].id },
      }),
      ids[3].id,
    );
  assert.equal((await synchronize(A, a)).pushed, 1);
  const first = store.prepare("SELECT * FROM events").all();
  assert.equal(first.length, 1);
  assert.ok(!Buffer.from(first[0].body).includes("sensitive"));
  assert.equal((await synchronize(A, a)).pushed, 0);
  left.exec(
    "INSERT INTO workspace_directories(directory_id,kind) VALUES('other','local')",
  );
  await assert.rejects(
    synchronize(
      { ...A, projects: [{ directoryId: "other", alias: "project" }] },
      a,
    ),
    /mapping mismatch/,
  );
  assert.equal(store.prepare("SELECT count(*) n FROM events").get().n, 1);
  assert.equal((await synchronize(B, b)).pulled, 1);
  const remote = right.prepare("SELECT * FROM chat_conversations").get();
  assert.equal(remote.directory_id, "home");
  assert.equal(remote.api_profile_name, null);
  const rows = right.prepare("SELECT * FROM chat_messages ORDER BY id").all();
  assert.equal(rows.length, 4);
  assert.ok(!rows[0].content.includes("base64"));
  assert.equal(JSON.parse(rows[1].tool_calls_json)[0].name, "echo");
  assert.equal(JSON.parse(rows[2].raw_json)[0].result, "secret output");
  assert.equal(JSON.parse(rows[3].raw_json).contextFold.startId, rows[0].id);
  assert.notEqual(rows[0].id, ids[0].id);
  message(right, remote.conversation_id, "continue at home");
  await synchronize(B, b);
  const client = await connect(A);
  const path = first[0].project + "/" + first[0].thread;
  const delta = await client.pull(path + "/2");
  assert.equal(delta.messages.length, 1);
  assert.equal(delta.messages[0].content, "continue at home");
  await client.push(path + "/2", JSON.stringify(delta));
  await assert.rejects(client.push(path + "/2", "{}"), /409/);
  assert.equal((await synchronize(A, a, () => true)).skipped, 1);
  assert.equal((await synchronize(A, a)).pulled, 1);
  message(left, "original", "work offline");
  message(right, remote.conversation_id, "home offline");
  await synchronize(A, a);
  assert.equal((await synchronize(B, b)).branches, 1);
  assert.equal((await synchronize(A, a)).pulled, 1);
  for (const db of [left, right]) {
    assert.equal(
      db
        .prepare(
          "SELECT count(distinct conversation_id) n FROM chat_messages WHERE content LIKE '%offline'",
        )
        .get().n,
      2,
    );
  }
  right
    .prepare("DELETE FROM chat_conversations WHERE conversation_id=?")
    .run(remote.conversation_id);
  right.exec("UPDATE chat_conversations SET status='archived'");
  message(left, "original", "new");
  await synchronize(A, a);
  assert.equal((await synchronize(B, b)).pulled, 0);
  assert.equal(
    right
      .prepare(
        "SELECT count(*) n FROM chat_conversations WHERE status='active'",
      )
      .get().n,
    0,
  );
  await assert.rejects(
    connect({ ...A, passphrase: "wrong password for testing" }),
    /403/,
  );
  store.exec("DELETE FROM devices WHERE name='home'");
  await assert.rejects(connect(B), /401/);
  store.exec("UPDATE events SET body=zeroblob(40) WHERE rev=1");
  await assert.rejects(client.pull(path + "/1"));
});

test("a lost acknowledgement and a concurrent turn don't duplicate or overwrite history", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "snow-sync-retry-"));
  const db = openStore(join(root, "cloud.sqlite"));
  const server = relay(db).listen(0, "127.0.0.1");
  await once(server, "listening");
  const path = join(root, "client.sqlite");
  const client = device(path, "dir");
  const other = join(root, "other.sqlite");
  const second = device(other, "elsewhere");
  t.after(() => {
    server.close();
    db.close();
    client.close();
    second.close();
    rmSync(root, { recursive: true, force: true });
  });
  const config = {
    url: "http://127.0.0.1:" + server.address().port,
    projects: [{ directoryId: "dir", alias: "project" }],
    token: issue(db, "one"),
    passphrase: "example long passphrase",
    automatic: false,
  };
  client.exec(
    "INSERT INTO chat_conversations(id,conversation_id,directory_id) VALUES('id','chat','dir')",
  );
  message(client, "chat", "first");
  await synchronize(config, path);
  const link = client.prepare("SELECT * FROM snow_sync_links").get();
  message(client, "chat", "second");
  await synchronize(config, path);
  client
    .prepare("UPDATE snow_sync_links SET rev=?,count=?,prefix=?,digest=?")
    .run(link.rev, link.count, link.prefix, link.digest);
  message(client, "chat", "third");
  const result = await synchronize(config, path);
  assert.equal(result.pushed, 1);
  assert.equal(result.branches, 0);
  assert.equal(db.prepare("SELECT count(*) n FROM events").get().n, 3);
  assert.equal(
    client.prepare("SELECT count(*) n FROM chat_messages").get().n,
    3,
  );
  const B = {
    ...config,
    token: issue(db, "two"),
    projects: [{ directoryId: "elsewhere", alias: "project" }],
  };
  let calls = 0;
  await assert.rejects(
    synchronize(B, other, () => ++calls >= 3),
    /busy/,
  );
  assert.equal(
    second.prepare("SELECT count(*) n FROM chat_messages").get().n,
    0,
  );
  assert.equal((await synchronize(B, other)).pulled, 1);
  // We lost the ACK for the third turn. The peer has already read that turn
  // and added another one. This is a continuation, not a competing branch.
  const remote = second
    .prepare("SELECT conversation_id FROM chat_conversations")
    .get();
  message(second, remote.conversation_id, "fourth");
  await synchronize(B, other);
  client
    .prepare("UPDATE snow_sync_links SET rev=?,count=?,prefix=?,digest=?")
    .run(link.rev, link.count, link.prefix, link.digest);
  const resumed = await synchronize(config, path);
  assert.equal(resumed.branches, 0);
  assert.equal(resumed.pulled, 1);
  assert.equal(
    client.prepare("SELECT count(*) n FROM chat_messages").get().n,
    4,
  );
  client.exec("DELETE FROM chat_messages WHERE content IN ('third','fourth')");
  assert.equal((await synchronize(config, path)).branches, 1);
  assert.equal((await synchronize(config, path)).pulled, 0);
  assert.equal(
    client.prepare("SELECT count(*) n FROM chat_messages").get().n,
    2,
  );
});

test("a dropped PUT response retries the same encrypted event just once", async (t) => {
  const db = openStore(":memory:");
  const server = relay(db).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    db.close();
  });
  const client = await connect({
    url: "http://127.0.0.1:" + server.address().port,
    token: issue(db, "client"),
    passphrase: "test-only passphrase",
    automatic: false,
    projects: [{ directoryId: "dir", alias: "app" }],
  });
  const project = client.project("app");
  const path = `${project}/${"a".repeat(64)}/1`;
  const bodies = [];
  let reads = 0;
  server.prependListener("request", (req, res) => {
    if (req.method === "PUT") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => bodies.push(Buffer.concat(chunks)));
      if (!bodies.length) {
        // The real relay has committed by the time it sends the response.
        res.end = () => res.destroy();
      }
    } else {
      reads++;
      res.end = () => res.destroy();
    }
  });
  await client.push(path, '{"messages":[]}');
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1], bodies[0]);
  assert.equal(db.prepare("SELECT count(*) n FROM events").get().n, 1);
  await assert.rejects(client.heads(project), /fetch failed/);
  assert.equal(reads, 2);
});

test("a reset GET keeps its deadline and stops on an HTTP error", async (t) => {
  const attempts = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    attempts.push(init);
    if (attempts.length === 1) {
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    }
    return new Response(null, { status: 401 });
  });
  await assert.rejects(
    connect({
      url: "https://relay.example.com",
      token: "a".repeat(43),
      passphrase: "test-only passphrase",
      automatic: false,
      projects: [{ directoryId: "dir", alias: "app" }],
    }),
    /HTTP 401/,
  );
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].method, "GET");
  assert.ok(attempts[0].signal instanceof AbortSignal);
  assert.equal(attempts[1].signal, attempts[0].signal);
});
