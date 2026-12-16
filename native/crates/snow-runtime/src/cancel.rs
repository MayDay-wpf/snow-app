use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use napi::bindgen_prelude::*;
use tokio_util::sync::CancellationToken;

static CANCEL_REGISTRY: Mutex<Option<HashMap<String, CancellationToken>>> = Mutex::new(None);

/// Stream IDs that received a cancel call *before* the token was registered.
/// `create_and_register` checks this set and, if present, creates an
/// already-cancelled token so the stream aborts immediately.
static PRE_CANCELLED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// Separate registry for conversation-summary cancellation tokens, keyed by
/// conversation id. Unlike streams, summary generation is a non-streaming
/// HTTP request with no stream id, so it gets its own registry. This allows
/// `handleAbort` / `handleRollback` to cancel an in-flight summary by
/// conversation id so the summary's `update_conversation_summary` write
/// transaction is skipped, releasing the database lock for a subsequent
/// delete/truncate.
static SUMMARY_REGISTRY: Mutex<Option<HashMap<String, CancellationToken>>> = Mutex::new(None);

fn with_registry<F, R>(f: F) -> R
where
    F: FnOnce(&mut HashMap<String, CancellationToken>) -> R,
{
    let mut guard = CANCEL_REGISTRY
        .lock()
        .expect("Cancel registry mutex poisoned");
    let registry = guard.get_or_insert_with(HashMap::new);
    f(registry)
}

fn with_pre_cancelled<F, R>(f: F) -> R
where
    F: FnOnce(&mut HashSet<String>) -> R,
{
    let mut guard = PRE_CANCELLED
        .lock()
        .expect("Pre-cancelled set mutex poisoned");
    let set = guard.get_or_insert_with(HashSet::new);
    f(set)
}

fn with_summary_registry<F, R>(f: F) -> R
where
    F: FnOnce(&mut HashMap<String, CancellationToken>) -> R,
{
    let mut guard = SUMMARY_REGISTRY
        .lock()
        .expect("Summary registry mutex poisoned");
    let registry = guard.get_or_insert_with(HashMap::new);
    f(registry)
}

/// Register a cancellation token for the given stream id.
/// If a token already exists for the same id it is replaced.
pub fn register_stream(stream_id: &str, token: CancellationToken) {
    with_registry(|registry| {
        registry.insert(stream_id.to_string(), token);
    });
}

/// Cancel a stream. Only tool execution handles remain registered until cleanup.
///
/// If the token has not been registered yet (the stream is still in the
/// initial HTTP request phase), the id is added to a pre-cancelled set so
/// that `create_and_register` will produce an already-cancelled token.
///
/// Returns `true` if a token was found and cancelled, `false` otherwise.
pub fn cancel_stream(stream_id: &str) -> bool {
    // Tool executions may be polled after cancellation (queued ComfyUI jobs).
    // Keep their handle until unregister; ordinary streams still remove on cancel.
    let cancelled = with_registry(|registry| {
        let token = if stream_id.starts_with(TOOL_EXECUTION_PREFIX) {
            registry.get(stream_id).cloned()
        } else {
            registry.remove(stream_id)
        };
        if let Some(token) = token {
            token.cancel();
            true
        } else {
            false
        }
    });

    if !cancelled {
        with_pre_cancelled(|set| {
            set.insert(stream_id.to_string());
        });
    }

    cancelled
}

/// Remove the token from the registry without cancelling it.
/// Called when the stream finishes normally.
pub fn unregister_stream(stream_id: &str) {
    with_registry(|registry| {
        registry.remove(stream_id);
    });
    with_pre_cancelled(|set| {
        set.remove(stream_id);
    });
}

/// Get a clone of the token for the given stream id, if it exists.
pub fn get_token(stream_id: &str) -> Option<CancellationToken> {
    with_registry(|registry| registry.get(stream_id).cloned())
}

/// Validate that a stream id is a non-empty trimmed string.
pub fn validate_stream_id(stream_id: &str) -> Result<String> {
    let trimmed = stream_id.trim();
    if trimmed.is_empty() {
        return Err(napi::Error::from_reason("Stream ID is required"));
    }
    Ok(trimmed.to_string())
}

/// Convenience function to create and register a new token for a stream.
///
/// If the stream id is in the pre-cancelled set (cancel was called before
/// the token existed), the returned token is already cancelled so the stream
/// loop exits immediately on the first `tokio::select!` iteration.
pub fn create_and_register(stream_id: &str) -> CancellationToken {
    let was_pre_cancelled = with_pre_cancelled(|set| set.remove(stream_id));

    let token = CancellationToken::new();
    if was_pre_cancelled {
        token.cancel();
    }
    register_stream(stream_id, token.clone());
    token
}

