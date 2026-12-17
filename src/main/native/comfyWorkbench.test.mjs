// node --test src/main/native/comfyWorkbench.test.mjs
// 真实 IPC 和 preload，模拟 Electron 与原生边界，不加载应用或用户配置。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import ts from "typescript";

const require = createRequire(import.meta.url);
const handlers = new Map();
const listeners = new Map();
const calls = [];
const executing = new Set();
const url = pathToFileURL(
  join(import.meta.dirname, "../renderer/index.html"),
).href;
const mainFrame = { url: `${url}?boot-handoff=1` };
const sender = { mainFrame };
const event = { sender, senderFrame: mainFrame };
const mocks = {
  electron: {
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
    ipcRenderer: {
      invoke: (name, ...args) => handlers.get(name)(event, ...args),
      on: (name, fn) => listeners.set(name, fn),
    },
  },
  "@electron-toolkit/utils": { is: { dev: false } },
  "../../app/mainWindow": {
    getMainWindow: () => ({ webContents: sender, isDestroyed: () => false }),
  },
  "./imageGenerationHandlers": { registerImageGenerationHandlers() {} },
  "./imageGenerationApi": { logImageGenerationDelivery() {} },
  "../../ssh/sshCommandRegistry": {
    registerSshCommandAbort: (id) => executing.add(id),
    unregisterSshCommandAbort: (id) => executing.delete(id),
  },
  "../../utils/safeSend": {
    safeSend: (_, name, payload) => listeners.get(name)?.({}, payload),
  },
};
function load(path) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  const mockRequire = (id) =>
    id.startsWith("node:") ? require(id) : (mocks[id] ?? {});
  new Function(
    "require",
    "exports",
    "window",
    "dirname",
    outputText.replaceAll("import.meta.dirname", "dirname"),
  )(mockRequire, exports, { addEventListener() {} }, import.meta.dirname);
  return exports;
}
const shared = load("../../shared/imageGeneration.ts");
mocks["../../shared/imageGeneration"] = mocks[
  "../../../shared/imageGeneration"
] = shared;
mocks["../../../shared/drawingJson"] = load("../../shared/drawingJson.ts");
mocks["./imageGenerationToolBridge"] = load(
  "../ipc/handlers/imageGenerationToolBridge.ts",
);
const stream = (mocks["./mcpToolStream"] = load(
  "../../preload/modules/mcpToolStream.ts",
));
const { comfyuiApi } = load("../../preload/modules/comfyuiApi.ts");
const endpoint =
  (source) =>
  async (...args) => {
    calls.push({ source, args });
    args[6]({ stream: "tool_execution", data: "execution-id" });
    args[6]({ stream: "imagegen", data: '{"type":"completed"}' });
    return "{}";
  };
const dialogs = [];
const destination = join(import.meta.dirname, "workflow.api.json");
let approve = false;
let selection;
mocks["../../i18n/mainI18n"] = { getMainLocale: () => "zh-CN" };
mocks.electron.dialog = {
  showMessageBox: async (parent, options) => {
    dialogs.push({ parent, options });
    return { response: approve ? 1 : 0 };
  },
  showSaveDialog: async (parent, options) => {
    dialogs.push({ parent, options });
    return selection();
  },
};
load("../ipc/handlers/nativeHandlers.ts").registerNativeHandlers({
  readComfySnapshot: async (...args) => {
    calls.push({ source: "metadata", args });
    return JSON.stringify({ snapshotId: hash });
  },
  readComfySnapshotReferences: async (...args) => {
    calls.push({ source: "references", args });
    return ["data:image/png;base64,AA=="];
  },
  exportComfySnapshot: async (...args) => {
    calls.push({ source: "export", args });
    if (args[0] === "exists") throw new Error("private details");
    return { graph: "not part of IPC" };
  },
  callMcpTool: endpoint("agent"),
  callComfyWorkbench: endpoint("workbench"),
  readComfyLayoutTemplate: async (...args) => {
    calls.push({ source: "layout", args });
    return '{"items":[]}';
  },
});
const tool = "imagegen-generate";
const args = { mode: "sync", provider: "studio", model: "board" };
const hash = "a".repeat(64);

