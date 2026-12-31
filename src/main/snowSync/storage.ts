import { createHash, randomBytes, randomUUID, randomInt } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Message = {
  role: string;
  origin: string;
  content: string;
  status: string;
  created_at: string;
  tool_calls_json: string;
  raw_json: string;
  response_id: string;
};
export interface History {
  title: string;
  summary: string;
  created_at: string;
  messages: Message[];
}
export interface Link {
  project: string;
  thread: string;
  cid: string;
  rev: number;
  count: number;
  prefix: string;
  digest: string;
}
export const hash = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
const newThread = () => randomBytes(32).toString("hex");
export function baseline(
  project: string,
  cid: string,
  thread = newThread(),
): Link {
  return {
    project,
    thread,
    cid,
    rev: 0,
    count: 0,
    prefix: hash([]),
    digest: "",
  };
}
export function advance(link: Link, h: History): Link {
  return {
    ...link,
    rev: link.rev + 1,
    count: h.messages.length,
    prefix: hash(h.messages),
    digest: hash(h),
  };
}

// Local references must never expand against another machine's files or commands.
const portable = (s: string) =>
  s
    .replace(
      /@@(?:image|media|file|file-selection|command|workflow|conversation|review|element|annotation|selection|quote|text-snippet):[\s\S]*?@@/g,
      "[local reference omitted]",
    )
    .replace(/data:[\w.+/-]+;base64,[\w+/=]+/gi, "[attachment omitted]");
function normalize(m: Message, index: Map<string, number>): Message {
  let raw_json = "{}";
  if (m.role === "tool" && m.raw_json && m.raw_json !== "{}") {
    const results = JSON.parse(m.raw_json);
    if (!Array.isArray(results)) throw Error("Invalid tool history");
    raw_json = JSON.stringify(
      results.map(({ name, callId, result }) => ({
        name,
        callId,
        result: portable(String(result ?? "")),
      })),
    );
  }
  if (m.status === "context_compaction") {
    const fold = JSON.parse(m.raw_json || "{}").contextFold;
    if (fold) {
      const start = index.get(fold.startId),
        end = index.get(fold.endId);
      if (start == null || end == null || start > end)
        throw Error("Invalid context fold");
      raw_json = JSON.stringify({
        contextFold: { seq: fold.seq, tier: fold.tier, start, end },
      });
    }
  }
  // Do not copy provider payloads, thinking blocks, credentials, or checkpoint paths.
  const calls = JSON.parse(m.tool_calls_json || "[]") ?? [];
  if (!Array.isArray(calls)) throw Error("Invalid tool calls");
  return {
    role: m.role,
    origin: m.origin,
    content: portable(m.content),
    status: m.status,
    created_at: m.created_at,
    tool_calls_json: JSON.stringify(calls, (_, v) =>
      typeof v === "string" ? portable(v) : v,
    ),
    raw_json,
    response_id: m.response_id,
  };
}
const selection = `SELECT conversation_id cid,title,summary,created_at FROM chat_conversations c
 WHERE directory_id=? AND status IN ('active','pin')
 AND NOT EXISTS(SELECT 1 FROM deleted_conversations d WHERE d.conversation_id=c.conversation_id)
 AND NOT EXISTS(SELECT 1 FROM sub_agent_sessions s WHERE s.conversation_id=c.conversation_id)
 AND NOT EXISTS(SELECT 1 FROM workflow_node_sessions w WHERE w.conversation_id=c.conversation_id)`;

