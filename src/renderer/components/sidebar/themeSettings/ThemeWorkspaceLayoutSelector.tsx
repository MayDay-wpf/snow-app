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
}[] = [
  {
    value: "classic",
    labelKey: "settings.workspaceLayoutClassic",
    defaultLabel: "Classic",
  },
  {
    value: "workspace",
    labelKey: "settings.workspaceLayoutWorkspace",
    defaultLabel: "Workspace",
  },
];

/** 经典模式：完整项目树侧栏 + 单会话顶栏。 */
function ClassicThumbnail(): React.JSX.Element {
  return (
    <svg
      width="48"
      height="32"
      viewBox="0 0 48 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect
        x="0.5"
        y="0.5"
        width="47"
        height="31"
        rx="3.5"
        fill="var(--app-bg)"
        stroke="var(--border-color)"
      />
      <rect
        x="4"
        y="4"
        width="11"
        height="24"
        rx="2"
        fill="var(--bg-secondary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <rect
        x="17"
        y="4"
        width="27"
        height="24"
        rx="2"
        fill="var(--bg-primary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <path d="M17 9.5H44" stroke="var(--border-color)" strokeWidth="0.5" />
    </svg>
  );
}

/** 工作台模式：顶部工作 Tab + 精简工作集 + 主画布 + 底部工具坞。 */
function WorkspaceThumbnail(): React.JSX.Element {
  return (
    <svg
      width="48"
      height="32"
      viewBox="0 0 48 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <rect
        x="0.5"
        y="0.5"
        width="47"
        height="31"
        rx="3.5"
        fill="var(--app-bg)"
        stroke="var(--border-color)"
      />
      <rect
        x="4"
        y="4"
        width="40"
        height="5"
        rx="1.5"
        fill="var(--bg-secondary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <path d="M16 4.5V8.5" stroke="var(--border-color)" strokeWidth="0.5" />
      <rect
        x="4"
        y="11"
        width="9"
        height="13.5"
        rx="1.5"
        fill="var(--bg-secondary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <rect
        x="15"
        y="11"
        width="29"
        height="13.5"
        rx="1.5"
        fill="var(--bg-primary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
      <rect
        x="4"
        y="26.5"
        width="40"
        height="2.5"
        rx="1"
        fill="var(--bg-secondary)"
        stroke="var(--border-color)"
        strokeWidth="0.5"
      />
    </svg>
  );
}

const THUMBNAILS: Record<WorkspaceLayoutMode, () => React.JSX.Element> = {
  classic: ClassicThumbnail,
  workspace: WorkspaceThumbnail,
};

export function ThemeWorkspaceLayoutSelector({
  mode,
  onChange,
}: ThemeWorkspaceLayoutSelectorProps): React.JSX.Element {
  const { t } = useI18n();

  return (
    <div
      className="theme-mode-selector theme-mode-selector-even"
      role="radiogroup"
    >
      {LAYOUT_OPTIONS.map((option) => {
        const isActive = mode === option.value;
        const Thumbnail = THUMBNAILS[option.value];
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={isActive}
            className={`theme-mode-option ${isActive ? "active" : ""}`}
            onClick={() => onChange(option.value)}
          >
            <Thumbnail />
            <span className="theme-mode-option-label">
              {t(option.labelKey, { defaultValue: option.defaultLabel })}
            </span>
          </button>
        );
      })}
    </div>
  );
}
