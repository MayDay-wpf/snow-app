import { CircleArrowUp } from "lucide-react";

import { useI18n } from "../../../../i18n";
import { formatBadgeCount } from "../../../../utils/formatBadgeCount";
import { AnimatedMemoIcon } from "../../../icons/AnimatedMemoIcon";
import { AnimatedPluginsIcon } from "../../../icons/AnimatedPluginsIcon";
import { AnimatedProjectMemoryIcon } from "../../../icons/AnimatedProjectMemoryIcon";
import { AnimatedScheduledTasksIcon } from "../../../icons/AnimatedScheduledTasksIcon";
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
      icon: (
        <AnimatedMemoIcon
          size={16}
          strokeWidth={1.8}
          hoverScope=".ws-tool-dock-item"
        />
      ),
    },
    {
      view: "memory",
      label: t("sidebar.toolDockMemory"),
      count: normalizeCount(memoryCount),
      icon: (
        <AnimatedProjectMemoryIcon
          size={16}
          strokeWidth={1.8}
          hoverScope=".ws-tool-dock-item"
        />
      ),
    },
    {
      view: "scheduled-tasks",
      label: t("sidebar.toolDockTasks"),
      count: normalizeCount(activeScheduledTaskCount),
      icon: (
        <AnimatedScheduledTasksIcon
          size={16}
          strokeWidth={1.8}
          hoverScope=".ws-tool-dock-item"
        />
      ),
    },
    {
      view: "plugins",
      label: t("sidebar.toolDockPlugins"),
      count: normalizeCount(enabledPluginCount),
      icon: (
        <AnimatedPluginsIcon
          size={16}
          strokeWidth={1.8}
          hoverScope=".ws-tool-dock-item"
        />
      ),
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
            aria-label={accessibleLabel}
            aria-pressed={isActive}
          >
            <span className="ws-tool-dock-icon">
              {item.icon}
              {item.showUpdate ? (
                <span className="ws-tool-dock-update" aria-hidden="true">
                  <CircleArrowUp size={10} />
                </span>
              ) : null}
              {item.count > 0 ? (
                <span className="ws-tool-dock-badge" aria-hidden="true">
                  {formatBadgeCount(item.count)}
                </span>
              ) : null}
            </span>
            <span className="ws-tool-dock-label">{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}
