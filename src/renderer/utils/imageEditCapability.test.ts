import test from "node:test";
import assert from "node:assert/strict";
import { resolveImageEditCapability } from "./imageEditCapability.ts";
import {
  buildImageEditActionLabel,
  buildImageEditPrompt,
  buildImageEditVisibleText,
  parseLegacyImageEditText,
} from "./imageEditSession.ts";

test("resolveImageEditCapability enables AI edit when responses chat model has imageGeneration enabled", () => {
  const cap = resolveImageEditCapability({
    chatModel: {
      requestMethod: "responses",
      model: "gpt-5",
      imageGenerationEnabled: true,
    },
    drawingModels: [],
  });
  assert.equal(cap.canEditWithChatModel, true);
  assert.equal(cap.canEditWithDrawingModel, false);
  assert.equal(cap.canAiEdit, true);
  assert.equal(cap.supportsRemoveBackground, true);
  assert.equal(cap.reasonKey, null);
});

test("resolveImageEditCapability disables AI edit when chat model has imageGeneration off and no reference drawing model", () => {
  const cap = resolveImageEditCapability({
    chatModel: {
      requestMethod: "responses",
      model: "gpt-5",
      imageGenerationEnabled: false,
    },
    drawingModels: [
      {
        supportsReference: false,
        supportsBackground: false,
        supportsTransparent: false,
      },
    ],
  });
  assert.equal(cap.canEditWithChatModel, false);
  assert.equal(cap.canEditWithDrawingModel, false);
  assert.equal(cap.canAiEdit, false);
  assert.equal(cap.supportsRemoveBackground, false);
  assert.equal(cap.reasonKey, "rightPanel.imageViewer.noEditCapabilityHint");
});

test("resolveImageEditCapability enables AI edit via drawing model supportsReference even if chat model cannot generate images", () => {
  const cap = resolveImageEditCapability({
    chatModel: {
      requestMethod: "anthropic",
      model: "claude-sonnet-4-5",
      imageGenerationEnabled: false,
    },
    drawingModels: [
      {
        supportsReference: true,
        supportsBackground: true,
        supportsTransparent: false,
      },
    ],
  });
  assert.equal(cap.canEditWithChatModel, false);
  assert.equal(cap.canEditWithDrawingModel, true);
  assert.equal(cap.canAiEdit, true);
  assert.equal(cap.supportsRemoveBackground, true);
  assert.equal(cap.supports8K, false);
  assert.equal(cap.reasonKey, null);
});

test("resolveImageEditCapability exposes supports8K when an enabled drawing model supports 8K", () => {
  const cap = resolveImageEditCapability({
    chatModel: null,
    drawingModels: [
      {
        supportsReference: true,
        supportsBackground: false,
        supportsTransparent: false,
        supports8K: true,
      },
    ],
  });
  assert.equal(cap.canAiEdit, true);
  assert.equal(cap.supports8K, true);
});

test("resolveImageEditCapability recognizes direct image-capable model IDs", () => {
  const cap = resolveImageEditCapability({
    chatModel: {
      requestMethod: "gemini",
      model: "gemini-3.1-flash-image-preview",
      imageGenerationEnabled: false,
    },
  });
  assert.equal(cap.canEditWithChatModel, true);
  assert.equal(cap.canAiEdit, true);
});

test("buildImageEditPrompt formats annotations, erase mask, comments, and quick actions", () => {
  const prompt = buildImageEditPrompt({
    removeBackground: true,
    resizeRatio: "16:9@8K",
    hasAnnotations: true,
    hasEraseMask: true,
    hasMaskAttachment: true,
    comments: [
      { id: "1", index: 1, x: 0.25, y: 0.5, text: "换成粉色樱花" },
      { id: "2", index: 2, x: 0.8, y: 0.2, text: "   " },
    ],
    instruction: "整体色调更柔和",
  });
  assert.match(prompt, /background="transparent"/);
  assert.match(prompt, /outputFormat="png"/);
  assert.match(prompt, /size="16:9@8K"/);
  assert.match(prompt, /精确蒙版 mask/);
  assert.match(prompt, /彩色手绘标注/);
  assert.match(prompt, /标记 #1（位置 25%, 50%）：换成粉色樱花/);
  assert.match(prompt, /标记 #2（位置 80%, 20%）：请结合用户上下文重点调整或重绘此标记区域/);
  assert.match(prompt, /整体色调更柔和/);
  assert.match(prompt, /imagegen-generate/);
});

test("buildImageEditPrompt supports attachForEdit without user instruction", () => {
  const prompt = buildImageEditPrompt({ attachForEdit: true });
  assert.match(prompt, /基于附带的参考图/);
  assert.match(prompt, /imagegen-generate/);
});

test("buildImageEditActionLabel produces clean user-facing chip labels", () => {
  assert.equal(
    buildImageEditActionLabel({ removeBackground: true }),
    "移除背景",
  );
  assert.equal(
    buildImageEditActionLabel({ resizeRatio: "16:9" }),
    "调整大小 16:9",
  );
  assert.equal(
    buildImageEditActionLabel({ hasEraseMask: true }),
    "擦除修复",
  );
  assert.equal(
    buildImageEditActionLabel({ hasAnnotations: true }),
    "标注修改",
  );
  assert.equal(
    buildImageEditActionLabel({
      comments: [{ id: "1", index: 1, x: 0.5, y: 0.5, text: "改亮" }],
    }),
    "区域评论",
  );
  assert.equal(
    buildImageEditActionLabel({
      comments: [
        { id: "1", index: 1, x: 0.2, y: 0.2, text: "a" },
        { id: "2", index: 2, x: 0.8, y: 0.8, text: "b" },
      ],
    }),
    "区域评论 (2)",
  );
  assert.equal(
    buildImageEditActionLabel({ hasEraseMask: true, hasAnnotations: true }),
    "擦除修复 · 标注修改",
  );
  assert.equal(
    buildImageEditActionLabel({ attachForEdit: true }),
    "图像编辑",
  );
});

test("buildImageEditVisibleText and parseLegacyImageEditText hide internal directives", () => {
  assert.equal(
    buildImageEditVisibleText({
      comments: [{ id: "1", index: 1, x: 0.31, y: 0.36, text: "大一点喜庆一点" }],
    }),
    "大一点喜庆一点",
  );
  assert.equal(buildImageEditVisibleText({ removeBackground: true }), "");

  const legacyRemoveBg = parseLegacyImageEditText(
    buildImageEditPrompt({ removeBackground: true }),
  );
  assert.deepEqual(legacyRemoveBg, {
    label: "移除背景",
    visibleText: "",
  });

  const legacyAnnotateComment = parseLegacyImageEditText(
    buildImageEditPrompt({
      hasAnnotations: true,
      comments: [{ id: "1", index: 1, x: 0.31, y: 0.36, text: "大一点喜庆一点" }],
    }),
  );
  assert.deepEqual(legacyAnnotateComment, {
    label: "标注修改 · 区域评论",
    visibleText: "大一点喜庆一点",
  });

  assert.equal(parseLegacyImageEditText("普通用户消息"), null);
});
