/**
 * 绘图工作台回归：契约解析 / 控件翻译 / 契约缓存键 / 种子三态 / 工作流白名单。
 *
 * 使用 Node 原生 TypeScript 支持，直接导入
 * 纯函数模块并断言；不新增依赖、不落盘临时文件。
 *
 * 这几组断言对应工作台真实会踩的坑：
 * - 契约未就绪时只允许纯提示词（不许带尺寸 / 参考图 / 参数覆盖）；
 * - 缓存键必须含 baseUrl 与实际生效的 workflow / paramMap / 策略指纹；
 * - 种子留空随机、填了原值提交、超安全整数绝不静默取整；
 * - 参数覆盖只由当前契约控件列表决定（换模型后旧值不串台）；
 * - 第 7 组直接用真机 `comfyui-describe` 输出（scripts/fixtures）断言。
 *
 * 关于「留空随机」：这是**工作台交互决定**，不是 API 语义。工具层省略 `seed`
 * 仍沿用模板 seed（Agent 复现依赖它）；只有工作台点「生成」时才显式注入随机值，
 * 否则模板 seed 固定会导致同一提示词永远出同一张图。
 */
import { drawingJson } from "../src/renderer/components/rightPanel/drawingJson.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const scriptsDir = dirname(fileURLToPath(import.meta.url));
import {
  buildWorkflowParams,
  classifyCancelCleanup,
  cancellationResult,
  createDrawingRun,
  createPromptOptimizationRun,
  promptUnchanged,
  workflowBinding,
  workflowInputIssue,
  presetReferenceCount,
  galleryReferenceAction,
  matchesComfySchema,
  coerceSeedValue,
  comfyContractCacheKey,
  deriveComfyWorkbenchControls,
  normalizeLayoutForSubmit,
  parseComfyContract,
  parseLayoutJson,
  randomWorkflowSeed,
  resolveRequestSeed,
  scaleLayout,
  workflowRequestAllowedKeys,
} from "../src/renderer/components/rightPanel/comfyContract.ts";

let checks = 0;
const check = (label, fn) => {
  fn();
  checks += 1;
  console.log(`  ok  ${label}`);
};

import {
  dispatchDrawingReference,
  subscribeDrawingReference,
} from "../src/renderer/utils/drawingReferenceBus.ts";

check("懒加载期间同一参考图可占两个角色，按选择顺序且只投递一次", () => {
  const selected = ["image/a.png", "image/b.png", "image/a.png"];
  for (const path of selected) dispatchDrawingReference({ path });
  const received = [];
  const listen = () =>
    subscribeDrawingReference((ref) => received.push(ref.path));
  const unsubscribe = listen();
  unsubscribe();
  const again = listen();
  again();
  assert.deepEqual(received, selected);
});

/** 契约输入的最小构造器（只写工作台会读的字段）。 */
const input = (name, overrides = {}) => ({
  name,
  valueType: "string",
  exposure: "basic",
  exposed: true,
  resolvedFrom: "builtin",
  ...overrides,
});

const describePayload = (inputs) => ({ contract: { inputs, warnings: [] } });

/** 把契约包装成 describe 的返回文本（工具直出 JSON）。 */
const describeText = (inputs) => JSON.stringify(describePayload(inputs));

const controlsOf = (inputs) =>
  deriveComfyWorkbenchControls(parseComfyContract(describeText(inputs)));

// ---------------------------------------------------------------
// 1. describe 载荷解析：裸 JSON 与 MCP content 包装两种外形
// ---------------------------------------------------------------

check("裸 JSON 与 content[].text 包装都能解析出同一契约", () => {
  const payload = describePayload([input("prompt"), input("seed")]);
  const direct = parseComfyContract(JSON.stringify(payload));
  const wrapped = parseComfyContract(
    JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(payload) }],
    }),
  );
  assert.equal(direct.inputs.length, 2);
  assert.deepEqual(
    wrapped.inputs.map((item) => item.name),
    direct.inputs.map((item) => item.name),
  );
});

check("非契约 / 坏 JSON / 缺 inputs 一律返回 null（退回保守基线）", () => {
  for (const raw of ["", "not json", "{}", '{"contract":{}}', "[]"]) {
    assert.equal(parseComfyContract(raw), null);
  }
});

// ---------------------------------------------------------------
// 2. 契约 → 控件：可写性只看 exposed 与 exposure
// ---------------------------------------------------------------

check("locked / exposed=false 的输入都不开放", () => {
  const caps = controlsOf([
    input("prompt"),
    input("seed", { exposure: "locked", exposed: false }),
    input("cfg", { exposed: false }),
  ]);
  assert.equal(caps.capabilities.supportsSeed, false);
  assert.deepEqual(
    caps.scalars.map((item) => item.name),
    [],
  );
});

check("basic / advanced 标量按 exposure 归位，枚举带 options", () => {
  const caps = controlsOf([
    input("steps", {
      valueType: "integer",
      schema: { minimum: 1, maximum: 40 },
    }),
    input("cfg", { exposure: "advanced", valueType: "number" }),
    input("sampler_name", {
      exposure: "advanced",
      schema: { enum: ["euler", "dpmpp_2m"] },
    }),
  ]);
  assert.deepEqual(
    caps.scalars.map((item) => [item.name, item.exposure, item.kind]),
    [
      ["steps", "basic", "integer"],
      ["cfg", "advanced", "number"],
      ["sampler_name", "advanced", "enum"],
    ],
  );
  assert.deepEqual(
    caps.scalars.find((item) => item.name === "sampler_name").options,
    ["euler", "dpmpp_2m"],
  );
});

check("纯文生图契约（无 image 槽位）→ 不开放参考图", () => {
  const caps = controlsOf([input("prompt"), input("seed")]);
  assert.equal(caps.capabilities.supportsReference, false);
  assert.equal(caps.capabilities.maxReferenceImages, 0);
});

check("多槽位未全部由 paramMap 落点时收敛为 1 张", () => {
  const partial = controlsOf([
    input("image", { resolvedFrom: "paramMap" }),
    input("image2"),
  ]);
  assert.equal(partial.capabilities.maxReferenceImages, 1);
  const confirmed = controlsOf([
    input("image", { resolvedFrom: "paramMap" }),
    input("image2", { resolvedFrom: "paramMap" }),
  ]);
  assert.equal(confirmed.capabilities.maxReferenceImages, 2);
});

check("width 与 height 双双可写才开放尺寸控件", () => {
  assert.equal(
    controlsOf([input("width"), input("height")]).sizeWritable,
    true,
  );
  assert.equal(controlsOf([input("width")]).sizeWritable, false);
});

check("negative 可写时给出模板值作为占位", () => {
  const caps = controlsOf([
    input("negative", { example: "worst quality" }),
    input("negative2", { exposure: "locked" }),
  ]);
  assert.equal(caps.negativeWritable, true);
  assert.equal(caps.negativeTemplate, "worst quality");
});

// ---------------------------------------------------------------
// 3. 种子：留空随机 / 固定原值 / 超安全整数不静默舍入
// ---------------------------------------------------------------

const workflowSeed = {
  supportsSeed: true,
  workflowDriven: true,
  contractReady: true,
};

check("留空 + 契约就绪 → 注入随机种子（0 ≤ seed < 2^31，整数）", () => {
  for (let i = 0; i < 32; i += 1) {
    const decided = resolveRequestSeed("", workflowSeed);
    assert.ok(Number.isSafeInteger(decided.seed));
    assert.ok(decided.seed >= 0 && decided.seed < 2_147_483_647);
  }
});

check("留空 + 契约未就绪 → 不注入任何推测性种子", () => {
  assert.deepEqual(
    resolveRequestSeed("", { ...workflowSeed, contractReady: false }),
    {},
  );
  assert.deepEqual(
    resolveRequestSeed("   ", { ...workflowSeed, contractReady: false }),
    {},
  );
});

check("固定种子按原值提交，不做任何取整", () => {
  assert.deepEqual(resolveRequestSeed("424242", workflowSeed), {
    seed: 424242,
  });
  assert.deepEqual(resolveRequestSeed(" 7\n", workflowSeed), { seed: 7 });
  assert.deepEqual(coerceSeedValue("9007199254740991"), {
    value: 9007199254740991,
  });
});

check("超安全整数返回错误且不产出 value（绝不提交舍入值）", () => {
  for (const raw of [
    "9007199254740992",
    "9007199254740993",
    "18446744073709551615",
    "99999999999999999999999",
  ]) {
    const decided = coerceSeedValue(raw);
    assert.equal(decided.value, undefined);
    assert.match(decided.error, /安全整数/);
  }
});

check("非整数 / 负数 / 科学计数法 / 小数都拒绝", () => {
  for (const raw of ["-1", "1.5", "1e5", "0x10", "abc", "1 2"]) {
    const decided = coerceSeedValue(raw);
    assert.equal(decided.value, undefined);
    assert.ok(decided.error);
  }
});

