// Node 24：直接读取渲染端源码，无需启动 Electron 或真实生成任务。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import {
  advanceComfyProgress,
  comfyProgressText,
  parseComfyProgress,
} from "../src/renderer/utils/comfyProgress.ts";
import { imageGenerationTranslations } from "../src/renderer/i18n/lang/imageGeneration.ts";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.startsWith(".") &&
      existsSync(new URL(`${specifier}.ts`, context.parentURL))
    )
      return next(`${specifier}.ts`, context);
    return next(specifier, context);
  },
});
const chat = new URL(
  "../src/renderer/components/mainContent/chatMessages/",
  import.meta.url,
);
const {
  projectComfyProgress,
  liveComfyProgress,
  projectImageGenerationTask,
  settleImageGenerationReceipt,
} = await import(new URL("utils/imageGenerationState.ts", chat));
const { runImageGenCall } = await import(
  new URL("toolCalls/imagegenRun.ts", chat)
);
const { translate } = await import("../src/renderer/i18n/translate.ts");
hooks.deregister();

const event = {
  type: "comfy_progress",
  taskId: "task-A",
  index: 0,
  total: 2,
  phase: "sampling",
  value: 0,
  max: 20,
};
const progress = parseComfyProgress(event);
const call = {
  name: "imagegen-generate",
  interactionId: "a",
  callId: "b",
  status: "running",
  arguments: "{}",
  imageGenerationTaskId: event.taskId,
};

test("拒绝异常身份、未知事件与非法序号；只投影合法计数", () => {
  for (const change of [
    { type: "partial_image" },
    { phase: "completed" },
    { phase: "constructor" },
    { taskId: " " },
    { index: -1 },
    { index: 2 },
    { total: 0 },
    { total: 1.2 },
    { index: "0" },
    { total: Infinity },
    { value: 21 },
    { value: -1 },
    { value: undefined },
    { max: 0 },
    { max: Infinity },
  ])
    assert.equal(parseComfyProgress({ ...event, ...change }), undefined);
  const p = parseComfyProgress({
    ...event,
    prompt: "hidden",
    queued: -1,
    running: 0,
    timeoutSecs: 0,
  });
  assert.deepEqual(p, {
    taskId: "task-A",
    index: 0,
    total: 2,
    phase: "sampling",
    value: 0,
    max: 20,
    running: 0,
  });
});

test("三语阶段、请求序号、引擎总量、节点步数与超时", () => {
  for (const [locale, dict] of Object.entries(imageGenerationTranslations)) {
    const t = translate.bind(null, locale);
    for (const phase of [
      "preparing",
      "waiting",
      "submitting",
      "pending",
      "queued",
      "running",
      "sampling",
      "downloading",
      "saving",
    ]) {
      const p = parseComfyProgress({
        ...event,
        phase,
        queued: 0,
        running: 3,
        timeoutSecs: 120,
      });
      assert.ok(dict[`toolCall.imagegen.comfy.${phase}`]);
      const text = comfyProgressText(p, t);
      assert.match(text.label, /1\/2/);
      assert.match(text.detail, /0.*3.*120/);
      assert.doesNotMatch(text.full, /%|\{\{|task-A|undefined/);
      assert.equal(text.phase.includes("0/20"), phase === "sampling");
      if (phase === "waiting") assert.match(text.phase, /Snow/);
      if (phase === "sampling") assert.match(text.phase, /node|节点|節點/);
    }
  }
});

test("串行请求不倒灌，允许下一节点重新计步和暂不可查", () => {
  const second = { ...progress, index: 1 };
  for (const other of [
    progress,
    { ...second, taskId: "old" },
    { ...second, total: 3 },
  ])
    assert.equal(advanceComfyProgress(second, other), second);
  const saving = { ...progress, phase: "saving" };
  assert.equal(advanceComfyProgress(saving, progress), saving);
  assert.equal(advanceComfyProgress(saving, second), second);
  assert.equal(
    advanceComfyProgress({ ...progress, value: 20 }, progress),
    progress,
  );
  assert.equal(
    advanceComfyProgress(progress, { ...progress, phase: "pending" }).phase,
    "pending",
  );
});

test("聊天进度不改回执、不序列化，不串任务，终态不复活", () => {
  const live = projectComfyProgress(call, progress);
  assert.equal(liveComfyProgress({ ...live }), progress);
  assert.equal(JSON.stringify(live), JSON.stringify(call));
  assert.deepEqual(structuredClone(live), call);
  const other = { ...live, imageGenerationTaskId: "task-B" };
  assert.equal(liveComfyProgress(other), undefined);
  assert.equal(projectComfyProgress(other, progress), other);
  const pending = settleImageGenerationReceipt(
    live,
    JSON.stringify({ status: "pending", taskId: event.taskId }),
  );
  assert.equal(liveComfyProgress(pending), progress);
  for (const status of ["completed", "failed", "cancelled"]) {
    const terminal = projectImageGenerationTask(
      pending,
      { taskId: event.taskId, status, resultJson: "{}" },
      {},
    );
    assert.equal(liveComfyProgress(terminal), undefined);
    assert.equal(projectComfyProgress(terminal, progress), terminal);
    assert.equal(
      projectComfyProgress({ ...terminal, status: "running" }, progress)
        .imageGenerationTaskStatus,
      status,
    );
    assert.equal(
      settleImageGenerationReceipt(terminal, pending.result),
      terminal,
    );
  }
});

test("并行重跑与下次重试使用独立流，终态后忽略预览和进度", async (ctx) => {
  const calls = [];
  globalThis.window = {
    snow: {
      callMcpTool: (...args) =>
        new Promise((resolve, reject) =>
          calls.push({ send: args[6], id: args[7], resolve, reject }),
        ),
    },
  };
  ctx.after(() => {
    delete globalThis.window;
  });
  const seen = [],
    frames = [];
  const run = (slot) =>
    runImageGenCall(
      call,
      "{}",
      undefined,
      "checked",
      (images) => frames.push(images),
      (p) => seen.push([slot, p.taskId]),
    );
  const emit = (i, record) =>
    calls[i].send({ stream: "imagegen", data: JSON.stringify(record) });
  const a = run(0),
    b = run(1);
  const preview = {
    type: "partial_image",
    index: 0,
    mimeType: "image/png",
    data: "YQ==",
  };
  const result = JSON.stringify({
    content: [{ type: "image", path: "image/out.png", mimeType: "image/png" }],
  });
  emit(0, event);
  emit(0, preview);
  emit(1, { ...event, taskId: "B" });
  emit(0, { ...event, taskId: "B" });
  emit(1, { type: "completed" });
  emit(1, { ...event, taskId: "B" });
  calls[0].reject(new Error("retry"));
  calls[1].resolve(result);
  await assert.rejects(a, /retry/);
  await b;
  const c = run(0);
  emit(0, event);
  emit(0, preview);
  emit(2, { ...event, taskId: "C" });
  calls[2].resolve(result);
  await c;
  emit(2, { ...event, taskId: "C" });
  assert.deepEqual(seen, [
    [0, "task-A"],
    [1, "B"],
    [0, "C"],
  ]);
  assert.equal(frames.length, 1);
  assert.equal(new Set(calls.map((c) => c.id)).size, 3);
});
