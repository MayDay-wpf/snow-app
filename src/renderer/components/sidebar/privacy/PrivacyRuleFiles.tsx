import { Download, Upload } from "lucide-react";
import { useRef, useState } from "react";
import type { PrivacyCustomRule } from "../../../../preload";
import { useI18n } from "../../../i18n";
import { ConfirmDialog } from "../../common/ConfirmDialog";

export const PRIVACY_GUARDS = [
  "china_id", "luhn", "public_ip", "iban", "ssn", "mac", "date", "email",
  "secret_context", "not_variable", "url_password", "china_mobile",
];

const RULE_FIELDS: (keyof PrivacyCustomRule)[] = [
  "id", "name", "pattern", "group", "replacement", "enabled",
  "category", "groups", "action", "guards", "allowlist",
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isGroup = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function validRule(rule: unknown, ids: Set<string>): boolean {
  if (!isObject(rule) || Object.keys(rule).some((key) => !RULE_FIELDS.some((field) => field === key))) {
    return false;
  }
  if (rule.id !== undefined) {
    if (typeof rule.id !== "string" || !rule.id.trim() || ids.has(rule.id.trim())) {
      return false;
    }
    ids.add(rule.id.trim());
  }
  return (
    typeof rule.name === "string" && rule.name.trim().length > 0 &&
    typeof rule.pattern === "string" && rule.pattern.trim().length > 0 &&
    (rule.group === undefined || isGroup(rule.group)) &&
    (rule.replacement === undefined || typeof rule.replacement === "string") &&
    (rule.enabled === undefined || typeof rule.enabled === "boolean") &&
    (rule.category === undefined || typeof rule.category === "string") &&
    (rule.groups === undefined || (Array.isArray(rule.groups) && rule.groups.every(isGroup))) &&
    (rule.action === undefined || rule.action === "mask" || rule.action === "warn" || rule.action === "block") &&
    (rule.guards === undefined || (Array.isArray(rule.guards) && rule.guards.every((guard) => PRIVACY_GUARDS.includes(guard)))) &&
    (rule.allowlist === undefined || (Array.isArray(rule.allowlist) && rule.allowlist.every((item) => typeof item === "string")))
  );
}

function downloadRules(rules: PrivacyCustomRule[]): void {
  const json = JSON.stringify({ version: 1, rules }, ["version", "rules", ...RULE_FIELDS], 2);
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.download = "privacy-rules.v1.json";
  anchor.href = url;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

type PrivacyRuleFilesProps = {
  rules: PrivacyCustomRule[];
  disabled: boolean;
  onSaved: (rules: PrivacyCustomRule[]) => void;
  onError: (message: string) => void;
};

export function PrivacyRuleFiles({
  rules, disabled, onSaved, onError,
}: PrivacyRuleFilesProps): React.JSX.Element {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<{
    fileName: string;
    count: number;
    content: string;
    original: PrivacyCustomRule[];
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const readFile = async (file: File) => {
    setBusy(true);
    try {
      const data: unknown = JSON.parse(await file.text());
      if (!isObject(data) || data.version !== 1 || Object.keys(data).length !== 2 ||
          !Array.isArray(data.rules) || !data.rules.length) {
        onError(t("settings.privacyFileInvalid"));
        return;
      }
      const ids = new Set<string>();
      const invalid = data.rules.findIndex((rule) => !validRule(rule, ids));
      if (invalid >= 0) {
        onError(t("settings.privacyFileRuleInvalid", { values: { index: invalid + 1 } }));
        return;
      }
      setPending({
        fileName: file.name,
        count: data.rules.length,
        content: JSON.stringify(data),
        original: rules,
      });
    } catch {
      onError(t("settings.privacyFileInvalid"));
    } finally {
      setBusy(false);
    }
  };

  const confirmImport = async () => {
    if (busy || disabled || !pending) return;
    if (pending.original !== rules) {
      setPending(null);
      onError(t("settings.privacyFileChanged"));
      return;
    }
    setBusy(true);
    try {
      // 与编辑器共用 Rust 校验和保存入口，不用 JS 正则模拟 Rust 语法。
      onSaved(await window.snow.savePrivacyCustomRules(pending.content));
    } catch (error) {
      onError(error instanceof Error ? error.message : t("settings.privacyFileInvalid"));
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  return (
    <>
      <input
        ref={input}
        type="file"
        hidden
        accept=".json,application/json"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void readFile(file);
        }}
      />
      <button
        className="api-settings-action-btn secondary"
        type="button"
        disabled={disabled || busy}
        onClick={() => input.current?.click()}
      >
        <Upload size={15} />
        {t("settings.privacyFileImport")}
      </button>
      <button
        className="api-settings-action-btn secondary"
        type="button"
        disabled={disabled || busy || !rules.length}
        title={t("settings.privacyFileScope")}
        onClick={() => downloadRules(rules)}
      >
        <Download size={15} />
        {t("settings.privacyFileExport")}
      </button>
      {pending && (
        <ConfirmDialog
          open
          variant="warning"
          title={t("settings.privacyFileImport")}
          message={t("settings.privacyFileConfirm", {
            values: { file: pending.fileName, count: pending.count, current: rules.length },
          })}
          confirmLabel={t("settings.privacyFileReplace")}
          cancelLabel={t("common.cancel")}
          confirmDisabled={disabled}
          isConfirming={busy}
          onCancel={() => setPending(null)}
          onConfirm={() => void confirmImport()}
        />
      )}
    </>
  );
}
