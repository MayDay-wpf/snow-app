/**
 * 生图结果展示回归：提示词正/负向分行、负向来源判定、工作流展示名、
 * 图集共同/差异参数、变体种子注入、历史投影与版本核对。
 *
 * 用 Node 原生 TypeScript 支持直接读源码；不编译打包，不连接真实图像服务。
 *
 * 这几组断言对应真实会踩的坑：
 * - 负向提示词一度藏在「工作流详情」折叠层里，用户必须展开才看得到；
 * - 工作流展示成一整条绝对路径，把参数行挤成一行省略号；
 * - 图集各格图注只显示截断到 24 字的提示词，看不出「这两张差在 seed / CFG」；
 * - 变体注入的 seed 范围必须与旧实现一致（2_147_483_647 上界）。
 */
import assert from "node:assert/strict";
import { drawingResultSummary } from "../src/renderer/components/rightPanel/drawingWorkbenchText.ts";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";

// Node 原生加载无扩展名的源码导入；移动端 UI 的文件图标依赖 TSX，解析器不用。
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "../fileIcons") {
      return {
        url: "data:text/javascript,export const fileIconEl = null",
        shortCircuit: true,
      };
    }
    if (specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      const file = `${specifier}.ts`;
      return next(
        existsSync(new URL(file, context.parentURL))
          ? file
          : `${specifier}/index.ts`,
        context,
      );
    }
    return next(specifier, context);
  },
});
const { parseImageGenResult: parseMobileResult } =
  await import("../src/mobile/tools/web.ts");
const base = new URL(
  "../src/renderer/components/mainContent/chatMessages/",
  import.meta.url,
);
const moduleUrl = new URL("toolCalls/imagegenUtils.ts", base);
const { parseImageGenResult } = await import(moduleUrl);
const {
  imageGenRetryHistory,
  imageGenRunArgs,
  imageGenRunOptions,
  runImageGenCall,
} = await import(new URL("toolCalls/imagegenRun.ts", base));
const { historyRows, hasImageGenVersion, partialFailureNote } = await import(
  new URL("toolCalls/imagegenHistory.ts", base)
);
const { projectImageGenerationTask, settleImageGenerationReceipt } =
  await import(new URL("utils/imageGenerationState.ts", base));
hooks.deregister();
const {
  formatParamValue,
  galleryArgsText,
  withReferenceImage,
  galleryCommonParams,
  galleryCommonDiff,
  galleryCommonSeed,
  galleryRequestTags,
  gallerySlotParams,
  galleryVaryingParams,
  parseImageGenArgs,
  randomVariantSeed,
  resolveNegativePrompt,
  resolvePromptSource,
  VARIANT_SEED_MAX,
  withVariantSeed,
  workflowFileLabel,
} = await import(moduleUrl);

let checks = 0;
const check = (label, fn) => {
  fn();
  checks += 1;
  console.log(`  ok  ${label}`);
};

// ---------------------------------------------------------------------------
// 1. 请求参数解析：负向提示词与工作流参数
// ---------------------------------------------------------------------------

check("parseImageGenArgs 解析 negativePrompt", () => {
  const parsed = parseImageGenArgs(
    JSON.stringify({ prompt: "cat", negativePrompt: "blurry, low quality" }),
  );
  assert.equal(parsed.negativePrompt, "blurry, low quality");
});

check("parseImageGenArgs 空 negativePrompt 不写入字段", () => {
  const parsed = parseImageGenArgs(
    JSON.stringify({ prompt: "cat", negativePrompt: "   " }),
  );
  assert.equal("negativePrompt" in parsed, false);
});

check("parseImageGenArgs 解析 params 对象", () => {
  const parsed = parseImageGenArgs(
    JSON.stringify({ prompt: "cat", params: { cfg: 5.5, "19.cfg": 5.5 } }),
  );
  assert.equal(parsed.params.cfg, 5.5);
  assert.equal(parsed.params["19.cfg"], 5.5);
});

check("parseImageGenArgs 忽略非对象 params（不伪造）", () => {
  const parsed = parseImageGenArgs(
    JSON.stringify({ prompt: "cat", params: [1, 2, 3] }),
  );
  assert.equal("params" in parsed, false);
});

// ---------------------------------------------------------------------------
// 2. 负向提示词来源判定
// ---------------------------------------------------------------------------

check("负向：请求值与生效值一致 → 标记请求", () => {
  const resolved = resolveNegativePrompt(
    { negative: "blurry" },
    { prompt: "cat", negativePrompt: "blurry" },
  );
  assert.deepEqual(resolved, { text: "blurry", source: "request" });
});

check("负向：只有生效值（模板）→ 标记模板", () => {
  const resolved = resolveNegativePrompt(
    { negative: "worst quality" },
    { prompt: "cat" },
  );
  assert.deepEqual(resolved, { text: "worst quality", source: "template" });
});

check("负向：请求值与生效值不同 → 展示生效值并标记模板", () => {
  const resolved = resolveNegativePrompt(
    { negative: "worst quality" },
    { prompt: "cat", negativePrompt: "blurry" },
  );
  assert.deepEqual(resolved, { text: "worst quality", source: "template" });
});

check("负向：无生效值（非工作流 provider）→ 回退请求值", () => {
  const resolved = resolveNegativePrompt(undefined, {
    prompt: "cat",
    negativePrompt: "blurry",
  });
  assert.deepEqual(resolved, { text: "blurry", source: "request" });
});

check("负向：两者都没有 → null（不渲染空行）", () => {
  assert.equal(resolveNegativePrompt(undefined, { prompt: "cat" }), null);
  assert.equal(resolveNegativePrompt({ negative: "   " }, null), null);
});

check("正向来源：与请求一致 → 请求，否则模板", () => {
  assert.equal(
    resolvePromptSource({ prompt: "cat" }, { prompt: "cat" }),
    "request",
  );
  assert.equal(
    resolvePromptSource({ prompt: "a photo of a cat" }, { prompt: "cat" }),
    "template",
  );
  assert.equal(resolvePromptSource(undefined, { prompt: "cat" }), null);
});

// ---------------------------------------------------------------------------
// 3. 工作流展示名
// ---------------------------------------------------------------------------

check("workflowFileLabel 去掉目录与 .api.json 后缀", () => {
  assert.equal(
    workflowFileLabel(
      "C:\\Users\\ExampleUser\\snowapp\\comfyui-workflows\\anima-t2i.api.json",
    ),
    "anima-t2i",
  );
});

check("workflowFileLabel 处理 POSIX 路径与普通 .json", () => {
  assert.equal(
    workflowFileLabel("/opt/comfy/workflows/moss-image.json"),
    "moss-image",
  );
});

check("workflowFileLabel 无后缀时原样保留文件名", () => {
  assert.equal(
    workflowFileLabel("D:/flows/qwen-t2i-base-bf16"),
    "qwen-t2i-base-bf16",
  );
});

// ---------------------------------------------------------------------------
// 4. 变体种子
// ---------------------------------------------------------------------------

check("randomVariantSeed 用注入随机源时结果可复现", () => {
  assert.equal(
    randomVariantSeed(() => 0.5),
    Math.floor(0.5 * VARIANT_SEED_MAX),
  );
  assert.equal(
    randomVariantSeed(() => 0),
    0,
  );
});

