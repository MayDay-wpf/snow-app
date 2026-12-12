import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeCreatePatchContent,
  extractStreamingApplyPatchMeta,
  parseApplyPatchArgs,
  reconstructV4aDiff,
} from "./applyPatchParser.ts";

test("parseApplyPatchArgs handles nested operation and flat shapes", () => {
  const nested = parseApplyPatchArgs(
    JSON.stringify({
      operation: {
        type: "update_file",
        path: "src/app.ts",
        diff: "@@\n-old\n+new",
      },
    }),
  );
  assert.deepEqual(nested, {
    opType: "update_file",
    filePath: "src/app.ts",
    diff: "@@\n-old\n+new",
  });

  const flat = parseApplyPatchArgs(
    JSON.stringify({
      type: "delete_file",
      filePath: "tmp-patch-verify.txt",
    }),
  );
  assert.deepEqual(flat, {
    opType: "delete_file",
    filePath: "tmp-patch-verify.txt",
    diff: "",
  });

  assert.equal(parseApplyPatchArgs("{broken"), null);
});

test("extractStreamingApplyPatchMeta extracts partial streaming fields", () => {
  const partial =
    '{"operation":{"type":"create_file","path":"dir\\\\tmp-patch-verify.txt","diff":"+line-1';
  assert.deepEqual(extractStreamingApplyPatchMeta(partial), {
    opType: "create_file",
    filePath: "dir/tmp-patch-verify.txt",
  });
});

test("decodeCreatePatchContent strips V4A leading '+' prefixes when all non-empty lines have '+'", () => {
  assert.equal(
    decodeCreatePatchContent("+line-1\r\n+line-2\r\n+line-3"),
    "line-1\nline-2\nline-3",
  );
  assert.equal(
    decodeCreatePatchContent("line-1\nline-2"),
    "line-1\nline-2",
  );
});

test("reconstructV4aDiff reconstructs single-hunk and multi-hunk diffs", () => {
  const single = reconstructV4aDiff(
    "@@ -1,3 +1,4 @@\n line-1\n-line-2\n+line-2-updated\n line-3\n+line-4\n*** End of File",
  );
  assert.equal(single.hunkCount, 1);
  assert.equal(single.additions, 2);
  assert.equal(single.deletions, 1);
  assert.equal(single.oldContent, "line-1\nline-2\nline-3");
  assert.equal(single.newContent, "line-1\nline-2-updated\nline-3\nline-4");

  const multi = reconstructV4aDiff("@@\n-a\n+b\n@@\n-c\n+d");
  assert.equal(multi.hunkCount, 2);
  assert.equal(multi.additions, 2);
  assert.equal(multi.deletions, 2);
  assert.equal(multi.oldContent, "a\n...\nc");
  assert.equal(multi.newContent, "b\n...\nd");
});
