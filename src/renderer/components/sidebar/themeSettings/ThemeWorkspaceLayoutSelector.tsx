import { PanelLeft, PanelsTopLeft, type LucideIcon } from "lucide-react";
import { useI18n } from "../../../i18n";
import type { WorkspaceLayoutMode } from "../../../workspace/workspaceLayoutStore";

type ThemeWorkspaceLayoutSelectorProps = {
  mode: WorkspaceLayoutMode;
  onChange: (mode: WorkspaceLayoutMode) => void;
};

const LAYOUT_OPTIONS: {
  value: WorkspaceLayoutMode;
  labelKey: string;
  defaultLabel: string;
  descriptionKey: string;
  defaultDescription: string;
  Icon: LucideIcon;
}[] = [
  {
    value: "workspace",
    labelKey: "settings.workspaceLayoutWorkspace",
    defaultLabel: "Workspace",
    descriptionKey: "settings.workspaceLayoutWorkspaceDesc",
    defaultDescription:
      "Multi-project tabs, working set, tool dock and project library",
    Icon: PanelsTopLeft,
  },
  {
    value: "classic",
    labelKey: "settings.workspaceLayoutClassic",
    defaultLabel: "Classic",
    descriptionKey: "settings.workspaceLayoutClassicDesc",
    defaultDescription:
      "Collection tree, More menu, running group and single-session top bar",
    Icon: PanelLeft,
  },
];

export function ThemeWorkspaceLayoutSelector({
  mode,
  onChange,
}: ThemeWorkspaceLayoutSelectorProps): React.JSX.Element {
  const { t } = useI18n();

  return (
    <div className="theme-mode-selector" role="radiogroup">
      {LAYOUT_OPTIONS.map((option) => {
        const isActive = mode === option.value;
        const Icon = option.Icon;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={isActive}
            className={`theme-mode-option ${isActive ? "active" : ""}`}
            onClick={() => onChange(option.value)}
          >
            <Icon size={18} strokeWidth={1.9} aria-hidden="true" />
            <span className="theme-mode-option-label">
              {t(option.labelKey, { defaultValue: option.defaultLabel })}
            </span>
            <span className="theme-mode-option-desc">
              {t(option.descriptionKey, {
                defaultValue: option.defaultDescription,
              })}
            </span>
          </button>
        );
      })}
    </div>
  );
}
