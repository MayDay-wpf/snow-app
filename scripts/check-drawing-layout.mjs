// Node 22.18+ 原生加载可擦除类型的 TS。只测纯函数，无打包、IPC、配置或临时文件。
import assert from "node:assert/strict";
import test from "node:test";
import {
  layoutShortcut,
  resolveLayoutDraft,
  translateLayoutBox,
} from "../src/renderer/components/rightPanel/drawingLayoutDraft.ts";
import { drawingAnimation } from "../src/renderer/components/rightPanel/drawingAnimation.ts";
import { drawingLabels } from "../src/renderer/components/rightPanel/drawingLabels.ts";

const size = { width: 100, height: 80 };
const item = { label: "object", caption: "旧", box: [1, 2, 97, 76] };
const canvas = { items: [item] };
const edited = JSON.stringify({
  width: 999,
  items: [{ ...item, caption: "新" }],
});

test("直接应用和回到画布都取 JSON 新值，尺寸以画布为准", () => {
  for (const draft of [canvas, { items: [] }]) {
    const next = resolveLayoutDraft(draft, edited, size);
    assert.equal(next.error, null);
    assert.equal(next.layout.items[0].caption, "新");
    assert.equal(next.layout.width, 100);
    assert.equal(next.layout.height, 80);
    assert.deepEqual(resolveLayoutDraft(next.layout, null, size), next);
  }
  assert.equal(item.caption, "旧");
});

test("非法原文即使有可用旧草稿也不能提交，修正后可用", () => {
  for (const [input, code] of [
    ["", "json"],
    ["  ", "json"],
    ["{broken", "json"],
    ["null", "badLayout"],
    ["[]", "badLayout"],
    ['{"items":[null]}', "badItem"],
  ]) {
    const result = resolveLayoutDraft(canvas, input, size);
    assert.equal(result.layout, null);
    assert.equal(result.error.code, code);
  }
  assert.equal(resolveLayoutDraft(canvas, edited, size).error, null);
});

test("非法布局不会回退；重新按当前画布约束校验", () => {
  for (const [items, code] of [
    [[], "empty"],
    [[{ ...item, box: [0, 0, 0, 1] }], "boxOrder"],
    [[{ ...item, box: [0, 0, 1.2, 2] }], "badBox"],
    [[{ ...item, label: "text" }], "textRequired"],
    [[{ ...item, caption: "  " }], "captionRequired"],
    [[{ ...item, box: [0, 0, 101, 1] }], "boxBounds"],
  ]) {
    const result = resolveLayoutDraft(canvas, JSON.stringify({ items }), size);
    assert.equal(result.layout, null);
    assert.equal(result.error.code, code);
  }
  assert.equal(
    resolveLayoutDraft(canvas, edited, { ...size, width: 90 }).error.code,
    "boxBounds",
  );
});

test("关闭与删除：无选框或 JSON 模式只允许关闭，长按不连续删除", () => {
  assert.equal(layoutShortcut({ key: "Escape" }, false, false), "close");
  assert.equal(layoutShortcut({ key: "Delete" }, false, true), "delete");
  assert.equal(
    layoutShortcut({ key: "Delete", repeat: true }, false, true),
    null,
  );
  for (const key of ["Delete", "ArrowLeft"])
    assert.equal(layoutShortcut({ key }, false, false), null);
});

test("输入框、IME、组合键和已消费事件不被编辑器接管", () => {
  for (const key of ["Escape", "Delete", "ArrowRight"]) {
    assert.equal(layoutShortcut({ key }, true, true), null);
    for (const flags of [
      { keyCode: 229 },
      { isComposing: true },
      { altKey: true },
      { ctrlKey: true },
      { metaKey: true },
      { defaultPrevented: true },
    ]) {
      assert.equal(layoutShortcut({ key, ...flags }, false, true), null);
    }
  }
});