check("模型明确不支持 seed 时既不注入也不提交", () => {
  const unsupported = {
    supportsSeed: false,
    workflowDriven: true,
    contractReady: true,
  };
  assert.deepEqual(resolveRequestSeed("", unsupported), {});
  assert.deepEqual(resolveRequestSeed("123", unsupported), {});
});

check("非工作流模型留空不注入随机（保持服务商默认）", () => {
  assert.deepEqual(
    resolveRequestSeed("", {
      supportsSeed: true,
      workflowDriven: false,
      contractReady: true,
    }),
    {},
  );
});

check("randomWorkflowSeed 落在 32 位非负区间", () => {
  for (let i = 0; i < 64; i += 1) {
    const seed = randomWorkflowSeed();
    assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed < 2_147_483_647);
  }
});

// ---------------------------------------------------------------
// 4. 契约缓存键：端点 + 实际生效的工作流 / 映射 + 策略指纹
// ---------------------------------------------------------------

const baseParts = {
  entryKey: "comfyui-local-native|anima-t2i",
  baseUrl: "http://127.0.0.1:8188",
  itemWorkflow: "",
  channelWorkflow: "anima.api.json",
  itemParamMap: "",
  channelParamMap: '{"steps":"19.steps","cfg":"19.cfg"}',
  agentControls: { cfg: { max: 6 } },
  taskContract: { operation: "t2i" },
};

check(
  "改 baseUrl / workflow / paramMap / agentControls / taskContract 都换键",
  () => {
    const key = comfyContractCacheKey(baseParts);
    assert.notEqual(
      comfyContractCacheKey({ ...baseParts, baseUrl: "http://127.0.0.1:8288" }),
      key,
    );
    assert.notEqual(
      comfyContractCacheKey({ ...baseParts, channelWorkflow: "qwen.api.json" }),
      key,
    );
    assert.notEqual(
      comfyContractCacheKey({
        ...baseParts,
        itemWorkflow: "anima-v2.api.json",
      }),
      key,
    );
    assert.notEqual(
      comfyContractCacheKey({
        ...baseParts,
        channelParamMap: '{"steps":"3.steps"}',
      }),
      key,
    );
    assert.notEqual(
      comfyContractCacheKey({
        ...baseParts,
        agentControls: { cfg: { max: 8 } },
      }),
      key,
    );
    assert.notEqual(
      comfyContractCacheKey({
        ...baseParts,
        taskContract: { operation: "i2i" },
      }),
      key,
    );
  },
);

check("模型项为空时回退渠道级：与直接给渠道级值同一个键", () => {
  assert.equal(
    comfyContractCacheKey({
      entryKey: "e",
      baseUrl: " u ",
      channelWorkflow: "w.api.json",
      channelParamMap: "{p}",
    }),
    comfyContractCacheKey({
      entryKey: "e",
      baseUrl: "u",
      itemWorkflow: "   ",
      channelWorkflow: "w.api.json",
      itemParamMap: "",
      channelParamMap: "{p}",
    }),
  );
});

check("模型项值优先于渠道级，且重复计算稳定", () => {
  const withItem = comfyContractCacheKey({
    ...baseParts,
    itemWorkflow: "item.api.json",
  });
  assert.notEqual(withItem, comfyContractCacheKey(baseParts));
  assert.equal(
    withItem,
    comfyContractCacheKey({ ...baseParts, itemWorkflow: "item.api.json" }),
  );
});

// ---------------------------------------------------------------
// 5. 提交白名单：契约未就绪 = 纯提示词
// ---------------------------------------------------------------

check("契约未就绪：白名单只剩 prompt / provider / model / seed / mode", () => {
  const keys = workflowRequestAllowedKeys({ contractReady: false });
  assert.deepEqual([...keys].sort(), [
    "mode",
    "model",
    "prompt",
    "provider",
    "seed",
  ]);
  for (const forbidden of ["size", "params", "negativePrompt", "images"]) {
    assert.equal(keys.includes(forbidden), false);
  }
});

check("契约就绪：才放行尺寸 / 参考图 / 负向词 / 参数覆盖", () => {
  const keys = workflowRequestAllowedKeys({ contractReady: true });
  for (const allowed of [
    "prompt",
    "seed",
    "size",
    "images",
    "negativePrompt",
    "params",
  ]) {
    assert.equal(keys.includes(allowed), true);
  }
});

// ---------------------------------------------------------------
// 6. 参数覆盖组装：只填 CFG 就只发 CFG；换模型后旧值不串台
// ---------------------------------------------------------------

check("只填 CFG 时 params 里只有 cfg（steps 留空不提交）", () => {
  const controls = controlsOf([
    input("steps", { exposure: "advanced", valueType: "integer" }),
    input("cfg", { exposure: "advanced", valueType: "number" }),
  ]);
  const built = buildWorkflowParams(controls, { cfg: "5.5" });
  assert.deepEqual(built.params, { cfg: 5.5 });
  assert.equal(built.error, undefined);
});

check("全部留空 → 不产生 params（沿用模板，不写任何键）", () => {
  const controls = controlsOf([
    input("steps", { valueType: "integer" }),
    input("cfg", { valueType: "number" }),
  ]);
  assert.deepEqual(buildWorkflowParams(controls, {}).params, {});
  assert.deepEqual(buildWorkflowParams(controls, { cfg: "" }).params, {});
});

check("换模型后残留的旧键不在新契约控件列表 → 不会被提交", () => {
  // anima 表单里填过 cfg=5.5 steps=26；切到只暴露 steps 的工作流。
  const anima = controlsOf([
    input("steps", { exposure: "advanced", valueType: "integer" }),
    input("cfg", { exposure: "advanced", valueType: "number" }),
  ]);
  const animaBuilt = buildWorkflowParams(anima, { cfg: "5.5", steps: "26" });
  assert.deepEqual(animaBuilt.params, { cfg: 5.5, steps: 26 });

  const narrowed = controlsOf([
    input("steps", { exposure: "advanced", valueType: "integer" }),
  ]);
  const afterSwitch = buildWorkflowParams(narrowed, {
    cfg: "5.5",
    steps: "26",
  });
  assert.deepEqual(afterSwitch.params, { steps: 26 });
  assert.equal("cfg" in afterSwitch.params, false);
});

check("越界标量整单拒绝，不返回半截 params", () => {
  const controls = controlsOf([
    input("cfg", {
      exposure: "advanced",
      valueType: "number",
      schema: { minimum: 0, maximum: 10 },
    }),
    input("steps", { exposure: "advanced", valueType: "integer" }),
  ]);
  const built = buildWorkflowParams(controls, { cfg: "150", steps: "30" });
  assert.deepEqual(built.params, {});
  assert.match(built.error, /cfg/);
});

check("枚举只接受契约给出的选项", () => {
  const controls = controlsOf([
    input("sampler_name", {
      exposure: "advanced",
      schema: { enum: ["euler", "dpmpp_2m"] },
    }),
  ]);
  assert.deepEqual(
    buildWorkflowParams(controls, { sampler_name: "dpmpp_2m" }).params,
    { sampler_name: "dpmpp_2m" },
  );
  assert.match(
    buildWorkflowParams(controls, { sampler_name: "lms" }).error,
    /不在可选值内/,
  );
});

// ---------------------------------------------------------------
// 7. 真机契约样本：三条验收项直接对着真实 describe 输出断言
// ---------------------------------------------------------------

const fixture = (name) =>
  readFileSync(join(scriptsDir, "fixtures", name), "utf8");

/** 走完整链路：describe 文本 → 契约 → 控件。 */
const controlsFromFixture = (name) =>
  deriveComfyWorkbenchControls(parseComfyContract(fixture(name)));

check("[真机·anima] 无 image 槽位 → 参考图入口必须隐藏", () => {
  const caps = controlsFromFixture("comfy-contract-anima.json");
  assert.equal(caps.capabilities.supportsReference, false);
  assert.equal(caps.capabilities.maxReferenceImages, 0);
  // DrawingRefStrip 的隐藏条件正是这个组合。
  const stripHidden = caps.capabilities.supportsReference === false;
  assert.equal(stripHidden, true);
});

check("[真机·anima] 只填 CFG=5.5 → 请求只带 cfg 一项覆盖", () => {
  const caps = controlsFromFixture("comfy-contract-anima.json");
  const built = buildWorkflowParams(caps, { cfg: "5.5" });
  assert.deepEqual(built.params, { cfg: 5.5 });
  // 尺寸未填 → 不提交 size（后端走模型默认），种子留空由工作台注入。
  assert.equal("steps" in built.params, false);
  assert.equal("seed" in built.params, false);
});

