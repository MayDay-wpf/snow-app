# 27-Workspace Layout and Project Library

> Applies to the desktop app. Snow App provides two interface layouts: **Workspace** and **Classic**. Workspace is the default. Switching only changes the renderer layout; it never migrates, clears, or rewrites projects, conversations, collections, archive state, tags, or usage history.

## 1. Switch Layout

1. Open **Settings → Theme Settings**.
2. Choose one of the following under **Interface layout**:
   - **Workspace (default)**: multi-project work tabs at the top, a compact working-set sidebar, global running sessions, current-project conversations, a bottom tool dock, and the project library on the main canvas.
   - **Classic**: the full collection/project tree, an expandable **More** menu, cross-project notification/running groups, and a single-session top bar.
3. The change takes effect immediately; no restart is required.

The layout mode is stored in localStorage under `snow.workspace.layoutMode.v1` and defaults to `workspace`. It is not written to SQLite and does not change the database schema. The following data is preserved while switching:

- tab list, active tab, and MRU order;
- pinned projects, archived projects, and project tags;
- Frecency records;
- projects, conversations, collections, archive state, and message history.

If the main canvas is showing the project library when you switch to Classic, the app falls back to chat. An open quick-switch palette is closed. Switching back to Workspace restores the existing tab list and workspace shortcuts.

## 2. Workspace Mode

### 2.1 Top Work Tabs

- A tab shows `[status dot] project name · conversation title`.
- When a project has only one tab, only the project name is shown and the full title is available in the tooltip. The conversation title is appended only when the same project has multiple tabs.
- Status dots: orange means waiting for approval; blue-green breathing means running in the background; green means just finished; a collection color or gray means idle. Background session state is aggregated onto the project tab.
- The `+` button to the right of the tabs opens the quick-switch palette in **Open project in new tab** mode. When tabs overflow, the button stays pinned to the right edge of the scroll container.
- Close buttons, middle-click close, horizontal scrolling, and scroll-into-view for the active tab are supported.
- Right-click a tab for Close, Close other tabs, Close tabs to the right, Close tabs to the left, and Close all tabs. Bulk-close entries appear only when they would close at least one other tab.
- The tab list and active index are persisted and restored after a restart.

### 2.2 Sidebar

From top to bottom:

1. **Search and new chat**: search/switch projects (`Ctrl+K`) and start a new chat in the current project.
2. **Project working set**: pinned projects, the current project, and up to three transient active/running/attention-required/just-finished projects. It supports a space/collection filter, adding a project, a context menu, and an **All projects <N> >** link at the bottom.
3. **Global running**: cross-project aggregation of attention-required, running, and just-finished conversations, ordered as attention > running > completed. Clicking an entry opens the corresponding project conversation. The section is hidden when empty.
4. **Current-project conversations**: titled **Chats · project name**, grouped into Today / Earlier, with pinning, archiving, multi-select, import, and local scrolling. Running conversations are shown in the global section instead of being duplicated here.
5. **Tool dock**: Memos, Memory, Scheduled tasks, and Plugins, with numeric badges.

A project context menu matches classic mode: pin/unpin, open in a new tab, open with, browse files, open in terminal, repo wiki, migrate, rename, edit SSH connection, unlink/link a collection member, move to a collection, remove from collection, archive/restore, and delete. Linking stays inside the owning collection: a member row only offers unlink/link and never opens a picker. The project library is the complete create/read/update/delete surface; Workspace mode does not show the old project-grid modal.

### 2.3 Project Library

Open it from:

- the sidebar's **All projects <N> >** link;
- the **Open all projects** command in the `Ctrl+K` quick-switch palette.

The toolbar contains Back to chat, the project count, Grid/List/Group by collection, Batch manage, and **+ Add project**, followed by search, collection, tag, and status filters. The default status is **Active (not archived)**; archived projects are not mixed into the first screen.

Each card has three rows:

- project name, running status dot, and Local/Remote/WSL badge;
- a compact path;
- collection dot and name, relative time, and an active-session pill.

Hovering or focusing a card reveals Pin, New tab, and More actions at the top right. The More/context menu provides Edit tags, Move to collection, Archive/Restore, and Delete record. Delete record removes only the workspace registration, not files on disk. Batch mode supports pin, archive, restore, move to collection, and clear selection.

Double-clicking a project card or list row opens that project's details (the project explorer), embedded in the sidebar or as a right-panel tab depending on the explorer placement preference. Double-clicking a project row in the sidebar working set does the same.

