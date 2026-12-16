import { useMemo, useEffect, useRef, useState } from "react";
import { Modal } from "../../common/Modal";
import { useI18n } from "../../../i18n";
import type { ImageGenModelItem, ImageGenTaskContract } from "./types";
import { scopeProfile, missingPrompt } from "./profileBindings";
import { WorkflowPreview, describeArgs } from "./WorkflowPreview";
import { ProfileRoles } from "./ProfileRoles";
import {
  ProfileCustomFields,
  useCandidateOptions,
} from "./ProfileCustomFields";
import { withContractReadiness } from "./utils";
import {
  buildProfile,
  copyProfileItem,
  readParamMap,
  readProfileGraph,
  rejectedDefault,
  startProfile,
  validProfileShape,
  type ProfileDraft,
  type ProfileGraph,
} from "./workflowProfile";
import { profileText } from "./profileMessages";
import { templateAt, valueTree, safeNumbers } from "./profileValues";
import type { ProfileRow } from "./workflowProfile";
import { samplingChoices, samplingDiscovery } from "./profileSampling";
import type { RevisionContext } from "./profileRevision";
import "./workflowProfile.css";

type Props = {
  action?: "edit" | "copy";
  onDismissAction?: () => void;
  item: ImageGenModelItem;
  models: ImageGenModelItem[];
  directory?: readonly string[];
  prepareDirectory?: () => Promise<boolean>;
  revisionContext?: RevisionContext;
  reviewed?: ImageGenModelItem;
  previous?: ImageGenTaskContract["profile"];
  workflow: string;
  endpoint: string;
  paramMap: string;
  disabled: boolean;
  invalid: boolean;
  changed: boolean;
  onApply: (
    next: ImageGenModelItem,
    copy: boolean,
    graph: ProfileGraph,
  ) => void;
};

