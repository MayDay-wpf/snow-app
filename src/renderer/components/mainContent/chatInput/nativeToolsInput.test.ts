import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve as pathResolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const STUB_EXPORTS: Record<string, string> = {
  i18n: `export const getActiveLocale = () => "en";`,
  fileIconHtml: `
    export const getFileTypeIconHtml = (name) => '<svg data-icon="' + name + '"></svg>';
    export const getCommitIconHtml = () => "<svg></svg>";
    export const getChangeIconHtml = () => "<svg></svg>";
  `,
  skillIcons: `export const getSkillIconHtml = () => "<svg></svg>";`,
  pluginChipIcon: `export const getPluginChipIconHtml = () => "<svg></svg>";`,
  pluginStore: `export const pluginStore = { getById: () => undefined };`,
  pluginMentions: `
    export const encodePluginTag = (tag) => "@@plugin:" + JSON.stringify(tag) + "@@";
    export const pluginMentionTitle = (name) => name;
  `,
  thinkingIcons: `
    const Icon = () => null;
    export const ThinkingHighIcon = Icon;
    export const ThinkingLowIcon = Icon;
    export const ThinkingMaxIcon = Icon;
    export const ThinkingMediumIcon = Icon;
    export const ThinkingMinimalIcon = Icon;
    export const ThinkingNoneIcon = Icon;
    export const ThinkingXHighIcon = Icon;
  `,
};

