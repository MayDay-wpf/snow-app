/**
 * 生图设置持久化回归：渠道级工作流契约必须「保存 → 重新读取」后原样保留。
 *
 * 项目没有前端测试 runner，这里用 vite 自带的 esbuild 把纯函数模块打成一个
 * 内存 bundle，再在 Node 里跑断言；不新增依赖、不落盘临时文件。
 *
 * 注意：绘图台的 ComfyUI 能力现在读**实时契约**（`comfyui-describe`），不再从
 * `paramsSchema` 快照推导，因此原先在这里的「契约 → 能力」断言已迁到
 * `scripts/check-drawing-workbench.mjs`；本文件只负责设置页的持久化与换绑。
 */
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// 从已有的 electron-vite 依赖解析，兼容未提升 esbuild 的安装布局。
const { build } = createRequire(import.meta.resolve("electron-vite"))("esbuild");
const scriptsDir = dirname(fileURLToPath(import.meta.url));

const modules = [
  "sidebar/imagegenSettings/constants",
  "sidebar/imagegenSettings/utils",
  "sidebar/imagegenSettings/panelLogic",
  "sidebar/imagegenSettings/workflowProfile",
  "sidebar/imagegenSettings/appDraft",
  "sidebar/imagegenSettings/profileBindings",
  "sidebar/imagegenSettings/profileRevision",
  "sidebar/imagegenSettings/profileSampling",
  "sidebar/imagegenSettings/profileValues",
  "rightPanel/modelCapabilities",
].map((name) => `../src/renderer/components/${name}.ts`);
async function loadHelpers() {
  // Node 24 可直接运行纯 TS，不用打包；仅本脚本的相对导入补齐扩展名。
  if (process.argv.includes("--native")) {
    const { registerHooks } = await import("node:module");
    const hooks = registerHooks({
      resolve(name, context, next) {
        return next(
          name.startsWith(".") && !name.endsWith(".ts") ? `${name}.ts` : name,
          context,
        );
      },
    });
    try {
      return Object.assign(
        {},
        ...(await Promise.all(modules.map((name) => import(name)))),
      );
    } finally {
      hooks.deregister();
    }
  }
  const bundle = await build({
    stdin: {
      contents: modules.map((name) => `export * from "${name}";`).join("\n"),
      resolveDir: scriptsDir,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
  );
}
const {
  DEFAULT_IMAGE_GEN_CHANNEL,
  DEFAULT_IMAGE_GEN_EXECUTION_MODE,
  DEFAULT_IMAGE_GEN_MAX_CONCURRENT,
  DEFAULT_IMAGE_GEN_TIMEOUT_SECS,
  applyComfyBindingPatch,
  applyComfyBindingToChannel,
  comfyEndpointKey,
  readImageGenSettingsJson,
  shouldApplyComfyDirectory,
  shouldClearComfyStateAfterProbe,
  shouldContinueComfyRecheck,
  toImageGenForm,
  toImageGenSettingsJson,
  withContractReadiness,
  buildProfile,
  insertApp,
  removeApp,
  scopeProfile,
  missingPrompt,
  recommendsAngle,
  copyProfileItem,
  profileKey,
  profileExecutionKey,
  samplingDiscovery,
  samplingConflict,
  samplingChoices,
  safeNumbers,
  valueTree,
  treeValue,
  templateAt,
  startProfile,
  readProfileGraph,
  readParamMap,
  validProfileShape,
  rejectedDefault,
  parseTaskContractJson,
  inferModelCapabilities,
} = await loadHelpers();

let checks = 0;
const check = (label, fn) => {
  fn();
  checks += 1;
  console.log(`  ok  ${label}`);
};

/** 契约输入的最小构造器（只写绘图台会读的字段）。 */
const input = (name, overrides = {}) => ({
  name,
  mapsTo: ["1.value"],
  valueType: "string",
  exposure: "basic",
  resolvedFrom: "builtin",
  exposed: true,
  ...overrides,
});

const contract = (inputs, readiness) =>
  JSON.stringify({
    provenance: "derived",
    inputs,
    warnings: [],
    ...(readiness ? { readiness } : {}),
  });

// ---------------------------------------------------------------
// 1. 渠道级契约写入 → 原样回读（快照不再参与能力推导）
// ---------------------------------------------------------------

const seedLocked = contract([
  input("prompt"),
  input("seed", { exposure: "locked" }),
  input("image", { resolvedFrom: "paramMap", mapsTo: ["10.image"] }),
  input("image2", { resolvedFrom: "paramMap", mapsTo: ["11.image"] }),
  input("negative", { exposure: "advanced" }),
]);

const channel = {
  ...DEFAULT_IMAGE_GEN_CHANNEL,
  id: "comfyui-test",
  name: "ComfyUI",
  provider: "comfyui",
  enabled: true,
  model: "krea2",
  paramsSchema: seedLocked,
};

const form = {
  channels: [channel],
  maxConcurrentImages: DEFAULT_IMAGE_GEN_MAX_CONCURRENT,
  timeoutSecs: DEFAULT_IMAGE_GEN_TIMEOUT_SECS,
  executionMode: DEFAULT_IMAGE_GEN_EXECUTION_MODE,
};

const savedJson = toImageGenSettingsJson(form);
const reread = readImageGenSettingsJson(savedJson);
const reshaped = toImageGenForm(reread);

check("渠道级 paramsSchema 保存后原样回读", () => {
  assert.equal(reread.channels.length, 1);
  assert.equal(reread.channels[0].paramsSchema, seedLocked);
  assert.equal(reshaped.channels[0].paramsSchema, seedLocked);
});

// `withContractReadiness` 仍由设置页写入 paramsSchema 快照，Rust 工具摘要
// （imagegen/mod.rs）还在读这份快照：函数活着，回归就不能跟着删。
check("withContractReadiness 并入 readiness 且保留原有输入", () => {
  const merged = withContractReadiness(seedLocked, { seedWritable: false });
  const parsed = JSON.parse(merged);
  assert.equal(parsed.readiness.seedWritable, false);
  assert.deepEqual(parsed.inputs, JSON.parse(seedLocked).inputs);
});

check("withContractReadiness 对坏契约/坏 readiness 不改写内容", () => {
  assert.equal(withContractReadiness("{bad", { seedWritable: false }), "{bad");
  assert.equal(withContractReadiness(seedLocked, null), seedLocked);
  assert.equal(withContractReadiness(undefined, { a: 1 }), "");
});

check("并入 readiness 的契约保存后原样回读", () => {
  const merged = withContractReadiness(seedLocked, {
    seedWritable: false,
    maxReferenceImages: 2,
  });
  const roundTrip = readImageGenSettingsJson(
    toImageGenSettingsJson({
      channels: [{ ...channel, paramsSchema: merged }],
      maxConcurrentImages: DEFAULT_IMAGE_GEN_MAX_CONCURRENT,
      timeoutSecs: DEFAULT_IMAGE_GEN_TIMEOUT_SECS,
      executionMode: DEFAULT_IMAGE_GEN_EXECUTION_MODE,
    }),
  );
  assert.deepEqual(
    JSON.parse(roundTrip.channels[0].paramsSchema),
    JSON.parse(merged),
  );
});

// ---------------------------------------------------------------
// 2. 换绑原子性与旧目录丢弃
// ---------------------------------------------------------------

check("换绑补丁同时写 model/workflow，失败不调用时原项不变", () => {
  const original = {
    id: "m1",
    model: "old-model",
    workflow: "old.api.json",
    paramMap: '{"seed":"1.seed"}',
    paramsSchema: "{}",
  };
  const bound = applyComfyBindingPatch(original, {
    workflow: "new.api.json",
    nextModelId: "new-model",
    contractJson: '{"inputs":[]}',
  });
  assert.equal(bound.model, "new-model");
  assert.equal(bound.workflow, "new.api.json");
  assert.equal(bound.paramMap, "");
  assert.equal(bound.paramsSchema, '{"inputs":[]}');
  // 解析失败时调用方根本不写补丁：原项仍是旧 ID + 旧工作流。
  assert.equal(original.model, "old-model");
  assert.equal(original.workflow, "old.api.json");
});

check("旧地址慢返回与旧一代请求都不能覆盖新地址目录", () => {
  // A（seq=1）晚到，此时已切到 B（seq=2）：拒绝。
  assert.equal(shouldApplyComfyDirectory(1, 2, "http://a", "http://b"), false);
  // 同一地址的旧一代请求：拒绝。
  assert.equal(shouldApplyComfyDirectory(1, 2, "http://b", "http://b"), false);
  // B 恢复后重新检测（新一代、当前地址）：接受并刷新。
  assert.equal(shouldApplyComfyDirectory(2, 2, "http://b", "http://b"), true);
});

check("换绑默认项后默认指针跟到新模型，非默认项不动", () => {
  const models = [
    { id: "m1", model: "A", workflow: "a.api.json" },
    { id: "m2", model: "B", workflow: "b.api.json" },
  ];
  const promoted = applyComfyBindingToChannel(models, "B", 1, {
    workflow: "c.api.json",
    nextModelId: "C",
  });
  assert.equal(promoted.defaultModel, "C");
  assert.equal(promoted.models[1].model, "C");
  assert.equal(promoted.models[1].workflow, "c.api.json");
  assert.equal(promoted.models[0].model, "A");

  const untouched = applyComfyBindingToChannel(models, "B", 0, {
    workflow: "a2.api.json",
    nextModelId: "A2",
  });
  assert.equal(untouched.defaultModel, "B");
  assert.equal(untouched.models[0].model, "A2");
});

check("过期探测不清空当前地址，也不再发起预检", () => {
  // A 的迟到探测：当前已是 B。
  assert.equal(
    shouldClearComfyStateAfterProbe("stale", "http://a", "http://b"),
    false,
  );
  assert.equal(
    shouldClearComfyStateAfterProbe("unreachable", "http://a", "http://b"),
    false,
  );
  assert.equal(
    shouldContinueComfyRecheck("connected", "http://a", "http://b"),
    false,
  );
  // 当前地址的失败/成功才生效。
  assert.equal(
    shouldClearComfyStateAfterProbe("unreachable", "http://b", "http://b"),
    true,
  );
  assert.equal(
    shouldContinueComfyRecheck("connected", "http://b", "http://b"),
    true,
  );
  assert.equal(
    shouldContinueComfyRecheck("stale", "http://b", "http://b"),
    false,
  );
  // 端点归一化：尾斜杠 / 空地址。
  assert.equal(comfyEndpointKey(" http://b/ "), "http://b");
  assert.equal(comfyEndpointKey(""), "http://127.0.0.1:8188");
});

// 3. 应用预设只测试合成数据，不读取用户配置或请求服务。
const graph = {
  workflowHash: "graph-a",
  contractJson: contract([input("prompt", { mapsTo: ["6.text"] })]),
  candidates: [
    ["6.text", "string"],
    ["1.width", "integer"],
    ["2.width", "integer"],
    ["1.amount", "number"],
    ["2.flag", "boolean"],
    ["2.count", "integer"],
    ["3.image", "image"],
    ["4.image", "image"],
    ["5.seed", "integer"],
    ["5.sampler_name", "string"],
    ["5.scheduler", "string"],
  ].map(([path, type]) => ({
    path,
    type,
    nodeType: type === "image" ? "LoadImage" : "Test",
  })),
  outputNodes: [{ id: "9", nodeType: "SaveImage" }],
};
const original = {
  id: "stable",
  model: "workflow",
  workflow: "workflow.api.json",
  paramMap:
    '{"width":["1.width","2.width"],"negative":[],"sampler_name":"5.sampler_name"}',
  agentControls: {
    sampler_name: { exposure: "locked" },
    seed: { exposure: "locked", description: "keep" },
  },
  taskContract: {
    operation: "edit",
    outputs: { adapter: "image", extra: 42 },
    legacy: "keep",
  },
};
const beforeProfile = structuredClone(original);
const map = readParamMap(original.paramMap);
const row = {
  name: "strength",
  path: "1.amount",
  ui: { hidden: true, group: "Light", widget: "slider", step: 0.1 },
  exposure: "advanced",
  value: "0.4",
};
const preset = {
  ...startProfile(original, map),
  label: "Lighting",
  rows: [row],
  references: [
    { role: "base", nodePath: "3.image" },
    { role: "mask", nodePath: "4.image" },
  ],
  outputs: ["9"],
};
const make = (patch = {}, g = graph) =>
  buildProfile(original, map, { ...preset, ...patch }, g, undefined, "");
const configured = make().item;
check("发现信息只接收完整的顶层图元数据，非法映射不能被空对象覆盖", () => {
  assert.deepEqual(readProfileGraph(JSON.stringify(graph)), graph);
  for (const invalid of [
    "{",
    "{}",
    JSON.stringify({ ...graph, workflowHash: "" }),
    JSON.stringify({
      ...graph,
      candidates: [{ path: "1.bad", nodeType: "Test", type: "other" }],
    }),
  ])
    assert.equal(readProfileGraph(invalid), null);
  for (const raw of ["null", "[]", "{", '{"a":123}'])
    assert.equal(readParamMap(raw), null);
  assert.equal(validProfileShape({ profile: { ui: [] } }), false);
});
check(
  "预设写入及回读：路由和 ID 稳定，高级字段、多落点、显式关闭均保留",
  () => {
    const saved = readImageGenSettingsJson(
      toImageGenSettingsJson({
        ...form,
        channels: [
          { ...channel, model: configured.model, models: [configured] },
        ],
      }),
    ).channels[0].models[0];
    assert.equal(saved.model, original.model);
    assert.equal(saved.id, original.id);
    assert.equal(typeof saved.paramMap, "string");
    assert.deepEqual(JSON.parse(saved.paramMap), {
      ...map,
      strength: row.path,
    });
    assert.deepEqual(saved.agentControls, {
      ...original.agentControls,
      strength: { exposure: "advanced" },
    });
    assert.equal(
      parseTaskContractJson(JSON.stringify(saved.taskContract)).ok,
      true,
    );
    assert.deepEqual(saved.taskContract.inputs, {
      image: preset.references[0],
      image2: preset.references[1],
    });
    assert.deepEqual(saved.taskContract.outputs, {
      ...original.taskContract.outputs,
      nodeIds: ["9"],
    });
    assert.equal(saved.taskContract.legacy, "keep");
    assert.deepEqual(saved.taskContract.profile, {
      label: "Lighting",
      imageSyntax: "none",
      revision: 1,
      ui: { strength: row.ui },
      workflowHash: graph.workflowHash,
      defaults: { strength: 0.4 },
    });
    assert.deepEqual(original, beforeProfile);
  },
);
check("同图复制生成唯一兼容路由，固定隐式工作流，副本和源项互不污染", () => {
  const source = { ...configured, workflow: "" };
  const copy = copyProfileItem(
    source,
    [source, { model: "WORKFLOW-2" }],
    source.model,
    "fresh",
    "Copy",
  );
  assert.equal(copy.model, "workflow-3");
  assert.equal(copy.workflow, "workflow");
  assert.equal(copy.id, "fresh");
  copy.taskContract.profile.ui.strength.hidden = false;
  assert.equal(source.taskContract.profile.ui.strength.hidden, true);
  assert.equal(source.workflow, "");
  const copyMap = readParamMap(copy.paramMap);
  assert.equal(
    buildProfile(
      copy,
      copyMap,
      startProfile(copy, copyMap),
      graph,
      { ...source.taskContract.profile, revision: 8 },
      "",
      true,
    ).item.taskContract.profile.revision,
    1,
  );
});
check("显式空串在编辑、复制与回读后保留，取消勾选或锁定可恢复继承", () => {
  const textGraph = {
    ...graph,
    candidates: [
      ...graph.candidates,
      { path: "1.caption", type: "string", nodeType: "Test" },
    ],
  };
  const textRow = {
    ...row,
    name: "caption",
    path: "1.caption",
    ui: {},
    value: "",
  };
  const create = (explicitEmpty) =>
    make({ rows: [{ ...textRow, explicitEmpty }] }, textGraph).item;
  assert.equal(create(false).taskContract.profile.defaults, undefined);
  const source = create(true);
  const copy = copyProfileItem(
    source,
    [source],
    source.workflow,
    "fresh",
    "Copy",
  );
  for (const item of [source, copy]) {
    const mapping = readParamMap(item.paramMap);
    const draft = startProfile(item, mapping);
    const apply = () =>
      buildProfile(
        item,
        mapping,
        draft,
        textGraph,
        source.taskContract.profile,
        "",
        item === copy,
      ).item;
    assert.equal(draft.rows[0].explicitEmpty, true);
    draft.label = "Renamed";
    const saved = readImageGenSettingsJson(
      toImageGenSettingsJson({
        ...form,
        channels: [{ ...channel, model: item.model, models: [apply()] }],
      }),
    ).channels[0].models[0];
    assert.deepEqual(saved.taskContract.profile.defaults, { caption: "" });
    draft.rows[0].explicitEmpty = false;
    assert.equal(apply().taskContract.profile.defaults, undefined);
    draft.rows[0].exposure = "locked";
    assert.equal(apply().taskContract.profile.defaults, undefined);
  }
});
check("图变更只接受当前哈希的显式确认；预览不盖章，应用递增版本", () => {
  const p = configured.taskContract.profile;
  const nextGraph = { ...graph, workflowHash: "graph-b" };
  const mapping = readParamMap(configured.paramMap);
  const edit = (confirmation) =>
    buildProfile(
      configured,
      mapping,
      startProfile(configured, mapping),
      nextGraph,
      p,
      confirmation,
    );
  for (const token of ["", p.workflowHash, "wrong"])
    assert.equal(edit(token).error, "version");
  const next = edit("graph-b").item;
  assert.equal(next.taskContract.profile.revision, 2);
  assert.equal(next.taskContract.profile.workflowHash, "graph-b");
  assert.equal(p.workflowHash, "graph-a");
  assert.equal(p.revision, 1);
});
check("同图不同项、端点、权限必须隔离，快照刷新不算编辑", () => {
  const key = (m, endpoint = "a") =>
    profileKey(m, m.workflow, m.paramMap, endpoint);
  for (const patch of [
    { id: "another" },
    { model: "another" },
    { workflow: "another" },
    { agentControls: {} },
    { paramMap: "{}" },
    { taskContract: {} },
  ])
    assert.notEqual(key({ ...configured, ...patch }), key(configured));
  assert.notEqual(key(configured, "b"), key(configured));
  assert.equal(key({ ...configured, paramsSchema: "{}" }), key(configured));
});
check("隐藏不是授权；锁定清空默认值且不覆盖原有阈值，拒绝越界", () => {
  const mapping = readParamMap(configured.paramMap);
  const draft = startProfile(configured, mapping);
  const item = {
    ...configured,
    agentControls: {
      ...configured.agentControls,
      strength: { exposure: "advanced", max: 0.3 },
    },
  };
  const compile = () =>
    buildProfile(item, mapping, draft, graph, item.taskContract.profile, "");
  assert.equal(compile().error, "invalidDefault");
  draft.rows[0].exposure = "locked";
  draft.rows[0].ui.hidden = false;
  assert.equal(compile().error, "invalidDefault");
  draft.rows[0].value = "";
  const locked = compile().item;
  assert.equal(locked.taskContract.profile.defaults, undefined);
  assert.deepEqual(locked.agentControls.strength, {
    exposure: "locked",
    max: 0.3,
  });
});
check("保留字、特殊参数别名、无候选、重复和非显式授权的默认值均拒绝", () => {
  for (const name of [
    "seed",
    "width",
    "negativePrompt",
    "noise_seed",
    "image2",
    "steps",
    "prompt",
    "constructor",
    "__proto__",
    "1.amount",
    "scheduler",
    "sampler_name",
  ])
    assert.ok(make({ rows: [{ ...row, name }] }).error, name);
  for (const path of [
    "5.seed",
    "5.scheduler",
    "5.sampler_name",
    "3.image",
    "6.missing",
  ])
    assert.ok(make({ rows: [{ ...row, path }] }).error, path);
  const aliasGraph = {
    ...graph,
    contractJson: contract([input("prompt", { mapsTo: ["1.amount"] })]),
  };
  assert.ok(make({}, aliasGraph).error);
  for (const exposure of ["locked", "basic", ""])
    assert.ok(make({ rows: [{ ...row, exposure }] }).error);
  assert.ok(make({ rows: [row, { ...row, name: "alias" }] }).error);
  assert.ok(make({ rows: [{ ...row, path: "2.count", value: "1.2" }] }).error);
  assert.equal(
    make({ rows: [{ ...row, path: "2.flag", value: "false" }] }).item
      .taskContract.profile.defaults.strength,
    false,
  );
});
check("默认值必须通过最终实时契约的 exposure、落点和范围校验", () => {
  const verify = (patch) =>
    rejectedDefault(
      configured,
      contract([
        input("strength", {
          exposure: "advanced",
          mapsTo: ["1.amount"],
          ...patch,
        }),
      ]),
    );
  assert.equal(verify({}), undefined);
  for (const patch of [
    { exposed: false },
    { exposed: false, agentWritable: true },
    { exposure: "locked" },
    { exposure: "locked", agentWritable: true },
    { mapsTo: [] },
    { schema: { maximum: 0.3 } },
  ])
    assert.equal(verify(patch), "strength");
  assert.equal(rejectedDefault(configured, "{"), "strength");
});
check("参考图角色映射和输出必须完整、唯一且属于本图", () => {
  for (const references of [
    [],
    [preset.references[0]],
    [preset.references[0], preset.references[0]],
    [{ role: "base", nodePath: "1.amount" }],
  ])
    assert.equal(make({ references }).error, "invalidReference");
  for (const outputs of [["absent"], ["9", "9"]])
    assert.equal(make({ outputs }).error, "invalidOutput");
  assert.equal(
    make({ outputs: [] }).item.taskContract.outputs.nodeIds,
    undefined,
  );
});
const fresh = { id: "clean", model: "new", workflow: "demo.json" };
const staged = {
  workflowHash: "stages",
  outputNodes: graph.outputNodes,
  candidates: [
    { path: "1.brief", nodeType: "Unknown", type: "string" },
    ...["4.steps", "5.steps", "4.seed", "6.count"].map((path) => ({
      path,
      nodeType: "KSampler",
      type: "integer",
    })),
    { path: "4.scheduler", nodeType: "KSampler", type: "string" },
  ],
  contractJson: contract([
    input("steps", { mapsTo: ["4.steps"], valueType: "integer" }),
  ]),
};
const stageDraft = () => {
  const d = startProfile(fresh, {}, staged);
  d.standard.find((r) => r.name === "prompt").path = "1.brief";
  return d;
};
const compileStage = (draft, g = staged) =>
  buildProfile(fresh, {}, draft, g, undefined, "");
check("陌生字符串明确绑定主提示词，候选或失效契约不等于绑定", () => {
  assert.equal(
    compileStage(startProfile(fresh, {}, staged)).error,
    "missingPrompt",
  );
  const d = stageDraft();
  const result = compileStage(d).item;
  assert.deepEqual(readParamMap(result.paramMap), { prompt: "1.brief" });
  assert.equal(missingPrompt(result, staged, { prompt: "1.brief" }), true);
  assert.equal(
    missingPrompt(
      result,
      {
        ...staged,
        contractJson: contract([input("prompt", { mapsTo: ["1.brief"] })]),
      },
      { prompt: "1.brief" },
    ),
    false,
  );
  d.standard[0].path = "4.scheduler";
  assert.ok(compileStage(d).error);
});
check("双采样器主阶段可切换，别名默认值、工作台与 AI 权限独立往返", () => {
  for (const [first, other] of [
    ["4.steps", "5.steps"],
    ["5.steps", "4.steps"],
  ]) {
    const d = stageDraft();
    Object.assign(
      d.standard.find((r) => r.name === "steps"),
      { path: first, value: "24" },
    );
    d.rows = [
      {
        name: "refineSteps",
        path: other,
        value: "9",
        exposure: "locked",
        ui: { editable: true, hidden: true, custom: "keep" },
      },
    ];
    const out = compileStage(d).item;
    assert.deepEqual(readParamMap(out.paramMap), {
      prompt: "1.brief",
      steps: first,
      refineSteps: other,
    });
    assert.deepEqual(out.taskContract.profile.defaults, {
      steps: 24,
      refineSteps: 9,
    });
    assert.equal(out.agentControls.refineSteps.exposure, "locked");
    const re = startProfile(out, readParamMap(out.paramMap), staged);
    assert.deepEqual(re.rows[0].ui, d.rows[0].ui);
    const final = (allow) =>
      contract([
        input("steps", { mapsTo: [first], agentWritable: true }),
        input("refineSteps", {
          mapsTo: [other],
          exposure: "locked",
          exposed: false,
          agentWritable: false,
          workbenchEditable: allow,
        }),
      ]);
    assert.equal(rejectedDefault(out, final(true)), undefined);
    assert.equal(rejectedDefault(out, final(false)), "refineSteps");
    d.rows[0].path = first;
    assert.ok(compileStage(d).error);
    d.rows[0].path = other;
    d.rows[0].ui.editable = false;
    assert.equal(compileStage(d).error, "invalidDefault");
  }
});
check("角色别名、规范化路径和采样器字段不得越过默认值保护", () => {
  for (const key of ["seed", "width", "height", "prompt"]) {
    const d = stageDraft();
    const path = key === "prompt" ? "1.brief" : "6.count";
    d.rows = [
      {
        name: "alias",
        path,
        value: "12",
        ui: { editable: true },
        exposure: "locked",
      },
    ];
    const g = {
      ...staged,
      contractJson: contract([
        input(key, { mapsTo: [path.replace(".", ".inputs.")] }),
      ]),
    };
    assert.ok(compileStage(d, g).error, key);
  }
});
check(
  "Qwen 编码节点与有效图片按选中输出重算，未知槽位必须确认，通用处理和放大不需词",
  () => {
    const g = {
      ...staged,
      candidates: [
        {
          path: "1.brief",
          nodeType: "TextEncodeQwenImageEditPlus",
          type: "string",
        },
        { path: "4.image", nodeType: "LoadImage", type: "image" },
      ],
      contractJson: contract([
        input("prompt", { mapsTo: ["1.brief"] }),
        input("image", { mapsTo: ["4.image"], valueType: "image" }),
      ]),
    };
    const d = startProfile(fresh, {}, g);
    assert.equal(d.operation, "edit");
    assert.equal(d.imageSyntax, "none");
    assert.ok(recommendsAngle(g));
    assert.equal(recommendsAngle(staged), false);
    assert.deepEqual(d.references, [{ nodePath: "4.image", role: "base" }]);
    assert.equal(
      compileStage({ ...d, operation: "t2i", references: [] }, g).error,
      "imageHint",
    );
    const item = compileStage({ ...d, imageSyntax: "angle" }, g).item;
    assert.equal(item.taskContract.profile.imageSyntax, "angle");
    const none = scopeProfile(d, staged, {});
    assert.equal(none.operation, "t2i");
    assert.deepEqual(none.references, []);
    const other = {
      ...g,
      candidates: [
        { path: "9.image", nodeType: "LoadImageCustom", type: "image" },
      ],
      contractJson: contract([]),
    };
    const moved = scopeProfile(d, other, {});
    assert.deepEqual(moved.references, []);
    assert.equal(compileStage(moved, other).error, "invalidReference");
    moved.references = [{ nodePath: "9.image", role: "base" }];
    assert.equal(compileStage(moved, other).error, "missingPrompt");
    for (const operation of ["process", "upscale"]) {
      const result = compileStage({ ...moved, operation }, other).item;
      assert.equal(result.taskContract.operation, operation);
      assert.ok(parseTaskContractJson(JSON.stringify(result.taskContract)).ok);
      assert.ok(compileStage({ ...none, operation }, staged).error);
    }
  },
);
check(
  "创建仅替换空占位，删除按 ID 且默认路由避开禁用项，拒绝重复和过期删除",
  () => {
    const placeholder = {
      ...channel,
      provider: "comfyui",
      model: "comfyui-local",
      workflow: "",
      models: [{ id: "p", model: "comfyui-local" }],
    };
    const a = insertApp(placeholder, fresh);
    assert.equal(a.index, 0);
    assert.equal(a.channel.model, "new");
    assert.equal(placeholder.models[0].id, "p");
    assert.equal(
      insertApp(a.channel, { ...fresh, id: "other", model: "NEW" }),
      null,
    );
    assert.equal(insertApp(a.channel, { ...fresh, model: "other" }), null);
    const b = insertApp(a.channel, { id: "b", model: "b", enabled: false });
    const c = insertApp(b.channel, configured);
    assert.equal(c.index, 2);
    assert.equal(c.channel.model, "new");
    const removed = removeApp(c.channel, "clean", 2);
    assert.equal(removed.channel.model, configured.model);
    assert.equal(removed.index, 1);
    assert.equal(removeApp(removed.channel, "clean", 0), null);
    assert.equal(removeApp(a.channel, "clean", 0), null);
    assert.equal(removeApp(c.channel, configured.id, 1).index, 1);
  },
);
check("版本键按有效尺寸及能力，旧语法缺省与扩展字段保留，非法字段拒绝", () => {
  const key = (m, c = {}) => profileKey(m, "w", "{}", "a", c);
  for (const field of [
    "defaultSize",
    "supportedRatios",
    "supportedResolutions",
    "supportedThinking",
    "supportedQualities",
  ]) {
    const patch = { [field]: "new" };
    assert.notEqual(key(fresh), key({ ...fresh, ...patch }));
    assert.notEqual(key(fresh), key(fresh, patch));
    assert.equal(
      key({ ...fresh, ...patch }),
      key({ ...fresh, ...patch }, { [field]: "ignored" }),
    );
  }
  const old = structuredClone(configured);
  const p = old.taskContract.profile;
  delete p.imageSyntax;
  p.extension = { future: 1 };
  p.ui.strength.extra = 2;
  const m = readParamMap(old.paramMap);
  const item = buildProfile(
    old,
    m,
    startProfile(old, m, graph),
    graph,
    p,
    "",
  ).item;
  assert.equal(item.taskContract.profile.imageSyntax, undefined);
  assert.deepEqual(item.taskContract.profile.extension, p.extension);
  assert.equal(item.taskContract.profile.ui.strength.extra, 2);
  assert.equal(
    validProfileShape({ profile: { ...p, imageSyntax: "other" } }),
    false,
  );
  assert.equal(
    validProfileShape({
      profile: { ...p, ui: { strength: { editable: "false" } } },
    }),
    false,
  );
});
check(
  "按物理路径保留当前草稿的角色与顺序，未知分支不借用，离开分支不落盘",
  () => {
    const mapping = readParamMap(configured.paramMap);
    const d = startProfile(configured, mapping, graph);
    d.references = [
      { nodePath: "4.image", role: "control" },
      { nodePath: "3.image", role: "mask" },
    ];
    const only3 = {
      ...graph,
      candidates: graph.candidates.filter((c) => c.path !== "4.image"),
    };
    const partial = scopeProfile(d, only3, mapping);
    assert.deepEqual(partial.references, [d.references[1]]);
    partial.references = [{ nodePath: "3.image", role: "reference" }];
    const saved = buildProfile(
      configured,
      mapping,
      partial,
      only3,
      configured.taskContract.profile,
      "",
    ).item;
    assert.deepEqual(saved.taskContract.inputs, {
      image: partial.references[0],
    });
    const other = scopeProfile(partial, staged, mapping);
    assert.deepEqual(other.references, []);
    assert.deepEqual(scopeProfile(other, graph, mapping).references, [
      d.references[0],
      partial.references[0],
    ]);
  },
);
check(
  "删除保留锁与约束，原名可锁定重绑，不可顺手提权；恢复继承只移除 exposure",
  () => {
    const item = structuredClone(configured);
    item.agentControls.strength.max = 10;
    const compile = (source, patch) => {
      const m = readParamMap(source.paramMap);
      const d = startProfile(source, m, graph);
      patch(d);
      return buildProfile(source, m, d, graph, source.taskContract.profile, "");
    };
    const removed = compile(item, (d) => (d.rows = [])).item;
    assert.deepEqual(removed.agentControls.strength, {
      exposure: "locked",
      max: 10,
    });
    const bind = (exposure) =>
      compile(
        removed,
        (d) => (d.rows = [{ ...row, path: "2.count", value: "", exposure }]),
      );
    assert.ok(bind("advanced").error);
    const rebound = bind("locked").item;
    assert.deepEqual(
      rebound.agentControls.strength,
      removed.agentControls.strength,
    );
    const inherited = compile(rebound, (d) => {
      d.standard.find((r) => r.name === "seed").exposure = "";
      d.rows[0].exposure = "";
    }).item;
    assert.deepEqual(inherited.agentControls.strength, { max: 10 });
    assert.deepEqual(inherited.agentControls.seed, { description: "keep" });
  },
);
check(
  "执行版本：无改动和纯展示不升，语义、外部参数或渠道回退变化升版，目录路由避让",
  () => {
    const profile = configured.taskContract.profile;
    const m = readParamMap(configured.paramMap);
    const revision = (patch, item = configured, context) => {
      const d = startProfile(item, m, graph);
      patch(d);
      return buildProfile(item, m, d, graph, profile, "", false, context).item
        .taskContract.profile.revision;
    };
    assert.equal(
      revision(() => {}),
      1,
    );
    assert.equal(
      revision((d) => {
        d.label = "Display";
        d.rows[0].ui = {
          label: "S",
          hidden: false,
          group: "G",
          widget: "number",
          step: 2,
        };
      }),
      1,
    );
    for (const change of [
      (d) => (d.rows[0].value = "0.6"),
      (d) => (d.rows[0].ui.editable = true),
      (d) => d.references.reverse(),
      (d) => (d.outputs = []),
      (d) => (d.imageSyntax = "angle"),
      (d) => (d.operation = "i2i"),
      (d) => (d.standard[0].path = "6.text"),
    ])
      assert.equal(revision(change), 2);
    const baseline = profileExecutionKey(configured, { defaultSize: "1x1" });
    assert.equal(
      revision(() => {}, configured, {
        baseline,
        channel: { defaultSize: "2x2" },
      }),
      2,
    );
    const modified = structuredClone(configured);
    modified.agentControls.strength.max = 3;
    assert.equal(
      revision(() => {}, modified, {
        baseline,
        channel: { defaultSize: "1x1" },
      }),
      2,
    );
    const copy = copyProfileItem(
      configured,
      [{ model: "WORKFLOW-2" }],
      configured.workflow,
      "id",
      "Copy",
      ["workflows/Workflow-3.json", "workflow-4.api.json", "workflow-5"],
    );
    assert.equal(copy.model, "workflow-6");
  },
);
check(
  "标准字段多目标按点击顺序保存，兼容旧关闭与自动，逐目标校验类型与冲突",
  () => {
    const d = stageDraft();
    const steps = d.standard.find((r) => r.name === "steps");
    steps.multiple = ["5.steps", "4.inputs.steps"];
    steps.value = "25";
    const saved = compileStage(d).item;
    assert.deepEqual(readParamMap(saved.paramMap).steps, steps.multiple);
    assert.equal(saved.taskContract.profile.defaults.steps, 25);
    for (const paths of [
      ["4.steps", "4.inputs.steps"],
      ["4.steps", "4.scheduler"],
      ["4.steps", "9.missing"],
      ["4.steps", ""],
    ]) {
      steps.multiple = paths;
      assert.equal(compileStage(d).error, "invalidPath");
    }
    steps.multiple = ["4.steps", "5.steps"];
    d.standard.find((r) => r.name === "width").path = "5.steps";
    assert.equal(compileStage(d).error, "invalidPath");
    d.standard.find((r) => r.name === "width").path = "";
    const raw = { legacy: ["5.inputs.steps"] };
    assert.equal(
      buildProfile(fresh, raw, d, staged, undefined, "").error,
      "invalidPath",
    );
    steps.multiple = [];
    steps.value = "";
    assert.deepEqual(readParamMap(compileStage(d).item.paramMap).steps, []);
    steps.multiple = undefined;
    assert.equal(readParamMap(compileStage(d).item.paramMap).steps, undefined);
  },
);
check(
  "采样策略仅接受本应用明确勾选和同名落点，拒绝别名，撤回与复制保持锁定",
  () => {
    const d = stageDraft();
    assert.equal(samplingDiscovery(d.sampling), undefined);
    assert.equal(compileStage(d).item.agentControls, undefined);
    d.sampling.scheduler.allowed = true;
    assert.deepEqual(JSON.parse(samplingDiscovery(d.sampling)), {
      scheduler: { exposure: "advanced" },
    });
    assert.equal(compileStage(d).error, "samplingError");
    d.sampling.scheduler.paths = ["4.scheduler"];
    const saved = compileStage(d).item;
    assert.deepEqual(saved.agentControls, {
      scheduler: { exposure: "advanced" },
    });
    const m = readParamMap(saved.paramMap);
    assert.equal(m.scheduler, "4.scheduler");
    assert.equal(samplingChoices(saved, m, fresh).scheduler.allowed, false);
    const cloned = copyProfileItem(
      saved,
      [saved],
      fresh.workflow,
      "copy",
      "Copy",
    );
    assert.equal(cloned.agentControls.scheduler.exposure, "locked");
    assert.equal(saved.agentControls.scheduler.exposure, "advanced");
    const edit = startProfile(saved, m, staged);
    edit.sampling.scheduler.allowed = false;
    assert.equal(
      buildProfile(saved, m, edit, staged, saved.taskContract.profile, "").item
        .agentControls.scheduler.exposure,
      "locked",
    );
    for (const map of [
      { alias: "4.inputs.scheduler" },
      { scheduler: "4.sampler_name" },
      { other: ["4.steps", "4.Sampler_Name"] },
      { sampler: "4.scheduler" },
    ])
      assert.ok(samplingConflict(map));
    assert.equal(
      samplingConflict({ sampler_name: "4.inputs.sampler_name" }),
      undefined,
    );
  },
);
check(
  "结构化模板只取当前路径完整值；对象、嵌套数组、null、false、0、空串往返，拒绝重复和危险键",
  () => {
    const value = {
      items: [{ count: 0, text: "", ok: false, box: [4, 5], other: null }],
      extra: [],
    };
    const raw = contract([
      input("meta", {
        mapsTo: ["7.inputs.meta", "8.meta"],
        templateValue: value,
        example: { partial: true },
        exampleTruncated: true,
      }),
    ]);
    assert.deepEqual(templateAt(raw, "7.meta"), value);
    assert.equal(templateAt(raw, "8.meta"), undefined);
    assert.equal(
      templateAt(contract([input("meta", { example: value })]), "1.value"),
      undefined,
    );
    for (const v of [value, [value], {}, []]) {
      const tree = valueTree(v);
      assert.deepEqual(treeValue(tree), { value: v });
      const g = {
        ...staged,
        candidates: [
          ...staged.candidates,
          {
            nodeType: "Fixture",
            path: "7.meta",
            type: Array.isArray(v) ? "array" : "object",
          },
        ],
      };
      const d = stageDraft();
      d.rows = [{ ...row, name: "meta", path: "7.meta", tree, value: "" }];
      const saved = compileStage(d, g).item;
      assert.deepEqual(saved.taskContract.profile.defaults.meta, v);
      const m = readParamMap(saved.paramMap);
      const reopened = startProfile(saved, m, g);
      assert.deepEqual(JSON.parse(reopened.rows[0].value), v);
      assert.equal(
        buildProfile(saved, m, reopened, g, saved.taskContract.profile, "").item
          .taskContract.profile.revision,
        1,
      );
    }
    const tree = valueTree({ a: 1, b: 2 });
    for (const bad of ["a", "", "constructor", "prototype", "__proto__"]) {
      tree.entries[1].key = bad;
      assert.equal(treeValue(tree).error, "invalidKey");
    }
    assert.equal(valueTree(Array(513).fill(0)), undefined);
  },
);
check(
  "嵌套超安全整数拒绝视觉草稿、原文、模板、旧配置写回和高级 JSON，数字字符串不误判",
  () => {
    const g = {
      ...staged,
      candidates: [
        ...staged.candidates,
        { nodeType: "Fixture", path: "7.meta", type: "object" },
      ],
    };
    const d = stageDraft();
    for (const n of [
      "9007199254740993",
      "-9007199254740992",
      "9.007199254740993e15",
      "1e400",
    ]) {
      const raw = `{"nested":[${n}]}`;
      const text = `{"profile":{"defaults":{"meta":${raw}}}}`;
      const parsed = parseTaskContractJson(text);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /安全/);
      assert.equal(safeNumbers(JSON.parse(raw)), false);
      assert.equal(safeNumbers({ nested: [n] }), true);
      d.rows = [{ ...row, name: "meta", path: "7.meta", value: raw }];
      assert.equal(compileStage(d, g).error, "unsafeNumber");
      const tree = valueTree({ amount: 1 });
      tree.entries[0].child.text = n;
      assert.equal(treeValue(tree).error, "unsafeNumber");
      d.rows[0].tree = tree;
      assert.equal(compileStage(d, g).error, "unsafeNumber");
      const model = { ...configured, taskContract: JSON.parse(text) };
      assert.throws(
        () =>
          toImageGenSettingsJson({
            ...form,
            channels: [{ ...channel, models: [model] }],
          }),
        /安全/,
      );
    }
    assert.ok(
      parseTaskContractJson(
        '{"profile":{"defaults":{"meta":[9007199254740991,"9007199254740993"]}}}',
      ).ok,
    );
  },
);
check("执行计划仅认顶层有效数据，旧版、无效计数和错误输出类型可降级", () => {
  const plan = { activeNodeCount: 5, totalNodeCount: 8, outputNodeIds: ["9"] };
  const read = (executionPlan) =>
    readProfileGraph(JSON.stringify({ ...graph, executionPlan }));
  assert.deepEqual(read(plan).executionPlan, plan);
  for (const invalid of [
    undefined,
    null,
    {},
    { ...plan, totalNodeCount: 2 },
    { ...plan, activeNodeCount: -1 },
    { ...plan, outputNodeIds: [9] },
    { ...plan, activeNodeCount: 1.5 },
  ])
    assert.deepEqual(read(invalid), graph);
});
check(
  "旧版显式采样授权与约束保留；新增授权须确认可用落点，快照不舍入 u64",
  () => {
    const legacy = structuredClone(configured);
    legacy.agentControls.sampler_name = {
      exposure: "advanced",
      options: ["euler"],
      description: "legacy",
    };
    const mapping = readParamMap(legacy.paramMap);
    const draft = startProfile(legacy, mapping, graph);
    const oldGraph = {
      ...graph,
      candidates: graph.candidates.filter((c) => c.path !== "5.sampler_name"),
    };
    const compile = () =>
      buildProfile(
        legacy,
        mapping,
        draft,
        oldGraph,
        legacy.taskContract.profile,
        "",
      );
    assert.deepEqual(compile().item.agentControls, legacy.agentControls);
    draft.sampling = samplingChoices(legacy, mapping, configured);
    assert.equal(compile().item.agentControls.sampler_name.exposure, "locked");
    draft.sampling.sampler_name.allowed = true;
    assert.equal(compile().error, "samplingError");
    const snapshot = withContractReadiness(
      '{"inputs":[{"templateValue":[18446744073709551615]}]}',
      { ready: true },
    );
    assert.match(snapshot, /18446744073709551615/);
    assert.equal(JSON.parse(snapshot).readiness.ready, true);
  },
);
check("工作流路由不继承同名云端模型的特有能力", () => {
  const local = inferModelCapabilities("comfyui", "gpt-image-2.6");
  const cloud = inferModelCapabilities("openai", "gpt-image-2.6");
  assert.equal(local.workflowDriven, true);
  for (const key of ["supportsGif", "supportsSvg", "supportsComplexity", "supportsMarkup"]) {
    assert.equal(local[key], false, key);
    assert.equal(cloud[key], true, key);
  }
});
console.log(`\ncheck-imagegen-settings: ${checks} checks passed`);