/// Register a cancellation token for a conversation's summary generation.
/// Called at the start of `generate_conversation_summary` in the NAPI layer.
/// If a token already exists for the same conversation id it is replaced.
pub fn register_summary(conversation_id: &str, token: CancellationToken) {
    with_summary_registry(|registry| {
        registry.insert(conversation_id.to_string(), token);
    });
}

/// Trigger cancellation for a conversation's in-flight summary and remove
/// the token from the registry. Returns `true` if a token was found and
/// cancelled, `false` otherwise (e.g. the summary already finished).
pub fn cancel_summary(conversation_id: &str) -> bool {
    with_summary_registry(|registry| {
        if let Some(token) = registry.remove(conversation_id) {
            token.cancel();
            true
        } else {
            false
        }
    })
}

/// Remove the summary token from the registry without cancelling it.
/// Called when the summary finishes normally (success or error).
pub fn unregister_summary(conversation_id: &str) {
    with_summary_registry(|registry| {
        registry.remove(conversation_id);
    });
}

// ============================================================================
// Tool-call correction cancellation, keyed by conversation id. The repair
// request belongs to the conversation's AI loop but runs as an auxiliary
// (ephemeral) HTTP call with no stream id, so aborting the loop used to leave
// it running: the loop kept awaiting the repair answer, the session stayed in
// the running state and no new message could be sent / rolled back. Aborts now
// cancel the token here as well. Each registration carries a generation so a
// late finisher cannot evict the token of a newer request.
// ============================================================================

type CorrectionEntry = (u64, CancellationToken);

static CORRECTION_REGISTRY: Mutex<Option<HashMap<String, CorrectionEntry>>> = Mutex::new(None);
static CORRECTION_GENERATION: AtomicU64 = AtomicU64::new(1);

fn with_correction_registry<F, R>(f: F) -> R
where
    F: FnOnce(&mut HashMap<String, CorrectionEntry>) -> R,
{
    let mut guard = CORRECTION_REGISTRY
        .lock()
        .expect("Correction registry mutex poisoned");
    let registry = guard.get_or_insert_with(HashMap::new);
    f(registry)
}

/// Register the correction token of a conversation and return its generation.
/// A still-registered token (a request left over from a previous run) is
/// cancelled before being replaced.
pub fn register_correction(conversation_id: &str, token: CancellationToken) -> u64 {
    let generation = CORRECTION_GENERATION.fetch_add(1, Ordering::Relaxed);
    let previous = with_correction_registry(|registry| {
        registry.insert(conversation_id.to_string(), (generation, token))
    });
    if let Some((_, previous)) = previous {
        previous.cancel();
    }
    generation
}

/// Cancel the in-flight correction of a conversation. Returns `true` when a
/// request was running. Unlike stream cancellation this never records a
/// pre-cancelled id: cancelling with nothing in flight must not poison the
/// next correction of the same conversation.
pub fn cancel_correction(conversation_id: &str) -> bool {
    with_correction_registry(|registry| match registry.remove(conversation_id) {
        Some((_, token)) => {
            token.cancel();
            true
        }
        None => false,
    })
}

/// Remove the correction token without cancelling it. Only the registration
/// that still owns the entry may remove it (guarded by its generation).
pub fn unregister_correction(conversation_id: &str, generation: u64) {
    with_correction_registry(|registry| {
        let owned = registry
            .get(conversation_id)
            .is_some_and(|(current, _)| *current == generation);
        if owned {
            registry.remove(conversation_id);
        }
    });
}

// ============================================================================
// Tool execution cancellation (bash subprocesses and similar long-running
// tools).  Each in-flight tool execution gets its own UUID, stored under a
// dedicated prefix so it can never collide with a stream id.  Session aborts
// and the per-tool UI stop button both cancel by this id, which races the
// child process wait in the executing service and kills the process tree.
// ============================================================================

const TOOL_EXECUTION_PREFIX: &str = "tool:";

/// Why a tool execution was cancelled: "user" (stop button / session abort),
/// "timeout" (renderer countdown watchdog) or "shutdown". Recorded per id so
/// the executing service can report the real termination reason instead of
/// treating every cancel as a user stop.
static TOOL_CANCEL_REASONS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn with_tool_cancel_reasons<F, R>(f: F) -> R
where
    F: FnOnce(&mut HashMap<String, String>) -> R,
{
    let mut guard = TOOL_CANCEL_REASONS
        .lock()
        .expect("Tool cancel reason mutex poisoned");
    let map = guard.get_or_insert_with(HashMap::new);
    f(map)
}

/// Register a fresh cancellation token for a tool execution.  If a cancel
/// was already requested before registration (pre-cancelled), the returned
/// token is created already-cancelled so the execution aborts immediately.
pub fn register_tool_execution(tool_execution_id: &str) -> CancellationToken {
    create_and_register(&format!("{TOOL_EXECUTION_PREFIX}{tool_execution_id}"))
}