export function localStore(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS snow_sync_projects (
      project TEXT PRIMARY KEY NOT NULL, directory_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS snow_sync_links (
      project TEXT NOT NULL,thread TEXT NOT NULL,cid TEXT NOT NULL,rev INTEGER NOT NULL,
      count INTEGER NOT NULL,prefix TEXT NOT NULL,digest TEXT NOT NULL,
      PRIMARY KEY(project,thread), UNIQUE(project,cid))`);
  const save = (l: Link) =>
    db
      .prepare(
        `INSERT INTO snow_sync_links VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(project,thread) DO UPDATE SET cid=excluded.cid,rev=excluded.rev,
    count=excluded.count,prefix=excluded.prefix,digest=excluded.digest`,
      )
      .run(l.project, l.thread, l.cid, l.rev, l.count, l.prefix, l.digest);
  function tx<T>(fn: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const v = fn();
      db.exec("COMMIT");
      return v;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function read(dir: string, cid: string): History | undefined {
    // Metadata and messages must describe the same point in time.
    if (db.isTransaction) return snapshot(dir, cid);
    db.exec("BEGIN");
    try {
      return snapshot(dir, cid);
    } finally {
      db.exec("ROLLBACK");
    }
  }
  function snapshot(dir: string, cid: string): History | undefined {
    const c = db.prepare(selection + " AND c.conversation_id=?").get(dir, cid);
    if (!c) return;
    const rows = db
      .prepare(
        `SELECT id,role,origin,content,status,created_at,tool_calls_json,raw_json,response_id
      FROM chat_messages WHERE conversation_id=? ORDER BY id`,
      )
      .all(cid) as (Message & { id: string })[];
    if (
      rows.some((m) =>
        [
          "pending",
          "running",
          "generating",
          "streaming",
          "in_progress",
        ].includes(m.status),
      )
    )
      return;
    const ids = new Map(rows.map((m, i) => [m.id, i]));
    return {
      title: portable(String(c.title)),
      summary: portable(String(c.summary)),
      created_at: String(c.created_at),
      messages: rows.map((m) => normalize(m, ids)),
    };
  }
  function checkMapping(project: string, dir: string) {
    if (
      !db
        .prepare(
          `SELECT 1 FROM snow_sync_projects p JOIN workspace_directories w USING(directory_id)
           WHERE p.project=? AND p.directory_id=? AND w.kind='local'
           AND w.path_state IN ('','unknown','ok')`,
        )
        .get(project, dir)
    )
      throw Error("Project mapping mismatch");
  }
  function links(project: string, dir: string) {
    // Never silently repoint an existing remote alias at a different project.
    db.prepare("INSERT OR IGNORE INTO snow_sync_projects VALUES(?,?)").run(
      project,
      dir,
    );
    checkMapping(project, dir);
    // No cascading delete: a missing mapped conversation is a durable local tombstone.
    const known = db
      .prepare("SELECT * FROM snow_sync_links WHERE project=?")
      .all(project) as unknown as Link[];
    const mapped = new Set(known.map((l) => l.cid));
    for (const row of db.prepare(selection).all(dir)) {
      const cid = String(row.cid);
      if (!mapped.has(cid)) {
        const l = baseline(project, cid);
        save(l);
        known.push(l);
      }
    }
    return known;
  }
  function append(
    dir: string,
    link: Link,
    h: History,
    from: number,
    fresh: boolean,
  ) {
    checkMapping(link.project, dir);
    const cid = link.cid;
    if (fresh)
      db.prepare(
        `INSERT INTO chat_conversations(id,conversation_id,directory_id,created_at) VALUES(?,?,?,?)`,
      ).run(randomUUID(), cid, dir, h.created_at);
    const ids = db
      .prepare(
        "SELECT id FROM chat_messages WHERE conversation_id=? ORDER BY id",
      )
      .all(cid)
      .map((r) => String(r.id));
    if (ids.length !== from) throw Error("Conversation changed");
    // Snow compares message IDs lexically. Imported rows precede future local snowflakes.
    let next =
      (BigInt(Date.now() - 1704067200000 - 60000) << 22n) +
      BigInt(randomInt(1 << 22));
    const last = BigInt(ids.at(-1) ?? "0");
    if (last >= next) next = last + 1n;
    const insert =
      db.prepare(`INSERT INTO chat_messages(id,message_id,conversation_id,role,origin,content,status,created_at,tool_calls_json,raw_json,response_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    const exists = db.prepare("SELECT 1 FROM chat_messages WHERE id=?");
    for (const m of h.messages.slice(from)) {
      if (
        !["user", "assistant", "tool", "developer", "system"].includes(m.role)
      )
        throw Error("Invalid history role");
      let id: string;
      do {
        id = String(next++).padStart(19, "0");
      } while (exists.get(id));
      let raw = m.raw_json;
      const fold = JSON.parse(raw).contextFold;
      if (fold) {
        const { seq, tier, start, end } = fold;
        if (!ids[start] || !ids[end]) throw Error("Invalid fold range");
        raw = JSON.stringify({
          contextFold: { seq, tier, startId: ids[start], endId: ids[end] },
        });
      }
      insert.run(
        id,
        randomUUID(),
        cid,
        m.role,
        m.origin,
        m.content,
        m.status,
        m.created_at,
        m.tool_calls_json,
        raw,
        m.response_id,
      );
      ids.push(id);
    }
    db.prepare(
      `UPDATE chat_conversations SET title=?, summary=?,message_count=?,last_message_preview=?,
      last_response_id='',updated_at=datetime('now','localtime') WHERE conversation_id=?`,
    ).run(
      h.title,
      h.summary,
      ids.length,
      h.messages.at(-1)?.content.slice(0, 180) ?? "",
      cid,
    );
    if (hash(read(dir, cid)) !== link.digest)
      throw Error("Invalid imported history");
    save(link);
  }
  function markBranch(cid: string) {
    db.prepare(
      "UPDATE chat_conversations SET title='[Sync fork] '||title WHERE conversation_id=?",
    ).run(cid);
  }
  return { read, links, save, tx, append, markBranch, close: () => db.close() };
}
