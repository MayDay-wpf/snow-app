export type OpenProjectMode = "current" | "new-tab";

export type OpenProjectRequest = {
  directoryId: string;
  projectName?: string;
  sessionId?: string | null;
  sessionTitle?: string;
  mode?: OpenProjectMode;
};

type WorkspaceCommandMap = {
  openProject: OpenProjectRequest;
  closeActiveTab: Record<string, never>;
  closeTab: { tabId: string };
  activateTab: { tabId: string };
  activateTabIndex: { index: number };
  cycleTab: { reverse: boolean };
  newTab: Record<string, never>;
};

export type WorkspaceCommandName = keyof WorkspaceCommandMap;

type Listener<K extends WorkspaceCommandName> = (
  payload: WorkspaceCommandMap[K],
) => void;

const listeners = new Map<
  WorkspaceCommandName,
  Set<Listener<WorkspaceCommandName>>
>();

const subscribe = <K extends WorkspaceCommandName>(
  name: K,
  listener: Listener<K>,
): (() => void) => {
  const set =
    listeners.get(name) ??
    (() => {
      const next = new Set<Listener<WorkspaceCommandName>>();
      listeners.set(name, next);
      return next;
    })();
  set.add(listener as Listener<WorkspaceCommandName>);
  return () => {
    set.delete(listener as Listener<WorkspaceCommandName>);
  };
};

const emit = <K extends WorkspaceCommandName>(
  name: K,
  payload: WorkspaceCommandMap[K],
): void => {
  const set = listeners.get(name);
  if (!set) {
    return;
  }
  for (const listener of set) {
    (listener as Listener<K>)(payload);
  }
};

export const workspaceCommands = {
  on: subscribe,
  openProject(request: OpenProjectRequest): void {
    emit("openProject", request);
  },
  closeActiveTab(): void {
    emit("closeActiveTab", {});
  },
  closeTab(tabId: string): void {
    emit("closeTab", { tabId });
  },
  activateTab(tabId: string): void {
    emit("activateTab", { tabId });
  },
  activateTabIndex(index: number): void {
    emit("activateTabIndex", { index });
  },
  cycleTab(reverse = false): void {
    emit("cycleTab", { reverse });
  },
  newTab(): void {
    emit("newTab", {});
  },
};