check("randomVariantSeed 始终落在 [0, VARIANT_SEED_MAX)", () => {
  for (const value of [0, 0.0001, 0.5, 0.999999]) {
    const seed = randomVariantSeed(() => value);
    assert.ok(seed >= 0 && seed < VARIANT_SEED_MAX);
    assert.ok(Number.isInteger(seed));
  }
});

check("withVariantSeed 只覆盖 seed，其余参数原样保留", () => {
  const argsJson = JSON.stringify({
    prompt: "cat",
    provider: "comfyui-local-native",
    model: "anima-t2i",
    size: "1024x1536",
  });
  const next = JSON.parse(withVariantSeed(argsJson, 20261129));
  assert.equal(next.seed, 20261129);
  assert.equal(next.prompt, "cat");
  assert.equal(next.provider, "comfyui-local-native");
  assert.equal(next.model, "anima-t2i");
  assert.equal(next.size, "1024x1536");
});

check("withVariantSeed 遇到非对象参数直接报错（不静默产出坏请求）", () => {
  assert.throws(() => withVariantSeed("[1,2,3]", 1));
  assert.throws(() => withVariantSeed("null", 1));
});

// ---------------------------------------------------------------------------
// 5. 图集图注：共同参数 vs 逐格差异参数
// ---------------------------------------------------------------------------

const slots = [
  { seed: 20261129, cfg: 5.5, steps: 30, size: "1024×1536" },
  { seed: 3005825288, steps: 30, size: "1024×1536" },
];

const differing = galleryVaryingParams(slots);

check("只有取值不同的项进入逐格差异", () => {
  // slot[1] 没有 cfg → cfg 与 seed 都是差异项，只是缺失格不展示自己
  assert.deepEqual(
    differing[0].map((item) => `${item.name}=${item.value}`),
    ["seed=20261129", "cfg=5.5"],
  );
  assert.deepEqual(
    differing[1].map((item) => `${item.name}=${item.value}`),
    ["seed=3005825288"],
  );
});

check("一项只在部分格子有值时也视为差异（缺失格不展示）", () => {
  const result = galleryVaryingParams([
    { seed: 1, cfg: 5.5 },
    { seed: 2, cfg: 5.5 },
  ]);
  assert.deepEqual(
    result[0].map((item) => item.name),
    ["seed"],
  );
  assert.deepEqual(
    result[1].map((item) => item.name),
    ["seed"],
  );
});

check("全部一致时差异为空", () => {
  const result = galleryVaryingParams([
    { seed: 7, cfg: 4.5 },
    { seed: 7, cfg: 4.5 },
  ]);
  assert.deepEqual(result[0], []);
  assert.deepEqual(result[1], []);
});

check("galleryCommonParams 只返回所有格都一致且已定义的项", () => {
  const common = galleryCommonParams(slots);
  assert.deepEqual(
    common.map((item) => `${item.name}=${item.value}`),
    ["steps=30", "size=1024×1536"],
  );
});

check("galleryCommonParams 有空格时视为不共同", () => {
  assert.deepEqual(galleryCommonParams([{ seed: 1 }, {}]), []);
});

// ---------------------------------------------------------------------------
// 6. 从请求/生效参数抽取图注字段
// ---------------------------------------------------------------------------

check("gallerySlotParams 生效值优先于请求值", () => {
  const slot = gallerySlotParams(
    { prompt: "cat", seed: 11, size: "1024x1536" },
    { seed: 22, cfg: 5.5, steps: 30, width: 1024, height: 1536 },
  );
  assert.equal(slot.seed, 22);
  assert.equal(slot.cfg, 5.5);
  assert.equal(slot.steps, 30);
  assert.equal(slot.size, "1024×1536");
});

check("gallerySlotParams 无生效值时回退请求参数与 params", () => {
  const slot = gallerySlotParams(
    {
      prompt: "cat",
      seed: 11,
      size: "1024x1536",
      params: { cfg: 6, steps: 28 },
    },
    undefined,
  );
  assert.equal(slot.seed, 11);
  assert.equal(slot.cfg, 6);
  assert.equal(slot.steps, 28);
  assert.equal(slot.size, "1024x1536");
});

check("gallerySlotParams 字符串 seed（超安全整数）原样保留", () => {
  const slot = gallerySlotParams(
    { prompt: "cat" },
    { seed: "9007199254740993" },
  );
  assert.equal(slot.seed, "9007199254740993");
});

// ---------------------------------------------------------------------------
// 7. 两边一致：差异 + 共同 覆盖同一个字段集合
// ---------------------------------------------------------------------------

check("差异项与共同项互斥且覆盖所有已定义字段", () => {
  const common = new Set(galleryCommonParams(slots).map((item) => item.name));
  const varying = new Set(
    galleryVaryingParams(slots)
      .flat()
      .map((item) => item.name),
  );
  for (const name of common) {
    assert.equal(varying.has(name), false);
  }
  assert.equal(common.size + varying.size, 4);
});

// 8. 桌面、手机与历史回填使用同一份结果，不读取真实配置或图片。
const historyFixture = {
  workflowHash: "opaque-workflow-fingerprint",
  profileRevision: 0,
  profileId: "fixture-id",
  profileLabel: "预设 A",
  promptIds: ["job-1", "job-2"],
  artifacts: [null, { arbitrary: true }],
};
const imageBlock = {
  type: "image",
  mimeType: "image/png",
  path: "upload/fixture.png",
};
const resultJson = JSON.stringify({ ...historyFixture, content: [imageBlock] });
const history = parseImageGenResult(resultJson).history;
const route = {
  prompt: "test",
  provider: "fixture-channel",
  model: "fixture-model",
  seed: 17,
  params: { cfg: 3, layout: { items: [] } },
  images: [imageBlock],
};
const pinned = { ...route, workflowHash: "stale", profileRevision: 99 };
const target = { name: "imagegen-generate", interactionId: "fixture" };
const call = { ...target, arguments: JSON.stringify(route), status: "running" };

// 从字面量构造样本；直接比对 JSON token，不能把期望与实际都经 Number 舍入。
const nestedParams =
  '{"7.seed":9007199254740993,"layout":{"items":[0,{"id":18446744073709551615}]}}';
const exactRequest = (seed) =>
  `{"prompt":"old","provider":"fixture-channel","model":"fixture-model","seed":${seed},"params":${nestedParams},"requestImages":[[]],"prompts":["old"],"n":2}`;
const seeds = [
  "9007199254740993",
  "18446744073709551615",
  "0",
  '"9007199254740993"',
  '"invalid"',
];

check("精度：原版本与最新重跑保留数字、字符串及嵌套参数", () => {
  for (const seed of seeds) {
    const checked = imageGenRunArgs(exactRequest(seed), history, "checked");
    const latest = imageGenRunArgs(checked, history, "latest");
    for (const wire of [checked, latest]) {
      assert.ok(wire.includes(`"seed":${seed},`), wire);
      assert.ok(wire.includes(`"params":${nestedParams}`), wire);
      assert.equal(JSON.parse(wire).workflowChannelId, route.provider);
    }
    assert.equal(JSON.parse(checked).profileRevision, 0);
    assert.ok(!("profileRevision" in JSON.parse(latest)));
  }
});

