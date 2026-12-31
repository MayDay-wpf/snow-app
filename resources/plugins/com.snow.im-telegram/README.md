# Telegram 连接（com.snow.im-telegram）

把 Telegram 当作 Snow App 的轻量入口：不用公网服务器、不用域名、不用反代，只要一个
[BotFather](https://core.telegram.org/bots/features#botfather) 给的 Bot Token，就能在私聊、
群组或话题里下任务、看流式回复、批准工具授权、回答选择题，并把发来的图片、文件与语音
交给绑定会话处理。

对应需求：[Issue #332 IM Connect](https://github.com/MayDay-wpf/snow-app/issues/332) 的
Telegram 渠道（与飞书渠道 `com.snow.im-feishu` 同一套宿主能力）。

## 前置条件

1. 在 Telegram 里找 **@BotFather**，`/newbot` 创建机器人，拿到形如
   `123456789:AA...` 的 **Bot Token**。
2. 群里使用：把机器人拉进群。Telegram 默认开启「隐私模式」，机器人只能收到
   **@它 的消息、回复它的话与命令**；想让它收到群里全部消息，在 BotFather 里
   `/setprivacy` → 选择该机器人 → `Disable`（改完要把机器人移出再加入才生效）。
3. 如果这个机器人以前设置过 webhook，插件启动时会先调用 `deleteWebhook` 移除它
   ——Telegram 的 webhook 与 `getUpdates` 长轮询互斥，不移除会一直返回 409。
4. 在 Snow App 中打开右侧面板「Telegram 连接」，填入 Bot Token 并保存；后台会立刻
   用 `getMe` 校验，通过后开始长轮询。

> 长轮询由插件后台模块（主进程）发起，不需要公网回调地址，也不开放任何入站端口。
> Telegram 在部分网络下不可直连：宿主网络栈遵循应用的代理设置，请先在 Snow App
> 里配置代理。

## 依赖的宿主能力

- 插件**常驻后台模块**（`plugin.json` 的 `background`）与 `ctx.secrets`（Electron safeStorage）。
- `ctx.net.fetch`（经主进程网络栈、遵循应用代理）用于 Bot API 的 JSON 请求。
- 元数据域 `messages` / `runtime` / `interactions` / `apiProfiles`，写动作
  `conversations.create` / `sendMessage` / `abort` / `activate` / `setApiProfile` 与
  `interactions.*`。

## 使用

| 操作 | 说明 |
| --- | --- |
| 直接发消息 | 首次自动在「默认项目」下新建会话并绑定该聊天；之后消息投递到同一会话 |
| 绑定会话被删 | 投递失败时自动解绑，并在「默认项目」下新建会话重新投递原内容 |
| 发送图片 | 下载后以 `@@image:data:<mime>;base64,…@@`（data URL）交给会话，立即可预览；超过「图片直出上限」的大图按文件交付 |
| 发送文件 / 视频 / 语音 | 下载到 `~/.snowapp/telegram-inbox/<日期>/` 后以 `@@file:<路径>@@` 交给会话 |
| 发送相册 | 同一 `media_group_id` 的多张图在 1.5 秒窗口内合并成一条消息投递 |
| 群组 / 话题 | 需 @机器人 或回复机器人的消息；论坛话题按 `message_thread_id` 各自绑定一条会话 |
| `/new [标题]` | 新建会话并重新绑定本聊天 |
| `/stop` | 中止当前绑定会话的运行 |
| `/status` | 查看连接状态、Bot、绑定会话、回复方式与统计 |
| `/model [档案名]` | 查看或切换绑定会话的 API 档案（`-` 表示跟随全局） |
| `/unbind` | 解除本聊天与 Snow 会话的绑定 |
| `/help`、`/start` | 命令帮助 |
| 点草稿上的「停止」 | 中止当前回合（`stopped_message_generation` 更新） |
| 回复「批准 / 拒绝」 | 结算推送过来的工具授权（敏感命令只能由电脑端确认） |
| 回复「1,3」或自定义答案 | 回答推送过来的选择题 |

首次连上时插件会通过 `setMyCommands` 注册上面这份命令菜单（中文默认 + 英文 scope）。

## 面板设置

- **机器人凭据**：Bot Token 写入系统安全存储（Windows DPAPI / macOS 钥匙串 /
  Linux 密钥环），面板只提交一次、不落明文；**Bot API 地址**默认
  `https://api.telegram.org`，自建 [Local Bot API Server](https://github.com/tdlib/telegram-bot-api)
  时填 `http://127.0.0.1:8081`（可解除 20 MB 下载限制、支持本地文件）。
- **默认项目**：新会话创建在该项目下；**API 档案**：新建会话时绑定的档案。
- **回复方式**：流式回推（按 1 秒节流持续更新）或仅最终结果。
- **渲染方式**：富消息（Markdown 直出）/ HTML / 纯文本。
- **私聊用草稿流式**：用 Bot API 10.x 的 `sendMessageDraft` 做预览，见下节。
- **群组需 @机器人**、**允许所有私聊**、**驱动时切换桌面焦点**、**转发待审批与提问**。
- **附件上限 / 图片直出上限**：见「已知边界」。

## 行为说明

- **准入**：私聊走白名单（或全放开），群组必须 @机器人 或回复机器人；两者都只接受真人
  发送者（忽略机器人消息）。被拒绝的私聊用户会出现在面板白名单区，一键批准或忽略。
- **流式回推（私聊，草稿）**：Telegram 在 Bot API 10.1 起提供了 `sendMessageDraft` /
  `sendRichMessageDraft`：草稿是**临时预览**（30 秒自毁），先发空文本即官方
  「Thinking…」占位，随后持续改写草稿；回合结束必须再调用
  `sendRichMessage` / `sendMessage` 发正式消息，否则内容不会留在聊天里。草稿只支持
  私聊，因此群组与话题自动降级为「发一条占位消息 + `editMessageText` 持续编辑」。
- **流式回推（群组，编辑）**：1 秒节流，且受 Telegram 每聊天约 1 条/秒的限制；遇到
  429 会按 `retry_after` 记进闸门后重试。`message is not modified` 视为成功。
- **富消息**：`sendRichMessage` 直接吃 Markdown（标题、列表、表格、代码块、公式），
  单条上限 32768 字符，因此按 12000 字符分片；当前 Bot API 服务器不支持该方法时
  自动降级为 HTML，再降级为纯文本。
- **富消息换行**：Rich Markdown 按 GFM 解析，**段落里的单个换行会被折成空格**（多行
  帮助 / 状态会挤成一段），因此插件对「需要保留换行又不在块级结构里」的行尾自动补
  `<br>`；命令帮助、`/status`、审批与选择题提示本身也改成了「标题 + 列表 / 围栏」结构。
- **分片**：HTML / 纯文本按 4000 字符分片（Telegram 上限 4096）；断点在代码围栏内
  会补上闭合并在下一片重开，断点在 Markdown 表格内会重复表头。
- **会话自愈**：绑定会话被删除后，下一条消息会先自动新建会话并重新绑定，不再卡在
  `Conversation not found`。
- **待处理请求只认当前绑定**：待答提问 / 待授权记录会带上所属会话，`/new`、`/unbind`
  或换绑时自动作废；每次轮询还会与 `interactions` 对账，电脑端已处理或已过期的条目
  会直接删掉。因此结算失败（「问题不存在、已过期或不属于当前会话」）时**不会吞掉**
  你这条消息——它会照常作为普通消息投递给会话，不会再出现「发个你好却提示提交失败」。
- **附件**：图片以 data URL 交给会话——渲染层把标签值**原样**当 `<img src>` 用，
  只有 data URL 在刚发出去时就能预览；落库时宿主会把 data URL 落盘成
  `upload/<日期>/<hash>.<ext>` 短标签，数据库不会被 base64 撑大。其它文件落到
  `telegram-inbox/<日期>/`，以 `@@file:<绝对路径>@@` 交给会话。
- **断线补发**：发送失败时最终结果进入补发队列，网络恢复后自动补发，不重跑工具与审批。
- **重连**：长轮询失败按 2 → 4 → 8 … 秒指数退避（上限 30 秒）；409（其他实例或
  webhook 被设回）会重新删 webhook；401 直接停在下「Token 无效」。

## 已知边界

- **草稿只支持私聊**：`sendMessageDraft` 的 `chat_id` 文档写的是「target private chat」；
  群组 / 话题用编辑消息，代价是每条消息会更新多次（仍受 1 秒节流约束）。
- **下载限制**：官方 Bot API 的 `getFile` 只能下 20 MB 以内的文件；更大的需要自建
  Local Bot API Server（面板里可改地址）。
- **附件下载走代理**：后台模块的 `ctx.net.fetch` 目前只按 UTF-8 返回文本（不支持
  `responseType: "arraybuffer"`），所以二进制附件由 Node 下载。Node 不读系统代理，
  插件会依次探测「应用代理设置 → `https_proxy` 等环境变量 → 系统代理（macOS
  `scutil` / Windows Internet 选项）」，经 HTTP CONNECT 隧道下载并跟随重定向；
  都没有代理时直连。代理探测结果缓存 60 秒，失败信息会写明用的是哪条代理以及
  宿主下载被跳过的原因，方便排查。
- **`interactions` 只覆盖当前激活会话**（与手机远控同源）：绑定会话不是激活会话时，
  其待审批 / 待答提问不会转发；打开「驱动时切换桌面焦点」可以让 IM 驱动的会话成为激活会话。
- **富消息较新**：`sendRichMessage` / `sendMessageDraft` 是 Bot API 10.x 的能力，老版本
  自建 Bot API Server 没有这两个方法，插件会自动退回 HTML 与编辑消息。
- **Markdown 渲染**只在 HTML 回退时做子集转换（粗体、斜体、行内代码、代码围栏、
  链接、标题、引用、列表、表格转等宽块），不追求与 Telegram 富消息完全一致。
- 面板每 2 秒读一次插件存储（后台模块不向面板推送），状态最多有 2 秒延迟。

## 图标与上架

- **安装后**：插件列表、面板标签页与面板标题都用 `assets/telegram.svg`（`plugin.json`
  的 `icon` 与 `panels[].icon` 指向插件目录内的相对路径）。
- **官方市场条目**：市场条目在安装前没有插件目录可读，`icon` 要写宿主能直接渲染的值，
  建议：`"icon": "https://raw.githubusercontent.com/MayDay-wpf/snow-im-telegram/main/assets/telegram.svg"`。

## 开发提示

- 后台入口 `background.mjs` 每次启动都会重新加载；它 import 的 `lib/*.mjs` 会被 Node
  的模块缓存复用，因此入口会先按 `lib/` 的内容指纹（名称 + 大小 + mtime）把整个目录
  复制到临时目录（`<tmp>/snow-im-telegram-lib/<指纹>/lib`）再从那里导入——URL 变了就是
  新模块，所以**重新安装插件即生效，不用重启应用**。临时目录只保留当前指纹一份。
- 面板代码（`index.js`）随面板打开重新加载，改完直接重开面板即可。
- 纯函数（Markdown → HTML、分片、`normalizeBaseUrl`）可以直接用 `node` 跑；接口层可以
  用本地假服务器（把面板里的 Bot API 地址改成 `http://127.0.0.1:<端口>`）联调。

## 文件结构

```
plugin.json          插件清单（面板 + 常驻后台模块 + 隐私声明）
assets/telegram.svg  Telegram 标识（插件列表与面板标签页图标）
index.js             设置面板（ESM 单文件，blob 加载不支持相对导入）
background.mjs       常驻后台模块入口（配置热更新、密钥交接、Bot 校验、命令注册）
lib/telegram.mjs     Bot API 封装（请求、限流闸门、Markdown→HTML、分片、附件下载）
lib/poller.mjs       长轮询（删除 webhook、offset 推进、退避、429/409/401 处理）
lib/router.mjs       路由（准入、绑定、命令、流式回推、审批回包、附件、相册、补发）
lib/store.mjs        插件存储读写（配置 / 状态 / 绑定 / 游标 / 补发队列）
styles.css           面板样式（只使用主题变量）
locales/*.json       面板文案
```

## 参考资料

- Telegram Bot API 官方文档：<https://core.telegram.org/bots/api>
  （`getUpdates`、`sendMessage`、`sendRichMessage`、`sendMessageDraft`、`editMessageText`、
  `getFile`、`setMyCommands`、格式与富消息上限均以该文档为准）
- 创建机器人与隐私模式：<https://core.telegram.org/bots/features>
- Local Bot API Server：<https://github.com/tdlib/telegram-bot-api>
