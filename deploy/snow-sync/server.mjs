// Single-user, ciphertext-only relay. Bind to loopback behind a TLS reverse proxy.
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const digest = (token) => createHash("sha256").update(token).digest("hex");
const limit = 16 * 1024 * 1024;
export function openStore(path) {
  const db = new DatabaseSync(path);
  // Refuse to initialize the relay inside an application or unrelated database.
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    )
    .all();
  if (
    tables.some(({ name }) => !["vault", "devices", "events"].includes(name))
  ) {
    db.close();
    throw Error("Use a dedicated Snow Sync database");
  }
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS vault(singleton INTEGER PRIMARY KEY CHECK(singleton=1), salt TEXT NOT NULL, proof TEXT);
    CREATE TABLE IF NOT EXISTS devices(name TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS events(
      project TEXT NOT NULL, thread TEXT NOT NULL, rev INTEGER NOT NULL,
      tag TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(project,thread,rev)
    ) WITHOUT ROWID;`);
  db.prepare("INSERT OR IGNORE INTO vault VALUES(1,?,NULL)").run(
    randomBytes(32).toString("hex"),
  );
  return db;
}
export function issue(db, name) {
  if (!name?.trim() || name.length > 100)
    throw Error("Expected a unique device name");
  const token = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO devices VALUES (?,?)").run(name, digest(token));
  return token;
}

export function relay(db) {
  const device = db.prepare("SELECT 1 FROM devices WHERE hash=?");
  const manifest = db.prepare(
    "SELECT thread,max(rev) rev FROM events WHERE project=? GROUP BY thread",
  );
  const read = db.prepare(
    "SELECT tag, body FROM events WHERE project=? AND thread=? AND rev=?",
  );
  // A single SQLite write arbitrates concurrent devices, including other relay processes.
  const write = db.prepare(`INSERT INTO events SELECT ?,?,?,?,?
    WHERE ? = (SELECT COALESCE(max(rev),0)+1 FROM events WHERE project=? AND thread=?)`);
  return createServer({ requestTimeout: 30000 }, async (req, res) => {
    const reply = (code, data = "") => {
      res.writeHead(code, {
        "Cache-Control": "no-store",
        "Content-Type": Buffer.isBuffer(data)
          ? "application/octet-stream"
          : "application/json",
      });
      res.end(data);
    };
    try {
      if (req.method === "GET" && req.url === "/health")
        return reply(200, '{"ok":true}');
      const auth = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
        req.headers.authorization ?? "",
      );
      if (!auth || !device.get(digest(auth[1]))) return reply(401);
      if (req.method === "GET" && req.url === "/v1/vault")
        return reply(
          200,
          JSON.stringify(db.prepare("SELECT salt FROM vault").get()),
        );
      const proof = req.headers["x-snow-proof"];
      if (typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof))
        return reply(403);
      if (req.method === "PUT" && req.url === "/v1/vault")
        db.prepare("UPDATE vault SET proof=? WHERE proof IS NULL").run(
          digest(proof),
        );
      if (!db.prepare("SELECT 1 FROM vault WHERE proof=?").get(digest(proof)))
        return reply(403);
      if (req.method === "PUT" && req.url === "/v1/vault") return reply(200);
      const match =
        /^\/v1\/([a-f0-9]{64})(?:\/([a-f0-9]{64})\/([1-9]\d{0,8}))?$/.exec(
          req.url,
        );
      if (!match) return reply(404);
      const [, project, thread, raw] = match;
      const rev = Number(raw);
      if (req.method === "GET") {
        if (!thread) return reply(200, JSON.stringify(manifest.all(project)));
        const row = read.get(project, thread, rev);
        if (!row) return reply(404);
        res.setHeader("X-Snow-Tag", row.tag);
        return reply(200, Buffer.from(row.body));
      }
      if (req.method !== "PUT" || !thread) return reply(405);
      const tag = req.headers["x-snow-tag"];
      if (typeof tag !== "string" || !/^[0-9a-f]{64}$/.test(tag))
        return reply(400);
      if (Number(req.headers["content-length"]) > limit) return reply(413);
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > limit) return reply(413);
        chunks.push(chunk);
      }
      if (bytes < 29) return reply(400);
      // The device may have been revoked while streaming the request body.
      if (!device.get(digest(auth[1]))) return reply(401);
      const result = write.run(
        project,
        thread,
        rev,
        tag,
        Buffer.concat(chunks),
        rev,
        project,
        thread,
      );
      if (result.changes) return reply(201);
      // A retry can have a different nonce. Never replace the original ciphertext.
      return reply(read.get(project, thread, rev)?.tag === tag ? 200 : 409);
    } catch {
      if (!res.headersSent) reply(500);
    }
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.umask(0o077);
  const db = openStore(process.env.SNOW_SYNC_DB || "snow-sync.sqlite");
  const [, , cmd, name] = process.argv;
  if (cmd === "add") console.log(issue(db, name));
  else if (cmd === "revoke" && name)
    console.log(
      db.prepare("DELETE FROM devices WHERE name=?").run(name).changes,
    );
  else if (cmd === "list")
    console.log(db.prepare("SELECT name FROM devices").all());
  else if (cmd === "serve") {
    const port = Number(process.env.PORT || 7345);
    relay(db).listen(port, "127.0.0.1", () =>
      console.log("Snow Sync listening on loopback port", port),
    );
  } else
    throw Error("Usage: node server.mjs serve | add NAME | list | revoke NAME");
}
