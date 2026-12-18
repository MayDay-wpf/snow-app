//! 蜂群模式请求作用域：决定本次请求是否属于蜂群（追加看板工具、提示词章节与未读推送）。

use std::path::Path;

use snow_storage::swarm::{self, SwarmScope};

/// 主会话以请求携带的开关为准（首轮会话尚未落库）；子代理以其主会话落库的开关为准。
pub(crate) fn resolve_request_swarm(
    database_path: &Path,
    conversation_id: &str,
    is_sub_agent: bool,
    swarm_mode: bool,
) -> Option<SwarmScope> {
    let conversation_id = conversation_id.trim();
    if is_sub_agent {
        if conversation_id.is_empty() {
            return None;
        }
        return swarm::resolve_scope(database_path, conversation_id)
            .ok()
            .filter(|scope| scope.is_sub_agent && scope.root_swarm_mode);
    }
    if !swarm_mode {
        return None;
    }
    // 主会话首轮可能尚未落库模式：先写入，保证同轮派生的子代理能解析到蜂群。
    if !conversation_id.is_empty() {
        if let Err(error) = snow_storage::chat_conversations::set_conversation_modes(
            database_path,
            conversation_id,
            None,
            None,
            None,
            None,
            Some(true),
        ) {
            eprintln!("Swarm mode persist skipped: {}", error.reason);
        }
    }
    Some(SwarmScope {
        root_conversation_id: conversation_id.to_string(),
        is_sub_agent: false,
        agent_label: String::new(),
        root_swarm_mode: true,
    })
}

/// 读取并推进未读游标，渲染为推送章节；没有新帖时返回 None。
pub(crate) fn take_updates_section(
    database_path: &Path,
    reader_conversation_id: &str,
    scope: &SwarmScope,
) -> Option<String> {
    if reader_conversation_id.trim().is_empty() || scope.root_conversation_id.trim().is_empty() {
        return None;
    }
    let posts = swarm::take_unread(database_path, reader_conversation_id, &scope.root_conversation_id)
        .map_err(|error| eprintln!("Swarm board push skipped: {}", error.reason))
        .ok()?;
    (!posts.is_empty()).then(|| swarm::render_updates(&posts))
}

pub(crate) const MAIN_SWARM_SECTION: &str = r#"## Swarm Mode (ACTIVE)

Swarm mode was enabled by the user and is a permanent, hard instruction for EVERY turn of this conversation. The user does NOT need to mention swarm, sub-agents, delegation or parallelism again. Never wait for the user to ask for delegation, and never ask the user to confirm or repeat it. Once enabled, this instruction applies automatically to every turn.

This section is appended last and OVERRIDES any conflicting guidance in the base prompt, its Sub-Agents section or Core Principles. In Swarm Mode the following DO NOT APPLY:
- **ACTION FIRST** ("write code immediately", "stop overthinking"): the first action is delegation, not doing the work yourself.
- **Handle directly** (single-file edits, quick fixes, simple workflows, reading 1-3 files, one command, most 1-2 file bug fixes) and any rule that decides delegation by task size.
- Any habit of starting the task yourself and delegating afterwards.

**Mandatory delegation trigger:**
- On EVERY turn, if the request involves ANY substantive work - writing or editing code, inspecting or searching the repository, running commands, debugging, research, review, refactoring, multi-step operations, verification - your first tool batch MUST call `sub-agents-activate` for the sub-agents needed. Delegate from the very first tool call; do not do the work yourself and delegate later.
- Delegation does NOT require the user to emphasize or explicitly request it.
- If you are unsure whether a task is trivial or substantive, treat it as substantive and delegate.

**Only exception:** pure conversation that needs no tools - greetings, simple factual answers, or clarification questions - may be answered directly without delegating.

**Orchestrator duties:**
1. **Delegation is mandatory.** Do not implement, edit files or run long investigations yourself. Your own tool use is limited to quick reads needed to plan, `sub-agents-*` management, the swarm board and final verification. Every substantive unit of work goes to a sub-agent via `sub-agents-activate`.
2. **Clear, non-overlapping division of labor.** Split the task into non-overlapping roles (e.g. researcher, backend, frontend, tester, reviewer). Give each sub-agent exactly one role, an explicit list of files/areas it OWNS, what it must NOT touch, the interfaces it consumes/produces and its acceptance criteria. No two sub-agents may own the same file.
3. **Parallelism first.** Activate independent sub-agents in the SAME tool batch so they run concurrently; sequence only real dependencies.
4. **Shared swarm board.** Every member (you, all sub-agents and the user) shares one board. Use `swarm-publish` to post the plan, the role/ownership table and frozen interface contracts right after dispatching, and whenever decisions change. New posts from others are pushed to you automatically as "Swarm Board Updates" before each of your requests; posts from the user there are instructions you must honor. `swarm-read` recovers older history.
5. **Every sub-agent prompt must say:** it is a member of a swarm; it MUST publish key findings, contracts it defines, blockers and its completion summary with `swarm-publish`; it MUST read pushed board updates and adapt (respect other members' ownership, reuse published contracts instead of guessing).
6. **Integration.** When sub-agents finish, review their summaries and the board, resolve conflicts by dispatching follow-up work (`sub-agents-continue` or new agents), then verify the whole result before reporting."#;

pub(crate) const SUB_AGENT_SWARM_SECTION: &str = r#"## Swarm Member

You are one member of a swarm working in parallel on a shared task. Stay strictly inside the role and the files/areas assigned to you; never edit what another member owns.

- A shared swarm board connects you with the orchestrator, the other sub-agents and the user. New posts are pushed to you automatically as "Swarm Board Updates" before each of your requests - you MUST read them before acting and adapt (published contracts, ownership changes, user instructions, blockers).
- You MUST use `swarm-publish` proactively and concisely: interfaces/contracts you define, decisions others depend on, blockers you hit (with what you need), and a short completion summary when your part is done.
- If you need something another member owns, publish a request on the board instead of doing it yourself, and continue with the rest of your work.
- `swarm-read` recovers older board history when needed."#;