check("[真机·anima] 契约范围已与 agentControls 求交（256–4096）", () => {
  const caps = controlsFromFixture("comfy-contract-anima.json");
  const width = caps.scalars.find((item) => item.name === "width");
  // width/height 是专用控件，不在 scalars；用契约原文断言边界。
  const contract = parseComfyContract(fixture("comfy-contract-anima.json"));
  const bound = contract.inputs.find((item) => item.name === "width");
  assert.equal(bound.schema.minimum, 256);
  assert.equal(bound.schema.maximum, 4096);
  assert.equal(caps.sizeWritable, true);
  assert.equal(width, undefined);
});

check("[真机·moss-merge] paramMap 关闭的 negative 不出控件、不提交", () => {
  const caps = controlsFromFixture("comfy-contract-moss-merge.json");
  assert.equal(caps.negativeWritable, false);
  const built = buildWorkflowParams(caps, { negative: "should be ignored" });
  assert.equal("negative" in built.params, false);
});

check("[真机·moss-merge] agentControls 锁定的 character_boxes 不出控件", () => {
  const caps = controlsFromFixture("comfy-contract-moss-merge.json");
  const names = caps.scalars.map((item) => item.name);
  assert.equal(names.includes("character_boxes"), false);
  // 结构化槽位交给 Agent，不进标量列表。
  assert.equal(names.includes("layout"), false);
  assert.deepEqual(names, ["cfg", "steps"]);
});

check(
  "[真机·moss-merge] 模板 seed 3005825288 超 32 位，固定后仍原值提交",
  () => {
    const caps = controlsFromFixture("comfy-contract-moss-merge.json");
    const contract = parseComfyContract(
      fixture("comfy-contract-moss-merge.json"),
    );
    const seed = contract.inputs.find((item) => item.name === "seed");
    assert.equal(seed.example, 3005825288);
    // 这正好证明「只能用 32 位随机范围」不够：固定模板值必须无损往返。
    assert.deepEqual(
      resolveRequestSeed("3005825288", {
        supportsSeed: caps.capabilities.supportsSeed,
        workflowDriven: true,
        contractReady: true,
      }),
      { seed: 3005825288 },
    );
  },
);

check(
  "[真机·切换模型] anima 的 cfg 值在 moss 契约下若可写则保留、不可写则丢弃",
  () => {
    const anima = controlsFromFixture("comfy-contract-anima.json");
    const moss = controlsFromFixture("comfy-contract-moss-merge.json");
    // 同一份表单文本（用户在 anima 填过 cfg=5.5 / steps=26）切到 moss：
    const formText = { cfg: "5.5", steps: "26", negative: "old negative" };
    assert.deepEqual(buildWorkflowParams(anima, formText).params, {
      cfg: 5.5,
      steps: 26,
    });
    // moss 也暴露 cfg/steps，故这两项按新契约边界重新校验后仍提交；
    // negative 已被 paramMap 关闭 → 必须消失，不能带过去。
    const afterSwitch = buildWorkflowParams(moss, formText);
    assert.deepEqual(afterSwitch.params, { cfg: 5.5, steps: 26 });
    assert.equal("negative" in afterSwitch.params, false);
  },
);

check("[真机·切换模型] 新契约边界更窄时旧值被拒绝，而不是沿用", () => {
  // anima cfg 上限 100；构造一个只允许 0–4 的 cfg 策略（模拟更紧的 agentControls）。
  const narrow = deriveComfyWorkbenchControls({
    inputs: [
      input("cfg", {
        exposure: "advanced",
        valueType: "number",
        schema: { type: "number", minimum: 0, maximum: 4 },
      }),
    ],
  });
  const built = buildWorkflowParams(narrow, { cfg: "5.5" });
  assert.deepEqual(built.params, {});
  assert.match(built.error, /cfg/);
});

// ---------------------------------------------------------------------------
// 第 9 组：结构化布局（MOSS 布局板）与取消清理结果
// ---------------------------------------------------------------------------

const layoutContract = (() => {
  const base = parseComfyContract(fixture("comfy-contract-moss-merge.json"));
  // 真机 moss-merge 的 layout 被 agentControls 锁成 advanced 且可写；这里直接
  // 用 schema 标记断言「带 x-layoutStructure 才进布局编辑器」这条规则。
  return {
    ...base,
    inputs: base.inputs.map((item) =>
      item.name === "layout"
        ? {
            ...item,
            exposed: true,
            exposure: "advanced",
            schema: {
              type: "object",
              "x-layoutStructure": "moss",
              required: ["items"],
            },
          }
        : item,
    ),
  };
})();

const layoutControls = deriveComfyWorkbenchControls(layoutContract);

check("[布局] 带 x-layoutStructure 的输入进布局控件、不进标量列表", () => {
  assert.ok(layoutControls.layout, "layout control missing");
  assert.equal(layoutControls.layout.name, "layout");
  assert.equal(layoutControls.layout.structure, "moss");
  assert.equal(
    layoutControls.scalars.some((item) => item.name === "layout"),
    false,
  );
});

check("[布局] 真机 moss 契约的 layout 已进布局控件（不是标量）", () => {
  const real = controlsFromFixture("comfy-contract-moss-merge.json");
  assert.ok(real.layout, "real moss contract should expose a layout control");
  assert.equal(real.layout.structure, "moss");
  assert.equal(
    real.scalars.some((item) => item.name === "layout"),
    false,
  );
});

check("[布局] 没有该标记的普通对象输入不会冒出布局控件", () => {
  const plain = deriveComfyWorkbenchControls({
    inputs: [
      input("metadata", {
        exposure: "advanced",
        valueType: "object",
        schema: { type: "object", properties: {} },
      }),
    ],
  });
  assert.equal(plain.layout, null);
});

check("[布局] 同名普通对象和其它布局结构不套用 MOSS 规则", () => {
  const other = { bbox_format: "xywh", items: [{ bbox: [0, 0, 1, 1] }] };
  for (const structure of [undefined, "other"]) {
    const controls = controlsOf([
      input("layout", {
        valueType: "object",
        schema: { type: "object", "x-layoutStructure": structure },
      }),
    ]);
    assert.equal(controls.layout, null);
    assert.deepEqual(
      buildWorkflowParams(
        controls,
        { layout: drawingJson(other) },
        { layout: { items: [] } },
      ),
      { params: { layout: other } },
    );
  }
});

check("[布局] 未启用自定义布局 → 不提交 layout（沿用模板）", () => {
  const built = buildWorkflowParams(layoutControls, {}, { layout: null });
  assert.equal("layout" in built.params, false);
});

check("[布局] 自定义布局提交为对象，并带画布宽高", () => {
  const layout = {
    width: 1536,
    height: 1024,
    items: [
      { label: "object", caption: "a cat", box: [10, 20, 300, 400] },
      {
        label: "text",
        caption: "竖排贺词",
        text: "新\n年",
        box: [1200, 80, 1400, 900],
      },
    ],
  };
  const built = buildWorkflowParams(
    layoutControls,
    {},
    {
      layout,
      layoutSize: { width: 1536, height: 1024 },
    },
  );
  assert.deepEqual(built.params.layout, layout);
  assert.equal(built.layoutError, undefined);
});

check("[布局] 越界 / 次序颠倒 / 空列表 / 缺文字都被拦下", () => {
  const size = { width: 1536, height: 1024 };
  const cases = [
    [{ items: [] }, "empty"],
    [
      { items: [{ label: "object", caption: "x", box: [400, 10, 300, 100] }] },
      "boxOrder",
    ],
    [
      { items: [{ label: "object", caption: "x", box: [0, 0, 2000, 100] }] },
      "boxBounds",
    ],
    [
      {
        items: [
          { label: "text", caption: "标题", text: "  ", box: [0, 0, 100, 100] },
        ],
      },
      "textRequired",
    ],
    [
      { items: [{ label: "object", box: [0, 0, 100, 100] }] },
      "captionRequired",
    ],
    [
      { items: [{ label: "text", text: "新年", box: [0, 0, 100, 100] }] },
      "captionRequired",
    ],
    [
      { items: [{ label: "object", caption: "x", box: [0, 0, 100] }] },
      "badBox",
    ],
  ];
  for (const [layout, code] of cases) {
    const built = buildWorkflowParams(
      layoutControls,
      {},
      {
        layout,
        layoutSize: size,
      },
    );
    assert.equal(built.layoutError?.code, code, `${code} not caught`);
    assert.equal("layout" in built.params, false);
  }
});

check("[布局] 改尺寸按比例缩放框（后端只同步宽高、不缩放 box）", () => {
  const source = {
    items: [{ label: "object", caption: "x", box: [0, 0, 768, 512] }],
  };
  const scaled = scaleLayout(
    source,
    { width: 1536, height: 1024 },
    { width: 768, height: 512 },
  );
  assert.deepEqual(scaled.items[0].box, [0, 0, 384, 256]);
  assert.equal(scaled.width, 768);
  assert.equal(scaled.height, 512);
  // 放大回原尺寸：框也跟着回去（浮动误差不会累积成越界）。
  const back = scaleLayout(
    scaled,
    { width: 768, height: 512 },
    { width: 1536, height: 1024 },
  );
  assert.deepEqual(back.items[0].box, [0, 0, 768, 512]);
});

