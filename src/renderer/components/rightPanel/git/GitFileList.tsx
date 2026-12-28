import {
  ChevronDown,
  ChevronRight,
  Copy,
  EyeOff,
  FileMinus,
  FilePlus,
  FileEdit,
  FileText,
  FileX,
  FolderOpen,
  Plus,
  Search,
  Terminal as TerminalIcon,
  Undo2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitFileStatus } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { getFileTypeIcon } from "../../../utils/fileIcons";
import { ContextMenu, type ContextMenuItem } from "../../common/ContextMenu";
import type { GitConfirmAnchor } from "./GitConfirmBubble";
import { isConflictFile } from "./conflictUtils";
import {
  GIT_FILE_ROW_HEIGHT,
  useGitFileListViewport,
} from "./useGitFileListViewport";
import "./GitFileListExtra.css";

type GitFileListProps = {
  repoPath: string;
  files: GitFileStatus[];
  section: "staged" | "unstaged";
  /** 承载本列表的滚动容器：只渲染落在其可视区域内的行。 */
  scrollRef: React.RefObject<HTMLDivElement | null>;
  selectedPaths: Set<string>;
  actionInProgress: string | null;
  /** 文件展示方式：平铺列表或按目录分组的树。 */
  viewMode?: "list" | "tree";
  onFileSelect: (
    file: GitFileStatus,
    e: React.MouseEvent,
    section: "staged" | "unstaged",
  ) => void;
  /** 双击文件行打开差异面板。 */
  onFileOpenDiff?: (
    file: GitFileStatus,
    section: "staged" | "unstaged",
  ) => void;
  onStageToggle: (
    files: GitFileStatus[],
    section: "staged" | "unstaged",
  ) => void;
  onStageAll?: () => void;
  onUnstageAll?: () => void;
  /** 放弃变更区全部修改（需上层弹二次确认浮层）。 */
  onDiscardAll?: (anchor: GitConfirmAnchor) => void;
  onDiscard?: (files: GitFileStatus[]) => void;
  onOpenFile?: (file: GitFileStatus) => void;
  /** 在文件所在目录打开终端。 */
  onOpenTerminal?: (cwd: string) => void;
};

const getStatusIcon = (status: string): React.ReactNode => {
  switch (status) {
    case "A":
      return <FilePlus size={13} strokeWidth={1.8} />;
    case "M":
      return <FileEdit size={13} strokeWidth={1.8} />;
    case "D":
      return <FileX size={13} strokeWidth={1.8} />;
    case "U":
      return <FileMinus size={13} strokeWidth={1.8} />;
    case "R":
      return <FileEdit size={13} strokeWidth={1.8} />;
    case "C":
      return <FilePlus size={13} strokeWidth={1.8} />;
    default:
      return <FileEdit size={13} strokeWidth={1.8} />;
  }
};

const getStatusColor = (status: string, conflict = false): string => {
  if (conflict) {
    return "git-status-conflict";
  }
  switch (status) {
    case "A":
      return "git-status-add";
    case "M":
      return "git-status-modify";
    case "D":
      return "git-status-delete";
    case "U":
      return "git-status-untracked";
    case "R":
      return "git-status-rename";
    default:
      return "git-status-modify";
  }
};

const getStatusLabel = (status: string, conflict = false): string => {
  if (conflict) {
    return "!";
  }
  switch (status) {
    case "A":
      return "A";
    case "M":
      return "M";
    case "D":
      return "D";
    case "U":
      return "U";
    case "R":
      return "R";
    case "C":
      return "C";
    default:
      return status;
  }
};

/** 分区显示码：暂存区看索引态、变更区看工作区态。
 *  同一个条目（如 AD：索引新增 + 工作区删除）在两侧含义不同，
 *  不能用后端合成的单一 status 判断。 */
const getSectionStatus = (
  file: GitFileStatus,
  section: "staged" | "unstaged",
): string => {
  if (section === "staged") {
    return file.indexStatus.trim() || file.status;
  }
  const workdir = file.workdirStatus;
  if (workdir === "?") {
    return "U";
  }
  if (workdir === "!") {
    return "I";
  }
  return workdir.trim() || file.status;
};

type GitTreeFolder = {
  name: string;
  path: string;
  children: GitTreeFolder[];
  file?: GitFileStatus;
  /** 子树内的文件数，构建时累加，避免渲染时递归统计。 */
  fileCount: number;
};

