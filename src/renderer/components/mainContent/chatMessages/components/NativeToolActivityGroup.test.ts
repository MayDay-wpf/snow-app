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
  stripOpenAiInternalCitations,
  type NativeToolActivity,
  type NativeToolCitation,
} from "../../../../../shared/nativeTools.ts";
import {
  buildNativeToolActivityGroupViewModel,
  formatBoundedJson,
  isSafeHttpUrl,
  isSafeImageSrc,
  normalizeNativeToolActivities,
} from "./nativeToolActivityModel.ts";

const require = createRequire(import.meta.url);

type BundledModules = {
  I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
  NativeToolActivityGroup: React.ComponentType<{
    activities?: readonly NativeToolActivity[];
    citations?: readonly NativeToolCitation[];
    isStreaming?: boolean;
    messageStatus?: "sending" | "sent" | "incomplete" | "error";
    defaultOpen?: boolean;
    fallbackMediaSource?: string;
  }>;
  applyStreamChunkToMessage: (...args: any[]) => any;
  mergeStreamChunks: (...args: any[]) => any;
  reconcileNativeToolEventsOnMessage: (...args: any[]) => any;
  settleInterruptedMessage: (...args: any[]) => any[];
  settleInterruptedMessages: (...args: any[]) => any[];
  buildConversationMessages: (...args: any[]) => any[];
  resolveResponseDisposition: (input: any) => any;
  buildMinimalRows: (input: any) => any[];
  MinimalRowContent: React.ComponentType<any>;
};

let tmpDir = "";
let mods: BundledModules & {
  AiResponse: React.ComponentType<any>;
};
let prevDocument: unknown;
let hadDocument = false;
let prevWindow: unknown;
let hadWindow = false;
let prevMatchMedia: unknown;
let hadMatchMedia = false;

