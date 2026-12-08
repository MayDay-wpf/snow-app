import { useCallback, useMemo } from "react";

import type { WorkspaceDirectoryRecord } from "../../../../preload";
import {
  archiveProject,
  restoreProject,
} from "../../../workspace/projectWorkspaceStore";
import { ProjectsDialogs } from "./projects/ProjectsDialogs";
import { useProjectsWorkspace } from "./projects/useProjectsWorkspace";
import type { CrossProjectNotificationGroup } from "./useCrossProjectNotifications";
import { WorkingSetSection } from "./workspace/WorkingSetSection";

const EMPTY_SET = new Set<string>();

type ProjectsSectionProps = {
  activeDirectory?: WorkspaceDirectoryRecord | null;
  activeSessionDirectoryIds?: Set<string>;
  notificationGroups?: CrossProjectNotificationGroup[];
  onActiveDirectoryChange?: (
    directory: WorkspaceDirectoryRecord | null,
  ) => void;
  onSwitchingDirectoryChange: (isSwitchingDirectory: boolean) => void;
  onOpenSshWizard?: () => void;
  onEditSshConnection?: (directory: WorkspaceDirectoryRecord) => void;
  onOpenAllProjects: () => void;
  isLibraryView?: boolean;
};

export function ProjectsSection({
  activeDirectory: externalActiveDirectory,
  activeSessionDirectoryIds,
  notificationGroups,
  onActiveDirectoryChange,
  onSwitchingDirectoryChange,
  onOpenSshWizard,
  onEditSshConnection,
  onOpenAllProjects,
  isLibraryView,
}: ProjectsSectionProps): React.JSX.Element {
  const workspace = useProjectsWorkspace({
    externalActiveDirectory,
    onActiveDirectoryChange,
    onSwitchingDirectoryChange,
    onOpenSshWizard,
  });
  const {
    workspaceDirectories,
    activeDirectory,
    collections,
    addFlow,
    removeProjectFromAllCollections,
    loadProjectCollections,
  } = workspace;

  const counts = useMemo(() => {
    const runningCountByProject: Record<string, number> = {};
    const attentionCountByProject: Record<string, number> = {};
    const completedCountByProject: Record<string, number> = {};
    for (const group of notificationGroups ?? []) {
      for (const notification of group.notifications) {
        if (notification.isStreaming) {
          runningCountByProject[group.directoryId] =
            (runningCountByProject[group.directoryId] ?? 0) + 1;
        }
        if (notification.isAttentionRequired) {
          attentionCountByProject[group.directoryId] =
            (attentionCountByProject[group.directoryId] ?? 0) + 1;
        }
        if (notification.isCompleted) {
          completedCountByProject[group.directoryId] =
            (completedCountByProject[group.directoryId] ?? 0) + 1;
        }
      }
    }
    return {
      runningCountByProject,
      attentionCountByProject,
      completedCountByProject,
    };
  }, [notificationGroups]);

  const handleMoveToCollection = useCallback(
    async (directoryId: string, collectionId: string | null): Promise<void> => {
      const target = collectionId
        ? collections.find(
            (collection) => collection.collectionId === collectionId,
          )
        : null;
      const targetMembers = target
        ? target.memberDirectoryIds.filter((id) => id !== directoryId)
        : [];
      try {
        await removeProjectFromAllCollections(directoryId);
        if (collectionId) {
          await window.snow.moveProjectToCollection(collectionId, directoryId, [
            ...targetMembers,
            directoryId,
          ]);
        }
      } catch (error) {
        console.warn("Failed to move project to collection", error);
      } finally {
        await loadProjectCollections();
      }
    },
    [collections, loadProjectCollections, removeProjectFromAllCollections],
  );

  const handleArchiveProject = useCallback(
    (directoryId: string): void => {
      archiveProject(directoryId);
      if (directoryId === activeDirectory?.directoryId) {
        onOpenAllProjects();
      }
    },
    [activeDirectory?.directoryId, onOpenAllProjects],
  );

  const handleRestoreProject = useCallback((directoryId: string): void => {
    restoreProject(directoryId);
  }, []);

  return (
    <div className="sidebar-section projects-section ws-projects-section">
      <ProjectsDialogs workspace={workspace} />
      <WorkingSetSection
        activeDirectory={activeDirectory ?? null}
        directories={workspaceDirectories}
        collections={collections}
        activeSessionDirectoryIds={activeSessionDirectoryIds ?? EMPTY_SET}
        runningCountByProject={counts.runningCountByProject}
        attentionCountByProject={counts.attentionCountByProject}
        completedCountByProject={counts.completedCountByProject}
        onOpenAllProjects={onOpenAllProjects}
        onAddProject={addFlow.openAddMenu}
        onManageProjects={() => workspace.setIsProjectGridOpen(true)}
        onEditSshConnection={onEditSshConnection}
        onMoveToCollection={handleMoveToCollection}
        onArchiveProject={handleArchiveProject}
        onRestoreProject={handleRestoreProject}
        isLibraryView={isLibraryView}
      />
    </div>
  );
}