const buildFileTree = (files: GitFileStatus[]): GitTreeFolder[] => {
  const root: GitTreeFolder = {
    name: "",
    path: "",
    children: [],
    fileCount: 0,
  };
  // 按路径索引已建节点：上万文件同处一个目录时，逐个 find 子节点是平方级开销。
  const nodesByPath = new Map<string, GitTreeFolder>();
  for (const file of files) {
    const segments = file.path.split(/[/\\]+/).filter(Boolean);
    let current = root;
    let acc = "";
    segments.forEach((segment, index) => {
      acc = acc ? `${acc}/${segment}` : segment;
      let child = nodesByPath.get(acc);
      if (!child) {
        child = { name: segment, path: acc, children: [], fileCount: 0 };
        nodesByPath.set(acc, child);
        current.children.push(child);
      }
      child.fileCount += 1;
      if (index === segments.length - 1) {
        child.file = file;
      }
      current = child;
    });
  }
  const sortNodes = (nodes: GitTreeFolder[]): void => {
    nodes.sort((a, b) => {
      const aIsFolder = a.file === undefined;
      const bIsFolder = b.file === undefined;
      if (aIsFolder !== bIsFolder) {
        return aIsFolder ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
    for (const node of nodes) {
      sortNodes(node.children);
    }
  };
  sortNodes(root.children);
  return root.children;
};

type GitTreeRow =
  | { kind: "folder"; node: GitTreeFolder; depth: number; isExpanded: boolean }
  | { kind: "file"; file: GitFileStatus; depth: number };

const flattenTree = (
  nodes: GitTreeFolder[],
  collapsedDirs: Set<string>,
  depth = 0,
  rows: GitTreeRow[] = [],
): GitTreeRow[] => {
  for (const node of nodes) {
    if (node.file) {
      rows.push({ kind: "file", file: node.file, depth });
      continue;
    }
    const isExpanded = !collapsedDirs.has(node.path);
    rows.push({ kind: "folder", node, depth, isExpanded });
    if (isExpanded) {
      flattenTree(node.children, collapsedDirs, depth + 1, rows);
    }
  }
  return rows;
};

const INDENT_STEP = 14;
const INDENT_BASE = 12;
const treeIndent = (depth: number): React.CSSProperties | undefined =>
  depth > 0 ? { paddingLeft: INDENT_BASE + depth * INDENT_STEP } : undefined;

export const GitFileList = ({
  repoPath,
  files,
  section,
  scrollRef,
  selectedPaths,
  actionInProgress,
  viewMode = "list",
  onFileSelect,
  onFileOpenDiff,
  onStageToggle,
  onStageAll,
  onUnstageAll,
  onDiscardAll,
  onDiscard,
  onOpenFile,
  onOpenTerminal,
}: GitFileListProps): React.JSX.Element => {
  const { t } = useI18n();
  const isStaged = section === "staged";
  const headerLabel = isStaged ? t("git.stagedChanges") : t("git.changes");
  const headerCount = files.length;
  const [filterQuery, setFilterQuery] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [diffStats, setDiffStats] = useState<
    Map<string, { additions: number; deletions: number }>
  >(() => new Map());
  const prevRepoRef = useRef(repoPath);

  // 变更统计：文件变化后 300ms 防抖拉取，失败静默。
  useEffect(() => {
    if (prevRepoRef.current !== repoPath) {
      prevRepoRef.current = repoPath;
      setDiffStats(new Map());
      setAddError(null);
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void window.snow
        .gitDiffStats(repoPath)
        .then((stats) => {
          if (cancelled) {
            return;
          }
          const next = new Map<
            string,
            { additions: number; deletions: number }
          >();
          for (const stat of stats ?? []) {
            next.set(`${Boolean(stat.staged)}:${stat.path}`, {
              additions: stat.additions ?? 0,
              deletions: stat.deletions ?? 0,
            });
          }
          setDiffStats(next);
        })
        .catch(() => {
          // 统计失败不影响列表
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [repoPath, files]);

  const normalizedQuery = filterQuery.toLowerCase();
  const visibleFiles = useMemo(
    () =>
      normalizedQuery
        ? files.filter((f) => f.path.toLowerCase().includes(normalizedQuery))
        : files,
    [files, normalizedQuery],
  );
  const fileTree = useMemo(
    () => (viewMode === "tree" ? buildFileTree(visibleFiles) : []),
    [visibleFiles, viewMode],
  );
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  const treeRows = useMemo(
    () => flattenTree(fileTree, collapsedDirs),
    [fileTree, collapsedDirs],
  );
  // 只渲染可视区域内的行；暂存 / 批量操作仍基于完整的 files。
  const itemsRef = useRef<HTMLDivElement>(null);
  const rowCount = viewMode === "tree" ? treeRows.length : visibleFiles.length;
  const visibleRange = useGitFileListViewport(itemsRef, scrollRef, rowCount);

  const toggleDir = useCallback((path: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  }, []);

  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    file: GitFileStatus;
  } | null>(null);
  // section 标题（变更 / 已暂存的变更）右键菜单：全部暂存 / 全部取消暂存。
  const [headerContextMenu, setHeaderContextMenu] = useState<{
    x: number;
    y: number;
  } | null>(null);

  /** 将文件相对路径拼成仓库绝对路径（兼容 Windows 反斜杠与 SSH 仓库）。 */
  const resolveRepoPath = (dirPath: string): string => {
    const base = repoPath.replace(/[\\\\/]+$/, "");
    const sep = base.includes("\\\\") ? "\\\\" : "/";
    const dir = dirPath.replace(/[\\\\/]+$/, "");
    return dir ? `${base}${sep}${dir}` : base;
  };

  /** 将文件相对路径拼成仓库内的绝对文件路径（保持仓库分隔符风格）。 */
  const resolveRepoFilePath = (filePath: string): string => {
    const base = repoPath.replace(/[\\\\/]+$/, "");
    const sep = base.includes("\\\\") ? "\\\\" : "/";
    return `${base}${sep}${filePath}`;
  };

  /** 与行内按钮一致的多选语义：右键文件在选中集内时操作应用到全部选中。 */
  const getTargetFiles = (file: GitFileStatus): GitFileStatus[] => {
    if (selectedPaths.has(`${section}:${file.path}`)) {
      const selected = files.filter((f) =>
        selectedPaths.has(`${section}:${f.path}`),
      );
      return selected.length > 0 ? selected : [file];
    }
    return [file];
  };

  /** 追加目标文件到 .gitignore；失败消息显示在列表头部。 */
  const handleAddToGitignore = async (
    targets: GitFileStatus[],
  ): Promise<void> => {
    setAddError(null);
    try {
      const result = await window.snow.gitAddToGitignore(
        repoPath,
        targets.map((f) => f.path),
      );
      if (!result.success) {
        setAddError(
          result.message?.trim() ||
            t("git.addToGitignoreFailed", {
              defaultValue: "添加到 .gitignore 失败",
            }),
        );
      }
    } catch (error) {
      setAddError(
        error instanceof Error && error.message
          ? error.message
          : t("git.addToGitignoreFailed", {
              defaultValue: "添加到 .gitignore 失败",
            }),
      );
    }
  };

  const buildMenuItems = (file: GitFileStatus): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    // 已删除（D）文件在磁盘上不存在，查看类操作不可用；按分区判断，
    // AD 条目只有变更区（工作区删除）才算删除。
    const isDeleted = getSectionStatus(file, section) === "D";
    if (onOpenFile) {
      items.push({
        id: "open",
        label: t("git.openFile"),
        icon: <FileText size={13} strokeWidth={1.8} />,
        disabled: isDeleted,
        onClick: () => {
          setContextMenu(null);
          onOpenFile(file);
        },
      });
    }
    items.push({
      id: "reveal",
      label: t("git.revealInExplorer", {
        defaultValue: "Show in Explorer",
      }),
      icon: <FolderOpen size={13} strokeWidth={1.8} />,
      disabled: isDeleted,
      onClick: () => {
        setContextMenu(null);
        void window.snow
          .showItemInFolder(resolveRepoFilePath(file.path))
          .catch(() => {
            // 打开文件管理器失败时静默忽略。
          });
      },
    });
    items.push({
      id: "stage-toggle",
      separator: true,
      label: isStaged ? t("git.unstageFile") : t("git.stageFile"),
      icon: isStaged ? (
        <FileMinus size={13} strokeWidth={1.8} />
      ) : (
        <Plus size={13} strokeWidth={1.8} />
      ),
      onClick: () => {
        setContextMenu(null);
        onStageToggle(getTargetFiles(file), section);
      },
    });
    if (!isStaged && onDiscard) {
      items.push({
        id: "discard",
        label: t("git.discardFile"),
        icon: <Undo2 size={13} strokeWidth={1.8} />,
        danger: true,
        onClick: () => {
          setContextMenu(null);
          onDiscard(getTargetFiles(file));
        },
      });
    }
    if (!isStaged) {
      items.push({
        id: "add-to-gitignore",
        label: t("git.addToGitignore", {
          defaultValue: "添加到 .gitignore",
        }),
        icon: <EyeOff size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          void handleAddToGitignore(getTargetFiles(file));
        },
      });
    }
    if (onOpenTerminal) {
      items.push({
        id: "open-terminal",
        separator: true,
        label: t("git.openInTerminal", {
          defaultValue: "Open in Terminal",
        }),
        icon: <TerminalIcon size={13} strokeWidth={1.8} />,
        onClick: () => {
          setContextMenu(null);
          const lastSep = Math.max(
            file.path.lastIndexOf("/"),
            file.path.lastIndexOf("\\\\"),
          );
          const dirPath = lastSep === -1 ? "" : file.path.slice(0, lastSep + 1);
          onOpenTerminal(resolveRepoPath(dirPath));
        },
      });
    }
    items.push({
      id: "copy-relative",
      separator: true,
      label: t("git.copyRelativePath", {
        defaultValue: "Copy Relative Path",
      }),
      icon: <Copy size={13} strokeWidth={1.8} />,
      onClick: () => {
        setContextMenu(null);
        void window.snow.writeClipboardText(file.path).catch(() => {
          // 剪贴板写入失败时静默忽略。
        });
      },
    });
    items.push({
      id: "copy-absolute",
      label: t("git.copyAbsolutePath", {
        defaultValue: "Copy Absolute Path",
      }),
      icon: <Copy size={13} strokeWidth={1.8} />,
      onClick: () => {
        setContextMenu(null);
        void window.snow
          .writeClipboardText(resolveRepoFilePath(file.path))
          .catch(() => {
            // 剪贴板写入失败时静默忽略。
          });
      },
    });
    return items;
  };

  /** section 标题右键菜单：全部暂存 / 全部取消暂存（与标题栏按钮一致）。 */
  const buildHeaderMenuItems = (): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    if (isStaged) {
      items.push({
        id: "unstage-all",
        label: t("git.unstageAll"),
        icon: <FileMinus size={13} strokeWidth={1.8} />,
        onClick: () => {
          setHeaderContextMenu(null);
          onUnstageAll?.();
        },
      });
    } else {
      items.push({
        id: "stage-all",
        label: t("git.stageAll"),
        icon: <Plus size={13} strokeWidth={1.8} />,
        onClick: () => {
          setHeaderContextMenu(null);
          onStageAll?.();
        },
      });
      if (onDiscardAll) {
        items.push({
          id: "discard-all",
          label: t("git.discardAll"),
          icon: <Undo2 size={13} strokeWidth={1.8} />,
          danger: true,
          onClick: () => {
            const point = headerContextMenu;
            setHeaderContextMenu(null);
            onDiscardAll({
              left: point?.x ?? 0,
              right: point?.x ?? 0,
              bottom: point?.y ?? 0,
            });
          },
        });
      }
    }
    return items;
  };

  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(`git-collapse-${section}`) === "true";
    } catch {
      return false;
    }
  });

  const toggleCollapse = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(`git-collapse-${section}`, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const handleFileDragStart = useCallback(
    (event: React.DragEvent<HTMLDivElement>, file: GitFileStatus) => {
      const tag = {
        repoPath,
        path: file.path,
        section,
        status: getSectionStatus(file, section),
      };
      event.dataTransfer.setData("application/json", JSON.stringify(tag));
      event.dataTransfer.effectAllowed = "copy";
    },
    [repoPath, section],
  );

  const renderFileItem = (
    file: GitFileStatus,
    depth: number,
  ): React.JSX.Element => {
    const isSelected = selectedPaths.has(`${section}:${file.path}`);
    const lastSep = Math.max(
      file.path.lastIndexOf("/"),
      file.path.lastIndexOf("\\"),
    );
    const fileName = lastSep === -1 ? file.path : file.path.slice(lastSep + 1);
    const dirPath = lastSep === -1 ? "" : file.path.slice(0, lastSep + 1);
    const displayStatus = getSectionStatus(file, section);
    const conflict = isConflictFile(file);
    const stat = diffStats.get(`${isStaged}:${file.path}`);
    return (
      <div
        key={`${section}-${file.path}`}
        className={`git-file-item${isSelected ? " selected" : ""}`}
        tabIndex={-1}
        style={treeIndent(depth)}
        onClick={(e) => onFileSelect(file, e, section)}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) {
            return;
          }
          onFileOpenDiff?.(file, section);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setContextMenu({ x: e.clientX, y: e.clientY, file });
        }}
        draggable
        onDragStart={(event) => handleFileDragStart(event, file)}
      >
        <span
          className={`git-file-status ${getStatusColor(displayStatus, conflict)}`}
          title={
            conflict
              ? t("git.conflictFile", { defaultValue: "冲突" })
              : undefined
          }
        >
          {getStatusLabel(displayStatus, conflict)}
        </span>
        <span
          className={`git-file-name${displayStatus === "D" ? " deleted" : ""}`}
          title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        >
          {getFileTypeIcon(
            file.path.split("/").pop() ?? file.path,
            false,
            false,
            { size: 13, className: "git-file-type-icon" },
          )}
          {file.oldPath && (
            <>
              <span className="git-file-rename-old">{file.oldPath}</span>
              <span className="git-file-rename-arrow" aria-hidden="true">
                →
              </span>
            </>
          )}
          <span className="git-file-name-text">{fileName}</span>
          {dirPath && viewMode === "list" && (
            <span className="git-file-path">{dirPath}</span>
          )}
        </span>
        {stat && (stat.additions > 0 || stat.deletions > 0) && (
          <span className="git-file-diff-stat">
            {stat.additions > 0 && (
              <span className="git-file-stat-add">+{stat.additions}</span>
            )}
            {stat.deletions > 0 && (
              <span className="git-file-stat-del">-{stat.deletions}</span>
            )}
          </span>
        )}
        <button
          type="button"
          className="git-file-action"
          onClick={(e) => {
            e.stopPropagation();
            const filesToToggle = isSelected
              ? files.filter((f) => selectedPaths.has(`${section}:${f.path}`))
              : [file];
            onStageToggle(filesToToggle, section);
          }}
          disabled={actionInProgress !== null}
          title={isStaged ? t("git.unstageFile") : t("git.stageFile")}
        >
          <span>{isStaged ? "-" : "+"}</span>
        </button>
        {!isStaged && onDiscard && (
          <button
            type="button"
            className="git-file-action git-discard-action"
            onClick={(e) => {
              e.stopPropagation();
              const filesToDiscard = isSelected
                ? files.filter((f) => selectedPaths.has(`${section}:${f.path}`))
                : [file];
              onDiscard(filesToDiscard);
            }}
            disabled={actionInProgress !== null}
            title={t("git.discardFile")}
          >
            <Undo2 size={12} strokeWidth={1.8} />
          </button>
        )}
        {onOpenFile && (
          <button
            type="button"
            className="git-file-action git-open-action"
            onClick={(e) => {
              e.stopPropagation();
              onOpenFile(file);
            }}
            disabled={actionInProgress !== null}
            title={t("git.openFile")}
          >
            <FileText size={12} strokeWidth={1.8} />
          </button>
        )}
      </div>
    );
  };

  const renderFolderRow = (row: {
    node: GitTreeFolder;
    depth: number;
    isExpanded: boolean;
  }): React.JSX.Element => {
    const { node, depth, isExpanded } = row;
    return (
      <div
        className="git-file-item git-tree-folder-row"
        key={`dir-${node.path}`}
        style={treeIndent(depth)}
        onClick={() => toggleDir(node.path)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleDir(node.path);
          }
        }}
        title={node.path}
      >
        <span className="git-tree-chevron">
          {isExpanded ? (
            <ChevronDown size={13} strokeWidth={1.8} />
          ) : (
            <ChevronRight size={13} strokeWidth={1.8} />
          )}
        </span>
        {getFileTypeIcon(node.name, true, isExpanded, {
          size: 13,
          className: "git-file-type-icon",
        })}
        <span className="git-file-name">
          <span className="git-file-name-text">{node.name}</span>
        </span>
        <span className="git-tree-folder-count">{node.fileCount}</span>
      </div>
    );
  };

  const renderTreeRow = (row: GitTreeRow): React.JSX.Element =>
    row.kind === "folder"
      ? renderFolderRow(row)
      : renderFileItem(row.file, row.depth);

  return (
    <div className="git-file-list">
      <div className="git-file-list-header">
        <div
          className="git-file-list-title"
          onClick={toggleCollapse}
          onContextMenu={(e) => {
            if (headerCount === 0) {
              return;
            }
            e.preventDefault();
            setHeaderContextMenu({ x: e.clientX, y: e.clientY });
          }}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              toggleCollapse();
            }
          }}
          title={collapsed ? t("git.expandSection") : t("git.collapseSection")}
        >
          <ChevronDown
            size={14}
            strokeWidth={1.8}
            className={`git-file-list-chevron${collapsed ? " collapsed" : ""}`}
          />
          <span className="git-file-list-label">{headerLabel}</span>
          {headerCount > 0 && (
            <span className="git-file-list-badge">{headerCount}</span>
          )}
        </div>
        <div className="git-file-list-actions">
          {isStaged
            ? headerCount > 0 && (
                <button
                  type="button"
                  className="git-file-list-action"
                  onClick={onUnstageAll}
                  disabled={actionInProgress !== null}
                  title={t("git.unstageAll")}
                >
                  <span>{"-"}</span>
                </button>
              )
            : headerCount > 0 && (
                <>
                  <button
                    type="button"
                    className="git-file-list-action"
                    onClick={onStageAll}
                    disabled={actionInProgress !== null}
                    title={t("git.stageAll")}
                  >
                    <Plus size={13} strokeWidth={1.8} />
                  </button>
                  {onDiscardAll && (
                    <button
                      type="button"
                      className="git-file-list-action danger"
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        onDiscardAll({
                          left: rect.left,
                          right: rect.right,
                          bottom: rect.bottom,
                        });
                      }}
                      disabled={actionInProgress !== null}
                      title={t("git.discardAll")}
                    >
                      <Undo2 size={13} strokeWidth={1.8} />
                    </button>
                  )}
                </>
              )}
        </div>
      </div>
      {addError && (
        <div className="git-file-list-error" role="alert">
          <span className="git-file-list-error-text" title={addError}>
            {addError}
          </span>
          <button
            type="button"
            className="git-file-list-error-close"
            onClick={() => setAddError(null)}
            title={t("common.close", { defaultValue: "关闭" })}
            aria-label={t("common.close", { defaultValue: "关闭" })}
          >
            <X size={12} strokeWidth={1.8} />
          </button>
        </div>
      )}
      {!collapsed && (files.length > 0 || filterQuery !== "") && (
        <div className="git-file-list-filter">
          <div className="git-file-list-filter-box">
            <Search
              size={12}
              strokeWidth={1.8}
              className="git-file-list-filter-icon"
            />
            <input
              type="text"
              className="git-file-list-filter-input"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filterQuery) {
                  e.stopPropagation();
                  setFilterQuery("");
                }
              }}
              placeholder={t("git.filterFilesPlaceholder", {
                defaultValue: "过滤文件...",
              })}
              aria-label={t("git.filterFiles", { defaultValue: "过滤文件" })}
              spellCheck={false}
            />
            {filterQuery !== "" && (
              <button
                type="button"
                className="git-file-list-filter-clear"
                onClick={() => setFilterQuery("")}
                title={t("git.clearFilter", { defaultValue: "清除过滤" })}
                aria-label={t("git.clearFilter", { defaultValue: "清除过滤" })}
              >
                <X size={12} strokeWidth={1.8} />
              </button>
            )}
          </div>
        </div>
      )}
      <div className={`git-file-list-body${collapsed ? " collapsed" : ""}`}>
        <div className="git-file-list-body-inner">
          {files.length === 0 ? (
            <div className="git-file-list-empty">
              {isStaged ? t("git.noStagedChanges") : t("git.noChanges")}
            </div>
          ) : visibleFiles.length === 0 ? (
            <div className="git-file-list-empty">
              {t("git.noMatchingFiles", { defaultValue: "无匹配文件" })}
            </div>
          ) : (
            <div
              ref={itemsRef}
              className="git-file-list-items"
              style={{
                height: rowCount * GIT_FILE_ROW_HEIGHT,
                paddingTop: visibleRange.start * GIT_FILE_ROW_HEIGHT,
              }}
            >
              {viewMode === "tree"
                ? treeRows
                    .slice(visibleRange.start, visibleRange.end)
                    .map((row) => renderTreeRow(row))
                : visibleFiles
                    .slice(visibleRange.start, visibleRange.end)
                    .map((file) => renderFileItem(file, 0))}
            </div>
          )}
        </div>
      </div>
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildMenuItems(contextMenu.file)}
          onClose={() => setContextMenu(null)}
        />
      )}
      {headerContextMenu && (
        <ContextMenu
          x={headerContextMenu.x}
          y={headerContextMenu.y}
          items={buildHeaderMenuItems()}
          onClose={() => setHeaderContextMenu(null)}
        />
      )}
    </div>
  );
};
