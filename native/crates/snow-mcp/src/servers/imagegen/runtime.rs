//! Durable task supervisor. Caller cancellation drops only the receipt waiter, not the paid request.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Instant,
};

use chrono::{SecondsFormat, Utc};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use tokio::sync::oneshot;

use super::*;
use crate::storage::services::image_generation::{self as tasks, ImageGenerationTaskSnapshot};
use crate::utils::panic_guard::guard_panic;

const FINALIZATION_TIMEOUT_SECS: u64 = 60;

struct TaskCancellation {
    task_id: String,
    token: tokio_util::sync::CancellationToken,
}

impl TaskCancellation {
    fn new(task_id: &str, tool_id: Option<&str>) -> Self {
        use crate::api::cancel;
        // An early stop may already be recorded. Alias the existing token instead
        // of waiting on a second event, even when the outer invoke is about to end.
        let token = match tool_id.and_then(cancel::get_tool_execution_token) {
            Some(token) => {
                cancel::register_tool_execution_alias(task_id, &token);
                token
            }
            None => cancel::register_tool_execution(task_id),
        };
        Self {
            task_id: task_id.to_owned(),
            token,
        }
    }
}

impl Drop for TaskCancellation {
    fn drop(&mut self) {
        crate::api::cancel::unregister_tool_execution(&self.task_id);
    }
}

#[derive(Clone)]
struct Admission {
    task: ImageGenerationTaskSnapshot,
    execute: bool,
    timeout_secs: u64,
    budget_ms: u64,
    deadline_at: String,
}

impl Admission {
    fn pending(&self) -> Value {
        json!({
            "status": "pending", "taskId": self.task.task_id,
            "batchId": self.task.batch_id, "conversationId": self.task.conversation_id,
            "interactionId": self.task.interaction_id, "callId": self.task.call_id,
            "asynchronous": self.task.asynchronous,
            "timeoutSecs": self.timeout_secs, "budgetMs": self.budget_ms,
            "deadlineAt": self.deadline_at, "task": self.task,
            "content": [{ "type": "text", "text": "Image generation accepted. The persisted task, not this receipt, determines completion." }],
            "contentPreview": "Image generation accepted and is pending completion."
        })
    }
}

// Resolve exactly as generation will, against the same saved snapshot. A name,
// protocol alias, disabled item or ambiguous model must never select another graph.
fn workbench_binding<'a>(
    args: &Value,
    settings: &'a ImageGenSettings,
) -> napi::Result<(&'a ImageGenChannel, ImageGenModelItem)> {
    let denied = || {
        profile_runtime::invalid("Expected a unique enabled local ComfyUI binding and sync mode")
    };
    if args.get("mode").and_then(Value::as_str) != Some("sync") {
        return Err(denied());
    }
    let (_, channel) = resolve_channel(args, settings).map_err(|_| denied())?;
    let model = args
        .get("model")
        .and_then(Value::as_str)
        .ok_or_else(denied)?
        .trim();
    let mut matches = channel.get_model_items().into_iter().filter(|item| {
        item.model.trim().eq_ignore_ascii_case(model) || item.id.trim().eq_ignore_ascii_case(model)
    });
    let item = matches.next().ok_or_else(denied)?;
    if matches.next().is_some()
        || settings
            .channels
            .iter()
            .filter(|c| c.id.eq_ignore_ascii_case(&channel.id))
            .count()
            != 1
    {
        return Err(denied());
    }
    profile_runtime::check_workbench_route(args, channel, Some(&item), &channel_base_url(channel))?;
    Ok((channel, item))
}

const MAX_LAYOUT_BYTES: usize = 256 * 1024;

