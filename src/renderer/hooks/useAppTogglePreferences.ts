import { useSyncExternalStore } from "react";
import {
  refreshToolCorrectionPreference,
  setToolCorrectionPreference,
} from "../components/mainContent/chatMessages/utils/toolCorrectionPreference";

/** PlusMenu 偏好区的应用级开关。 */
export type AppTogglePreferences = {
  autoFormat: boolean;
  toolCorrection: boolean;
  contextFold: boolean;
};

const DEFAULT_PREFERENCES: AppTogglePreferences = {
  autoFormat: false,
  toolCorrection: true,
  contextFold: false,
};

let current: AppTogglePreferences = DEFAULT_PREFERENCES;
let initialized = false;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getSnapshot = (): AppTogglePreferences => current;

const update = (patch: Partial<AppTogglePreferences>): void => {
  const next = { ...current, ...patch };
  if (
    next.autoFormat === current.autoFormat &&
    next.toolCorrection === current.toolCorrection &&
    next.contextFold === current.contextFold
  ) {
    return;
  }
  current = next;
  for (const listener of listeners) {
    listener();
  }
};

export const refreshAutoFormatPreference = async (): Promise<boolean> => {
  try {
    const enabled = await window.snow.getAutoFormat();
    update({ autoFormat: enabled });
    return enabled;
  } catch {
    return current.autoFormat;
  }
};

export const refreshToolCorrectionToggle = async (): Promise<boolean> => {
  const enabled = await refreshToolCorrectionPreference();
  update({ toolCorrection: enabled });
  return enabled;
};

export const refreshContextFoldPreference = async (): Promise<boolean> => {
  try {
    const enabled = await window.snow.getContextFold();
    update({ contextFold: enabled });
    return enabled;
  } catch {
    return current.contextFold;
  }
};

export const setAutoFormatPreference = (enabled: boolean): void => {
  update({ autoFormat: enabled });
  void window.snow.setAutoFormat(enabled).catch(() => {
    void refreshAutoFormatPreference();
  });
};

export const setContextFoldPreference = (enabled: boolean): void => {
  update({ contextFold: enabled });
  void window.snow.setContextFold(enabled).catch(() => {
    void refreshContextFoldPreference();
  });
};

export const setToolCorrectionToggle = async (
  enabled: boolean,
): Promise<boolean> => {
  update({ toolCorrection: enabled });
  const actual = await setToolCorrectionPreference(enabled);
  update({ toolCorrection: actual });
  return actual;
};

/** 应用启动时调用一次：提前载入开关，避免首次打开 PlusMenu 时开关归位。 */
export const initAppTogglePreferences = (): void => {
  if (initialized) {
    return;
  }
  initialized = true;
  void refreshAutoFormatPreference();
  void refreshToolCorrectionToggle();
  void refreshContextFoldPreference();
};

/** 订阅 PlusMenu 偏好开关，模块级共享让多个聊天表面保持一致。 */
export const useAppTogglePreferences = (): AppTogglePreferences =>
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