const checkAsync = async (label, fn) => {
  await fn();
  checks++;
  console.log(`  ok  ${label}`);
};
await checkAsync(
  "精度：变体只改顶层 seed，参考图替换不改其他数字",
  async () => {
    for (const seed of seeds) {
      const raw = exactRequest(seed);
      assert.equal(withVariantSeed(raw, 11), exactRequest(11));
      const next = await withReferenceImage(raw, imageBlock, "  new  ");
      assert.ok(next.includes(`"seed":${seed},`), next);
      assert.ok(next.includes(`"params":${nestedParams}`), next);
      const ref = JSON.parse(next);
      assert.deepEqual(ref.images, [
        { path: imageBlock.path, mimeType: imageBlock.mimeType },
      ]);
      assert.equal(ref.prompt, "new");
      assert.equal(ref.n, 1);
      assert.ok(!("requestImages" in ref || "prompts" in ref));
    }
    const inline = { data: "QQ==", mimeType: "image/png" };
    const cloud = JSON.parse(
      await withReferenceImage(
        '{"prompt":"old","provider":"openai"}',
        inline,
        " ",
      ),
    );
    assert.deepEqual(cloud, {
      prompt: "old",
      provider: "openai",
      images: [inline],
      n: 1,
    });
  },
);

check("精度：图集复制保留数字类型，无效 JSON 单独回退为原文", () => {
  const args = [...seeds.map(exactRequest), "not JSON"];
  const text = galleryArgsText(args.map((argsJson) => ({ argsJson })));
  assert.equal(
    JSON.stringify(
      JSON.parse(text, (_key, value, ctx) =>
        typeof value === "number" ? JSON.rawJSON(ctx.source) : value,
      ),
    ),
    `[${seeds.map(exactRequest).join(",")},"not JSON"]`,
  );
});

check("精度：请求、旧数字结果和差异展示不泄露 BigInt", () => {
  for (const seed of ["9007199254740993", "18446744073709551615", "0"]) {
    const args = parseImageGenArgs(exactRequest(seed));
    const display = seed === "0" ? 0 : seed;
    assert.equal(gallerySlotParams(args).seed, display);
    const result = parseImageGenResult(
      `{"content":[${JSON.stringify(imageBlock)}],"effectiveParams":{"seed":${seed},"applied":[{"name":"layout","value":${nestedParams}}],"diff":[{"name":"seed","requested":${seed},"effective":${nestedParams}}]}}`,
    );
    assert.equal(result.type, "success");
    assert.equal(result.effectiveParams.seed, display);
    assert.equal(
      formatParamValue(result.effectiveParams.diff[0].requested),
      seed,
    );
    assert.ok(
      formatParamValue(result.effectiveParams.applied[0].value).includes(
        "18446744073709551615",
      ),
    );
    assert.ok(JSON.stringify([args, result]).includes("9007199254740993"));
  }
  assert.equal(parseImageGenArgs(exactRequest('"invalid"')).seed, undefined);
});

check("历史：三语展示预设、零版本、完整指纹、任务 ID 和产物数", () => {
  assert.deepEqual(history, {
    workflowHash: historyFixture.workflowHash,
    profileRevision: 0,
    profileId: "fixture-id",
    profileLabel: "预设 A",
    promptIds: ["job-1", "job-2"],
    artifactCount: 2,
  });
  for (const [locale, label] of [
    ["en", "Preset"],
    ["zh-CN", "预设"],
    ["zh-TW", "預設"],
  ]) {
    const rows = historyRows(history, locale);
    assert.equal(rows[0][0], label);
    assert.deepEqual(
      rows.map(([, value]) => value),
      [
        "预设 A",
        "fixture-id",
        "0",
        historyFixture.workflowHash,
        "job-1, job-2",
        "2",
      ],
    );
  }
});

check("桌面和手机：历史占位符与图片标签仍可还原，不把产物当成图片", () => {
  const text = `${resultJson}\n@@image:upload/inline.png@@`;
  const desktop = parseImageGenResult(text);
  const mobile = parseMobileResult(text);
  assert.equal(desktop.images[0].path, "upload/inline.png");
  assert.equal(mobile.kind, "ok");
  assert.equal(mobile.imageCount, 1);
  assert.deepEqual(mobile.inlineDataUrls, ["upload/inline.png"]);
  assert.deepEqual(mobile.history, history);
  assert.deepEqual(desktop.history, history);
});

check("异步：完成 resultJson 原样投影，迟到的 pending 回执不覆盖版本", () => {
  const completed = projectImageGenerationTask(
    call,
    { status: "completed", taskId: "t", batchId: "b", resultJson },
    {},
  );
  assert.equal(completed.result, resultJson);
  const late = settleImageGenerationReceipt(
    completed,
    JSON.stringify({ status: "pending", taskId: "t" }),
  );
  assert.deepEqual(parseImageGenResult(late.result).history, history);
  assert.deepEqual(parseMobileResult(late.result).history, history);
  assert.equal(
    settleImageGenerationReceipt(call, resultJson).result,
    resultJson,
  );
});

check(
  "执行条件指纹：核对重跑锁定默认尺寸和授权版本，最新重跑只解除版本约束",
  () => {
    const result = parseImageGenResult(
      JSON.stringify({
        ...historyFixture,
        executionHash: "new-fingerprint",
        content: [imageBlock],
      }),
    );
    const checked = JSON.parse(
      imageGenRunArgs(
        JSON.stringify({ ...pinned, executionHash: "old" }),
        result.history,
        "checked",
      ),
    );
    assert.equal(checked.executionHash, "new-fingerprint");
    const latest = JSON.parse(
      imageGenRunArgs(JSON.stringify(checked), result.history, "latest"),
    );
    assert.equal(latest.executionHash, undefined);
    assert.equal(latest.workflowChannelId, route.provider);
    assert.equal(latest.workflowProfileId, historyFixture.profileId);
  },
);

check("失败任务：保留原始历史和错误，重试使用结果指纹而不是请求旧值", () => {
  const failed = projectImageGenerationTask(
    call,
    {
      status: "failed",
      taskId: "t",
      batchId: "b",
      resultJson: JSON.stringify({ ...historyFixture, error: "mismatch" }),
    },
    {},
  );
  const result = parseImageGenResult(failed.result);
  assert.equal(result.message, "mismatch");
  assert.deepEqual(result.history, { ...history, failed: true });
  assert.deepEqual(parseMobileResult(failed.result).history, result.history);
  assert.deepEqual(
    JSON.parse(
      imageGenRunArgs(JSON.stringify(pinned), result.history, "checked"),
    ),
    {
      ...route,
      mode: "sync",
      workflowChannelId: route.provider,
      workflowProfileId: history.profileId,
      workflowHash: history.workflowHash,
      profileRevision: 0,
    },
  );
});

check("旧记录、残缺或非法字段不拼凑版本，不从生效参数猜测", () => {
  const legacy = JSON.stringify({
    content: [imageBlock],
    effectiveParams: historyFixture,
  });
  assert.equal(parseImageGenResult(legacy).history, undefined);
  assert.equal(parseMobileResult(legacy).history, undefined);
  for (const fields of [
    {},
    { workflowHash: " " },
    { profileRevision: 1 },
    { workflowHash: "x", profileRevision: "1" },
    { workflowHash: "x", profileRevision: 1.5 },
    { workflowHash: "x", profileRevision: -1 },
  ]) {
    const result = parseImageGenResult(
      JSON.stringify({ content: [imageBlock], ...fields }),
    );
    const hash = fields.workflowHash === "x";
    assert.equal(hasImageGenVersion(result.history), hash);
    const expected = { ...route, mode: "sync" };
    if (hash || fields.profileRevision === 1)
      expected.workflowChannelId = route.provider;
    if (hash) expected.workflowHash = "x";
    if (fields.profileRevision === 1) expected.profileRevision = 1;
    assert.deepEqual(
      JSON.parse(imageGenRunArgs(call.arguments, result.history, "checked")),
      expected,
    );
  }
  assert.deepEqual(
    JSON.parse(imageGenRunArgs(JSON.stringify(pinned), undefined, "checked")),
    { ...pinned, workflowChannelId: route.provider, mode: "sync" },
  );
  assert.throws(() => imageGenRunArgs("[]", history, "latest"));
});

