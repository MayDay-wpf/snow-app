import {
  CheckCircle2,
  CircleDot,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Shield,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type {
  GitCiStatus,
  GitCommitSignature,
  GitCommitStat,
  GitLogEntry,
  GitWorktreeInfo,
} from "../../../../preload";
import { useI18n } from "../../../i18n";
import { formatDisplayPath } from "../../../utils/formatDisplayPath";
import { imageProxyUrl } from "../../../utils/imageProxyUrl";
import { getCommitWorktrees, parseRefs } from "./gitGraphRefs";
import {
  formatAbsoluteTime,
  formatRelativeTime,
  getCommitAvatarUrl,
  getCommitWebLink,
  parseGitDate,
  REMOTE_LINK_LABEL_KEY,
} from "./gitGraphUtils";

type CommitTooltipProps = {
  commit: GitLogEntry;
  /** 悬停时按需查询到的改动统计；尚未返回时为 null（卡片不显示统计行）。 */
  stats?: GitCommitStat | null;
  worktrees: GitWorktreeInfo[];
  /** 仓库远端地址（优先 origin）：用于「在 GitHub 上打开」的提交链接。 */
  remoteUrl: string | null;
  /** 按作者邮箱反查到的 GitHub 头像（邮箱小写 → 地址）；可为空对象。 */
  authorAvatars: Record<string, string>;
  /** 悬停提交的 CI 状态；无远端 / 未查询时为 null。 */
  ciStatus?: GitCiStatus | null;
  /** 仓库路径：用于按需查询提交签名验证。 */
  repoPath: string;
  tooltipRef: React.RefObject<HTMLDivElement | null>;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
};

/** 签名验证缓存上限：超过后整体清空，避免长期运行无限增长。 */
const SIGNATURE_CACHE_MAX = 200;
/** 签名验证缓存：只缓存成功结果，失败下次悬停重试。 */
const signatureCache = new Map<string, GitCommitSignature>();

/** CI 状态文案词条（与 PrPanelDialog 共用 key）。 */
const CI_LABEL_KEYS: Record<
  GitCiStatus["state"],
  { key: string; defaultValue: string }
> = {
  success: { key: "git.ciStatusSuccess", defaultValue: "通过" },
  failure: { key: "git.ciStatusFailure", defaultValue: "失败" },
  pending: { key: "git.ciStatusPending", defaultValue: "进行中" },
  error: { key: "git.ciStatusError", defaultValue: "错误" },
  none: { key: "git.ciStatusNone", defaultValue: "无" },
};

type BodyBlock =
  | { kind: "list"; items: { text: string; depth: number }[] }
  | { kind: "text"; text: string };

/**
 * 提交正文轻量按 markdown 列表渲染：`-` / `*` / `+` 开头的行成列表项（按两空格
 * 缩进最多两级），其余非空行成段落，空行结束当前列表。正文来自 git，可能含任意
 * 用户文本，这里只做结构切分，文本一律交给 React 转义，不做 HTML 注入。
 */
const parseBodyBlocks = (body: string): BodyBlock[] => {
  const blocks: BodyBlock[] = [];
  let list: Extract<BodyBlock, { kind: "list" }> | null = null;

  for (const rawLine of body.split(/\r?\n/)) {
    const item = /^([ \t]*)[-*+]\s+(.*)$/.exec(rawLine);
    if (item) {
      if (!list) {
        const created: Extract<BodyBlock, { kind: "list" }> = {
          kind: "list",
          items: [],
        };
        blocks.push(created);
        list = created;
      }
      const indent = item[1].replace(/\t/g, "  ").length;
      list.items.push({
        text: item[2],
        depth: Math.min(Math.floor(indent / 2), 2),
      });
      continue;
    }

    // 非列表行（含空行）结束当前列表。
    list = null;
    const text = rawLine.trim();
    if (text) {
      blocks.push({ kind: "text", text });
    }
  }

  return blocks;
};

export function CommitTooltip({
  commit,
  stats = null,
  worktrees,
  remoteUrl,
  authorAvatars,
  ciStatus = null,
  repoPath,
  tooltipRef,
  onMouseEnter,
  onMouseLeave,
}: CommitTooltipProps): React.JSX.Element {
  const { t, locale } = useI18n();
  const parsedRefs = parseRefs(commit.refs);
  const commitWorktrees = getCommitWorktrees(commit, parsedRefs, worktrees);
  const commitDate = parseGitDate(commit.date);
  const relativeTime = commitDate ? formatRelativeTime(commitDate, locale) : "";
  const absoluteTime = commitDate
    ? formatAbsoluteTime(commitDate, locale)
    : commit.date;

  // 仅显示 GitHub 头像：API 反查覆盖普通邮箱，noreply 邮箱可直接推导。
  // 不再用 Gravatar、几何图案或首字母替换 GitHub 头像。
  const normalizedEmail = commit.email?.trim().toLowerCase() ?? "";
  const avatarSrc = normalizedEmail
    ? (authorAvatars[normalizedEmail] ?? getCommitAvatarUrl(commit.email))
    : null;

  const bodyBlocks = useMemo(
    () => (commit.body ? parseBodyBlocks(commit.body) : []),
    [commit.body],
  );

  const commitLink = useMemo(
    () => getCommitWebLink(remoteUrl, commit.hash),
    [remoteUrl, commit.hash],
  );

  // 提交签名验证：悬停时按需查询，结果按仓库 + 哈希缓存。
  const signatureKey = `${repoPath}\u0000${commit.hash}`;
  const signature = signatureCache.get(signatureKey) ?? null;
  const [, setSignatureTick] = useState(0);
  useEffect(() => {
    if (!repoPath || !commit.hash) return;
    const key = `${repoPath}\u0000${commit.hash}`;
    if (signatureCache.has(key)) return;
    let cancelled = false;
    window.snow
      .gitCommitSignature(repoPath, commit.hash)
      .then((result) => {
        if (signatureCache.size >= SIGNATURE_CACHE_MAX) {
          signatureCache.clear();
        }
        signatureCache.set(key, result);
        if (!cancelled) setSignatureTick((tick) => tick + 1);
      })
      .catch(() => {
        // 查询失败不缓存，下次悬停重试。
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath, commit.hash]);

  let signatureText: string | null = null;
  let signatureKind: "verified" | "warn" | "unsigned" | null = null;
  if (signature) {
    if (signature.signed) {
      if (signature.status === "G") {
        const signer = signature.signer?.trim() ?? "";
        const keyId = signature.keyId?.trim() ?? "";
        signatureKind = "verified";
        signatureText =
          signer && keyId
            ? t("git.signatureVerified", {
                values: { signer, keyId },
                defaultValue: "签名已验证：{{signer}}（{{keyId}}）",
              })
            : t("git.signatureVerifiedShort", {
                values: { signer: signer || keyId || "—" },
                defaultValue: "签名已验证：{{signer}}",
              });
      } else {
        signatureKind = "warn";
        signatureText = t("git.signatureStatus", {
          values: { status: signature.status },
          defaultValue: "签名状态：{{status}}",
        });
      }
    } else if (signature.status) {
      // 空 status 表示签名查询不可用（如 SSH），不展示。
      if (signature.status === "N") {
        signatureKind = "unsigned";
        signatureText = t("git.signatureUnsigned", { defaultValue: "未签名" });
      } else {
        signatureKind = "warn";
        signatureText = t("git.signatureStatus", {
          values: { status: signature.status },
          defaultValue: "签名状态：{{status}}",
        });
      }
    }
  }

  const visibleCi = ciStatus && ciStatus.state !== "none" ? ciStatus : null;
  const ciLabel = visibleCi
    ? t(CI_LABEL_KEYS[visibleCi.state].key, {
        defaultValue: CI_LABEL_KEYS[visibleCi.state].defaultValue,
      })
    : "";
  const renderCiIcon = (state: GitCiStatus["state"]): React.JSX.Element => {
    if (state === "success") {
      return <CheckCircle2 size={11} strokeWidth={2} aria-hidden="true" />;
    }
    if (state === "failure" || state === "error") {
      return <XCircle size={11} strokeWidth={2} aria-hidden="true" />;
    }
    return <CircleDot size={11} strokeWidth={2} aria-hidden="true" />;
  };

  // 统计来自悬停时按需查询的 getGitCommitStat：首屏 git log 不再携带
  // --shortstat；尚未返回时保持无统计行，返回后随重渲染补上。
  const filesChanged = stats?.filesChanged ?? commit.filesChanged;
  const additions = stats?.additions ?? commit.additions;
  const deletions = stats?.deletions ?? commit.deletions;
  const hasStats = filesChanged > 0 || additions > 0 || deletions > 0;
  const statsValues = {
    count: filesChanged,
    insertions: additions,
    deletions,
  };
  // 完整句子（文件数 + 插入 + 删除）只作悬停标题与读屏文本；卡片正文改用
  // 「文件数 + 绿色 +N + 红色 -N」的紧凑标记，与工具卡片、文件变更面板一致。
  const statsSentence =
    filesChanged === 1
      ? t("git.tooltipChangedFilesOne", { values: statsValues })
      : t("git.tooltipChangedFiles", { values: statsValues });
  const statsTitle =
    filesChanged > 0 ? statsSentence : t("git.graphTooltipStats");

  return createPortal(
    <div
      className="git-graph-tooltip"
      ref={tooltipRef}
      data-snow-commit-tooltip-hash={commit.hash}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <span className="git-graph-tooltip-arrow" aria-hidden="true" />
      <div className="git-graph-tooltip-header">
        {avatarSrc && (
          <span className="git-graph-tooltip-avatar" aria-hidden="true">
            <img
              className="git-graph-tooltip-avatar-img"
              src={imageProxyUrl(avatarSrc)}
              alt=""
            />
          </span>
        )}
        <span className="git-graph-tooltip-author">{commit.author}</span>
        <span
          className="git-graph-tooltip-time"
          title={[
            `${t("git.graphTooltipAuthor")}: ${commit.author}${
              commit.email ? ` <${commit.email}>` : ""
            }`,
            `${t("git.graphTooltipDate")}: ${commit.date}`,
          ].join("\n")}
        >
          {relativeTime ? `${relativeTime} (${absoluteTime})` : commit.date}
        </span>
      </div>
      <div className="git-graph-tooltip-message-section">
        <div className="git-graph-tooltip-subject">{commit.message}</div>
        {bodyBlocks.length > 0 && (
          <div className="git-graph-tooltip-body">
            {bodyBlocks.map((block, index) =>
              block.kind === "list" ? (
                <ul
                  key={`list-${index}`}
                  className="git-graph-tooltip-list"
                  // 嵌套层级由正文缩进决定，层级很浅且内容不可信，直接内联。
                  style={
                    block.items[0]?.depth
                      ? { paddingLeft: 16 + block.items[0].depth * 12 }
                      : undefined
                  }
                >
                  {block.items.map((item, itemIndex) => (
                    <li key={`item-${itemIndex}`}>{item.text}</li>
                  ))}
                </ul>
              ) : (
                <p
                  key={`text-${index}`}
                  className="git-graph-tooltip-paragraph"
                >
                  {block.text}
                </p>
              ),
            )}
          </div>
        )}
      </div>
      {(parsedRefs.length > 0 ||
        commitWorktrees.length > 0 ||
        commit.parents.length > 0 ||
        visibleCi !== null ||
        signatureText !== null) && (
        <div className="git-graph-tooltip-meta">
          {parsedRefs.length > 0 && (
            <span
              className="git-graph-tooltip-meta-item"
              title={t("git.graphTooltipRefs")}
            >
              <GitBranch size={11} strokeWidth={2} aria-hidden="true" />
              {parsedRefs.map((ref) => ref.name).join(", ")}
            </span>
          )}
          {commit.parents.length > 0 && (
            <span
              className="git-graph-tooltip-meta-item git-graph-tooltip-mono"
              title={t("git.graphTooltipParents")}
            >
              <GitCommitHorizontal
                size={11}
                strokeWidth={2}
                aria-hidden="true"
              />
              {commit.parents.map((parent) => parent.slice(0, 7)).join(", ")}
            </span>
          )}
          {commitWorktrees.map((worktree) => (
            <span
              key={`tooltip-worktree-${worktree.worktreeId}`}
              className="git-graph-tooltip-meta-item"
              title={t("git.graphWorktreeTooltip", {
                values: {
                  path: formatDisplayPath(worktree.worktreePath),
                  state: worktree.isDirty
                    ? t("git.worktreeDirty")
                    : t("git.graphWorktreeClean"),
                  validity: worktree.isValid
                    ? ""
                    : ` · ${t("git.graphWorktreeInvalid")}`,
                },
              })}
            >
              <FolderGit2 size={11} strokeWidth={2} aria-hidden="true" />
              {worktree.branchName ?? t("git.graphDetachedHead")}
            </span>
          ))}
          {visibleCi && (
            <span
              className={`git-graph-tooltip-meta-item git-graph-tooltip-ci git-graph-tooltip-ci-${visibleCi.state}`}
              title={
                visibleCi.description
                  ? `${ciLabel} · ${visibleCi.description}`
                  : ciLabel
              }
            >
              {renderCiIcon(visibleCi.state)}
              {ciLabel}
            </span>
          )}
          {signatureText && signatureKind && (
            <span
              className={`git-graph-tooltip-meta-item git-graph-tooltip-signature ${signatureKind}`}
              title={signatureText}
            >
              {signatureKind === "verified" ? (
                <ShieldCheck size={11} strokeWidth={2} aria-hidden="true" />
              ) : signatureKind === "warn" ? (
                <ShieldAlert size={11} strokeWidth={2} aria-hidden="true" />
              ) : (
                <Shield size={11} strokeWidth={2} aria-hidden="true" />
              )}
              {signatureText}
            </span>
          )}
        </div>
      )}
      {hasStats && (
        <div className="git-graph-tooltip-stats" title={statsTitle}>
          <span className="git-graph-stats">
            {filesChanged > 0 && (
              <span className="git-graph-stats-files">
                {filesChanged === 1
                  ? t("git.tooltipFilesChangedOne")
                  : t("git.tooltipFilesChanged", {
                      values: { count: filesChanged },
                    })}
              </span>
            )}
            {additions > 0 && (
              <span className="git-graph-stats-add">
                +{additions.toLocaleString(locale)}
              </span>
            )}
            {deletions > 0 && (
              <span className="git-graph-stats-del">
                -{deletions.toLocaleString(locale)}
              </span>
            )}
          </span>
        </div>
      )}
      <div className="git-graph-tooltip-footer">
        <span
          className="git-graph-tooltip-hash"
          title={`${t("git.graphTooltipHash")}: ${commit.hash}`}
        >
          <GitBranch size={11} strokeWidth={2} aria-hidden="true" />
          {commit.shortHash}
        </span>
        {commitLink && (
          <>
            <span
              className="git-graph-tooltip-footer-divider"
              aria-hidden="true"
            />
            <button
              type="button"
              className="git-graph-tooltip-link"
              onClick={() => {
                if (commitLink) {
                  window.open(commitLink.url, "_blank");
                }
              }}
            >
              {t(REMOTE_LINK_LABEL_KEY[commitLink.provider])}
            </button>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