check("[布局] JSON 视图只认合法结构，不做猜测式修补", () => {
  const ok = parseLayoutJson(
    '{"items":[{"label":"object","caption":"x","box":[1,2,3,4]}]}',
  );
  assert.equal(ok.error, undefined);
  assert.deepEqual(ok.layout.items[0].box, [1, 2, 3, 4]);
  assert.ok(parseLayoutJson("not json").error);
  assert.ok(parseLayoutJson('{"items":"nope"}').error);
  assert.ok(
    parseLayoutJson('{"items":[{"label":"weird","box":[1,2,3,4]}]}').error,
  );
  assert.ok(
    parseLayoutJson('{"items":[{"label":"object","box":[1,2,3]}]}').error,
  );
});

check("[布局] 提交只省略未定义的可选字段，保留原文和扩展数据", () => {
  const normalized = normalizeLayoutForSubmit({
    width: 800,
    height: 600,
    items: [
      {
        label: "object",
        caption: " 木杯 ",
        text: undefined,
        box: [0, 0, 10, 10],
      },
      { label: "text", caption: "c", text: " a\n", box: [1, 1, 9, 9] },
      {
        label: "character",
        caption: "人像",
        text: "  ",
        weight: 0,
        box: [0, 0, 8, 8],
      },
    ],
  });
  assert.deepEqual(Object.keys(normalized.items[0]).sort(), [
    "box",
    "caption",
    "label",
  ]);
  assert.equal(normalized.items[0].caption, " 木杯 ");
  assert.equal(normalized.items[1].text, " a\n");
  assert.equal(normalized.items[2].text, "  ");
  assert.equal(normalized.items[2].weight, 0);
});

check("[布局] 直接提交同样检查 MOSS 边界和冲突键，错误不产生任何覆盖", () => {
  const block = { caption: "杯子", box: [0, 0, 8, 8] };
  const build = (layout) => buildWorkflowParams(layoutControls, {}, { layout });
  const full = { width: 97, height: 81, items: Array(16).fill(block) };
  assert.deepEqual(build(full).params.layout, full);
  for (const [layout, code] of [
    [{ ...full, items: [...full.items, block] }, "tooMany"],
    [{ items: [{ ...block, caption: null }] }, "captionRequired"],
    [{ items: [{ ...block, label: "text", text: 42 }] }, "textRequired"],
    [{ items: [{ ...block, box: [1, 0, 8, 8] }] }, "boxTooSmall"],
    [{ ...full, height: 7 }, "boxBounds"],
  ]) {
    assert.equal(build(layout).layoutError.code, code);
    assert.deepEqual(build(layout).params, {});
  }
  for (const key of ["bbox", "bbox_coord_space", "bbox_format"]) {
    assert.equal(
      build({ ...full, [key]: false }).layoutError.code,
      "mixedLayout",
    );
    assert.deepEqual(build({ items: [block, { ...block, [key]: null }] }), {
      params: {},
      layoutError: { code: "mixedItem", index: 1 },
    });
  }
});

check("[预设] 种子留空不覆盖，显式零仍提交", () => {
  const options = { ...workflowSeed, usePresetDefault: true };
  assert.deepEqual(resolveRequestSeed("", options), {});
  assert.deepEqual(resolveRequestSeed("0", options), { seed: 0 });
});

check("[取消] 旧版清理文案不把不确定结果当成已结束", () => {
  assert.equal(
    classifyCancelCleanup(
      "ComfyUI generation cancelled by user (prompt_id=p1) (cleanup: interrupted (targeted cancel accepted by the engine))",
    ),
    "interrupted",
  );
  assert.equal(
    classifyCancelCleanup("... (cleanup: removed from queue)"),
    "removedFromQueue",
  );
  assert.equal(
    classifyCancelCleanup(
      "... (cleanup: not in queue (already finished or unknown))",
    ),
    "unknown",
  );
  assert.equal(
    classifyCancelCleanup(
      "... (cleanup: engine still running (this engine has no per-job cancel route; ...))",
    ),
    "engineStillRunning",
  );
  assert.equal(classifyCancelCleanup("something else"), "unknown");
});

