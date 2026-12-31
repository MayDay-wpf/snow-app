import { randomUUID } from "node:crypto";
import {
  connect,
  validate,
  SyncHttpError,
  type SyncConfig,
} from "./transport.ts";
import {
  advance,
  baseline,
  hash,
  localStore,
  type History,
  type Link,
} from "./storage.ts";

type Remote = Awaited<ReturnType<typeof connect>>;
const eventPath = (link: Link) =>
  [link.project, link.thread, link.rev + 1].join("/");

async function download(
  remote: Remote,
  link: Link,
  head: number,
  local?: History,
) {
  // A lost acknowledgement can leave us with a local tail which is already
  // present remotely. Compare the acknowledged snapshot before forking it.
  const prefix = local?.messages.slice(0, link.count) ?? [];
  const digest = local && hash(local);
  let history: History | undefined;
  let shared = digest === link.digest;
  if (local && hash(prefix) !== link.prefix) {
    // A local rollback invalidated the common prefix. Rebuild the other copy.
    link = baseline(link.project, link.cid, link.thread);
  } else if (local) {
    history = { ...local, messages: prefix };
  }
  while (link.rev < head) {
    const event = await remote.pull(eventPath(link));
    if (event.base !== link.digest || !Array.isArray(event.messages))
      throw Error("History chain mismatch");
    history = {
      title: event.title,
      summary: event.summary,
      created_at: event.created_at,
      messages: (history?.messages ?? []).concat(event.messages),
    };
    link = advance(link, history);
    if (link.digest !== event.digest) throw Error("History checksum mismatch");
    if (link.digest === digest) shared = true;
  }
  if (!history) throw Error("Missing history");
  return { link, history, shared };
}

export async function synchronize(
  config: SyncConfig,
  path: string,
  busy: (cid: string) => boolean = () => false,
) {
  const settings = validate(config);
  const remote = await connect(settings);
  const db = localStore(path);
  const stats = {
    pushed: 0,
    pulled: 0,
    branches: 0,
    skipped: 0,
    changed: [] as string[],
  };

  async function push(link: Link, history: History) {
    if (!history.messages.length || hash(history) === link.digest) return;
    if (busy(link.cid)) {
      stats.skipped++;
      return;
    }
    const next = advance(link, history);
    const event = {
      base: link.digest,
      title: history.title,
      summary: history.summary,
      created_at: history.created_at,
      messages: history.messages.slice(link.count),
      digest: next.digest,
    };
    await remote.push(eventPath(link), JSON.stringify(event));
    // A turn written during the request remains ahead of this snapshot.
    db.save(next);
    stats.pushed++;
  }

  async function reconcile(
    dir: string,
    link: Link,
    head: number,
    local?: History,
  ) {
    if (head < link.rev) throw Error("Server history regressed");
    if (local && head === link.rev) {
      if (hash(local.messages.slice(0, link.count)) !== link.prefix) {
        // Retire the old mapping after a local edit. Never replay a rolled-back tail.
        const branch = baseline(link.project, link.cid);
        db.tx(() => {
          db.save({ ...link, cid: "retired-" + randomUUID() });
          db.save(branch);
        });
        stats.branches++;
        return push(branch, local);
      }
      try {
        return await push(link, local);
      } catch (err) {
        if (!(err instanceof SyncHttpError) || err.status !== 409) throw err;
        head = (await remote.heads(link.project)).get(link.thread) ?? 0;
        if (head <= link.rev) throw err;
      }
    }

    const received = await download(remote, link, head, local);
    const next = received.link;
    const pending = db.tx(() => {
      // No network I/O under a database lock. Discard stale downloads if a
      // generation, local change, deletion or archive raced the request.
      if (
        busy(link.cid) ||
        (local && hash(db.read(dir, link.cid) ?? null) !== hash(local))
      ) {
        stats.skipped++;
        return;
      }
      if (
        local &&
        next.digest ===
          hash({ ...local, messages: local.messages.slice(0, next.count) })
      ) {
        db.save(next);
        return next;
      }
      const conflict = !!local && !received.shared;
      const target = conflict ? { ...next, cid: "conv-" + randomUUID() } : next;
      db.append(
        dir,
        target,
        received.history,
        conflict ? 0 : (local?.messages.length ?? 0),
        !local || conflict,
      );
      if (busy(link.cid)) throw Error("Conversation became busy");
      stats.pulled++;
      stats.changed.push(target.cid);
      if (conflict) {
        const branch = baseline(link.project, link.cid);
        db.save(branch);
        db.markBranch(link.cid);
        stats.branches++;
        stats.changed.push(link.cid);
        return branch;
      }
    });
    if (pending) {
      const current = db.read(dir, pending.cid);
      if (
        current &&
        hash(current.messages.slice(0, pending.count)) === pending.prefix
      )
        await push(pending, current);
    }
  }

  try {
    for (const { directoryId: dir, alias } of settings.projects) {
      const project = remote.project(alias);
      const heads = await remote.heads(project);
      const links = db.tx(() => db.links(project, dir));
      for (const link of links) {
        const head = heads.get(link.thread) ?? 0;
        heads.delete(link.thread);
        const local = busy(link.cid) ? undefined : db.read(dir, link.cid);
        if (local) await reconcile(dir, link, head, local);
        else stats.skipped++;
      }
      for (const [thread, head] of heads) {
        const link = baseline(project, "conv-" + randomUUID(), thread);
        if (busy(link.cid)) stats.skipped++;
        else await reconcile(dir, link, head);
      }
    }
    return stats;
  } finally {
    db.close();
  }
}
