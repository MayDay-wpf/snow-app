/** 直接加载桌面解析器，核对 Rust 回执标识、分类优先级及三语提示。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { en } from "../src/renderer/i18n/lang/en.ts";
import { zhCN } from "../src/renderer/i18n/lang/zh-CN.ts";
import { zhTW } from "../src/renderer/i18n/lang/zh-TW.ts";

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
const {
  classifyImageGenError,
  imageGenFailureText,
  imageGenErrorTitleKey,
  parseImageGenResult,
} =
  await import("../src/renderer/components/mainContent/chatMessages/toolCalls/imagegenUtils.ts");
hooks.deregister();

const native = new URL("../native/crates/snow-mcp/src/", import.meta.url);
const sources = ["comfyui/client.rs", "servers/imagegen/comfy_receipt.rs"]
  .map((file) => readFileSync(new URL(file, native), "utf8"))
  .join("\n");
const parse = (fields) =>
  parseImageGenResult(JSON.stringify({ provider: "comfyui", ...fields }));
for (const [name, kind] of Object.entries({
  CONNECTION_FAILED: "comfyConnection",
  REQUEST_TIMEOUT: "comfyRequestTimeout",
  LOST: "comfyLost",
  HISTORY: "comfyHistory",
  TIMEOUT: "comfyTimeout",
  DOWNLOAD: "comfyDownload",
})) {
  const marker = sources.match(
    new RegExp(`const ${name}: &str = "(\\[ComfyUI\\] [^"]+)";`),
  )?.[1];
  assert.ok(marker, name);
  const error = `${marker}. 1 missing output(s). Do not resubmit the batch.`;
  const result = parse({
    status: "failed",
    isError: true,
    errorCode: "generation_failed",
    error,
  });
  assert.equal(result.type, "error");
  assert.equal(classifyImageGenError(result.message).kind, kind);
  assert.equal(classifyImageGenError(marker).kind, kind);
  assert.deepEqual(classifyImageGenError(`${marker}. private: 401 timeout`), {
    kind,
    detail: "",
  });
  for (const lang of [en, zhCN, zhTW]) {
    assert.match(lang[imageGenErrorTitleKey(kind)], /ComfyUI/);
    assert.equal(
      imageGenFailureText(error, (key) => lang[key]),
      `${lang[imageGenErrorTitleKey(kind)]} · ${lang[`rightPanel.aiDrawing.errorHint.${kind}`]}`,
    );
    assert.ok(lang[`rightPanel.aiDrawing.errorHint.${kind}`]?.trim(), kind);
  }
}

for (const [message, kind] of [
  ["HTTP request timed out", "timeout"],
  ["ComfyUI generation timed out", "timeout"],
  ["Connection failed", "network"],
  ["History unavailable", "fallback"],
  ["Cloud upstream: [ComfyUI] Task lost", "fallback"],
  ["/view download failed: 503", "server"],
  ["Invalid API key", "auth"],
]) {
  assert.deepEqual(classifyImageGenError(message), { kind, detail: message });
}
const content = [
  { type: "image", path: "image/example.png", mimeType: "image/png" },
];
for (const status of ["completed", "cancelled"]) {
  const result = parse({
    status,
    content,
    partial: true,
    missingOutputs: [{ reason: "[ComfyUI] Task lost" }],
  });
  assert.equal(result.type, "success");
  assert.equal(result.images[0].path, content[0].path);
}
assert.equal(parse({ status: "cancelled" }).message, "cancelled");
console.log(
  "ComfyUI errors: 6 native markers, 36 translations, generic errors and partial/cancel OK",
);