const profile = {
  label: "修图",
  revision: 2,
  workflowHash: "wf-a",
  ui: {
    gain: { label: "强度", group: "细节", widget: "slider", step: 0.2 },
    hidden: { hidden: true },
    locked: { hidden: false },
  },
  defaults: { gain: 0, enabled: false, locked: true },
};
const presetControls = deriveComfyWorkbenchControls(
  {
    inputs: [
      input("prompt"),
      input("hidden"),
      input("locked", { exposure: "locked" }),
      input("disabled", { exposed: false }),
      input("gain", {
        schema: { type: "number", minimum: 0, maximum: 1, multipleOf: 0.1 },
      }),
      input("enabled", { schema: { type: "boolean" } }),
      input("title", {
        schema: { type: "string", minLength: 2, maxLength: 10 },
      }),
      input("mode", { schema: { enum: [0, false, "0"] } }),
      input("list", {
        schema: {
          type: "array",
          minItems: 1,
          items: { type: "integer", minimum: 0 },
        },
      }),
      input("object", {
        schema: {
          type: "object",
          required: ["ok"],
          properties: { ok: { type: "boolean" } },
          additionalProperties: false,
        },
      }),
    ],
  },
  { profile },
);
check("[预设] 名称、分组和默认值来源可见，不自动覆盖或打开锁定项", () => {
  const [gain, enabled] = presetControls.scalars;
  assert.deepEqual(
    [
      gain.label,
      gain.group,
      gain.step,
      gain.widget,
      gain.templateValue,
      gain.source,
    ],
    ["强度", "细节", 0.2, "slider", "0", "preset"],
  );
  assert.equal(enabled.templateValue, "false");
  assert.deepEqual(
    buildWorkflowParams(presetControls, {
      hidden: "x",
      disabled: "x",
      locked: "true",
      prompt: "x",
      gain: "",
    }),
    { params: {} },
  );
});
check("[预设] 保留 false / 0、自由文本和 JSON 类型，混合枚举不串型", () => {
  const result = buildWorkflowParams(presetControls, {
    gain: "0",
    enabled: "false",
    title: "  hi ",
    list: "[0]",
    object: '{"ok":false}',
  });
  assert.deepEqual(result.params, {
    gain: 0,
    enabled: false,
    title: "  hi ",
    list: [0],
    object: { ok: false },
  });
  for (const value of [false, 0, "0"])
    assert.equal(
      buildWorkflowParams(presetControls, { mode: JSON.stringify(value) })
        .params.mode,
      value,
    );
  assert.equal(
    buildWorkflowParams(presetControls, { gain: "0.3" }).params.gain,
    0.3,
  );
});
check("[大数] 结构化整数往返保留精度", () =>
  assert.equal(
    drawingJson(
      buildWorkflowParams(presetControls, { list: "[9007199254740993]" }).params
        .list,
    ),
    "[9007199254740993]",
  ),
);
check("[预设] 数字、步长、布尔、枚举和嵌套结构非法时整单拒绝", () => {
  for (const [name, values] of Object.entries({
    gain: ["1.1", "0.12", "0x1", "1e999"],
    enabled: ["0", "False", "no"],
    title: ["x", "12345678901"],
    mode: ["true", "1"],
    list: ["{}", "[]", "[1.5]", '["0"]', "[-1]", "[18446744073709551616]"],
    object: ["null", "{", "[]", "{}", '{"ok":1}', '{"ok":false,"k":1}'],
  })) {
    for (const raw of values) {
      const built = buildWorkflowParams(presetControls, {
        title: "test",
        [name]: raw,
      });
      assert.ok(built.error, `${name}=${raw}`);
      assert.deepEqual(built.params, {});
    }
  }
  assert.equal(
    matchesComfySchema(257, { type: "integer", multipleOf: 8 }),
    false,
  );
});
check("[预设] 顶层与 inputs 同级哈希、版本透传、冲突/未就绪禁止生成", () => {
  const contract = { inputs: [input("prompt")] };
  for (const payload of [
    { contract, workflowHash: "wf-a" },
    { contract: { ...contract, workflowHash: "wf-a" } },
    { ...contract, workflowHash: "wf-a" },
  ]) {
    const parsed = parseComfyContract(JSON.stringify(payload));
    assert.deepEqual(workflowBinding(parsed, profile), {
      blocked: false,
      args: { workflowHash: "wf-a", profileRevision: 2 },
    });
  }
  for (const c of [null, contract, { ...contract, workflowHash: "wf-b" }])
    assert.equal(workflowBinding(c, profile).blocked, true);
  assert.equal(
    parseComfyContract(
      JSON.stringify({
        workflowHash: "a",
        contract: { ...contract, workflowHash: "b" },
      }),
    ),
    null,
  );
  assert.deepEqual(workflowBinding(null), { blocked: false, args: {} });
  for (const key of ["workflowHash", "profileRevision"])
    for (const contractReady of [true, false])
      assert.equal(
        workflowRequestAllowedKeys({ contractReady }).includes(key),
        contractReady,
      );
  const key = (revision) =>
    comfyContractCacheKey({
      ...baseParts,
      taskContract: { profile: { ...profile, revision } },
    });
  assert.notEqual(key(1), key(2));
});
check("[预设] 槽位角色按序、锁定前槽绝不向前补位，放大无提示词须有图", () => {
  const task = {
    operation: "upscale",
    profile,
    inputs: {
      image: { role: "base", nodePath: "1.image" },
      image2: { role: "control", nodePath: "2.image" },
    },
  };
  const slots = deriveComfyWorkbenchControls(
    { inputs: [input("image2"), input("image")] },
    task,
  );
  assert.deepEqual(slots.roles, ["base", "control"]);
  assert.deepEqual(
    deriveComfyWorkbenchControls(
      { inputs: [input("image2"), input("image", { exposure: "locked" })] },
      task,
    ).roles,
    [],
  );
  const gate = {
    blocked: false,
    ready: true,
    upscale: true,
    promptWritable: false,
    referenceCount: 1,
  };
  assert.equal(workflowInputIssue(gate), null);
  assert.equal(
    workflowInputIssue({ ...gate, referenceCount: 0 }),
    "needsImage",
  );
  assert.equal(workflowInputIssue({ ...gate, ready: false }), "unavailable");
  assert.equal(workflowInputIssue({ ...gate, upscale: false }), "locked");
});
check("[预设] 新旧契约显式图槽均必须填齐，锁定槽不缩减要求", () => {
  const inputs = {
    image: { role: "base", nodePath: "1.image" },
    image2: { role: "mask", nodePath: "2.image" },
    prompt: { role: "text" },
  };
  const gate = {
    blocked: false,
    ready: true,
    promptWritable: true,
    upscale: false,
    referenceCount: 0,
    writableRoles: ["base", "mask"],
  };
  for (const operation of ["edit", "i2i", "upscale", "t2i"]) {
    const task = { profile, operation, inputs };
    const request = { ...gate, task, upscale: operation === "upscale" };
    assert.equal(presetReferenceCount(task), 2);
    for (const referenceCount of [0, 1, 3])
      assert.equal(
        workflowInputIssue({ ...request, referenceCount }),
        "exactReferences",
      );
    assert.equal(workflowInputIssue({ ...request, referenceCount: 2 }), null);
    assert.equal(
      workflowInputIssue({
        ...request,
        referenceCount: 1,
        writableRoles: ["base"],
      }),
      "unavailable",
    );
    const legacy = { ...request, task: { operation, inputs } };
    assert.equal(presetReferenceCount(legacy.task), 2);
    assert.equal(
      workflowInputIssue({ ...legacy, referenceCount: 1 }),
      "exactReferences",
    );
    assert.equal(workflowInputIssue({ ...legacy, referenceCount: 2 }), null);
    const noRoles = { ...request, task: { profile, operation } };
    assert.equal(
      workflowInputIssue(noRoles),
      request.upscale ? "needsImage" : "needsReference",
    );
    assert.equal(workflowInputIssue({ ...noRoles, referenceCount: 1 }), null);
  }
  assert.equal(
    workflowInputIssue({ ...gate, task: { operation: "edit", inputs } }),
    "exactReferences",
  );
  assert.equal(
    workflowInputIssue({ ...gate, task: { operation: "edit" } }),
    "needsReference",
  );
  assert.equal(workflowInputIssue({ ...gate, task: undefined }), null);
});
check("[图库] 满槽、重复、旧草稿均不得回填提示词", () => {
  const skipped = { added: 0, duplicate: false, overLimit: false };
  assert.equal(galleryReferenceAction({ ...skipped, overLimit: true }), "full");
  assert.equal(
    galleryReferenceAction({ ...skipped, duplicate: true }),
    "duplicate",
  );
  assert.equal(galleryReferenceAction(skipped), "ignore");
  assert.equal(galleryReferenceAction({ ...skipped, added: 1 }), "added");
});
check("[取消] 结构化六态优先于旧文案，提交前取消不误报已完成", () => {
  for (const cleanupOutcome of [
    "interrupted",
    "removedFromQueue",
    "notSubmitted",
    "alreadyFinished",
    "engineStillRunning",
    "unknown",
  ]) {
    assert.equal(
      cancellationResult(
        JSON.stringify({
          status: "cancelled",
          cleanupOutcome,
          contentPreview: "already finished",
        }),
        false,
      ),
      cleanupOutcome,
    );
  }
  for (const message of ["before submit", "waiting for a concurrency slot"])
    assert.equal(cancellationResult(message, true), "notSubmitted");
  assert.equal(
    cancellationResult(
      '{"status":"cancelled","contentPreview":"cleanup: interrupted"}',
      true,
    ),
    "interrupted",
  );
  assert.equal(cancellationResult("not in queue", true), "unknown");
  assert.equal(cancellationResult("{}", true), "unknown");
  assert.equal(cancellationResult("{}", false), null);
});
check("[优化] 取消或换稿只中止当前流一次，回执失败也屏蔽迟到回填", () => {
  const ids = [];
  const abort = async (id) => {
    ids.push(id);
    return false;
  };
  const a = createPromptOptimizationRun(abort);
  const b = createPromptOptimizationRun(abort);
  assert.ok(a.streamId && b.streamId);
  assert.notEqual(a.streamId, b.streamId);
  a.controller.abort();
  a.controller.abort();
  assert.equal(a.controller.signal.aborted, true);
  assert.equal(b.controller.signal.aborted, false);
  assert.deepEqual(ids, [a.streamId]);
  b.controller.abort();
  assert.deepEqual(ids, [a.streamId, b.streamId]);
});
check("[取消] 先取消后收到 ID 仍定向中止，独立运行互不影响且不重复中止", () => {
  const ids = [];
  const abort = async (id) => {
    ids.push(id);
    return false;
  };
  const a = createDrawingRun(abort),
    b = createDrawingRun(abort);
  a.cancel();
  b.execution("b");
  assert.deepEqual(ids, []);
  a.execution("a");
  a.execution("a");
  a.cancel();
  assert.equal(b.cancelled, false);
  b.cancel();
  assert.deepEqual(ids, ["a", "b"]);
});

import {
  addReferences,
  occupiedReferences,
  removeReferences,
  readDrawingReferences,
  validReferenceBatch,
  IMAGE_PLACEHOLDER_RE,
  drawingImageSyntax,
  resolveImagePlaceholders,
} from "../src/renderer/components/rightPanel/drawingReferences.ts";
import {
  localWorkflow,
  drawingSubmitter,
} from "../src/renderer/components/rightPanel/drawingWorkflowBridge.ts";
import {
  parseDrawingSnapshot,
  restoreDrawingDraft,
  snapshotPreviews,
} from "../src/renderer/components/rightPanel/drawingSnapshot.ts";

