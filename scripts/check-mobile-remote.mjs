/**
 * 构建 out/mobile 后运行 node scripts/check-mobile-remote.mjs。
 * 仅加载本地构建产物，所有请求和推送均使用合成数据，不连接实际桌面。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const root = fileURLToPath(new URL("../out/mobile/", import.meta.url));
const html = await readFile(join(root, "index.html"), "utf8");
const env = process.env;
const executablePath =
  env.SNOW_UI_BROWSER ||
  [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
    .filter(Boolean)
    .flatMap((dir) =>
      [
        "Google/Chrome/Application/chrome.exe",
        "Microsoft/Edge/Application/msedge.exe",
      ].map((file) => join(dir, file)),
    )
    .concat([
      "/usr/bin/chromium",
      "/usr/bin/google-chrome",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ])
    .find((file) => existsSync(file));
assert(executablePath, "请设置 SNOW_UI_BROWSER 指向本机 Chromium 浏览器");

const browser = await puppeteer.launch({ executablePath, headless: true });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(6000);
  await page.setViewport({
    width: 360,
    height: 740,
    isMobile: true,
    hasTouch: true,
  });
  await page.setRequestInterception(true);
  let locale = "zh-CN";
  page.on("request", async (req) => {
    const path = new URL(req.url()).pathname;
    if (path === "/")
      return req.respond({
        contentType: "text/html; charset=utf-8",
        body: html.replace("__SNOW_LOCALE__", locale),
      });
    if (/^\/assets\/[\w.-]+\.(js|css)$/.test(path)) {
      const body = await readFile(join(root, path));
      return req.respond({
        contentType: path.endsWith(".js") ? "text/javascript" : "text/css",
        body,
      });
    }
    return req.respond({ status: 204 });
  });
  await page.evaluateOnNewDocument(() => {
    const chat = (id, title, children = []) => ({
      conversationId: id,
      title,
      children,
      directoryId: "A",
      workspaceName: "Studio",
      summary: "",
      lastMessagePreview: "",
      conversationType: "main",
      status: "active",
      updatedAt: new Date().toISOString(),
      runStatus: "",
      subAgentName: "",
      nameRevision: `name:${id}:${title}`,
      statusRevision: "status:active",
    });
    const agent = {
      ...chat("agent", "unnamed"),
      conversationType: "sub_agent",
      subAgentName: "Nested QA",
    };
    const workflow = {
      ...chat("workflow", "Review", [agent]),
      conversationType: "workflow_node",
    };
    const state = {
      workspace: { directoryId: "A", name: "Studio", path: "/studio" },
      activeConversationId: "first",
      activeConversation: null,
      isStreaming: false,
      conversations: [
        chat("first", "First chat", [workflow]),
        { ...chat("second", "Second chat"), summary: "Sprint" },
        {
          ...chat("other", "Other chat"),
          directoryId: "B",
          workspaceName: "Backup",
        },
      ],
      conversationTotals: { A: 3, B: 1 },
      messages: [
        {
          id: "msg",
          role: "assistant",
          content: "Original",
          status: "sent",
          timestamp: new Date().toISOString(),
        },
      ],
      pendingAuthorizations: [],
      pendingQuestions: [],
      pendingMessages: [],
      todos: null,
      chatInput: null,
      runStats: null,
      modes: {},
    };
    const mock = (window.mock = {
      state,
      code: 200,
      requests: 0,
      writes: [],
      changes: [],
      extra: chat("extra", "First extra"),
      socket: null,
    });
    window.fetch = async (url, init = {}) => {
      const { pathname, searchParams } = new URL(url, location.href);
      const json = (data, status = 200) =>
        new Response(JSON.stringify(data), { status });
      if (init.method === "POST") mock.writes.push(pathname);
      switch (pathname) {
        case "/api/state":
          mock.requests++;
          if (mock.hold)
            await new Promise((resolve) => {
              mock.release = resolve;
            });
          return json(
            mock.code === 200 ? state : { error: "Not available" },
            mock.code,
          );
        case "/api/conversations":
          if (init.method === "POST") {
            const change = JSON.parse(init.body);
            mock.changes.push(change);
            if (mock.holdChange)
              await new Promise((resolve) => {
                mock.releaseChange = resolve;
              });
            if (mock.rejectChange) return json({ error: "Save failed" }, 409);
            const item = [...state.conversations, mock.extra].find(
              (row) =>
                row.conversationId === change.conversationId &&
                row.directoryId === change.directoryId,
            );
            if (!item) return json({ error: "Not found" }, 409);
            const currentRevision =
              change.action === "rename"
                ? item.nameRevision
                : item.statusRevision;
            if (
              change.expectedRevision !== undefined &&
              change.expectedRevision !== currentRevision
            ) {
              return json({ ok: false, conflict: true, item }, 200);
            }
            if (change.action === "rename") {
              item.title = item.summary = change.title;
              item.nameRevision = `name:${item.conversationId}:${change.title}`;
            } else if (change.action === "pin") {
              const status = change.pinned ? "pin" : "active";
              if (status !== item.status)
                state.conversationTotals[item.directoryId] += change.pinned
                  ? -1
                  : 1;
              item.status = status;
              item.statusRevision = `status:${status}`;
            } else return json({ error: "Unsupported action" }, 400);
            item.updatedAt = new Date().toISOString();
            if (!state.conversations.includes(item))
              state.conversations.unshift(item);
            return json({ ok: true, item });
          }
          mock.offset = searchParams.get("offset");
          return json({
            directoryId: "A",
            items: [mock.extra],
            total: state.conversationTotals.A,
          });
        case "/api/select":
          state.activeConversationId = JSON.parse(init.body).conversationId;
          return json({ ok: true });
        case "/api/unlock-methods":
          return json({ totp: true });
        case "/api/unlock":
          mock.code = 200;
          return json({ ok: true });
        default:
          return json({});
      }
    };
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        mock.socket = this;
        queueMicrotask(() => this.onopen?.());
      }
      frame(data) {
        this.onmessage?.({ data: JSON.stringify(data) });
      }
      send(data) {
        const { t, id } = JSON.parse(data);
        if (t === "sync") {
          if (mock.pushSync)
            this.frame({ t: "full", state: mock.state, rollback: null });
          this.frame({ t: "synced", id });
        }
      }
      close(code = 1000) {
        this.readyState = 3;
        this.onclose?.({ code });
      }
    };
  });
  const open = () => page.goto("http://snow.test/", { waitUntil: "load" });
  const text = (selector) => page.$eval(selector, (el) => el.textContent);
  const search = (value) =>
    page.$eval(
      "#threadSearch",
      (el, value) => {
        el.value = value;
        el.dispatchEvent(new Event("input"));
      },
      value,
    );
  const results = () =>
    page.$$eval("#threadList [data-conversation]", (rows) =>
      rows.map((row) => row.dataset.conversation),
    );
  await open();
  await page.waitForSelector("#messages .message");
  assert.match(await text("#threadSubtitle"), /定时同步/);
  await page.waitForFunction(() => window.mock.requests >= 2);
  await page.click("#historyButton");
  await page.waitForSelector("#threadSheet.open", { visible: true });
  await search("  nested qa  ");
  assert.deepEqual(await results(), ["first", "workflow", "agent"]);
  await search("backup");
  assert.deepEqual(await results(), ["other"]);
  await search("no match");
  assert.equal((await results()).length, 0);
  assert.match(await text("#threadList"), /没有匹配/);
  await page.click("#threadSearchClear");
  assert.equal((await results()).length, 2);
  await search("first");
  await page.click("[data-load-more]");
  await page.waitForSelector('[data-conversation="extra"]');
  assert.equal(await page.evaluate(() => window.mock.offset), "2");
  await search("sprint");
  await page.click('[data-conversation="second"]');
  await page.waitForFunction(
    () => document.querySelector("#threadTitle").textContent === "Sprint",
  );
  console.log(
    "OK: HTTP fallback, nested search, clear, pagination and selection",
  );

  await page.type("#input", "keep draft");
  await page.evaluate(() => {
    const m = window.mock;
    m.socket.frame({ t: "full", state: m.state, rollback: null });
    m.socket.frame({ t: "patch", state: { o: { isStreaming: { r: true } } } });
    m.original = document.querySelector("#messages .message");
  });
  assert.match(await text("#threadSubtitle"), /实时同步/);
  await page.evaluate(() => {
    window.mock.code = 503;
    window.dispatchEvent(new Event("offline"));
  });
  await page.waitForSelector("#connectionBar", { visible: true });
  assert.equal(
    await page.evaluate(
      () =>
        document.querySelector("#messages .message") === window.mock.original,
    ),
    true,
  );
  assert.equal(await page.$eval("#actionButton", (el) => el.disabled), true);
  assert.equal(await page.$eval("#stopButton", (el) => el.disabled), true);
  await page.focus("#input");
  await page.keyboard.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.mock.writes), [
    "/api/select",
  ]);
  await page.evaluate(() => {
    window.mock.hold = true;
  });
  await page.click("#retryConnection");
  await page.waitForFunction(() => !!window.mock.release);
  assert.equal(await page.$eval("#retryConnection", (el) => el.disabled), true);
  await page.evaluate(() => {
    window.mock.code = 200;
    window.mock.state.messages[0].content = "Restored";
    window.mock.hold = false;
    window.mock.release();
  });
  await page.waitForSelector("#connectionBar", { hidden: true });
  assert.equal(await page.$eval("#input", (el) => el.value), "keep draft");
  assert.match(await text("#messages"), /Restored/);
  assert.equal(await page.$eval("#actionButton", (el) => el.disabled), false);
  console.log("OK: live updates, offline read-only, draft and manual retry");

  await page.evaluate(() => {
    const m = window.mock;
    m.socket.frame({ t: "full", state: m.state, rollback: null });
    m.socket.frame({
      t: "error",
      status: 409,
      message: "temporarily unavailable",
    });
  });
  await page.waitForSelector("#connectionBar", { visible: true });
  await page.waitForSelector("#connectionBar", { hidden: true });
  await page.evaluate(() => {
    window.mock.socket.close(4401);
  });
  await page.waitForSelector("#unlockOverlay.open");
  assert.doesNotMatch(await text("#messages"), /Restored/);
  assert.equal(await text("#threadList"), "");
  await page.evaluate(() => {
    window.mock.before = window.mock.requests;
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("online"));
  });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(
    await page.evaluate(() => window.mock.requests === window.mock.before),
    true,
  );
  await page.type("#unlockInput", "test-only");
  await page.click("#unlockSubmit");
  await page.waitForSelector("#messages .message");
  assert.equal(await page.$eval("#mobileApp", (el) => el.inert), false);
  await page.evaluate(() => {
    window.mock.code = 401;
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForSelector("#unlockOverlay.open");
  console.log("OK: bridge recovery, 4401, re-pair, 401 and polling suspension");
  // 独立场景：保留现有断网、解锁测试对写操作次数的断言。
  await open();
  await page.waitForSelector("#messages .message");
  await page.evaluate(() => {
    const m = window.mock;
    const second = m.state.conversations[1];
    m.state.conversations.push({
      ...second,
      conversationId: "saved",
      status: "pin",
      title: "Old pin",
      summary: "",
      updatedAt: "2020-01-01 09:00:00",
    });
    second.isStreaming = true;
    m.pushSync = true;
    m.socket.frame({ t: "full", state: m.state, rollback: null });
  });
  const manage = async (id) => {
    await page.click(`[data-thread-actions="${id}"]`);
    await page.waitForSelector("#threadActions[open]", { visible: true });
  };
  const closed = () =>
    page.waitForSelector("#threadActions[open]", { hidden: true });
  const name = (value) =>
    page.$eval(
      "#threadName",
      (el, value) => {
        el.value = value;
        el.dispatchEvent(new Event("input"));
      },
      value,
    );
  const changes = () => page.evaluate(() => window.mock.changes);
  await page.click("#historyButton");
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector("#threadSheet")).transform ===
      "none",
  );
  assert.deepEqual(await results(), ["saved", "second", "first"]);
  assert.equal(await page.$('[data-thread-actions="second"]'), null);
  await search("Nested QA");
  assert.equal((await page.$$("#threadList [data-thread-actions]")).length, 1);
  await search("");
  await manage("first");
  await page.click("#threadRename");
  assert.equal(await page.$eval("#threadName", (el) => el.value), "First chat");
  await name("   ");
  await page.click("#threadSave");
  assert.match(await text("#threadActionError"), /500/);
  await name("a".repeat(501));
  await page.click("#threadSave");
  assert.match(await text("#threadActionError"), /500/);
  await page.keyboard.press("Escape");
  await closed();
  assert.equal((await changes()).length, 0);
  await page.waitForSelector("#threadSheet.open", { visible: true });
  await manage("first");
  await page.click("#threadRename");
  await page.click("#threadSave");
  await closed();
  assert.equal((await changes()).length, 0);
  await manage("first");
  await page.click("#threadRename");
  const title = '里程碑 <b> & "2"';
  await name(`  ${title}  `);
  await page.evaluate(() => {
    const m = window.mock;
    m.state.conversations.find(
      (row) => row.conversationId === "second",
    ).lastMessagePreview = "changed during edit";
    m.socket.frame({ t: "full", state: m.state, rollback: null });
    m.rejectChange = true;
    document.querySelector("#threadName").dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        isComposing: true,
      }),
    );
  });
  assert.equal((await changes()).length, 0);
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () =>
      document.querySelector("#threadActionError").textContent ===
      "Save failed",
  );
  assert.equal(await page.$eval("#threadName", (el) => el.value.trim()), title);
  assert.equal(await text("#threadTitle"), "First chat");
  await page.evaluate(() => {
    window.mock.rejectChange = false;
    window.mock.holdChange = true;
    const form = document.querySelector("#threadRenameForm");
    form.requestSubmit();
    form.requestSubmit();
  });
  assert.equal(await page.$eval("#threadSave", (el) => el.disabled), true);
  assert.equal((await changes()).length, 2);
  await page.evaluate(() => {
    window.mock.holdChange = false;
    window.mock.releaseChange();
  });
  await closed();
  assert.deepEqual((await changes()).at(-1), {
    action: "rename",
    conversationId: "first",
    directoryId: "A",
    title,
    expectedRevision: "name:first:First chat",
  });
  assert.equal(await text("#threadTitle"), title);
  assert.equal(
    await text('[data-conversation="first"] .thread-item-title'),
    title,
  );
  assert.equal(await page.$('[data-conversation="first"] b'), null);
  await search("里程碑");
  assert.deepEqual(await results(), ["first"]);
  await search("");
  console.log(
    "OK: title validation, Escape, IME, live updates during edit, failure/retry, double submit and escaping",
  );

  await page.click('[data-load-more="A"]');
  await page.waitForSelector('[data-thread-actions="extra"]');
  assert.equal(await page.evaluate(() => window.mock.offset), "2");
  await manage("extra");
  assert.equal(await text("#threadPin"), "置顶");
  await page.click("#threadPin");
  await closed();
  assert.deepEqual((await changes()).at(-1), {
    conversationId: "extra",
    directoryId: "A",
    action: "pin",
    pinned: true,
    expectedRevision: "status:active",
  });
  assert.deepEqual(await results(), ["extra", "saved", "second", "first"]);
  assert.equal(await page.$('[data-load-more="A"]'), null);
  assert.equal((await page.$$(".thread-pin-mark")).length, 2);
  await manage("extra");
  assert.equal(await text("#threadPin"), "取消置顶");
  await page.click("#threadRename");
  await name("Renamed while pinned");
  await page.click("#threadSave");
  await closed();
  await page.waitForSelector('[data-conversation="extra"] .thread-pin-mark');
  await manage("extra");
  await page.click("#threadPin");
  await closed();
  assert.equal((await changes()).at(-1).pinned, false);
  assert.deepEqual(await results(), ["saved", "second", "extra", "first"]);
  assert.equal(await page.$('[data-load-more="A"]'), null);
  assert.equal((await page.$$(".thread-pin-mark")).length, 1);
  // 真实首页容量有限：取消置顶会挤出一条普通会话，不能让它从已加载列表和顶栏消失。
  await page.evaluate(() => {
    const m = window.mock;
    const row = m.state.conversations.find(
      (item) => item.conversationId === "first",
    );
    m.state.activeConversation = { ...row };
    m.state.conversations = m.state.conversations.filter(
      (item) => item.conversationId !== "first",
    );
    m.socket.frame({ t: "full", state: m.state, rollback: null });
  });
  assert.deepEqual(await results(), ["saved", "second", "extra", "first"]);
  assert.equal(await text("#threadTitle"), title);
  assert.equal(await page.$('[data-load-more="A"]'), null);
  // 从未点过「加载更多」也会在取消置顶把活动会话挤出首页时显示保底标题/条目。
  await page.evaluate(() => {
    const m = window.mock;
    m.socket.frame({ t: "full", state: m.state, rollback: null });
  });
  assert.equal(await text("#threadTitle"), title);
  assert.notEqual(await page.$('[data-conversation="first"].active'), null);
  await search("backup");
  await manage("other");
  await page.click("#threadPin");
  await closed();
  assert.deepEqual((await changes()).at(-1), {
    conversationId: "other",
    directoryId: "B",
    action: "pin",
    pinned: true,
    expectedRevision: "status:active",
  });
  assert.deepEqual(await results(), ["other"]);
  assert.equal(await text("#threadTitle"), title);
  assert.equal(
    await page.evaluate(() => window.mock.writes.includes("/api/select")),
    false,
  );
  console.log(
    "OK: pinned/active ordering, pagination, rename while pinned, unpin and non-active workspace",
  );
  // 多设备冲突：服务端没收到推送，桥或手机提交了旧版本名称/状态时保留草稿并提示最新值，
  // 再次保存才使用手机填写的新名称。且旧客户端（没有 expectedRevision）仍走原调用。
  await open();
  await page.waitForSelector("#messages .message");
  await page.click("#historyButton");
  await page.waitForSelector("#threadSheet.open", { visible: true });
  await manage("first");
  await page.click("#threadRename");
  await name("Phone title");
  await page.evaluate(() => {
    const m = window.mock;
    const row = m.state.conversations.find(
      (item) => item.conversationId === "first",
    );
    row.title = row.summary = "Desktop title";
    row.nameRevision = "name:first:Desktop title";
    m.state.activeConversation = { ...row };
    m.socket.frame({ t: "full", state: m.state, rollback: null });
  });
  const beforeConflict = (await changes()).length;
  await page.click("#threadSave");
  assert.equal((await changes()).length, beforeConflict);
  assert.equal(await text("#threadTitle"), "Desktop title");
  assert.match(await text("#threadActionError"), /Desktop title/);
  assert.equal(
    await page.$eval("#threadName", (el) => el.value.trim()),
    "Phone title",
  );
  await page.click("#threadSave");
  await closed();
  assert.equal(await text("#threadTitle"), "Phone title");
  const latestChange = (await changes()).at(-1);
  assert.equal(latestChange.title, "Phone title");
  assert.equal(latestChange.expectedRevision, "name:first:Desktop title");
  // 无 expectedRevision 的旧客户端提交仍保持原语义，且不改动桥的版本字段名。
  await page.evaluate(() => {
    window.mock.changes = [];
  });
  assert.equal(
    await page.evaluate(async () => {
      const response = await fetch("/api/conversations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: "second",
          directoryId: "A",
          action: "rename",
          title: "Legacy title",
        }),
      });
      return (await response.json()).ok;
    }),
    true,
  );
  console.log(
    "OK: concurrent rename conflict keeps phone draft and legacy clients still work",
  );
  for (locale of ["en", "zh-TW", "zh-CN"]) {
    await page.setViewport({
      width: 320,
      height: 568,
      isMobile: true,
      hasTouch: true,
    });
    await open();
    await page.waitForSelector("#messages .message");
    assert.equal(
      await page.evaluate(() => document.documentElement.lang),
      locale,
    );
    await page.click("#historyButton");
    await page.waitForSelector("#threadSheet.open", { visible: true });
    assert.equal(
      await page.$eval(
        ".thread-search",
        (el) => el.scrollWidth <= el.clientWidth,
      ),
      true,
    );
    await page.waitForFunction(
      () =>
        getComputedStyle(document.querySelector("#threadSheet")).transform ===
        "none",
    );
    await manage("first");
    assert.doesNotMatch(await text("#threadActionMenu"), /remote\.threads/);
    await page.click("#threadRename");
    assert.equal(
      await page.$eval(
        "#threadActions",
        (el) =>
          el.scrollWidth <= el.clientWidth && el.offsetWidth <= innerWidth,
      ),
      true,
    );
    assert.equal(
      await page.$eval("#threadList", (el) => el.scrollWidth <= el.clientWidth),
      true,
    );
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await closed();
    assert.equal(
      await page.$eval(
        "#connectionBar",
        (el) => el.scrollWidth <= el.clientWidth && el.offsetHeight > 0,
      ),
      true,
    );
    assert.equal(
      await page.evaluate(
        () =>
          document.querySelector(".stage").getBoundingClientRect().top >=
          document.querySelector("#connectionBar").getBoundingClientRect()
            .bottom,
      ),
      true,
    );
    assert.doesNotMatch(await text("#connectionBar"), /remote\.connection/);
  }
  assert.deepEqual(errors, []);
  console.log("OK: narrow viewport and three locales; no page exceptions");
} finally {
  await browser.close();
}
