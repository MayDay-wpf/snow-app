/**
 * SSH 远程工作区连接的空闲回收设置（主进程与设置页共用）。
 * 持久化在 Rust 后端 system_settings 表（ssh_idle_timeout_secs）。
 */

export const SSH_IDLE_TIMEOUT_SETTING = "ssh_idle_timeout_secs";

export const SSH_IDLE_TIMEOUT_SETTING_NAME = "SSH 远程连接";

export const SSH_IDLE_TIMEOUT_DEFAULT_SECS = 30;

/** 0 表示连接不再自动断开。 */
export const SSH_IDLE_TIMEOUT_MIN_SECS = 0;

export const SSH_IDLE_TIMEOUT_MAX_SECS = 3600;

/** 校验设置值：非法回退默认，越界截断。 */
export const normalizeSshIdleTimeoutSecs = (raw: string | null): number => {
  const parsed = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(parsed)) {
    return SSH_IDLE_TIMEOUT_DEFAULT_SECS;
  }
  return Math.min(
    SSH_IDLE_TIMEOUT_MAX_SECS,
    Math.max(SSH_IDLE_TIMEOUT_MIN_SECS, parsed),
  );
};
