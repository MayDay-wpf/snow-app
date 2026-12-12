import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import * as esbuild from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
  classifyMediaKindFromPath,
  getMediaMimeTypeFromPath,
  parseNativeToolEventsSnapshot,
  parseNativeToolSnapshotFromContentBlocksJson,
  type NativeToolActivity,
  type NativeToolCitation,
} from "./nativeTools.ts";
import {
  buildNativeToolActivityGroupViewModel,
  isSafeHttpUrl,
  isSafeImageSrc,
} from "../renderer/components/mainContent/chatMessages/components/nativeToolActivityModel.ts";

const require = createRequire(import.meta.url);

type BundledModules = {
  I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
  NativeToolActivityGroup: React.ComponentType<{
    activities?: readonly NativeToolActivity[];
    citations?: readonly NativeToolCitation[];
    isStreaming?: boolean;
    messageStatus?: "sending" | "sent" | "incomplete" | "error";
    defaultOpen?: boolean;
  }>;
  buildConversationMessages: (...args: any[]) => any[];
  resolveResponseDisposition: (input: any) => any;
  buildMinimalRows: (input: any) => any[];
  MinimalRowContent: React.ComponentType<any>;
  fileTagUtils: typeof import("../renderer/components/mainContent/chatInput/fileTagUtils");
  configThinking: typeof import("../renderer/components/mainContent/chatInput/configThinking");
  apiSettingsUtils: typeof import("../renderer/components/sidebar/apiSettings/apiSettingsUtils");
  autoSendOptions: typeof import("../renderer/components/mainContent/chatInput/autoSendOptions");
};

let tmpDir = "";
let mods: BundledModules;
let prevNode: unknown;
let hadNode = false;
let prevDocument: unknown;
let hadDocument = false;
let prevWindow: unknown;
let hadWindow = false;
let prevMatchMedia: unknown;
let hadMatchMedia = false;

before(async () => {
  hadNode = "Node" in globalThis;
  prevNode = (globalThis as Record<string, unknown>).Node;
  hadDocument = "document" in globalThis;
  prevDocument = (globalThis as Record<string, unknown>).document;
  hadWindow = "window" in globalThis;
  prevWindow = (globalThis as Record<string, unknown>).window;
  hadMatchMedia = "matchMedia" in globalThis;
  prevMatchMedia = (globalThis as Record<string, unknown>).matchMedia;

  if (!hadNode) {
    (globalThis as Record<string, unknown>).Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
  }

  const makeStubEl = () => ({
    setAttribute: () => {},
    appendChild: () => {},
    insertBefore: () => {},
    removeChild: () => {},
    remove: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    nextSibling: null,
    parentNode: null,
    style: {},
    sheet: { insertRule: () => {}, cssRules: [] },
  });
  if (!hadDocument) {
    (globalThis as Record<string, unknown>).document = {
      documentElement: { getAttribute: () => "light", setAttribute: () => {} },
      head: makeStubEl(),
      body: makeStubEl(),
      createElement: makeStubEl,
      createTextNode: () => ({}),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  }
  if (!hadMatchMedia) {
    (globalThis as Record<string, unknown>).matchMedia = () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  }
  if (!hadWindow) {
    (globalThis as Record<string, unknown>).window = {
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { language: "en" },
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    };
  }

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "snow-native-tools-adv-"));
  const entryPath = path.join(tmpDir, "entry.ts");
  const outPath = path.join(tmpDir, "bundle.cjs");
  const repoRoot = process.cwd();
  const abs = (rel: string) => path.resolve(repoRoot, rel).replace(/\\/g, "/");

  fs.writeFileSync(
    entryPath,
    `
export { I18nProvider } from "${abs("src/renderer/i18n/I18nProvider.tsx")}";
export { NativeToolActivityGroup } from "${abs("src/renderer/components/mainContent/chatMessages/components/NativeToolActivityGroup.tsx")}";
export { buildConversationMessages } from "${abs("src/renderer/components/mainContent/chatMessages/utils/conversationHelpers.ts")}";
export { resolveResponseDisposition } from "${abs("src/renderer/components/mainContent/chatMessages/utils/responseDisposition.ts")}";
export { buildMinimalRows } from "${abs("src/renderer/components/mainContent/chatMessages/minimal/buildMinimalRows.ts")}";
export { MinimalRowContent } from "${abs("src/renderer/components/mainContent/chatMessages/minimal/MinimalRowContent.tsx")}";
export * as fileTagUtils from "${abs("src/renderer/components/mainContent/chatInput/fileTagUtils.ts")}";
export * as configThinking from "${abs("src/renderer/components/mainContent/chatInput/configThinking.ts")}";
export * as apiSettingsUtils from "${abs("src/renderer/components/sidebar/apiSettings/apiSettingsUtils.ts")}";
export * as autoSendOptions from "${abs("src/renderer/components/mainContent/chatInput/autoSendOptions.ts")}";
`,
    "utf8",
  );

  const externalPkgs = [
    "react",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
    "react-dom",
    "react-dom/client",
    "react-dom/server",
    "lucide-react",
  ];

  await esbuild.build({
    entryPoints: [entryPath],
    outfile: outPath,
    bundle: true,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    plugins: [
      {
        name: "node-test-stubs-and-externals",
        setup(build) {
          build.onResolve({ filter: /\?raw$/ }, (args) => ({
            path: args.path,
            namespace: "stub-raw",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub-raw" }, () => ({
            contents: 'export default ""',
            loader: "js",
          }));
          build.onResolve({ filter: /\?worker$/ }, (args) => ({
            path: args.path,
            namespace: "stub-worker",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub-worker" }, () => ({
            contents: "export default class StubWorker {}",
            loader: "js",
          }));
          build.onLoad({ filter: /\.css$/ }, () => ({
            contents: "",
            loader: "js",
          }));
          for (const pkg of externalPkgs) {
            const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
              path: require.resolve(pkg),
              external: true,
            }));
          }
        },
      },
    ],
  });

  mods = require(outPath) as BundledModules;
});

