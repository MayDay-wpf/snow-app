import {
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TERMINAL_SETTING_CODE,
  TERMINAL_SETTING_NAME,
} from "../../sidebar/terminalSettings/terminalSettingsConstants";
import { readTerminalSettingsJson } from "../../sidebar/terminalSettings/terminalSettingsUtils";
import { notifyTerminalSettingsChanged } from "../useTerminalSettings";

const WHEEL_STEP_PX = 100;
const LINE_DELTA_PX = 16;
const PAGE_DELTA_PX = 100;
const PERSIST_DELAY_MS = 400;

let targetFontSize: number | null = null;
let unsavedFontSize = false;
let lastSettingFontSize: number | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistChain: Promise<void> = Promise.resolve();

const clampTerminalFontSize = (value: number): number =>
  Math.min(
    TERMINAL_FONT_SIZE_MAX,
    Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(value)),
  );

export function resolveTerminalFontSize(settingFontSize: number): number {
  const clamped = clampTerminalFontSize(settingFontSize);
  const previousSetting = lastSettingFontSize;
  lastSettingFontSize = clamped;

  if (targetFontSize === null) {
    targetFontSize = clamped;
    unsavedFontSize = false;
    return clamped;
  }
  if (clamped === targetFontSize) {
    unsavedFontSize = false;
    return clamped;
  }
  if (previousSetting === clamped || unsavedFontSize) {
    return targetFontSize;
  }
  targetFontSize = clamped;
  return clamped;
}

const persistTargetFontSize = (): void => {
  persistTimer = null;
  const fontSize = targetFontSize;
  if (fontSize === null || !unsavedFontSize) {
    return;
  }
  persistChain = persistChain
    .then(async (): Promise<void> => {
      const value = await window.snow.getSystemSettingValue(
        TERMINAL_SETTING_CODE,
      );
      const settings = readTerminalSettingsJson(value);
      if (settings.fontSize !== fontSize) {
        await window.snow.setSystemSetting(
          TERMINAL_SETTING_NAME,
          TERMINAL_SETTING_CODE,
          JSON.stringify({ ...settings, fontSize }),
        );
        notifyTerminalSettingsChanged();
      }
      if (targetFontSize === fontSize) {
        unsavedFontSize = false;
      }
    })
    .catch(() => {
      unsavedFontSize = false;
    });
};

function stepTerminalFontSize(
  delta: number,
  settingFontSize: number,
): number | null {
  if (delta === 0) {
    return null;
  }
  const base = resolveTerminalFontSize(settingFontSize);
  const next = clampTerminalFontSize(base + delta);
  if (next === base) {
    return null;
  }
  targetFontSize = next;
  unsavedFontSize = true;
  if (persistTimer) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(persistTargetFontSize, PERSIST_DELAY_MS);
  return next;
}

const normalizeWheelDelta = (event: WheelEvent): number =>
  event.deltaMode === WheelEvent.DOM_DELTA_LINE
    ? event.deltaY * LINE_DELTA_PX
    : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
      ? event.deltaY * PAGE_DELTA_PX
      : event.deltaY;

export type TerminalFontZoom = {
  handleWheel: (event: WheelEvent) => void;
  zoomBy: (delta: number) => void;
  dispose: () => void;
};

export function createTerminalFontZoom(
  getSettingFontSize: () => number,
  applyFontSize: (fontSize: number) => void,
): TerminalFontZoom {
  const gestureGapMs = 120;
  let lastWheelTime = -Infinity;
  let direction = 0;
  let frame: number | null = null;
  let pending = 0;

  const flush = (keyboardDelta = 0): void => {
    frame = null;
    const steps = Math.trunc(pending / WHEEL_STEP_PX);
    pending = keyboardDelta ? 0 : pending % WHEEL_STEP_PX;
    const next = stepTerminalFontSize(
      steps + keyboardDelta,
      getSettingFontSize(),
    );
    if (next !== null) applyFontSize(next);
  };

  return {
    handleWheel: (event) => {
      const delta = -normalizeWheelDelta(event);
      if (!delta) return;
      const sign = Math.sign(delta);
      // 轻滚或转向立即响应一档，连续事件按距离累积。
      if (
        sign !== direction ||
        event.timeStamp - lastWheelTime >= gestureGapMs
      ) {
        pending = sign * Math.max(WHEEL_STEP_PX, Math.abs(delta));
      } else {
        pending += delta;
      }
      direction = sign;
      lastWheelTime = event.timeStamp;
      if (frame === null && Math.abs(pending) >= WHEEL_STEP_PX) {
        frame = requestAnimationFrame(() => flush());
      }
    },
    zoomBy: (delta) => {
      if (frame !== null) cancelAnimationFrame(frame);
      flush(delta);
    },
    dispose: () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      pending = 0;
    },
  };
}
