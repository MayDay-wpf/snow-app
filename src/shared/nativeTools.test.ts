import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
  classifyMediaKindFromPath,
  createDefaultResponsesNativeToolsConfig,
  deduplicateNativeToolCitations,
  getMediaMimeTypeFromPath,
  hasNativeToolSnapshotPayload,
  isSupportedMediaExtension,
  mergeResponsesNativeToolsConfig,
  parseAnthropicWebSearchConfig,
  parseGoogleSearchConfig,
  parseNativeToolEventsSnapshot,
  parseNativeToolSnapshotFromContentBlocksJson,
  parseResponsesNativeToolsConfig,
  parseVectorStoreIdsText,
  serializeResponsesNativeToolsOverride,
} from "./nativeTools.ts";

test("parseResponsesNativeToolsConfig parses defaults, aliases, and vector stores", () => {
  assert.deepEqual(
    parseResponsesNativeToolsConfig(""),
    createDefaultResponsesNativeToolsConfig(),
  );

  const parsed = parseResponsesNativeToolsConfig(
    JSON.stringify({
      snowcfg: {
        responsesNativeTools: {
          webSearch: true,
          codeInterpreter: true,
          imageGeneration: false,
          fileSearch: {
            enabled: true,
            vectorStoreIds: [" vs_1 ", "vs_2", "vs_1"],
            maxNumResults: 10,
          },
          videoRead: true,
        },
        anthropicWebSearch: true,
        googleSearch: true,
      },
    }),
  );

  assert.equal(parsed.webSearch, "live");
  assert.equal(parsed.codeInterpreter, true);
  assert.equal(parsed.imageGeneration, false);
  assert.equal(parsed.fileSearch.enabled, true);
  assert.deepEqual(parsed.fileSearch.vectorStoreIds, ["vs_1", "vs_2"]);
  assert.equal(parsed.fileSearch.maxNumResults, 10);
  assert.equal(parsed.videoRead, true);
  assert.equal(parseAnthropicWebSearchConfig(JSON.stringify({ snowcfg: { anthropicWebSearch: true } })), true);
  assert.equal(parseGoogleSearchConfig(JSON.stringify({ snowcfg: { googleSearch: true } })), true);
});

test("mergeResponsesNativeToolsConfig and serializeResponsesNativeToolsOverride", () => {
  const base = parseResponsesNativeToolsConfig(
    JSON.stringify({
      snowcfg: {
        responsesNativeTools: {
          webSearch: "cached",
          codeInterpreter: true,
          fileSearch: { enabled: true, vectorStoreIds: ["vs_abc"] },
        },
      },
    }),
  );
  const merged = mergeResponsesNativeToolsConfig(base, {
    webSearch: "live",
    videoRead: true,
  });
  assert.equal(merged.webSearch, "live");
  assert.equal(merged.codeInterpreter, true);
  assert.deepEqual(merged.fileSearch.vectorStoreIds, ["vs_abc"]);
  assert.equal(merged.videoRead, true);

  assert.equal(serializeResponsesNativeToolsOverride(null), undefined);
  assert.equal(serializeResponsesNativeToolsOverride({}), undefined);
  assert.equal(
    serializeResponsesNativeToolsOverride({ webSearch: "cached" }),
    JSON.stringify({ webSearch: "cached" }),
  );
});

test("parseNativeToolEventsSnapshot and contentBlocksJson replay settle stale in_progress items", () => {
  const snapshotJson = JSON.stringify({
    activities: [
      {
        id: "ws-1",
        kind: "web_search",
        rawType: "web_search_call",
        provider: "responses",
        status: "in_progress",
        query: "openai responses",
      },
    ],
    citations: [
      {
        id: "c1",
        kind: "url_citation",
        url: "https://openai.com",
        startIndex: 0,
        endIndex: 10,
      },
      {
        id: "c2",
        kind: "url_citation",
        url: "https://openai.com",
        startIndex: 0,
        endIndex: 10,
      },
    ],
  });

  const liveSnapshot = parseNativeToolEventsSnapshot(snapshotJson);
  assert.ok(liveSnapshot);
  assert.equal(liveSnapshot.activities[0].status, "in_progress");
  assert.equal(liveSnapshot.citations.length, 1);

  const blocksJson = JSON.stringify([
    {
      type: SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
      provider: "responses",
      activities: liveSnapshot.activities,
      citations: liveSnapshot.citations,
    },
  ]);

  const completedReplay = parseNativeToolSnapshotFromContentBlocksJson(
    blocksJson,
    { settleForStatus: "completed" },
  );
  assert.ok(completedReplay);
  assert.equal(completedReplay.activities[0].status, "incomplete");

  const errorReplay = parseNativeToolSnapshotFromContentBlocksJson(blocksJson, {
    settleForStatus: "error",
  });
  assert.ok(errorReplay);
  assert.equal(errorReplay.activities[0].status, "failed");

  assert.equal(
    hasNativeToolSnapshotPayload({ contentBlocksJson: blocksJson }),
    true,
  );
  assert.equal(hasNativeToolSnapshotPayload({ contentBlocksJson: "[]" }), false);
});

