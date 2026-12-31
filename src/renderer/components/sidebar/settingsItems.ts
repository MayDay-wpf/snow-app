import {
  Braces,
  ChartColumn,
  Compass,
  Database,
  EyeOff,
  FileClock,
  FishingHook,
  GitBranch,
  Globe,
  Images,
  Keyboard,
  List,
  MessageSquareText,
  Palette,
  PawPrint,
  Plug,
  ScrollText,
  Settings2,
  Sparkles,
  ShieldAlert,
  SlashSquare,
  Smartphone,
  Terminal,
  Users,
} from "lucide-react";

import { McpLogo } from "../icons/mcpLogo";
import type { MainContentView } from "../mainContent/types";

export type SettingsItem = {
  id: string;
  icon: React.ComponentType<{
    size?: number;
    strokeWidth?: number;
    className?: string;
  }>;
  labelKey: string;
  defaultLabel: string;
  view: MainContentView;
};

export const SETTINGS_ITEMS: SettingsItem[] = [
  {
    id: "general",
    icon: Settings2,
    labelKey: "settings.generalSettings",
    defaultLabel: "General settings",
    view: "general-settings",
  },
  {
    id: "api",
    icon: Plug,
    labelKey: "settings.apiSettings",
    defaultLabel: "API settings",
    view: "api-settings",
  },
  {
    id: "imagelibrary",
    icon: Images,
    labelKey: "settings.imageLibrary",
    defaultLabel: "Image library",
    view: "image-library",
  },
  {
    id: "proxy",
    icon: Globe,
    labelKey: "settings.proxySettings",
    defaultLabel: "Proxy and search engine",
    view: "proxy-browser-settings",
  },
  {
    id: "codebase",
    icon: Database,
    labelKey: "settings.codebaseSettings",
    defaultLabel: "Codebase settings",
    view: "codebase-settings",
  },
  {
    id: "git",
    icon: GitBranch,
    labelKey: "settings.gitSettings",
    defaultLabel: "Git settings",
    view: "git-settings",
  },
  {
    id: "systemprompt",
    icon: MessageSquareText,
    labelKey: "settings.systemPromptSettings",
    defaultLabel: "System prompt",
    view: "system-prompt-settings",
  },
  {
    id: "personalization",
    icon: ScrollText,
    labelKey: "settings.personalizationSettings",
    defaultLabel: "Personalization",
    view: "personalization-settings",
  },
  {
    id: "customheaders",
    icon: List,
    labelKey: "settings.customHeadersSettings",
    defaultLabel: "Custom headers",
    view: "custom-headers-settings",
  },
  {
    id: "mcp",
    icon: McpLogo,
    labelKey: "settings.mcpSettings",
    defaultLabel: "MCP settings",
    view: "mcp-settings",
  },
  {
    id: "lsp",
    icon: Braces,
    labelKey: "settings.lspSettings",
    defaultLabel: "LSP settings",
    view: "lsp-settings",
  },
  {
    id: "skills",
    icon: Sparkles,
    labelKey: "settings.skillsSettings",
    defaultLabel: "Skills settings",
    view: "skills-settings",
  },
  {
    id: "subagent",
    icon: Users,
    labelKey: "settings.subAgentSettings",
    defaultLabel: "Sub-agent settings",
    view: "sub-agent-settings",
  },
  {
    id: "sensitive-commands",
    icon: ShieldAlert,
    labelKey: "settings.sensitiveCommands",
    defaultLabel: "Sensitive commands",
    view: "sensitive-command-settings",
  },
  {
    id: "custom-commands",
    icon: SlashSquare,
    labelKey: "settings.customCommandsTitle",
    defaultLabel: "Custom commands",
    view: "custom-commands-settings",
  },
  {
    id: "hooks",
    icon: FishingHook,
    labelKey: "settings.hooksSettings",
    defaultLabel: "Hooks settings",
    view: "hooks-settings",
  },
  {
    id: "theme",
    icon: Palette,
    labelKey: "settings.themeSettings",
    defaultLabel: "Theme settings",
    view: "theme-settings",
  },
  {
    id: "terminal",
    icon: Terminal,
    labelKey: "settings.terminalSettings",
    defaultLabel: "Terminal settings",
    view: "terminal-settings",
  },
  {
    id: "browser",
    icon: Compass,
    labelKey: "settings.browserSettings",
    defaultLabel: "Browser settings",
    view: "browser-settings",
  },
  {
    id: "keyboard-shortcuts",
    icon: Keyboard,
    labelKey: "settings.keyboardShortcutsSettings",
    defaultLabel: "Keyboard shortcuts",
    view: "keyboard-shortcuts-settings",
  },
  {
    id: "pets",
    icon: PawPrint,
    labelKey: "settings.pets",
    defaultLabel: "Desktop pet",
    view: "pets-settings",
  },
  {
    id: "privacy",
    icon: EyeOff,
    labelKey: "settings.privacySettings",
    defaultLabel: "Privacy settings",
    view: "privacy-settings",
  },
  {
    id: "remote-control",
    icon: Smartphone,
    labelKey: "settings.remoteControl",
    defaultLabel: "手机远控",
    view: "remote-control-settings",
  },
  {
    id: "usage",
    icon: ChartColumn,
    labelKey: "settings.usageSettings",
    defaultLabel: "Usage statistics",
    view: "usage-settings",
  },
  {
    id: "system-logs",
    icon: FileClock,
    labelKey: "settings.systemLogs",
    defaultLabel: "System logs",
    view: "system-logs",
  },
];

/**
 * Set of all MainContentView values backed by a settings panel. Used to detect
 * when the active view is a settings page (e.g. to reset to chat on exit).
 *
 * browser-devices 是浏览器设置面板内部的「显示尺寸设备」tab（不单独出现在
 * 侧栏列表），菜单「自定义设备…」以独立 view 直达，这里放行侧栏路由。
 * imagegen-settings 是 API 设置页内的「图像生成」tab（绘图面板与 app-control
 * openSettings 直达），侧栏高亮「API 设置」。
 */
export const SETTINGS_VIEW_IDS: ReadonlySet<MainContentView> = new Set([
  ...SETTINGS_ITEMS.map((item) => item.view),
  "browser-devices",
  "imagegen-settings",
]);