test("来源由宿主入口固定，执行 ID 和终态各自投递，结束后注销", async () => {
  for (const [invoke, source] of [
    [stream.callMcpTool, "agent"],
    [comfyuiApi.callComfyWorkbench, "workbench"],
  ]) {
    const chunks = [];
    await invoke(
      tool,
      JSON.stringify({
        ...args,
        source: "workbench",
        __snowWorkbench: true,
        __snowImageGeneration: { workbench: true },
      }),
      "project",
      ["cp"],
      undefined,
      undefined,
      (chunk) => chunks.push(chunk.stream),
      "interaction",
      undefined,
      "conversation",
      "request",
      true,
    );
    const call = calls.at(-1);
    assert.equal(call.source, source);
    assert.deepEqual(JSON.parse(call.args[1]).__snowImageGeneration, {
      conversationId: "conversation",
      interactionId: "interaction",
    });
    assert.equal(call.args[15], "request");
    assert.deepEqual(chunks, ["tool_execution", "imagegen"]);
    assert.equal(executing.size, 0);
  }
});

for (const [invoke, source] of [
  [stream.callMcpTool, "agent"],
  [comfyuiApi.callComfyWorkbench, "workbench"],
]) {
  test(`${source} 注入上下文后 native 收到精确数字，字符串 seed 不转型`, async () => {
    const nested =
      '"params":{"7.seed":9007199254740993,"layout":[0,{"id":18446744073709551615}]}';
    for (const seed of [
      "9007199254740993",
      "18446744073709551615",
      "0",
      '"9007199254740993"',
      '"-1"',
      '"invalid"',
      "-1",
      "18446744073709551616",
      "1.0000000000000001",
      "-1e-400",
      "1e0",
      "0.0",
      "-0",
      "1e100",
    ]) {
      const raw = `{"mode":"sync","provider":"studio","model":"board","seed":${seed},${nested},"__snowImageGeneration":{"conversationId":"fake"}}`;
      await invoke(
        tool,
        raw,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "interaction",
        undefined,
        "conversation",
      );
      const call = calls.at(-1);
      assert.equal(call.source, source);
      const wire = call.args[1];
      assert.ok(wire.includes(`"seed":${seed},`), wire);
      assert.ok(wire.includes(nested), wire);
      assert.deepEqual(JSON.parse(wire).__snowImageGeneration, {
        conversationId: "conversation",
        interactionId: "interaction",
      });
    }
  });
}

test("工作台拒绝其他工具、子代理、异步和隐式路由", async () => {
  const count = calls.length;
  const invoke = comfyuiApi.callComfyWorkbench;
  await assert.rejects(
    invoke("imagegen-generate ", JSON.stringify(args)),
    /invocation/,
  );
  await assert.rejects(
    invoke(
      tool,
      JSON.stringify(args),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [tool],
    ),
    /invocation/,
  );
  for (const override of [
    { mode: "async" },
    { mode: undefined },
    { provider: "auto" },
    { model: "" },
  ]) {
    await assert.rejects(
      invoke(tool, JSON.stringify({ ...args, ...override })),
      /sync mode/,
    );
  }
  assert.equal(calls.length, count);
});

test("非主窗、子帧、导航后的文档不能读取或生成", async () => {
  const count = calls.length;
  for (const bad of [
    { ...event, sender: { mainFrame } },
    { ...event, senderFrame: { ...mainFrame } },
    { ...event, senderFrame: null },
  ]) {
    for (const channel of [
      "comfyui:call-workbench",
      "comfyui:read-layout-template",
      "comfyui:read-snapshot",
      "comfyui:read-snapshot-references",
      "comfyui:export-snapshot",
    ]) {
      await assert.rejects(handlers.get(channel)(bad), /main frame/);
    }
  }
  mainFrame.url = "https://remote.invalid/";
  try {
    await assert.rejects(
      comfyuiApi.readComfyLayoutTemplate("studio", "board", hash),
      /document/,
    );
    await assert.rejects(
      comfyuiApi.callComfyWorkbench(tool, JSON.stringify(args)),
      /document/,
    );
  } finally {
    mainFrame.url = url;
  }
  assert.equal(calls.length, count);
});

test("模板仅转交三个标识，拒绝附加参数及非法哈希", async () => {
  const count = calls.length;
  await assert.rejects(
    handlers.get("comfyui:read-layout-template")(
      event,
      "studio",
      "board",
      hash,
      { path: "foo" },
    ),
    /binding/,
  );
  await assert.rejects(
    comfyuiApi.readComfyLayoutTemplate("studio", "board", "bad"),
    /binding/,
  );
  assert.equal(
    await comfyuiApi.readComfyLayoutTemplate("studio", "board", hash),
    '{"items":[]}',
  );
  assert.deepEqual(calls.slice(count), [
    { source: "layout", args: ["studio", "board", hash] },
  ]);
});

