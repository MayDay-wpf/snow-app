import { useWorkspaceLayoutMode } from "../../workspace/workspaceLayoutStore";
import { ClassicSidebarContent } from "./ClassicSidebarContent";
import { WorkspaceSidebarContent } from "./WorkspaceSidebarContent";
import type { SidebarContentProps } from "./types";

export function MainSidebarContent(
  props: SidebarContentProps,
): React.JSX.Element {
  const layoutMode = useWorkspaceLayoutMode();
  return layoutMode === "classic" ? (
    <ClassicSidebarContent {...props} />
  ) : (
    <WorkspaceSidebarContent {...props} />
  );
}