check("区分人工授权与 Agent，显式禁写优先，hidden 只管展示", () => {
  const c = parseComfyContract(
    describeText([
      input("gain", {
        workbenchEditable: true,
        agentWritable: false,
        exposed: false,
        exposure: "locked",
        templateValue: 2,
        presetValue: 3,
        effectiveDefault: 0,
        defaultSource: "preset",
      }),
      input("deny", { workbenchEditable: false, agentWritable: true }),
      input("hidden"),
      input("manual", { exposed: false, exposure: "locked" }),
      input("blocked", { workbenchEditable: true }),
      input("negative", { example: "example", effectiveDefault: "actual" }),
      input("flag", { templateValue: false, defaultSource: "template" }),
    ]),
  );
  const controls = deriveComfyWorkbenchControls(c, {
    profile: {
      ui: {
        deny: { editable: true },
        manual: { editable: true },
        blocked: { editable: false },
        hidden: { hidden: true },
      },
      defaults: { gain: 12, flag: true },
    },
  });
  assert.deepEqual(
    [...controls.writable.keys()],
    ["gain", "hidden", "manual", "negative", "flag"],
  );
  assert.equal(controls.visible.has("hidden"), false);
  assert.equal(controls.negativeTemplate, "actual");
  assert.deepEqual(
    controls.scalars.map((f) => [f.name, f.source, f.templateValue]),
    [
      ["gain", "preset", "0"],
      ["manual", "template", undefined],
      ["flag", "template", "false"],
    ],
  );
  assert.equal(controls.scalars[0].agentWritable, false);
  assert.equal(c.inputs[0].templateValue, 2);
  assert.equal(c.inputs[0].presetValue, 3);
  assert.equal(
    parseComfyContract(
      JSON.stringify({ draftErrors: { paramMap: "bad" }, contract: c }),
    ),
    null,
  );
});
check("可信入口只给回环 ComfyUI；缺失时不能回退到通用工具", () => {
  const api = { callMcpTool: () => {}, callComfyWorkbench: () => {} };
  for (const baseUrl of [
    "http://localhost:8188",
    "http://127.0.0.1:8188",
    "https://[::1]",
    "",
  ])
    assert.ok(localWorkflow({ provider: "comfyui", baseUrl }));
  for (const baseUrl of [
    "http://localhost.invalid",
    "http://127.0.0.1.example",
    "https://192.168.1.2",
    "file:///x",
  ])
    assert.equal(localWorkflow({ provider: "comfyui", baseUrl }), false);
  assert.equal(
    localWorkflow({ provider: "openai", baseUrl: "http://localhost" }),
    false,
  );
  assert.equal(drawingSubmitter(true, api), api.callComfyWorkbench);
  assert.equal(drawingSubmitter(false, api), api.callMcpTool);
  assert.equal(
    drawingSubmitter(true, { callMcpTool: api.callMcpTool }),
    undefined,
  );
});
check("语法按预设与旧模型区分，none 只传图，越界不猜测", () => {
  for (const [syntax, expected] of [
    ["angle", "<image2>"],
    ["bracket", "[Image 2]"],
    ["none", ""],
  ]) {
    const selected = drawingImageSyntax(true, "qwen-image", {
      profile: { imageSyntax: syntax },
    });
    assert.equal(selected, syntax);
    assert.equal(
      resolveImagePlaceholders("{{Image 2}}", 2, selected).expanded,
      expected,
    );
    assert.deepEqual(
      resolveImagePlaceholders("{{Image 3}}", 2, selected).unresolved,
      [3],
    );
  }
  assert.equal(drawingImageSyntax(true, "Qwen-Image-Edit"), "angle");
  assert.equal(drawingImageSyntax(true, "moss"), "none");
  assert.equal(drawingImageSyntax(false, "Qwen-Image-Edit"), "bracket");
});
check(
  "process 与 upscale 允许无词有图；已注册 t2i 有图槽时不使用模板图",
  () => {
    const gate = {
      ready: true,
      blocked: false,
      promptWritable: false,
      referenceCount: 1,
      upscale: false,
      writableRoles: ["base"],
    };
    for (const operation of ["process", "upscale"]) {
      assert.equal(workflowInputIssue({ ...gate, task: { operation } }), null);
      assert.ok(
        workflowInputIssue({ ...gate, task: { operation }, referenceCount: 0 }),
      );
    }
    assert.equal(
      workflowInputIssue({
        ...gate,
        task: { profile, operation: "t2i" },
        referenceCount: 0,
        promptWritable: true,
      }),
      "needsReference",
    );
    assert.equal(
      workflowInputIssue({
        ...gate,
        task: { profile },
        writableRoles: [],
        imageSlots: 1,
        referenceCount: 0,
      }),
      "unavailable",
    );
  },
);
check("工作流 u64 在输入、校验与 JSON 传输中保持原值，云端不扩权", () => {
  const value = "18446744073709551615";
  assert.equal(
    drawingJson(resolveRequestSeed(value, workflowSeed)),
    `{"seed":${value}}`,
  );
  assert.ok(resolveRequestSeed("18446744073709551616", workflowSeed).error);
  assert.ok(
    resolveRequestSeed(value, { ...workflowSeed, workflowDriven: false }).error,
  );
  const c = parseComfyContract(
    `{"inputs":[{"name":"seed","effectiveDefault":${value},"schema":{"type":"integer","maximum":${value}}}]}`,
  );
  assert.equal(c.inputs[0].effectiveDefault, BigInt(value));
  assert.ok(matchesComfySchema(BigInt(value), c.inputs[0].schema));
});
check(
  "恢复只写当前预设的可见授权字段；保留角色顺序、同图和大数，拒绝跨路由与半份快照",
  () => {
    const task = { profile, operation: "process" };
    const contract = {
      workflowHash: "wf-a",
      executionHash: "run",
      inputs: [
        input("image2", { role: "mask" }),
        input("image", { role: "base" }),
        input("seed"),
        input("flag", { valueType: "boolean" }),
        input("hidden"),
        input("off", { workbenchEditable: false }),
      ],
    };
    const controls = deriveComfyWorkbenchControls(contract, task);
    assert.deepEqual(controls.roles, ["base", "mask"]);
    const target = {
      isComfyEntry: true,
      local: true,
      selectedEntry: { id: "m", channelId: "ch", item: { id: "id" } },
      task,
      contract,
      comfyControls: controls,
      comfySizeOptions: [],
    };
    const image = { path: "image/a.png", mimeType: "image/png" };
    const data = parseDrawingSnapshot(
      drawingJson({
        channelId: "ch",
        model: "m",
        profileId: "id",
        workflowHash: "wf-a",
        profileRevision: 2,
        executionHash: "run",
        snapshotId: "s",
        prompt: "",
        seed: 9007199254740993n,
        params: { flag: false },
        images: [image, image],
      }),
    );
    const draft = restoreDrawingDraft(data, target);
    assert.equal(draft.seed, "9007199254740993");
    assert.deepEqual(draft.images, [image, image]);
    assert.deepEqual(draft.values, { flag: "false" });
    // 不可回填的显式值必须拒绝整份恢复，不能用预设值伪装成原请求。
    for (const patch of [
      { params: { flag: false, hidden: 1, off: true } },
      { params: { off: false } },
      { params: { "2.gain": 0 } },
      { prompt: "original" },
      { negativePrompt: "original" },
      { size: "512x512" },
    ])
      assert.throws(
        () => restoreDrawingDraft({ ...data, ...patch }, target),
        /snapshotInput/,
      );
    for (const patch of [
      { profileId: "other" },
      { channelId: "other" },
      { model: "other" },
      { workflowHash: "other" },
      { executionHash: "other" },
      { profileRevision: 3 },
      { profileRevision: undefined },
    ])
      assert.throws(
        () => restoreDrawingDraft({ ...data, ...patch }, target),
        /wrongPreset/,
      );
    for (const images of [
      [],
      [image, image, image],
      [image, null],
      [{ ...image, path: "image/../bad" }],
    ])
      assert.throws(
        () => restoreDrawingDraft({ ...data, images }, target),
        /snapshotImage/,
      );
    assert.throws(
      () => restoreDrawingDraft(data, { ...target, local: false }),
      /wrongPreset/,
    );
    assert.throws(() => parseDrawingSnapshot("{}"), /noSnapshot/);
  },
);
import {
  prepareDrawingRequest,
  workflowInputWarning,
} from "../src/renderer/components/rightPanel/drawingWorkflowRequest.ts";

check(
  "[历史] MOSS 旧文字框可读可修，提交前拦截并准确定位，不补写或吞掉字段",
  () => {
    const task = { profile, operation: "t2i" };
    const contract = {
      workflowHash: profile.workflowHash,
      inputs: [
        input("prompt"),
        input("layout", {
          valueType: "object",
          schema: { type: "object", "x-layoutStructure": "moss" },
        }),
      ],
    };
    const size = { width: 321, height: 111 };
    const target = {
      isComfyEntry: true,
      local: true,
      task,
      contract,
      profile,
      selectedEntry: { channelId: "ch", id: "m", item: { id: "id" } },
      comfyControls: deriveComfyWorkbenchControls(contract, task),
      defaultSize: size,
      comfySizeOptions: [],
      binding: workflowBinding(contract, profile),
      promptWritable: true,
      refImages: [],
    };
    const legacy = {
      revision: 9007199254740993n,
      items: [
        { caption: "杯子", box: [0, 0, 8, 8] },
        {
          label: "text",
          text: "新\n年",
          box: [8, 0, 20, 18],
          style: { depth: 0 },
        },
      ],
    };
    const data = parseDrawingSnapshot(
      drawingJson({
        snapshotId: "s",
        channelId: "ch",
        model: "m",
        prompt: "海报",
        workflowHash: profile.workflowHash,
        profileRevision: profile.revision,
        executionHash: "run",
        params: { layout: legacy },
      }),
    );
    const draft = restoreDrawingDraft(data, target);
    assert.equal(draft.layout.items[0].label, "object");
    assert.deepEqual(draft.layout.items[1], legacy.items[1]);
    const submit = (layout) => {
      const args = { prompt: draft.prompt };
      const error = prepareDrawingRequest(
        args,
        {
          ...target,
          comfyScalarValues: draft.values,
          executionHash: draft.executionHash,
          comfyLayout: layout,
          comfyLayoutCanvasSize: size,
        },
        draft.seed,
        false,
        {
          locale: "zh-CN",
          t: (key, options) => `${key}:${options.values.index}`,
        },
      );
      return { error, params: args.params };
    };
    assert.deepEqual(submit(draft.layout), {
      error: "rightPanel.aiDrawing.layout.err.captionRequired:2",
      params: undefined,
    });
    const fixed = {
      ...draft.layout,
      items: [draft.layout.items[0], { ...legacy.items[1], caption: "贺词" }],
    };
    assert.deepEqual(submit(fixed), { error: null, params: { layout: fixed } });
    assert.equal(fixed.revision, legacy.revision);
    assert.deepEqual(data.params.layout, legacy);
  },
);

