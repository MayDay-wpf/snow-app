import {
  normalizeSshIdleTimeoutSecs,
  SSH_IDLE_TIMEOUT_SETTING,
} from "../../shared/sshConnectionSettings";
import { native } from "../native/nativeBridge";
import { sshConnectionManager } from "./sshConnectionManager";

/** 把设置值（秒；0 表示不自动断开）同步到连接管理器。 */
export const applySshIdleTimeoutSetting = (raw: string | null): void => {
  sshConnectionManager.setIdleTimeoutMs(
    normalizeSshIdleTimeoutSecs(raw) * 1_000,
  );
};

/** 启动时读取一次设置；读取失败保持默认时长。 */
export const loadSshIdleTimeoutSetting = async (): Promise<void> => {
  try {
    applySshIdleTimeoutSetting(
      await native.getSystemSettingValue(SSH_IDLE_TIMEOUT_SETTING),
    );
  } catch {
    // 保持默认值
  }
};
