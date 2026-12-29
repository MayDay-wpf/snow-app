import {
  SSH_IDLE_TIMEOUT_DEFAULT_SECS,
  SSH_IDLE_TIMEOUT_MAX_SECS,
} from "../../shared/sshConnectionSettings";
import {
  connectSsh,
  disconnectSsh,
  getSshProfileKey,
  getSshSession,
  parseSshUrl,
  SshOperationError,
  setSshSessionHandleResolver,
  type SshConnectParams,
} from "./sshManager";

export type SshConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "degraded"
  | "reconnecting"
  | "offline"
  | "auth_required"
  | "host_key_changed";

export type SshProfileConnection = {
  profileId: string;
  sessionId?: string;
  generation: number;
  status: SshConnectionStatus;
  lastError?: string;
};

type ProfileEntry = SshProfileConnection & {
  params: SshConnectParams;
  references: number;
  reconnectAttempt: number;
  reconnectTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
  connectPromise?: Promise<SshProfileConnection>;
};

type SshConnectionManagerOptions = {
  random?: () => number;
  idleTimeoutMs?: number;
  reconnectDelaysMs?: number[];
};

const DEFAULT_RECONNECT_DELAYS_MS = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000,
];
const DEFAULT_IDLE_TIMEOUT_MS = SSH_IDLE_TIMEOUT_DEFAULT_SECS * 1_000;
/** 命令等待连接恢复的上限，须小于渲染层工具看门狗的 30s 宽限。 */
const CONNECTION_WAIT_MS = 25_000;
/** 连续重连超过该次数视为长时间离线，命令不再等待退避。 */
const MAX_AWAITED_RECONNECT_ATTEMPTS = 4;

/** 设置范围校验用到的上限（毫秒）。 */
const MAX_IDLE_TIMEOUT_MS = SSH_IDLE_TIMEOUT_MAX_SECS * 1_000;

export const getSshProfileId = (
  params: Pick<SshConnectParams, "host" | "port" | "username">,
): string => `ssh-profile:${getSshProfileKey(params)}`;

/** 工作区路径 → profile ID：解析规则只保留在这里。 */
export const getSshWorkspaceProfileId = (workspacePath: string): string =>
  getSshProfileId(parseSshUrl(workspacePath));

/** 工作区未连接时统一使用的错误码。 */
export const SSH_WORKSPACE_NOT_CONNECTED = "SSH_WORKSPACE_NOT_CONNECTED";

export const sshWorkspaceNotConnectedError = (
  operation: string,
): SshOperationError =>
  new SshOperationError({
    code: SSH_WORKSPACE_NOT_CONNECTED,
    operation,
    message:
      "SSH workspace is not connected. Connect the project before running remote operations.",
  });

const clonePublicState = (entry: ProfileEntry): SshProfileConnection => ({
  profileId: entry.profileId,
  sessionId: entry.sessionId,
  generation: entry.generation,
  status: entry.status,
  lastError: entry.lastError,
});

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const classifyConnectionError = (error: unknown): SshConnectionStatus => {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const message = errorMessage(error);
  if (code === "SSH_HOST_KEY_CHANGED") {
    return "host_key_changed";
  }
  if (
    code === "SSH_AGENT_UNAVAILABLE" ||
    /authentication|all configured authentication|permission denied/i.test(
      message,
    )
  ) {
    return "auth_required";
  }
  return "offline";
};

/**
 * Owns the lifecycle of a profile-scoped SSH connection. Session IDs are
 * intentionally private implementation details; profile IDs are stable over
 * reconnects and the generation changes only after a successful connection.
 */
export class SshConnectionManager {
  private readonly entries = new Map<string, ProfileEntry>();
  private readonly listeners = new Set<(state: SshProfileConnection) => void>();
  private readonly random: () => number;
  private idleTimeoutMs: number;
  private readonly reconnectDelaysMs: number[];

  constructor(options: SshConnectionManagerOptions = {}) {
    this.random = options.random ?? Math.random;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.reconnectDelaysMs =
      options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    setSshSessionHandleResolver((handle) => this.resolveSessionId(handle));
  }

