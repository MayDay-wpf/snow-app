/**
 * Telegram 连接设置面板。
 *
 * 面板以 ESM blob 方式加载，不能用相对导入，因此本文件自成一体；配置写入插件
 * 存储（后台模块每秒读取生效），Bot Token 通过一次性交接键交给后台写入系统
 * 安全存储（面板本身没有写入密钥的能力）。
 */

/** 与 lib/store.mjs 的 DEFAULT_CONFIG 保持一致。 */
const CONFIG_DEFAULTS = {
  baseUrl: "https://api.telegram.org",
  enabled: true,
  directoryId: "",
  apiProfile: "",
  groupRequireMention: true,
  allowAllDirect: false,
  allowUserIds: [],
  ignoredUserIds: [],
  pushMode: "stream",
  renderMode: "rich",
  useDraft: true,
  replyToMessage: true,
  showTyping: true,
  followActive: true,
  forwardApprovals: true,
  maxAttachmentMb: 20,
  maxImageMb: 4,
};

const STATE_DEFAULTS = {
  status: "idle",
  detail: "",
  hasToken: false,
  botId: 0,
  botUsername: "",
  botName: "",
  connectedAt: 0,
  lastUpdateAt: 0,
  stats: {},
  pendingUsers: [],
  logs: [],
};

const STATUS_LABELS = {
  idle: "未启动",
  connecting: "连接中",
  online: "已连接",
  reconnecting: "重连中",
  error: "连接失败",
};

const formatTime = (value) => {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  const pad = (input) => String(input).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

const formatDateTime = (value) => {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  const pad = (input) => String(input).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** Telegram 官方标识（蓝底纸飞机），面板标题处内联渲染。 */
const telegramMark = (h, size) =>
  h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 240 240",
      fill: "none",
      "aria-hidden": "true",
    },
    h("circle", { cx: 120, cy: 120, r: 120, fill: "#229ED9" }),
    h("path", {
      fill: "#fff",
      d: "M54.3 118.8c-7.4 2.9-7.3 7.2 0.6 9.7l28.4 8.9 10.9 33.4c1.3 3.6 2.5 5 5.2 5 2.7 0 3.9-1.2 5.5-2.8l13.4-13 27.9 20.6c5.1 2.8 8.8 1.4 10.1-4.7l18.3-86.4c1.9-7.7-2.9-11.2-8-8.9zm21 12.1 79.4-44.5c3.9-2.2 7.5-1 4.8 2.3l-68 61.4-2.7 27.6z",
    }),
  );