before(async () => {
  hadDocument = "document" in globalThis;
  prevDocument = (globalThis as Record<string, unknown>).document;
  hadWindow = "window" in globalThis;
  prevWindow = (globalThis as Record<string, unknown>).window;
  hadMatchMedia = "matchMedia" in globalThis;
  prevMatchMedia = (globalThis as Record<string, unknown>).matchMedia;
  if (!hadDocument) {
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
    (globalThis as Record<string, unknown>).document = {
      documentElement: {
        getAttribute: () => "light",
        setAttribute: () => {},
      },
      head: makeStubEl(),
      body: makeStubEl(),
      createElement: makeStubEl,
      createTextNode: () => ({}),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  }
  if (!hadWindow) {
    (globalThis as Record<string, unknown>).window = {
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { language: "en" },
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    };
  }
  if (!hadMatchMedia) {
    (globalThis as Record<string, unknown>).matchMedia = () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  }
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "snow-native-tools-test-"));
  const entryPath = path.join(tmpDir, "entry.ts");
  const outPath = path.join(tmpDir, "bundle.cjs");

  const repoRoot = process.cwd();
  const abs = (rel: string) =>
    path.resolve(repoRoot, rel).replace(/\\/g, "/");

  fs.writeFileSync(
    entryPath,
    `
export { I18nProvider } from "${abs("src/renderer/i18n/I18nProvider.tsx")}";
export { NativeToolActivityGroup } from "${abs("src/renderer/components/mainContent/chatMessages/components/NativeToolActivityGroup.tsx")}";
export { applyStreamChunkToMessage, mergeStreamChunks, reconcileNativeToolEventsOnMessage } from "${abs("src/renderer/components/mainContent/chatMessages/hooks/agentLoopHelpers.ts")}";
export { settleInterruptedMessage, settleInterruptedMessages } from "${abs("src/renderer/components/mainContent/chatMessages/utils/messageSettlement.ts")}";
export { buildConversationMessages } from "${abs("src/renderer/components/mainContent/chatMessages/utils/conversationHelpers.ts")}";
export { resolveResponseDisposition } from "${abs("src/renderer/components/mainContent/chatMessages/utils/responseDisposition.ts")}";
export { buildMinimalRows } from "${abs("src/renderer/components/mainContent/chatMessages/minimal/buildMinimalRows.ts")}";
export { MinimalRowContent } from "${abs("src/renderer/components/mainContent/chatMessages/minimal/MinimalRowContent.tsx")}";
export { AiResponse } from "${abs("src/renderer/components/mainContent/chatMessages/components/AiResponse.tsx")}";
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

  mods = require(outPath) as BundledModules & {
    AiResponse: React.ComponentType<any>;
  };
});

after(() => {
  if (!hadDocument) {
    delete (globalThis as Record<string, unknown>).document;
  } else {
    (globalThis as Record<string, unknown>).document = prevDocument;
  }
  if (!hadWindow) {
    delete (globalThis as Record<string, unknown>).window;
  } else {
    (globalThis as Record<string, unknown>).window = prevWindow;
  }
  if (!hadMatchMedia) {
    delete (globalThis as Record<string, unknown>).matchMedia;
  } else {
    (globalThis as Record<string, unknown>).matchMedia = prevMatchMedia;
  }
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const renderWithI18n = (element: React.ReactElement): string =>
  renderToStaticMarkup(
    React.createElement(mods.I18nProvider, null, element),
  );

test("nativeToolActivityModel normalizes stale in_progress items, URLs, images, and bounded JSON", () => {
  assert.equal(isSafeHttpUrl("https://example.com/a"), true);
  assert.equal(isSafeHttpUrl("http://localhost:3000"), true);
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false);
  assert.equal(isSafeImageSrc("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(isSafeImageSrc("data:image/svg+xml,<svg/>"), false);
  assert.equal(isSafeImageSrc("data:image/svg,<svg onload=alert(1)>"), false);

  const huge = { payload: "x".repeat(3000) };
  const bounded = formatBoundedJson(huge, 120);
  assert.ok(bounded.includes("… (truncated)"));
  assert.ok(bounded.length < 200);

  const live = normalizeNativeToolActivities(
    [
      {
        id: "a1",
        kind: "web_search",
        rawType: "web_search_call",
        provider: "responses",
        status: "in_progress",
      },
    ],
    { isStreaming: true, messageStatus: "sending" },
  );
  assert.equal(live[0].status, "in_progress");

  const settledIncomplete = normalizeNativeToolActivities(live, {
    isStreaming: false,
    messageStatus: "sent",
  });
  assert.equal(settledIncomplete[0].status, "incomplete");

  const settledFailed = normalizeNativeToolActivities(live, {
    isStreaming: false,
    messageStatus: "error",
  });
  assert.equal(settledFailed[0].status, "failed");

  const vm = buildNativeToolActivityGroupViewModel({
    activities: [
      {
        id: "ws-unsafe",
        kind: "web_search",
        rawType: "web_search_call",
        provider: "responses",
        status: "completed",
        sources: [
          { url: "javascript:alert(1)", title: "Bad" },
          { url: "https://docs.openai.com/responses", title: "OpenAI Docs" },
        ],
      },
    ],
  });
  assert.equal(vm.activities[0].sources.length, 1);
  assert.equal(vm.activities[0].sources[0].domain, "docs.openai.com");

  const imgFallbackVm = buildNativeToolActivityGroupViewModel({
    activities: [
      {
        id: "img-fallback",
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
  assert.deepEqual(imgFallbackVm.activities[0].imageOutputs, [
    { src: "https://cdn.example.com/safe.png", alt: "safe.png" },
  ]);

  const imgLibraryPathVm = buildNativeToolActivityGroupViewModel({
    activities: [
      {
        id: "img-lib",
        kind: "image_generation",
        rawType: "image_generation_call",
        provider: "responses",
        status: "completed",
        prompt: "A sunny mountain",
        outputs: [
          {
            type: "image",
            path: "image/2026-12-12/img-1.png",
            mimeType: "image/png",
            filename: "img-1.png",
          },
          {
            type: "image",
            path: "../escape.png",
          },
        ],
      },
    ],
  });
  assert.deepEqual(imgLibraryPathVm.activities[0].imageOutputs, [
    {
      src: "img-proxy://local/image%2F2026-12-12%2Fimg-1.png",
      alt: "img-1.png",
      path: "image/2026-12-12/img-1.png",
      mimeType: "image/png",
      prompt: "A sunny mountain",
    },
  ]);

  const settledOnAbort = mods.settleInterruptedMessage(
    [
      {
        id: "a-abort",
        role: "assistant",
        content: "",
        timestamp: "10:00",
        status: "sending",
        nativeToolActivities: [
          {
            id: "ws-abort",
            kind: "web_search",
            rawType: "web_search_call",
            provider: "responses",
            status: "in_progress",
          },
        ],
      },
    ],
    "a-abort",
  );
  assert.equal(settledOnAbort[0].status, "sent");
  assert.equal(settledOnAbort[0].nativeToolActivities?.[0].status, "incomplete");
});

test("NativeToolActivityGroup renders all 6 dedicated cards, mcp_list_tools, unknown fallback, and citations", () => {
  const activities: NativeToolActivity[] = [
    {
      id: "ws-search",
      kind: "web_search",
      rawType: "web_search_call",
      provider: "responses",
      status: "completed",
      action: "search",
      queries: ["openai responses api", "codex native tools"],
      sources: [
        {
          url: "https://platform.openai.com/docs/guides/tools",
          title: "OpenAI Tools Guide",
          snippet: "Built-in tools for web search and code.",
        },
      ],
    },
    {
      id: "ws-open",
      kind: "web_search",
      rawType: "web_search_call",
      provider: "responses",
      status: "completed",
      action: "open_page",
      targetUrl: "https://openai.com/news",
    },
    {
      id: "ws-find",
      kind: "web_search",
      rawType: "web_search_call",
      provider: "responses",
      status: "completed",
      action: "find_in_page",
      targetUrl: "https://openai.com/news",
      pattern: "Responses API",
    },
    {
      id: "ci-1",
      kind: "code_interpreter",
      rawType: "code_interpreter_call",
      provider: "responses",
      status: "completed",
      containerId: "cntr_123",
      code: "print(2 + 2)",
      outputs: [
        { type: "logs", text: "4" },
        { type: "text", text: "Execution finished" },
        { type: "image", dataUrl: "data:image/png;base64,AAAA" },
      ],
    },
    {
      id: "img-1",
      kind: "image_generation",
      rawType: "image_generation_call",
      provider: "responses",
      status: "completed",
      outputs: [
        {
          type: "image",
          dataUrl: "data:image/png;base64,BBBB",
          filename: "mountain.png",
        },
      ],
    },
    {
      id: "fs-1",
      kind: "file_search",
      rawType: "file_search_call",
      provider: "responses",
      status: "completed",
      queries: ["architecture spec"],
      outputs: [
        {
          type: "file",
          fileId: "file-99",
          filename: "SPEC.md",
          text: "Native tools are display-only.",
        },
      ],
    },
    {
      id: "vr-1",
      kind: "video_read",
      rawType: "video_read_call",
      provider: "responses",
      status: "completed",
      query: "Summarize key moments",
      targetUrl: "clip.mp4",
      outputs: [{ type: "text", text: "00:05 Introduces native tools." }],
    },
    {
      id: "mcp-1",
      kind: "mcp_call",
      rawType: "mcp_call",
      provider: "responses",
      status: "failed",
      serverLabel: "github",
      toolName: "get_issue",
      argumentsJson: '{"issue_number":378}',
      outputs: [{ type: "text", text: "Rate limited" }],
      error: "403 Forbidden",
    },
    {
      id: "mcp-list-1",
      kind: "mcp_list_tools",
      rawType: "mcp_list_tools",
      provider: "responses",
      status: "completed",
      serverLabel: "github",
      tools: [
        { name: "get_issue", description: "Fetch an issue" },
        { name: "list_prs" },
      ],
    },
    {
      id: "unk-1",
      kind: "unknown",
      rawType: "computer_call",
      provider: "responses",
      status: "completed",
      toolName: "click_button",
      argumentsJson: '{"x":10,"y":20}',
      rawItem: { type: "computer_call", action: { type: "click" } },
    },
  ];

  const citations: NativeToolCitation[] = [
    {
      id: "c-url",
      kind: "url_citation",
      url: "https://platform.openai.com/docs",
      title: "Platform Docs",
    },
    {
      id: "c-grounding",
      kind: "grounding_support",
      url: "https://ai.google.dev/gemini-api/docs",
      title: "Gemini Grounding",
      quote: "Grounded snippet",
    },
    {
      id: "c-anthropic",
      kind: "web_search_result_location",
      url: "https://docs.anthropic.com/en/docs",
      title: "Anthropic Search",
      quote: "Cited text",
    },
    {
      id: "c-file",
      kind: "file_citation",
      fileId: "file-99",
      filename: "SPEC.md",
      quote: "Section 2.1",
    },
    {
      id: "c-container",
      kind: "container_file_citation",
      containerId: "cntr_123",
      fileId: "cfile_1",
      filename: "chart.png",
    },
    {
      id: "c-filepath",
      kind: "file_path",
      fileId: "file-path-7",
      filename: "report.csv",
    },
    {
      id: "c-unsafe",
      kind: "url_citation",
      url: "javascript:alert(1)",
      title: "Unsafe Link",
    },
  ];

  const html = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities,
      citations,
      isStreaming: false,
      messageStatus: "sent",
    }),
  );

  // Header & non-shimmer when not streaming (9 non-image tools in .tcg + standalone image section)
  assert.ok(html.includes("Native Tools (9)"));
  assert.ok(html.includes("native-tool-activity-stack"));
  assert.ok(html.includes("native-imagegen-section"));
  assert.ok(!html.includes("native-tool-activity-title--shimmer"));
  assert.ok(html.includes("tcg native-tool-activity"));
  assert.ok(html.includes("tcn "));
  assert.ok(html.includes("tool-call-websearch"));
  assert.ok(html.includes("tool-call-imagegen-result"));
  assert.ok(html.includes("tool-call-imagegen-grid-single"));
  assert.ok(html.includes("tool-call-imagegen-thumb"));
  assert.ok(html.includes("tool-call-tool-name-icon"));
  assert.ok(html.includes("native-tool-summary-chip-icon"));
  assert.ok(html.includes("click · click_button"));

  // Web search variants & sources
  assert.ok(html.includes("openai responses api"));
  assert.ok(html.includes("OpenAI Tools Guide"));
  assert.ok(html.includes('href="https://platform.openai.com/docs/guides/tools"'));
  assert.ok(html.includes("Open Page"));
  assert.ok(html.includes("Find in Page"));
  assert.ok(html.includes("Responses API"));

  // Code interpreter
  assert.ok(html.includes("cntr_123"));
  assert.ok(html.includes("print(2 + 2)"));
  assert.ok(html.includes("Execution finished"));
  assert.ok(html.includes('src="data:image/png;base64,AAAA"'));

  // Image generation
  assert.ok(html.includes('src="data:image/png;base64,BBBB"'));
  assert.ok(html.includes('alt="mountain.png"'));

  // File search
  assert.ok(html.includes("architecture spec"));
  assert.ok(html.includes("SPEC.md"));
  assert.ok(html.includes("Native tools are display-only."));

  // Video read
  assert.ok(html.includes("Summarize key moments"));
  assert.ok(html.includes("clip.mp4"));
  assert.ok(html.includes("native-video-timeline"));
  assert.ok(html.includes("native-video-ts-badge"));
  assert.ok(html.includes("00:05"));
  assert.ok(html.includes("Introduces native tools."));

  // Hosted MCP call & list_tools
  assert.ok(html.includes("github"));
  assert.ok(html.includes("get_issue"));
  assert.ok(html.includes("403 Forbidden"));
  assert.ok(html.includes("list_prs"));
  assert.ok(html.includes("Fetch an issue"));

  // Unknown *_call fallback
  assert.ok(html.includes("computer_call"));
  assert.ok(html.includes("click_button"));

  // Citations bar
  assert.ok(html.includes("Sources &amp; Citations (7)"));
  assert.ok(html.includes("Platform Docs"));
  assert.ok(html.includes("Gemini Grounding"));
  assert.ok(html.includes("Anthropic Search"));
  assert.ok(html.includes("chart.png · cntr_123"));
  assert.ok(html.includes("report.csv"));
  assert.ok(!html.includes("javascript:alert(1)"));
});

test("NativeToolActivityGroup shimmers only while streaming and an activity is in_progress", () => {
  const runningHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "ws-live",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "gemini",
          status: "in_progress",
          query: "weather today",
        },
      ],
      isStreaming: true,
      messageStatus: "sending",
    }),
  );
  assert.ok(runningHtml.includes("native-tool-activity-title--shimmer"));
  assert.ok(runningHtml.includes("Running native tools..."));

  // Stale in_progress after stream finished settles to incomplete and does not shimmer
  const staleFinishedHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "ws-stale",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "gemini",
          status: "in_progress",
          query: "weather today",
        },
      ],
      isStreaming: false,
      messageStatus: "sent",
    }),
  );
  assert.ok(!staleFinishedHtml.includes("native-tool-activity-title--shimmer"));
  assert.ok(staleFinishedHtml.includes('data-native-tool-status="incomplete"'));
});

test("applyStreamChunkToMessage and mergeStreamChunks handle nativeToolEventsJson and retry reset", () => {
  const snap1 = JSON.stringify({
    activities: [
      {
        id: "ws-1",
        kind: "web_search",
        rawType: "web_search_call",
        provider: "responses",
        status: "in_progress",
        query: "snow app",
      },
    ],
    citations: [],
  });
  const snap2 = JSON.stringify({
    activities: [
      {
        id: "ws-1",
        kind: "web_search",
        rawType: "web_search_call",
        provider: "responses",
        status: "completed",
        query: "snow app",
      },
    ],
    citations: [
      {
        id: "cit-1",
        kind: "url_citation",
        url: "https://github.com/MayDay-wpf/snow-app",
        title: "Snow App",
      },
    ],
  });

  const merged = mods.mergeStreamChunks([
    {
      contentDelta: "",
      thinkingDelta: "",
      content: "",
      thinking: "",
      retrying: false,
      streamTokenCount: 0,
      thinkingTokenCount: 0,
      thinkingDurationMs: 0,
      elapsedMs: 10,
      ttftMs: 0,
      nativeToolEventsJson: snap1,
    },
    {
      contentDelta: "Hello ",
      thinkingDelta: "",
      content: "",
      thinking: "",
      retrying: false,
      streamTokenCount: 1,
      thinkingTokenCount: 0,
      thinkingDurationMs: 0,
      elapsedMs: 20,
      ttftMs: 20,
      nativeToolEventsJson: snap2,
    },
    {
      contentDelta: "world",
      thinkingDelta: "",
      content: "",
      thinking: "",
      retrying: false,
      streamTokenCount: 2,
      thinkingTokenCount: 0,
      thinkingDurationMs: 0,
      elapsedMs: 30,
      ttftMs: 20,
      nativeToolEventsJson: null,
    },
  ]);
  assert.equal(merged.nativeToolEventsJson, snap2);
  assert.equal(merged.contentDelta, "Hello world");

  const initialMsg = {
    id: "assistant-1",
    role: "assistant" as const,
    content: "",
    timestamp: "10:00",
    status: "sending" as const,
  };
  const updated = mods.applyStreamChunkToMessage(initialMsg, {
    contentDelta: "Hello",
    thinkingDelta: "",
    content: "",
    thinking: "",
    retrying: false,
    streamTokenCount: 1,
    thinkingTokenCount: 0,
    thinkingDurationMs: 0,
    elapsedMs: 20,
    ttftMs: 20,
    nativeToolEventsJson: snap2,
  });
  assert.equal(updated.nativeToolActivities?.length, 1);
  assert.equal(updated.nativeToolActivities[0].status, "completed");
  assert.equal(updated.nativeToolCitations?.length, 1);

  const retried = mods.applyStreamChunkToMessage(updated, {
    contentDelta: "",
    thinkingDelta: "",
    content: "",
    thinking: "",
    retrying: true,
    retryAttempt: 1,
    retryError: "timeout",
    streamTokenCount: 0,
    thinkingTokenCount: 0,
    thinkingDurationMs: 0,
    elapsedMs: 0,
    ttftMs: 0,
  });
  assert.equal(retried.nativeToolActivities, undefined);
  assert.equal(retried.nativeToolCitations, undefined);
  assert.equal(retried.isRetrying, true);

  const reconciled = mods.reconcileNativeToolEventsOnMessage(
    updated,
    JSON.stringify({
      activities: [
        {
          id: "ws-1",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "responses",
          status: "in_progress",
          query: "snow app",
        },
      ],
      citations: [],
    }),
    "sent",
  );
  assert.equal(reconciled.nativeToolActivities?.[0].status, "incomplete");
});

test("buildConversationMessages replays contentBlocksJson and settles stale in_progress items", () => {
  const blocksCompleted = JSON.stringify([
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
          query: "anthropic web search",
        },
      ],
      citations: [
        {
          id: "cit-a",
          kind: "web_search_result_location",
          url: "https://docs.anthropic.com",
          title: "Anthropic Docs",
          quote: "Search quote",
        },
      ],
    },
  ]);

  const baseRecord = {
    id: "m1",
    role: "assistant",
    origin: "unknown",
    content: "",
    thinking: "",
    thinkingDurationMs: 0,
    thinkingTokenCount: 0,
    status: "completed",
    model: "claude-sonnet-4-5",
    responseId: "resp_1",
    checkpointId: "",
    contentBlocksJson: blocksCompleted,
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

  const replayedCompleted = mods.buildConversationMessages([baseRecord]);
  assert.equal(replayedCompleted.length, 1);
  assert.equal(replayedCompleted[0].status, "sent");
  assert.equal(
    replayedCompleted[0].nativeToolActivities?.[0].status,
    "incomplete",
  );
  assert.equal(replayedCompleted[0].nativeToolCitations?.length, 1);

  const replayedError = mods.buildConversationMessages([
    { ...baseRecord, id: "m2", status: "error", failureReason: "upstream 500" },
  ]);
  assert.equal(replayedError[0].status, "error");
  assert.equal(replayedError[0].nativeToolActivities?.[0].status, "failed");
});

test("responseDisposition treats native-tool-only turns as valid payload and classifies incomplete variant", () => {
  const snapshotBlocks = JSON.stringify([
    {
      type: SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
      provider: "responses",
      activities: [
        {
          id: "img-1",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "completed",
        },
      ],
      citations: [],
    },
  ]);

  const completeNativeOnly = mods.resolveResponseDisposition({
    status: "completed",
    content: "",
    thinking: "",
    toolCallsJson: "[]",
    contentBlocksJson: snapshotBlocks,
  });
  assert.equal(completeNativeOnly.kind, "complete");

  const incompleteNativeOnly = mods.resolveResponseDisposition({
    status: "incomplete",
    content: "",
    thinking: "",
    toolCallsJson: "[]",
    nativeToolEventsJson: JSON.stringify({
      activities: [
        {
          id: "ws-1",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "responses",
          status: "incomplete",
        },
      ],
      citations: [],
    }),
  });
  assert.equal(incompleteNativeOnly.kind, "incomplete");
  assert.equal(incompleteNativeOnly.variant, "native_tool_only");
});

test("buildMinimalRows emits native-tools row for bodyless native-tool messages and MinimalRowContent renders nativeToolOnly banner", () => {
  const nativeMsg = {
    id: "a-native",
    role: "assistant" as const,
    content: "",
    timestamp: "10:01",
    status: "sending" as const,
    nativeToolActivities: [
      {
        id: "ws-min",
        kind: "web_search" as const,
        rawType: "web_search_call",
        provider: "responses" as const,
        status: "in_progress" as const,
        query: "minimal mode search",
      },
    ],
  };

  const rows = mods.buildMinimalRows({
    messages: [nativeMsg],
    runs: new Map(),
    hidden: new Set(),
    tailHost: null,
    renderKeyOf: (id: string) => id,
    lastAssistantMessage: nativeMsg,
    lastAssistantMessageId: nativeMsg.id,
    isStreaming: true,
    pendingToolAuthorizations: [],
    forkDividerIndex: -1,
    authorizationHostKey: null,
    isRowExpanded: (_k: string, fallback: boolean) => fallback,
    interactedRowKeys: new Set(),
  });

  const nativeRow = rows.find((r) => r.kind === "native-tools");
  assert.ok(nativeRow, "Expected native-tools minimal row");
  assert.equal(nativeRow.groupStart, true);

  const rowHtml = renderWithI18n(
    React.createElement(mods.MinimalRowContent, {
      row: nativeRow,
      isStreaming: true,
      canRollback: false,
      rollbackPreparingMessageId: null,
      pendingToolAuthorizations: [],
      updateSessionMessages: () => {},
      runStats: null,
      onRollback: () => {},
      onFork: () => {},
      onApproveToolAuthorization: () => {},
      onApproveToolAuthorizationAlways: () => {},
      onRejectToolAuthorization: () => {},
      onToggleRow: () => {},
      rawMarkdown: false,
      onToggleRawMarkdown: () => {},
      renderForkDivider: () => React.createElement("hr"),
    }),
  );
  assert.ok(rowHtml.includes("minimal mode search"));
  assert.ok(rowHtml.includes("native-tool-activity-title--shimmer"));

  const tailHtml = renderWithI18n(
    React.createElement(mods.MinimalRowContent, {
      row: {
        kind: "response-tail",
        key: "minimal-response-tail:a-native",
        messageId: "a-native",
        renderKey: "a-native",
        message: {
          ...nativeMsg,
          status: "incomplete",
          incompleteVariant: "native_tool_only",
          interruptionReason: "explicit_incomplete",
        },
        isLastAssistant: true,
        showActions: true,
        hasToolCalls: false,
        footerHookExecutions: [],
      },
      isStreaming: false,
      canRollback: false,
      rollbackPreparingMessageId: null,
      pendingToolAuthorizations: [],
      updateSessionMessages: () => {},
      runStats: null,
      onRollback: () => {},
      onFork: () => {},
      onApproveToolAuthorization: () => {},
      onApproveToolAuthorizationAlways: () => {},
      onRejectToolAuthorization: () => {},
      onToggleRow: () => {},
      rawMarkdown: false,
      onToggleRawMarkdown: () => {},
      renderForkDivider: () => React.createElement("hr"),
    }),
  );
  assert.ok(
    tailHtml.includes(
      "Native tool activity completed before any text response was produced.",
    ),
  );

  const aiResponseHtml = renderWithI18n(
    React.createElement(mods.AiResponse, {
      summary: "",
      isStreaming: false,
      messageStatus: "incomplete",
      incompleteVariant: "native_tool_only",
      interruptionReason: "explicit_incomplete",
      nativeToolActivities: nativeMsg.nativeToolActivities,
    }),
  );
  assert.ok(aiResponseHtml.includes("minimal mode search"));
  assert.ok(
    aiResponseHtml.includes(
      "Native tool activity completed before any text response was produced.",
    ),
  );
});

test("stripOpenAiInternalCitations removes complete and streaming PUA citation tokens", () => {
  assert.equal(
    stripOpenAiInternalCitations(
      "主题图。\uE200cite\uE202turn873952view2\uE201做好啦！",
    ),
    "主题图。做好啦！",
  );
  assert.equal(
    stripOpenAiInternalCitations(
      "正在输出\uE200cite\uE202turn123",
      true,
    ),
    "正在输出",
  );
  assert.equal(
    stripOpenAiInternalCitations("普通文本不受影响 (hello world)", true),
    "普通文本不受影响 (hello world)",
  );
});

test("NativeToolActivityGroup promotes pure image_generation out of collapsible Native Tools wrapper", () => {
  const singleCompletedHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "img-single",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "completed",
          outputs: [
            {
              type: "image",
              dataUrl: "data:image/png;base64,SINGLE",
              filename: "weather.png",
            },
          ],
        },
      ],
      isStreaming: false,
      messageStatus: "sent",
    }),
  );

  assert.ok(!singleCompletedHtml.includes("Native Tools ("));
  assert.ok(!singleCompletedHtml.includes("tcg-toggle"));
  assert.ok(singleCompletedHtml.includes("native-tool-activity--image-only"));
  assert.ok(singleCompletedHtml.includes("native-imagegen-card"));
  assert.ok(singleCompletedHtml.includes("native-imagegen-footer"));
  assert.ok(singleCompletedHtml.includes("Image Generation"));
  assert.ok(singleCompletedHtml.includes("Send to chat"));
  assert.ok(singleCompletedHtml.includes("Copy"));
  assert.ok(singleCompletedHtml.includes("Save"));
  assert.ok(singleCompletedHtml.includes('src="data:image/png;base64,SINGLE"'));

  const libraryBackedHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "img-lib-card",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "completed",
          prompt: "Refined weather icon",
          outputs: [
            {
              type: "image",
              path: "image/2026-12-12/weather.png",
              mimeType: "image/png",
              filename: "weather.png",
            },
          ],
        },
      ],
      isStreaming: false,
      messageStatus: "sent",
    }),
  );
  assert.ok(
    libraryBackedHtml.includes(
      'src="img-proxy://local/image%2F2026-12-12%2Fweather.png"',
    ),
  );
  assert.ok(libraryBackedHtml.includes("Use as ref"));
  assert.ok(libraryBackedHtml.includes("Send to chat"));

  const multiCompletedHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "img-multi-1",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "completed",
          outputs: [
            {
              type: "image",
              dataUrl: "data:image/png;base64,ONE",
              filename: "one.png",
            },
          ],
        },
        {
          id: "img-multi-2",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "completed",
          outputs: [
            {
              type: "image",
              dataUrl: "data:image/png;base64,TWO",
              filename: "two.png",
            },
          ],
        },
      ],
      isStreaming: false,
      messageStatus: "sent",
    }),
  );

  assert.ok(!multiCompletedHtml.includes("tcg-toggle"));
  assert.ok(multiCompletedHtml.includes("is-multi"));
  assert.ok(multiCompletedHtml.includes("native-imagegen-multi-header"));
  assert.ok(multiCompletedHtml.includes("2 image(s)"));
  assert.ok(multiCompletedHtml.includes("native-imagegen-tile-actions"));
  assert.ok(multiCompletedHtml.includes('src="data:image/png;base64,ONE"'));
  assert.ok(multiCompletedHtml.includes('src="data:image/png;base64,TWO"'));
});

test("NativeToolActivityGroup renders generating, partial, failed, and incomplete image_generation states cleanly", () => {
  const generatingHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "img-gen",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "in_progress",
        },
      ],
      isStreaming: true,
      messageStatus: "sending",
    }),
  );

  assert.ok(!generatingHtml.includes("tcg-toggle"));
  assert.ok(generatingHtml.includes("native-imagegen-stage"));
  assert.ok(generatingHtml.includes("native-imagegen-placeholder-canvas"));
  assert.ok(generatingHtml.includes("Generating image..."));
  assert.ok(generatingHtml.includes("native-tool-activity-title--shimmer"));

  const partialHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "img-partial",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "in_progress",
          outputs: [
            {
              type: "image",
              dataUrl: "data:image/png;base64,PARTIAL",
              filename: "partial.png",
            },
          ],
        },
      ],
      isStreaming: true,
      messageStatus: "sending",
    }),
  );

  assert.ok(!partialHtml.includes("tcg-toggle"));
  assert.ok(partialHtml.includes("native-imagegen-live-pill"));
  assert.ok(partialHtml.includes("Generating..."));
  assert.ok(partialHtml.includes('src="data:image/png;base64,PARTIAL"'));

  const failedAndIncompleteHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "img-fail",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "failed",
          error: "Safety policy rejected prompt",
        },
        {
          id: "img-inc",
          kind: "image_generation",
          rawType: "image_generation_call",
          provider: "responses",
          status: "incomplete",
        },
      ],
      isStreaming: false,
      messageStatus: "sent",
    }),
  );

  assert.ok(!failedAndIncompleteHtml.includes("tcg-toggle"));
  assert.ok(failedAndIncompleteHtml.includes("native-imagegen-status-card--failed"));
  assert.ok(failedAndIncompleteHtml.includes("Image generation failed"));
  assert.ok(failedAndIncompleteHtml.includes("Safety policy rejected prompt"));
  assert.ok(failedAndIncompleteHtml.includes("native-imagegen-status-card--incomplete"));
  assert.ok(failedAndIncompleteHtml.includes("Image generation incomplete"));
});

test("video_read renders inline plugin-media player and seekable timestamp buttons for upload paths", () => {
  const html = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "vid-stream-1",
          kind: "video_read",
          rawType: "video_read_call",
          provider: "gemini",
          status: "completed",
          query: "List key chapters",
          targetUrl: "upload/2026-12-12/demo.mp4",
          outputs: [
            {
              type: "text",
              text: "00:05 Intro\n[01:12 - 01:30] Demo walkthrough",
            },
          ],
        },
      ],
      isStreaming: false,
      messageStatus: "sent",
    }),
  );

  assert.ok(html.includes("<video"));
  assert.ok(
    html.includes('src="plugin-media://library/upload%2F2026-12-12%2Fdemo.mp4"'),
  );
  assert.ok(html.includes("native-video-ts-badge--seek"));
  assert.ok(html.includes("00:05"));
  assert.ok(html.includes("01:12 - 01:30"));

  // Fallback turn media source when video_read_call only has a bare filename
  const fallbackHtml = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "vid-stream-fallback",
          kind: "video_read",
          rawType: "video_read_call",
          provider: "gemini",
          status: "completed",
          query: "Summarize chapters",
          targetUrl: "clip.mp4",
          outputs: [{ type: "text", text: "00:15 Chapter 1" }],
        },
      ],
      fallbackMediaSource: "upload/2026-12-12/turn.mp4",
      isStreaming: false,
      messageStatus: "sent",
    }),
  );

  assert.ok(fallbackHtml.includes("<video"));
  assert.ok(
    fallbackHtml.includes(
      'src="plugin-media://library/upload%2F2026-12-12%2Fturn.mp4"',
    ),
  );
  assert.ok(fallbackHtml.includes("native-video-ts-badge--seek"));
});

test("tool_search renders dedicated search card with query and discovered tools", () => {
  const html = renderWithI18n(
    React.createElement(mods.NativeToolActivityGroup, {
      activities: [
        {
          id: "ts-1",
          kind: "tool_search",
          rawType: "tool_search_output",
          provider: "responses",
          status: "completed",
          query: "calendar events",
          tools: [{ name: "gcal_list_events", description: "List events" }],
        },
      ],
      isStreaming: false,
      messageStatus: "sent",
    }),
  );

  assert.ok(html.includes('data-native-tool-kind="tool_search"'));
  assert.ok(html.includes("Native Tool Search"));
  assert.ok(html.includes("native-tool-origin-pill"));
  assert.ok(html.includes("Model Native"));
  assert.ok(html.includes("native-tool-card--tool-search"));
  assert.ok(html.includes("calendar events"));
  assert.ok(html.includes("gcal_list_events"));

  const noQueryVm = buildNativeToolActivityGroupViewModel({
    activities: [
      {
        id: "ts-2",
        kind: "tool_search",
        rawType: "tool_search_output",
        provider: "responses",
        status: "completed",
        tools: [{ name: "dbx_query" }, { name: "browser-open" }],
      },
    ],
  });
  assert.equal(noQueryVm.activities[0]?.summaryText, "dbx_query, browser-open");
});