  subscribe(listener: (state: SshProfileConnection) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get(profileId: string): SshProfileConnection | null {
    const entry = this.entries.get(profileId);
    return entry ? clonePublicState(entry) : null;
  }

  /** 全部已知 profile 的状态快照（渲染层首次装载用）。 */
  list(): SshProfileConnection[] {
    return Array.from(this.entries.values(), clonePublicState);
  }

  // 只等待工作区已发起的握手与自动重连，工具本身不新建连接。
  async retainWhenReady(
    profileId: string,
    signal?: AbortSignal,
  ): Promise<SshProfileConnection | null> {
    const entry = this.entries.get(profileId);
    if (
      entry &&
      (entry.connectPromise ||
        entry.status === "degraded" ||
        (entry.reconnectTimer &&
          entry.reconnectAttempt <= MAX_AWAITED_RECONNECT_ATTEMPTS))
    ) {
      await this.waitForConnection(entry, signal);
    }
    return signal?.aborted ? null : this.retain(profileId);
  }

  private waitForConnection(
    entry: ProfileEntry,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const unsubscribe = this.subscribe((state) => {
        if (state.profileId !== entry.profileId) {
          return;
        }
        const recovering =
          state.status === "connecting" ||
          state.status === "reconnecting" ||
          state.status === "degraded";
        const retriesExhausted =
          state.lastError !== undefined &&
          entry.reconnectAttempt >= MAX_AWAITED_RECONNECT_ATTEMPTS;
        if (!recovering || retriesExhausted) {
          finish();
        }
      });
      const timer = setTimeout(finish, CONNECTION_WAIT_MS);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  resolveSessionId(profileIdOrSessionId: string): string | undefined {
    return this.entries.get(profileIdOrSessionId)?.sessionId;
  }

  async acquire(params: SshConnectParams): Promise<SshProfileConnection> {
    const profileId = getSshProfileId(params);
    let entry = this.entries.get(profileId);
    if (!entry) {
      entry = {
        profileId,
        params: { ...params },
        generation: 0,
        status: "idle",
        references: 0,
        reconnectAttempt: 0,
      };
      this.entries.set(profileId, entry);
    } else {
      entry.params = { ...params };
    }

    entry.references += 1;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }

    if (
      entry.status === "connected" &&
      entry.sessionId &&
      getSshSession(entry.sessionId)
    ) {
      return clonePublicState(entry);
    }
    if (entry.connectPromise) {
      return entry.connectPromise;
    }

    entry.connectPromise = this.connect(entry, false).finally(() => {
      if (entry) {
        entry.connectPromise = undefined;
      }
    });
    return entry.connectPromise;
  }

  release(profileId: string): void {
    const entry = this.entries.get(profileId);
    if (!entry) {
      return;
    }
    entry.references = Math.max(0, entry.references - 1);
    this.scheduleIdleStop(entry);
  }

  /** 更新空闲回收时长（毫秒；<= 0 表示不自动断开），对已空闲的连接立即生效。 */
  setIdleTimeoutMs(ms: number): void {
    this.idleTimeoutMs = Math.min(
      MAX_IDLE_TIMEOUT_MS,
      Math.max(0, Math.floor(ms)),
    );
    for (const entry of this.entries.values()) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
      }
      this.scheduleIdleStop(entry);
    }
  }

  /** 引用归零后按当前时长安排空闲断开；时长 <= 0 时保持连接。 */
  private scheduleIdleStop(entry: ProfileEntry): void {
    if (entry.references > 0 || entry.idleTimer || this.idleTimeoutMs <= 0) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.references === 0) {
        this.stop(entry, "idle");
      }
    }, this.idleTimeoutMs);
  }

  /**
   * 显式重连：只对已存在的 profile 发起一次握手，不改变引用计数、不循环重试。
   * 返回发起后的即时快照（状态通常已是 reconnecting）；未连接过该 profile 时返回 null。
   */
  reconnect(profileId: string): SshProfileConnection | null {
    const entry = this.entries.get(profileId);
    if (!entry) {
      return null;
    }
    if (entry.connectPromise) {
      return clonePublicState(entry);
    }
    if (
      entry.status === "connected" &&
      entry.sessionId &&
      getSshSession(entry.sessionId)
    ) {
      return clonePublicState(entry);
    }
    // 显式重连取代等待中的自动重试，避免两条握手并发。
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = undefined;
    }
    entry.connectPromise = this.connect(entry, true).finally(() => {
      entry.connectPromise = undefined;
    });
    return clonePublicState(entry);
  }

  /**
   * 外部长任务（SSH 文件传输等）在运行期间持有连接引用：
   * - 只对当前已连接且持有会话的档案生效，不触发重连；
   * - 引用计数 +1 并取消空闲回收计时器，任务结束后必须调用 release()。
   * 返回快照（含当前 sessionId 与 generation）供任务固定代际；不可用时返回 null。
   */
  retain(profileId: string): SshProfileConnection | null {
    const entry = this.entries.get(profileId);
    if (!entry || entry.status !== "connected" || !entry.sessionId) {
      return null;
    }
    entry.references += 1;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    return clonePublicState(entry);
  }

  /**
   * 凭据/连接参数变更后强制重建：断开现有传输并清空已缓存参数，
   * 下次 acquire 会以新载荷重新握手（引用计数与状态广播保持不变）。
   */
  invalidate(profileId: string): void {
    const entry = this.entries.get(profileId);
    if (!entry) {
      return;
    }
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = undefined;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    const sessionId = entry.sessionId;
    entry.sessionId = undefined;
    entry.status = "idle";
    entry.reconnectAttempt = 0;
    entry.lastError = undefined;
    if (sessionId) {
      disconnectSsh(sessionId);
    }
    this.emit(entry);
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.stop(entry, "idle");
    }
    this.entries.clear();
    this.listeners.clear();
  }

  private emit(entry: ProfileEntry): void {
    const snapshot = clonePublicState(entry);
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private async connect(
    entry: ProfileEntry,
    isReconnect: boolean,
  ): Promise<SshProfileConnection> {
    entry.status = isReconnect ? "reconnecting" : "connecting";
    entry.lastError = undefined;
    this.emit(entry);

    try {
      const sessionId = await connectSsh(entry.params);
      // A profile can be released while the network handshake is pending.
      if (entry.references === 0) {
        disconnectSsh(sessionId);
        entry.status = "idle";
        this.emit(entry);
        return clonePublicState(entry);
      }

      entry.sessionId = sessionId;
      entry.generation += 1;
      entry.status = "connected";
      entry.reconnectAttempt = 0;
      entry.lastError = undefined;
      this.watchTransport(entry, sessionId);
      this.emit(entry);
      return clonePublicState(entry);
    } catch (error) {
      entry.sessionId = undefined;
      entry.lastError = errorMessage(error);
      entry.status = classifyConnectionError(error);
      if (entry.status === "offline" && entry.references > 0) {
        // Keep the stable profile handle usable after an initial handshake
        // failure. The renderer can retain its cached tree and wait for the
        // next generation instead of losing the profile to a rejected call.
        entry.status = "reconnecting";
        this.emit(entry);
        this.scheduleReconnect(entry);
      } else {
        this.emit(entry);
      }
      return clonePublicState(entry);
    }
  }

  private watchTransport(entry: ProfileEntry, sessionId: string): void {
    const session = getSshSession(sessionId);
    if (!session) {
      return;
    }
    session.client.once("close", () => {
      if (entry.sessionId !== sessionId) {
        return;
      }
      entry.sessionId = undefined;
      if (entry.references === 0) {
        entry.status = "idle";
        this.emit(entry);
        return;
      }
      entry.status = "reconnecting";
      entry.lastError = "SSH connection closed";
      this.emit(entry);
      this.scheduleReconnect(entry);
    });
    session.client.once("error", (error: Error) => {
      if (entry.sessionId === sessionId && entry.status === "connected") {
        entry.status = "degraded";
        entry.lastError = error.message;
        this.emit(entry);
      }
    });
  }

  private scheduleReconnect(entry: ProfileEntry): void {
    if (entry.reconnectTimer || entry.references === 0) {
      return;
    }
    const maxDelay =
      this.reconnectDelaysMs[
        Math.min(entry.reconnectAttempt, this.reconnectDelaysMs.length - 1)
      ] ?? DEFAULT_RECONNECT_DELAYS_MS.at(-1)!;
    entry.reconnectAttempt += 1;
    // Full Jitter prevents many restored workspaces from reconnecting together.
    const delay = Math.floor(this.random() * (maxDelay + 1));
    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = undefined;
      if (entry.references === 0 || entry.sessionId) {
        return;
      }
      this.reconnect(entry.profileId);
    }, delay);
  }

  private stop(entry: ProfileEntry, status: "idle"): void {
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = undefined;
    }
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    const sessionId = entry.sessionId;
    // Clear references before ending the transport: ssh2 emits close
    // asynchronously and must not turn an intentional idle close into a retry.
    entry.references = 0;
    if (sessionId) {
      disconnectSsh(sessionId);
    }
    entry.sessionId = undefined;
    entry.status = status;
    entry.lastError = undefined;
    this.emit(entry);
  }
}

export const sshConnectionManager = new SshConnectionManager();
