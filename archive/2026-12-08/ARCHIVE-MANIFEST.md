# 2026-12-08 归档记录

以下文件已在三期「工作台 / 原版经典布局切换」中迁回正式源码目录，`archive` 下不再保留副本：

- `src/renderer/components/sidebar/mainSidebar/tree/SidebarProjectTree.tsx`
- `src/renderer/components/sidebar/mainSidebar/tree/TreeCollectionNode.tsx`
- `src/renderer/components/sidebar/mainSidebar/tree/TreeProjectNode.tsx`
- `src/renderer/components/sidebar/mainSidebar/tree/TreeProjectChats.tsx`
- `src/renderer/components/sidebar/mainSidebar/WorkspaceDirectoryList.tsx`
- `src/renderer/components/sidebar/mainSidebar/sidebarDisplayMode.ts`
- `src/renderer/components/sidebar/mainSidebar/projects/useDirectoryPagination.ts`
- `src/renderer/components/sidebar/mainSidebar/projects/useProjectsSectionLayout.ts`
- `src/renderer/components/sidebar/mainSidebar/chats/CrossProjectNotificationList.tsx`

原版 `MainSidebarContent`、`ProjectsSection`、`ChatsSection` 由 `main` 分支历史恢复为 `ClassicSidebarContent.tsx` 及对应经典侧栏组件，与新版 `WorkspaceSidebarContent.tsx`、`WorkspaceProjectsSection.tsx`、`WorkspaceChatsSection.tsx` 并存，通过布局模式切换。