test("快照 IPC 只接受绑定标识，不能传入任意读写路径或工作流", async () => {
  const count = calls.length;
  const before = dialogs.length;
  const save = handlers.get("comfyui:export-snapshot");
  const refs = handlers.get("comfyui:read-snapshot-references");
  for (const bad of [
    null,
    "",
    "../x",
    destination,
    { graph: {} },
    "x\n",
    "a".repeat(513),
  ]) {
    await assert.rejects(save(event, bad), /ID/);
    await assert.rejects(refs(event, bad, hash), /binding/);
    await assert.rejects(refs(event, "image", bad), /binding/);
  }
  await assert.rejects(save(event, "image", destination), /ID/);
  await assert.rejects(refs(event, "image", hash, destination), /binding/);
  await assert.rejects(
    handlers.get("comfyui:read-snapshot")(event, "image", true),
    /ID/,
  );
  assert.equal(dialogs.length, before);
  assert.deepEqual(JSON.parse(await comfyuiApi.readComfySnapshot("image")), {
    snapshotId: hash,
  });
  assert.deepEqual(
    await comfyuiApi.readComfySnapshotReferences("image", hash),
    ["data:image/png;base64,AA=="],
  );
  assert.deepEqual(calls.slice(count), [
    { source: "metadata", args: ["image"] },
    { source: "references", args: ["image", hash] },
  ]);
});

test("导出须确认并另选新文件，取消、非法后缀、对话期间导航均不写入", async () => {
  const count = calls.length;
  const save = () => comfyuiApi.exportComfySnapshot("image");
  approve = false;
  assert.equal(await save(), "canceled");
  const warning = dialogs.at(-1);
  assert.equal(warning.parent.webContents, sender);
  assert.equal(warning.options.defaultId, warning.options.cancelId);
  for (const text of [
    "不含模型",
    "本地路径",
    "不会覆盖",
    "重新绑定",
    "不会自动运行",
  ])
    assert.ok(warning.options.detail.includes(text));
  approve = true;
  selection = () => ({ canceled: true, filePath: destination });
  assert.equal(await save(), "canceled");
  assert.equal(dialogs.at(-1).options.defaultPath, "workflow.api.json");
  for (const filePath of [
    "local.api.json",
    destination + ".txt",
    destination + ":x.api.json",
    destination + "/../x.api.json",
    destination.replace("workflow.api.json", "workflow.json"),
  ]) {
    selection = () => ({ canceled: false, filePath });
    assert.equal(await save(), "failed");
  }
  selection = () => {
    mainFrame.url = "about:blank";
    return { canceled: false, filePath: destination };
  };
  try {
    assert.equal(await save(), "failed");
    await assert.rejects(save(), /document/);
    await assert.rejects(
      comfyuiApi.readComfySnapshotReferences("image", hash),
      /document/,
    );
  } finally {
    mainFrame.url = url;
  }
  assert.equal(calls.length, count);
});

test("导出只传原生对话框路径，防重入，不泄露原生结果与异常，不走生成", async () => {
  const count = calls.length;
  approve = true;
  selection = () => ({ canceled: false, filePath: destination });
  const pending = comfyuiApi.exportComfySnapshot("image", "ignored.api.json");
  assert.equal(await comfyuiApi.exportComfySnapshot("second"), "canceled");
  assert.equal(await pending, "saved");
  assert.equal(await comfyuiApi.exportComfySnapshot("exists"), "failed");
  assert.deepEqual(calls.slice(count), [
    { source: "export", args: ["image", destination] },
    { source: "export", args: ["exists", destination] },
  ]);
});

test("快照预览仅消费已校验参考图，保留 Windows 路径及重复槽，拒绝半批和错配", () => {
  const { snapshotPreviews } = load(
    "../../renderer/components/rightPanel/drawingSnapshot.ts",
  );
  const image = {
    path: `C:\\work\\workflow-references\\${hash}.png`,
    mimeType: "image/png",
  };
  const src = "data:image/png;base64,AA==";
  const images = [image, image];
  assert.deepEqual(
    snapshotPreviews(images, [src, src]),
    images.map((ref) => ({ ...ref, snapshotSrc: src })),
  );
  for (const bad of [
    null,
    [src],
    [src, null],
    [src, "file:///x.png"],
    [src, "data:image/jpeg;base64,AA=="],
    [src, "data:image/png;base64,"],
  ]) {
    assert.throws(() => snapshotPreviews(images, bad), /snapshotImage/);
  }
  assert.equal(image.snapshotSrc, undefined);
});