after(() => {
  if (!hadNode) delete (globalThis as Record<string, unknown>).Node;
  else (globalThis as Record<string, unknown>).Node = prevNode;
  if (!hadDocument) delete (globalThis as Record<string, unknown>).document;
  else (globalThis as Record<string, unknown>).document = prevDocument;
  if (!hadWindow) delete (globalThis as Record<string, unknown>).window;
  else (globalThis as Record<string, unknown>).window = prevWindow;
  if (!hadMatchMedia) delete (globalThis as Record<string, unknown>).matchMedia;
  else (globalThis as Record<string, unknown>).matchMedia = prevMatchMedia;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("malformed snapshots, mixed Anthropic contentBlocksJson, and terminal settlement", () => {
  for (const malformed of [
    "",
    "  ",
    "{corrupted",
    "[]",
    "null",
    '"text"',
    '{"activities":"bad","citations":42}',
  ]) {
    assert.equal(parseNativeToolEventsSnapshot(malformed), null);
    assert.equal(parseNativeToolSnapshotFromContentBlocksJson(malformed), null);
  }

  const mixedBlocks = JSON.stringify([
    { type: "thinking", thinking: "pondering" },
    { type: "text", text: "Answer" },
    { type: "tool_use", id: "toolu_1", name: "bash-exec", input: { command: "ls" } },
    {
      type: SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
      provider: "anthropic",
      activities: [
        {
          id: "srvtoolu_1",
          kind: "web_search",
          rawType: "server_tool_use",
          provider: "anthropic",
          status: "in_progress",
          query: "adversarial probe",
        },
      ],
      citations: [
        {
          id: "cit-1",
          kind: "web_search_result_location",
          url: "https://docs.anthropic.com",
          title: "Anthropic Docs",
        },
      ],
    },
  ]);

  const baseRecord = {
    id: "m1",
    role: "assistant",
    origin: "unknown",
    content: "Answer",
    thinking: "pondering",
    thinkingDurationMs: 0,
    thinkingTokenCount: 0,
    status: "completed",
    model: "claude-sonnet-4-5",
    responseId: "resp_1",
    checkpointId: "",
    contentBlocksJson: mixedBlocks,
    toolCallsJson: "[]",
    toolCorrectionsJson: "{}",
    inputTokens: 10,
    outputTokens: 20,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    retryAttempts: 0,
    retryError: "",
    createdAt: "10:00",
  };

  assert.equal(
    mods.buildConversationMessages([{ ...baseRecord, status: "error", failureReason: "500" }])[0]
      .nativeToolActivities[0].status,
    "failed",
  );
  assert.equal(
    mods.buildConversationMessages([{ ...baseRecord, status: "incomplete" }])[0]
      .nativeToolActivities[0].status,
    "incomplete",
  );
  assert.equal(
    mods.buildConversationMessages([{ ...baseRecord, status: "completed" }])[0]
      .nativeToolActivities[0].status,
    "incomplete",
  );

  // Duplicate activity IDs in a snapshot must upsert/deduplicate by id (SPEC 2.1)
  const dedupedSnapshot = parseNativeToolEventsSnapshot(
    JSON.stringify({
      activities: [
        {
          id: "ws-dup",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "responses",
          status: "in_progress",
          query: "first",
        },
        {
          id: "ws-dup",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "responses",
          status: "completed",
          query: "first",
        },
      ],
      citations: [],
    }),
  );
  assert.equal(dedupedSnapshot?.activities.length, 1);
  assert.equal(dedupedSnapshot?.activities[0].status, "completed");
});

test("URL and image XSS sanitization blocks javascript:, data:text/html, and SVG payloads", () => {
  for (const badUrl of [
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "  java\tscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.example/xss",
  ]) {
    assert.equal(isSafeHttpUrl(badUrl), false);
    assert.equal(isSafeImageSrc(badUrl), false);
  }

  assert.equal(isSafeImageSrc("data:image/svg+xml,<svg onload=alert(1)>"), false);
  assert.equal(isSafeImageSrc("data:image/svg,<svg onload=alert(1)>"), false);
  assert.equal(isSafeImageSrc("data:image/png;base64,AAAA"), true);
  assert.equal(isSafeImageSrc("https://cdn.example.com/img.png"), true);

  const vm = buildNativeToolActivityGroupViewModel({
    activities: [
      {
        id: "img-mixed",
        kind: "image_generation",
        rawType: "image_generation_call",
        provider: "responses",
        status: "completed",
        outputs: [
          {
            type: "image",
            dataUrl: "javascript:alert(1)",
            url: "https://cdn.example.com/safe.png",
            filename: "safe.png",
          },
        ],
      },
    ],
  });
  assert.deepEqual(vm.activities[0].imageOutputs, [
    { src: "https://cdn.example.com/safe.png", alt: "safe.png" },
  ]);

  const html = renderToStaticMarkup(
    React.createElement(
      mods.I18nProvider,
      null,
      React.createElement(mods.NativeToolActivityGroup, {
        activities: [
          {
            id: "ws-bad",
            kind: "web_search",
            rawType: "web_search_call",
            provider: "responses",
            status: "completed",
            targetUrl: "javascript:alert(1)",
            sources: [
              { url: "javascript:alert(1)", title: "Bad" },
              { url: "data:text/html,<script>alert(1)</script>", title: "Bad2" },
            ],
          },
          {
            id: "ci-bad",
            kind: "code_interpreter",
            rawType: "code_interpreter_call",
            provider: "responses",
            status: "completed",
            outputs: [
              { type: "image", dataUrl: "data:text/html,<script>alert(1)</script>" },
              { type: "image", url: "javascript:alert(1)" },
            ],
          },
        ],
        citations: [
          { id: "c-bad", kind: "url_citation", url: "javascript:alert(1)", title: "Bad Cit" },
        ],
        isStreaming: false,
        messageStatus: "sent",
      }),
    ),
  );
  assert.ok(!html.includes("javascript:alert(1)"));
  assert.ok(!html.includes("data:text/html"));
  assert.ok(!html.includes("<a "));
  assert.ok(!html.includes("<img "));
});

test("native-tool-only and citation-only visibility in minimal mode and disposition", () => {
  const citationOnlyDisp = mods.resolveResponseDisposition({
    status: "incomplete",
    content: "",
    thinking: "",
    toolCallsJson: "[]",
    nativeToolEventsJson: JSON.stringify({
      activities: [],
      citations: [{ id: "c1", kind: "url_citation", url: "https://example.com" }],
    }),
  });
  assert.equal(citationOnlyDisp.kind, "incomplete");
  assert.equal(citationOnlyDisp.variant, "native_tool_only");

  const citationOnlyMsg = {
    id: "a-cit",
    role: "assistant",
    content: "",
    timestamp: "10:05",
    status: "sent",
    nativeToolCitations: [{ id: "c1", kind: "url_citation", url: "https://example.com", title: "Example" }],
  };
  const rows = mods.buildMinimalRows({
    messages: [citationOnlyMsg],
    runs: new Map(),
    hidden: new Set(),
    tailHost: null,
    renderKeyOf: (id: string) => id,
    lastAssistantMessage: citationOnlyMsg,
    lastAssistantMessageId: citationOnlyMsg.id,
    isStreaming: false,
    pendingToolAuthorizations: [],
    forkDividerIndex: -1,
    authorizationHostKey: null,
    isRowExpanded: (_k: string, fallback: boolean) => fallback,
    interactedRowKeys: new Set(),
  });
  assert.equal(rows[0].kind, "native-tools");
  assert.equal(rows[0].groupStart, true);
});

test("media path classification handles # and ? in local filenames consistently with Rust", () => {
  assert.equal(classifyMediaKindFromPath("/Users/alice/clip #1.mp3"), "audio");
  assert.equal(getMediaMimeTypeFromPath("/Users/alice/clip #1.mp3"), "audio/mpeg");
  assert.equal(classifyMediaKindFromPath("C:\\Videos\\take #2.mp4"), "video");
  assert.equal(classifyMediaKindFromPath("https://cdn.example.com/video.webm?token=1#t=5"), "video");

  const segs = mods.fileTagUtils.parseContentSegments("@@media:/Users/alice/clip #1.mp3@@");
  assert.equal(segs[0]?.type, "media");
  if (segs[0]?.type === "media") {
    assert.equal(segs[0].tag.kind, "audio");
    assert.equal(segs[0].tag.mimeType, "audio/mpeg");
  }
});

test("fileTagUtils @@media: spaces, special chars, summarizeContentAsPlainText, and DOM round-trip", () => {
  const unescapeHtml = (s: string) =>
    s
      .replace(/&quot;/g, '"')
      .replace(/&gt;/g, ">")
      .replace(/&lt;/g, "<")
      .replace(/&amp;/g, "&");
  const toCamel = (attr: string) =>
    attr.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
  const parseHtmlToDom = (html: string) => {
    const cleanHtml = html.replace(/<svg\b[\s\S]*?<\/svg>/gi, "");
    const root: any = { nodeType: 1, tagName: "DIV", dataset: {}, childNodes: [] };
    const stack = [root];
    const tokenRe = /(<\/?[^>]+>)|([^<]+)/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(cleanHtml)) !== null) {
      const parent = stack[stack.length - 1];
      if (m[2] !== undefined) {
        parent.childNodes.push({ nodeType: 3, textContent: unescapeHtml(m[2]), childNodes: [] });
        continue;
      }
      const tag = m[1];
      if (tag.startsWith("</")) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const selfClosing = tag.endsWith("/>") || /^<(?:br|path|circle|line|rect|polygon|polyline)\b/i.test(tag);
      const nameMatch = tag.match(/^<([a-z0-9-]+)/i);
      const tagName = (nameMatch ? nameMatch[1] : "SPAN").toUpperCase();
      const dataset: Record<string, string> = {};
      const attrRe = /([a-z0-9-]+)="([^"]*)"/gi;
      let am: RegExpExecArray | null;
      while ((am = attrRe.exec(tag)) !== null) {
        if (am[1].toLowerCase().startsWith("data-")) {
          dataset[toCamel(am[1].toLowerCase())] = unescapeHtml(am[2]);
        }
      }
      const el = { nodeType: 1, tagName, dataset, childNodes: [] };
      parent.childNodes.push(el);
      if (!selfClosing) stack.push(el);
    }
    return root;
  };

  const input =
    'Play @@media:C:\\Users\\Alice Smith\\My Videos\\clip (1) & "test" <v1>.mp4@@\nListen @@media:data:audio/wav;base64,UklGRg==@@';
  const segs = mods.fileTagUtils.parseContentSegments(input);
  const html = mods.fileTagUtils.buildSegmentsHtml(segs);
  const dom = parseHtmlToDom(html);
  assert.equal(mods.fileTagUtils.readEditableContent(dom), input);
  assert.equal(
    mods.fileTagUtils.summarizeContentAsPlainText(input),
    'Play [clip (1) & "test" <v1>.mp4] Listen [audio.wav]',
  );
});

test("profile switch clears stale native tools keys in apiSettingsUtils payload", () => {
  const form = mods.apiSettingsUtils.apiConfigToForm({
    profileName: "p1",
    displayName: "P1",
    baseUrl: "https://api.openai.com/v1",
    baseUrlMode: "auto",
    apiKey: "sk-1",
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
        responsesNativeTools: { webSearch: "live", codeInterpreter: true },
      },
    }),
    source: "manual",
  } as never);

  form.requestMethod = "anthropic";
  form.anthropicWebSearch = true;
  const payload = mods.apiSettingsUtils.toApiConfigPayload(form, true, 1, "manual");
  const snowcfg = JSON.parse(payload.configJson).snowcfg;
  // Must explicitly write null so SQLite deep-merge clears old responsesNativeTools
  assert.equal(snowcfg.responsesNativeTools, null);
  assert.equal(snowcfg.anthropicWebSearch, true);
});