fn saved_layout(
    settings: &ImageGenSettings,
    channel_id: &str,
    model: &str,
    expected_hash: &str,
) -> napi::Result<String> {
    use crate::comfyui::{
        convert, effective, policy::ControlPolicy, policy::Exposure, profile, workflow,
    };

    let denied =
        || profile_runtime::invalid("No authorized layout template for this saved workflow");
    if expected_hash.len() != 64 || !expected_hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(denied());
    }
    let args = json!({"provider": channel_id, "model": model, "mode": "sync"});
    let (channel, item) = workbench_binding(&args, settings)?;
    // Never resolve user input as a path, or fall back to a canvas/network lookup.
    let binding = [item.workflow.trim(), channel.workflow.trim()]
        .into_iter()
        .find(|value| !value.is_empty())
        .ok_or_else(denied)?;
    if binding.len() > workflow::MAX_WORKFLOW_BYTES {
        return Err(denied());
    }
    let text = workflow::read_workflow_text(binding).map_err(|_| denied())?;
    if text.len() > workflow::MAX_WORKFLOW_BYTES {
        return Err(denied());
    }
    let graph: Value = serde_json::from_str(&text).map_err(|_| denied())?;
    if profile::workflow_hash(&graph) != expected_hash {
        return Err(profile_runtime::invalid(
            "Workflow changed; refresh the workflow contract",
        ));
    }
    let raw_map = if item.param_map.trim().is_empty() {
        &channel.param_map
    } else {
        &item.param_map
    };
    let overrides = workflow::parse_param_map(raw_map).map_err(|_| denied())?;
    let task = item.task_contract.as_ref();
    let info = crate::servers::comfyui::cached_object_info(&channel.base_url);
    let controls = effective::workbench_controls_with_info(
        &graph,
        &overrides,
        item.agent_controls.as_ref(),
        task,
        info.as_ref(),
    )
    .map_err(|_| denied())?;
    let policy = ControlPolicy::from_json(Some(&controls)).map_err(|_| denied())?;
    let scope = profile::WorkflowScope::new(&graph, info.as_ref(), task);
    let map = workflow::merge_param_map(convert::scoped_param_map(&scope), overrides);
    let [target] = map.get("layout").ok_or_else(denied)?.as_slice() else {
        return Err(denied());
    };
    let path = workflow::normalize_path(target);
    // Only an actual literal layout socket on the active branch, not an alias to
    // arbitrary JSON, a linked input, or another semantic's locked destination.
    if policy.exposure_for("layout") == Exposure::Locked
        || path
            .split_once('.')
            .is_none_or(|(_, field)| field != "inputs.layout")
        || map.iter().any(|(key, paths)| {
            key != "layout"
                && paths
                    .iter()
                    .any(|p| workflow::normalize_path(p).eq_ignore_ascii_case(&path))
        })
        || !scope
            .candidates_for(info.as_ref(), &policy)
            .iter()
            .any(|c| workflow::normalize_path(&c.path) == path && c.value_type == "object")
    {
        return Err(denied());
    }
    let layout = match workflow::read_path(&scope.graph, &path) {
        Some(Value::String(text)) if text.len() <= MAX_LAYOUT_BYTES => {
            serde_json::from_str::<Value>(text).map_err(|_| denied())?
        }
        Some(value @ Value::Object(_)) => value.clone(),
        _ => return Err(denied()),
    };
    if !layout.is_object() {
        return Err(denied());
    }
    let output = layout.to_string();
    if output.len() > MAX_LAYOUT_BYTES {
        return Err(denied());
    }
    Ok(output)
}

impl ImageGenService {
    pub fn read_comfy_layout_template(
        channel_id: &str,
        model: &str,
        hash: &str,
    ) -> napi::Result<String> {
        let settings = load_imagegen_settings()
            .map_err(|_| Error::from_reason("Image settings unavailable"))?;
        saved_layout(&settings, channel_id, model, hash)
    }

    pub async fn execute_generate(
        &self,
        args: &Value,
        on_chunk: BashStreamCallback,
        workbench: bool,
    ) -> napi::Result<Value> {
        let args = args.clone();
        // NAPI 3 TSFs are not Clone. One Arc owns the real callback through previews and terminal enqueue.
        let on_chunk = Arc::new(on_chunk);
        let (admission_tx, admission_rx) = oneshot::channel();
        let (finished_tx, finished_rx) = oneshot::channel();
        // Admission itself is detached so cancellation during SQLite's queued commit cannot orphan a task.
        tokio::spawn(async move {
            let result = supervise(args, on_chunk, admission_tx, workbench).await;
            let _ = finished_tx.send(result);
        });
        let admission = admission_rx
            .await
            .map_err(|_| Error::from_reason("Image generation admission worker stopped"))??;
        if tasks::is_terminal(&admission.task.status) {
            return stored_result(&admission.task);
        }
        if admission.task.asynchronous || !admission.execute {
            return Ok(admission.pending());
        }
        finished_rx
            .await
            .map_err(|_| Error::from_reason("Image generation worker stopped"))?
    }
}

