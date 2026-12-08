import { useSyncExternalStore } from "react";

let open = false;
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

export const useQuickSwitchOpen = (): boolean =>
  useSyncExternalStore(
    subscribeQuickSwitch,
    getQuickSwitchOpen,
    getQuickSwitchOpen,
  );

const setQuickSwitchOpen = (next: boolean): void => {
  if (open === next) {
    return;
  }
  open = next;
  emit();
};

export const openQuickSwitch = (): void => setQuickSwitchOpen(true);

export const closeQuickSwitch = (): void => setQuickSwitchOpen(false);