const matchStub = (specifier: string): string | null => {
  if (specifier.endsWith("/i18n") || specifier.endsWith("/i18n/index.ts")) {
    return "i18n";
  }
  if (specifier.endsWith("/fileIconHtml")) return "fileIconHtml";
  if (specifier.endsWith("/skillIcons")) return "skillIcons";
  if (specifier.endsWith("/pluginChipIcon")) return "pluginChipIcon";
  if (specifier.endsWith("/pluginStore")) return "pluginStore";
  if (specifier.endsWith("/pluginMentions")) return "pluginMentions";
  if (specifier.endsWith("/thinkingIcons")) return "thinkingIcons";
  return null;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stubKey = matchStub(specifier);
    if (stubKey) {
      return { url: `snow-stub:${stubKey}`, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:")
    ) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      const base = pathResolve(parentDir, specifier);
      const candidates = [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        pathResolve(base, "index.ts"),
        pathResolve(base, "index.tsx"),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return {
            url: pathToFileURL(candidate).href,
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("snow-stub:")) {
      const key = url.slice("snow-stub:".length);
      return {
        format: "module",
        source: STUB_EXPORTS[key] ?? "export {};",
        shortCircuit: true,
      };
    }
    if (url.startsWith("file:") && (url.endsWith(".ts") || url.endsWith(".tsx"))) {
      const filePath = fileURLToPath(url);
      const raw = readFileSync(filePath, "utf8");
      const transpiled = ts.transpileModule(raw, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          importsNotUsedAsValues: ts.ImportsNotUsedAsValues.Remove,
          verbatimModuleSyntax: false,
        },
      });
      return {
        format: "module",
        source: transpiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const apiSettingsUtils = await import(
  "../../sidebar/apiSettings/apiSettingsUtils.ts"
);
const autoSendOptions = await import("./autoSendOptions.ts");
const configThinking = await import("./configThinking.ts");
const fileTagUtils = await import("./fileTagUtils.ts");

test("apiSettingsUtils serializes and deserializes responsesNativeTools and anthropicWebSearch", () => {
  const empty = apiSettingsUtils.emptyApiConfigForm(1, true);
  assert.equal(empty.responsesWebSearch, "off");
  assert.equal(empty.responsesCodeInterpreter, false);
  assert.equal(empty.responsesImageGeneration, false);
  assert.equal(empty.responsesFileSearchEnabled, false);
  assert.equal(empty.responsesVectorStoreIdsText, "");
  assert.equal(empty.responsesVideoRead, false);
  assert.equal(empty.anthropicWebSearch, false);
  assert.equal(empty.googleSearch, false);

  const responsesRecord = {
    profileName: "openai-resp",
    displayName: "OpenAI Responses",
    baseUrl: "https://api.openai.com/v1",
    baseUrlMode: "auto",
    apiKey: "sk-test",
    requestMethod: "responses",
    advancedModel: "gpt-5",
    basicModel: "gpt-5-mini",
    isActive: true,
    supportsVision: true,
    visionBaseUrl: "",
    visionApiKey: "",
    visionRequestMethod: "responses",
    visionModel: "",
    maxContextTokens: 200000,
    maxTokens: 16384,
    streamIdleTimeoutSec: 60,
    enableAutoCompress: true,
    autoCompressThreshold: 120000,
    maxRetries: 5,
    retryBaseDelayMs: 1000,
    partialRetryMaxChars: 1000,
    systemPromptIdsJson: "",
    customHeaderSchemeId: "",
    configJson: JSON.stringify({
      snowcfg: {
        responsesNativeTools: {
          webSearch: "cached",
          codeInterpreter: true,
          imageGeneration: true,
          fileSearch: {
            enabled: true,
            vectorStoreIds: ["vs_123", "vs_456"],
            maxNumResults: 8,
          },
          videoRead: true,
        },
      },
    }),
    source: "manual",
  };

  const form = apiSettingsUtils.apiConfigToForm(responsesRecord as never);
  assert.equal(form.responsesWebSearch, "cached");
  assert.equal(form.responsesCodeInterpreter, true);
  assert.equal(form.responsesImageGeneration, true);
  assert.equal(form.responsesFileSearchEnabled, true);
  assert.equal(form.responsesVectorStoreIdsText, "vs_123, vs_456");
  assert.equal(form.responsesVideoRead, true);

  form.responsesWebSearch = "live";
  form.responsesCodeInterpreter = false;
  form.responsesVectorStoreIdsText = "vs_123\nvs_789, vs_123";
  const payload = apiSettingsUtils.toApiConfigPayload(form, true, 1, "manual");
  const savedSnowcfg = JSON.parse(payload.configJson).snowcfg;
  assert.deepEqual(savedSnowcfg.responsesNativeTools, {
    webSearch: "live",
    codeInterpreter: false,
    imageGeneration: true,
    fileSearch: {
      enabled: true,
      vectorStoreIds: ["vs_123", "vs_789"],
      maxNumResults: 8,
    },
    videoRead: true,
  });

  const anthropicForm = {
    ...apiSettingsUtils.emptyApiConfigForm(2, false),
    requestMethod: "anthropic",
    anthropicWebSearch: true,
  };
  const anthropicPayload = apiSettingsUtils.toApiConfigPayload(
    anthropicForm,
    false,
    2,
    "manual",
  );
  const anthropicSnowcfg = JSON.parse(anthropicPayload.configJson).snowcfg;
  assert.equal(anthropicSnowcfg.anthropicWebSearch, true);
  assert.equal(anthropicSnowcfg.responsesNativeTools, null);

  // Switching away from anthropic clears anthropicWebSearch with explicit null
  const geminiForm = {
    ...anthropicForm,
    requestMethod: "gemini",
    googleSearch: true,
  };
  geminiForm.configJson = anthropicPayload.configJson;
  const geminiPayload = apiSettingsUtils.toApiConfigPayload(
    geminiForm,
    false,
    2,
    "manual",
  );
  const geminiSnowcfg = JSON.parse(geminiPayload.configJson).snowcfg;
  assert.equal(geminiSnowcfg.anthropicWebSearch, null);
  assert.equal(geminiSnowcfg.responsesNativeTools, null);
  assert.equal(geminiSnowcfg.googleSearch, true);
});

test("resolveAutoSendOptions omits or preserves responsesNativeToolsJson cleanly", () => {
  const apiConfigs = [
    {
      profileName: "resp",
      advancedModel: "gpt-5",
      requestMethod: "responses",
      isActive: true,
      configJson: JSON.stringify({ snowcfg: { responsesFastMode: "fast" } }),
    },
  ];

  const defaultOpts = autoSendOptions.resolveAutoSendOptions({
    apiConfigs,
    selectedModel: "gpt-5",
    selectedApiProfile: "resp",
  });
  assert.equal("responsesNativeToolsJson" in defaultOpts, false);

  const blankOpts = autoSendOptions.resolveAutoSendOptions({
    autoSendOverride: { responsesNativeToolsJson: "   " } as never,
    apiConfigs,
    selectedModel: "gpt-5",
    selectedApiProfile: "resp",
  });
  assert.equal("responsesNativeToolsJson" in blankOpts, false);

  const explicitJson = JSON.stringify({ webSearch: "live" });
  const overrideOpts = autoSendOptions.resolveAutoSendOptions({
    autoSendOverride: { responsesNativeToolsJson: explicitJson } as never,
    apiConfigs,
    selectedModel: "gpt-5",
    selectedApiProfile: "resp",
  });
  assert.equal(overrideOpts.responsesNativeToolsJson, explicitJson);
});

test("fileTagUtils parses, summarizes, and builds HTML for @@media tags", () => {
  const inlineVideoTag = fileTagUtils.encodeMediaTag({
    kind: "video",
    name: "clip.mp4",
    source: "data:video/mp4;base64,AAAA",
  });
  assert.equal(inlineVideoTag, "@@media:data:video/mp4;base64,AAAA@@");

  const hash = "a".repeat(64);
  const content = `Watch ${inlineVideoTag} and listen @@media:upload/2026-12-12/${hash}.mp3@@`;
  assert.equal(fileTagUtils.hasMediaContent(content), true);
  assert.equal(fileTagUtils.hasMediaContent("plain text @@file:foo.ts@@"), false);

  const segments = fileTagUtils.parseContentSegments(content);
  assert.equal(segments.length, 4);
  assert.deepEqual(segments[1], {
    type: "media",
    tag: {
      kind: "video",
      name: "video.mp4",
      source: "data:video/mp4;base64,AAAA",
      mimeType: "video/mp4",
      index: 1,
    },
  });
  assert.deepEqual(segments[3], {
    type: "media",
    tag: {
      kind: "audio",
      name: "audio.mp3",
      source: `upload/2026-12-12/${hash}.mp3`,
      mimeType: "audio/mpeg",
      index: 2,
    },
  });

  const absSegments = fileTagUtils.parseContentSegments(
    "@@media:/tmp/demo-recording.mov@@",
  );
  assert.equal(absSegments[0]?.type, "media");
  if (absSegments[0]?.type === "media") {
    assert.equal(absSegments[0].tag.kind, "video");
    assert.equal(absSegments[0].tag.name, "demo-recording.mov");
    assert.equal(
      fileTagUtils.getChipDisplayLabel(absSegments[0]),
      "demo-recording.mov #1",
    );
  }

  assert.equal(
    fileTagUtils.summarizeContentAsPlainText(content),
    "Watch [video.mp4] and listen [audio.mp3]",
  );

  const draftSplit = fileTagUtils.splitDraftText(content);
  assert.equal(draftSplit.chips.length, 2);
  assert.equal(draftSplit.chips[0], inlineVideoTag);

  const html = fileTagUtils.buildSegmentsHtml(segments);
  assert.ok(html.includes('class="file-chip media-chip"'));
  assert.ok(html.includes('data-media-tag="true"'));
  assert.ok(html.includes('data-media-kind="video"'));
  assert.ok(html.includes('data-media-kind="audio"'));
  assert.ok(html.includes("video.mp4 #1"));
  assert.ok(html.includes("audio.mp3 #2"));
});

test("configThinking native-tools override helpers support responses, gemini, interactions, and anthropic", () => {
  assert.equal(configThinking.normalizeRequestMethod("interactions"), "interactions");
  assert.equal(configThinking.supportsNativeWebSearchToggle("responses"), true);
  assert.equal(configThinking.supportsNativeWebSearchToggle("gemini"), true);
  assert.equal(configThinking.supportsNativeWebSearchToggle("interactions"), true);
  assert.equal(configThinking.supportsNativeWebSearchToggle("anthropic"), true);
  assert.equal(configThinking.supportsNativeWebSearchToggle("chat"), false);

  const cachedResponsesConfig = {
    configJson: JSON.stringify({
      snowcfg: { responsesNativeTools: { webSearch: "cached" } },
    }),
  } as never;

  assert.equal(
    configThinking.resolveEffectiveWebSearchEnabled(
      "responses",
      cachedResponsesConfig,
      null,
    ),
    true,
  );
  const toggledOff = configThinking.toggleQuickWebSearchOverride(
    "responses",
    cachedResponsesConfig,
    null,
  );
  assert.deepEqual(toggledOff, { webSearch: "off" });
  const toggledBackOn = configThinking.toggleQuickWebSearchOverride(
    "responses",
    cachedResponsesConfig,
    toggledOff,
  );
  assert.equal(toggledBackOn, null);

  const geminiConfig = {
    configJson: JSON.stringify({ snowcfg: { googleSearch: false } }),
  } as never;
  const geminiOn = configThinking.toggleQuickWebSearchOverride(
    "interactions",
    geminiConfig,
    null,
  );
  assert.deepEqual(geminiOn, { googleSearch: true });
  assert.equal(
    configThinking.resolveEffectiveWebSearchEnabled(
      "interactions",
      geminiConfig,
      geminiOn,
    ),
    true,
  );
  assert.equal(
    configThinking.toggleQuickWebSearchOverride("interactions", geminiConfig, geminiOn),
    null,
  );

  const anthropicConfig = {
    configJson: JSON.stringify({ snowcfg: { anthropicWebSearch: true } }),
  } as never;
  const anthropicOff = configThinking.toggleQuickWebSearchOverride(
    "anthropic",
    anthropicConfig,
    null,
  );
  assert.deepEqual(anthropicOff, { anthropicWebSearch: false });
  assert.equal(
    configThinking.toggleQuickWebSearchOverride(
      "anthropic",
      anthropicConfig,
      anthropicOff,
    ),
    null,
  );
});