const resultHistory = (fields) =>
  parseImageGenResult(JSON.stringify({ content: [imageBlock], ...fields }))
    .history;
const localRoute = {
  provider: "comfyui",
  channelId: "actual-channel",
  model: "actual-model",
};
const actual = {
  provider: localRoute.channelId,
  model: localRoute.model,
  workflowChannelId: localRoute.channelId,
  workflowProfileId: history.profileId,
};

check("画廊变体：各格使用实际渠道、模型、预设和版本，保留参考图与参数", () => {
  for (const revision of [1, 2]) {
    const version = {
      workflowHash: `hash-${revision}`,
      profileRevision: revision,
    };
    const channelId = `channel-${revision}`;
    const model = `model-${revision}`;
    const profileId = `profile-${revision}`;
    const source = resultHistory({ ...version, channelId, model, profileId });
    const variant = withVariantSeed(call.arguments, 100 + revision);
    assert.deepEqual(JSON.parse(imageGenRunArgs(variant, source, "checked")), {
      ...route,
      ...version,
      mode: "sync",
      seed: 100 + revision,
      provider: channelId,
      model,
      workflowChannelId: channelId,
      workflowProfileId: profileId,
    });
  }
});

check("默认、协议或旧别名请求均以实际结果为准，最新只移除版本和指纹", () => {
  const source = resultHistory({ ...historyFixture, ...localRoute });
  for (const args of [
    { prompt: "x" },
    { ...pinned, provider: "auto" },
    { ...pinned, provider: "comfyui" },
    pinned,
  ]) {
    const checked = JSON.parse(
      imageGenRunArgs(JSON.stringify(args), source, "checked"),
    );
    assert.deepEqual(checked, {
      ...args,
      ...actual,
      mode: "sync",
      workflowHash: history.workflowHash,
      profileRevision: 0,
    });
    const latest = JSON.parse(
      imageGenRunArgs(JSON.stringify(args), source, "latest"),
    );
    const expected = { ...args, ...actual, mode: "sync" };
    delete expected.workflowHash;
    delete expected.profileRevision;
    assert.deepEqual(latest, expected);
    assert.deepEqual(
      JSON.parse(imageGenRunArgs(JSON.stringify(latest), undefined, "latest")),
      expected,
    );
  }
});

check("无预设仍固定渠道模型，有指纹就核对，不构造空预设或版本", () => {
  for (const workflowHash of [undefined, "hash-only"]) {
    const source = resultHistory({
      ...localRoute,
      profileId: null,
      workflowHash,
    });
    assert.equal(hasImageGenVersion(source), !!workflowHash);
    for (const mode of ["checked", "latest"]) {
      const expected = {
        provider: localRoute.channelId,
        workflowChannelId: localRoute.channelId,
        model: localRoute.model,
        mode: "sync",
      };
      if (workflowHash && mode === "checked")
        expected.workflowHash = workflowHash;
      assert.deepEqual(
        JSON.parse(imageGenRunArgs("{}", source, mode)),
        expected,
      );
    }
  }
});

check("旧本地记录缺确切目标拒绝重跑，不猜测协议默认渠道或模型", () => {
  for (const mode of ["checked", "latest"]) {
    for (const provider of [
      undefined,
      "auto",
      "ComfyUI",
      "openai",
      "gemini",
      "novelai",
    ]) {
      const args = JSON.stringify({ provider, model: "known" });
      assert.throws(() => imageGenRunArgs(args, history, mode), /ComfyUI/);
    }
    for (const source of [
      resultHistory({ provider: "comfyui" }),
      resultHistory({ effectiveParams: { workflow: "a.json" } }),
    ]) {
      assert.throws(() => imageGenRunArgs("{}", source, mode), /ComfyUI/);
    }
    assert.throws(
      () => imageGenRunArgs('{"workflowHash":"old"}', undefined, mode),
      /ComfyUI/,
    );
    assert.throws(
      () => imageGenRunArgs('{"provider":"local-id"}', history, mode),
      /ComfyUI/,
    );
    const legacy = resultHistory({ provider: "comfyui", model: "known" });
    assert.deepEqual(
      JSON.parse(imageGenRunArgs('{"provider":"local-id"}', legacy, mode)),
      {
        provider: "local-id",
        workflowChannelId: "local-id",
        model: "known",
        mode: "sync",
      },
    );
  }
});

check("云端历史不注入工作流路由，也不覆盖原请求", () => {
  const cloud = resultHistory({
    provider: "openai",
    model: "remote",
    channelId: "remote-id",
  });
  assert.equal(cloud, undefined);
  for (const mode of ["checked", "latest"]) {
    assert.deepEqual(JSON.parse(imageGenRunArgs(call.arguments, cloud, mode)), {
      ...route,
      mode: "sync",
    });
  }
});

check("旧请求显式最新：删除两项顶层版本约束，保留渠道和已有预设身份", () => {
  for (const source of [history, undefined]) {
    const expected = {
      ...route,
      workflowChannelId: route.provider,
      mode: "sync",
    };
    if (source) expected.workflowProfileId = source.profileId;
    assert.deepEqual(
      JSON.parse(imageGenRunArgs(JSON.stringify(pinned), source, "latest")),
      expected,
    );
  }
});

// 纯内存 IPC 替身：拒绝时没有任何隐式第二次调用。
const requests = [];
const attempts = new Set();
globalThis.window = {
  snow: {
    callMcpTool: async (name, args, ...rest) => {
      assert.equal(name, target.name);
      const id = rest[5];
      assert.ok(typeof id === "string" && id.trim());
      assert.notEqual(id, target.interactionId);
      assert.ok(!attempts.has(id));
      attempts.add(id);
      assert.equal(rest[7], undefined); // 不回写会话
      assert.equal(rest[8], undefined); // 不挂到原批次
      const request = JSON.parse(args);
      requests.push(request);
      return "workflowHash" in request
        ? JSON.stringify({ error: "version mismatch" })
        : resultJson;
    },
  },
};
try {
  await assert.rejects(
    runImageGenCall(target, "{}", history, "latest"),
    /ComfyUI/,
  );
  check("模拟 IPC：旧路由不明确时不发请求", () => {
    assert.equal(requests.length, 0);
  });
  const source = resultHistory({ ...historyFixture, ...localRoute });
  await assert.rejects(
    runImageGenCall(target, call.arguments, source, "checked"),
    /version mismatch/,
  );
  check("模拟 IPC：原版本拒绝后不自动重跑", () => {
    assert.equal(requests.length, 1);
    assert.equal(requests[0].profileRevision, 0);
    assert.equal(requests[0].workflowHash, history.workflowHash);
    assert.equal(requests[0].workflowChannelId, localRoute.channelId);
    assert.equal(requests[0].workflowProfileId, history.profileId);
  });
  const latest = await runImageGenCall(
    target,
    JSON.stringify(pinned),
    source,
    "latest",
  );
  check("模拟 IPC：明确选择最新后返回新的图和版本供下一次核对", () => {
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], { ...route, ...actual, mode: "sync" });
    assert.deepEqual(latest.parsed.history, history);
    assert.deepEqual(JSON.parse(latest.argsJson), requests[1]);
    assert.deepEqual(
      JSON.parse(
        imageGenRunArgs(latest.argsJson, latest.parsed.history, "checked"),
      ),
      requests[0],
    );
  });
} finally {
  delete globalThis.window;
}

