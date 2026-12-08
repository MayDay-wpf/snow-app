import { Brain, CircleArrowUp, Clock3, Puzzle, StickyNote } from "lucide-react";

import { useI18n } from "../../../../i18n";
import type { FeaturePageView } from "../../../featurePages";
import type { MainContentView } from "../../../mainContent/types";
import "./workspaceSidebar.css";

type SidebarToolDockProps = {
  activeMainView: MainContentView;
  pendingMemoCount: number;
  memoryCount: number;
  activeScheduledTaskCount: number;
  enabledPluginCount: number;
  pluginUpdateCount: number;
  onSelectView: (view: FeaturePageView) => void;
};

type DockItem = {
  view: FeaturePageView;
  label: string;
  count: number;
  icon: React.ReactNode;
  showUpdate?: boolean;
};

const normalizeCount = (value: number): number =>
  Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

const formatCount = (value: number): string =>
  value > 99 ? "99+" : `${value}`;

export function SidebarToolDock({
  activeMainView,
  pendingMemoCount,
  memoryCount,
  activeScheduledTaskCount,
  enabledPluginCount,
  pluginUpdateCount,
  onSelectView,
}: SidebarToolDockProps): React.JSX.Element {
  const { t } = useI18n();

  const items: DockItem[] = [
    {
      view: "memo",
      label: t("sidebar.toolDockMemo"),
      count: normalizeCount(pendingMemoCount),
      icon: <StickyNote size={16} aria-hidden="true" />,
    },
    {
      view: "memory",
      label: t("sidebar.toolDockMemory"),
      count: normalizeCount(memoryCount),
      icon: <Brain size={16} aria-hidden="true" />,
    },
    {
      view: "scheduled-tasks",
      label: t("sidebar.toolDockTasks"),
      count: normalizeCount(activeScheduledTaskCount),
      icon: <Clock3 size={16} aria-hidden="true" />,
    },
    {
      view: "plugins",
      label: t("sidebar.toolDockPlugins"),
      count: normalizeCount(enabledPluginCount),
      icon: <Puzzle size={16} aria-hidden="true" />,
      showUpdate: normalizeCount(pluginUpdateCount) > 0,
    },
  ];

  return (
    <div className="ws-tool-dock">
      {items.map((item) => {
        const isActive = activeMainView === item.view;
        const accessibleLabel =
          item.count > 0 ? `${item.label} (${item.count})` : item.label;
        return (
          <button
            key={item.view}
            type="button"
            className={`ws-tool-dock-item${isActive ? " is-active" : ""}`}
            onClick={() => onSelectView(item.view)}
            title={item.label}
            aria-label={accessibleLabel}
            aria-pressed={isActive}
          >
            <span className="ws-tool-dock-icon">
              {item.icon}
              {item.count > 0 ? (
                <span className="ws-tool-dock-badge" aria-hidden="true">
                  {formatCount(item.count)}
                </span>
              ) : null}
            </span>
            {item.showUpdate ? (
              <span className="ws-tool-dock-update" aria-hidden="true">
                <CircleArrowUp size={10} />
              </span>
            ) : null}
            <span className="ws-tool-dock-label">{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}
