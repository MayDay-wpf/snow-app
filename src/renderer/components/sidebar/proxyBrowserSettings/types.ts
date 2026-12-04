import type {
  ProxyBrowserSettings,
  ProxyProfile,
  ProxyProtocol,
} from "../../../../preload";

/** 编辑表单中的代理条目：端口用字符串保存，便于输入过程留空。 */
export type ProxyProfileForm = {
  id: string;
  name: string;
  protocol: ProxyProtocol;
  host: string;
  port: string;
  requiresAuth: boolean;
  username: string;
  password: string;
  enabled: boolean;
};

export type ProxyBrowserSettingsForm = {
  proxies: ProxyProfileForm[];
  browserPath: string;
  browserDebugPort: string;
  /** 勾选的搜索引擎 id（多选，至少一个）。 */
  searchEngines: string[];
  /** textarea 文本：每行一条正则表达式。 */
  blockedPatternsText: string;
};

export type ProxyBrowserSettingsValue = ProxyBrowserSettings;
export type ProxyProfileValue = ProxyProfile;