test("deduplicateNativeToolCitations and media/vector-store helpers", () => {
  const deduped = deduplicateNativeToolCitations([
    { id: "1", kind: "file_citation", fileId: "file-1", quote: "abc" },
    { id: "2", kind: "file_citation", fileId: "file-1", quote: "abc" },
    { id: "3", kind: "file_citation", fileId: "file-2", quote: "abc" },
  ]);
  assert.equal(deduped.length, 2);

  assert.deepEqual(parseVectorStoreIdsText("vs_1, vs_2\nvs_1 vs_3"), [
    "vs_1",
    "vs_2",
    "vs_3",
  ]);
  assert.equal(classifyMediaKindFromPath("clip.MP4"), "video");
  assert.equal(classifyMediaKindFromPath("voice.m4a"), "audio");
  assert.equal(classifyMediaKindFromPath("doc.pdf"), null);
  assert.equal(isSupportedMediaExtension("song.flac"), true);
  assert.equal(classifyMediaKindFromPath("/Users/alice/clip #1.mp3"), "audio");
  assert.equal(getMediaMimeTypeFromPath("/Users/alice/clip #1.mp3"), "audio/mpeg");
  assert.equal(classifyMediaKindFromPath("https://cdn.example.com/v.webm?token=1#t=2"), "video");
});

test("duplicate activity IDs upsert and merge in place across snapshots and blocks", () => {
  const snapshot = parseNativeToolEventsSnapshot(
    JSON.stringify({
      activities: [
        {
          id: "ws-1",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "responses",
          status: "in_progress",
          query: "first",
          queries: ["first"],
          sources: [{ url: "https://a.example", title: "A" }],
        },
        {
          id: "ws-2",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "responses",
          status: "completed",
          query: "second",
        },
        {
          id: "ws-1",
          kind: "web_search",
          rawType: "web_search_call",
          provider: "responses",
          status: "completed",
          queries: ["refined"],
          sources: [{ url: "https://b.example", title: "B" }],
        },
      ],
      citations: [],
    }),
  );
  assert.ok(snapshot);
  assert.equal(snapshot.activities.length, 2);
  assert.equal(snapshot.activities[0].id, "ws-1");
  assert.equal(snapshot.activities[0].status, "completed");
  assert.deepEqual(snapshot.activities[0].queries, ["first", "refined"]);
  assert.equal(snapshot.activities[0].sources?.length, 2);
  assert.equal(snapshot.activities[1].id, "ws-2");

  const fromBlocks = parseNativeToolSnapshotFromContentBlocksJson(
    JSON.stringify([
      {
        type: SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
        provider: "responses",
        activities: [
          {
            id: "ci-1",
            kind: "code_interpreter",
            rawType: "code_interpreter_call",
            provider: "responses",
            status: "in_progress",
            code: "print(1)",
          },
        ],
        citations: [],
      },
      {
        type: SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
        provider: "responses",
        activities: [
          {
            id: "ci-1",
            kind: "code_interpreter",
            rawType: "code_interpreter_call",
            provider: "responses",
            status: "completed",
            outputs: [{ type: "logs", text: "1" }],
          },
        ],
        citations: [],
      },
    ]),
  );
  assert.ok(fromBlocks);
  assert.equal(fromBlocks.activities.length, 1);
  assert.equal(fromBlocks.activities[0].status, "completed");
  assert.equal(fromBlocks.activities[0].code, "print(1)");
  assert.deepEqual(fromBlocks.activities[0].outputs, [{ type: "logs", text: "1" }]);
});
