# Architecture Overview

> For developers: Snow App's layer responsibilities, communication boundaries, startup order, and primary AI run path.
> Continue with [Agent Runtime and Tool Orchestration](4-agent-runtime-and-tool-orchestration.md), [Storage, Migration, Backup, and Recovery](5-storage-migration-backup-and-recovery.md), and [Feature Module Architecture and Data-Flow Diagrams](6-feature-module-architecture-and-data-flow-diagrams.md).

## 1. Technology Stack

| Layer    | Technology                             | Primary responsibilities                                                                                               |
| -------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Renderer | React 19, TypeScript, Vite             | UI, conversation state, main agent loop, authorization UX                                                              |
| Preload  | Electron contextBridge                 | Flattens <!-- docs-fact:preload-api-count -->30<!-- /docs-fact --> API objects into controlled `window.snow.*` methods |
| Main     | Electron 37, TypeScript                | Lifecycle, IPC orchestration, windows, PTY/SSH, browser, updates                                                       |
| Native   | Rust, napi-rs, Tokio                   | Provider adapters, MCP, SQLite, checkpoints, codebase indexing                                                         |
| Storage  | SQLite, file system                    | `~/.snowapp/snowapp.db`, resource files, and multiple config domains                                                   |
| Build    | electron-vite, Cargo, electron-builder | Multi-entry bundling and platform-native `.node` artifacts                                                             |

## 2. Layered Architecture

```mermaid
flowchart TD
    renderer["Renderer: React UI and agent loop\nsrc/renderer"]
    preload["Preload: contextBridge\nsrc/preload"]
    main["Main: Electron orchestration\nsrc/main"]
    gate["nativeBridge Proxy\nstorageReady gate"]
    native["Native: Rust capabilities\nnnative/crates"]
    stores["SQLite and file systems"]

    renderer -->|"window.snow.*"| preload
    preload -->|"IPC invoke and events"| main
    main --> gate
    gate -->|"napi-rs"| native
    native --> stores
```

- The renderer has no Node access; system capabilities must use preload's allowlisted APIs.
- Main owns Electron resources and cross-layer orchestration, not SQLite connections.
- Rust owns provider streams, MCP execution, persistence, and file checkpoints.
- The main agent state machine lives in renderer `useAgentLoop.ts`; `native/crates/snow-exports/src/engine.rs` is one capability export, not the sole complete loop.

## 3. Communication Chains

### 3.1 Ordinary request: renderer to storage

```mermaid
sequenceDiagram
    participant UI as React component
    participant P as Preload API
    participant IPC as Main IPC handler
    participant G as nativeBridge gate
    participant R as Rust export and service
    participant DB as SQLite

    UI->>P: window.snow.listChatConversations
    P->>IPC: ipcRenderer.invoke
    IPC->>G: native method
    G->>G: await storageReady
    G->>R: napi-rs call
    R->>DB: rusqlite query
    DB-->>UI: serialized result through the same chain
```

`src/preload/index.ts` currently combines **<!-- docs-fact:preload-api-count -->30<!-- /docs-fact --> flat API objects**: `snowSyncApi`, `apiConfigApi`, `appLockApi`, `configApi`, `conversationApi`, `workspaceApi`, `sshApi`, `gitApi`, `systemApi`, `ptyApi`, `windowApi`, `memoApi`, `diffCommentApi`, `fileReviewAnnotationApi`, `memoryApi`, `scheduledTaskApi`, `personalizationApi`, `userscriptsApi`, `pluginsApi`, `imageGenerationApi`, `comfyuiApi`, `imageLibraryApi`, `htmlPreviewApi`, `storageApi`, `resourceApi`, `ideApi`, `petApi`, `remoteControlApi`, `promptOptimizationApi`, and `repoWikiApi`. Methods live directly under `window.snow`; types are in `src/preload/types/`. The count is verified against source by `npm run check:docs`.

### 3.2 The storageReady gate