test("方向键 1 px、Shift 10 px，四边截断位移而不压缩框", () => {
  for (const [key, dx, dy, bound] of [
    ["ArrowLeft", -1, 0, [0, 2, 96, 76]],
    ["ArrowRight", 1, 0, [4, 2, 100, 76]],
    ["ArrowUp", 0, -1, [1, 0, 97, 74]],
    ["ArrowDown", 0, 1, [1, 6, 97, 80]],
  ]) {
    assert.deepEqual(layoutShortcut({ key }, false, true), { dx, dy });
    const step = layoutShortcut({ key, shiftKey: true }, false, true);
    assert.deepEqual(step, { dx: dx * 10, dy: dy * 10 });
    assert.deepEqual(
      translateLayoutBox(item.box, size, step.dx, step.dy),
      bound,
    );
    assert.deepEqual(translateLayoutBox(bound, size, dx, dy), bound);
  }
  assert.deepEqual(item.box, [1, 2, 97, 76]);
});

// 小型容器样本：用已知静态文件的图像块验证分帧与块长对齐。
const b64 = (buf) => buf.toString("base64");
const gif = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  "base64",
);
const webp = Buffer.from(
  "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==",
  "base64",
);
function chunk(name, payload) {
  const header = Buffer.alloc(8);
  header.write(name);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)]);
}
const riff = (...chunks) =>
  chunk("RIFF", Buffer.concat([Buffer.from("WEBP"), ...chunks]));