Archive state comes only from a project's own archive action and is never inferred from collection names: a collection named `归档项目` (or `已归档`) behaves like any other collection and keeps its members visible. Earlier builds treated members of such collections as archived; that behavior is gone, and records it wrongly wrote are not restored automatically — switch the status filter to Archived to restore them by hand. The underlying SQLite collection data is unchanged.

### 2.4 Workspace Shortcuts

| Shortcut                      | Action                           |
| ----------------------------- | -------------------------------- |
| `Ctrl+K` / `Cmd+K`            | Open the quick-switch palette    |
| `Ctrl+1` – `Ctrl+9`           | Activate work tab 1–9            |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Cycle through recently used tabs |
| `Ctrl+W` / `Cmd+W`            | Close the active work tab        |

These shortcuts work in Workspace mode even when focus is in the chat composer, a search field, or a dialog. They do not fire while an IME composition is active. `Ctrl+W` closes only the work tab, never the whole window. In the quick-switch palette, `Enter` opens the project in the current tab and `Ctrl/Cmd+Enter` opens it in a new tab.

### 2.5 Right Panel and Drafts

Switching tabs activates the corresponding project directory, so the Git, branch, and right-panel context follow the project. Each conversation keeps its own composer draft; new-chat drafts are isolated per project. Chat scroll positions are saved and restored when switching conversations or tabs.

## 3. Classic Mode

Classic restores the old sidebar and single-session top bar:

- the full project/collection tree, including archived projects;
- an expandable **More** menu at the top;
- cross-project notification and running-session groups at the bottom;
- a single-session title bar and project-directory capsule;
- the project-grid modal for rename, details, directory relinking, and other original operations.

In Classic mode:

- the multi-project tab bar is hidden;
- Workspace-only shortcuts (`Ctrl+1–9`, `Ctrl+Tab`, `Ctrl+W`, `Ctrl+K`) are silent; the original search remains on `Ctrl+F`;
- the project library is unreachable; if you switch while it is open, the app falls back to chat;
- the tab list is not rewritten by Classic; switching back to Workspace restores it.

The Workspace project library's More menu provides tags, collections, archive, and delete-record actions. For project rename and explorer details, switch to Classic and use the project tree or project grid.

## 4. Data, Recovery, and Troubleshooting

### 4.1 Storage Locations

| Data                                          | Location                                                         |
| --------------------------------------------- | ---------------------------------------------------------------- |
| Layout mode                                   | localStorage `snow.workspace.layoutMode.v1`                      |
| Tab list and active index                     | localStorage `snow.workspace.tabs.v1`                            |
| Pins, archive state, tags, space filter       | localStorage `snow.workspace.projects.v1`                        |
| Frecency                                      | localStorage `snow.workspace.frecency.v1`                        |
| Projects, conversations, collections, history | Existing SQLite and project files; unchanged by layout switching |

### 4.2 Recovery

- Switch back to Workspace: Settings → Theme Settings → Interface layout → Workspace.
- If Settings is unavailable, clear only `snow.workspace.layoutMode.v1` to return to the default Workspace layout. Do not clear `snow.workspace.tabs.v1`, `snow.workspace.projects.v1`, or `snow.workspace.frecency.v1`; doing so loses tabs, pins, archive state, tags, or usage history.
- Archive flags written by the removed name-based rule are left untouched. Restore them manually from the Archived status filter if needed.

### 4.3 Troubleshooting

- **Tabs disappeared after switching to Classic?** The tab data is still there; switch back to Workspace to restore it.
- **Workspace shortcuts do nothing?** Confirm that the current layout is Workspace; Classic intentionally disables them.
- **An old project is missing from the library?** Check whether the status filter is Active, Archived, or All, and whether the search, collection, or tag filters exclude it.
- **Project-name casing changed?** The conversation header uses the original project name. If it still looks capitalized, check for a custom theme or client script override.

## 5. Implementation Anchors

- `src/renderer/workspace/workspaceLayoutStore.ts::useWorkspaceLayoutMode`
- `src/renderer/components/sidebar/MainSidebarContent.tsx::MainSidebarContent`
- `src/renderer/components/sidebar/WorkspaceSidebarContent.tsx::WorkspaceSidebarContent`
- `src/renderer/components/sidebar/ClassicSidebarContent.tsx::ClassicSidebarContent`
- `src/renderer/components/TopBar.tsx::TopBar`
- `src/renderer/workspace/ProjectWorkspaceBridge.tsx::ProjectWorkspaceBridge`
- `src/renderer/components/TopBar/ProjectTabsBar.tsx::ProjectTabsBar`
- `src/renderer/components/projectLibrary/ProjectLibraryView.tsx::ProjectLibraryView`
- `src/renderer/components/quickSwitch/QuickSwitchPalette.tsx::QuickSwitchPalette`