/// Register another handle for the same operation. In particular, a queued image
/// task must observe a stop issued via the tool handle before admission finished.
pub fn register_tool_execution_alias(tool_execution_id: &str, token: &CancellationToken) {
    let key = format!("{TOOL_EXECUTION_PREFIX}{tool_execution_id}");
    register_stream(&key, token.clone());
    if with_pre_cancelled(|set| set.remove(&key)) {
        token.cancel();
    }
}

/// Trigger cancellation for a tool execution. The handle lives until unregister.
pub fn cancel_tool_execution(tool_execution_id: &str) -> bool {
    cancel_tool_execution_with_reason(tool_execution_id, "user")
}

/// Like `cancel_tool_execution`, but records why the execution was cancelled
/// so the executor can distinguish a user stop from an automatic timeout.
pub fn cancel_tool_execution_with_reason(tool_execution_id: &str, reason: &str) -> bool {
    with_tool_cancel_reasons(|map| {
        map.insert(tool_execution_id.to_string(), reason.to_string());
    });
    cancel_stream(&format!("{TOOL_EXECUTION_PREFIX}{tool_execution_id}"))
}

/// Take (read + remove) the recorded cancel reason for a tool execution.
pub fn take_tool_cancel_reason(tool_execution_id: &str) -> Option<String> {
    with_tool_cancel_reasons(|map| map.remove(tool_execution_id))
}

/// Remove the tool-execution token without cancelling it.  Called when the
/// execution finishes normally (success, timeout or error).
pub fn unregister_tool_execution(tool_execution_id: &str) {
    unregister_stream(&format!("{TOOL_EXECUTION_PREFIX}{tool_execution_id}"));
    with_tool_cancel_reasons(|map| {
        map.remove(tool_execution_id);
    });
    with_tool_detachable(|set| {
        set.remove(tool_execution_id);
    });
}

// ============================================================================
// Detachable tool executions (foreground -> background switch).  Only
// executions that explicitly registered here may be moved to the background
// while they run: warm-shell sessions and remote channels cannot hand their
// process over, so a detach request for them must be rejected instead of
// aborting the command.
// ============================================================================

static TOOL_DETACHABLE: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn with_tool_detachable<F, R>(f: F) -> R
where
    F: FnOnce(&mut HashSet<String>) -> R,
{
    let mut guard = TOOL_DETACHABLE
        .lock()
        .expect("Tool detachable set mutex poisoned");
    let set = guard.get_or_insert_with(HashSet::new);
    f(set)
}

/// Mark a running tool execution as safe to switch into a background task.
pub fn mark_tool_detachable(tool_execution_id: &str) {
    with_tool_detachable(|set| {
        set.insert(tool_execution_id.to_string());
    });
}

/// Ask the executor of a running tool execution to hand its process over to
/// the background task registry. Returns `false` when the execution is
/// unknown, already settled, or cannot be switched (the command keeps running
/// in the foreground, untouched).
pub fn request_tool_detach(tool_execution_id: &str) -> bool {
    if !with_tool_detachable(|set| set.remove(tool_execution_id)) {
        return false;
    }
    let key = format!("{TOOL_EXECUTION_PREFIX}{tool_execution_id}");
    if get_token(&key).is_none() {
        return false;
    }
    with_tool_cancel_reasons(|map| {
        map.insert(tool_execution_id.to_string(), "detach".to_string());
    });
    cancel_stream(&key)
}

/// Read the token of a tool execution by its **raw** id (the one handed to the
/// executor), applying the registry prefix internally.  Callers that only hold
/// the execution id must use this instead of `get_token`, which expects the
/// fully-prefixed key and would silently return `None` here.
pub fn get_tool_execution_token(tool_execution_id: &str) -> Option<CancellationToken> {
    get_token(&format!("{TOOL_EXECUTION_PREFIX}{tool_execution_id}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_a_regular_stream_still_removes_its_handle() {
        let id = "test-cancel-regular-stream";
        let token = CancellationToken::new();
        register_stream(id, token.clone());
        assert!(cancel_stream(id));
        assert!(token.is_cancelled());
        assert!(get_token(id).is_none());
    }

    /// Tool execution 的 raw id 必须能通过专用函数读到（带 `tool:` 前缀）。
    #[test]
    fn tool_execution_token_uses_the_prefixed_key() {
        let id = "test-tool-execution-token";
        register_tool_execution(id);
        assert!(get_tool_execution_token(id).is_some());
        // 直接用无前缀的 get_token 不应命中。
        assert!(get_token(id).is_none());
        assert!(cancel_tool_execution(id));
        assert!(cancel_tool_execution(id));
        assert!(
            get_tool_execution_token(id)
                .map(|token| token.is_cancelled())
                .unwrap_or(false)
        );
        unregister_tool_execution(id);
        assert!(get_tool_execution_token(id).is_none());
    }
}
