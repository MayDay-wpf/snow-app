// 复用隔离 roundtrip 的回环服务；每次只接管一个任务的队列、历史和升级连接。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";

// 只发送固定的短文本帧，不依赖项目未声明的 ws 包。
function frame(prompt_id, value) {
  const body = Buffer.from(
    JSON.stringify({
      type: "progress",
      data: { prompt_id, value, max: 20, node: "1" },
    }),
  );
  assert(body.length < 126);
  return Buffer.concat([Buffer.from([0x81, body.length]), body]);
}

function createFixture(server, mode, id) {
  const sockets = new Set();
  const clients = [];
  const chunks = [];
  let clientId, socket;
  let polls = 0,
    histories = 0;
  let foreign = false,
    sent = false,
    dropped = false;
  const failed = mode === "lost" || mode === "500";

  // 升级可早于 POST；直到服务端已返回运行中且 client_id 对上才推送。
  function push() {
    if (!socket || socket.destroyed || !clientId || clients.at(-1) !== clientId)
      return;
    if (mode === "disconnect" && polls >= 1 && !dropped) {
      dropped = true;
      socket.destroy();
    }
    if (mode !== "live" || polls < 2) return;
    if (!foreign) {
      foreign = true;
      socket.write(
        Buffer.concat([frame(`${id}-other`, 17), frame(undefined, 18)]),
      );
    } else if (polls >= 3 && !sent) {
      sent = true;
      socket.write(frame(id, 7));
    }
  }

  function upgrade(req, peer) {
    const url = new URL(req.url, "http://127.0.0.1");
    sockets.add(peer);
    peer.on("error", () => peer.destroy());
    if (url.pathname !== "/ws" || !req.headers["sec-websocket-key"])
      return peer.destroy();
    clients.push(url.searchParams.get("clientId"));
    if (mode === "reject" || failed || dropped)
      return peer.end(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
      );
    const accept = createHash("sha1")
      .update(
        req.headers["sec-websocket-key"] +
          "258EAFA5-E914-47DA-95CA-C5AB0DC85B11",
      )
      .digest("base64");
    peer.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket = peer;
    push();
  }
  server.on("upgrade", upgrade);
  return {
    submitted(value) {
      clientId = value;
    },
    notify(chunk) {
      if (chunk.stream === "imagegen") chunks.push(chunk.data);
    },
    handle(path, res, reply) {
      if (path === `/history/${id}`) {
        histories++;
        if (mode === "500") res.writeHead(500).end("qa-history-private");
        else if (failed || polls < (mode === "live" ? 4 : 2)) reply({});
        else return false; // 复用真实的 history 成功响应与 /view 下载。
        return true;
      }
      if (path !== "/queue" || !clientId) return false;
      polls++;
      const ours = [[1, id, {}, { client_id: clientId }, ["3"]]];
      reply({
        queue_pending: !failed && polls === 1 ? ours : [],
        queue_running: !failed && polls > 1 ? ours : [],
      });
      push();
      return true;
    },
    close() {
      server.off("upgrade", upgrade);
      for (const peer of sockets) peer.destroy();
    },
    checkTransport() {
      assert.ok(clientId, "POST /prompt client_id");
      assert.ok(histories >= 3, `history reads: ${histories}`);
      if (failed) {
        if (mode === "lost")
          assert.ok(polls >= 3, "confirmed absent from queue");
        return;
      }
      assert.ok(clients.length, "missing /ws upgrade");
      for (const client of clients) assert.equal(client, clientId);
      if (mode === "live")
        assert.ok(foreign && sent, "progress frames not sent");
      if (mode === "disconnect") assert.ok(dropped, "socket not dropped");
    },
    chunks,
  };
}

function checkProgress(chunks, taskId, live) {
  const events = chunks
    .map((raw) => JSON.parse(raw))
    .filter((e) => e.type === "comfy_progress");
  assert.equal(typeof taskId, "string");
  assert.ok(taskId);
  for (const e of events) {
    assert.deepEqual([e.taskId, e.index, e.total], [taskId, 0, 1]);
    if (e.phase === "sampling" || e.value != null) {
      assert.ok(live, "unexpected HTTP-only sample");
      assert.deepEqual(
        [e.value, e.max],
        [7, 20],
        "foreign or unscoped progress",
      );
    }
  }
  const phases = events.map((e) => e.phase);
  const expected = [
    "queued",
    "running",
    ...(live ? ["sampling"] : []),
    "downloading",
    "saving",
  ];
  let index = -1;
  for (const phase of expected) {
    index = phases.indexOf(phase, index + 1);
    assert.ok(
      index >= 0,
      `missing or out of order: ${phase} in ${phases.join(" -> ")}`,
    );
  }
}

export async function verifyProgress({ server, posts, views, verify, run }) {
  async function attempt(entry, mode) {
    const before = posts.length,
      reads = views.length;
    const id = `qa-${before + 1}`;
    const fixture = createFixture(server, mode, id);
    try {
      const result = await run(entry, fixture);
      await nextTurn(); // 原生 chunk 回调异步投递。
      assert.equal(posts.length - before, 1, "POST /prompt count");
      assert.deepEqual(result.promptIds, [id]);
      fixture.checkTransport();
      if (mode === "lost" || mode === "500") {
        assert.equal(result.status, "failed");
        assert.equal(views.length, reads);
        assert.equal(result.missingOutputs.length, 1);
        const missing = result.missingOutputs[0];
        assert.equal(missing.promptId, id);
        assert.equal(
          missing.reason,
          mode === "lost"
            ? "[ComfyUI] Task lost"
            : "[ComfyUI] History unavailable",
        );
        assert.doesNotMatch(JSON.stringify(result), /qa-history-private/);
        return;
      }
      assert.equal(result.status, "completed", result.error);
      assert.deepEqual(views.slice(reads), ["pixel.png"]);
      assert.match(result.content[0].path, /^image\//);
      checkProgress(fixture.chunks, result.taskId, mode === "live");
    } finally {
      fixture.close();
    }
  }
  for (const [entry, mode] of [
    ["workbench", "live"],
    ["agent", "live"],
    ["agent", "reject"],
    ["workbench", "disconnect"],
  ]) {
    await verify(`${entry}: WS ${mode}, HTTP download, single POST`, () =>
      attempt(entry, mode),
    );
  }
  for (const mode of ["lost", "500"]) {
    await verify(`agent: /history ${mode}, failure receipt, single POST`, () =>
      attempt("agent", mode),
    );
  }
}
