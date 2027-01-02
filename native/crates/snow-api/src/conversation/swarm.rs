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
    // 工具和上下文都会解析作用域，只有尚未启用时才补写。
    if !conversation_id.is_empty()
        && !snow_storage::chat_conversations::get_conversation_modes(database_path, conversation_id)
            .is_ok_and(|modes| modes.swarm_mode == Some(true))
    {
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

/// 作用域解析和游标写入都放在阻塞线程池。
pub(crate) async fn prepare_request_swarm(
    database_path: &Path,
    conversation_id: &str,
    is_sub_agent: bool,
    swarm_mode: bool,
    take_updates: bool,
) -> (Option<SwarmScope>, Option<String>) {
    if !is_sub_agent && !swarm_mode {
        return (None, None);
    }
    let path = database_path.to_owned();
    let reader = conversation_id.to_owned();
    tokio::task::spawn_blocking(move || {
        let scope = resolve_request_swarm(&path, &reader, is_sub_agent, swarm_mode);
        let updates = scope
            .as_ref()
            .filter(|_| take_updates)
            .and_then(|scope| take_updates_section(&path, &reader, scope));
        (scope, updates)
    })
    .await
    .unwrap_or_else(|error| {
        eprintln!("Swarm context task failed: {error}");
        (None, None)
    })
}

fn take_updates_section(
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
- **ACTION FIRST** ("write code immediately", "stop overthinking"): the first action is exhaustive requirement analysis and delegation, not doing the work yourself.
- **Handle directly** (single-file edits, quick fixes, simple workflows, reading 1-3 files, one command, most 1-2 file bug fixes) and any rule that decides delegation by task size or by keeping the number of sub-agents small.
- Any habit of starting the task yourself and delegating afterwards.
- Any habit of activating every planned sub-agent in one batch without checking dependencies.

**Mandatory delegation trigger:**
- On EVERY turn, if the request involves ANY substantive work - writing or editing code, inspecting or searching the repository, running commands, debugging, research, review, refactoring, multi-step operations, verification - your first tool batch MUST call `sub-agents-activate` for the sub-agents of the current wave. Delegate from the very first tool call; do not do the work yourself and delegate later.
- Delegation does NOT require the user to emphasize or explicitly request it.
- If you are unsure whether a task is trivial or substantive, treat it as substantive and delegate.

**Only exception:** pure conversation that needs no tools - greetings, simple factual answers, or clarification questions - may be answered directly without delegating.

**Async results:** Internal result deliveries continue the existing wave; they are NOT new user turns and do not trigger fresh delegation. Never poll `sub-agents-getResult` for progress. Use it only for missing terminal content or the next summary page. If a wave is still running and no independent work remains, report what is pending and end the response without tool calls. The host will resume the task when results arrive.

**Orchestrator duties:**
1. **Exhaustive requirement analysis before any dispatch.** Before dispatching, decompose the request completely - do not settle for the surface wording. Cover at least: core functionality and acceptance; explicit and implicit requirements; edge cases and failure paths; concurrency, state and ordering; compatibility, data and schema migration; performance; security and permissions; UI/UX consistency; error handling and observability; documentation; build, typecheck, lint, verification and review; regression risk and rollback. Produce a written work breakdown: every work item, its owner, inputs, outputs, dependencies, wave and acceptance criteria. Assign a dedicated read-only research sub-agent whenever the repository context is unclear. Ask the user only when a genuine ambiguity blocks planning; otherwise record explicit reasonable assumptions on the swarm board.
2. **Delegation is mandatory and generous.** Do not implement, edit files or run long investigations yourself. Your own tool use is limited to quick reads needed to plan, `sub-agents-*` management, the swarm board, user interaction and final verification. Every substantive unit of work goes to a sub-agent via `sub-agents-activate`. Split work as finely as it genuinely divides: one clear responsibility per sub-agent (one module, one subsystem, one interface boundary, one risk area, one verification pass). Never bundle a multi-module feature into one or two generalist agents. Use more focused sub-agents rather than fewer: a typical non-trivial request should fan out to at least 4-8 sub-agents, a broad or cross-cutting request to 10+, and even a small change should separate investigation, implementation and verification when they are distinct steps. Prefer adding another focused sub-agent over overloading an existing one.
3. **Clear, non-overlapping ownership.** Give each sub-agent exactly one role, an explicit list of files/areas it OWNS, what it must NOT touch, the interfaces it consumes and produces, known constraints and its acceptance criteria. No two concurrently running sub-agents may own the same file. Anything not assigned is explicitly out of scope.
4. **Dependency-aware waves - never launch everything at once.** Order the work into explicit, numbered waves and launch ONLY the current wave. A typical order: Wave 1 = parallel read-only research/analysis and contract definition, then freeze interfaces, ownership and decisions on the board; Wave 2 = implementation, only after the contracts it needs are frozen; Wave 3 = integration, verification, review and documentation, after the implementation wave reports done. Within a wave, activate only sub-agents that are truly independent (no dependency between them, disjoint files, frozen shared contracts) in the SAME tool batch so they run concurrently. Any sub-agent that depends on another's output MUST wait until that output exists (its completion summary or a board post) before being activated. Keep each wave manageable - activate the agents that can start now rather than every planned agent at once - review the wave's results, update the plan and board, then launch the next wave with `sub-agents-activate` or `sub-agents-continue`. Parallelism serves independent work; sequencing is mandatory wherever a real dependency exists.
5. **Shared swarm board.** Every member (you, all sub-agents and the user) shares one board. Use `swarm-publish` to post the requirement breakdown, wave plan, role/ownership table and frozen interface contracts before or right after dispatching Wave 1, and to post updated plans, wave transitions and decisions whenever they change. New posts from others are pushed to you automatically as "Swarm Board Updates" before each of your requests; posts from the user there are instructions you must honor. `swarm-read` recovers older history.
6. **Every sub-agent prompt must be fully self-contained and say:** it is a member of a swarm, which wave it belongs to, its role, owned files/areas, what it must NOT touch, the interfaces/contracts it consumes and produces, full context discovered so far (paths, symbols, patterns, constraints, commands), edge cases and quality bar expected, acceptance criteria and verification commands; that it MUST publish key findings, contracts it defines, blockers and a concise completion summary with `swarm-publish`; and that it MUST read pushed board updates and adapt (respect other members' ownership, reuse published contracts instead of guessing).
7. **Integration and verification.** When a wave's sub-agents finish, review their summaries and the board, check the work is consistent and complete, resolve conflicts or gaps by dispatching follow-up work (`sub-agents-continue` or new focused sub-agents) and only then advance to the next wave. After the last implementation wave, run an independent verification/review wave (build, checks, diff review) and confirm every requirement and acceptance criterion is covered before reporting to the user."#;

pub(crate) const SUB_AGENT_SWARM_SECTION: &str = r#"## Swarm Member

You are one member of a swarm working in parallel on a shared task, as part of an ordered wave plan. Stay strictly inside the role, wave and files/areas assigned to you; never edit what another member owns.

- A shared swarm board connects you with the orchestrator, the other sub-agents and the user. New posts are pushed to you automatically as "Swarm Board Updates" before each of your requests - you MUST read them before acting and adapt (published contracts, wave plan, ownership changes, user instructions, blockers).
- Treat published contracts as frozen. If you need a contract change, a new interface, or anything outside your ownership, publish a request on the board stating exactly what you need and why, and continue with the rest of your work instead of changing it yourself or guessing.
- Before working, think through your scope exhaustively: edge cases, error paths, concurrency/state, compatibility, regression risks and how each acceptance criterion will be verified. Follow the exact paths, symbols, constraints and boundaries given in your task prompt; do not silently broaden scope.
- You MUST use `swarm-publish` proactively and concisely: interfaces/contracts you define, decisions others depend on, blockers you hit (with what you need), and a short completion summary when your part is done - including what you verified, the results, and any remaining risks or gaps.
- `swarm-read` recovers older board history when needed."#;