/// Called only after a provider image request acquires its real upstream permit.
/// The SQLite transition is idempotent, so legacy fan-out emits its first running snapshot once.
pub(super) async fn request_started(
    args: &Value,
    on_chunk: Option<&BashStreamCallback>,
) -> napi::Result<()> {
    let context = args
        .get("__snowImageGeneration")
        .ok_or_else(|| Error::from_reason("Image generation runtime task context is missing"))?;
    let conversation_id = context
        .get("conversationId")
        .and_then(Value::as_str)
        .ok_or_else(|| Error::from_reason("Image generation runtime conversation is missing"))?
        .to_string();
    let task_id = context
        .get("taskId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| Error::from_reason("Image generation runtime task is missing"))?
        .to_string();
    let (path, running) = tokio::task::spawn_blocking(move || {
        let path = crate::storage::ensure_database_file()?;
        let running = tasks::mark_running(&path, &conversation_id, &task_id)?;
        Ok::<_, napi::Error>((path, running))
    })
    .await
    .map_err(|_| Error::from_reason("Image generation start worker failed"))??;
    if let Some(running) = running {
        log_stage(&path, &running, "generation_started", None);
        if let Some(on_chunk) = on_chunk {
            emit_snapshot(&path, on_chunk, &running);
        }
    }
    Ok(())
}

async fn supervise(
    args: Value,
    on_chunk: Arc<BashStreamCallback>,
    admission_tx: oneshot::Sender<napi::Result<Admission>>,
    workbench: bool,
) -> napi::Result<Value> {
    let setup = guard_panic(async {
        let (database_path, settings) = tokio::task::spawn_blocking(|| {
            let path = crate::storage::ensure_database_file()?;
            Ok::<_, napi::Error>((path, load_imagegen_settings()))
        })
        .await
        .map_err(|_| Error::from_reason("Image generation setup worker failed"))??;
        let context = args.get("__snowImageGeneration");
        let conversation_id = context
            .and_then(|value| value.get("conversationId"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let interaction_id = context
            .and_then(|value| value.get("interactionId"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let asynchronous = !workbench
            && settings
                .as_ref()
                .ok()
                .is_some_and(|settings| options::asynchronous(&args, settings));
        let timeout_secs = settings
            .as_ref()
            .ok()
            .and_then(|value| value.timeout_secs)
            .unwrap_or(REQUEST_TIMEOUT_SECS)
            .clamp(MIN_TIMEOUT_SECS, MAX_TIMEOUT_SECS);
        let concurrency = limiter::configure(
            settings
                .as_ref()
                .ok()
                .and_then(|value| value.max_concurrent_images),
        );
        let count = args
            .get("prompts")
            .and_then(Value::as_array)
            .map(Vec::len)
            .unwrap_or_else(|| {
                args.get("n")
                    .and_then(Value::as_u64)
                    .unwrap_or(DEFAULT_N as u64) as usize
            })
            .clamp(1, MAX_PARALLEL_IMAGES);
        // ComfyUI 逐张串行提交：预算按请求数算，否则多张请求会先耗尽
        // 外层 budget，已收集的部分结果也可能被丢弃。
        let serial = settings
            .as_ref()
            .ok()
            .and_then(|settings| super::resolve_channel(&args, settings).ok())
            .map(|(provider, _)| provider.eq_ignore_ascii_case("comfyui"))
            .unwrap_or(false);
        let waves = if serial {
            count as u64
        } else {
            count.div_ceil(concurrency) as u64
        };
        // Includes a bounded queue allowance, a single compatibility retry per image,
        // downloads, privacy and SQLite finalization. It never repeats a timed-out paid request.
        // 串行 provider 的最大批次接近 `count * timeout`；固定 4 倍常量上限
        // 会把 10×3600s 的批次提前掐断。串行时按实际最大批次给上限。
        let hard_cap = if serial {
            timeout_secs
                .saturating_mul(count as u64)
                .saturating_add(REMOTE_IMAGE_TIMEOUT_SECS.saturating_mul(count as u64))
                .saturating_add(FINALIZATION_TIMEOUT_SECS)
        } else {
            MAX_TIMEOUT_SECS * 4
        };
        let budget_secs = (timeout_secs * (waves * 2 + 1)
            + REMOTE_IMAGE_TIMEOUT_SECS * count as u64
            + FINALIZATION_TIMEOUT_SECS)
            .min(hard_cap);
        let path = database_path.clone();
        let prepared = tokio::task::spawn_blocking(move || {
            tasks::prepare_task(&path, &conversation_id, &interaction_id, asynchronous)
        })
        .await
        .map_err(|_| Error::from_reason("Image generation task registration worker failed"))??;
        let deadline_at = (Utc::now() + chrono::Duration::seconds(budget_secs as i64))
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        Ok((
            database_path,
            settings,
            Admission {
                task: prepared.task,
                execute: prepared.execute,
                timeout_secs,
                budget_ms: budget_secs * 1000,
                deadline_at,
            },
        ))
    })
    .await;
    let (database_path, settings, admission) = match setup {
        Ok(value) => value,
        Err(_) => {
            let _ = admission_tx.send(Err(Error::from_reason(
                "Image generation could not be registered",
            )));
            return Err(Error::from_reason(
                "Image generation could not be registered",
            ));
        }
    };
    if !admission.execute {
        let _ = admission_tx.send(Ok(admission.clone()));
        return if tasks::is_terminal(&admission.task.status) {
            stored_result(&admission.task)
        } else {
            Ok(admission.pending())
        };
    }
    // Only the first admission may register the durable handle. Do it before
    // returning an async receipt (the caller then unregisters the tool handle).
    let cancellation = TaskCancellation::new(
        &admission.task.task_id,
        args.get("__snowComfyCancelId").and_then(Value::as_str),
    );
    let _ = admission_tx.send(Ok(admission.clone()));
    let started = Instant::now();
    // The generation worker is spawned only after prepare_task committed queued.
    // The outer admission supervisor merely prevents invoke cancellation from orphaning that commit.
    let worker_path = database_path.clone();
    let worker_admission = admission.clone();
    let worker_callback = Arc::clone(&on_chunk);
    let result = tokio::spawn(async move {
        guard_panic(execute_admitted(
            &worker_path,
            &args,
            &settings,
            &worker_admission,
            &worker_callback,
            cancellation,
            started,
            workbench,
        ))
        .await
    })
    .await
    .unwrap_or_else(|_| Err(Error::from_reason("Image generation worker stopped")));
    match result {
        Ok(value) => Ok(value),
        Err(_) => {
            // Includes panic or failed success persistence. Never emit an uncommitted success.
            let mut failure = tasks::failure_result(&admission.task, "terminal_persistence_failed",
                "Image generation could not commit its final result. The paid request was not retried.", "failed");
            failure["retryRouteUnavailable"] = json!(true);
            match commit_result(
                &database_path,
                &admission.task,
                failure,
                started.elapsed().as_millis() as u64,
            )
            .await
            {
                Ok(task) => {
                    log_stage(&database_path, &task, "terminal_committed", None);
                    emit_snapshot(&database_path, &on_chunk, &task);
                    stored_result(&task)
                }
                Err(_) => {
                    log_stage(
                        &database_path,
                        &admission.task,
                        "terminal_persistence_failed",
                        Some("unavailable"),
                    );
                    // No invented terminal task snapshot. Startup recovery handles a restored database.
                    Err(Error::from_reason("Image generation final status could not be persisted; no success was acknowledged"))
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute_admitted(
    database_path: &Path,
    args: &Value,
    settings: &napi::Result<ImageGenSettings>,
    admission: &Admission,
    on_chunk: &BashStreamCallback,
    cancellation: TaskCancellation,
    started: Instant,
    workbench: bool,
) -> napi::Result<Value> {
    log_stage(database_path, &admission.task, "submission_committed", None);
    emit_snapshot(database_path, on_chunk, &admission.task);
    let enqueue_status = on_chunk.call(
        BashStreamChunk {
            stream: "tool_execution".to_string(),
            data: admission.task.task_id.clone(),
        },
        ThreadsafeFunctionCallMode::NonBlocking,
    );
    log_stage(
        database_path,
        &admission.task,
        "cancellation_handle_enqueue",
        Some(&format!("{enqueue_status:?}")),
    );
    let mut request_args = args.clone();
    // Only the accepted, persisted runtime task can supply the provider's lifecycle anchor.
    request_args["__snowImageGeneration"] = json!({
        "conversationId": admission.task.conversation_id,
        "interactionId": admission.task.interaction_id,
        "taskId": admission.task.task_id,
        "batchId": admission.task.batch_id,
    });
    let generated = guard_panic(async {
        let settings = settings
            .as_ref()
            .map_err(|_| Error::from_reason("Image generation settings could not be loaded"))?;
        if workbench {
            workbench_binding(&request_args, settings)?;
        }
        let service = ImageGenService::new();
        // 取消不再由外层直接吞掉：provider 同时检查这个 task_id token，
        // 在下一个轮询点返回带 cleanup 状态的错误，任务结果才能如实展示
        // 「Snow 已停止等待」与「引擎是否确认停止」。
        tokio::time::timeout(
            Duration::from_millis(
                admission
                    .budget_ms
                    .saturating_sub(FINALIZATION_TIMEOUT_SECS * 1000),
            ),
            service.generate_with_settings(
                &request_args,
                Some(on_chunk),
                settings,
                Some(&cancellation.token),
                workbench,
            ),
        )
        .await
        .map_err(|_| {
            Error::from_reason(
                "Image generation exceeded its overall task budget; it was not retried",
            )
        })?
    })
    .await;
    let settings = settings.as_ref().ok();
    let mut result = match generated {
        Ok(value) => value,
        Err(error) => {
            let detail = result_privacy::safe_error(&error, settings);
            if cancellation.token.is_cancelled() {
                tasks::failure_result(
                    &admission.task,
                    "cancelled",
                    &format!("Image generation was cancelled. Cleanup: {detail}"),
                    "cancelled",
                )
            } else {
                tasks::failure_result(&admission.task, "generation_failed", &detail, "failed")
            }
        }
    };
    if result["isError"] == true || result["status"] == "cancelled" {
        retry_route::annotate_failure(&mut result, &request_args, settings);
    }
    let result = match tokio::time::timeout(
        Duration::from_secs(FINALIZATION_TIMEOUT_SECS),
        guard_panic(result_privacy::mask_result(result, settings)),
    )
    .await
    {
        Ok(Ok(value)) => value,
        _ => {
            let mut failure = tasks::failure_result(
                &admission.task,
                "privacy_filter_failed",
                "Image generation result privacy filtering failed. The request was not retried.",
                "failed",
            );
            failure["retryRouteUnavailable"] = json!(true);
            failure
        }
    };
    let task = commit_result(
        database_path,
        &admission.task,
        result,
        started.elapsed().as_millis() as u64,
    )
    .await?;
    log_stage(database_path, &task, "terminal_committed", None);
    emit_snapshot(database_path, on_chunk, &task);
    stored_result(&task)
}

async fn commit_result(
    database_path: &Path,
    task: &ImageGenerationTaskSnapshot,
    mut result: Value,
    duration_ms: u64,
) -> napi::Result<ImageGenerationTaskSnapshot> {
    let status = if result.get("status").and_then(Value::as_str) == Some("cancelled") {
        "cancelled"
    } else if result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        "failed"
    } else {
        "completed"
    };
    result["status"] = json!(status);
    result["taskId"] = json!(task.task_id);
    result["batchId"] = json!(task.batch_id);
    result["conversationId"] = json!(task.conversation_id);
    result["interactionId"] = json!(task.interaction_id);
    result["callId"] = json!(task.call_id);
    result["asynchronous"] = json!(task.asynchronous);
    result["durationMs"] = json!(duration_ms);
    let path = database_path.to_path_buf();
    let task = task.clone();
    tokio::task::spawn_blocking(move || {
        // Finite retries cover transient locks without repeating the upstream request.
        let mut last_error = None;
        for _ in 0..2 {
            match tasks::complete_task(
                &path,
                &task.conversation_id,
                &task.task_id,
                status,
                &result.to_string(),
                duration_ms,
            ) {
                Ok(task) => return Ok(task),
                Err(error) => last_error = Some(error),
            }
        }
        Err(last_error
            .unwrap_or_else(|| Error::from_reason("Image generation terminal persistence failed")))
    })
    .await
    .map_err(|_| Error::from_reason("Image generation persistence worker failed"))?
}

fn stored_result(task: &ImageGenerationTaskSnapshot) -> napi::Result<Value> {
    serde_json::from_str(&task.result_json)
        .map_err(|_| Error::from_reason("Image generation stored result is unavailable"))
}

fn emit_snapshot(
    database_path: &Path,
    on_chunk: &BashStreamCallback,
    task: &ImageGenerationTaskSnapshot,
) {
    let result: Value = serde_json::from_str(&task.result_json).unwrap_or(Value::Null);
    let paths: Vec<&str> = result
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("image"))
        .filter_map(|block| {
            block
                .get("absolutePath")
                .or_else(|| block.get("path"))
                .and_then(Value::as_str)
        })
        .collect();
    let event = json!({
        "type": if task.status == "cancelled" { "failed" } else { task.status.as_str() },
        "taskId": task.task_id, "batchId": task.batch_id,
        "conversationId": task.conversation_id, "interactionId": task.interaction_id, "callId": task.call_id,
        "paths": paths, "result": task.result_json, "durationMs": task.duration_ms,
        "isError": task.status == "failed" || task.status == "cancelled", "task": task,
    });
    let status = on_chunk.call(
        BashStreamChunk {
            stream: "imagegen".to_string(),
            data: event.to_string(),
        },
        ThreadsafeFunctionCallMode::NonBlocking,
    );
    log_stage(
        database_path,
        task,
        "tsf_enqueue",
        Some(&format!("{status:?}")),
    );
}

fn log_stage(
    database_path: &Path,
    task: &ImageGenerationTaskSnapshot,
    stage: &str,
    enqueue_status: Option<&str>,
) {
    let path: PathBuf = database_path.to_path_buf();
    let context = json!({
        "conversation_id": task.conversation_id, "taskId": task.task_id, "batchId": task.batch_id,
        "interactionId": task.interaction_id, "callId": task.call_id, "status": task.status,
        "asynchronous": task.asynchronous, "stage": stage, "enqueueStatus": enqueue_status,
    })
    .to_string();
    let level = if stage == "terminal_persistence_failed" {
        "ERROR"
    } else if enqueue_status.is_some_and(|status| status != "Ok") || task.status == "cancelled" {
        "WARN"
    } else if task.status == "failed" {
        "ERROR"
    } else {
        "INFO"
    };
    let stage = stage.to_string();
    let duration = task.duration_ms.to_string();
    tokio::task::spawn_blocking(move || {
        use crate::storage::services::app_logs::{insert_app_log, AppLogInput};
        let _ = insert_app_log(
            &path,
            &AppLogInput {
                level: level.to_string(),
                module: "mcp/imagegen".to_string(),
                func: stage.clone(),
                line: None,
                message: stage,
                input: None,
                output: None,
                duration: Some(duration),
                context: Some(context),
                error: None,
                source: "main".to_string(),
            },
        );
    });
}

#[cfg(test)]
mod workbench_tests {
    use super::*;

    #[tokio::test]
    async fn stop_via_either_handle_prevents_queued_cloud_dispatch() {
        use crate::api::cancel;
        for (case, early) in [("early", true), ("queued", false), ("task", false)] {
            let tool = format!("qa-generation-tool-{case}");
            let task = format!("qa-generation-task-{case}");
            let outer = cancel::register_tool_execution(&tool);
            if early {
                assert!(cancel::cancel_tool_execution(&tool));
            }
            let guard = TaskCancellation::new(&task, Some(&tool));
            if case == "queued" {
                assert!(cancel::cancel_tool_execution(&tool));
            }
            cancel::unregister_tool_execution(&tool);
            if case == "task" {
                assert!(cancel::cancel_tool_execution(&task));
            }
            assert!(outer.is_cancelled() && guard.token.is_cancelled());
            let result = race_with_cancel(Some(&guard.token), async {
                panic!("a cancelled request must not reach the provider");
            })
            .await;
            assert!(result.is_err());
            drop(guard);
            assert!(cancel::get_tool_execution_token(&task).is_none());
        }
    }

    fn fixture(layout: Value) -> (ImageGenSettings, String) {
        let graph = json!({
            "1": {"class_type":"MOSSLayoutBoard", "inputs":{"layout":layout, "prompt":"not returned"}},
            "2": {"class_type":"SaveImage", "inputs":{"images":["1",0]}}
        });
        let settings = serde_json::from_value(json!({"channels":[{
            "id":"studio", "provider":"comfyui", "enabled":true, "baseUrl":"http://127.0.0.1:8188",
            "models":[{"model":"board", "enabled":true, "workflow":graph.to_string()}]
        }]}))
        .unwrap();
        (settings, crate::comfyui::profile::workflow_hash(&graph))
    }

    #[test]
    fn workbench_requires_explicit_unique_local_sync_route() {
        let (mut settings, _) = fixture(json!({}));
        let args = json!({"provider":"studio", "model":"board", "mode":"sync"});
        assert!(workbench_binding(&args, &settings).is_ok());
        for (key, value) in [
            ("provider", "auto"),
            ("provider", "comfyui"),
            ("model", ""),
            ("mode", "async"),
        ] {
            let mut invalid = args.clone();
            invalid[key] = json!(value);
            assert!(workbench_binding(&invalid, &settings).is_err());
        }
        let duplicate = settings.channels[0].clone();
        settings.channels.push(duplicate);
        assert!(workbench_binding(&args, &settings).is_err());
        settings.channels.pop();
        settings.channels[0].base_url = "https://remote.invalid".into();
        assert!(workbench_binding(&args, &settings).is_err());
    }

    #[test]
    fn layout_is_hash_bound_and_respects_workbench_policy() {
        let layout = json!({"width":512,"height":512,"items":[]});
        for raw in [layout.clone(), json!(layout.to_string())] {
            let (mut settings, hash) = fixture(raw);
            let read = |s: &ImageGenSettings| saved_layout(s, "studio", "board", &hash);
            assert_eq!(read(&settings).unwrap(), layout.to_string());
            assert!(saved_layout(&settings, "studio", "board", &"0".repeat(64)).is_err());
            settings.channels[0].models[0].agent_controls =
                Some(json!({"layout":{"exposure":"locked"}}));
            assert!(read(&settings).is_err());
            settings.channels[0].models[0].task_contract =
                Some(json!({"profile":{"ui":{"layout":{"editable":true}}}}));
            assert_eq!(read(&settings).unwrap(), layout.to_string());
            for mapping in [json!([]), json!("1.prompt"), json!("2.images")] {
                settings.channels[0].models[0].param_map = json!({"layout":mapping}).to_string();
                assert!(read(&settings).is_err());
            }
            settings.channels[0].models[0].param_map.clear();
            settings.channels[0].models[0].enabled = false;
            assert!(read(&settings).is_err());
        }
    }

    #[test]
    fn layout_denies_links_non_objects_and_large_or_sensitive_payloads() {
        for raw in [
            json!(["1", 0]),
            json!("[]"),
            json!("broken"),
            json!({"filePath":"private"}),
            json!({"caption":"x".repeat(MAX_LAYOUT_BYTES)}),
        ] {
            let (settings, hash) = fixture(raw);
            assert!(saved_layout(&settings, "studio", "board", &hash).is_err());
        }
    }
}