/** 弹窗内只维护局部草稿；取消、切换目标、迟到响应均不得写回父表单。 */
export function WorkflowProfileEditor(props: Props) {
  const { locale } = useI18n();
  const t = profileText(locale);
  const { item, models, workflow, disabled, previous } = props;
  const map = useMemo(() => readParamMap(props.paramMap), [props.paramMap]);
  const valid = !props.invalid && !!map && validProfileShape(item.taskContract);
  const label = valid ? item.taskContract?.profile?.label : undefined;
  const [session, setSession] = useState<{
    copy: boolean;
    id: string;
    directory?: readonly string[];
  } | null>(null);
  const [directoryError, setDirectoryError] = useState(false);
  // 独立入口可能比异步目录先打开。等待当前端点的真实目录，不用旧闭包分配路由。
  const [pendingCopy, setPendingCopy] = useState(false);
  const begin = (copy: boolean) => {
    if (copy && !props.directory && props.prepareDirectory) {
      setPendingCopy(true);
      setDirectoryError(false);
      void props.prepareDirectory().then((ok) => {
        if (!ok) {
          setPendingCopy(false);
          setDirectoryError(true);
        }
      });
      return;
    }
    setSession({
      copy,
      id: copy ? crypto.randomUUID() : item.id,
      directory: props.directory,
    });
  };
  useEffect(() => {
    if (pendingCopy && props.directory) {
      setPendingCopy(false);
      setSession({
        copy: true,
        id: crypto.randomUUID(),
        directory: props.directory,
      });
    }
  }, [pendingCopy, props.directory]);
  const target = session?.copy
    ? copyProfileItem(
        item,
        models,
        workflow,
        session.id,
        [label || item.name || item.model, t("copy")].join(" · "),
        props.directory ?? session.directory,
      )
    : item;
  // 独立入口首次同时挂载渠道和预设时，先让外层 Modal 完成聚焦，
  // 再创建内层 Portal，否则外层会遮住预设并接管 Escape。
  useEffect(() => {
    if (!props.action || !valid || disabled) return;
    // 等待父面板完成端点切换，否则复制入口发起的目录请求会被上一端点作废。
    const timer = window.setTimeout(() => begin(props.action === "copy"), 0);
    return () => window.clearTimeout(timer);
    // 每次入口动作有独立的组件 key，不能因只读快照刷新而重复打开。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <section className="workflow-profile-bar">
      <div className="workflow-profile-line">
        <strong>
          {t("title")} · {label || item.model}{" "}
          {previous ? `r${previous.revision}` : ""}
        </strong>
        <button
          type="button"
          disabled={disabled || !valid || pendingCopy}
          className="api-settings-form-btn secondary"
          onClick={() => begin(false)}
        >
          {t(label ? "editPreset" : "create")}
        </button>
        <button
          type="button"
          disabled={disabled || !valid || pendingCopy}
          className="api-settings-form-btn secondary"
          onClick={() => begin(true)}
        >
          {t(pendingCopy ? "loading" : "copy")}
        </button>
      </div>
      {directoryError && !props.directory && (
        <small role="alert">{t("directoryError")}</small>
      )}
      {!valid ? (
        <small role="alert">{t("invalidJson")}</small>
      ) : props.changed ? (
        <small role="alert">{t("changed")}</small>
      ) : null}
      {session && valid && map ? (
        <ProfileModal
          {...props}
          target={target}
          copy={session.copy}
          map={map}
          close={() => {
            setSession(null);
            props.onDismissAction?.();
          }}
        />
      ) : null}
    </section>
  );
}

export function ProfileModal({
  target,
  previous,
  copy,
  workflow,
  endpoint,
  map,
  paramMap,
  revisionContext,
  reviewed,
  close,
  onApply,
}: Pick<
  Props,
  | "workflow"
  | "endpoint"
  | "paramMap"
  | "previous"
  | "onApply"
  | "revisionContext"
  | "reviewed"
> & {
  target: ImageGenModelItem;
  copy: boolean;
  map: NonNullable<ReturnType<typeof readParamMap>>;
  close: () => void;
}) {
  const { locale } = useI18n();
  const t = profileText(locale);
  const [form, setForm] = useState<ProfileDraft>(() => ({
    ...startProfile(target, map),
    sampling: samplingChoices(target, map, copy ? target : reviewed),
    ...(copy ? { label: target.name || target.model } : {}),
  }));
  const [graph, setGraph] = useState<ProfileGraph | null>(null);
  // 首次创建时也钉住首次看到的版本：打开弹窗后图再次变化必须确认。
  const [initialHash, setInitialHash] = useState(previous?.workflowHash ?? "");
  const [confirmed, setConfirmed] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const seq = useRef(0);
  const options = useCandidateOptions();
  const graphError = t("graphError");
  const discovery = samplingDiscovery(form.sampling);
  useEffect(() => {
    const request = ++seq.current;
    setBusy(true);
    setError("");
    setConfirmed("");
    setGraph(null);
    // 候选按选定终点的上游计算。只传输出和采样勾选，避免旧映射阻止修复。
    const scope = form.outputs.length
      ? JSON.stringify({ outputs: { adapter: "image", nodeIds: form.outputs } })
      : undefined;
    void window.snow
      .describeComfyuiWorkflow(workflow, endpoint, undefined, discovery, scope)
      .then((raw) => {
        if (request !== seq.current) return;
        const result = readProfileGraph(raw);
        if (!result) throw new Error(graphError);
        setInitialHash((hash) => hash || result.workflowHash);
        setForm((prev) => scopeProfile(prev, result, map));
        setGraph(result);
      })
      .catch((e) => {
        if (request === seq.current) setError(String(e));
      })
      .finally(() => {
        if (request === seq.current) setBusy(false);
      });
    return () => {
      seq.current++;
    };
  }, [workflow, endpoint, retry, graphError, form.outputs, map, discovery]);
  const update = (patch: Partial<ProfileDraft>) => {
    setError("");
    if (
      patch.outputs ||
      (patch.sampling && samplingDiscovery(patch.sampling) !== discovery)
    ) {
      seq.current++;
      setGraph(null);
    }
    setForm((prev) => ({ ...prev, ...patch }));
  };
  const stale = graph && initialHash && initialHash !== graph.workflowHash;
  const proposal = graph
    ? stale && confirmed !== graph.workflowHash
      ? { error: "version" as const, detail: "" }
      : buildProfile(
          target,
          map,
          form,
          graph,
          previous,
          confirmed,
          copy,
          revisionContext,
        )
    : null;
  const images = graph?.candidates.filter((c) => c.type === "image") ?? [];
  const outputs = [
    ...(graph?.outputNodes ?? []),
    ...form.outputs
      .filter((id) => !graph?.outputNodes.some((n) => n.id === id))
      .map((id) => ({ id, nodeType: t("missing") })),
  ];
  // 自定义输入往往不在自动映射中。按需单独 describe 该落点，不带默认值或授权。
  const loadTemplate = async (row: ProfileRow) => {
    if (busy || !graph) return;
    const request = ++seq.current;
    setBusy(true);
    setError("");
    try {
      let value = templateAt(graph.contractJson, row.path);
      if (value === undefined) {
        const raw = await window.snow.describeComfyuiWorkflow(
          workflow,
          endpoint,
          JSON.stringify({ [row.name]: row.path }),
          undefined,
          form.outputs.length
            ? JSON.stringify({
                outputs: { adapter: "image", nodeIds: form.outputs },
              })
            : undefined,
        );
        if (request !== seq.current) return;
        const live = readProfileGraph(raw);
        if (!live) throw new Error(graphError);
        if (live.workflowHash !== graph.workflowHash) {
          setRetry((r) => r + 1);
          return;
        }
        value = templateAt(live.contractJson, row.path);
      }
      if (!safeNumbers(value)) throw new Error(t("unsafeNumber"));
      if (!value || typeof value !== "object") throw new Error(t("noTemplate"));
      const tree = valueTree(value);
      if (!tree) throw new Error(t("largeValue"));
      if (tree.kind !== graph.candidates.find((c) => c.path === row.path)?.type)
        throw new Error(t("invalidDefault"));
      setForm((prev) => ({
        ...prev,
        rows: prev.rows.map((r) => (r === row ? { ...r, tree, value: "" } : r)),
      }));
    } catch (e) {
      if (request === seq.current) setError(String(e));
    } finally {
      if (request === seq.current) setBusy(false);
    }
  };
  const apply = async () => {
    if (!graph || !proposal || !("item" in proposal) || busy) return;
    const next = proposal.item;
    const request = ++seq.current;
    setBusy(true);
    setError("");
    try {
      const raw = await window.snow.describeComfyuiWorkflow(
        ...describeArgs(workflow, endpoint, paramMap, next),
      );
      if (request !== seq.current) return;
      const live = readProfileGraph(raw);
      if (!live) throw new Error(graphError);
      if (live.workflowHash !== graph.workflowHash) {
        // 版本提示由 proposal 随确认状态推导，避免确认后仍残留独立错误。
        setConfirmed("");
        setRetry((r) => r + 1);
        return;
      }
      if (!live.contractJson) throw new Error(graphError);
      if (
        missingPrompt(
          next,
          live,
          readParamMap(next.paramMap?.trim() || paramMap) ?? {},
        )
      )
        throw new Error(t("missingPrompt"));
      const denied = rejectedDefault(
        { ...next, paramMap: next.paramMap?.trim() || paramMap },
        live.contractJson,
      );
      if (denied) throw new Error(`${t("invalidDefault")} · ${denied}`);
      const snapshot = withContractReadiness(live.contractJson, live.readiness);
      onApply({ ...next, paramsSchema: snapshot }, copy, live);
      close();
    } catch (e) {
      if (request === seq.current) setError(String(e));
    } finally {
      if (request === seq.current) setBusy(false);
    }
  };
  const problem =
    error ||
    (proposal && "error" in proposal
      ? [t(proposal.error), proposal.detail].filter(Boolean).join(" · ")
      : "");
  return (
    <Modal
      open
      title={copy ? t("copy") : t("title")}
      description={`${t("route")}: ${target.model}`}
      closeLabel={t("close")}
      onClose={() => {
        seq.current++;
        close();
      }}
      closeOnEscape
      className="workflow-profile-modal"
      size="large"
      footer={
        <div className="workflow-profile-line">
          <span role="alert">{problem}</span>
          <button
            type="button"
            className="api-settings-form-btn secondary"
            disabled={busy}
            onClick={() => setRetry((r) => r + 1)}
          >
            {t("refresh")}
          </button>
          <button
            type="button"
            className="api-settings-form-btn primary"
            disabled={busy || !proposal || "error" in proposal}
            onClick={() => void apply()}
          >
            {t(busy ? "loading" : "apply")}
          </button>
        </div>
      }
    >
      <fieldset className="workflow-profile-form" disabled={busy}>
        <div className="workflow-profile-grid">
          <label>
            {t("label")}
            <input
              value={form.label}
              onChange={(e) => update({ label: e.target.value })}
            />
          </label>
          <label>
            {t("operation")}
            <select
              value={form.operation}
              onChange={(e) =>
                update({
                  autoOperation: false,
                  operation: e.target.value as ProfileDraft["operation"],
                })
              }
            >
              {(["t2i", "edit", "i2i", "upscale", "process"] as const).map(
                (op) => (
                  <option key={op} value={op}>
                    {t(op)} · {op}
                  </option>
                ),
              )}
            </select>
          </label>
        </div>
        {graph && (
          <>
            <code>
              {stale ? `${initialHash} → ` : ""}
              {graph.workflowHash}
            </code>
            {stale && (
              <label className="workflow-profile-check">
                <input
                  type="checkbox"
                  checked={confirmed === graph.workflowHash}
                  onChange={(e) =>
                    setConfirmed(e.target.checked ? graph.workflowHash : "")
                  }
                />
                {t("version")} {t("confirm")}
              </label>
            )}
            <ProfileRoles form={form} graph={graph} update={update} />
            <ProfileCustomFields
              form={form}
              graph={graph}
              update={update}
              loadTemplate={loadTemplate}
            />
            {images
              .filter(
                (c) => !form.references.some((ref) => ref.nodePath === c.path),
              )
              .map((c) => (
                <small key={c.path}>
                  {t("unconfirmed")} · {c.path} · {c.nodeType}
                </small>
              ))}
            <div className="workflow-profile-line">
              <strong>{t("references")}</strong>
              <button
                type="button"
                className="api-settings-form-btn secondary"
                disabled={images.length <= form.references.length}
                onClick={() =>
                  update({
                    references: [
                      ...form.references,
                      {
                        role: form.references.length ? "reference" : "base",
                        nodePath: images.find(
                          (c) =>
                            !form.references.some((r) => r.nodePath === c.path),
                        )?.path,
                      },
                    ],
                  })
                }
              >
                + {t("addImage")}
              </button>
            </div>
            {form.references.map((ref, index) => {
              const change = (patch: Partial<typeof ref>) =>
                update({
                  references: form.references.map((r, i) =>
                    i === index ? { ...r, ...patch } : r,
                  ),
                });
              return (
                <div className="workflow-profile-grid" key={index}>
                  <label className="workflow-profile-wide">
                    image{index ? index + 1 : ""}
                    <select
                      value={ref.nodePath ?? ""}
                      onChange={(e) => change({ nodePath: e.target.value })}
                    >
                      {options(images, ref.nodePath)}
                    </select>
                  </label>
                  <label>
                    {t("role")}
                    <select
                      value={ref.role}
                      onChange={(e) => change({ role: e.target.value })}
                    >
                      {(["base", "mask", "control", "reference"] as const).map(
                        (role) => (
                          <option key={role} value={role}>
                            {t(role)}
                          </option>
                        ),
                      )}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="api-settings-form-btn secondary"
                    onClick={() =>
                      update({
                        references: form.references.filter(
                          (_, i) => i !== index,
                        ),
                      })
                    }
                  >
                    {t("remove")}
                  </button>
                </div>
              );
            })}
            <strong>{t("outputs")}</strong>
            <div className="workflow-profile-line">
              {outputs.map((n) => (
                <label className="workflow-profile-check" key={n.id}>
                  <input
                    type="checkbox"
                    checked={form.outputs.includes(n.id)}
                    onChange={(e) =>
                      update({
                        outputs: e.target.checked
                          ? [...form.outputs, n.id]
                          : form.outputs.filter((id) => id !== n.id),
                      })
                    }
                  />
                  {n.id} · {n.nodeType}
                </label>
              ))}
            </div>
            <WorkflowPreview
              item={proposal && "item" in proposal ? proposal.item : undefined}
              workflow={workflow}
              endpoint={endpoint}
              paramMap={paramMap}
            />
          </>
        )}
      </fieldset>
    </Modal>
  );
}
