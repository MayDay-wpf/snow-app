import { useSyncExternalStore } from "react";

let open = false;
let preferNewTab = false;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const listener of listeners) {
    listener();
  }
};

export const subscribeQuickSwitch = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getQuickSwitchOpen = (): boolean => open;

export const getQuickSwitchPreferNewTab = (): boolean => preferNewTab;

export const useQuickSwitchOpen = (): boolean =>
  useSyncExternalStore(
    subscribeQuickSwitch,
    getQuickSwitchOpen,
    getQuickSwitchOpen,
  );

export const useQuickSwitchPreferNewTab = (): boolean =>
  useSyncExternalStore(
    subscribeQuickSwitch,
    getQuickSwitchPreferNewTab,
    getQuickSwitchPreferNewTab,
  );

const setQuickSwitchPreferNewTab = (next: boolean): void => {
  if (preferNewTab === next) {
    return;
  }
  preferNewTab = next;
  emit();
};

const setQuickSwitchOpen = (next: boolean): void => {
  if (open === next) {
    return;
  }
  open = next;
  emit();
};

export type QuickSwitchOpenOptions = {
  preferNewTab?: boolean;
};

export const openQuickSwitch = (options?: QuickSwitchOpenOptions): void => {
  setQuickSwitchPreferNewTab(options?.preferNewTab ?? false);
  setQuickSwitchOpen(true);
};

export const closeQuickSwitch = (): void => {
  setQuickSwitchPreferNewTab(false);
  setQuickSwitchOpen(false);
};