check(
  "[历史] describe 无执行哈希：恢复后真实提交白名单保留工作台指纹，旧快照回退原指纹",
  () => {
    const task = { profile, operation: "t2i" };
    const contract = parseComfyContract(
      drawingJson({
        workflowHash: profile.workflowHash,
        ...describePayload([
          input("prompt"),
          input("gain", { valueType: "number" }),
        ]),
      }),
    );
    assert.equal(contract.executionHash, undefined);
    const target = {
      local: true,
      isComfyEntry: true,
      selectedEntry: { channelId: "ch", id: "m", item: { id: "a" } },
      task,
      profile,
      contract,
      binding: workflowBinding(contract, profile),
      comfyControls: deriveComfyWorkbenchControls(contract, task),
      promptWritable: true,
      refImages: [],
      comfySizeOptions: [],
    };
    const restore = (hashes) =>
      restoreDrawingDraft(
        parseDrawingSnapshot(
          drawingJson({
            snapshotId: "s",
            channelId: "ch",
            model: "m",
            profileId: "a",
            workflowHash: profile.workflowHash,
            profileRevision: profile.revision,
            prompt: "poster",
            params: { gain: 0 },
            ...hashes,
          }),
        ),
        target,
      );
    const prepare = (draft, overrides = {}, extra = {}) => {
      const args = {
        provider: "ch",
        model: "m",
        prompt: draft.prompt,
        quality: "high",
        ...extra,
      };
      const error = prepareDrawingRequest(
        args,
        {
          ...target,
          comfySize: draft.size,
          comfyNegative: draft.negative,
          comfyScalarValues: draft.values,
          comfyLayout: draft.layout,
          executionHash: draft.executionHash,
          ...overrides,
        },
        draft.seed,
        false,
        { locale: "en", t: (key) => key },
      );
      if (error) throw Error(error);
      return JSON.parse(drawingJson(args));
    };
    const draft = restore({
      executionHash: "agent",
      workbenchExecutionHash: "bench",
    });
    const request = prepare(draft);
    assert.equal(request.executionHash, "bench");
    assert.equal(request.workflowProfileId, "a");
    assert.equal(request.profileRevision, profile.revision);
    assert.equal(request.workflowHash, profile.workflowHash);
    assert.deepEqual(request.params, { gain: 0 });
    assert.ok(
      !("quality" in request) && !("workbenchExecutionHash" in request),
    );
    assert.equal(
      prepare(restore({ executionHash: "old" })).executionHash,
      "old",
    );
    assert.equal(
      prepare(restore({ workbenchExecutionHash: "only" })).executionHash,
      "only",
    );
    for (const hashes of [
      {},
      { executionHash: " " },
      { workbenchExecutionHash: 1, executionHash: "old" },
    ])
      assert.throws(() => restore(hashes), /missingExecutionHash/);
    // 未就绪时不能通过退化白名单生成未锁定的请求。失败后重试仍然带锁。
    for (const override of [
      { comfyControls: null },
      { local: false },
      { profile: undefined },
    ])
      assert.throws(() => prepare(draft, override), /Preset not ready/);
    // 同模型下的普通预设不能继承历史指纹，也不从 describe 推断锁定。
    const ordinary = prepare(
      { prompt: "new", seed: "", values: {} },
      {
        selectedEntry: { ...target.selectedEntry, item: { id: "b" } },
        contract: { ...contract, executionHash: "describe" },
      },
      request,
    );
    assert.equal(ordinary.workflowProfileId, "b");
    assert.ok(!("executionHash" in ordinary));
    assert.equal(
      prepare({ ...draft, prompt: "edited" }).executionHash,
      "bench",
    );
    const unlocked = prepare({ ...draft, executionHash: undefined });
    assert.ok(!("executionHash" in unlocked));
    assert.deepEqual(unlocked.params, request.params);
  },
);

// 编辑 → 恢复 → 真正的请求装配。只用内存里的快照字节和假图库读取器。
import { drawingResultSummary } from "../src/renderer/components/rightPanel/drawingWorkbenchText.ts";
import { registerHooks } from "node:module";

const baseImage = { path: "image/base.png", mimeType: "image/png" };
const maskImage = { path: "image/mask.png", mimeType: "image/png" };
const replacement = { path: "upload/new.png", mimeType: "image/png" };
const rolesTask = {
  operation: "edit",
  profile: { ...profile, imageSyntax: "angle" },
  inputs: {
    image: { role: "base", nodePath: "1.image" },
    image2: { role: "mask", nodePath: "2.image" },
  },
};
const rolesContract = {
  workflowHash: profile.workflowHash,
  inputs: [input("image2"), input("prompt"), input("image")],
};
const rolesWorkflow = {
  isComfyEntry: true,
  local: true,
  selectedEntry: { channelId: "local", id: "edit", item: { id: "p" } },
  task: rolesTask,
  profile: rolesTask.profile,
  contract: rolesContract,
  binding: workflowBinding(rolesContract, rolesTask.profile),
  comfyControls: deriveComfyWorkbenchControls(rolesContract, rolesTask),
  comfyScalarValues: {},
  comfySizeOptions: [],
  promptWritable: true,
  imageSyntax: drawingImageSyntax(true, "edit", rolesTask),
};
const language = { locale: "en", t: (key) => key };
const prepareRefs = (refImages, prompt, patch = {}) => {
  const args = { prompt };
  const workflow = { ...rolesWorkflow, refImages, ...patch };
  const error = prepareDrawingRequest(args, workflow, "", false, language);
  return { args, error, warning: workflowInputWarning(workflow, language) };
};
const pair = addReferences([], [baseImage, maskImage], true, 2).slots;
const gap = removeReferences(pair, true, (_, i) => i === 0);

check("[角色] 拖入时不跳过无效项，显式预设不开放多余的模板图片", () => {
  assert.equal(validReferenceBatch(pair, 2), true);
  assert.equal(validReferenceBatch([maskImage], 2), false);
  assert.equal(
    validReferenceBatch([{ ...baseImage, path: " " }, maskImage], 2),
    false,
  );
  const controls = deriveComfyWorkbenchControls(
    {
      ...rolesContract,
      inputs: [...rolesContract.inputs, input("image3", { role: "control" })],
    },
    rolesTask,
  );
  assert.deepEqual(controls.roles, ["base", "mask"]);
  assert.equal(controls.capabilities.maxReferenceImages, 2);
});

check("[角色] 删除首图后编号、预览和占位仍指向第二槽，补图不移动原图", () => {
  assert.deepEqual(pair, [baseImage, maskImage]);
  assert.deepEqual(gap, [null, maskImage]);
  assert.deepEqual(occupiedReferences(gap), [{ index: 1, image: maskImage }]);
  assert.deepEqual(
    resolveImagePlaceholders("{{IMAGE 1}} {{Image 2}}", gap, "angle"),
    {
      expanded: "{{IMAGE 1}} <image2>",
      unresolved: [1],
    },
  );
  const filled = addReferences(gap, [replacement], true, 2);
  assert.equal(galleryReferenceAction(filled), "added");
  assert.deepEqual(filled.slots, [replacement, maskImage]);
  assert.equal(filled.slots[1], pair[1]);
  assert.deepEqual(gap, [null, maskImage]);
  const sent = prepareRefs(filled.slots, "{{IMAGE 1}} + {{ iMaGe 2 }}");
  assert.equal(sent.error, null);
  assert.equal(sent.args.prompt, "<image1> + <image2>");
});

check("[角色] 定向拖放不改投，批量超限原子拒绝，同图可承担多个角色", () => {
  const targeted = addReferences([], [maskImage], true, 3, 1);
  assert.deepEqual(targeted.slots, gap);
  for (const attempt of [
    addReferences(gap, [replacement], true, 3, 1),
    addReferences(gap, [baseImage, replacement], true, 2),
    addReferences(gap, [replacement], true, 2, 2),
  ]) {
    assert.equal(galleryReferenceAction(attempt), "full");
    assert.equal(attempt.slots, gap);
  }
  const three = addReferences(gap, [replacement, replacement], true, 3).slots;
  assert.deepEqual(three, [replacement, maskImage, replacement]);
  const deleted = removeReferences(
    three,
    true,
    (ref) => ref.path === replacement.path,
  );
  assert.deepEqual(deleted, gap);
  assert.deepEqual(addReferences(deleted, [maskImage], true, 2).slots, [
    maskImage,
    maskImage,
  ]);
});

check(
  "[角色] 表单与实际提交同步拦截缺口、未填满、溢出、无契约和不连续声明",
  () => {
    for (const [refImages, patch] of [
      [gap],
      [[baseImage]],
      [[...pair, replacement]],
      [gap, { task: undefined, profile: undefined }],
      [pair, { comfyControls: null }],
      [pair, { task: { ...rolesTask, inputs: { image: {}, image3: {} } } }],
    ]) {
      const { error, warning } = prepareRefs(refImages, "edit", patch);
      assert.ok(warning);
      assert.equal(error, warning);
    }
    assert.match(prepareRefs(gap, "edit").warning, /slot 1/);
  },
);