await checkAsync(
  "同卡同参连续重跑：独立任务、同次重投去重、预览不串格或倒灌",
  async () => {
    const tasks = new Map();
    const callbacks = [];
    const submit = (id) => {
      if (!tasks.has(id)) tasks.set(id, `attempt-${tasks.size}`);
      return tasks.get(id);
    };
    const send = (callback, index, data) =>
      callback({
        stream: "imagegen",
        data: JSON.stringify({
          type: "partial_image",
          index,
          data,
          mimeType: "image/png",
        }),
      });
    globalThis.window = {
      snow: {
        callMcpTool: async (_name, args, ...rest) => {
          const [, , , , onChunk, id, , conversationId, batch] = rest;
          assert.equal(JSON.parse(args).mode, "sync");
          assert.equal(conversationId, undefined);
          assert.equal(batch, undefined);
          assert.ok(id && id !== target.interactionId);
          const data = submit(id);
          assert.equal(submit(id), data);
          callbacks.push(onChunk);
          await Promise.resolve();
          send(onChunk, 2, "old");
          send(onChunk, 0, data);
          send(onChunk, 2, "updated");
          return JSON.stringify({
            content: [{ type: "image", mimeType: "image/png", data }],
          });
        },
      },
    };
    try {
      const frames = [[], [], []];
      const run = (i) =>
        runImageGenCall(
          i === 2 ? { name: target.name } : target,
          call.arguments,
          undefined,
          "checked",
          (images) => frames[i].push(images.map(({ data }) => data)),
        );
      const first = await run(0);
      const pending = Promise.all([run(1), run(2)]);
      send(callbacks[0], 3, "late");
      const outputs = [first, ...(await pending)];
      assert.equal(tasks.size, 3);
      assert.equal(target.interactionId, "fixture");
      for (const [i, output] of outputs.entries()) {
        const data = `attempt-${i}`;
        assert.equal(output.parsed.images[0].data, data);
        assert.deepEqual(frames[i], [
          ["old"],
          [data, "old"],
          [data, "updated"],
        ]);
      }
    } finally {
      delete globalThis.window;
    }
  },
);

// 对照原生 finish_image_result + ComfyUI 顶层明细 + runtime 终态，不依赖真实图库。
const receipt = (fields = {}) =>
  JSON.stringify({
    provider: "comfyui",
    channelId: "studio",
    model: "board",
    status: "completed",
    content: [
      {
        type: "image",
        mimeType: "image/png",
        path: "image/2026-12-12/test.png",
        absolutePath: "C:/untrusted.png",
      },
    ],
    ...fields,
  });