const extended = chunk("VP8X", Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
const anim = chunk("ANIM", Buffer.alloc(6));
const frame = chunk(
  "ANMF",
  Buffer.concat([Buffer.alloc(16), webp.subarray(12)]),
);

test("静态 WebP、伪 ANIM、只有标志或单帧一律不标", () => {
  for (const bytes of [
    webp,
    riff(extended, chunk("EXIF", Buffer.from("ANIM ANMF ANMF"))),
    riff(extended, anim),
    riff(extended, anim, frame),
    riff(extended, frame, frame),
  ]) {
    assert.equal(
      drawingAnimation(`data:image/webp;base64,${b64(bytes)}`),
      null,
    );
  }
});

test("多帧 WebP 需满足 RIFF 长度、对齐与帧边界", () => {
  const bytes = riff(
    extended,
    chunk("JUNK", Buffer.from([1])),
    anim,
    frame,
    frame,
  );
  assert.equal(drawingAnimation(b64(bytes)), "WebP");
  assert.equal(drawingAnimation(b64(bytes.subarray(0, -1))), null);
  const broken = Buffer.from(frame);
  broken.writeUInt32LE(0xffffffff, 4);
  assert.equal(
    drawingAnimation(b64(riff(extended, anim, frame, broken))),
    null,
  );
});

test("GIF 跳过色表与注释里的伪帧，拒绝单帧和截断", () => {
  const comment = Buffer.from([0x21, 0xfe, 3, 0x2c, 0x2c, 0x2c, 0]);
  const single = Buffer.concat([
    gif.subarray(0, 19),
    comment,
    gif.subarray(19),
  ]);
  const multi = Buffer.concat([single.subarray(0, -1), gif.subarray(19)]);
  assert.equal(drawingAnimation(b64(single)), null);
  assert.equal(drawingAnimation(b64(multi.subarray(0, -1))), null);
  assert.equal(drawingAnimation(`data:image/gif;base64,${b64(multi)}`), "GIF");
});

test("路径、MIME、无效 base64 与字节不足均不作证据", () => {
  for (const src of [
    "",
    "image/animated.webp",
    "upload/file.gif",
    "image/gif",
    "R0lG!!!",
    "UklGRg==",
    "data:image/gif;base64,iVBORw==",
  ])
    assert.equal(drawingAnimation(src), null);
});

test("局部文案覆盖简中、繁中与英文", () => {
  for (const locale of ["zh-CN", "zh-TW", "en"]) {
    assert.ok(drawingLabels[locale].animated);
    assert.match(drawingLabels[locale].shortcuts, /Delete.*Esc/);
  }
});

import {
  layoutAtSize,
  readLayoutDraft,
  workflowDefaultSize,
  readWorkflowSize,
} from "../src/renderer/components/rightPanel/drawingWorkflowSize.ts";
import { drawingJson } from "../src/renderer/components/rightPanel/drawingJson.ts";
import { drawingText } from "../src/renderer/components/rightPanel/drawingWorkbenchText.ts";
import {
  layoutErrorI18nKey,
  normalizeLayoutForSubmit,
} from "../src/renderer/components/rightPanel/comfyContract.ts";
import { zhCN } from "../src/renderer/i18n/lang/zh-CN.ts";
import { zhTW } from "../src/renderer/i18n/lang/zh-TW.ts";
import { en } from "../src/renderer/i18n/lang/en.ts";

// 同一反例走画布与 JSON；失败时既不能回退到原画布，也不能改写用户字段。
function rejectLayout(layout, expected) {
  const raw = drawingJson(layout);
  for (const result of [
    resolveLayoutDraft(layout, null, size),
    resolveLayoutDraft(canvas, raw, size),
  ]) {
    assert.equal(result.layout, null);
    assert.deepEqual(result.error, expected);
    for (const messages of [zhCN, zhTW, en]) {
      const text = messages[layoutErrorI18nKey(result.error)];
      assert.ok(text?.trim(), expected.code);
      assert.equal(text.includes("{{index}}"), "index" in expected);
    }
  }
  assert.equal(drawingJson(layout), raw);
}

test("MOSS 停用层保留在可编辑稿；全部停用或错误类型不可提交", () => {
  const disabled = { ...item, id: "bg", enabled: false, locks: ["position"] };
  rejectLayout({ items: [disabled] }, { code: "noEnabled" });
  rejectLayout(
    { items: [item, { ...disabled, enabled: "false" }] },
    { code: "badEnabled", index: 1 },
  );
  const mixed = { ...canvas, items: [disabled, item] };
  for (const json of [null, drawingJson(mixed)]) {
    const result = resolveLayoutDraft(mixed, json, size);
    assert.deepEqual(result.layout?.items, mixed.items);
  }
  for (const lang of [zhCN, zhTW, en])
    for (const key of ["participation", "included", "excluded"])
      assert.ok(lang[`rightPanel.aiDrawing.layout.${key}`]?.trim());
});

test("MOSS 每项都要描述，文字框还要原文；类型错误定位到具体条目", () => {
  const title = { label: "text", text: "新\n年", box: [92, 72, 100, 80] };
  for (const [block, code] of [
    [title, "captionRequired"],
    [{ ...title, label: "object" }, "captionRequired"],
    [{ ...title, label: "character", caption: " " }, "captionRequired"],
    [{ ...title, caption: "\t" }, "captionRequired"],
    [{ ...title, caption: 42 }, "captionRequired"],
    [{ ...item, label: "text", text: " \n" }, "textRequired"],
    [{ ...item, label: "text", text: false }, "textRequired"],
    [{ ...item, text: null }, "badText"],
    [{ ...item, label: null }, "badLabel"],
    [null, "badItem"],
  ])
    rejectLayout({ items: [item, block] }, { code, index: 1 });
  const items = [
    { box: item.box, caption: "物件" },
    { ...title, caption: "竖排贺词" },
  ];
  const result = resolveLayoutDraft(canvas, drawingJson({ items }), size);
  assert.deepEqual(result.layout.items, [
    { ...items[0], label: "object" },
    items[1],
  ]);
});

test("MOSS 仅认整数像素角点：含贴边 8 px、16 项和非标准尺寸的正例", () => {
  const edge = { ...item, box: [92, 72, 100, 80] };
  const items = Array.from({ length: 16 }, () => edge);
  for (const blocks of [[edge], items]) {
    const raw = drawingJson({ items: blocks });
    assert.deepEqual(resolveLayoutDraft(canvas, raw, size).layout, {
      ...size,
      items: blocks,
    });
  }
  rejectLayout({ items: [...items, item] }, { code: "tooMany" });
  rejectLayout({ items: [] }, { code: "empty" });
  rejectLayout({ items: {} }, { code: "badLayout" });
  rejectLayout({ ...canvas, caption: 42 }, { code: "badLayoutCaption" });
  rejectLayout({ ...canvas, width: 0 }, { code: "badSize" });
  rejectLayout({ ...canvas, width: 96 }, { code: "boxBounds", index: 0 });
  for (const [box, code] of [
    [[1, 1, 8, 9], "boxTooSmall"],
    [[1, 1, 9, 8], "boxTooSmall"],
    [[0, 0, 99, 81], "boxBounds"],
    [[10, 0, 9, 20], "boxOrder"],
    [[-1, 0, 8, 9], "boxOrder"],
    [[0, 0, 9.5, 9], "badBox"],
    [[0, 0, "9", 9], "badBox"],
  ])
    rejectLayout({ items: [item, { ...item, box }] }, { code, index: 1 });
});

test("MOSS 拒绝顶层和条目中混入的三种 bbox 键，不按字段值真假判断", () => {
  for (const key of ["bbox", "bbox_coord_space", "bbox_format"]) {
    rejectLayout({ ...canvas, [key]: null }, { code: "mixedLayout" });
    rejectLayout(
      { items: [item, { ...item, [key]: "" }] },
      { code: "mixedItem", index: 1 },
    );
  }
});

test("放大不能修好非法源框，缩小后仍检查两边，不能静默拉伸到 8 px", () => {
  const large = { width: 200, height: 160 };
  for (const [from, to, box] of [
    [size, large, [0, 0, 7, 8]],
    [size, large, [0, 0, 8, 7]],
    [large, size, [0, 0, 14, 16]],
    [large, size, [0, 0, 16, 14]],
  ]) {
    const source = { ...from, items: [{ ...item, box }] };
    const raw = drawingJson(source);
    assert.equal(readLayoutDraft(raw, to), null);
    const preview = layoutAtSize(source, to);
    assert.equal(
      resolveLayoutDraft(preview, null, to).error.code,
      "boxTooSmall",
    );
    assert.equal(drawingJson(source), raw);
  }
  const ok = { ...large, items: [{ ...item, box: [184, 144, 200, 160] }] };
  assert.deepEqual(
    readLayoutDraft(drawingJson(ok), size).items[0].box,
    [92, 72, 100, 80],
  );
});

test("模板读取后按源画布缩放；保留根字段、条目扩展和完整大数", () => {
  const raw = drawingJson({
    ...size,
    revision: 18446744073709551615n,
    items: [{ ...item, weight: 0, custom: { id: 9007199254740993n } }],
  });
  const draft = readLayoutDraft(raw, { width: 200, height: 160 });
  assert.deepEqual(draft.items[0].box, [2, 4, 194, 152]);
  const original = drawingJson(draft);
  layoutAtSize(draft, { width: 7, height: 5 });
  assert.equal(drawingJson(draft), original);
  const next = resolveLayoutDraft(draft, null, { width: 200, height: 160 });
  assert.equal(next.error, null);
  const output = normalizeLayoutForSubmit(next.layout);
  assert.equal(output.revision, 18446744073709551615n);
  assert.equal(output.items[0].custom.id, 9007199254740993n);
  assert.equal(output.items[0].weight, 0);
});
test("不接受截断摘要、错误尺寸和越界模板，拒绝隐式修复", () => {
  for (const text of [
    "{}",
    "...",
    JSON.stringify(canvas),
    JSON.stringify({ ...canvas, ...size, width: 0 }),
    JSON.stringify({ ...canvas, ...size, width: 90 }),
  ])
    assert.equal(readLayoutDraft(text, size), null);
  assert.deepEqual(
    readLayoutDraft(JSON.stringify({ ...size, items: [] }), size),
    { ...size, items: [] },
  );
});
test("预设默认和旧模型配置分别解析；无效输入不作为画布尺寸", () => {
  const inputs = [
    { name: "width", effectiveDefault: 100 },
    { name: "height", effectiveDefault: 80 },
  ];
  assert.deepEqual(
    workflowDefaultSize(
      { inputs },
      { defaults: { width: 100, height: 80 } },
      "512x512",
    ),
    size,
  );
  assert.deepEqual(workflowDefaultSize({ inputs }, undefined, "512x512"), {
    width: 512,
    height: 512,
  });
  for (const token of ["0x1", "512x", "-5x600", "9007199254740993x10"])
    assert.equal(readWorkflowSize(token), null);
});
test("新增的工作台、模板、快照操作和错误具备三语", () => {
  for (const key of [
    "process",
    "bridgeMissing",
    "layoutLoad",
    "layoutFailed",
    "newLayout",
    "restoreDraft",
    "originalRun",
    "wrongPreset",
    "snapshotInput",
    "snapshotImage",
    "noSnapshot",
    "restored",
    "staleDraft",
    "restoreBusy",
    "closeRun",
    "invalidSeed",
    "manualOnly",
  ])
    for (const lang of ["zh-CN", "zh-TW", "en"])
      assert.ok(drawingText(lang, key).length);
});
