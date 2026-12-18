/** node --test scripts/check-remote-conversations.mjs：用内存 IPC 验证实际桌面桥列表逻辑。 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const { build } = createRequire(import.meta.resolve("electron-vite"))(
  "esbuild",
);
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../src/renderer/components/remoteControlConversations.ts",
        import.meta.url,
      ),
    ),
  ],
  format: "esm",
  bundle: true,
  write: false,
});
const { createRemoteConversationList } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

function setup(t) {
  const main = (conversationId, directoryId, status = "active") => ({
    conversationId,
    directoryId,
    status,
    conversationType: "main",
    title: conversationId,
    summary: "",
    updatedAt: "2026-01-01 09:00:00",
  });
  const rows = [
    main("first", "A"),
    main("saved", "A", "pin"),
    main("other", "B", "pin"),
    { ...main("sub", "A"), conversationType: "sub_agent" },
    { ...main("node", "A"), conversationType: "workflow_node" },
    main("old", "A", "archived"),
  ];
  const read = (id) => rows.find((item) => item.conversationId === id);
  const list = (dir, status) =>
    structuredClone(
      rows.filter(
        (item) =>
          item.directoryId === dir &&
          item.status === status &&
          item.conversationType === "main",
      ),
    );
  const writes = [];
  const context = {
    conversationListVersion: 0,
    streamingConversationIds: new Set(),
    attentionRequiredConversationIds: new Set(),
    refreshConversations() {
      this.conversationListVersion++;
    },
    updateConversationSummary(id, name) {
      writes.push(["summary", id, name]);
    },
  };
  const snow = {
    listWorkspaceDirectories: async () => [
      { directoryId: "A", name: "Studio" },
      { directoryId: "B", name: "Archive project" },
    ],
    async listChatConversationsPaginated(id, limit, offset) {
      const items = list(id, "active");
      return {
        items: items.slice(offset, offset + limit),
        total: items.length,
      };
    },
    listPinnedConversations: async (id) => list(id, "pin"),
    getChatConversation: async (id) => structuredClone(read(id) ?? null),
    async renameConversation(id, title) {
      writes.push(["rename", id, title]);
      Object.assign(read(id), { title, summary: title });
    },
    async updateConversationStatus(id, status) {
      writes.push(["status", id, status]);
      read(id).status = status;
    },
    async renameConversationIfUnchanged(
      id,
      title,
      expectedTitle,
      expectedSummary,
    ) {
      const row = read(id);
      if (
        !row ||
        row.title !== expectedTitle ||
        row.summary !== expectedSummary ||
        (row.status !== "active" && row.status !== "pin")
      )
        return false;
      writes.push(["rename-checked", id, title]);
      Object.assign(row, { title, summary: title });
      return true;
    },
    async updateConversationStatusIfUnchanged(id, status, expectedStatus) {
      const row = read(id);
      if (
        !row ||
        row.status !== expectedStatus ||
        (row.status !== "active" && row.status !== "pin")
      )
        return false;
      writes.push(["status-checked", id, status]);
      row.status = status;
      return true;
    },
  };
  globalThis.window = { snow };
  t.after(() => {
    delete globalThis.window;
  });
  const bridge = createRemoteConversationList(
    () => context,
    (item, workspaceName) => ({ ...item, workspaceName }),
  );
  return { bridge, context, snow, writes, read };
}

test("置顶单独加载，只有置顶的工作区也可见；普通分页总数独立", async (t) => {
  const { bridge } = setup(t);
  assert.deepEqual(bridge.snapshot().conversations, []);
  await tick();
  const { conversations, conversationTotals } = bridge.snapshot();
  assert.deepEqual(conversations.map((item) => item.conversationId).sort(), [
    "first",
    "other",
    "saved",
  ]);
  assert.deepEqual(conversationTotals, { A: 1, B: 0 });
});

test("改名同步摘要，置顶幂等且可取消；桌面修改会触发刷新", async (t) => {
  const { bridge, context, writes, read } = setup(t);
  bridge.snapshot();
  await tick();
  const row = await bridge.mutate("other", "B", {
    action: "rename",
    title: "  里程碑  ",
  });
  assert.equal(row.ok, true);
  assert.equal(row.item.summary, "里程碑");
  assert.equal(row.item.status, "pin");
  assert.equal(
    bridge
      .snapshot()
      .conversations.find((item) => item.conversationId === "other").title,
    "里程碑",
  );
  await bridge.mutate("first", "A", { action: "pin", pinned: true });
  assert.equal(bridge.snapshot().conversationTotals.A, 0);
  await bridge.mutate("first", "A", { action: "pin", pinned: true });
  await bridge.mutate("first", "A", { action: "pin", pinned: false });
  assert.equal(bridge.snapshot().conversationTotals.A, 1);
  assert.deepEqual(writes, [
    ["rename", "other", "里程碑"],
    ["summary", "other", "里程碑"],
    ["status", "first", "pin"],
    ["status", "first", "active"],
  ]);
  read("first").status = "pin";
  context.refreshConversations();
  bridge.snapshot();
  await tick();
  assert.equal(
    bridge
      .snapshot()
      .conversations.find((item) => item.conversationId === "first").status,
    "pin",
  );
});

test("先发出的列表请求不能覆盖后来已保存的会话", async (t) => {
  const { bridge, snow } = setup(t);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const load = snow.listChatConversationsPaginated;
  snow.listChatConversationsPaginated = async (...args) => {
    const page = await load(...args);
    await gate;
    return page;
  };
  bridge.snapshot();
  await tick();
  await bridge.mutate("first", "A", { action: "rename", title: "New" });
  release();
  await tick();
  assert.equal(
    bridge
      .snapshot()
      .conversations.find((row) => row.conversationId === "first").summary,
    "New",
  );
});

test("拒绝无效操作、已移除项目、错配 ID、子会话、归档与运行中会话", async (t) => {
  const { bridge, context, writes, snow } = setup(t);
  const pin = { action: "pin", pinned: true };
  for (const id of ["", "unknown", "sub", "node", "old", "other"])
    await assert.rejects(bridge.mutate(id, "A", pin));
  for (const change of [
    { action: "pin", pinned: "false" },
    { action: "delete" },
    ...["  ", "a\nb", "🚀".repeat(251)].map((title) => ({
      action: "rename",
      title,
    })),
  ]) {
    await assert.rejects(bridge.mutate("first", "A", change));
  }
  context.streamingConversationIds.add("first");
  context.attentionRequiredConversationIds.add("saved");
  for (const id of ["first", "saved"])
    await assert.rejects(bridge.mutate(id, "A", pin));
  snow.listWorkspaceDirectories = async () => [];
  await assert.rejects(bridge.mutate("other", "B", pin));
  assert.deepEqual(writes, []);
});

test("旧版本重命名或取消置顶返回冲突和最新条目，不覆盖另一设备修改", async (t) => {
  const { bridge, snow, writes, read } = setup(t);
  bridge.snapshot();
  await tick();
  const first = bridge
    .snapshot()
    .conversations.find((row) => row.conversationId === "first");
  assert.match(first.nameRevision, /^n1:/);
  assert.equal(first.statusRevision, "s1:active");
  // 模拟读取后另一设备抢先改为新标题。
  read("first").title = "Desktop title";
  read("first").summary = "Desktop title";
  const conflict = await bridge.mutate("first", "A", {
    action: "rename",
    title: "Phone title",
    expectedRevision: first.nameRevision,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.item.summary, "Desktop title");
  assert.equal(read("first").title, "Desktop title");
  assert.deepEqual(writes, []);
  // 重试使用最新条目（对应版本）后可以保存。
  const saved = await bridge.mutate("first", "A", {
    action: "rename",
    title: "Phone title",
    expectedRevision: conflict.item.nameRevision,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.item.summary, "Phone title");
  assert.deepEqual(writes, [
    ["rename-checked", "first", "Phone title"],
    ["summary", "first", "Phone title"],
  ]);
});

test("置顶冲突返回最新状态，归档后旧版本不能复活会话", async (t) => {
  const { bridge, read, writes } = setup(t);
  bridge.snapshot();
  await tick();
  const row = bridge
    .snapshot()
    .conversations.find((item) => item.conversationId === "first");
  read("first").status = "pin";
  const conflict = await bridge.mutate("first", "A", {
    action: "pin",
    pinned: false,
    expectedRevision: row.statusRevision,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.item.status, "pin");
  assert.equal(read("first").status, "pin");
  assert.deepEqual(writes, []);
  read("first").status = "archived";
  await assert.rejects(
    bridge.mutate("first", "A", {
      action: "pin",
      pinned: true,
      expectedRevision: row.statusRevision,
    }),
  );
  assert.equal(read("first").status, "archived");
});