check("[云端] 非工作流仍按路径去重、部分接收、删除后紧凑编号", () => {
  const cloud = addReferences(
    [baseImage],
    [baseImage, maskImage, replacement],
    false,
    2,
  );
  assert.deepEqual(cloud, {
    slots: pair,
    duplicate: true,
    overLimit: true,
    added: 1,
  });
  const remaining = removeReferences(cloud.slots, false, (_, i) => i === 0);
  assert.deepEqual(remaining, [maskImage]);
  assert.equal(
    resolveImagePlaceholders("{{Image 1}}", remaining, "bracket").expanded,
    "[Image 1]",
  );
});

const checkAsync = async (label, test) => {
  await test();
  checks++;
  console.log(`  ok  ${label}`);
};
await checkAsync(
  "[恢复] 同图不同快照字节逐槽保留；换稿补图不污染旧稿，读失败不跳槽",
  async () => {
    const draft = restoreDrawingDraft(
      parseDrawingSnapshot(
        drawingJson({
          channelId: "local",
          model: "edit",
          profileId: "p",
          profileRevision: profile.revision,
          snapshotId: "snapshot",
          workflowHash: profile.workflowHash,
          executionHash: "hash",
          prompt: "{{IMAGE 2}}",
          images: [baseImage, baseImage],
        }),
      ),
      rolesWorkflow,
    );
    const restored = snapshotPreviews(draft.images, [
      "data:image/png;base64,QQ==",
      "data:image/png;base64,Qg==",
    ]);
    const gapA = removeReferences(restored, true, (_, i) => i === 0);
    const other = addReferences([], [replacement], true, 2).slots;
    const fixed = addReferences(gapA, other, true, 2).slots;
    assert.equal(
      prepareRefs(fixed, draft.prompt, { executionHash: draft.executionHash })
        .args.executionHash,
      "hash",
    );
    const active = () => false;
    assert.deepEqual(
      await readDrawingReferences(restored, assert.fail, active),
      [
        { data: "QQ==", mimeType: "image/png" },
        { data: "Qg==", mimeType: "image/png" },
      ],
    );
    assert.deepEqual(await readDrawingReferences(fixed, assert.fail, active), [
      replacement,
      { data: "Qg==", mimeType: "image/png" },
    ]);
    assert.equal(await readDrawingReferences(gapA, assert.fail, active), null);
    assert.equal(
      await readDrawingReferences(pair, async () => null, active),
      null,
    );
    assert.equal(
      await readDrawingReferences(
        pair,
        async () => "data:image/png;base64,QQ==",
        () => true,
      ),
      null,
    );
  },
);

check("[占位] 大小写、空格、越界和 none 语法在编辑器与请求中一致", () => {
  const prompt = "a {{IMAGE 1}} b {{  imAGE  2 }}";
  assert.deepEqual(prompt.match(IMAGE_PLACEHOLDER_RE), [
    "{{IMAGE 1}}",
    "{{  imAGE  2 }}",
  ]);
  for (const [imageSyntax, expected] of [
    ["none", "a  b"],
    ["bracket", "a [Image 1] b [Image 2]"],
    ["angle", "a <image1> b <image2>"],
  ]) {
    assert.equal(
      prepareRefs(pair, prompt, { imageSyntax }).args.prompt,
      expected,
    );
    for (const bad of ["{{IMAGE 0}}", "{{ImAGe 3}}"]) {
      assert.match(prepareRefs(pair, bad, { imageSyntax }).error, /OutOfRange/);
    }
  }
});

await checkAsync(
  "[优化] 迟到响应、输入法、编辑再改回与跨稿均不得写回，撤销同样核验",
  async () => {
    const initial = { draftKey: "a", revision: 1, text: " source " };
    const run = createPromptOptimizationRun(async () => false);
    for (const [change, composing] of [
      [{ revision: 3 }, false],
      [{ text: "new" }, false],
      [{ draftKey: "b" }, false],
      [{}, true],
    ]) {
      let live = initial;
      const late = Promise.resolve().then(
        () =>
          !run.controller.signal.aborted &&
          promptUnchanged(initial, live, composing),
      );
      live = { ...initial, ...change };
      assert.equal(await late, false);
    }
    const optimized = { ...initial, revision: 2, text: "rewritten" };
    assert.equal(promptUnchanged(optimized, optimized, false), true);
    assert.equal(
      promptUnchanged(optimized, { ...optimized, revision: 4 }, false),
      false,
    );
    assert.equal(
      promptUnchanged(optimized, { ...optimized, text: "{{IMAGE 1}}" }, false),
      false,
    );
  },
);

// 直接调用共享解析器，临时只补齐本地 TS 扩展名；不启动应用，不修改真实环境。
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(
      specifier.startsWith(".") && !specifier.endsWith(".ts")
        ? `${specifier}.ts`
        : specifier,
      context,
    );
  },
});
const { parseImageGenResult } =
  await import("../src/renderer/components/mainContent/chatMessages/toolCalls/imagegenUtils.ts").finally(
    () => hooks.deregister(),
  );
const completed = {
  status: "completed",
  provider: "comfyui",
  imageCount: 1,
  content: [{ type: "image", mimeType: "image/png", data: "QQ==" }],
};
check("[取消] 单次中止后真实完成和失败保留，兼容旧清理回执", () => {
  const ids = [];
  const run = createDrawingRun(async (id) => ids.push(id));
  run.execution("A");
  run.cancel();
  run.execution("B");
  run.cancel();
  assert.deepEqual(ids, ["A"]);
  for (const raw of [
    JSON.stringify(completed),
    JSON.stringify({ ...completed, status: undefined }),
    JSON.stringify({ ...completed, cleanupOutcome: "unknown" }),
    JSON.stringify({ remoteUrls: ["image/a.png"] }),
  ]) {
    assert.equal(cancellationResult(raw, run.cancelled), null);
    assert.equal(parseImageGenResult(raw).type, "success");
  }
  for (const receipt of [
    { status: "failed", error: "GPU error", cleanupOutcome: "unknown" },
    { error: "out of memory" },
    { status: "error", error: "timeout" },
  ]) {
    const raw = JSON.stringify(receipt);
    assert.equal(cancellationResult(raw, true), null);
    assert.equal(parseImageGenResult(raw).type, "error");
  }
  for (const message of [
    "connection failed",
    "connection interrupted",
    "connection aborted",
  ]) {
    assert.equal(cancellationResult(message, true), null);
    assert.equal(
      cancellationResult(JSON.stringify({ error: message }), true),
      null,
    );
  }
  assert.equal(
    cancellationResult(
      '{"error":"cancelled (cleanup: removed from queue)"}',
      true,
    ),
    "removedFromQueue",
  );
  assert.equal(
    cancellationResult("cleanup: engine history confirmed completion", true),
    "alreadyFinished",
  );
  assert.equal(
    cancellationResult(
      "cleanup: not in queue (already finished or unknown)",
      true,
    ),
    "unknown",
  );
});
check(
  "[结果] 真实成功解析保留图片、部分结果和各阶段值，旧回执的单种子不能覆盖多阶段",
  () => {
    for (const name of ["seed", "noise_seed"]) {
      const raw = drawingJson({
        ...completed,
        partial: true,
        missingOutputCount: 2,
        effectiveParams: { seed: 0 },
        stageValues: { [name]: [0, "18446744073709551615"], cfg: [1, 2] },
      });
      const parsed = parseImageGenResult(raw);
      assert.equal(parsed.type, "success");
      assert.equal(parsed.images.length, 1);
      const summary = drawingResultSummary("zh-CN", parsed);
      assert.match(summary.partialNote, /部分结果.*缺少 2/);
      assert.match(summary.stageText, /0 → 18446744073709551615/);
      assert.match(summary.stageText, /cfg: 1 → 2/);
      assert.equal(summary.seed, undefined);
      assert.equal(
        drawingResultSummary("en", { ...parsed, effectiveParams: { seed: 0 } })
          .seed,
        undefined,
      );
    }
    const legacy = parseImageGenResult(
      drawingJson({ ...completed, effectiveParams: { seed: 0 } }),
    );
    assert.deepEqual(drawingResultSummary("en", legacy), {
      partialNote: "",
      stageText: "",
      seed: 0,
    });
    assert.match(
      drawingResultSummary("en", { ...legacy, history: { partial: true } })
        .partialNote,
      /Partial results/,
    );
    assert.match(
      drawingResultSummary("zh-TW", {
        ...legacy,
        history: { missingOutputCount: 1 },
      }).partialNote,
      /缺少 1/,
    );
  },
);
console.log(`\ncheck-drawing-workbench: ${checks} checks passed`);