const regressions = [
  [
    "本地失败无 status 仍按回执锁定路由和零版本，最新只移除核对项",
    () => {
      const result = parseImageGenResult(
        JSON.stringify({
          error: "offline",
          ...localRoute,
          profileId: "preset",
          profileRevision: 0,
          workflowHash: "recorded",
        }),
      );
      const args = '{"prompt":"x","provider":"auto","executionHash":"exec"}';
      const expected = {
        prompt: "x",
        provider: localRoute.channelId,
        workflowChannelId: localRoute.channelId,
        model: localRoute.model,
        workflowProfileId: "preset",
        mode: "sync",
      };
      assert.deepEqual(imageGenRunOptions(args, result), {
        workflow: true,
        canRun: true,
        canVary: false,
        canReference: false,
      });
      assert.deepEqual(
        JSON.parse(imageGenRunArgs(args, result.history, "checked")),
        {
          ...expected,
          profileRevision: 0,
          workflowHash: "recorded",
          executionHash: "exec",
        },
      );
      assert.deepEqual(
        JSON.parse(imageGenRunArgs(args, result.history, "latest")),
        expected,
      );
      const old = parseImageGenResult('{"error":"legacy"}');
      assert.equal(
        JSON.parse(
          imageGenRunArgs(JSON.stringify(expected), old.history, "checked"),
        ).workflowChannelId,
        localRoute.channelId,
      );
    },
  ],
  [
    "新回执：桌面和手机无损显示分阶段值，单图和图集不回退到首阶段或请求值",
    () => {
      const raw = receipt({
        canVarySeed: true,
        inputImageCount: 1,
        partial: true,
        missingOutputCount: 2,
        effectiveParams: {
          seed: 1,
          seedSource: "request",
          cfg: 4.5,
          steps: 20,
          width: 640,
          height: 960,
        },
        stageValues: {
          seed: [1, "exact", "9007199254740993"],
          cfg: [4.5, 2],
          steps: [20, 10],
          width: [640, 1280],
          sampler: ["a", "b"],
        },
      }).replace('"exact"', "18446744073709551615");
      const parsed = parseImageGenResult(raw);
      assert.equal(parsed.type, "success");
      assert.equal(parsed.images.length, 1);
      const { history: h, effectiveParams: effective } = parsed;
      assert.deepEqual(parseMobileResult(raw).history, h);
      assert.deepEqual(h.stageValues.seed, [
        1,
        "18446744073709551615",
        "9007199254740993",
      ]);
      assert.deepEqual(effective, { stageValues: h.stageValues });
      assert.doesNotThrow(() => JSON.stringify(parsed));
      for (const locale of ["zh-CN", "zh-TW", "en"]) {
        const rows = historyRows(h, locale);
        assert.ok(
          rows.some(
            ([key, value]) =>
              key.includes("seed") &&
              value === "1 → 18446744073709551615 → 9007199254740993",
          ),
        );
        assert.ok(rows.some(([, value]) => value === "a → b"));
        assert.match(partialFailureNote(h, "", locale), /2$/);
      }
      const args = {
        prompt: "x",
        seed: 1,
        params: { cfg: 4.5, steps: 20 },
        size: "640×960",
      };
      const staged = { args, effective };
      const ordinary = {
        args,
        effective: { seed: 1, cfg: 4.5, steps: 20, width: 640, height: 960 },
      };
      for (const entries of [
        [staged, ordinary],
        [ordinary, staged],
        [staged, staged],
      ]) {
        const slots = entries.map(({ args, effective }) =>
          gallerySlotParams(args, effective),
        );
        assert.equal(galleryCommonSeed(entries), undefined);
        assert.deepEqual(galleryCommonParams(slots), []);
        assert.equal(galleryRequestTags(entries).size, undefined);
      }
      assert.equal(
        galleryRequestTags([
          { args: { ...args, provider: "a", model: "a" } },
          { args: { ...args, provider: "b", model: "b" } },
        ]).model,
        undefined,
      );
      assert.equal(
        imageGenRunOptions(JSON.stringify(args), parsed).canVary,
        true,
      );
      const wire = imageGenRunArgs(JSON.stringify(args), h, "checked");
      for (const key of [
        "stageValues",
        "partial",
        "missingOutputCount",
        "canVarySeed",
        "inputImageCount",
      ])
        assert.ok(!(key in JSON.parse(wire)));
    },
  ],
  [
    "布局告警独立于缺图，工作台和卡片共用三语提示，云端忽略本地标记",
    () => {
      const result = parseImageGenResult(
        receipt({ layoutWarning: true, partial: false }),
      );
      assert.equal(result.type, "success");
      assert.equal(result.history.layoutWarning, true);
      assert.equal(partialFailureNote(result.history, "", "en"), "");
      for (const locale of ["en", "zh-CN", "zh-TW"]) {
        const text = drawingResultSummary(locale, result).partialNote;
        assert.match(text, /MOSS/);
        const both = drawingResultSummary(locale, {
          ...result,
          history: { ...result.history, missingOutputCount: 2 },
        }).partialNote;
        assert.ok(both.includes(text) && both.includes("2"));
      }
      assert.equal(
        parseImageGenResult(receipt({ layoutWarning: "true" })).history
          .layoutWarning,
        undefined,
      );
      assert.equal(
        parseImageGenResult(
          receipt({
            provider: "openai",
            layoutWarning: true,
            effectiveParams: {},
          }),
        ).history?.layoutWarning,
        undefined,
      );
    },
  ],
  [
    "部分失败：结构化计数、无数量提示与旧云端并行错误互不误报，非法字段不伪造",
    () => {
      const h = parseImageGenResult(
        receipt({
          canVarySeed: false,
          inputImageCount: 0,
          partial: false,
          missingOutputCount: 0,
        }),
      ).history;
      assert.equal(h.inputImageCount, 0);
      assert.equal(h.canVarySeed, false);
      assert.equal(h.partial, false);
      assert.equal(h.missingOutputCount, 0);
      assert.equal(partialFailureNote(h, "generated", "zh-CN"), "");
      assert.match(
        partialFailureNote({ ...h, partial: true }, "", "en"),
        /not generated/,
      );
      assert.equal(
        partialFailureNote(
          undefined,
          "ok\n1/3 parallel requests failed: busy",
          "en",
        ),
        "1/3 parallel requests failed: busy",
      );
      const bad = parseImageGenResult(
        receipt({
          canVarySeed: "true",
          inputImageCount: -1,
          missingOutputCount: 1.5,
          partial: "yes",
          stageValues: { steps: [], cfg: [1, null, 3], seed: [{}] },
          effectiveParams: {
            canVarySeed: true,
            inputImageCount: 1,
            partial: true,
          },
        }),
      );
      assert.deepEqual(bad.history, {
        provider: "comfyui",
        channelId: "studio",
        model: "board",
      });
      const placeholder = parseImageGenResult(
        receipt({
          canVarySeed: true,
          content: [
            {
              type: "image",
              mimeType: "image/png",
              data: "[attached as multimodal image]",
            },
          ],
        }),
      );
      assert.equal(
        imageGenRunOptions(call.arguments, placeholder).canVary,
        false,
      );
    },
  ],
  [
    "重跑再失败：保存本次云端渠道，保留核对指纹，禁止回退和自动重发",
    async () => {
      const failures = [
        {
          error: "busy",
          provider: "openai",
          channelId: "second",
          model: "image",
        },
        {
          error: "changed",
          retryRouteUnavailable: true,
          ...localRoute,
          workflowHash: "different",
        },
      ];
      globalThis.window = {
        snow: { callMcpTool: async () => JSON.stringify(failures.shift()) },
      };
      const args = '{"prompt":"x"}';
      const source = resultHistory({
        ...localRoute,
        workflowHash: "original",
        executionHash: "contract",
      });
      try {
        const rejected = async (original) => {
          try {
            await runImageGenCall(target, args, original, "checked");
          } catch (error) {
            return imageGenRetryHistory(error, original);
          }
          assert.fail("expected rejection");
        };
        const retry = await rejected(undefined);
        assert.deepEqual(JSON.parse(imageGenRunArgs(args, retry, "checked")), {
          prompt: "x",
          provider: "second",
          retryChannelId: "second",
          retryProvider: "openai",
          model: "image",
          mode: "sync",
        });
        const blocked = await rejected(source);
        assert.equal(blocked.workflowHash, "original");
        assert.equal(blocked.executionHash, "contract");
        assert.equal(blocked.retryRouteUnavailable, true);
        assert.throws(
          () => imageGenRunArgs(args, blocked, "latest"),
          /Cannot verify/,
        );
        assert.throws(
          () =>
            imageGenRunArgs(
              args,
              imageGenRetryHistory(new Error("offline")),
              "checked",
            ),
          /Cannot verify/,
        );
        assert.equal(failures.length, 0);
      } finally {
        delete globalThis.window;
      }
    },
  ],
  [
    "停止时已入库的 ComfyUI 结果不被取消提示吞掉",
    () => {
      const raw = JSON.stringify({
        status: "cancelled",
        provider: "comfyui",
        cleanupOutcome: "alreadyFinished",
        partial: true,
        missingOutputCount: 1,
        content: [
          { type: "image", path: "image/qa/ok.png", mimeType: "image/png" },
        ],
      });
      const result = parseImageGenResult(raw);
      assert.equal(result.type, "success");
      assert.equal(result.images[0].path, "image/qa/ok.png");
      assert.equal(result.history.partial, true);
      assert.equal(parseMobileResult(raw).images[0].path, "image/qa/ok.png");
    },
  ],
  [
    "失败路由：无状态、旧默认、协议和不可证回执均在 IPC 前拦截，最新不绕过",
    async () => {
      let sent = 0;
      globalThis.window = {
        snow: {
          callMcpTool: async () => {
            sent++;
            return receipt();
          },
        },
      };
      try {
        for (const fields of [
          { error: "legacy" },
          { status: "failed", message: "failed" },
          { status: "cancelled" },
          { error: "partial", provider: "gemini", model: "m" },
          {
            error: "unknown",
            provider: "comfyui",
            effectiveParams: { channelId: "guess", model: "guess" },
          },
          { error: "unknown", ...localRoute, retryRouteUnavailable: true },
          {
            error: "unknown",
            provider: "novelai",
            channelId: "paid",
            model: "m",
            retryRouteUnavailable: true,
          },
        ]) {
          const raw = JSON.stringify(fields);
          const parsed = parseImageGenResult(raw);
          assert.equal(parsed.type, "error");
          assert.deepEqual(parseMobileResult(raw).history, parsed.history);
          for (const provider of [
            undefined,
            "auto",
            "ComfyUI",
            "openai",
            "gemini",
            "novelai",
            ...(fields.retryRouteUnavailable ? ["explicit-id"] : []),
          ]) {
            const args = JSON.stringify({ provider, prompt: "x", model: "m" });
            assert.equal(imageGenRunOptions(args, parsed).canRun, false);
            for (const mode of ["checked", "latest"]) {
              await assert.rejects(
                runImageGenCall(target, args, parsed.history, mode),
                /Cannot verify/,
              );
            }
          }
        }
        assert.equal(sent, 0);
      } finally {
        delete globalThis.window;
      }
    },
  ],
  [
    "云端失败按真实 ID 锁定，三种协议均无工作流字段，普通成功仍沿用原请求",
    () => {
      for (const provider of ["openai", "gemini", "novelai"]) {
        const channelId = `${provider}-second`;
        const fields = { provider, channelId, model: "paid-model" };
        const args =
          '{"prompt":"x","provider":"auto","model":"alias","seed":18446744073709551615}';
        const success = parseImageGenResult(receipt(fields));
        assert.equal(success.history, undefined);
        assert.equal(imageGenRunOptions(args, success).canVary, true);
        assert.equal(
          imageGenRunArgs(args, success.history, "checked"),
          args.slice(0, -1) + ',"mode":"sync"}',
        );
        for (const status of [undefined, "failed"]) {
          const raw = JSON.stringify({ ...fields, error: "busy", status });
          const result = parseImageGenResult(raw);
          assert.deepEqual(result.history, { ...fields, failed: true });
          assert.deepEqual(parseMobileResult(raw).history, result.history);
          assert.deepEqual(imageGenRunOptions(args, result), {
            workflow: false,
            canRun: true,
            canVary: false,
            canReference: false,
          });
          for (const mode of ["checked", "latest"]) {
            const wire = imageGenRunArgs(args, result.history, mode);
            assert.match(wire, /"seed":18446744073709551615/);
            assert.deepEqual(JSON.parse(wire), {
              ...JSON.parse(args),
              provider: channelId,
              retryChannelId: channelId,
              retryProvider: provider,
              model: fields.model,
              mode: "sync",
            });
            assert.equal(imageGenRunArgs(wire, undefined, "checked"), wire);
          }
        }
      }
      const old = parseImageGenResult('{"error":"legacy"}');
      const wire = imageGenRunArgs(call.arguments, old.history, "checked");
      assert.equal(JSON.parse(wire).retryChannelId, route.provider);
    },
  ],
  [
    "混合图集逐调用筛选：仅有效成功格能变体，模板零种子、旧回执与云端兼容",
    () => {
      const args = '{"prompt":"x","seed":9}';
      const options = (raw) =>
        imageGenRunOptions(args, parseImageGenResult(raw));
      const slots = [
        receipt({ canVarySeed: false, effectiveParams: { seed: 22 } }),
        receipt({ canVarySeed: true }),
        receipt({ error: "busy", canVarySeed: true }),
        receipt({ effectiveParams: { seed: 0, seedSource: "template" } }),
        receipt({
          effectiveParams: { seed: 1 },
          paramDiff: [{ name: "seed", reason: "locked" }],
        }),
        receipt({ effectiveParams: { workflow: "no-seed" } }),
        receipt({ provider: "openai", channelId: "cloud" }),
        receipt({ retryRouteUnavailable: true, canVarySeed: true }),
        receipt({ channelId: null, canVarySeed: true }),
        '{"status":"pending","taskId":"wait"}',
        "bad json",
        undefined,
      ];
      assert.deepEqual(
        slots.flatMap((raw, i) => (options(raw).canVary ? [i] : [])),
        [1, 3, 6],
      );
      assert.equal(options(slots[2]).canRun, true);
      assert.equal(
        imageGenRunOptions("bad", parseImageGenResult(slots[1])).canVary,
        false,
      );
    },
  ],
  [
    "换图：零槽、多槽及旧记录原始多输入均先于读图拒绝，不丢控制图",
    async () => {
      let reads = 0;
      const resolve = async () => {
        reads++;
        return "data:image/png;base64,iVBORw0KGgo=";
      };
      const image = parseImageGenResult(receipt()).images[0];
      for (const [fields, extra] of [
        [{ inputImageCount: 0 }, {}],
        [{ inputImageCount: 2 }, {}],
        [{ referenceSlots: [{ index: 1 }, { index: 2 }] }, {}],
        [{ inputImageCount: 1 }, { images: [{}, {}] }],
        [{}, { requestImages: [[imageBlock, {}]] }],
        [{}, { requestImages: [[imageBlock], [imageBlock]] }],
        [{}, { markup: true, images: [imageBlock, imageBlock] }],
      ]) {
        const args = JSON.stringify({ ...route, ...extra });
        const result = parseImageGenResult(receipt(fields));
        assert.equal(imageGenRunOptions(args, result).canReference, false);
        await assert.rejects(
          withReferenceImage(args, image, "edit", resolve, result),
          /single image/,
        );
      }
      assert.equal(reads, 0);
    },
  ],
  [
    "换图：清除原图蒙版、批次和标注附件，保留生效路由、版本与无损参数",
    async () => {
      const result = parseImageGenResult(
        receipt({
          inputImageCount: 1,
          canVarySeed: false,
          workflowHash: "hash",
          executionHash: "exec",
          profileId: "preset",
          profileRevision: 0,
        }),
      );
      const args =
        exactRequest("18446744073709551615").slice(0, -1) +
        ',"mask":{"data":"old"},"markup":true,"inputFidelity":"high","frameCount":4,"frameDurationMs":120,"outputFormat":"gif"}';
      assert.equal(imageGenRunOptions(args, result).canReference, true);
      const next = await withReferenceImage(
        args,
        imageBlock,
        "edit",
        undefined,
        result,
      );
      const wire = imageGenRunArgs(next, result.history, "checked");
      assert.ok(wire.includes('"seed":18446744073709551615'));
      assert.ok(wire.includes(nestedParams));
      const { seed, params, ...rest } = JSON.parse(wire);
      assert.deepEqual(rest, {
        prompt: "edit",
        images: [{ path: imageBlock.path, mimeType: imageBlock.mimeType }],
        n: 1,
        mode: "sync",
        provider: "studio",
        workflowChannelId: "studio",
        model: "board",
        workflowProfileId: "preset",
        workflowHash: "hash",
        executionHash: "exec",
        profileRevision: 0,
      });
      const cloud = await withReferenceImage(
        '{"prompt":"x","provider":"openai","images":[{},{}],"markup":true}',
        imageBlock,
        "edit",
      );
      assert.equal(JSON.parse(cloud).images.length, 1);
      assert.ok(!("markup" in JSON.parse(cloud)));
    },
  ],
  [
    "图集：旧新回执的完整差异必须全格相同，缺失或不一致时与调用顺序无关",
    () => {
      const slot = (fields) => ({
        effective: parseImageGenResult(receipt(fields)).effectiveParams,
      });
      const cfg = { name: "cfg", requested: 5, effective: 4, reason: "locked" };
      const layout = {
        name: "layout",
        requested: { x: 1, y: [2, 3] },
        effective: null,
      };
      const a = slot({ paramDiff: [cfg, layout] });
      const b = slot({
        effectiveParams: {
          diff: [{ ...layout, requested: { y: [2, 3], x: 1 } }, cfg],
        },
      });
      assert.equal(galleryCommonDiff([]), undefined);
      for (const other of [
        slot({}),
        slot({ effectiveParams: { seed: 0 } }),
        slot({ paramDiff: [cfg] }),
        slot({
          paramDiff: [cfg, { ...layout, requested: { x: 1, y: [3, 2] } }],
        }),
        slot({ paramDiff: [{ ...cfg, reason: "different" }, layout] }),
        slot({ paramDiff: [{ ...cfg, effective: 3 }, layout] }),
      ]) {
        assert.equal(galleryCommonDiff([a, b, other]), undefined);
        assert.equal(galleryCommonDiff([other, b, a]), undefined);
      }
      assert.deepEqual(galleryCommonDiff([a, b]), a.effective.diff);
      assert.deepEqual(galleryCommonDiff([b, a]), a.effective.diff);
    },
  ],
  [
    "点号 seed/noise_seed 原键原词法透传，变体只替换顶层种子",
    async () => {
      for (const token of [
        "1.0000000000000001",
        "-1e-400",
        "-0",
        "42.0",
        "1e400",
        "18446744073709551615",
      ]) {
        const raw = `{"prompt":"x","seed":17,"params":{"7.seed":${token},"12.noise_seed":${token},"cfg":4.5}}`;
        for (const text of [
          imageGenRunArgs(raw, undefined, "checked"),
          imageGenRunArgs(raw, undefined, "latest"),
          withVariantSeed(raw, 0),
          await withReferenceImage(raw, imageBlock, "x"),
          galleryArgsText([{ argsJson: raw }]),
        ]) {
          assert.equal(text.match(/"7\.seed":\s*([^,}\s]+)/)?.[1], token);
          assert.equal(
            text.match(/"12\.noise_seed":\s*([^,}\s]+)/)?.[1],
            token,
          );
          assert.match(text, /"cfg":\s*4\.5\s*}/);
        }
        assert.equal(
          withVariantSeed(raw, 0),
          raw.replace('"seed":17', '"seed":0'),
        );
      }
    },
  ],
  [
    "图库只解析相对路径，拒绝异常路径或读取失败，不使用回执绝对路径",
    async () => {
      const image = parseImageGenResult(receipt()).images[0];
      const reads = [];
      const resolve = async (path) => {
        reads.push(path);
        return "data:image/png;base64,iVBORw0KGgo=";
      };
      for (const provider of ["studio", "openai", "gemini", "novelai"]) {
        const raw = `{"prompt":"old","provider":"${provider}","model":"m","seed":18446744073709551615}`;
        const next = await withReferenceImage(raw, image, "edit", resolve);
        assert.ok(next.includes('"seed":18446744073709551615'));
        assert.deepEqual(JSON.parse(next).images, [
          { data: "iVBORw0KGgo=", mimeType: "image/png" },
        ]);
        assert.equal(JSON.parse(next).provider, provider);
      }
      for (const path of [
        "C:/outside.png",
        "/tmp/outside.png",
        "image/../x.png",
        "upload/../x.png",
        "image/a.txt",
        "image//x.png",
        "image/C:/x.png",
      ]) {
        await assert.rejects(async () =>
          withReferenceImage("{}", { ...image, path }, "x", resolve),
        );
      }
      assert.deepEqual(reads, Array(4).fill(image.path));
      for (const data of [
        null,
        "data:text/plain;base64,QQ==",
        "data:image/png;base64,QQ==",
      ]) {
        await assert.rejects(async () =>
          withReferenceImage("{}", image, "x", async () => data),
        );
      }
    },
  ],
  [
    "非法数字原词法交给原生拒绝，普通浮点参数保持数值",
    async () => {
      for (const token of [
        "1.0000000000000001",
        "-1e-400",
        "1e0",
        "-0",
        "42.0",
        "1e100",
        "1e400",
      ]) {
        const raw = `{"prompt":"x","seed":${token},"params":{"cfg":4.5,"steps":20}}`;
        for (const text of [
          imageGenRunArgs(raw, undefined, "checked"),
          imageGenRunArgs(raw, undefined, "latest"),
          await withReferenceImage(raw, imageBlock, "x"),
          galleryArgsText([{ argsJson: raw }]),
        ]) {
          assert.equal(text.match(/"seed":\s*([^,}\s]+)/)?.[1], token);
        }
        assert.deepEqual(JSON.parse(withVariantSeed(raw, 0)), {
          prompt: "x",
          seed: 0,
          params: { cfg: 4.5, steps: 20 },
        });
      }
    },
  ],
  [
    "云端共同种子支持 0、两个大整数，混合来源不冒充模板",
    () => {
      for (const token of ["0", "9007199254740993", "18446744073709551615"]) {
        const calls = ["openai", "gemini", "novelai"].map((provider) => ({
          args: parseImageGenArgs(
            `{"prompt":"x","provider":"${provider}","seed":${token}}`,
          ),
        }));
        assert.equal(galleryCommonSeed(calls)?.seed, token === "0" ? 0 : token);
        assert.equal(galleryCommonSeed([...calls, { args: null }]), undefined);
        assert.equal(
          galleryCommonSeed([
            { args: null, effective: { seed: token, seedSource: "template" } },
            ...calls,
          ])?.seedSource,
          undefined,
        );
        assert.equal(
          galleryCommonSeed([
            { args: null, effective: { seed: 0, seedSource: "template" } },
            { args: null, effective: { seed: 0, seedSource: "template" } },
          ]).seedSource,
          "template",
        );
      }
    },
  ],
  [
    "真实顶层生效明细、差异和参考槽位优先于旧嵌套字段",
    () => {
      const result = parseImageGenResult(
        receipt({
          effectiveParams: {
            seed: "18446744073709551615",
            applied: [{ name: "old" }],
          },
          appliedParams: [{ name: "layout", value: "exact" }],
          paramDiff: [{ name: "7.seed", requested: "exact", effective: null }],
          referenceSlots: [{ index: 1, target: "9.image" }],
        }).replaceAll('"exact"', "9007199254740993"),
      );
      assert.equal(result.effectiveParams.applied[0].value, "9007199254740993");
      assert.equal(
        result.effectiveParams.diff[0].requested,
        "9007199254740993",
      );
      assert.deepEqual(result.effectiveParams.referenceSlots, [
        { index: 1, target: "9.image" },
      ]);
      assert.equal(result.effectiveParams.seed, "18446744073709551615");
      assert.doesNotThrow(() => JSON.stringify(result));
    },
  ],
  [
    "仅 executionHash 的失败请求仍允许显式最新，保持原路由",
    () => {
      for (const key of [
        "executionHash",
        "workflowChannelId",
        "workflowProfileId",
      ]) {
        const raw = JSON.stringify({
          provider: "studio",
          model: "board",
          prompt: "x",
          [key]: "studio",
        });
        assert.equal(parseImageGenArgs(raw).hasVersionConstraint, true);
        assert.equal(
          JSON.parse(imageGenRunArgs(raw, undefined, "checked"))[key],
          "studio",
        );
        const latest = JSON.parse(imageGenRunArgs(raw, undefined, "latest"));
        assert.equal(latest.workflowChannelId, "studio");
        assert.equal(latest.executionHash, undefined);
      }
      assert.equal(
        parseImageGenArgs(
          '{"provider":"studio","model":"board","executionHash":"x","images":[{}]}',
        )?.hasVersionConstraint,
        true,
      );
    },
  ],
  [
    "展示只允许 u64，结果兼容十进制字符串，请求字符串不转型",
    () => {
      for (const seed of [
        "-1",
        "1.25",
        "-1e-400",
        "1.0000000000000001",
        "18446744073709551616",
        '"invalid"',
        '"-1"',
        '"18446744073709551616"',
        '"1e0"',
      ]) {
        assert.equal(parseImageGenArgs(exactRequest(seed))?.seed, undefined);
        assert.equal(
          parseImageGenResult(
            receipt({ effectiveParams: { seed: "invalid" } }).replace(
              '"invalid"',
              seed,
            ),
          ).effectiveParams?.seed,
          undefined,
        );
      }
      assert.equal(parseImageGenArgs(exactRequest('"42"')).seed, undefined);
      assert.equal(
        parseImageGenResult(receipt({ effectiveParams: { seed: "0" } }))
          .effectiveParams.seed,
        "0",
      );
    },
  ],
];
for (const [label, test] of regressions) {
  try {
    await checkAsync(label, test);
  } catch (error) {
    console.error(`  FAIL  ${label}`, error);
    process.exitCode = 1;
  }
}
console.log(`\n${checks} checks passed`);