`loadNativeBridge()` loads `native/index.cjs` and retains the raw binding. The Proxy returned for database-backed calls waits for `storageReady`, while storage-independent methods (git, filesystem, process — see `STORAGE_INDEPENDENT_METHODS`) run directly, so startup requests are not all held behind one gate and released in the same instant. The gate opens as soon as `initializeAppStorage` returns; startup housekeeping (checkpoint layout migration, request-logging reset) runs after that. Bootstrap initialization must use `getRawNative()`; otherwise initialization would wait for itself and deadlock.

### 3.3 AI streaming events

```mermaid
sequenceDiagram
    participant AL as Renderer useAgentLoop
    participant P as apiConfigApi
    participant H as chatHandlers
    participant R as Rust provider adapter

    AL->>P: createResponseStream request
    P->>P: create streamId and register chunk listener
    P->>H: invoke chat:create-response-stream
    H->>R: native.createResponseStream
    loop Provider chunks
        R-->>H: napi callback
        H-->>P: safeSend with streamId and chunk
        P-->>AL: filter streamId and call onChunk
    end
    R-->>AL: final response through invoke result
```

`src/main/app/sessionProxy.ts` only configures Electron `session` network proxies so `net.fetch`, webviews, and updater traffic follow proxy settings. It does not relay AI tokens or tool events. Rust-side outbound requests (the provider adapters in `snow-api/src/`, `snow-ai/src/models.rs` model listing, and the HTTP MCP transport in `snow-mcp/src/external/http.rs`) do not use Electron sessions; they apply the same proxy configuration centrally in `snow-api/src/http_client.rs` (with NO_PROXY loopback / intranet bypass).

## 4. Agent Runtime and Rust Capability Split

Renderer `runAgentLoop` maintains per-conversation `runId`, `streamId`, abort/pause state, and queued messages. Each round requests the model, parses `toolCallsJson`, runs authorization and Hooks, invokes tools, and passes `toolResultsJson` into the next round. It stops when no tool call remains; multiple conversations can continue independently in the background.

Rust `api/conversation/stream.rs` dispatches by `request_method` to four protocols: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini. Each adapter builds payloads, converts normalized history, parses streaming events, accumulates text/thinking/tool calls/usage, and persists the round. Cross-provider tool-history conversion is centralized in `api/conversation/tool_messages.rs`.

## 5. Main and Native Modules

### 5.1 Main

`src/main/ipc/registerIpcHandlers.ts` is the authoritative IPC registration list and currently registers **32 groups**: PTY, native, app lock, API config, chat, prompt optimization, config, conversation, workspace, IDE, SSH, Git, window, notification, memo, memory, diff comment, file review annotation, scheduled tasks, personalization, image, image library, HTML preview, storage, browser password, browser history, userscripts, plugins, pets, process, remote control, and repo wiki. `browserNetworkRecorder`, `browserStorageState`, and `browserTrace` are support modules, not registration groups.

| Area            | Responsibility                                                   |
| --------------- | ---------------------------------------------------------------- |
| `app/`          | Bootstrap, windows, protocols, tray, network proxy, storageReady |
| `ipc/handlers/` | Validation and business orchestration                            |
| `native/`       | Binding load, types, and storage gate                            |
| `pty/`, `ssh/`  | Local terminals and remote workspaces                            |
| `browser/`      | Webview popups and browser support                               |
| `updater/`      | Platform update flows                                            |

### 5.2 Native

Rust is split into <!-- docs-fact:native-crate-count -->19<!-- /docs-fact --> business crates under `native/crates/`; `native/src` only keeps `lib.rs` (`pub use snow_exports::*`). The napi export surface is centralized in `native/crates/snow-exports`, which re-exports every business crate through domain modules and currently carries <!-- docs-fact:napi-export-count -->656<!-- /docs-fact --> `#[napi]` annotations (functions, types, and members).

The direct batch in `native/crates/snow-storage-services/src/database.rs::create_schema` creates 43 tables, followed by `image_library::ensure_image_library_table`; the current core business schema is therefore **44 tables including `image_library`**. Codebase indexing also creates auxiliary or per-project dynamic tables. `native/crates/snow-storage-services/src/services/` currently contains **42 service implementation entries (36 single-file modules plus 6 directory modules) and `mod.rs`**.

