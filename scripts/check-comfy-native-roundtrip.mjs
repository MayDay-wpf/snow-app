/** 先 node scripts/comfy-qa-native.mjs，再运行此脚本。仅加载编译期隔离的测试副本。 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createServer, get } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const temp = realpathSync(fileURLToPath(new URL("../native/target/comfy-qa/", import.meta.url)));
const addon = join(temp, "comfy-isolated.node");
const folders = {
  HOME: "home",
  USERPROFILE: "home",
  APPDATA: "roaming",
  LOCALAPPDATA: "local",
  TEMP: "temp",
  TMP: "temp",
};

function runIsolated() {
  assert.doesNotMatch(temp, /(?:^|[\\/])\.snow(?:app)?(?:[\\/]|$)/i);
  assert.equal(realpathSync(addon), addon);
  const cwd = mkdtempSync(join(temp, "comfy-qa-"));
  try {
    // 显式覆盖 Windows 系统代理。只让回环模拟服务直连，其他 HTTP 请求不出本机。
    const env = {
      SystemRoot: process.env.SystemRoot,
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "127.0.0.1,localhost,::1",
    };
    for (const name of new Set(Object.values(folders)))
      mkdirSync(join(cwd, name));
    for (const [key, name] of Object.entries(folders))
      env[key] = join(cwd, name);
    const child = spawnSync(process.execPath, [script, "--offline-child"], {
      cwd,
      env,
      stdio: "inherit",
      timeout: 60000,
      windowsHide: true,
    });
    if (child.error) throw child.error;
    assert.equal(
      child.status,
      0,
      `native child: ${child.signal ?? child.status}`,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function checkContract(native) {
  const graph = {
    1: { class_type: "LoadImage", inputs: { image: "pixel.png" } },
    2: { class_type: "QaTint", inputs: { source: ["1", 0], gain: 2 } },
    3: {
      class_type: "SaveImage",
      inputs: { images: ["2", 0], filename_prefix: "qa" },
    },
    4: { class_type: "QaUnused", inputs: { gain: 9 } },
    5: { class_type: "PreviewImage", inputs: { images: ["4", 0] } },
  };
  const task = {
    operation: "process",
    inputs: { image: { nodePath: "1.image", role: "source" } },
    outputs: { adapter: "image", nodeIds: ["3"] },
    profile: { ui: { gain: { editable: true } }, defaults: { gain: 0 } },
  };
  const policy = JSON.stringify({ gain: { exposure: "locked" } });
  // 只传内联对象且不传 baseUrl；逻辑文件名会初始化工作流库，绝对路径失败也会回退到库。
  async function describe(nodes, controls = policy, draft = task) {
    const inline = JSON.stringify(nodes);
    assert(inline.startsWith("{"));
    const result = JSON.parse(
      await native.describeComfyuiWorkflow(
        inline,
        undefined,
        JSON.stringify({ gain: "2.gain" }),
        controls,
        JSON.stringify(draft),
      ),
    );
    assert.equal(result.resolvedPath, "(inline JSON)");
    assert.equal(result.readiness.serviceConnected, false);
    assert.equal(result.readiness.ready, false);
    assert.deepEqual(JSON.parse(result.contractJson), result.contract);
    assert.deepEqual(JSON.parse(result.paramMapJson), result.paramMap);
    assert.equal(result.contract.workflowHash, result.workflowHash);
    assert.match(result.workflowHash, /^[a-f0-9]{64}$/);
    return result;
  }
  const result = await describe(graph);
  assert.equal(result.draftErrors, undefined);
  assert.equal(result.readiness.status, "offline");
  assert.equal(result.recommendedOperation, "process");
  assert.equal(result.readiness.maxReferenceImages, 1);
  assert.deepEqual(result.candidates.map((c) => c.path).sort(), [
    "1.image",
    "2.gain",
  ]);
  const input = (r, name) => r.contract.inputs.find((i) => i.name === name);
  const image = input(result, "image");
  assert.equal(image.role, "source");
  assert.equal(image.agentRequired, true);
  const gain = input(result, "gain");
  assert.deepEqual(gain.mapsTo, ["2.gain"]);
  assert.equal(gain.templateValue, 2);
  assert.equal(gain.presetValue, 0);
  assert.equal(gain.effectiveDefault, 0);
  assert.equal(gain.defaultSource, "preset");
  assert.equal(gain.workbenchEditable, true);
  assert.equal(gain.agentWritable, false);
  assert.equal(gain.exposed, false);
  console.log(
    "PASS inline contract: process, selected output, source required, gain 2 -> 0, workbenchEditable=true agentWritable=false",
  );

  const locked = await describe(graph, policy, { ...task, profile: {} });
  assert.equal(input(locked, "gain").workbenchEditable, false);
  assert.equal(input(locked, "gain").effectiveDefault, 2);
  assert.equal(locked.workflowHash, result.workflowHash);
  const reordered = structuredClone(graph);
  reordered[2].inputs = { gain: 2, source: ["1", 0] };
  assert.equal((await describe(reordered)).workflowHash, result.workflowHash);
  reordered[4].inputs.gain++;
  assert.notEqual(
    (await describe(reordered)).workflowHash,
    result.workflowHash,
  );
  console.log(
    "PASS workflowHash: stable across key order and profile edits, tracks whole graph",
    result.workflowHash,
  );

  const invalid = await describe(graph, "{");
  assert.match(invalid.draftErrors.agentControls, /Invalid agentControls JSON/);
  assert(input(invalid, "gain"));
  for (const field of invalid.contract.inputs) {
    assert.equal(field.workbenchEditable, false);
    assert.equal(field.agentWritable, false);
  }
  console.log("PASS malformed control draft: both writers disabled");
}

// 仅由 JS 从本机假服务读取固定参考图，作为两次前置拒绝的相同入参。不是原生下载测试。
async function checkEntryGuards(native) {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && req.url === "/view?filename=pixel.png") {
      res.writeHead(200, { "Content-Type": "image/png" }).end(png);
    } else res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${server.address().port}/view?filename=pixel.png`;
    const [response] = await once(get(url, { agent: false }), "response");
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    assert.deepEqual(bytes, png);
    const args = JSON.stringify({
      provider: "qa-local",
      model: "qa-tint",
      params: { gain: 1 },
      images: [{ data: bytes.toString("base64"), mimeType: "image/png" }],
    });
    const unexpected = () => assert.fail("unexpected native callback");
    const callbacks = Array(7).fill(unexpected);
    // 两个入口都不带项目/会话。空子代理白名单必须在工具发现和任何存储访问前拒绝：
    // snow-exports/src/api_exports.rs:1144、snow-mcp/src/tools/call.rs:310-325。
    const denied = [
      "imagegen-generate",
      args,
      undefined,
      undefined,
      undefined,
      undefined,
      ...callbacks,
      [],
      undefined,
      undefined,
    ];
    await assert.rejects(
      native.callComfyWorkbench(...denied),
      /Invalid ComfyUI workbench invocation/,
    );
    await assert.rejects(
      native.callMcpTool(...denied),
      /Sub-agent tool is not in the allowed whitelist: imagegen-generate/,
    );
    assert.deepEqual(requests, ["GET /view?filename=pixel.png"]);
    console.log(
      "PASS entry guards only: workbench rejects sub-agent; MCP rejects empty whitelist; fixture GET only",
      url,
    );
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

if (process.argv[2] === "--offline-child") {
  const cwd = realpathSync(process.cwd());
  assert(cwd.startsWith(join(temp, "comfy-qa-")));
  for (const [key, name] of Object.entries(folders))
    assert.equal(realpathSync(process.env[key]), join(cwd, name));

  const native = createRequire(import.meta.url)(addon);
  const expected = join(cwd, "home", ".snowapp");
  assert.equal(
    typeof native.comfyTestStorageRoot,
    "function",
    "not a QA binding",
  );
  assert.equal(native.comfyTestStorageRoot(), expected);
  console.log("PASS isolated root verified before any storage call");
  await checkContract(native);
  await checkEntryGuards(native);
  const info = await native.initializeAppStorage();
  assert.equal(info.directoryPath, expected);
  assert.equal(info.databasePath, join(expected, "snowapp.db"));
  await roundtrip(native);
} else {
  runIsolated();
}

async function loadFormLogic() {
  const { build } = createRequire(import.meta.resolve("electron-vite"))("esbuild");
  const { outputFiles } = await build({
    stdin: {
      contents: `
    export * from './sidebar/imagegenSettings/workflowProfile';
    export * from './rightPanel/comfyContract';
    export * from './rightPanel/drawingWorkflowRequest';
    export * from './rightPanel/drawingSnapshot';
    export * from './rightPanel/drawingJson';
    export {runImageGenCall, imageGenRunArgs} from './mainContent/chatMessages/toolCalls/imagegenRun';
    export {parseImageGenResult} from './mainContent/chatMessages/toolCalls/imagegenUtils';
  `,
      resolveDir: fileURLToPath(
        new URL("../src/renderer/components/", import.meta.url),
      ),
      loader: "ts",
    },
    platform: "node",
    bundle: true,
    format: "esm",
    write: false,
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
  );
}

async function roundtrip(native) {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  const posts = [];
  const views = [];
  const api = await loadFormLogic();
  const types = {
    QaUpload: {
      input: { required: { source: ["STRING", { image_upload: true }] } },
      output: ["IMAGE"],
    },
    QaRender: {
      input: { required: { pixels: ["IMAGE"], prompt: ["STRING", {}] } },
      output: ["IMAGE"],
      output_node: true,
    },
    PreviewImage: {
      input: { required: { images: ["IMAGE"] } },
      output: [],
      output_node: true,
    },
    LoadImage: {
      input: { required: { image: ["STRING"] } },
      output: ["IMAGE"],
    },
    QaTint: {
      input: {
        required: { source: ["IMAGE"], gain: ["INT", { min: 0, max: 10 }] },
      },
      output: ["IMAGE"],
    },
    QaPoster: {
      input: {
        required: {
          brief: ["STRING"],
          width: ["INT"],
          height: ["INT"],
          detail: ["BOOLEAN"],
        },
      },
      output: ["IMAGE"],
    },
    MOSSLayoutBoard: {
      input: {
        required: {
          source: ["IMAGE"],
          width: ["INT"],
          height: ["INT"],
          layout: ["STRING"],
          seed: ["INT"],
        },
      },
      output: ["IMAGE"],
    },
    QaStage: {
      input: { required: { source: ["IMAGE"], seed: ["INT"] } },
      output: ["IMAGE"],
    },
    SaveImage: {
      input: { required: { images: ["IMAGE"], filename_prefix: ["STRING"] } },
      output_node: true,
      output: [],
    },
  };
  let progress;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const path = req.url.split("?")[0];
    const reply = (o) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(o));
    if (progress?.handle(path, res, reply)) return;
    if (path === "/object_info") return reply(types);
    if (path === "/upload/image")
      return reply({ name: "qa-ref.png", subfolder: "", type: "input" });
    if (path === "/prompt" && req.method === "POST") {
      const body = api.parseDrawingJson(Buffer.concat(chunks).toString());
      posts.push(body.prompt);
      progress?.submitted(body.client_id);
      return reply({ prompt_id: "qa-" + posts.length, number: posts.length });
    }
    if (path.startsWith("/history/")) {
      const job = Number(path.slice(12));
      const batch = posts[job - 1]?.[3]?.inputs?.prompt === "partial fixture";
      return reply({
        [path.slice(9)]: {
          status: { completed: true, status_str: "success" },
          outputs: {
            3: {
              images: (batch
                ? ["first.png", "missing.png", "last.png"]
                : ["pixel.png"]
              ).map((filename) => ({
                filename,
                subfolder: "",
                type: "output",
              })),
            },
          },
        },
      });
    }
    if (path === "/view") {
      const filename = new URL(req.url, "http://127.0.0.1").searchParams.get(
        "filename",
      );
      views.push(filename);
      if (filename === "missing.png") return res.writeHead(503).end();
      return res.writeHead(200, { "content-type": "image/png" }).end(png);
    }
    if (path === "/queue")
      return reply({ queue_running: [], queue_pending: [] });
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const model = "qa-tint",
      provider = "qa-local";
    const graph = {
      1: { class_type: "LoadImage", inputs: { image: "template.png" } },
      2: { class_type: "QaTint", inputs: { source: ["1", 0], gain: 2 } },
      3: {
        class_type: "SaveImage",
        inputs: { images: ["2", 0], filename_prefix: "qa" },
      },
    };
    const workflow = JSON.stringify(graph);
    const { workflowHash } = JSON.parse(
      await native.describeComfyuiWorkflow(workflow),
    );
    const item = {
      id: "qa-1",
      model,
      workflow,
      enabled: true,
      paramMap: JSON.stringify({ gain: "2.gain" }),
      agentControls: { gain: { exposure: "locked" } },
      taskContract: {
        operation: "process",
        inputs: { image: { role: "base", nodePath: "1.image" } },
        outputs: { adapter: "image", nodeIds: ["3"] },
        profile: {
          label: "Tint",
          workflowHash,
          revision: 1,
          ui: { gain: { editable: true } },
        },
      },
    };
    const channel = {
      id: provider,
      name: "QA",
      enabled: true,
      provider: "comfyui",
      model,
      baseUrl,
      models: [item],
    };
    const save = () =>
      native.setSystemSetting(
        "QA",
        "imagegen_settings",
        JSON.stringify({ channels: [channel], executionMode: "sync" }),
      );
    await save();
    let sequence = 0;
    const invoke = async (fn, tool, args, notify = () => {}) => {
      const data =
        tool === "imagegen-generate"
          ? {
              ...args,
              __snowImageGeneration: { interactionId: "qa-task-" + ++sequence },
            }
          : args;
      const raw = await fn(
        tool,
        api.drawingJson(data),
        undefined,
        undefined,
        undefined,
        undefined,
        notify,
        ...Array(6).fill(() => {}),
        undefined,
        undefined,
        undefined,
      );
      return JSON.parse(raw);
    };
    const call = async (fn, tool, args) => {
      const value = await invoke(fn, tool, args);
      if (value.status === "failed" || value.isError || value.error)
        throw Error(
          String(value.error || value.contentPreview || value.message),
        );
      return value;
    };
    const list = await call(native.callMcpTool, "comfyui-profiles", {});
    assert.equal(list.profiles[0].model, model);
    const desc = await call(native.callMcpTool, "comfyui-profiles", {
      server: provider,
      model,
    });
    assert.equal(
      desc.contract.inputs.find((x) => x.name === "gain").agentWritable,
      false,
    );
    const generate = (fn, args) =>
      call(fn, "imagegen-generate", { mode: "sync", provider, model, ...args });
    const req = {
      workflowHash,
      profileRevision: 1,
      images: [{ data: png.toString("base64"), mimeType: "image/png" }],
      params: { gain: 0 },
    };
    await assert.rejects(
      generate(native.callMcpTool, { ...req, source: "workbench" }),
      /locked|not exposed|not writable/i,
    );
    assert.equal(posts.length, 0);
    const out = await generate(native.callComfyWorkbench, req);
    assert.equal(posts.length, 1);
    assert.equal(posts[0][2].inputs.gain, 0);
    assert.equal(posts[0][1].inputs.image, "qa-ref.png");
    assert.match(out.executionHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(out.promptIds, ["qa-1"]);
    console.log(
      "PASS profiles + process + workbench-only gain=0 + single prompt + image upload",
    );
    const image = (await native.listImageLibrary()).find(
      (i) => i.relativePath === out.content[0].path,
    );
    assert.ok(image, "indexed image");
    assert.equal(image.mediaKind, "image");
    assert.equal(image.sourceKind, "mcp_imagegen");
    assert.equal(image.profileLabel, "Tint");
    assert.equal(image.profileRevision, 1);
    assert.equal(image.hasWorkflowSnapshot, true);
    assert.equal(out.canVarySeed, false);
    assert.equal(out.inputImageCount, 1);
    assert.equal(image.workflowHash, undefined);
    assert.equal(out.content[0]._snowInsertedImageId, undefined);
    console.log(
      "PASS media metadata and ComfyUI preset share one indexed record",
    );
    const snapshot = JSON.parse(await native.readComfySnapshot(image.id));
    assert.equal(snapshot.graph, undefined);
    assert.equal(snapshot.executionHash, out.executionHash);
    assert.equal(snapshot.params.gain, 0);
    const refs = await native.readComfySnapshotReferences(
      image.id,
      snapshot.snapshotId,
    );
    assert.deepEqual(refs, ["data:image/png;base64," + png.toString("base64")]);
    const file = join(process.cwd(), "saved.api.json");
    await native.exportComfySnapshot(image.id, file);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), graph);
    await assert.rejects(native.exportComfySnapshot(image.id, file));
    // 仅在已验证隔离根的测试子进程里操作临时媒体库。
    const { writeFileSync } = await import("node:fs");
    const videoPath = join(process.cwd(), "fixture.mp4");
    writeFileSync(videoPath, "fixture-mp4");
    const [video] = await native.importImageFiles([videoPath]);
    assert.equal(video.mediaKind, "video");
    assert.equal(video.sourceKind, "imported");
    assert.equal(video.profileLabel ?? null, null);
    await native.deleteImageLibraryImage(video.id);
    assert.equal(readFileSync(videoPath, "utf8"), "fixture-mp4");
    assert.equal(
      JSON.parse(await native.readComfySnapshot(image.id)).snapshotId,
      snapshot.snapshotId,
    );
    await native.deleteImageLibraryImage(image.id);
    await assert.rejects(native.readComfySnapshot(image.id));
    assert.ok(
      !(await native.listImageLibrary()).some((row) =>
        [image.id, video.id].includes(row.id),
      ),
    );
    console.log(
      "PASS mixed media: delete imported video, keep image snapshot, unlink on image deletion",
    );
    console.log(
      "PASS DB -> snapshot -> reference bytes -> original graph export (no overwrite)",
    );
    item.defaultSize = "512x512";
    await save();
    await assert.rejects(
      generate(native.callComfyWorkbench, {
        ...req,
        executionHash: out.executionHash,
      }),
      /executionHash/,
    );
    assert.equal(posts.length, 1);
    console.log("PASS changed default size blocks stale replay before submit");

    // 陌生工作流：实际设置页构建函数 → 原生描述 → 画台表单 → 真实调用入口 → 回环 POST。
    const poster = {
      id: "qa-2",
      model: "poster",
      name: "Poster",
      enabled: true,
      defaultSize: "512x512",
      workflow: JSON.stringify({
        1: {
          class_type: "QaPoster",
          inputs: { brief: "original", width: 768, height: 768, detail: true },
        },
        3: {
          class_type: "SaveImage",
          inputs: { images: ["1", 0], filename_prefix: "qa" },
        },
      }),
    };
    const analyzed = api.readProfileGraph(
      await native.describeComfyuiWorkflow(poster.workflow, baseUrl),
    );
    const form = api.startProfile(poster, {}, analyzed);
    for (const [key, path] of Object.entries({
      prompt: "1.brief",
      width: "1.width",
      height: "1.height",
    }))
      form.standard.find((r) => r.name === key).path = path;
    form.rows.push({
      name: "detail",
      path: "1.detail",
      ui: { editable: true },
      value: "false",
      exposure: "advanced",
    });
    const configured = api.buildProfile(
      poster,
      {},
      form,
      analyzed,
      undefined,
      "",
    );
    assert.ok(configured.item, JSON.stringify(configured));
    const app = configured.item;
    channel.models.push(app);
    await save();
    const raw = await native.describeComfyuiWorkflow(
      app.workflow,
      baseUrl,
      app.paramMap,
      JSON.stringify(app.agentControls),
      JSON.stringify(app.taskContract),
    );
    const contract = api.parseComfyContract(raw);
    const controls = api.deriveComfyWorkbenchControls(
      contract,
      app.taskContract,
    );
    assert.ok(controls.visible.has("prompt") && controls.sizeWritable);
    const remote = await call(native.callMcpTool, "comfyui-profiles", {
      server: provider,
      model: app.model,
    });
    assert.equal(
      remote.contract.inputs.find((f) => f.name === "detail").effectiveDefault,
      false,
    );
    const args = {
      provider,
      model: app.model,
      prompt: "poster test",
      mode: "sync",
    };
    const issue = api.prepareDrawingRequest(
      args,
      {
        isComfyEntry: true,
        local: true,
        selectedEntry: { channelId: provider, item: app },
        comfyControls: controls,
        refImages: [],
        promptWritable: controls.visible.has("prompt"),
        imageSyntax: "none",
        contract,
        task: app.taskContract,
        profile: app.taskContract.profile,
        comfySize: "",
        comfySizeOptions: [],
        comfyNegative: "",
        comfyScalarValues: {},
        binding: api.workflowBinding(contract, app.taskContract.profile),
      },
      "",
      false,
      { locale: "en", t: (k) => k },
    );
    assert.equal(issue, null);
    assert.equal(args.size, undefined);
    await generate(native.callComfyWorkbench, args);
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[1][1].inputs, {
      brief: "poster test",
      detail: false,
      width: 512,
      height: 512,
    });
    console.log(
      "PASS new node: visual binding -> workbench -> native POST; model size and preset false",
    );
    const prior = posts.length;
    for (const seed of [-1, 1.5, "23"])
      await assert.rejects(
        generate(native.callMcpTool, { ...args, seed }),
        /seed/i,
      );
    assert.equal(posts.length, prior);
    console.log("PASS invalid seed never reaches queue");
    const failures = [];
    async function verify(label, run) {
      try {
        await run();
        console.log("PASS", label);
      } catch (error) {
        console.error("FAIL", label, error.message);
        failures.push(error);
      }
    }
    const { verifyProgress } = await import(
      new URL("comfy-qa-progress.mjs", import.meta.url)
    );
    await verifyProgress({
      server,
      posts,
      views,
      verify,
      async run(entry, fixture) {
        const fn =
          entry === "workbench"
            ? native.callComfyWorkbench
            : native.callMcpTool;
        progress = fixture;
        try {
          return await invoke(fn, "imagegen-generate", args, fixture.notify);
        } finally {
          progress = undefined;
        }
      },
    });
    async function checkDefault(fn, base, key, path, node, value) {
      const before = posts.length;
      for (const name of [key, path, path.replace(".", ".inputs.")]) {
        await assert.rejects(
          generate(fn, { ...base, params: { [name]: value } }),
          /locked|not exposed|not writable/i,
        );
      }
      assert.equal(posts.length, before);
      const result = await generate(fn, base);
      assert.equal(posts.length, before + 1);
      assert.equal(posts.at(-1)[node].inputs[key], value);
      for (const r of [result, ...result.requestSummaries]) {
        for (const field of [
          "effectiveParams",
          "requestedParams",
          "appliedParams",
          "paramDiff",
          "effective",
          "requested",
          "applied",
          "diff",
        ])
          assert.ok(
            !JSON.stringify(r[field] ?? {}).includes(key),
            `locked ${key} leaked in ${field}`,
          );
      }
    }
    await verify(
      "workbench-only default 0: Agent omission applies; explicit and dotted writes blocked",
      async () => {
        item.taskContract.profile.defaults = { gain: 0 };
        await save();
        await checkDefault(
          native.callMcpTool,
          { ...req, params: undefined },
          "gain",
          "2.gain",
          2,
          0,
        );
        for (const invalid of [11, false]) {
          item.taskContract.profile.defaults.gain = invalid;
          await save();
          const before = posts.length;
          await assert.rejects(
            generate(native.callMcpTool, { ...req, params: undefined }),
            /gain|default/i,
          );
          assert.equal(posts.length, before);
        }
      },
    );
    await verify(
      "Agent-only default false: workbench omission applies; explicit and dotted writes blocked",
      async () => {
        app.taskContract.profile.ui.detail = { editable: false };
        await save();
        await checkDefault(
          native.callComfyWorkbench,
          args,
          "detail",
          "1.detail",
          1,
          false,
        );
      },
    );
    await verify(
      "Agent-only override must not be silently dropped by workbench",
      async () => {
        const r = await generate(native.callMcpTool, {
          ...args,
          params: { detail: true },
        });
        assert.equal(posts.at(-1)[1].inputs.detail, true);
        const record = (await native.listImageLibrary()).find(
          (i) => i.relativePath === r.content[0].path,
        );
        const data = api.parseDrawingSnapshot(
          await native.readComfySnapshot(record.id),
        );
        assert.equal(data.params.detail, true);
        const contract = api.parseComfyContract(
          await native.describeComfyuiWorkflow(
            app.workflow,
            baseUrl,
            app.paramMap,
            JSON.stringify(app.agentControls),
            JSON.stringify(app.taskContract),
          ),
        );
        const target = {
          local: true,
          isComfyEntry: true,
          selectedEntry: { id: app.model, channelId: provider, item: app },
          task: app.taskContract,
          contract,
          comfyControls: api.deriveComfyWorkbenchControls(
            contract,
            app.taskContract,
          ),
          comfySizeOptions: [],
        };
        assert.throws(
          () => api.restoreDrawingDraft(data, target),
          /snapshotInput/,
        );
      },
    );
    const stages = structuredClone(app);
    stages.id = "qa-stage";
    stages.model = "stages";
    const graph2 = JSON.parse(stages.workflow);
    graph2[2] = {
      class_type: "QaStage",
      inputs: { source: ["1", 0], seed: 17 },
    };
    graph2[4] = {
      class_type: "QaStage",
      inputs: { source: ["2", 0], seed: 29 },
    };
    graph2[3].inputs.images = ["4", 0];
    stages.workflow = JSON.stringify(graph2);
    stages.paramMap = JSON.stringify({
      ...JSON.parse(app.paramMap),
      seed: ["2.seed", "4.seed"],
    });
    stages.agentControls.seed = { exposure: "basic" };
    const task = stages.taskContract;
    task.profile.ui.detail = { editable: true };
    task.profile.ui.seed = { editable: true };
    task.profile.workflowHash = JSON.parse(
      await native.describeComfyuiWorkflow(stages.workflow),
    ).workflowHash;
    channel.models.push(stages);
    await save();
    const c = api.parseComfyContract(
      await native.describeComfyuiWorkflow(
        stages.workflow,
        baseUrl,
        stages.paramMap,
        JSON.stringify(stages.agentControls),
        JSON.stringify(task),
      ),
    );
    const target = {
      local: true,
      isComfyEntry: true,
      selectedEntry: { id: stages.model, channelId: provider, item: stages },
      refImages: [],
      promptWritable: true,
      imageSyntax: "none",
      task,
      profile: task.profile,
      contract: c,
      comfyControls: api.deriveComfyWorkbenchControls(c, task),
      comfySizeOptions: [],
      binding: api.workflowBinding(c, task.profile),
    };
    for (const seed of [undefined, 0, 9007199254740993n, 18446744073709551615n])
      await verify(
        `snapshot -> restore -> submit: ${seed ?? "distinct template seeds"}`,
        async () => {
          const base = {
            provider,
            model: stages.model,
            prompt: "seed replay",
            mode: "sync",
          };
          const size = seed === 0 ? "640x640" : undefined;
          const r = await generate(native.callComfyWorkbench, {
            ...base,
            seed,
            size,
          });
          const checkPost = () => {
            const g = posts.at(-1);
            assert.deepEqual(
              [g[2].inputs.seed, g[4].inputs.seed],
              [seed ?? 17, seed ?? 29],
            );
            assert.equal(g[1].inputs.width, size ? 640 : 512);
          };
          checkPost();
          assert.equal(
            r.effectiveParams.seedSource,
            seed === undefined ? "template" : "request",
          );
          assert.equal(String(r.effectiveParams.seed), String(seed ?? 17));
          const record = (await native.listImageLibrary()).find(
            (i) => i.relativePath === r.content[0].path,
          );
          const data = api.parseDrawingSnapshot(
            await native.readComfySnapshot(record.id),
          );
          const draft = api.restoreDrawingDraft(data, target);
          assert.equal(draft.seed, String(seed ?? ""));
          assert.equal(draft.size, size ?? "");
          const replay = { ...base, prompt: draft.prompt };
          assert.equal(
            api.prepareDrawingRequest(
              replay,
              {
                ...target,
                executionHash: draft.executionHash,
                comfySize: draft.size,
                comfyNegative: draft.negative,
                comfyScalarValues: draft.values,
              },
              draft.seed,
              true,
              { locale: "en", t: (k) => k },
            ),
            null,
          );
          assert.equal(replay.executionHash, r.executionHash);
          assert.equal(replay.seed, seed);
          assert.equal(replay.size, size);
          await generate(native.callComfyWorkbench, replay);
          checkPost();
        },
      );
    const request = { model: stages.model, prompt: "verification" };
    await verify(
      "conflicting semantic and dotted writes rejected",
      async () => {
        const before = posts.length;
        await assert.rejects(
          generate(native.callMcpTool, {
            ...request,
            params: { detail: true, "1.inputs.detail": false },
          }),
          /conflict/i,
        );
        assert.equal(posts.length, before);
      },
    );
    await verify("model item id resolves to canonical model", async () => {
      const r = await generate(native.callMcpTool, {
        ...request,
        model: stages.id,
      });
      assert.equal(r.model, stages.model);
      assert.equal(r.profileId, stages.id);
    });
    await verify(
      "Agent -> snapshot -> workbench replay -> changed default blocked",
      async () => {
        const r = await generate(native.callMcpTool, request);
        const record = (await native.listImageLibrary()).find(
          (i) => i.relativePath === r.content[0].path,
        );
        const data = api.parseDrawingSnapshot(
          await native.readComfySnapshot(record.id),
        );
        assert.equal(data.executionHash, r.executionHash);
        const draft = api.restoreDrawingDraft(data, target);
        const replay = { ...request, provider, mode: "sync" };
        assert.equal(
          api.prepareDrawingRequest(
            replay,
            {
              ...target,
              executionHash: draft.executionHash,
              comfySize: draft.size,
              comfyNegative: draft.negative,
              comfyScalarValues: draft.values,
            },
            draft.seed,
            true,
            { locale: "en", t: (k) => k },
          ),
          null,
        );
        assert.notEqual(replay.executionHash, r.executionHash);
        assert.equal(replay.executionHash, data.workbenchExecutionHash);
        const run = await generate(native.callComfyWorkbench, replay);
        assert.equal(run.executionHash, replay.executionHash);
        const before = posts.length;
        stages.defaultSize = "640x640";
        await save();
        await assert.rejects(
          generate(native.callComfyWorkbench, replay),
          /executionHash/,
        );
        assert.equal(posts.length, before);
      },
    );
    delete stages.defaultSize;
    Object.assign(graph2[4].inputs, {
      width: 1024,
      height: 960,
      cfg: 3,
      negative: "default",
    });
    stages.workflow = JSON.stringify(graph2);
    task.profile.workflowHash = JSON.parse(
      await native.describeComfyuiWorkflow(stages.workflow),
    ).workflowHash;
    stages.paramMap = JSON.stringify({
      ...JSON.parse(stages.paramMap),
      width: ["1.width", "4.width"],
      height: ["1.height", "4.height"],
      cfg: "4.cfg",
      negative: "4.negative",
    });
    stages.agentControls.cfg = { exposure: "locked" };
    task.profile.ui.cfg = { editable: true };
    task.profile.defaults.cfg = 1;
    await save();
    await verify(
      "no model size: two template sizes remain independent",
      async () => {
        await generate(native.callMcpTool, request);
        const g = posts.at(-1);
        assert.deepEqual(
          [
            g[1].inputs.width,
            g[1].inputs.height,
            g[4].inputs.width,
            g[4].inputs.height,
          ],
          [768, 768, 1024, 960],
        );
      },
    );
    await verify(
      "locked standard default absent from all summaries and diagnostics",
      async () => {
        const r = await generate(native.callMcpTool, {
          ...request,
          negativePrompt: "test",
        });
        assert.equal(posts.at(-1)[4].inputs.cfg, 1);
        assert.doesNotMatch(r.contentPreview, /CFG=1/i);
        for (const entry of [r, ...r.requestSummaries])
          assert.equal(entry.effectiveParams.cfg, undefined);
      },
    );
    await verify(
      "invalid numeric tokens rejected by native before POST",
      async () => {
        const before = posts.length;
        for (const raw of ["1.0000000000000001", "-1e-400"])
          await assert.rejects(
            generate(native.callMcpTool, {
              ...request,
              seed: JSON.rawJSON(raw),
            }),
            /seed/i,
          );
        assert.equal(posts.length, before);
      },
    );
    await verify(
      "stage 4 layout uses its own 1024x960 canvas; real overflow still rejected",
      async () => {
        stages.paramMap = JSON.stringify({
          ...JSON.parse(stages.paramMap),
          layout: "4.layout",
        });
        stages.agentControls.layout = { exposure: "advanced" };
        // 像素框校验仅适用于 MOSSLayoutBoard，普通节点的同名字段没有此语义。
        graph2[4].class_type = "MOSSLayoutBoard";
        for (const x2 of [950, 1050]) {
          graph2[4].inputs.layout = JSON.stringify({
            width: 1024,
            height: 960,
            items: [
              { label: "object", caption: "test", box: [800, 100, x2, 300] },
            ],
          });
          stages.workflow = JSON.stringify(graph2);
          task.profile.workflowHash = JSON.parse(
            await native.describeComfyuiWorkflow(stages.workflow),
          ).workflowHash;
          await save();
          const before = posts.length;
          if (x2 === 950) {
            await generate(native.callMcpTool, request);
            assert.equal(posts.length, before + 1);
            const stage = posts.at(-1)[4];
            assert.equal(stage.class_type, "MOSSLayoutBoard");
            assert.equal(JSON.parse(stage.inputs.layout).items[0].box[2], x2);
          } else {
            await assert.rejects(
              generate(native.callMcpTool, request),
              /allowLayoutOverflow/,
            );
            assert.equal(posts.length, before);
          }
        }
      },
    );
    const { verifyLifecycle } = await import("./comfy-qa-lifecycle.mjs");
    await verifyLifecycle({
      native,
      api,
      verify,
      png,
      channel,
      provider,
      views,
      posts,
      stages,
      baseUrl,
    });
    if (failures.length)
      throw new AggregateError(failures, "isolated regression");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