export default function TelegramPanel({ api }) {
  const React = api.ui.React;
  const h = React.createElement;
  const { useCallback, useEffect, useMemo, useState } = React;
  const t = useCallback((key, fallback) => api.t(key, { defaultValue: fallback }), [api]);

  const [rows, setRows] = useState({});
  const [projects, setProjects] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const [draft, setDraft] = useState({ botToken: "", baseUrl: "" });
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const readAll = useCallback(async () => {
    try {
      const list = await window.snow.getPluginValues(api.id);
      const next = {};
      for (const row of list) {
        next[row.key] = row.value;
      }
      setRows(next);
    } catch (error) {
      api.log("读取插件存储失败，改用面板缓存", error);
      setRows(await api.storage.all());
    }
  }, [api]);

  const parse = useCallback(
    (key, fallback) => {
      try {
        const raw = rows[key];
        if (!raw) {
          return fallback;
        }
        const value = JSON.parse(raw);
        if (value === null || typeof value !== "object") {
          return fallback;
        }
        if (Array.isArray(fallback)) {
          return Array.isArray(value) ? value : fallback;
        }
        return Array.isArray(value) ? fallback : { ...fallback, ...value };
      } catch (error) {
        api.log(`解析 ${key} 失败`, error);
        return fallback;
      }
    },
    [api, rows],
  );

  const config = useMemo(() => parse("config", CONFIG_DEFAULTS), [parse]);
  const state = useMemo(() => parse("state", STATE_DEFAULTS), [parse]);
  const bindings = useMemo(() => parse("bindings", {}), [parse]);

  useEffect(() => {
    void readAll();
    const timer = window.setInterval(() => {
      void readAll();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [readAll]);

  useEffect(() => {
    setDraft((current) =>
      current.baseUrl === "" ? { ...current, baseUrl: config.baseUrl ?? "" } : current,
    );
  }, [config.baseUrl]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.metadata.get(["projects", "apiProfiles"]);
        if (cancelled) {
          return;
        }
        setProjects(response?.domains?.projects?.directories ?? []);
        const list = response?.domains?.apiProfiles;
        setProfiles(Array.isArray(list) ? list : []);
      } catch (error) {
        api.log("读取项目 / API 档案失败", error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  const patchConfig = useCallback(
    async (patch) => {
      setBusy(true);
      try {
        const next = { ...config, ...patch };
        await api.storage.setJson("config", next);
        setRows((current) => ({ ...current, config: JSON.stringify(next) }));
        setNotice(t("telegram.saved", "已保存，后台 1 秒内生效"));
      } catch (error) {
        setNotice(`${t("telegram.saveFailed", "保存失败")}：${error?.message ?? error}`);
      } finally {
        setBusy(false);
      }
    },
    [api, config, t],
  );

  const saveCredentials = useCallback(async () => {
    const botToken = String(draft.botToken ?? "").trim();
    const baseUrl = String(draft.baseUrl ?? "").trim() || "https://api.telegram.org";
    if (!botToken) {
      setNotice(t("telegram.needToken", "请先填写 Bot Token"));
      return;
    }
    setBusy(true);
    try {
      const next = { ...config, baseUrl };
      await api.storage.setJson("config", next);
      setRows((current) => ({ ...current, config: JSON.stringify(next) }));
      await api.storage.setJson("handoff", { botToken, at: Date.now() });
      setNotice(t("telegram.tokenQueued", "已提交，后台正在校验并写入系统安全存储"));
      setDraft({ botToken: "", baseUrl });
    } catch (error) {
      setNotice(`${t("telegram.saveFailed", "保存失败")}：${error?.message ?? error}`);
    } finally {
      setBusy(false);
    }
  }, [api, config, draft, t]);

  const clearToken = useCallback(async () => {
    setBusy(true);
    try {
      await api.storage.setJson("handoff", { clear: true, at: Date.now() });
      setNotice(t("telegram.tokenClearing", "已提交，后台正在清除系统安全存储中的 Token"));
    } finally {
      setBusy(false);
    }
  }, [api, t]);

  const icon = useCallback(
    (name, size = 16) => {
      const Component = api.ui.icon(name);
      return Component ? h(Component, { size, strokeWidth: 1.8 }) : null;
    },
    [api, h],
  );

  const status = STATUS_LABELS[state.status] ?? state.status ?? "未启动";
  const statusClass = `telegram-status telegram-status-${state.status ?? "idle"}`;
  const allowUserIds = (config.allowUserIds ?? []).map(String);
  const pendingUsers = (state.pendingUsers ?? []).filter(
    (item) => !allowUserIds.includes(String(item.userId)),
  );
  const bindingRows = Object.entries(bindings ?? {});

  const row = (label, hint, control) =>
    h(
      "div",
      { className: "telegram-row", key: label },
      h(
        "div",
        { className: "telegram-row-label" },
        h("span", { className: "telegram-row-title" }, label),
        hint ? h("span", { className: "telegram-row-hint" }, hint) : null,
      ),
      h("div", { className: "telegram-row-control" }, control),
    );

  const toggle = (label, hint, checked, onChange) =>
    row(
      label,
      hint,
      h(
        "label",
        { className: "toggle-switch" },
        h("input", {
          type: "checkbox",
          checked: Boolean(checked),
          disabled: busy,
          onChange: (event) => void onChange(event.target.checked),
        }),
        h("span", { className: "toggle-slider" }),
        h("span", { className: "telegram-toggle-text" }, checked ? "开" : "关"),
      ),
    );

  const section = (title, ...children) =>
    h(
      "section",
      { className: "telegram-section" },
      h("h3", { className: "telegram-section-title" }, title),
      ...children,
    );

  const select = (value, options, onChange) =>
    h(
      "select",
      {
        className: "telegram-select",
        value,
        disabled: busy,
        onChange: (event) => void onChange(event.target.value),
      },
      options.map((option) =>
        h("option", { key: option.value, value: option.value }, option.label),
      ),
    );

  return h(
    "div",
    { className: "telegram-panel" },
    h(
      "header",
      { className: "telegram-header" },
      h(
        "div",
        { className: "telegram-header-title" },
        telegramMark(h, 18),
        h("span", null, t("telegram.title", "Telegram 连接")),
      ),
      h(
        "div",
        { className: "telegram-header-meta" },
        h("span", { className: statusClass }, status),
        h(
          "button",
          {
            className: "nav-item telegram-icon-button",
            type: "button",
            title: t("telegram.refresh", "刷新"),
            onClick: () => void readAll(),
          },
          icon("RefreshCw", 15),
        ),
      ),
    ),
    state.detail ? h("div", { className: "telegram-banner" }, state.detail) : null,
    notice ? h("div", { className: "telegram-notice" }, notice) : null,

    section(
      t("telegram.section.credentials", "机器人凭据"),
      h(
        "div",
        { className: "telegram-credentials" },
        row(
          "Bot Token",
          state.hasToken
            ? t("telegram.tokenSaved", "已保存到系统安全存储（留空表示不修改）")
            : t("telegram.tokenEmpty", "在 @BotFather 里 /newbot 或 /token 获取"),
          h("input", {
            className: "telegram-input",
            type: "password",
            value: draft.botToken,
            placeholder: state.hasToken ? "••••••••" : "123456789:AA…",
            spellCheck: false,
            autoComplete: "off",
            disabled: busy,
            onChange: (event) =>
              setDraft((current) => ({ ...current, botToken: event.target.value })),
          }),
        ),
        row(
          "Bot API 地址",
          t("telegram.baseUrlHint", "默认官方地址；自建 Bot API 服务器可填 http://127.0.0.1:8081"),
          h("input", {
            className: "telegram-input",
            type: "text",
            value: draft.baseUrl,
            placeholder: "https://api.telegram.org",
            spellCheck: false,
            disabled: busy,
            onChange: (event) =>
              setDraft((current) => ({ ...current, baseUrl: event.target.value })),
          }),
        ),
        h(
          "div",
          { className: "telegram-actions" },
          h(
            "button",
            {
              className: "telegram-primary",
              type: "button",
              disabled: busy,
              onClick: () => void saveCredentials(),
            },
            t("telegram.save", "保存凭据"),
          ),
          state.hasToken
            ? h(
                "button",
                {
                  className: "nav-item telegram-secondary",
                  type: "button",
                  disabled: busy,
                  onClick: () => void clearToken(),
                },
                t("telegram.clearToken", "清除 Token"),
              )
            : null,
        ),
        h(
          "p",
          { className: "telegram-tip" },
          t(
            "telegram.setupTip",
            "在 Telegram 里找 @BotFather：/newbot 建机器人拿 Token。群组要把机器人拉进群；默认开启的隐私模式只让机器人收到 @它 的消息与命令，想收全部消息请在 BotFather 里 /setprivacy → Disable。若该机器人设过 webhook，插件启动时会先移除它（webhook 与长轮询互斥）。",
          ),
        ),
      ),
    ),

    section(
      t("telegram.section.runtime", "运行设置"),
      toggle(
        t("telegram.enabled", "启用 Telegram 入口"),
        t("telegram.enabledHint", "关闭后不建立长轮询，也不响应任何消息"),
        config.enabled,
        (value) => void patchConfig({ enabled: value }),
      ),
      row(
        t("telegram.directory", "默认项目"),
        t("telegram.directoryHint", "新会话创建在该项目下"),
        h(
          "select",
          {
            className: "telegram-select",
            value: config.directoryId ?? "",
            disabled: busy,
            onChange: (event) => void patchConfig({ directoryId: event.target.value }),
          },
          h("option", { value: "" }, t("telegram.none", "未选择")),
          projects.map((item) =>
            h(
              "option",
              { key: item.directoryId, value: item.directoryId },
              item.name || item.path || item.directoryId,
            ),
          ),
        ),
      ),
      row(
        t("telegram.apiProfile", "API 档案"),
        t("telegram.apiProfileHint", "新建会话时绑定的档案，留空跟随全局"),
        h(
          "select",
          {
            className: "telegram-select",
            value: config.apiProfile ?? "",
            disabled: busy,
            onChange: (event) => void patchConfig({ apiProfile: event.target.value }),
          },
          h("option", { value: "" }, t("telegram.followGlobal", "跟随全局")),
          profiles.map((item) =>
            h("option", { key: item.profileName, value: item.profileName }, item.profileName),
          ),
        ),
      ),
      row(
        t("telegram.pushMode", "回复方式"),
        t("telegram.pushModeHint", "流式回推按 1 秒节流持续更新；仅最终结果在回合结束后一次性发送"),
        select(
          config.pushMode ?? "stream",
          [
            { value: "stream", label: t("telegram.pushStream", "流式回推") },
            { value: "final", label: t("telegram.pushFinal", "仅最终结果") },
          ],
          (value) => void patchConfig({ pushMode: value }),
        ),
      ),
      row(
        t("telegram.renderMode", "渲染方式"),
        t("telegram.renderModeHint", "富消息直出 Markdown（含表格）；HTML / 纯文本为兼容回退"),
        select(
          config.renderMode ?? "rich",
          [
            { value: "rich", label: t("telegram.renderRich", "富消息（Markdown）") },
            { value: "html", label: t("telegram.renderHtml", "HTML") },
            { value: "plain", label: t("telegram.renderPlain", "纯文本") },
          ],
          (value) => void patchConfig({ renderMode: value }),
        ),
      ),
      toggle(
        t("telegram.useDraft", "私聊用草稿流式"),
        t("telegram.useDraftHint", "sendMessageDraft 边生成边预览、不刷屏；群组与话题自动改用编辑消息"),
        config.useDraft,
        (value) => void patchConfig({ useDraft: value }),
      ),
      toggle(
        t("telegram.replyToMessage", "回复时引用原消息"),
        t("telegram.replyToMessageHint", "最终结果以「回复」的形式指向你的那条消息"),
        config.replyToMessage,
        (value) => void patchConfig({ replyToMessage: value }),
      ),
      toggle(
        t("telegram.showTyping", "生成中显示「正在输入」"),
        t("telegram.showTypingHint", "编辑消息模式下的进度提示（草稿模式自带 Thinking 占位）"),
        config.showTyping,
        (value) => void patchConfig({ showTyping: value }),
      ),
      row(
        t("telegram.maxAttachment", "附件上限（MB）"),
        t("telegram.maxAttachmentHint", "官方 Bot API 单个文件下载上限为 20 MB"),
        h("input", {
          className: "telegram-input telegram-input-narrow",
          type: "number",
          min: 1,
          max: 2000,
          value: config.maxAttachmentMb ?? 20,
          disabled: busy,
          onChange: (event) =>
            void patchConfig({ maxAttachmentMb: Number(event.target.value) || 20 }),
        }),
      ),
      row(
        t("telegram.maxImage", "图片直出上限（MB）"),
        t("telegram.maxImageHint", "超过该体积的图片按文件交付，避免 base64 撑大消息"),
        h("input", {
          className: "telegram-input telegram-input-narrow",
          type: "number",
          min: 1,
          max: 20,
          value: config.maxImageMb ?? 4,
          disabled: busy,
          onChange: (event) =>
            void patchConfig({ maxImageMb: Number(event.target.value) || 4 }),
        }),
      ),
      toggle(
        t("telegram.groupMention", "群组需 @机器人"),
        t("telegram.groupMentionHint", "未 @机器人（也不是回复机器人消息）的群消息不响应"),
        config.groupRequireMention,
        (value) => void patchConfig({ groupRequireMention: value }),
      ),
      toggle(
        t("telegram.allowAll", "允许所有私聊"),
        t("telegram.allowAllHint", "关闭时只响应白名单内的用户"),
        config.allowAllDirect,
        (value) => void patchConfig({ allowAllDirect: value }),
      ),
      toggle(
        t("telegram.followActive", "驱动时切换桌面焦点"),
        t("telegram.followActiveHint", "与手机远控一致：把桌面切到该会话，审批回包才可用"),
        config.followActive,
        (value) => void patchConfig({ followActive: value }),
      ),
      toggle(
        t("telegram.forwardApprovals", "转发待审批与提问"),
        t("telegram.forwardApprovalsHint", "把当前激活会话的待授权 / 待答提问推到 Telegram"),
        config.forwardApprovals,
        (value) => void patchConfig({ forwardApprovals: value }),
      ),
    ),

    section(
      t("telegram.section.allow", "私聊白名单"),
      pendingUsers.length
        ? h(
            "div",
            { className: "telegram-list" },
            pendingUsers.map((item) =>
              h(
                "div",
                { className: "telegram-list-row", key: item.userId },
                h(
                  "div",
                  { className: "telegram-list-main" },
                  h(
                    "span",
                    { className: "telegram-list-title" },
                    [item.name, item.username ? `@${item.username}` : ""]
                      .filter(Boolean)
                      .join(" ") || t("telegram.unknownUser", "未知用户"),
                  ),
                  h("span", { className: "telegram-list-sub" }, `ID ${item.userId}`),
                ),
                h(
                  "div",
                  { className: "telegram-list-actions" },
                  h(
                    "button",
                    {
                      className: "nav-item telegram-secondary",
                      type: "button",
                      disabled: busy,
                      onClick: () =>
                        void patchConfig({
                          allowUserIds: [...new Set([...allowUserIds, String(item.userId)])],
                        }),
                    },
                    t("telegram.approve", "批准"),
                  ),
                  h(
                    "button",
                    {
                      className: "nav-item telegram-secondary",
                      type: "button",
                      disabled: busy,
                      onClick: () =>
                        void patchConfig({
                          ignoredUserIds: [
                            ...new Set([
                              ...(config.ignoredUserIds ?? []).map(String),
                              String(item.userId),
                            ]),
                          ],
                        }),
                    },
                    t("telegram.ignore", "忽略"),
                  ),
                ),
              ),
            ),
          )
        : h(
            "p",
            { className: "telegram-empty" },
            t("telegram.noPending", "暂无待批准的用户"),
          ),
      h(
        "div",
        { className: "telegram-list" },
        allowUserIds.length
          ? allowUserIds.map((userId) =>
              h(
                "div",
                { className: "telegram-list-row", key: userId },
                h(
                  "div",
                  { className: "telegram-list-main" },
                  h("span", { className: "telegram-list-title" }, t("telegram.allowed", "已授权")),
                  h("span", { className: "telegram-list-sub" }, `ID ${userId}`),
                ),
                h(
                  "button",
                  {
                    className: "nav-item telegram-secondary",
                    type: "button",
                    disabled: busy,
                    onClick: () =>
                      void patchConfig({
                        allowUserIds: allowUserIds.filter((id) => id !== userId),
                      }),
                  },
                  t("telegram.remove", "移除"),
                ),
              ),
            )
          : h(
              "p",
              { className: "telegram-empty" },
              config.allowAllDirect
                ? t("telegram.allAllowed", "已允许所有私聊")
                : t("telegram.noAllowed", "白名单为空，私聊消息会被拒绝并在此出现"),
            ),
      ),
      h(
        "p",
        { className: "telegram-tip" },
        t(
          "telegram.directTip",
          "Telegram 的 user id 是一串数字，不会变；用户第一次给机器人发消息时就会出现在上面的待批准列表里。",
        ),
      ),
    ),

    section(
      t("telegram.section.bindings", "会话绑定"),
      bindingRows.length
        ? h(
            "div",
            { className: "telegram-list" },
            bindingRows.map(([key, binding]) =>
              h(
                "div",
                { className: "telegram-list-row", key },
                h(
                  "div",
                  { className: "telegram-list-main" },
                  h(
                    "span",
                    { className: "telegram-list-title" },
                    binding?.title || t("telegram.bound", "已绑定会话"),
                  ),
                  h(
                    "span",
                    { className: "telegram-list-sub" },
                    `${key} → ${binding?.conversationId ?? ""}`,
                  ),
                  h(
                    "span",
                    { className: "telegram-list-sub" },
                    formatDateTime(binding?.updatedAt),
                  ),
                ),
                h(
                  "button",
                  {
                    className: "nav-item telegram-secondary",
                    type: "button",
                    disabled: busy,
                    onClick: () => {
                      const next = { ...bindings };
                      delete next[key];
                      void api.storage
                        .setJson("bindings", next)
                        .then(() => setNotice(t("telegram.unbound", "已解除绑定")));
                    },
                  },
                  t("telegram.unbind", "解绑"),
                ),
              ),
            ),
          )
        : h(
            "p",
            { className: "telegram-empty" },
            t("telegram.noBindings", "还没有绑定的会话，在 Telegram 里发一条消息即可自动创建"),
          ),
    ),

    section(
      t("telegram.section.status", "运行状态"),
      h(
        "div",
        { className: "telegram-stats" },
        h("span", null, `Bot ${state.botUsername ? `@${state.botUsername}` : "—"}`),
        h("span", null, `${t("telegram.stat.received", "收到")} ${state.stats?.received ?? 0}`),
        h("span", null, `${t("telegram.stat.direct", "私聊")} ${state.stats?.receivedDirect ?? 0}`),
        h("span", null, `${t("telegram.stat.group", "群组")} ${state.stats?.receivedGroup ?? 0}`),
        h("span", null, `${t("telegram.stat.delivered", "投递")} ${state.stats?.delivered ?? 0}`),
        h("span", null, `${t("telegram.stat.denied", "拒绝")} ${state.stats?.denied ?? 0}`),
        h("span", null, `${t("telegram.stat.connectedAt", "连接于")} ${formatTime(state.connectedAt)}`),
        h("span", null, `${t("telegram.stat.lastUpdate", "最近消息")} ${formatTime(state.lastUpdateAt)}`),
      ),
      h(
        "div",
        { className: "telegram-logs" },
        (state.logs ?? []).length
          ? [...(state.logs ?? [])]
              .slice(-20)
              .reverse()
              .map((entry, index) =>
                h(
                  "div",
                  {
                    className: `telegram-log telegram-log-${entry.level ?? "info"}`,
                    key: `${entry.at}-${index}`,
                  },
                  h("span", { className: "telegram-log-time" }, formatTime(entry.at)),
                  h("span", { className: "telegram-log-text" }, entry.text),
                ),
              )
          : h("p", { className: "telegram-empty" }, t("telegram.noLogs", "暂无日志")),
      ),
    ),
  );
}