The **<!-- docs-fact:builtin-mcp-service-count -->22<!-- /docs-fact --> fixed-order built-in MCP services**, listed by Rust module name, are filesystem, bash, todo, grep, websearch, browser, user_interaction, sub_agents, codebase, app_control, config, terminal, imagegen, lsp, workflow, memory, computer_use, html_render, decision, tool_search, comfyui, and context_recall. Their order stabilizes the model tool array and prompt cache, so new services must be appended to the end of the list. The Skills tool is injected dynamically by `SkillsService`; `remote_workspace.rs` supports SSH and is not one of the built-in services.

## 6. Startup Flow

```mermaid
sequenceDiagram
    participant E as Electron bootstrap
    participant W as Main window
    participant I as IPC and browser support
    participant N as Raw native binding
    participant S as Application services

    E->>E: set Chromium switches and scheme privileges
    E->>E: acquire single-instance lock and set app identity
    E->>E: app.whenReady and register protocols
    E->>W: create window first for boot loader
    E->>E: init tray and sync built-in skills and docs
    E->>I: register 25 IPC groups and browser support
    W-->>E: did-finish-load
    E->>N: getRawNative
    E->>S: initializeApplicationServices
    S->>S: initialize storage and migrations
    S->>S: cancel stale running sub-agents
    S->>S: ensure active default workspace and disable request log
    S->>S: markStorageReady
    E->>E: apply network proxy and persisted theme
```

The window is created first; heavy native loading and storage initialization wait until the first page load. Normal native calls queue at the gate, while initialization itself bypasses it.

## 7. One AI Conversation

```mermaid
sequenceDiagram
    participant U as User
    participant L as Renderer agent loop
    participant M as Rust model adapter
    participant D as SQLite
    participant A as Authorization and Hooks
    participant T as Rust MCP tools

    U->>L: send message
    L->>L: create checkpoint and run onUserMessage
    loop Model and tool rounds
        L->>M: stream normalized context
        M-->>L: text, thinking, tool calls, usage
        M->>D: store chat exchange and usage
        alt Tool calls exist
            L->>A: toolConfirmation and user policy
            A-->>L: allow or deny
            L->>T: beforeToolCall then call_mcp_tool
            T-->>L: masked tool result
            L->>A: afterToolCall
            L->>L: build toolResultsJson
        else No tool calls
            L->>L: finish or consume queued user message
        end
    end
    L->>L: run onStop and refresh UI state
```

Checkpoints are supplemented around tool calls. Sub-agent allowed-tools and sensitive bash authorization also have Rust-side enforcement. Parallel image generation and parallel sub-agents use dedicated orchestration and must not be modeled as universally serial tool execution.

## 8. Key Design Decisions and Source Anchors

| Decision                    | Rationale                                                                               | Authoritative anchor                                                                           |
| --------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Agent loop in renderer      | Conversation UI, authorization, pause, and background state share one runtime           | `src/renderer/components/mainContent/chatMessages/hooks/useAgentLoop.ts`                       |
| No Node in renderer         | Reduces attack surface to allowlisted capabilities                                      | `src/preload/index.ts`                                                                         |
| Window before storage       | Shows the boot loader as early as possible                                              | `src/main/app/bootstrap.ts`                                                                    |
| Automatic nativeBridge gate | Avoids duplicated readiness checks in every IPC handler                                 | `src/main/native/nativeBridge.ts`                                                              |
| Providers and MCP in Rust   | Unifies streaming, tool security boundaries, and persistence                            | `native/crates/snow-api/src/conversation/stream.rs`, `native/crates/snow-mcp/src/tools/mod.rs` |
| SQLite WAL                  | Supports concurrent readers and one writer; backups must still preserve WAL consistency | `native/crates/snow-storage-services/src/database.rs`                                          |
| Stable built-in tool order  | Stabilizes request bodies and prompt caches                                             | `native/crates/snow-mcp/src/builtin.rs`                                                        |
| streamId-isolated AI chunks | Supports concurrent conversations without cross-stream events                           | `src/preload/modules/apiConfigApi.ts`, `src/main/ipc/handlers/chatHandlers.ts`                 |
