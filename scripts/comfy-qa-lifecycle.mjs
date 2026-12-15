// 仅由 check-comfy-native-roundtrip 的隔离子进程调用。所有上游均为临时回环服务。
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function verifyLifecycle({
  native,
  api,
  verify,
  png,
  channel,
  provider,
  posts,
  views,
  stages,
  baseUrl,
}) {
  assert.equal(
    native.comfyTestStorageRoot(),
    join(process.cwd(), "home", ".snowapp"),
  );
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(channel.baseUrl, baseUrl);
  const save = (channels) =>
    native.setSystemSetting(
      "QA",
      "imagegen_settings",
      JSON.stringify({
        channels,
        executionMode: "sync",
        maxConcurrentImages: 1,
      }),
    );
  const invoke = (fn, args, id = crypto.randomUUID(), notify = () => {}) =>
    fn(
      "imagegen-generate",
      api.drawingJson({
        ...args,
        mode: "sync",
        __snowImageGeneration: { interactionId: id },
      }),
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
  const run = async (...args) => JSON.parse(await invoke(...args));
  await verify(
    "same card: 3 active attempts + 3 retransmissions = exactly 3 prompts",
    async () => {
      const source = structuredClone(stages);
      source.id = "qa-rerun";
      source.model = "qa-rerun-stage";
      // 独立于上一个用例后续修改的布局和默认值。
      source.workflow = JSON.stringify({
        1: {
          class_type: "QaPoster",
          inputs: { brief: "original", width: 512, height: 512, detail: false },
        },
        2: { class_type: "QaStage", inputs: { source: ["1", 0], seed: 17 } },
        3: {
          class_type: "SaveImage",
          inputs: { images: ["2", 0], filename_prefix: "qa" },
        },
      });
      source.paramMap = JSON.stringify({ prompt: "1.brief", seed: "2.seed" });
      source.agentControls = { seed: { exposure: "basic" } };
      const { workflowHash } = JSON.parse(
        await native.describeComfyuiWorkflow(source.workflow, baseUrl),
      );
      source.taskContract = {
        operation: "t2i",
        outputs: { adapter: "image", nodeIds: ["3"] },
        profile: { workflowHash, revision: 1, label: "Rerun", ui: {} },
      };
      const local = { ...channel, model: source.model, models: [source] };
      await save([local]);
      const starts = posts.length;
      const ids = new Set();
      const target = {
        name: "imagegen-generate",
        interactionId: "original-card",
      };
      globalThis.window = {
        snow: {
          callMcpTool: async (name, wire, ...args) => {
            const id = args[5];
            assert.notEqual(id, target.interactionId);
            assert.ok(id && !ids.has(id));
            ids.add(id);
            const body = api.parseDrawingJson(wire);
            const a = await invoke(native.callMcpTool, body, id);
            const b = await invoke(native.callMcpTool, body, id);
            assert.equal(JSON.parse(a).taskId, JSON.parse(b).taskId);
            assert.deepEqual(JSON.parse(a).promptIds, JSON.parse(b).promptIds);
            return a;
          },
        },
      };
      try {
        let history = {
          channelId: provider,
          provider: "comfyui",
          profileId: source.id,
          model: source.model,
          workflowHash,
          profileRevision: 1,
        };
        for (const seed of [101, 102, 102]) {
          const output = await api.runImageGenCall(
            target,
            JSON.stringify({ prompt: "sample", seed }),
            history,
            "checked",
          );
          assert.equal(output.parsed.effectiveParams.seed, seed);
          history = output.parsed.history;
          assert.equal(history.canVarySeed, true);
        }
        assert.equal(ids.size, 3);
        assert.deepEqual(
          posts.slice(starts).map((g) => g[2].inputs.seed),
          [101, 102, 102],
        );
      } finally {
        delete globalThis.window;
      }
    },
  );
  await verify(
    "unknown upload + terminal prompt + omitted preview: workbench and agent submit same scoped graph",
    async () => {
      const workflow = JSON.stringify({
        1: { class_type: "QaUpload", inputs: { source: "sample.png" } },
        3: {
          class_type: "QaRender",
          inputs: { pixels: ["1", 0], prompt: "old" },
        },
        7: { class_type: "LoadImage", inputs: { image: "unused.png" } },
        8: { class_type: "PreviewImage", inputs: { images: ["7", 0] } },
      });
      const item = {
        id: "qa-foreign",
        model: "foreign",
        name: "Foreign",
        workflow,
        enabled: true,
      };
      const desc = api.readProfileGraph(
        await native.describeComfyuiWorkflow(workflow, baseUrl),
      );
      assert.deepEqual(desc.executionPlan.outputNodeIds, ["3"]);
      assert.equal(desc.executionPlan.activeNodeCount, 2);
      const form = api.startProfile(item, {}, desc);
      form.operation = "edit";
      form.references = [{ nodePath: "1.source", role: "base" }];
      form.standard.find((row) => row.name === "prompt").path = "3.prompt";
      const built = api.buildProfile(item, {}, form, desc, undefined, "");
      assert.ok(built.item, JSON.stringify(built));
      await save([{ ...channel, model: item.model, models: [built.item] }]);
      const raw = await native.describeComfyuiWorkflow(
        workflow,
        baseUrl,
        built.item.paramMap,
        JSON.stringify(built.item.agentControls),
        JSON.stringify(built.item.taskContract),
      );
      const contract = JSON.parse(JSON.parse(raw).contractJson);
      assert.ok(
        contract.inputs.some(
          (i) => i.name === "prompt" && i.workbenchEditable && i.agentWritable,
        ),
      );
      let reference = { data: png.toString("base64"), mimeType: "image/png" };
      for (const fn of [native.callComfyWorkbench, native.callMcpTool]) {
        const before = posts.length;
        const out = await run(fn, {
          provider,
          model: item.model,
          prompt: "new",
          images: [reference],
        });
        assert.equal(out.status, "completed", out.error || out.contentPreview);
        assert.equal(posts.length, before + 1);
        assert.deepEqual(Object.keys(posts.at(-1)).sort(), ["1", "3"]);
        assert.equal(posts.at(-1)[1].inputs.source, "qa-ref.png");
        assert.equal(posts.at(-1)[3].inputs.prompt, "new");
        assert.match(out.content[0].path, /^image\//);
        assert.equal(out.content[0].absolutePath, undefined);
        reference = {
          path: out.content[0].path,
          mimeType: out.content[0].mimeType,
        };
      }
      await verify(
        "missing library reference rejected before submission",
        async () => {
          const before = posts.length;
          const missing = await run(native.callMcpTool, {
            provider,
            model: item.model,
            prompt: "unavailable",
            images: [
              { path: "image/qa-not-indexed.png", mimeType: "image/png" },
            ],
          });
          assert.equal(missing.status, "failed");
          assert.equal(posts.length, before);
        },
      );
      await verify(
        "one prompt, only failed view retried, two surviving images linked to original input",
        async () => {
          const start = posts.length,
            reads = views.length;
          const result = await run(native.callMcpTool, {
            provider,
            model: item.model,
            prompt: "partial fixture",
            images: [reference],
          });
          assert.equal(result.partial, true, result.contentPreview);
          assert.equal(result.missingOutputCount, 1);
          assert.equal(result.missingOutputs[0].outputIndex, 1);
          assert.deepEqual(
            result.artifacts.map((a) => [a.outputIndex, a.contentIndex]),
            [
              [0, 0],
              [2, 1],
            ],
          );
          assert.equal(posts.length, start + 1);
          assert.deepEqual(views.slice(reads), [
            "first.png",
            "missing.png",
            "missing.png",
            "last.png",
          ]);
          const rows = await native.listImageLibrary();
          assert.equal(result.content.length, 2);
          for (const block of result.content) {
            const row = rows.find((i) => i.relativePath === block.path);
            assert.equal(row.hasWorkflowSnapshot, true);
            const snapshot = JSON.parse(await native.readComfySnapshot(row.id));
            assert.equal(snapshot.prompt, "partial fixture");
            assert.equal(
              (
                await native.readComfySnapshotReferences(
                  row.id,
                  snapshot.snapshotId,
                )
              )[0],
              "data:image/png;base64," + png.toString("base64"),
            );
          }
        },
      );
    },
  );
  const hits = [];
  let release;
  const hold = new Promise((r) => {
    release = r;
  });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    hits.push(JSON.parse(Buffer.concat(chunks)).prompt);
    if (hits.length === 1) await hold;
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ data: [{ b64_json: png.toString("base64") }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cloud = {
    id: "cloud-qa",
    provider: "openai",
    enabled: true,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "test-fixture",
    model: "gpt-image-1",
  };
  try {
    await verify(
      "preflight failure pins original local app after default changes (zero cloud calls)",
      async () => {
        await save([channel]);
        const body = { prompt: "local attempt" };
        const fail = await invoke(native.callMcpTool, body);
        const result = api.parseImageGenResult(fail);
        assert.equal(result.type, "error");
        assert.equal(result.history.channelId, provider);
        assert.equal(result.history.model, channel.model);
        await save([cloud, channel]);
        const retry = api.imageGenRunArgs(
          JSON.stringify(body),
          result.history,
          "checked",
        );
        const out = await run(native.callMcpTool, JSON.parse(retry));
        assert.equal(out.status, "failed");
        assert.equal(out.channelId, provider);
        assert.deepEqual(hits, []);
      },
    );
    await verify(
      "occupied cloud permit: cancelling the first handle blocks queued HTTP entirely",
      async () => {
        await save([cloud]);
        const wait = async (condition) => {
          for (let i = 0; i < 300; i++) {
            if (condition()) return;
            await delay(10);
          }
          throw Error("mock did not reach expected stage");
        };
        const first = run(native.callMcpTool, {
          prompt: "first",
          stream: false,
        });
        try {
          await wait(() => hits.length === 1);
          const handles = [];
          const second = run(
            native.callMcpTool,
            { prompt: "never submit", stream: false },
            crypto.randomUUID(),
            (chunk) => {
              if (chunk.stream === "tool_execution") handles.push(chunk.data);
            },
          );
          await wait(() => handles.length === 2);
          assert.notEqual(handles[0], handles[1]);
          assert.equal(
            await native.abortToolExecution(handles[0], "user"),
            true,
          );
          release();
          const [a, b] = await Promise.all([first, second]);
          assert.equal(a.status, "completed", a.error);
          assert.equal(b.status, "cancelled");
          assert.equal(b.channelId, cloud.id);
          assert.deepEqual(hits, ["first"]);
        } finally {
          release();
          await first;
        }
      },
    );
  } finally {
    release();
    server.close();
    server.closeAllConnections();
  }
}
