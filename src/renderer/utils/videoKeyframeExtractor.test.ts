import test from "node:test";
import assert from "node:assert/strict";
import {
  buildKeyframeCaption,
  buildKeyframeImageName,
  computeSampleTimestamps,
  formatKeyframeTimestamp,
} from "./videoKeyframeExtractor.ts";

test("formatKeyframeTimestamp formats MM:SS and HH:MM:SS cleanly", () => {
  assert.equal(formatKeyframeTimestamp(0), "00:00");
  assert.equal(formatKeyframeTimestamp(-5), "00:00");
  assert.equal(formatKeyframeTimestamp(65), "01:05");
  assert.equal(formatKeyframeTimestamp(3661), "1:01:01");
});

test("computeSampleTimestamps scales frame count with duration and caps at maxFrames", () => {
  assert.deepEqual(computeSampleTimestamps(0), [0]);

  const short = computeSampleTimestamps(2, 10);
  assert.equal(short.length, 2);
  assert.ok(short[0] >= 0 && short[1] <= 2);

  const medium = computeSampleTimestamps(60, 10);
  assert.equal(medium.length, 4);
  assert.ok(medium[0] > 0 && medium[medium.length - 1] < 60);

  const long = computeSampleTimestamps(600, 10);
  assert.equal(long.length, 10);
});

test("buildKeyframeCaption and buildKeyframeImageName produce stable metadata", () => {
  const caption = buildKeyframeCaption("demo.mp4", 125, [5, 45, 95]);
  assert.equal(
    caption,
    "[Video keyframes: demo.mp4 (02:05), 3 frames sampled at 00:05, 00:45, 01:35]",
  );
  assert.equal(buildKeyframeImageName("demo.mp4", "01:35"), "demo@01-35.jpg");
  assert.equal(
    buildKeyframeImageName("meeting.mov", "1:02:03"),
    "meeting@1-02-03.jpg",
  );
});
