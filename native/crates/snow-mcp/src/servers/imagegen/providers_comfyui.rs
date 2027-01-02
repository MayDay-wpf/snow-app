//! ComfyUI 生图分支（薄适配器）。
//!
//! 协议调用在 `crate::comfyui::client`，参数注入/输出收集在 `crate::comfyui::workflow`，
//! 静态校验在 `crate::comfyui::validate`。这里只负责编排：
//! 解析渠道（模型项优先）→ 构建图 → **提交前预检** → 上传参考图 → 提交 → 轮询（可取消）→ 下载。
//!
//! 渠道侧的 `workflow` 是 API 格式工作流；「渠道 = 端点，模型 = 工作流」，
//! `models[]` 每项可带自己的 `workflow` / `paramMap`，空则回退渠道级。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::*;
use crate::comfyui::client::{now_nanos, ComfyUiClient, ImagePayload};
use crate::comfyui::contract;
use crate::comfyui::policy::{ControlPolicy, WriteDecision, WriteSource};
use crate::comfyui::validate::{format_problems, validate_graph, Problem};
use crate::comfyui::workflow;
use tokio_util::sync::CancellationToken;

#[path = "comfy_outputs.rs"]
mod outputs;
#[path = "comfy_progress.rs"]
mod progress;
#[path = "comfy_receipt.rs"]
mod receipt;
#[path = "comfy_write_guard.rs"]
mod write_guard;
use receipt::RunReceipt;

/// 轮询间隔：ComfyUI 出图通常在秒级，500ms 足够且不吵闹。
const POLL_INTERVAL: Duration = Duration::from_millis(500);
/// 即便调用方给了更小的超时，也至少等 30 秒（模型加载/首次运行很慢）。
const MIN_WAIT_SECS: u64 = 30;
/// `/object_info` 缓存有效期：一次会话里反复出图不该每次都拉 8MB。
const OBJECT_INFO_TTL: Duration = Duration::from_secs(120);

fn object_info_cache() -> &'static Mutex<HashMap<String, (Instant, String)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, String)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 取（带缓存的）`/object_info` 原文；网络失败时返回 None（跳过预检，不阻断出图）。
async fn cached_object_info_text(client: &ComfyUiClient) -> Option<String> {
    let key = client.base_url().to_string();
    if let Ok(cache) = object_info_cache().lock() {
        if let Some((fetched_at, text)) = cache.get(&key) {
            if fetched_at.elapsed() < OBJECT_INFO_TTL {
                return Some(text.clone());
            }
        }
    }
    let text = client.object_info_text().await.ok()?;
    if let Ok(mut cache) = object_info_cache().lock() {
        cache.insert(key, (Instant::now(), text.clone()));
    }
    Some(text)
}

/// 提交前静态校验。返回 Some(problems) 表示必须中止；None = 通过或无法校验。
async fn preflight(client: &ComfyUiClient, graph: &Value) -> Option<Vec<Problem>> {
    let text = cached_object_info_text(client).await?;
    let object_info: Value = serde_json::from_str(&text).ok()?;
    let problems = validate_graph(graph, &object_info);
    if problems.is_empty() {
        None
    } else {
        Some(problems)
    }
}

/// 决定本次 ComfyUI 请求的最终尺寸与 `sync_size`。
///
/// 从 `generate_comfyui` 抽出，让「省略 `size` 时用模型默认值」这条语义
/// 可以被测试直接驱动**生产代码**，而不是在测试里复制一份解析逻辑。
///
/// 尺寸来源优先级（与执行侧一致）：
/// 显式 `size`（先过能力白名单）> 模型项/渠道 `defaultSize` > 工作流模板尺寸。
#[allow(clippy::too_many_arguments)]
fn resolve_request_size(
    explicit_size: Option<&str>,
    ratio_request: Option<&str>,
    sanitized_size: Option<&str>,
    configured_default: Option<&str>,
    capability_summary: &str,
    supported_resolutions: &str,
    template_size: Option<(u64, u64)>,
) -> napi::Result<(u64, u64, bool, Vec<String>)> {
    if let Some(ratio) = ratio_request {
        // 比例白名单：模型声明了 supportedRatios 却不含它时，sanitize_size 会
        // 丢弃显式请求（sanitized_size = None）；这里保持一致，明确拒绝。
        if sanitized_size.is_none() {
            return Err(Error::new(
                napi::Status::InvalidArg,
                format!(
                    "aspect ratio `{ratio}` is not allowed by this model's image capabilities ({capability_summary})"
                ),
            ));
        }
        let candidates = workflow::resolution_candidates(supported_resolutions);
        let default_pixels = configured_default
            .and_then(|raw| workflow::parse_size(Some(raw)))
            .or(template_size);
        let (width, height) = workflow::resolve_ratio_size(ratio, &candidates, default_pixels)
            .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;
        return Ok((
            width,
            height,
            true,
            vec![format!(
                "aspect ratio `{ratio}` normalized to {width}x{height}"
            )],
        ));
    }
    workflow::resolve_comfy_size(
        explicit_size,
        configured_default,
        sanitized_size,
        template_size,
        capability_summary,
    )
    .map_err(|message| Error::new(napi::Status::InvalidArg, message))
}

impl ImageGenService {
    /// ComfyUI 分支：按渠道配置的工作流模板逐请求出图，汇总图片块返回。
    ///
    /// `api_key` 不参与（本地服务无需凭据）；`quality` 对 ComfyUI 无意义，
    /// 仅为与其它 provider 的调用形态保持一致而保留。
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn generate_comfyui(
        &self,
        args: &Value,
        channel_config: &ImageGenChannel,
        prompts: &[&str],
        model: &str,
        size: &Option<String>,
        _quality: &Option<String>,
        base_url: &str,
        n: usize,
        images: &[&[ReferenceImage]],
        seed: Option<u64>,
        timeout_secs: Option<u64>,
        workbench: bool,
        on_chunk: Option<&BashStreamCallback>,
    ) -> napi::Result<Value> {
        // --- 0. 选模型项：未知 model 必须报错，不能静默回退到别的工作流 ---
        let model_item = match channel_config.find_model_config_strict(model) {
            Ok(item) => item,
            Err(message) => return Err(profile_runtime::invalid(message)),
        };

        if workbench {
            profile_runtime::check_workbench_route(
                args,
                channel_config,
                model_item.as_ref(),
                base_url,
            )?;
        }
        // 请求可用模型项 ID，但图库、回执和重跑始终使用规范路由，身份由 profileId 保留。
        let model = model_item
            .as_ref()
            .map(|m| m.model.trim())
            .filter(|m| !m.is_empty())
            .unwrap_or(model);
        // --- 1. 工作流：模型项 > 渠道级 > 「模型名就是工作流名」 ---
        let item_workflow = model_item
            .as_ref()
            .map(|item| item.workflow.trim())
            .unwrap_or("");
        let explicit_workflow = if item_workflow.is_empty() {
            channel_config.workflow.trim()
        } else {
            item_workflow
        };
        // 没有单独绑工作流时，模型名本身就是工作流标识（模型即工作流）。
        // 必须使用解析出的模型项规范 `.model`：请求可能是模型项 `.id`
        // （如 `edit-id`），拿别名去当工作流名会找不到或命中别的同名字典。
        let workflow_raw = if explicit_workflow.is_empty() {
            model_item
                .as_ref()
                .map(|item| item.model.trim().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| model.trim().to_string())
        } else {
            explicit_workflow.to_string()
        };
        if workflow_raw.is_empty() {
            return Err(generic_error(
                "ComfyUI channel requires a workflow: pick one in Settings -> Image generation (the picker lists your ComfyUI canvas workflows and the already-converted library)."
                    .to_string(),
            ));
        }

        let requests = n.max(1);
        let mut progress = progress::Progress {
            callback: on_chunk,
            task_id: args["__snowImageGeneration"]["taskId"].as_str().unwrap_or_default(),
            index: 0,
            total: requests,
            timeout_secs: timeout_secs.unwrap_or(REQUEST_TIMEOUT_SECS).max(MIN_WAIT_SECS),
        };
        progress.phase("preparing");
        let client = ComfyUiClient::new(base_url, timeout_secs).await?;
        // 与 describe 共用同一套解析：画布名先匹配完整文件名，避免
        // get_workflow 因缺少 `.json` 请求错文件。
        let object_info_text = cached_object_info_text(&client).await;
        let (template, workflow_source) = crate::comfyui::resolve_workflow_graph(
            &client,
            &workflow_raw,
            object_info_text.as_deref(),
        )
        .await?;
        // 本地库解析器返回绝对路径，不可投影到参数或预览。
        let workflow_source = match workflow_source.as_str() {
            "inline JSON" => "inline JSON",
            other if other.starts_with("ComfyUI canvas workflows/") => "ComfyUI canvas",
            _ => "ComfyUI workflow library",
        };

        if args
            .get("seed")
            .is_some_and(|raw| raw.as_u64().is_none() || raw.as_u64() != seed)
        {
            return Err(profile_runtime::invalid(
                "`seed` must be an unsigned integer",
            ));
        }
        if seed.is_some_and(|s| s.checked_add((requests - 1) as u64).is_none()) {
            return Err(profile_runtime::invalid("batch seed would overflow"));
        }
        let info = object_info_text
            .as_deref()
            .and_then(|text| serde_json::from_str::<Value>(text).ok());
        let mut execution = profile_runtime::Execution::resolve_with_info(
            args,
            model_item.as_ref(),
            &template,
            (0..requests).map(|index| images.get(index).map_or(0, |group| group.len())),
            info.as_ref(),
        )?;

        // --- 2. 语义名映射：显式配置优先；留空则由工作流图运行时推导 ---
        let item_param_map = model_item
            .as_ref()
            .map(|item| item.param_map.trim())
            .unwrap_or("");
        let param_map_raw = if item_param_map.is_empty() {
            channel_config.param_map.trim()
        } else {
            item_param_map
        };
        let mut notes: Vec<String> = Vec::new();
        // 自动推导打底 + 用户显式覆盖逐项合并：只写 `{"negative": []}` 的渠道
        // 不该因此丢掉 prompt / seed / width / height 的自动映射。
        let derived = {
            let scope = execution.scope(&template, info.as_ref())?;
            crate::comfyui::convert::scoped_param_map(&scope)
        };
        let overrides = if param_map_raw.is_empty() {
            HashMap::new()
        } else {
            workflow::parse_param_map(param_map_raw)?
        };
        if derived.is_empty() && overrides.is_empty() {
            notes.push(format!(
                "no semantic parameter could be derived from {workflow_source}: prompt/negative/seed/size are not injected"
            ));
        } else if !derived.is_empty() {
            notes.push(format!(
                "parameter map auto-derived from {workflow_source}: {}",
                derived
                    .iter()
                    .map(|(name, paths)| format!("{name}={}", paths.join("+")))
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
        if !overrides.is_empty() {
            notes.push(format!(
                "explicit paramMap overrides: {}",
                overrides.keys().cloned().collect::<Vec<_>>().join(", ")
            ));
        }
        // 一次请求的图片数量决定需要覆盖哪些槽位（image / image2 … imageN）。
        let image_count = images.iter().map(|group| group.len()).max().unwrap_or(0);
        // 角色解歧只认**覆盖本次请求全部槽位**的显式 paramMap；自动推导，
        // 或只映射其中一部分（两张图只写 image）都不算。
        let explicit_image_slots = explicit_image_slots_from_overrides(&overrides, image_count);
        // 锁集合需要在 merge 之后继续使用推导映射，先留一份克隆。
        let derived_for_locks = derived.clone();
        let agent = model_item.as_ref().and_then(|m| m.agent_controls.as_ref());
        let task = model_item.as_ref().and_then(|m| m.task_contract.as_ref());
        // 工作台、快照指纹和固定默认值复用同一份在线推断；Agent 执行绝不借用人类授权。
        let has_profile = task.and_then(|t| t.get("profile")).is_some();
        let workbench_policy = if workbench || has_profile {
            Some(
                crate::comfyui::effective::workbench_controls_with_info(
                    &template,
                    &overrides,
                    agent,
                    task,
                    info.as_ref(),
                )
                .map_err(profile_runtime::invalid)?,
            )
        } else {
            None
        };
        let controls = if workbench {
            workbench_policy.as_ref()
        } else {
            agent
        };
        let policy = ControlPolicy::from_json(controls).map_err(profile_runtime::invalid)?;
        let param_map = workflow::merge_param_map(derived, overrides.clone());
        // 有效尺寸来源：请求 / 模型默认 / 渠道默认 > 模板自带尺寸 > 1024 兜底。
        // 显式请求必须先过语法与能力白名单：不能出现「要 16:9、静默拿到模板
        // 尺寸」这种假成功（sanitize_size 丢弃与 parse_size 失败都必须报错）。
        // 显式传了非字符串（数字/对象）时明确报错，不能静默当作省略。
        if let Some(raw_value) = args.get("size") {
            if raw_value.as_str().is_none_or(|s| s.trim().is_empty()) {
                return Err(Error::new(
                    napi::Status::InvalidArg,
                    "`size` must be a string like `1024x1024`".to_string(),
                ));
            }
        }
        let explicit_size = args
            .get("size")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty());
        // 默认尺寸（模型项 > 渠道）用于区分「没配」与「配了但被能力白名单
        // 过滤」：后者必须留下告警，不能静默回退模板。
        let configured_default = model_item
            .as_ref()
            .and_then(|item| non_empty(&item.default_size))
            .or_else(|| non_empty(&channel_config.default_size));
        // 能力声明只用于错误/告警消息：让调用方知道该改哪一项，而不是猜。
        let capability_summary = {
            let ratios = model_item
                .as_ref()
                .map(|item| item.supported_ratios.trim())
                .unwrap_or("");
            let resolutions = model_item
                .as_ref()
                .map(|item| item.supported_resolutions.trim())
                .unwrap_or("");
            match (ratios.is_empty(), resolutions.is_empty()) {
                (true, true) => "none declared".to_string(),
                (false, true) => format!("supportedRatios=`{ratios}`"),
                (true, false) => format!("supportedResolutions=`{resolutions}`"),
                (false, false) => {
                    format!("supportedRatios=`{ratios}`, supportedResolutions=`{resolutions}`")
                }
            }
        };
        // 顶层负向词在授权前解析：locked 判断需要知道调用方有没有**显式**给值。
        let negative = args
            .get("negativePrompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        if args.get("negativePrompt").is_some_and(|v| !v.is_string()) {
            return Err(profile_runtime::invalid(
                "`negativePrompt` must be a string",
            ));
        }
        // 锁集合基于**原始** paramMap 计算：后续 effective map 会剔除被锁
        // 语义，在裁剪后的映射上重算会丢失显式重映射的原目标。
        let locked_paths = locked_targets(&policy, &param_map, &derived_for_locks);
        // 布局越界默认拒绝；只有调用方显式接受时才继续。
        let allow_layout_overflow = args
            .get("allowLayoutOverflow")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let ratio_request = explicit_size.filter(|value| value.contains(':'));
        let (width, height, mut sync_size, size_warnings) = resolve_request_size(
            explicit_size,
            ratio_request,
            size.as_deref(),
            configured_default.as_deref(),
            &capability_summary,
            model_item
                .as_ref()
                .map(|item| item.supported_resolutions.trim())
                .unwrap_or(""),
            template_size(&template, &param_map),
        )?;
        // 最终尺寸统一过预算：比例候选、默认值、模板值都不能绕过
        // （`resolve_comfy_size` 已覆盖显式/默认，这里兜住比例分支）。
        workflow::ensure_pixel_budget(width, height)
            .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;
        // 模板自身的宽高也要查：即使 paramMap 关闭了 width/height，最终工作流
        // 仍可能按模板尺寸执行，不能只看 resolve 的默认值。
        let derived_size_map: HashMap<String, Vec<String>> = derived_for_locks
            .iter()
            .map(|(semantic, paths)| (semantic.clone(), paths.clone()))
            .collect();
        if let Some((template_width, template_height)) = template_size(&template, &derived_size_map)
        {
            workflow::ensure_pixel_budget(template_width, template_height)
                .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;
        }
        notes.extend(size_warnings);
        // --- 1b. 写入授权（R1）：顶层参数、参考图与引擎默认值走同一套 exposure。
        // locked + 显式 → 拒绝；locked + 隐式（随机 seed / 默认尺寸）→ 保留模板值。
        // 只在 params 上做校验会让 `negativePrompt` / `size` 直接绕过策略。
        let mut requested_writes: Vec<(String, WriteSource)> = vec![
            (
                "prompt".to_string(),
                if prompts.iter().any(|s| !s.trim().is_empty()) {
                    WriteSource::Explicit
                } else {
                    WriteSource::Absent
                },
            ),
            (
                "negative".to_string(),
                if negative.is_some() {
                    WriteSource::Explicit
                } else {
                    WriteSource::Absent
                },
            ),
            (
                "seed".to_string(),
                if seed.is_some() {
                    WriteSource::Explicit
                } else {
                    WriteSource::Implicit
                },
            ),
            (
                "width".to_string(),
                if explicit_size.is_some() {
                    WriteSource::Explicit
                } else {
                    WriteSource::Implicit
                },
            ),
            (
                "height".to_string(),
                if explicit_size.is_some() {
                    WriteSource::Explicit
                } else {
                    WriteSource::Implicit
                },
            ),
        ];
        for index in 0..image_count {
            requested_writes.push((
                if index == 0 {
                    "image".to_string()
                } else {
                    format!("image{}", index + 1)
                },
                WriteSource::Explicit,
            ));
        }
        let mut effective_param_map = param_map.clone();
        let mut size_locked = false;
        for (semantic, source) in requested_writes {
            // 显式关闭（paramMap 空数组）的语义不能被顶层参数静默覆盖：
            // `negative: []` + `negativePrompt` 必须报错，而不是假装生效。
            if source == WriteSource::Explicit
                && param_map
                    .get(&semantic)
                    .map(|paths| paths.is_empty())
                    .unwrap_or(false)
            {
                return Err(Error::new(
                    napi::Status::InvalidArg,
                    format!(
                        "`{semantic}` is disabled by paramMap; remove the override or the lock"
                    ),
                ));
            }
            match policy.authorize_write(&semantic, source) {
                WriteDecision::Allow => {}
                WriteDecision::Preserve => {
                    // width / height 是一对：任一被锁就整体保留模板尺寸，
                    // 否则会出现「只写一半尺寸」的错图。
                    if matches!(semantic.as_str(), "width" | "height") {
                        size_locked = true;
                        continue;
                    }
                    effective_param_map.remove(&semantic);
                    notes.push(format!(
                        "`{semantic}` is locked by agentControls; the template value is preserved"
                    ));
                }
                WriteDecision::Reject(message) => {
                    return Err(Error::new(napi::Status::InvalidArg, message));
                }
            }
        }
        // 默认尺寸遇到锁别名也必须整体保留；布局同步不能单独绕开尺寸锁。
        size_locked |= explicit_size.is_none()
            && ["width", "height"].iter().any(|name| {
                param_map.get(*name).is_some_and(|paths| {
                    paths.is_empty()
                        || paths.iter().any(|path| {
                            locked_paths
                                .contains(&workflow::normalize_path(path).to_ascii_lowercase())
                        })
                })
            });
        if size_locked {
            effective_param_map.remove("width");
            effective_param_map.remove("height");
            // 尺寸被锁时不能再同步布局宽高：否则只改布局不改 latent。
            sync_size = false;
            notes.push(
                "`size` is locked by agentControls (width/height); the template size is preserved"
                    .to_string(),
            );
        }
        // 角色声明在通过锁校验后覆盖自动图片槽位。
        effective_param_map.extend(execution.slots.clone());
        let conditions = receipt::Conditions {
            channel: channel_config,
            endpoint: client.base_url(),
            model,
            item: model_item.as_ref(),
            default_size: configured_default.as_deref(),
            workflow_hash: &execution.hash,
            controls,
            workbench,
            param_map: &param_map,
            overrides: &overrides,
        };
        let execution_hash = conditions.check(args)?;
        // 本地快照另存同一配置在工作台入口的指纹，不向工具开放切换执行来源的能力。
        let workbench_hash = if !workbench && has_profile {
            receipt::Conditions {
                workbench: true,
                controls: workbench_policy.as_ref(),
                ..conditions
            }
            .fingerprint()?
        } else {
            execution_hash.clone()
        };
        let sources = execution.params(args, &param_map, &derived_for_locks)?;
        let mut visible_params = sources.explicit;
        let effective =
            crate::comfyui::effective::resolve(&template, info.as_ref(), &overrides, agent, task);
        // 元数据解析失败时保守隐藏变体动作，不额外阻断旧版工作流执行。
        let history_controls = effective
            .as_ref()
            .ok()
            .map(receipt::HistoryControls::from_agent)
            .unwrap_or_default();
        if !sources.defaults.is_empty() {
            let effective = effective.map_err(profile_runtime::invalid)?;
            for (name, value) in sources.defaults {
                let field = effective
                    .contract
                    .inputs
                    .iter()
                    .find(|i| i.name == name && i.preset_value.as_ref() == Some(&value))
                    .ok_or_else(|| {
                        profile_runtime::invalid(format!("unsafe profile default `{name}`"))
                    })?;
                let (here, other) = if workbench {
                    (field.workbench_editable, field.agent_writable)
                } else {
                    (field.agent_writable, field.workbench_editable)
                };
                if here {
                    // 本端可写的默认值继续走通常校验与回读。
                    visible_params.insert(name, value);
                } else if other {
                    execution.fixed_defaults.insert(name, value);
                } else {
                    return Err(profile_runtime::invalid(format!(
                        "profile default `{name}` is locked"
                    )));
                }
            }
            if !execution.fixed_defaults.is_empty() {
                // 另一端的策略只校验配置里保存且没有被覆盖的值，绝不交给调用方。
                let alternate = if workbench {
                    agent
                } else {
                    workbench_policy.as_ref()
                };
                let author =
                    ControlPolicy::from_json(alternate).map_err(profile_runtime::invalid)?;
                let locks = locked_targets(&author, &param_map, &derived_for_locks);
                for (key, value) in &execution.fixed_defaults {
                    check_param_write(
                        key,
                        value,
                        &param_map,
                        &derived_for_locks,
                        &locks,
                        info.as_ref(),
                        &template,
                        &author,
                    )
                    .map_err(|_| {
                        profile_runtime::invalid(format!("invalid profile default `{key}`"))
                    })?;
                }
                let contract = contract::derive_scoped_contract(
                    &template,
                    &effective.scope,
                    info.as_ref(),
                    Some(&param_map),
                    Some(&author),
                );
                profile_runtime::validate_params(
                    &param_map,
                    &contract,
                    Some(&execution.fixed_defaults),
                )
                .map_err(|_| profile_runtime::invalid("invalid profile defaults"))?;
            }
        }
        drop(info);
        let extra_params = (!visible_params.is_empty()).then_some(&visible_params);
        // 用户停止时由调用层注册的取消令牌 id（见 call.rs）。
        let cancel_id = args
            .get("__snowComfyCancelId")
            .and_then(Value::as_str)
            .map(str::to_string);
        // runtime 的 task_id 令牌：用户点停止时前端也会取消这个 id。
        // 同时检查它，provider 才能在 runtime 的等待之外感知取消并返回清理状态。
        let runtime_cancel_token = args
            .get("__snowImageGeneration")
            .and_then(|context| context.get("taskId"))
            .and_then(Value::as_str)
            .and_then(crate::api::cancel::get_tool_execution_token);

        let client_id = format!("snow-{:x}-{}", now_nanos(), std::process::id());
        let cancel_token = cancel_id
            .as_deref()
            .and_then(crate::api::cancel::get_tool_execution_token);
        let mut content: Vec<Value> = Vec::new();
        let mut validation_error = None;
        let mut cancelled = false;
        let mut receipt = RunReceipt::default();
        // Agent 显式传入的值（只记录显式项）：结果卡片用它和提交图做对照。
        let mut requested = serde_json::Map::new();
        if let Some(text) = negative.as_deref() {
            requested.insert("negative".to_string(), json!(text));
        }
        if let Some(raw) = explicit_size {
            // 保留请求原文（比例 / 档位）；最终像素尺寸在 effective 里。
            requested.insert("size".to_string(), json!(raw));
        }
        if let Some(extra) = args.get("params").and_then(Value::as_object) {
            for (key, value) in extra {
                if !workflow::RESERVED_EXTRA_KEYS.contains(&key.as_str()) {
                    requested.insert(key.clone(), value.clone());
                }
            }
        }
        let requested = Value::Object(requested);
        // 旧顶层摘要保留首个成功请求，全批次在 requestSummaries。
        let mut summary: Option<ComfyRequestSummary> = None;
        // 请求索引不能随失败项压缩；只保存成功且已入库的应用预设，不触碰旧渠道。
        let snapshot_enabled = has_profile;
        let mut snapshot_requests = vec![Value::Null; requests];
        let mut snapshot_available = snapshot_enabled;
        let mut remaining = 86 * 1024 * 1024usize; // 约 64 MiB 图片转为 base64 的上限

        for index in 0..requests {
            receipt.request_index = index;
            progress.index = index;
            // 不覆盖上一条取消清理的真实结果，也不再提交剩余请求。
            if user_cancelled(cancel_token.as_ref(), runtime_cancel_token.as_ref()) {
                cancelled = true;
                receipt.missing(None, None, "cancelled before submission");
                continue;
            }
            receipt.cleanup = CleanupOutcome::NotSubmitted;
            let prompt = prompts
                .get(index)
                .copied()
                .or_else(|| prompts.first().copied())
                .unwrap_or_default();
            let request_images: &[ReferenceImage] = images.get(index).copied().unwrap_or(&[]);
            // 只有显式给 seed 时才写：省略 seed 保留模板值（可复现），不能
            // 悄悄换成随机值让调用方以为模板 seed 仍在生效。
            let request_seed = seed.map(|value| value + index as u64);

            match run_comfyui_request(
                &client,
                &format!("{client_id}-{index}"),
                &template,
                &effective_param_map,
                prompt,
                negative.as_deref(),
                width,
                height,
                request_seed,
                request_images,
                extra_params,
                timeout_secs,
                cancel_id.as_deref(),
                runtime_cancel_token.as_ref(),
                // 只有「尺寸有明确来源」时才允许改模板布局的宽高。
                sync_size,
                explicit_size.is_some(),
                &policy,
                allow_layout_overflow,
                Some(&execution),
                &mut receipt,
                explicit_image_slots,
                &locked_paths,
                Some((args, progress)),
                index == 0,
                // 摘要读取用原始映射：被锁语义的重映射目标必须保留。
                &param_map,
                &requested,
            )
            .await
            {
                Ok((mut blocks, mut request_notes, request_summary)) => {
                    // 同一请求只入库一次，缺项不能改变后续图片的原始 outputIndex。
                    progress.phase("saving");
                    let before = content.len();
                    let _ = crate::storage::persist_generated_images(
                        prompt,
                        model,
                        "comfyui",
                        &mut blocks,
                    );
                    receipt.append_stored(&mut content, blocks, &request_summary.outputs);
                    if content.len() == before {
                        continue;
                    }
                    if snapshot_available {
                        let bytes: usize =
                            request_images.iter().map(|image| image.data.len()).sum();
                        if let Some(rest) = remaining.checked_sub(bytes) {
                            remaining = rest;
                            let refs: Vec<Value> = request_images
                                .iter()
                                .map(|image| json!({"mimeType":image.mime_type,"data":image.data}))
                                .collect();
                            let actual_size = match (
                                request_summary.effective["width"].as_u64(),
                                request_summary.effective["height"].as_u64(),
                            ) {
                                (Some(w), Some(h)) if w > 0 && h > 0 => Some(format!("{w}x{h}")),
                                _ => None,
                            };
                            snapshot_requests[index] = json!({
                                "prompt":prompt,"negativePrompt":negative,"images":refs,
                                // 只恢复请求指定的输入，不把首个节点的读回值广播给其他阶段。
                                "size":actual_size.filter(|_| explicit_size.is_some()),"params":args.get("params"),
                                "seed":request_seed.map(receipt::js_seed),
                            });
                        } else {
                            snapshot_available = false;
                            snapshot_requests.clear();
                        }
                    }
                    notes.append(&mut request_notes);
                    if summary.is_none() {
                        summary = Some(request_summary);
                    }
                }
                Err(error) => {
                    let stopped =
                        user_cancelled(cancel_token.as_ref(), runtime_cancel_token.as_ref());
                    cancelled |= stopped;
                    let reason = if stopped {
                        "request cancelled"
                    } else if error.status == Status::InvalidArg {
                        validation_error.get_or_insert(error);
                        "request validation failed"
                    } else {
                        receipt::request_failure(&error, receipt.cleanup == CleanupOutcome::NotSubmitted)
                    };
                    receipt.request_failed(reason);
                }
            }
        }
        cancelled |= user_cancelled(cancel_token.as_ref(), runtime_cancel_token.as_ref());

        // 保留提交前的参数校验语义；已提交的任务不能丢失回执。
        if !cancelled && receipt.requests.is_empty() {
            if let Some(error) = validation_error {
                return Err(error);
            }
        }
        let generated = content.len();
        let mut result = json!({
            "model":model, "provider":"comfyui", "channelId":channel_config.id.trim(),
            "imageCount":generated, "executionHash":execution_hash,
        });
        result["content"] = Value::Array(content);
        execution.annotate(&mut result);
        // 参考图按单组角色计数，复用同一组生成多张图不能重复累加。
        history_controls.annotate(
            &mut result,
            execution.slots.len().max(image_count),
            summary
                .as_mut()
                .map(|s| std::mem::take(&mut s.stage_values))
                .unwrap_or_default(),
        );
        receipt.finish(&mut result, generated, cancelled);
        if generated == 0 {
            return Ok(result);
        }
        // 首项可能失败，顶层提示词与参数均取第一张实际入库的图片。
        let first = result["artifacts"][0]["requestIndex"]
            .as_u64()
            .unwrap_or_default() as usize;
        result["prompt"] = json!(prompts
            .get(first)
            .or_else(|| prompts.first())
            .copied()
            .unwrap_or_default());
        if snapshot_enabled {
            // 只投影版本、图和输入。切勿将原图、参考资产或渠道配置混入工具回执。
            let mut snapshot = json!({
                "channelId":result["channelId"],"model":result["model"],
                "profileId":result["profileId"],"profileRevision":result["profileRevision"],
                "workflowHash":result["workflowHash"],"executionHash":execution_hash,
                "workbenchExecutionHash":workbench_hash
            });
            snapshot["graph"] = template;
            snapshot["requests"] = Value::Array(snapshot_requests);
            if !snapshot_available
                || snow_storage_services::services::image_library::save_workflow_snapshot(
                    &result, &snapshot,
                )
                .is_err()
            {
                notes.push("Workflow snapshot unavailable; image preserved but historical inputs cannot be restored".to_owned());
            }
        }
        if snow_storage_services::services::image_library::save_execution_summary(&mut result)
            .is_err()
        {
            notes.push(
                "could not save the workflow profile metadata to the image library".to_owned(),
            );
        }
        // 请求 vs 提交：effective / applied 全部从注入后的图读取，requested 只
        // 记录显式传入的值；不一致项由 paramDiff 并排展示。
        if let Some(summary) = summary {
            let mut effective = summary.effective;
            if let Some(map) = effective.as_object_mut() {
                map.insert("workflow".to_string(), json!(workflow_source));
            }
            result["effectiveParams"] = effective;
            result["requestedParams"] = summary.requested;
            result["appliedParams"] = Value::Array(summary.applied);
            if !summary.diff.is_empty() {
                result["paramDiff"] = Value::Array(summary.diff);
            }
            if !summary.reference_slots.is_empty() {
                result["referenceSlots"] = Value::Array(summary.reference_slots);
            }
        }
        if !notes.is_empty() {
            notes.sort();
            notes.dedup();
            if let Some(preview) = result.get("contentPreview").and_then(Value::as_str) {
                result["contentPreview"] = json!(format!("{preview} Notes: {}", notes.join(" | ")));
            }
        }
        Ok(result)
    }
}

/// 默认尺寸无法完全落到工作流时产生的告警。
///
/// - width/height **都没有**可写目标：工作流自己决定尺寸，返回空（不产生噪音）；
/// - 只有一侧有目标：提示另一侧不会生效（部分生效比完全不生效更容易误导）。
fn size_warning_messages(
    param_map: &HashMap<String, Vec<String>>,
    width: u64,
    height: u64,
) -> Vec<String> {
    let has_target = |semantic: &str| -> bool {
        param_map
            .get(semantic)
            .map(|paths| !paths.is_empty())
            .unwrap_or(false)
    };
    let width_ok = has_target("width");
    let height_ok = has_target("height");
    if !width_ok && !height_ok {
        return Vec::new();
    }
    let mut messages = Vec::new();
    for (semantic, ok) in [("width", width_ok), ("height", height_ok)] {
        if !ok {
            messages.push(format!(
                "size {width}x{height} only partially applies: `{semantic}` has no target in this workflow"
            ));
        }
    }
    messages
}

/// 收集「不允许任何别名写入」的目标路径：
/// - `paramMap` 空数组显式关闭的语义（锁住推导出的原目标）；
/// - exposure 为 locked 的语义（paramMap 目标优先，否则推导目标）。
fn locked_targets(
    policy: &ControlPolicy,
    param_map: &HashMap<String, Vec<String>>,
    derived: &std::collections::BTreeMap<String, Vec<String>>,
) -> std::collections::HashSet<String> {
    let mut locked: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut lock = |paths: Option<&Vec<String>>| {
        for path in paths.into_iter().flatten() {
            locked.insert(workflow::normalize_path(path).to_ascii_lowercase());
        }
    };
    for (name, paths) in param_map {
        if paths.is_empty() {
            lock(derived.get(name));
        }
    }
    for name in derived.keys().chain(param_map.keys()) {
        if policy.exposure_for(name) != crate::comfyui::policy::Exposure::Locked {
            continue;
        }
        match param_map.get(name).filter(|paths| !paths.is_empty()) {
            Some(paths) => lock(Some(paths)),
            None => lock(derived.get(name)),
        }
    }
    locked
}

/// 校验一条 `params` 写入（语义名 / 点号键），返回可操作错误文本。
///
/// 两条写入路径共享同一套规则：目标锁 → 映射存在性 → 目标存在性 →
/// 策略（exposure / 类型 / 枚举 / 范围）→ 节点技术边界（object_info）。
///
/// **raw 点号键的 opt-in**：`"7.steps"` 这类原始键只有在映射到语义名、
/// 且该语义在 `agentControls` 里没有被 locked（即作者显式开放）时才接受。
/// 未映射的原始输入一律拒绝——这是「专家入口」的唯一开关，不另设配置项。
fn check_param_write(
    key: &str,
    raw_value: &Value,
    param_map: &HashMap<String, Vec<String>>,
    derived: &std::collections::BTreeMap<String, Vec<String>>,
    locked_paths: &std::collections::HashSet<String>,
    object_info: Option<&Value>,
    template: &Value,
    policy: &ControlPolicy,
) -> std::result::Result<(), String> {
    let dotted = key.contains('.');
    let targets: Vec<String> = if dotted {
        vec![key.to_string()]
    } else if let Some(paths) = param_map.get(key) {
        if paths.is_empty() {
            return Err(format!(
                "`{key}` is disabled by paramMap; remove the lock or the param"
            ));
        }
        paths.clone()
    } else {
        return Err(format!(
            "`{key}` is neither a dotted workflow key nor a mapped semantic name; \
             add it to paramMap and expose it in agentControls"
        ));
    };
    // 同一目标可能被多个语义名映射（`steps` 与某个更宽松的别名）：约束必须
    // **取交集**，逐个别名只查自己的规则会被绕过。
    let target_keys: std::collections::HashSet<String> = targets
        .iter()
        .map(|target| workflow::normalize_path(target).to_ascii_lowercase())
        .collect();
    let mut semantics: Vec<String> = derived
        .iter()
        .chain(param_map.iter())
        .filter(|(_, paths)| {
            paths.iter().any(|path| {
                target_keys.contains(&workflow::normalize_path(path).to_ascii_lowercase())
            })
        })
        .map(|(name, _)| name.clone())
        .collect();
    if !dotted {
        semantics.push(key.to_string());
    }
    // 不自动暴露采样器。即使映射用了别名，也必须符合该工作流的控制策略。
    if !semantics.is_empty() {
        for target in &targets {
            if let Some(field @ ("sampler_name" | "scheduler")) = target.rsplit('.').next() {
                semantics.push(field.to_owned());
            }
        }
    }
    semantics.sort();
    semantics.dedup();
    // 点号键没有映射到任何语义 = 未知 raw 目标，默认拒绝（不能直写
    // sampler_name / batch_size / filename_prefix 这类未开放输入）。
    if semantics.is_empty() {
        return Err(format!(
            "`{key}` is not mapped to a semantic input; unknown raw workflow inputs are \
             rejected (add it to paramMap and expose it in agentControls)"
        ));
    }
    for target in &targets {
        let normalized = workflow::normalize_path(target).to_ascii_lowercase();
        if locked_paths.contains(&normalized) {
            return Err(format!(
                "`{key}` targets `{target}`, which is locked for this workflow"
            ));
        }
        if workflow::is_link_target(template, target)
            || workflow::would_inject_link(template, target, raw_value)
        {
            return Err(format!(
                "`{key}` cannot alter workflow wiring at `{target}`"
            ));
        }
        if workflow::read_path(template, target).is_none()
            && !workflow::input_declared_in_object_info(object_info, template, target)
        {
            return Err(format!(
                "`{key}` -> `{target}` is not an existing workflow input and is not declared as \
                 required/optional by the node schema"
            ));
        }
    }
    for semantic in &semantics {
        if crate::comfyui::policy::is_image_semantic(semantic) || semantic == "seed" {
            return Err(format!(
                "`{key}` targets a reserved input; use top-level images or seed"
            ));
        }
        if let Some(problem) = policy.check_value(semantic, raw_value) {
            return Err(format!("`{key}` rejected: {problem}"));
        }
    }
    // 策略约束（exposure / options / min-max）与节点技术边界必须同时满足；
    // 校验针对最终写入图的值（对象 / 数组先序列化成 JSON 文本）。
    let value = workflow::serialize_param_value(raw_value);
    let skip_options = semantics
        .iter()
        .any(|semantic| crate::comfyui::policy::is_image_semantic(semantic));
    for target in &targets {
        let Some(bounds) = workflow::input_bounds(object_info, template, target) else {
            continue;
        };
        if let Some(problem) = workflow::check_input_bounds(&bounds, &value, target, skip_options) {
            return Err(format!("`{key}` rejected: {problem}"));
        }
    }
    for target in &targets {
        // 仅允许作者逐项声明的同名语义；不因节点上有字段而自动开放，也不接受别名。
        let field = target.rsplit('.').next().unwrap_or_default();
        if matches!(field, "sampler_name" | "scheduler")
            && key == field
            && policy.control(key).is_some()
            && policy.exposure_for(key) != crate::comfyui::policy::Exposure::Locked
            && semantics.iter().all(|name| name == key)
        {
            continue;
        }
        write_guard::check_target(None, target, param_map, derived)?;
    }
    Ok(())
}

/// 顶层参数（prompt / seed / size / negative）的写入校验。
///
/// 与 `params` 路径共用同一套约束：显式值必须满足 `agentControls` 的范围 /
/// 枚举，且目标路径不能被锁定；隐式值（随机 seed、未显式请求的尺寸）只做
/// 节点技术边界检查，不被策略范围拒绝。抽成纯函数便于回归测试——这些检查
/// 以前只存在于网络请求内部，反例因此可以绕过。
fn validate_top_level_writes(
    writes: &[(&str, Value, bool)],
    policy: &ControlPolicy,
    param_map: &HashMap<String, Vec<String>>,
    derived: &std::collections::BTreeMap<String, Vec<String>>,
    locked_paths: &std::collections::HashSet<String>,
    object_info: Option<&Value>,
    template: &Value,
) -> std::result::Result<(), String> {
    for (semantic, value, explicit) in writes {
        if value.is_null() {
            continue;
        }
        let Some(paths) = param_map.get(*semantic) else {
            continue;
        };
        if *explicit {
            // 自身 + 同目标的所有别名都要满足（约束取交集）：换个更宽松的
            // 别名指向同一输入，不能绕过原语义的 max/min。
            let mut semantics: Vec<String> = vec![(*semantic).to_string()];
            for path in paths {
                let normalized = workflow::normalize_path(path).to_ascii_lowercase();
                for (name, mapped) in derived.iter().chain(param_map.iter()) {
                    if mapped.iter().any(|mapped_path| {
                        workflow::normalize_path(mapped_path).to_ascii_lowercase() == normalized
                    }) {
                        semantics.push(name.clone());
                    }
                }
            }
            semantics.sort();
            semantics.dedup();
            for name in &semantics {
                if let Some(problem) = policy.check_value(name, value) {
                    return Err(format!("`{semantic}` rejected: {problem}"));
                }
            }
            for path in paths {
                if locked_paths.contains(&workflow::normalize_path(path).to_ascii_lowercase()) {
                    return Err(format!(
                        "`{semantic}` targets `{path}`, which is locked for this workflow"
                    ));
                }
            }
        }
        for path in paths {
            write_guard::check_target(Some(*semantic), path, param_map, derived)?;
            if *explicit && workflow::is_link_target(template, path) {
                return Err(format!(
                    "`{semantic}` cannot alter workflow wiring at `{path}`"
                ));
            }
            let Some(bounds) = workflow::input_bounds(object_info, template, path) else {
                continue;
            };
            if let Some(problem) = workflow::check_input_bounds(&bounds, value, path, false) {
                return Err(problem);
            }
        }
    }
    Ok(())
}

/// 校验一个**显式**给出的语义值确实写进了图。
///
/// 两种落空都必须拒绝，不能只留下 warning：
/// - 没有可用落点（映射缺失 / `paramMap` 显式关闭 / 路径归一后为空）；
/// - 有落点但值没进去（目标被连线接管，`set_value` 保留连线并跳过写入）。
fn ensure_explicit_write_applied(
    param_map: &HashMap<String, Vec<String>>,
    injected: &[String],
    semantic: &str,
    label: &str,
    missing_mapping_hint: &str,
    unwritten_hint: &str,
) -> std::result::Result<(), String> {
    if workflow::semantic_targets(param_map, semantic).is_empty() {
        return Err(format!(
            "{label} was provided but the workflow has no writable `{semantic}` target; {missing_mapping_hint}"
        ));
    }
    let missing = workflow::missing_applied_targets(param_map, injected, semantic);
    if !missing.is_empty() {
        return Err(format!(
            "{label} could not be written to `{semantic}` target(s): {}; a target wired to \
             another node keeps its wiring and cannot receive a literal value — {unwritten_hint}",
            missing.join(", ")
        ));
    }
    Ok(())
}

/// 单次请求的「请求 vs 提交」对照。
///
/// `effective` / `applied` 只从**注入后的图**读取，不回显请求参数；`requested`
/// 只记录调用方**显式**给出的值。两者不一致时由 `diff` 并排呈现，而不是把
/// 没写进图的参数标成「生效」。
struct ComfyRequestSummary {
    stage_values: serde_json::Map<String, Value>,
    effective: Value,
    requested: Value,
    applied: Vec<Value>,
    diff: Vec<Value>,
    reference_slots: Vec<Value>,
    outputs: Vec<outputs::IndexedOutput>,
}

/// 单个请求：构建图 → 预检 → 上传参考图 → 提交 → 轮询 → 取图。
#[allow(clippy::too_many_arguments)]
async fn run_comfyui_request(
    client: &ComfyUiClient,
    client_id: &str,
    template: &Value,
    param_map: &HashMap<String, Vec<String>>,
    prompt: &str,
    negative: Option<&str>,
    width: u64,
    height: u64,
    // 只有调用方**显式**给 seed 时才写；None = 保留模板值，不能悄悄随机。
    seed: Option<u64>,
    request_images: &[ReferenceImage],
    extra_params: Option<&serde_json::Map<String, Value>>,
    timeout_secs: Option<u64>,
    cancel_id: Option<&str>,
    runtime_cancel: Option<&CancellationToken>,
    // 尺寸是否有明确来源（显式请求或模型/渠道默认）；控制是否同步模板布局。
    sync_size: bool,
    // 调用方是否**显式**给了 size（默认尺寸写不进图时只告警，不阻断）。
    explicit_size: bool,
    // 模型项的 Agent 控制策略（exposure / 枚举 / 范围）。
    policy: &ControlPolicy,
    // 显式接受的布局 box 越界（默认 false：拒绝提交）。
    allow_layout_overflow: bool,
    execution: Option<&profile_runtime::Execution<'_>>,
    receipt: &mut RunReceipt,
    // 用户是否**显式**在 paramMap 里声明了参考图槽位（image / image2 / …）：
    // 只有全部槽位都来自 paramMap 才放开多图，否则保守按 1 张处理。
    explicit_image_slots: bool,
    // 调用方基于**原始** paramMap 计算的锁定目标集合（不能在裁剪后的
    // effective map 上重算，否则会丢失重映射目标）。
    locked_paths: &std::collections::HashSet<String>,
    // 运行期任务上下文：只有在取得并发名额后才标记 running。
    runtime_args: Option<(&Value, progress::Progress<'_>)>,
    // 是否由本次请求负责标记 running（只有首个请求）。
    mark_started: bool,
    // 摘要**读取**映射：保留被锁定语义的显式重映射目标。不能用上面已被
    // 裁剪的写入映射——锁定的 `seed` 会退回到自动推导路径，摘要因此读到
    // 另一个节点（实测 `4.seed=99` 被报成 `3.seed=11`）。
    read_param_map: &HashMap<String, Vec<String>>,
    // 调用方显式传入的参数（seed / negative / size / params），只用于对照展示。
    requested: &Value,
) -> napi::Result<(Vec<Value>, Vec<String>, ComfyRequestSummary)> {
    // 取一次克隆后反复查询：取消会先把 token 标记为已取消，持有克隆比
    // 每轮查注册表更可靠（也避免 500ms 一次的锁竞争）。
    let cancel_token = cancel_id.and_then(crate::api::cancel::get_tool_execution_token);
    let progress = runtime_args.map(|(_, progress)| progress).unwrap_or_default();
    progress.phase("waiting");
    // 与其它 provider 共用真实请求限流：maxConcurrentImages 对 ComfyUI 同样生效。
    // 等名额期间必须能取消，否则名额释放后仍会提交工作流。
    let _permit = tokio::select! {
        biased;
        _ = wait_cancel(cancel_token.as_ref(), runtime_cancel) => {
            return Err(generic_error(
                "ComfyUI generation cancelled while waiting for a concurrency slot".to_string(),
            ));
        }
        permit = limiter::acquire() => permit,
    };
    if user_cancelled(cancel_token.as_ref(), runtime_cancel) {
        return Err(generic_error(
            "ComfyUI generation cancelled before submit".to_string(),
        ));
    }
    // 拿到并发名额后才标记 running：排队等名额期间任务仍是 pending，
    // 不能提前显示「引擎执行中」。
    if mark_started {
        if let Some((args, _)) = runtime_args {
            runtime::request_started(args, progress.callback).await?;
        }
    }
    progress.phase("preparing");

    // 与 Agent 侧共用同一份契约：未知键 / 类型不符 / 结构化输入不是合法 JSON
    // 时，提交前直接失败，而不是让模型以为参数已经生效。
    let object_info = cached_object_info_text(client)
        .await
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    // 锁定语义：`paramMap` 空数组关闭的语义，以及 agentControls / 默认 exposure
    // 为 locked 的语义，其目标路径禁止被任何别名直写。只藏起语义名不够。
    let scope = match execution {
        Some(execution) => execution.scope(template, object_info.as_ref())?,
        None => crate::comfyui::profile::WorkflowScope::new(template, object_info.as_ref(), None),
    };
    let derived = crate::comfyui::convert::scoped_param_map(&scope);
    // 锁集合由调用方基于**原始映射**传进来：这里可能已经是裁剪后的
    // effective map，重算会丢失被锁语义的显式重映射目标。
    // R3：顶层参数与 `params` 必须走同一套策略 + 技术边界（节点 `/object_info`
    // 的 min/max/step 与 agentControls 同时满足）。
    // 显式值才应用 `agentControls` 的 min/max/options（随机 seed / 默认尺寸
    // 属于引擎隐式值，不能用策略范围去拒绝模板默认）。
    let top_level_writes: [(&str, Value, bool); 5] = [
        (
            "prompt",
            if prompt.trim().is_empty() {
                Value::Null
            } else {
                json!(prompt)
            },
            !prompt.trim().is_empty(),
        ),
        (
            "seed",
            seed.map(Value::from).unwrap_or(Value::Null),
            seed.is_some(),
        ),
        ("width", json!(sync_size.then_some(width)), explicit_size),
        ("height", json!(sync_size.then_some(height)), explicit_size),
        (
            "negative",
            negative.map(Value::from).unwrap_or(Value::Null),
            negative.is_some(),
        ),
    ];
    validate_top_level_writes(
        &top_level_writes,
        policy,
        param_map,
        &derived,
        locked_paths,
        object_info.as_ref(),
        template,
    )
    .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;

    // 所有 `params` 写入统一展开成目标路径：语义名与点号键共享同一套
    // 目标锁 / 映射 / 技术边界校验，避免「换个名字指向同一输入」绕过。
    if let Some(extra) = extra_params {
        for (key, raw_value) in extra {
            if workflow::RESERVED_EXTRA_KEYS.contains(&key.as_str()) {
                continue;
            }
            check_param_write(
                key,
                raw_value,
                param_map,
                &derived,
                locked_paths,
                object_info.as_ref(),
                template,
                policy,
            )
            .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;
        }
    }
    let request_contract = contract::derive_scoped_contract(
        template,
        &scope,
        object_info.as_ref(),
        Some(param_map),
        Some(policy),
    );
    profile_runtime::validate_params(param_map, &request_contract, extra_params)?;

    // 提交前识别输出家族：只有确认是图片输出才允许走 imagegen 结果管线。
    // `taskContract` 只能为「完全无法识别」放行；已知视频/音频/混合输出绝不能
    // 因为声明 adapter=image 而绕过（结构化状态，不靠错误文本判断）。
    // 提交、预检和收图都认同一组终点。旧模板未显式选择时仍执行原图、按原规则回退预览。
    let explicit_nodes = execution.map(|e| e.node_ids.as_slice()).unwrap_or_default();
    let node_ids = if explicit_nodes.is_empty() && scope.has_profile {
        scope.output_node_ids.as_slice()
    } else {
        explicit_nodes
    };
    let output_graph = if node_ids.is_empty() {
        template
    } else {
        scope.graph.as_ref()
    };
    match workflow::classify_output_family_with_info(output_graph, object_info.as_ref()) {
        Ok(()) => {}
        Err(
            workflow::OutputFamilyIssue::NoTerminal | workflow::OutputFamilyIssue::Unconfirmed(_),
        ) if execution.is_some_and(|e| e.image_output) => {
            // 用户明确声明这是图片适配器、但无法从节点清单确认：允许，并在
            // history 结果阶段仍按 images[] 收集。
        }
        Err(issue) => {
            return Err(Error::new(napi::Status::InvalidArg, issue.message()));
        }
    }
    // 新预设在上传前按同一作用域核对在线加载器和角色。旧绑定沿用原角色约定。
    if scope.has_profile {
        scope
            .ensure_image_targets(
                param_map,
                object_info.as_ref(),
                explicit_image_slots,
                request_images.len(),
            )
            .map_err(profile_runtime::invalid)?;
    } else {
        workflow::ensure_reference_roles(
            &scope.graph,
            explicit_image_slots,
            request_images.len(),
            execution.and_then(|e| e.inputs),
        )
        .map_err(profile_runtime::invalid)?;
    }
    // 预检、注入和 /prompt 使用同一张图；显式选择输出时不执行其他终点分支。
    // 调用方所有显式写入已通过原策略。仅构图时合入已单独验证的固定值；
    // 它们不属于 requested/applied/diff，也不能影响上传和后续权限判定。
    let fixed = execution
        .map(|e| &e.fixed_defaults)
        .filter(|m| !m.is_empty());
    let mut graph_locks = std::borrow::Cow::Borrowed(locked_paths);
    let mut graph_params = extra_params.map(std::borrow::Cow::Borrowed);
    if let Some(defaults) = fixed {
        let values = graph_params
            .get_or_insert_with(|| std::borrow::Cow::Owned(serde_json::Map::new()))
            .to_mut();
        for (key, value) in defaults {
            values.insert(key.clone(), value.clone());
            for path in &param_map[key] {
                graph_locks
                    .to_mut()
                    .remove(&workflow::normalize_path(path).to_ascii_lowercase());
            }
        }
    }
    let size_mode = if sync_size {
        workflow::SizeMode::NodesAndLayout
    } else {
        workflow::SizeMode::Template
    };
    let prepared = workflow::prepare_graph_with_size_mode(
        output_graph,
        param_map,
        prompt,
        negative,
        width,
        height,
        seed,
        graph_params.as_deref(),
        size_mode,
        &graph_locks,
    );
    // resolve 阶段的默认尺寸可能因为 width/height 映射被关闭/锁定而与
    // 最终图不同：用注入后的有效尺寸再查一次预算。
    if let Some((width, height)) = prepared.effective_size {
        workflow::ensure_pixel_budget(width, height)
            .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;
    }
    // 多阶段无统一尺寸时逐节点核验预算，不能以首个目标替代其他阶段。
    if !sync_size {
        for path in read_param_map.get("width").into_iter().flatten() {
            let Some((node, _)) = path.split_once('.') else {
                continue;
            };
            let Some(w) = workflow::read_path(&prepared.graph, path).and_then(Value::as_u64) else {
                continue;
            };
            for h_path in read_param_map
                .get("height")
                .into_iter()
                .flatten()
                .filter(|p| p.split_once('.').is_some_and(|(id, _)| id == node))
            {
                if let Some(h) =
                    workflow::read_path(&prepared.graph, h_path).and_then(Value::as_u64)
                {
                    workflow::ensure_pixel_budget(w, h).map_err(profile_runtime::invalid)?;
                }
            }
        }
    }
    // 裁切许可不代表同意丢框、忽略文字或退化为纯提示词；上传前一律拦截。
    if let Some(error) = prepared.layout_error {
        return Err(profile_runtime::invalid(error));
    }
    let layout_overflow = prepared.layout_overflow;
    let mut graph = prepared.graph;
    let mut injected = prepared.injected;
    let mut warnings = prepared.warnings;
    if param_map.get("cfg").is_some_and(|paths| {
        paths
            .iter()
            .any(|path| locked_paths.contains(&workflow::normalize_path(path).to_ascii_lowercase()))
    }) {
        warnings.retain(|message| message != workflow::CFG_ONE_WARNING);
    }
    // 布局 box 越界默认拒绝：缩小画布后继续执行可能裁切/构图错误。
    if let Some(overflow) = layout_overflow.as_ref() {
        if !allow_layout_overflow {
            return Err(Error::new(
                napi::Status::InvalidArg,
                format!(
                    "{overflow}. Change `size`, fix the layout boxes, or pass `allowLayoutOverflow: true` to accept it."
                ),
            ));
        }
    }
    // 默认尺寸（非显式）写不进图时只告警；显式请求由下面的 ensure 直接拒绝。
    // 工作流**完全没有**尺寸输入（编辑/放大类）时静默跳过：尺寸本就不归它管。
    if !explicit_size && sync_size {
        warnings.extend(size_warning_messages(param_map, width, height));
    }
    write_guard::verify_prompt(prompt, &scope.graph, &graph, param_map, &injected)
        .map_err(profile_runtime::invalid)?;
    // 尺寸解析通过不代表真的写进图：paramMap 关闭（`width: []`）、路径拼错或
    // 目标输入不存在时，注入会静默跳过并继续按模板尺寸执行。**显式**请求必须
    // 拒绝；默认尺寸写不进时只保留 prepare_graph 的告警（放大类工作流本来
    // 就没有 width/height 节点，不能因此被误杀）。
    if explicit_size {
        workflow::ensure_size_applied(param_map, &injected, width, height)
            .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;
    }

    // 显式输入必须按**实际写入结果**校验，而不是「映射是否存在」：
    // `set_value` 在目标缺失或被连线接管时都会跳过写入，映射看着正常也会落空。
    // 与尺寸保持一致：显式给了值却写不进图就拒绝提交，不静默降级。
    if negative.is_some() {
        ensure_explicit_write_applied(
            param_map,
            &injected,
            "negative",
            "`negativePrompt`",
            "add a paramMap entry like \"negative\": \"<node>.text\" or remove negativePrompt",
            "remove negativePrompt or remap `negative` to a free text input",
        )
        .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;
    }
    // 显式 seed 同理：目标被连线接管时值不会落图，不能假装复现条件已生效。
    if seed.is_some() {
        ensure_explicit_write_applied(
            param_map,
            &injected,
            "seed",
            "`seed`",
            "add a paramMap entry like \"seed\": \"<node>.seed\" or omit seed to keep the template value",
            "remove the explicit seed or remap `seed` to a free integer input",
        )
        .map_err(|message| Error::new(napi::Status::InvalidArg, message))?;
    }

    // --- a. 参考图上传（ComfyUI input 目录），把上传后的名字写进对应 image 键 ---
    if !request_images.is_empty() {
        let mut used_paths: HashMap<String, usize> = HashMap::new();
        for (index, image) in request_images.iter().enumerate() {
            let paths = image_slots(param_map, index);
            if paths.is_empty() {
                let semantic = if index == 0 {
                    "image".to_string()
                } else {
                    format!("image{}", index + 1)
                };
                // 用户明确给了参考图却没有落点：静默跳过会让模型以为图已生效。
                // 提交前失败，让调用方补 paramMap 或去掉多余的图。
                return Err(profile_runtime::invalid(format!(
                    "reference image #{} was provided but the workflow has no `{semantic}` slot. Add an explicit paramMap entry (\"{semantic}\": \"<node>.<input>\") or remove the image.",
                    index + 1
                )));
            }
            // 上传前确认每个落点都真实存在，且不同请求不能共用同一落点：
            // 两个槽位都连到同一个 LoadImage 时，后一张会静默覆盖前一张。
            for path in &paths {
                write_guard::check_target(None, path, param_map, &derived)
                    .map_err(profile_runtime::invalid)?;
                if injected.contains(&workflow::normalize_path(path).to_ascii_lowercase())
                    || !workflow::read_path(&graph, path).is_some_and(Value::is_string)
                {
                    return Err(profile_runtime::invalid(format!(
                        "reference image #{} maps to `{path}`, which is not a free filename input",
                        index + 1
                    )));
                }
                // 参考图是显式写入：目标被任何别名锁定时必须拒绝，不能靠
                // `set_value` 的静默跳过（那会留下模板旧图）。
                if locked_paths.contains(&workflow::normalize_path(path).to_ascii_lowercase()) {
                    return Err(profile_runtime::invalid(format!(
                        "reference image #{} targets `{path}`, which is locked for this workflow",
                        index + 1
                    )));
                }
                // 用归一化路径作为 key：`5.image` 与 `5.inputs.image`
                // 写入同一个输入，必须视为同一个目标。
                if let Some(previous) = used_paths.insert(workflow::normalize_path(path), index) {
                    return Err(profile_runtime::invalid(format!(
                        "reference image #{} and #{} both map to `{path}`; the workflow cannot hold two different images in one slot",
                        previous + 1,
                        index + 1
                    )));
                }
            }
            let payload = ImagePayload {
                data: image.data.clone(),
                mime_type: image.mime_type.clone(),
            };
            let uploaded = client.upload_image(&payload).await?;
            let written = workflow::set_value(
                &mut graph,
                Some(&paths),
                json!(uploaded),
                if index == 0 { "image" } else { "image<n>" },
                &mut warnings,
            );
            if written.len() < paths.len() {
                return Err(profile_runtime::invalid(format!(
                    "reference image #{} could not be written to all mapped inputs ({} of {}); the workflow would run with the template's old image",
                    index + 1,
                    written.len(),
                    paths.len()
                )));
            }
            injected.extend(written);
        }
    }

    // 摘要从**注入后的图**读回：seed / 尺寸可能是引擎隐式值，锁定语义
    // 保留模板值 —— 三者都只有最终图能如实反映。读取用原始映射（含被锁
    // 语义的重映射目标），不能用已裁剪的写入映射。
    let mut effective = effective_params(&graph, read_param_map, &derived);
    if let Some(map) = effective.as_object_mut() {
        // steps/cfg 也可能是固定预设参数；不能通过摘要或同目标别名回显。
        for name in ["steps", "cfg"] {
            if read_param_map
                .get(name)
                .filter(|v| !v.is_empty())
                .or_else(|| derived.get(name))
                .is_some_and(|paths| {
                    paths.iter().any(|path| {
                        locked_paths.contains(&workflow::normalize_path(path).to_ascii_lowercase())
                    })
                })
            {
                map.remove(name);
            }
        }
    }
    // 省略 seed 时图里读到的是模板值：标明来源，避免调用方把模板 seed
    // 误当成「本次请求的 seed」。
    if effective.get("seed").is_some() {
        if let Some(map) = effective.as_object_mut() {
            map.insert(
                "seedSource".to_string(),
                json!(if seed.is_some() {
                    "request"
                } else {
                    "template"
                }),
            );
        }
    }
    let (applied, extra_diff) = applied_workflow_params(
        &graph,
        param_map,
        extra_params,
        &injected,
        &request_contract.inputs,
    );
    let reference_slots: Vec<Value> = (0..request_images.len())
        .map(|index| {
            json!({
                "index": index + 1,
                "target": image_slots(param_map, index).first().cloned(),
            })
        })
        .collect();
    let mut requested = requested.clone();
    if !prompt.trim().is_empty() {
        requested["prompt"] = json!(prompt);
    }
    if let Some(seed) = seed {
        requested["seed"] = receipt::js_seed(seed);
    }
    let mut summary = ComfyRequestSummary {
        stage_values: receipt::stage_values(&graph, read_param_map, locked_paths),
        effective,
        requested,
        applied,
        diff: extra_diff,
        reference_slots,
        outputs: Vec::new(),
    };

    // --- b. 提交前预检：缺节点 / 断链 / 缺必填连线输入，就地失败 ---
    if let Some(problems) = preflight(client, &graph).await {
        let mut message = format!(
            "ComfyUI workflow rejected before submit ({} problem(s)): {}",
            problems.len(),
            format_problems(&problems, 5)
        );
        if !warnings.is_empty() {
            message.push_str(&format!(" Warnings: {}", warnings.join(" | ")));
        }
        return Err(generic_error(message));
    }

    // --- c. 提交任务 ---
    let socket = if progress.callback.is_some() {
        tokio::select! {
            biased;
            _ = wait_cancel(cancel_token.as_ref(), runtime_cancel) => None,
            socket = progress::connect(client.base_url(), client_id) => socket,
        }
    } else {
        None
    };
    // 预检/上传可能耗时；提交前再确认一次，避免取消后仍把工作流塞进引擎。
    if user_cancelled(cancel_token.as_ref(), runtime_cancel) {
        return Err(generic_error(
            "ComfyUI generation cancelled before submit".to_string(),
        ));
    }
    // 提交前武装：即使 ComfyUI 已受理但响应丢失，守卫也能按 client_id 找回。
    let mut cleanup_guard = ComfyCleanupGuard::new(client, client_id);
    receipt.cleanup = CleanupOutcome::Unknown;
    progress.phase("submitting");
    let prompt_id = client.submit_prompt(&graph, client_id).await?;
    cleanup_guard.set_prompt_id(&prompt_id);
    receipt.submitted(&prompt_id, &summary);
    // --- d. 轮询 history（可被用户取消） ---
    let (history_outputs, engine_failed) = match wait_comfyui_history(
        client,
        &prompt_id,
        client_id,
        timeout_secs,
        cancel_token.as_ref(),
        runtime_cancel,
        progress::Monitor::new(progress, &prompt_id, socket),
    )
    .await
    {
        Ok(result) => result,
        Err(error) => {
            let mut completed = None;
            receipt.cleanup =
                cleanup_with_outputs(client, Some(&prompt_id), client_id, &mut completed).await;
            cleanup_guard.disarm();
            let Some(outputs) = completed else {
                if !user_cancelled(cancel_token.as_ref(), runtime_cancel) {
                    receipt.request_failed(receipt::history_failure(&error));
                }
                return Err(error);
            };
            (outputs, false)
        }
    };
    cleanup_guard.disarm();
    // 正常完成与取消竞态中收回的输出，走相同检查；不因布局告警丢弃图片或再次排队。
    let layout_warnings = layout_notes(&prepared.layout_counts, &graph, &history_outputs);
    receipt.layout_warning |= !layout_warnings.is_empty();
    warnings.extend(layout_warnings);
    let media = workflow::collect_selected_media(Some(&history_outputs), node_ids);
    drop(history_outputs);
    if !engine_failed {
        receipt.cleanup = CleanupOutcome::AlreadyFinished;
    }
    if media.used_preview {
        warnings.push("returned selected PreviewImage (temp) files".to_string());
    }
    if !media.videos.is_empty() {
        warnings.push(format!(
            "{} video file(s) skipped; video download is not supported",
            media.videos.len()
        ));
    }
    // 缺失终点没有文件序号；错误终态仍要尝试取回其他已完成分支的图片。
    for id in node_ids {
        if !media.image_nodes.contains(id) {
            let reason = if engine_failed {
                "workflow failed before selected output"
            } else {
                "selected output returned no image"
            };
            receipt.missing(Some(id), None, reason);
        }
    }
    if node_ids.is_empty() && media.images.is_empty() {
        receipt.request_failed(if engine_failed {
            "workflow execution failed"
        } else {
            "workflow returned no image"
        });
    }
    if !media.images.is_empty() && !user_cancelled(cancel_token.as_ref(), runtime_cancel) {
        progress.phase("downloading");
    }
    let (blocks, outputs) = outputs::download(
        client,
        &graph,
        &media,
        cancel_token.as_ref(),
        runtime_cancel,
        receipt,
    )
    .await;
    if engine_failed {
        receipt.request_failed("workflow execution failed");
        warnings
            .push("ComfyUI reported an execution error; available images were preserved".into());
    }
    summary.outputs = outputs;
    if blocks.is_empty() {
        return Err(generic_error(
            "ComfyUI returned no recognized image data".to_string(),
        ));
    }
    Ok((blocks, warnings, summary))
}

/// 本次请求实际提交的关键参数摘要。
///
/// 从**注入后的图**读回，而不是回显请求参数：未显式给 seed 时保留的是模板
/// 值，尺寸可能被模板锁定，锁定语义会保留模板值 —— 这些只有最终图能反映。
/// `paramMap` 显式关闭（空数组）的语义回退到自动推导路径，读到的仍是
/// 模板里真正参与执行的旧值。
fn effective_params(
    graph: &Value,
    param_map: &HashMap<String, Vec<String>>,
    derived: &std::collections::BTreeMap<String, Vec<String>>,
) -> Value {
    let mut summary = serde_json::Map::new();
    for semantic in [
        "prompt", "negative", "seed", "width", "height", "steps", "cfg",
    ] {
        let paths: Option<&Vec<String>> = match param_map.get(semantic) {
            Some(paths) if !paths.is_empty() => Some(paths),
            _ => derived.get(semantic),
        };
        let Some(paths) = paths else { continue };
        let Some(value) = paths
            .first()
            .and_then(|path| workflow::read_path(graph, path))
        else {
            continue;
        };
        // seed 超出 JS Number 安全整数（2^53-1）时前端会丢位：用十进制字符串
        // 传递，前端同时兼容旧后端的数字形式。
        let serialized = match (semantic, value.as_u64()) {
            ("seed", Some(raw)) => receipt::js_seed(raw),
            _ => value.clone(),
        };
        summary.insert(semantic.to_string(), serialized);
    }
    Value::Object(summary)
}

/// 从**提交图**读取 `params` 里每个工作流专属参数的实际值。
///
/// 返回 `(applied, diff)`：
/// - `applied`：真正写进图（或因值相同而由顶层参数写入）的条目；
/// - `diff`：请求了但没写进去 / 被顶层参数抢占 / 目标被连线接管的条目。
///   读不到值的一律不标成「生效」。
fn applied_workflow_params(
    graph: &Value,
    param_map: &HashMap<String, Vec<String>>,
    extra: Option<&serde_json::Map<String, Value>>,
    injected: &[String],
    inputs: &[contract::ContractInput],
) -> (Vec<Value>, Vec<Value>) {
    let mut applied = Vec::new();
    let mut diff = Vec::new();
    let Some(extra) = extra else {
        return (applied, diff);
    };
    let descriptions: HashMap<&str, &str> = inputs
        .iter()
        .map(|input| (input.name.as_str(), input.description.as_str()))
        .collect();
    for (key, raw_value) in extra {
        if workflow::RESERVED_EXTRA_KEYS.contains(&key.as_str()) {
            continue;
        }
        let targets: Vec<String> = if workflow::normalize_path(key).split('.').count() >= 3 {
            vec![key.clone()]
        } else {
            param_map.get(key).cloned().unwrap_or_default()
        };
        let expected = workflow::serialize_param_value(raw_value);
        let mut written: Option<Value> = None;
        // 「写进去了，但值被规范化过」与「没写进去」是两件事，必须分开报告。
        let mut normalized: Option<Value> = None;
        let mut reason: Option<&'static str> = None;
        for target in &targets {
            if workflow::is_link_target(graph, target) {
                reason = Some("the target is wired to another node");
                continue;
            }
            let normalized_path = workflow::normalize_path(target).to_ascii_lowercase();
            let actual = workflow::read_path(graph, target);
            if injected.contains(&normalized_path) {
                // 顶层参数也写了同一目标：只有值一致才算 params 生效。
                if actual == Some(&expected) {
                    written = actual.cloned();
                } else {
                    reason = Some("the top-level parameter took precedence");
                }
                continue;
            }
            if let Some(value) = actual {
                if value == &expected {
                    written = Some(value.clone());
                    continue;
                }
                // 结构化参数（`layout` 这类）会被解析器按请求尺寸重新对齐画布，
                // 于是提交值与请求值不再逐字节相等，但意义相同。严格比较会把
                // 这种「已生效且被规范化」误报成「没写进去」，Agent 会误以为
                // 该参数不可用。这里先判语义等价，再退回到「已写入 + 已调整」。
                if param_values_equivalent(&expected, value) {
                    written = Some(value.clone());
                } else {
                    normalized = Some(value.clone());
                    reason = Some("written, but the resolver adjusted the submitted value");
                }
            }
        }
        let description = descriptions.get(key.as_str()).copied().unwrap_or("");
        match written {
            Some(value) => applied.push(json!({
                "name": key,
                "target": targets.first(),
                "value": value,
                "description": description,
            })),
            // 值确实进了图（只是被规范化）：算生效，并如实回报提交值。
            None => match normalized {
                Some(value) => applied.push(json!({
                    "name": key,
                    "target": targets.first(),
                    "value": value,
                    "requested": expected,
                    "description": description,
                    "adjusted": reason.unwrap_or("adjusted before submission"),
                })),
                None => diff.push(json!({
                    "name": key,
                    "requested": expected,
                    "effective": Value::Null,
                    "reason": reason.unwrap_or(
                        "the submitted workflow has no readable value for this target"
                    ),
                })),
            },
        }
    }
    (applied, diff)
}

/// 结构化参数的语义等价判断。
///
/// 解析器会对 `layout` 这类输入做规范化（例如把 `width/height` 对齐到实际画布
/// 尺寸、序列化时重排键序），因此逐字节比较会把「已生效」误判成「未写入」。
///
/// 规则保守：只有**两侧都能解析成 JSON 容器**、且请求里的每个键在提交值里
/// 都存在时才认为等价（提交值允许比请求值多出解析器补充的键）。标量走严格
/// 相等，不做任何数值容差——范围校验已经由 policy 负责，这里不该放宽。
fn param_values_equivalent(expected: &Value, actual: &Value) -> bool {
    if expected == actual {
        return true;
    }
    // 只处理「字符串里装着 JSON」和真正的容器；标量不参与语义比较。
    let parse = |value: &Value| -> Option<Value> {
        match value {
            Value::String(text) => serde_json::from_str(text).ok(),
            Value::Object(_) | Value::Array(_) => Some(value.clone()),
            _ => None,
        }
    };
    let Some(expected_parsed) = parse(expected) else {
        return false;
    };
    let Some(actual_parsed) = parse(actual) else {
        return false;
    };
    container_covers(&expected_parsed, &actual_parsed)
}

/// `expected` 的每个键/元素都能在 `actual` 里找到对应且值一致的内容。
///
/// 允许 `actual` 多出键（解析器补充的字段），也允许数组元素按位置对齐。
/// 数值按 `f64` 比较，避免 `1024` 与 `1024.0` 被判成不同。
fn container_covers(expected: &Value, actual: &Value) -> bool {
    match (expected, actual) {
        (Value::Object(expected_map), Value::Object(actual_map)) => {
            expected_map.iter().all(|(key, expected_value)| {
                actual_map
                    .get(key)
                    .is_some_and(|actual_value| container_covers(expected_value, actual_value))
            })
        }
        (Value::Array(expected_items), Value::Array(actual_items)) => {
            expected_items.len() == actual_items.len()
                && expected_items.iter().zip(actual_items.iter()).all(
                    |(expected_item, actual_item)| container_covers(expected_item, actual_item),
                )
        }
        (Value::Number(expected_number), Value::Number(actual_number)) => {
            match (expected_number.as_f64(), actual_number.as_f64()) {
                (Some(a), Some(b)) => a == b,
                _ => expected_number == actual_number,
            }
        }
        _ => expected == actual,
    }
}

/// 模板自带的尺寸（EmptyLatentImage 等）；没有则返回 None。
fn template_size(template: &Value, param_map: &HashMap<String, Vec<String>>) -> Option<(u64, u64)> {
    let width = param_map
        .get("width")?
        .first()
        .and_then(|path| workflow::read_path(template, path))
        .and_then(Value::as_u64)?;
    let height = param_map
        .get("height")?
        .first()
        .and_then(|path| workflow::read_path(template, path))
        .and_then(Value::as_u64)?;
    Some((width, height))
}

/// 第 `index` 张参考图应写入的点号键：`image`、`image2`、`image3`…（也接受 `image_2`）。
fn image_slots(param_map: &HashMap<String, Vec<String>>, index: usize) -> Vec<String> {
    if index == 0 {
        return param_map.get("image").cloned().unwrap_or_default();
    }
    let n = index + 1;
    param_map
        .get(&format!("image{n}"))
        .or_else(|| param_map.get(&format!("image_{n}")))
        .cloned()
        .unwrap_or_default()
}

/// paramMap 是否显式覆盖本次请求的**全部**图片槽位（image / image2 … imageN）。
///
/// 只映射其中一部分不能算消歧：第二张图仍会走自动节点顺序映射。
fn explicit_image_slots_from_overrides(
    overrides: &HashMap<String, Vec<String>>,
    image_count: usize,
) -> bool {
    image_count > 0
        && (0..image_count).all(|index| {
            let semantic = if index == 0 {
                "image".to_string()
            } else {
                format!("image{}", index + 1)
            };
            overrides
                .get(&semantic)
                .map(|paths| !paths.is_empty())
                .unwrap_or(false)
        })
}

/// 等待任一取消 token 触发；两者都为空时永久等待（供 `select!` 使用）。
async fn wait_cancel(
    cancel_token: Option<&CancellationToken>,
    runtime_token: Option<&CancellationToken>,
) {
    match (cancel_token, runtime_token) {
        (Some(first), Some(second)) => {
            tokio::select! {
                _ = first.cancelled() => {}
                _ = second.cancelled() => {}
            }
        }
        (Some(token), None) | (None, Some(token)) => token.cancelled().await,
        (None, None) => std::future::pending::<()>().await,
    }
}

/// 用户取消：持有的是 token 克隆，取消后仍能看到 `is_cancelled`。
fn user_cancelled(
    cancel_token: Option<&CancellationToken>,
    runtime_token: Option<&CancellationToken>,
) -> bool {
    cancel_token
        .map(|token| token.is_cancelled())
        .unwrap_or(false)
        || runtime_token
            .map(|token| token.is_cancelled())
            .unwrap_or(false)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum CleanupOutcome {
    #[default]
    NotSubmitted,
    AlreadyFinished,
    RemovedFromQueue,
    /// 引擎已受理定向取消，不推断 GPU 状态。
    Interrupted,
    LeftRunning,
    Absent,
    Failed,
    Unknown,
}

impl CleanupOutcome {
    fn code(self) -> &'static str {
        match self {
            Self::RemovedFromQueue => "removedFromQueue",
            Self::Interrupted => "interrupted",
            Self::NotSubmitted => "notSubmitted",
            Self::AlreadyFinished => "alreadyFinished",
            Self::LeftRunning => "engineStillRunning",
            Self::Absent | Self::Failed | Self::Unknown => "unknown",
        }
    }
    fn as_str(self) -> &'static str {
        match self {
            Self::NotSubmitted => "current request not submitted",
            Self::AlreadyFinished => "engine history confirmed completion",
            Self::RemovedFromQueue => "removed from queue",
            Self::Interrupted => "interrupted (targeted cancel accepted by the engine)",
            Self::LeftRunning => "engine still running; global interrupt was NOT used",
            Self::Absent => "not in queue; cleanup state unknown",
            Self::Failed => "cleanup request failed",
            Self::Unknown => "cleanup state unknown (queue query failed)",
        }
    }
}

/// 生成 future 被丢弃（取消/超时）时的兜底清理。
///
/// 在 `submit_prompt` **之前**武装：ComfyUI 已受理但响应丢失/取消时，
/// Snow 没有 prompt_id，仍可按 `client_id` 找回自己的任务。
struct ComfyCleanupGuard {
    client: ComfyUiClient,
    prompt_id: Option<String>,
    client_id: String,
    armed: bool,
}

impl ComfyCleanupGuard {
    fn new(client: &ComfyUiClient, client_id: &str) -> Self {
        Self {
            client: client.clone(),
            prompt_id: None,
            client_id: client_id.to_string(),
            armed: true,
        }
    }

    fn set_prompt_id(&mut self, prompt_id: &str) {
        self.prompt_id = Some(prompt_id.to_string());
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ComfyCleanupGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let client = self.client.clone();
        let prompt_id = self.prompt_id.clone();
        let client_id = self.client_id.clone();
        // Drop 不能 await：把清理交给运行时后台执行。没有活跃 runtime
        // （进程正在退出）时什么也做不了，忽略即可。
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                // 提交刚发出时任务可能还没入队：`Absent` 时短暂重试，
                // 避免把「还没出现」当成「已经结束」。
                for attempt in 0..3 {
                    let outcome =
                        cleanup_comfyui_task(&client, prompt_id.as_deref(), &client_id).await;
                    if outcome != CleanupOutcome::Absent || attempt == 2 {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
            });
        }
    }
}

/// 尽力清理自己提交的任务，绝不误伤其它任务。
///
/// - 排队中：只删除自己的 prompt；
/// - 运行中：用 `/api/jobs/{id}/cancel` **定向**取消（引擎侧原子判定，不会误伤
///   别人排在后面的任务）；老引擎没有这个路由时返回 `LeftRunning`，让调用方
///   如实告知「Snow 已停止等待，引擎任务仍在运行」；
/// - **绝不**用全局 `/interrupt` 兜底：那会把引擎里其它人的任务一起停掉；
/// - 查不到 / 查询失败：`Absent` / `Unknown`，不猜。
async fn cleanup_comfyui_task(
    client: &ComfyUiClient,
    prompt_id: Option<&str>,
    client_id: &str,
) -> CleanupOutcome {
    cleanup_with_outputs(client, prompt_id, client_id, &mut None).await
}

/// 清理时若引擎恰已完成，将同一 prompt 的输出引用交还下载层，不重新排队或再读 history。
async fn cleanup_with_outputs(
    client: &ComfyUiClient,
    prompt_id: Option<&str>,
    client_id: &str,
    completed_outputs: &mut Option<Value>,
) -> CleanupOutcome {
    let Ok(queue) = client.queue().await else {
        return CleanupOutcome::Unknown;
    };
    let entries = |key: &str| -> Vec<&Value> {
        queue
            .get(key)
            .and_then(Value::as_array)
            .map(|items| items.iter().collect())
            .unwrap_or_default()
    };
    let running = entries("queue_running");
    let pending = entries("queue_pending");
    let is_mine = |entry: &Value| -> bool {
        match prompt_id {
            Some(prompt_id) => queue_prompt_id(entry) == Some(prompt_id),
            None => queue_client_id(entry) == Some(client_id),
        }
    };

    if let Some(entry) = pending.iter().find(|entry| is_mine(entry)) {
        let Some(actual_id) = queue_prompt_id(entry) else {
            return CleanupOutcome::Failed;
        };
        if client.queue_delete(&[actual_id.to_string()]).await.is_err() {
            return CleanupOutcome::Failed;
        }
        // 删除后复查：如果它已经开始运行，删除请求成功也不算真的删掉。
        return match client.queue().await {
            Ok(after) => {
                if !["queue_pending", "queue_running"]
                    .iter()
                    .all(|key| after.get(*key).is_some_and(Value::is_array))
                {
                    return CleanupOutcome::Unknown;
                }
                let still_pending = after
                    .get("queue_pending")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .any(|item| queue_prompt_id(item) == Some(actual_id))
                    })
                    .unwrap_or(false);
                let now_running = after
                    .get("queue_running")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items
                            .iter()
                            .any(|item| queue_prompt_id(item) == Some(actual_id))
                    })
                    .unwrap_or(false);
                if now_running {
                    // 认准删除前的 prompt_id，不能再用 client_id 匹配另一条任务。
                    cancel_running(client, actual_id, completed_outputs).await
                } else if still_pending {
                    CleanupOutcome::Failed
                } else {
                    // 删除与执行可能交错。仅回收这条任务的已完成结果，不用 client_id 猜测。
                    lookup_finished(client, actual_id, completed_outputs)
                        .await
                        .unwrap_or(CleanupOutcome::RemovedFromQueue)
                }
            }
            Err(_) => CleanupOutcome::Unknown,
        };
    }

    if let Some(entry) = running.iter().find(|entry| is_mine(entry)) {
        let Some(actual_id) = queue_prompt_id(entry).or(prompt_id) else {
            return CleanupOutcome::Failed;
        };
        return cancel_running(client, actual_id, completed_outputs).await;
    }
    match prompt_id {
        Some(id) => check_finished(client, id, completed_outputs).await,
        None => CleanupOutcome::Absent,
    }
}

/// 初查和删除后复查共用一次定向取消。只有引擎明确不支持时才报告仍在运行。
async fn cancel_running(
    client: &ComfyUiClient,
    prompt_id: &str,
    completed_outputs: &mut Option<Value>,
) -> CleanupOutcome {
    use crate::comfyui::client::CancelJobOutcome;
    match client.cancel_job(prompt_id).await {
        Ok(CancelJobOutcome::Cancelled) => CleanupOutcome::Interrupted,
        // no-op 不能单独证明完成；必须有该 prompt 的终态 history。
        Ok(CancelJobOutcome::NoOp) => check_finished(client, prompt_id, completed_outputs).await,
        Ok(CancelJobOutcome::Unsupported) => CleanupOutcome::LeftRunning,
        Err(_) => CleanupOutcome::Failed,
    }
}

// 旧引擎可能只有 outputs；空 entry、空 outputs、未完成状态都不是完成证据。
fn history_finished(entry: &Value) -> bool {
    if let Some(status) = entry.get("status") {
        return match status.get("completed").and_then(Value::as_bool) {
            Some(done) => done && workflow::entry_error(entry).is_none(),
            None => status.get("status_str").and_then(Value::as_str) == Some("success"),
        };
    }
    entry
        .get("outputs")
        .and_then(Value::as_object)
        .is_some_and(|nodes| {
            nodes.values().any(|node| {
                ["images", "gifs"].iter().any(|key| {
                    node.get(*key)
                        .and_then(Value::as_array)
                        .is_some_and(|files| {
                            files.iter().any(|file| {
                                file.get("filename")
                                    .and_then(Value::as_str)
                                    .is_some_and(|name| !name.trim().is_empty())
                            })
                        })
                })
            })
        })
}

async fn check_finished(
    client: &ComfyUiClient,
    prompt_id: &str,
    completed_outputs: &mut Option<Value>,
) -> CleanupOutcome {
    // 维持原有轮询语义：尚未确认完成时，允许调用方稍后再查。
    match lookup_finished(client, prompt_id, completed_outputs).await {
        Some(CleanupOutcome::AlreadyFinished) => CleanupOutcome::AlreadyFinished,
        _ => CleanupOutcome::Absent,
    }
}

/// 只有合法的历史响应中没有该 ID 才返回 None。查询失败不能当作已移出队列。
async fn lookup_finished(
    client: &ComfyUiClient,
    prompt_id: &str,
    completed_outputs: &mut Option<Value>,
) -> Option<CleanupOutcome> {
    let Ok(Value::Object(mut history)) = client.history(prompt_id).await else {
        return Some(CleanupOutcome::Unknown);
    };
    let entry = history.get_mut(prompt_id)?;
    if !history_finished(entry) {
        return Some(CleanupOutcome::Unknown);
    }
    *completed_outputs = entry.get_mut("outputs").map(Value::take);
    Some(CleanupOutcome::AlreadyFinished)
}

/// `/queue` 条目是 `[number, prompt_id, prompt, extra_data, outputs_to_execute]`。
fn queue_prompt_id(entry: &Value) -> Option<&str> {
    entry.get(1).and_then(Value::as_str)
}

fn queue_client_id(entry: &Value) -> Option<&str> {
    entry
        .get(3)
        .and_then(|extra| extra.get("client_id"))
        .and_then(Value::as_str)
}

/// 只有两组队列均有效且没有匹配任务时，才能把这一次轮询计入丢失次数。
fn queue_confirms_absence(queue: &Value, prompt_id: &str, client_id: &str) -> bool {
    ["queue_running", "queue_pending"].iter().all(|key| {
        queue.get(*key).and_then(Value::as_array).is_some_and(|items| {
            items.iter().all(|entry| {
                queue_prompt_id(entry).is_some_and(|id| !id.is_empty() && id != prompt_id)
                    && queue_client_id(entry) != Some(client_id)
            })
        })
    })
}

/// 仅核对 Snow 像素稿的模型字段。执行图已剔除停用框并同步角色序号，不再保存第二份文案。
/// None 表示缺少可比证据（例如动态连线），不能把它当作匹配。
fn moss_prompt_matches(inputs: &Value, compiled: &Value) -> Option<bool> {
    const SPAN: &str = "One continuous foreground subject spanning multiple panels; ";
    let parsed;
    let layout = match &inputs["layout"] {
        Value::String(raw) => {
            parsed = serde_json::from_str::<Value>(raw).ok()?;
            &parsed
        }
        value => value,
    };
    // 文档只有同时提供宽高时才接管画布；不能拿首个 latent 的尺寸代替本节点。
    let size = |v: &Value| v["width"].as_i64().zip(v["height"].as_i64());
    let (w, h) = size(layout).or_else(|| size(inputs))?;
    let prompt = inputs.get("prompt").map_or(Some(""), Value::as_str)?;
    let caption = [
        Some(prompt),
        layout["caption"].as_str(),
        layout["summary"]["caption"].as_str(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .find(|s| !s.is_empty())
    .unwrap_or("");
    if compiled["bbox_coord_space"].as_str()? != "abs_centralized"
        || compiled["bbox_format"].as_str()? != "yxyx"
        || compiled["summary"]["caption"].as_str()? != caption
    {
        return Some(false);
    }
    let spec = inputs
        .get("character_boxes")
        .map_or(Some(""), Value::as_str)?;
    let characters: Vec<_> = workflow::moss_character_tokens(spec)
        .filter_map(|s| s.parse::<usize>().ok())
        .collect();
    let items = layout["items"].as_array()?;
    let actual = compiled["items"].as_array()?;
    if actual.len() != items.len() {
        return Some(false);
    }
    for (i, (item, got)) in items.iter().zip(actual).enumerate() {
        let label = match item["label"].as_str().unwrap_or("object") {
            "object" if characters.contains(&(i + 1)) => "character",
            other => other,
        };
        let caption = item["caption"].as_str()?.trim();
        let mut actual_caption = got["caption"].as_str()?;
        if item["span"] == true && !caption.to_ascii_lowercase().contains("spanning") {
            let Some(tail) = actual_caption.strip_prefix(SPAN) else {
                return Some(false);
            };
            actual_caption = tail;
        }
        // 文字原文保留空格和换行。坐标从左上 xyxy 换成居中 yxyx，不替节点猜测裁切结果。
        let b = &item["box"];
        let bbox = [
            b[1].as_i64()?.checked_sub(h / 2)?,
            b[0].as_i64()?.checked_sub(w / 2)?,
            b[3].as_i64()?.checked_sub(h / 2)?,
            b[2].as_i64()?.checked_sub(w / 2)?,
        ];
        if got["label"].as_str()? != label
            || actual_caption != caption
            || (label == "text" && got["text"].as_str()? != item["text"].as_str()?)
            || (label != "text" && got.get("text").is_some())
            || got.get("bbox")? != &json!(bbox)
        {
            return Some(false);
        }
    }
    Some(true)
}

/// ComfyUI 会合并多次执行的列表；不能用第一条正确的结果为其余结果背书。
fn single_moss_value(values: &Value) -> Option<&Value> {
    match values.as_array()?.as_slice() {
        [one] => Some(one),
        _ => None,
    }
}

/// 只消费已请求布局的节点回执，不回显插件的任意文本、路径或原始提示词。
fn layout_notes(expected: &[(String, usize)], graph: &Value, outputs: &Value) -> Vec<String> {
    use sha2::{Digest, Sha256};
    let mut notes = Vec::new();
    for (id, requested) in expected {
        let board = &outputs[id];
        let ok = single_moss_value(&board["moss_ok"]).and_then(Value::as_bool);
        let warnings = board["moss_warnings"].as_array().map_or(0, Vec::len);
        let raw = single_moss_value(&board["moss_prompt"]).and_then(Value::as_str);
        let compiled = raw.and_then(|text| serde_json::from_str::<Value>(text).ok());
        let prefix = if id.bytes().all(|b| b.is_ascii_digit()) {
            format!("MOSS layout node {id}")
        } else {
            "MOSS layout node".to_string()
        };
        if ok == Some(false) {
            notes.push(format!("{prefix}: layout was not applied (moss_ok=false)"));
        } else if let Some(value) = compiled.as_ref().filter(|v| v["items"].is_array()) {
            let count = value["items"].as_array().unwrap().len();
            if count != *requested {
                notes.push(format!(
                    "{prefix}: compiled {count} of {requested} requested boxes"
                ));
            } else if ok.is_none() {
                notes.push(format!("{prefix}: layout status is unconfirmed"));
            } else {
                match moss_prompt_matches(&graph[id]["inputs"], value) {
                    Some(true) => {}
                    Some(false) => notes.push(format!(
                        "{prefix}: compiled layout differs from the submitted layout"
                    )),
                    None => notes.push(format!(
                        "{prefix}: could not verify compiled layout content"
                    )),
                }
            }
        } else {
            notes.push(format!(
                "{prefix}: could not verify {requested} requested boxes"
            ));
        }
        // 旧插件没有这两项。新回执只增加一致性检查，绝不能替代上面对实际内容的核对。
        if let Some(source) = board.get("moss_source") {
            if single_moss_value(source).and_then(Value::as_str) != Some("layout") {
                notes.push(format!(
                    "{prefix}: layout source is unexpected or unconfirmed"
                ));
            }
        }
        if let (Some(digest), Some(text)) = (board.get("moss_digest"), raw) {
            let actual = format!("{:x}", Sha256::digest(text.as_bytes()));
            if !single_moss_value(digest)
                .and_then(Value::as_str)
                .is_some_and(|s| s.eq_ignore_ascii_case(&actual))
            {
                notes.push(format!("{prefix}: could not verify compiled layout digest"));
            }
        }
        if warnings > 0 {
            notes.push(format!(
                "{prefix}: {warnings} layout warning(s); check the composition"
            ));
        }
    }
    notes
}

/// 轮询 `GET /history/{prompt_id}` 直到任务完成，返回节点产物及引擎失败标记。
async fn wait_comfyui_history(
    client: &ComfyUiClient,
    prompt_id: &str,
    client_id: &str,
    timeout_secs: Option<u64>,
    cancel_token: Option<&CancellationToken>,
    runtime_token: Option<&CancellationToken>,
    mut monitor: progress::Monitor<'_>,
) -> napi::Result<(Value, bool)> {
    let total = Duration::from_secs(
        timeout_secs
            .unwrap_or(REQUEST_TIMEOUT_SECS)
            .max(MIN_WAIT_SECS),
    );
    // 统一覆盖 history、queue 和间隔等待，进度事件不能延长超时或阻塞取消。
    tokio::select! {
        biased;
        _ = wait_cancel(cancel_token, runtime_token) => Err(generic_error(format!(
            "ComfyUI generation cancelled by user (prompt_id={prompt_id})"
        ))),
        _ = tokio::time::sleep(total) => Err(generic_error(format!(
            "ComfyUI generation timed out after {}s (prompt_id={prompt_id}). Check the ComfyUI queue or increase the image generation timeout.", total.as_secs()
        ))),
        result = poll_history(client, prompt_id, client_id, &mut monitor) => result,
    }
}

async fn poll_history(
    client: &ComfyUiClient,
    prompt_id: &str,
    client_id: &str,
    monitor: &mut progress::Monitor<'_>,
) -> napi::Result<(Value, bool)> {
    // ComfyUI 重启/重载期间 /history 会短暂不可用，但任务可能还在队列里。
    let mut history_failures = 0usize;
    // 连续多次「history 没有 + 队列也没有」才判定任务丢失，避免提交瞬间的竞态。
    let mut absent_streak = 0usize;

    loop {
        let mut body = match monitor.observe(client.history(prompt_id)).await {
            Ok(body) => {
                history_failures = 0;
                body
            }
            Err(error) => {
                absent_streak = 0;
                history_failures += 1;
                if history_failures >= 3 {
                    return Err(error);
                }
                monitor.observe(tokio::time::sleep(POLL_INTERVAL)).await;
                continue;
            }
        };
        // 完成后的 entry 形如 {outputs: {...}, status: {status_str: "success", completed: true}}；
        // 未完成时 /history 里根本看不到该 prompt_id。
        if let Some(entry) = body.get_mut(prompt_id) {
            let failed = workflow::entry_error(entry).is_some();
            if failed || history_finished(entry) {
                return Ok((entry.get_mut("outputs").map(Value::take).unwrap_or_default(), failed));
            }
        }

        // 既不在 history、又不在队列：引擎重启或队列被清空后任务已经不存在。
        // 继续等只会等到超时（几分钟），不如立刻给出可操作的结论。
        let snapshot = monitor.observe(client.queue()).await;
        monitor.queue(snapshot.as_ref().ok());
        if body.is_object()
            && body.get(prompt_id).is_none()
            && snapshot.is_ok_and(|queue| queue_confirms_absence(&queue, prompt_id, client_id))
        {
            absent_streak += 1;
            if absent_streak >= 3 {
                return Err(generic_error(format!(
                    "ComfyUI lost the task (prompt_id={prompt_id}): it is neither queued nor finished. \
                     The engine was probably restarted or its queue was cleared; resubmit the request."
                )));
            }
        } else {
            absent_streak = 0;
        }

        monitor.observe(tokio::time::sleep(POLL_INTERVAL)).await;
    }
}

#[cfg(test)]
#[path = "comfy_http_cases.rs"]
mod http_cases;

#[cfg(test)]
mod tests {
    use super::*;

    /// 工作流没有尺寸输入（图编辑跟随参考图、放大类）时不该产生任何告警：
    /// 尺寸本来就不归它管，逐语义各报一条只会在每次出图时刷噪音。
    #[test]
    fn size_warnings_are_silent_when_workflow_has_no_size_slots() {
        let empty: HashMap<String, Vec<String>> = HashMap::new();
        assert!(size_warning_messages(&empty, 1024, 1024).is_empty());

        let disabled: HashMap<String, Vec<String>> = [
            ("width".to_string(), Vec::new()),
            ("height".to_string(), Vec::new()),
        ]
        .into_iter()
        .collect();
        assert!(size_warning_messages(&disabled, 1024, 1024).is_empty());
    }

    #[test]
    fn size_warnings_mention_only_the_missing_semantic() {
        let map: HashMap<String, Vec<String>> =
            [("width".to_string(), vec!["6.width".to_string()])]
                .into_iter()
                .collect();
        let messages = size_warning_messages(&map, 1328, 1328);
        assert_eq!(messages.len(), 1, "{messages:?}");
        assert!(
            messages[0].contains("`height` has no target"),
            "{messages:?}"
        );
    }

    /// 取消不能把缺少 history 或队列记录解释为已完成。
    #[test]
    fn cleanup_codes_require_finish_evidence() {
        for outcome in [
            CleanupOutcome::Unknown,
            CleanupOutcome::Absent,
            CleanupOutcome::Failed,
        ] {
            assert_eq!(outcome.code(), "unknown");
        }
        assert_eq!(RunReceipt::default().cleanup.code(), "notSubmitted");
        assert_eq!(CleanupOutcome::LeftRunning.code(), "engineStillRunning");
        assert_eq!(CleanupOutcome::Interrupted.code(), "interrupted");
        assert_eq!(CleanupOutcome::RemovedFromQueue.code(), "removedFromQueue");
        assert_eq!(CleanupOutcome::AlreadyFinished.code(), "alreadyFinished");
        for entry in [
            json!({}),
            json!({"outputs":{}}),
            json!({"status":{"completed":false}}),
            json!({"status":{"status_str":"error"}}),
        ] {
            assert!(!history_finished(&entry));
        }
        assert!(history_finished(
            &json!({"status":{"completed":true,"status_str":"success"}})
        ));
    }

    #[test]
    fn artifacts_only_project_output_identity_and_mime() {
        let mut receipt = RunReceipt::default();
        let output = |node, preview| {
            workflow::OutputImage::decode(b"\x89PNG\r\n\x1a\n", node, preview)
                .unwrap()
                .0
        };
        receipt
            .requests
            .push(json!({"requestIndex":0,"promptId":"p1"}));
        receipt.record_output(0, &output("8", true));
        receipt.record_output(1, &output("9", false));
        receipt.request_index = 2;
        receipt
            .requests
            .push(json!({"requestIndex":2,"promptId":"p3"}));
        receipt.record_output(0, &output("private/name", false));
        assert_eq!(receipt.artifacts[0]["role"], "preview");
        assert_eq!(
            receipt.artifacts[1],
            json!({"promptId":"p1","nodeId":"9","requestIndex":0,
            "outputIndex":1,"contentIndex":1,"mimeType":"image/png","kind":"image","role":"final"})
        );
        assert_eq!(receipt.artifacts[2]["promptId"], "p3");
        assert_eq!(receipt.artifacts[2]["contentIndex"], 2);
        assert_eq!(receipt.artifacts[2]["requestIndex"], 2);
        assert_eq!(receipt.artifacts[2]["outputIndex"], 0);
        assert!(!json!(receipt.artifacts).to_string().contains("private"));
    }

    #[test]
    fn queue_tracking_detects_running_and_pending_by_prompt_or_client() {
        let queue = json!({
            "queue_running": [[1, "p-1", {}, { "client_id": "c-1" }, []]],
            "queue_pending": [[2, "p-2", {}, { "client_id": "c-2" }, []]]
        });
        assert!(!queue_confirms_absence(&queue, "p-1", "other"));
        assert!(!queue_confirms_absence(&queue, "unknown", "c-2"));
        assert!(queue_confirms_absence(&queue, "p-9", "c-9"));
    }

    #[test]
    fn invalid_queue_cannot_confirm_task_loss() {
        for queue in [
            json!({"queue_pending": []}),
            json!({"queue_pending": null, "queue_running": []}),
            json!({"queue_pending": [], "queue_running": [[]]}),
        ] {
            assert!(!queue_confirms_absence(&queue, "p-1", "c-1"));
        }
    }

    /// 提交图里读不到的值不能标成「生效」：params 里请求了也不行。
    #[test]
    fn applied_params_only_reports_values_present_in_submitted_graph() {
        let graph = json!({
            "3": { "class_type": "KSampler", "inputs": { "seed": 11, "steps": 24 } }
        });
        let map: HashMap<String, Vec<String>> = [
            ("steps".to_string(), vec!["3.steps".to_string()]),
            ("denoise".to_string(), vec!["5.strength".to_string()]),
        ]
        .into_iter()
        .collect();
        let extra = json!({ "steps": 24, "denoise": 0.4 });
        let (applied, diff) = applied_workflow_params(&graph, &map, extra.as_object(), &[], &[]);
        assert_eq!(applied.len(), 1, "只有真正写进图的 steps 能标成生效");
        assert_eq!(applied[0]["name"], json!("steps"));
        assert_eq!(applied[0]["value"], json!(24));
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0]["name"], json!("denoise"));
        assert_eq!(diff[0]["effective"], json!(null));
    }

    /// 结构化参数被解析器规范化后，仍必须算「生效」。
    ///
    /// 真机回归：`moss-image-layout-merge` 传 `layout.width=1024`，解析器把它
    /// 对齐到请求尺寸 1536 后写入。旧逻辑逐字节比较 → 判「没写进去」→
    /// `paramDiff` 报 `effective: null`，Agent 会以为 `layout` 不可传。
    #[test]
    fn adjusted_structured_param_is_still_applied_not_a_diff() {
        // 提交图里 layout 的 width 已被规范化成 1536。
        let submitted = r#"{"height":1024,"items":[{"box":[100,100,700,900],"caption":"a boat","label":"object"}],"width":1536}"#;
        let graph = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": { "layout": submitted } }
        });
        let map: HashMap<String, Vec<String>> =
            [("layout".to_string(), vec!["20.layout".to_string()])]
                .into_iter()
                .collect();
        // 请求原值 width=1024。
        let extra = json!({
            "layout": {
                "width": 1024,
                "height": 1024,
                "items": [{ "box": [100, 100, 700, 900], "caption": "a boat", "label": "object" }]
            }
        });
        let (applied, diff) = applied_workflow_params(&graph, &map, extra.as_object(), &[], &[]);

        assert!(
            diff.is_empty(),
            "a normalized structured param must not be reported as missing: {diff:?}"
        );
        assert_eq!(applied.len(), 1, "layout must be reported as applied");
        assert_eq!(applied[0]["name"], json!("layout"));
        // 如实回报**提交值**（被规范化后的），而不是请求值。
        let reported = applied[0]["value"].as_str().expect("serialized value");
        assert!(
            reported.contains("\"width\":1536"),
            "the reported value must be what was submitted: {reported}"
        );
        assert_eq!(
            applied[0]["adjusted"],
            json!("written, but the resolver adjusted the submitted value")
        );
        // requested 保留原始请求，便于对照。
        let requested = applied[0]["requested"].to_string();
        assert!(
            requested.contains("1024"),
            "the original request must be kept for comparison: {requested}"
        );
    }

    /// 语义等价时不打 `adjusted` 标记：只对齐无关键序/类型不该被当成「被改动」。
    #[test]
    fn equivalent_structured_param_is_reported_plainly() {
        // 键序不同、数值同为 1024 —— 语义一致。
        let submitted = r#"{"width":1024,"height":1024}"#;
        let graph = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": { "layout": submitted } }
        });
        let map: HashMap<String, Vec<String>> =
            [("layout".to_string(), vec!["20.layout".to_string()])]
                .into_iter()
                .collect();
        let extra = json!({ "layout": { "height": 1024, "width": 1024 } });
        let (applied, diff) = applied_workflow_params(&graph, &map, extra.as_object(), &[], &[]);

        assert!(diff.is_empty());
        assert_eq!(applied.len(), 1);
        assert!(
            applied[0].get("adjusted").is_none(),
            "a semantically equal value must not be flagged as adjusted: {:?}",
            applied[0]
        );
    }

    /// 顶层参数抢占同一目标时，params 的请求值必须进 diff，不能算生效。
    #[test]
    fn applied_params_flags_top_level_precedence() {
        let graph = json!({
            "3": { "class_type": "KSampler", "inputs": { "steps": 20 } }
        });
        let map: HashMap<String, Vec<String>> =
            [("steps".to_string(), vec!["3.steps".to_string()])]
                .into_iter()
                .collect();
        let extra = json!({ "steps": 24 });
        let (applied, diff) = applied_workflow_params(
            &graph,
            &map,
            extra.as_object(),
            &["3.inputs.steps".to_string()],
            &[],
        );
        assert!(applied.is_empty());
        assert_eq!(diff.len(), 1);
        assert_eq!(
            diff[0]["reason"],
            json!("the top-level parameter took precedence")
        );
    }

    /// 显式值三种形态：无映射、映射存在但被连线接管、真正写入。
    #[test]
    fn explicit_write_requires_an_actual_write() {
        let no_target: HashMap<String, Vec<String>> = HashMap::new();
        let no_target_error = ensure_explicit_write_applied(
            &no_target,
            &[],
            "negative",
            "`negativePrompt`",
            "add mapping",
            "remap",
        )
        .expect_err("缺少映射时必须拒绝");
        assert!(no_target_error.contains("no writable `negative` target"));

        let closed: HashMap<String, Vec<String>> =
            [("negative".to_string(), Vec::new())].into_iter().collect();
        let closed_error = ensure_explicit_write_applied(
            &closed,
            &[],
            "negative",
            "`negativePrompt`",
            "add mapping",
            "remap",
        )
        .expect_err("paramMap 显式关闭时必须拒绝");
        assert!(closed_error.contains("no writable `negative` target"));

        // 映射存在但目标被连线接管：injected 里没有该目标。
        let mapped: HashMap<String, Vec<String>> =
            [("negative".to_string(), vec!["3.negative".to_string()])]
                .into_iter()
                .collect();
        let wired_error = ensure_explicit_write_applied(
            &mapped,
            &[],
            "negative",
            "`negativePrompt`",
            "add mapping",
            "remap",
        )
        .expect_err("连线目标必须拒绝");
        assert!(wired_error.contains("3.inputs.negative"));
        assert!(wired_error.contains("keeps its wiring"));

        // 真正写进图：放行。
        ensure_explicit_write_applied(
            &mapped,
            &["3.inputs.negative".to_string()],
            "negative",
            "`negativePrompt`",
            "add mapping",
            "remap",
        )
        .expect("写入成功时必须放行");
    }

    use std::collections::BTreeMap;

    /// 大多数顶层校验用例不依赖推导映射；需要同目标交集时传入真实 derived。
    fn no_derived() -> BTreeMap<String, Vec<String>> {
        BTreeMap::new()
    }

    /// 生效参数摘要必须从**注入后的图**读回：显式覆盖写进去的值要反映，
    /// 模板保留的负向词也要如实出现——不能只回显请求参数（隐式 seed、
    /// 被锁定的尺寸在请求里根本不存在）。
    #[test]
    fn effective_params_reads_back_the_injected_graph() {
        // 标准 KSampler 结构：positive / negative 连线让自动推导能识别语义。
        let mut graph = json!({
            "3": { "class_type": "KSampler", "inputs": {
                "seed": 1, "steps": 20, "cfg": 8.0,
                "positive": ["6", 0], "negative": ["7", 0], "latent_image": ["5", 0]
            } },
            "5": { "class_type": "EmptyLatentImage", "inputs": { "width": 1024, "height": 1536 } },
            "6": { "class_type": "CLIPTextEncode", "inputs": { "text": "template positive" } },
            "7": { "class_type": "CLIPTextEncode", "inputs": { "text": "template negative" } }
        });
        // 模拟注入：prompt 被覆盖，seed / 尺寸 / 负向词保持模板值。
        graph["6"]["inputs"]["text"] = json!("a race queen");
        let mut map = HashMap::new();
        map.insert("prompt".to_string(), vec!["6.text".to_string()]);
        let derived = crate::comfyui::convert::semantic_param_map(&graph);
        let summary = effective_params(&graph, &map, &derived);
        // 显式映射：读回注入后的新值。
        assert_eq!(summary["prompt"], json!("a race queen"));
        // 自动推导回退：读回模板保留的负向词与采样参数。
        assert_eq!(summary["negative"], json!("template negative"));
        assert_eq!(summary["seed"], json!(1));
        assert_eq!(summary["width"], json!(1024));
        assert_eq!(summary["height"], json!(1536));
    }

    /// P2：锁定语义被移出写入映射后，摘要必须按**读取映射**取目标节点。
    /// 反例：原映射把 seed 重映射到 `4.seed`（锁定），写入映射删掉该语义后
    /// 自动推导指向 `3.seed`，摘要会报错节点（99 被报成 11）。
    #[test]
    fn effective_params_keeps_explicit_remap_for_locked_semantics() {
        let graph = json!({
            "3": { "class_type": "KSampler", "inputs": { "seed": 11 } },
            "4": { "class_type": "KSampler", "inputs": { "seed": 99 } }
        });
        let mut read_map = HashMap::new();
        read_map.insert("seed".to_string(), vec!["4.seed".to_string()]);
        let derived = crate::comfyui::convert::semantic_param_map(&graph);
        let summary = effective_params(&graph, &read_map, &derived);
        assert_eq!(summary["seed"], json!(99));
    }

    /// P3：超出 JS 安全整数的 seed 用十进制字符串返回，避免前端丢位。
    #[test]
    fn effective_params_stringifies_unsafe_seed() {
        let graph = json!({
            "3": { "class_type": "KSampler", "inputs": { "seed": 9_007_199_254_740_993u64 } }
        });
        let mut map = HashMap::new();
        map.insert("seed".to_string(), vec!["3.seed".to_string()]);
        let derived = crate::comfyui::convert::semantic_param_map(&graph);
        let summary = effective_params(&graph, &map, &derived);
        assert_eq!(summary["seed"], json!("9007199254740993"));
    }

    fn template() -> Value {
        json!({
            "3": { "class_type": "KSampler", "inputs": {
                "seed": 1, "steps": 20, "cfg": 8.0, "sampler_name": "euler",
                "positive": ["6", 0], "negative": ["7", 0], "latent_image": ["5", 0]
            } },
            "5": { "class_type": "EmptyLatentImage", "inputs": {
                "width": 512, "height": 512, "batch_size": 1
            } },
            "6": { "class_type": "CLIPTextEncode", "inputs": { "text": "old", "clip": ["1", 0] } },
            "7": { "class_type": "CLIPTextEncode", "inputs": { "text": "old-neg", "clip": ["1", 0] } },
            "9": { "class_type": "SaveImage", "inputs": {
                "filename_prefix": "snow", "images": ["8", 0]
            } }
        })
    }

    fn object_info() -> Value {
        json!({
            "KSampler": { "input": { "required": {
                "seed": ["INT", { "default": 0, "min": 0, "max": 18446744073709551615u64 }],
                "steps": ["INT", { "default": 20, "min": 1, "max": 10000 }],
                "cfg": ["FLOAT", { "default": 8.0, "min": 0.0, "max": 100.0 }],
                "sampler_name": [["euler", "dpmpp_2m"]]
            } } },
            "EmptyLatentImage": { "input": { "required": {
                "width": ["INT", { "default": 512, "min": 16, "max": 8192, "step": 8 }],
                "height": ["INT", { "default": 512, "min": 16, "max": 8192, "step": 8 }],
                "batch_size": ["INT", { "default": 1, "min": 1, "max": 64 }]
            } } },
            "CLIPTextEncode": { "input": { "required": { "text": ["STRING", {}] } } },
            "SaveImage": { "input": { "required": { "filename_prefix": ["STRING", {}] } } }
        })
    }

    fn derived() -> BTreeMap<String, Vec<String>> {
        BTreeMap::from([
            ("prompt".to_string(), vec!["6.text".to_string()]),
            ("negative".to_string(), vec!["7.text".to_string()]),
            ("seed".to_string(), vec!["3.seed".to_string()]),
            ("width".to_string(), vec!["5.width".to_string()]),
            ("height".to_string(), vec!["5.height".to_string()]),
            ("steps".to_string(), vec!["3.steps".to_string()]),
            ("cfg".to_string(), vec!["3.cfg".to_string()]),
        ])
    }

    fn param_map(overrides: &[(&str, Vec<String>)]) -> HashMap<String, Vec<String>> {
        let mut map: HashMap<String, Vec<String>> = derived().into_iter().collect();
        for (name, paths) in overrides {
            map.insert((*name).to_string(), paths.clone());
        }
        map
    }

    pub(super) fn policy(value: Value) -> ControlPolicy {
        ControlPolicy::from_json(Some(&value)).expect("valid policy")
    }

    fn write_error(
        key: &str,
        value: Value,
        map: &HashMap<String, Vec<String>>,
        policy: &ControlPolicy,
    ) -> String {
        let derived = derived();
        let locked = locked_targets(policy, map, &derived);
        check_param_write(
            key,
            &value,
            map,
            &derived,
            &locked,
            Some(&object_info()),
            &template(),
            policy,
        )
        .expect_err("write must be rejected")
    }

    /// R2：未进入语义映射的 raw 输入（sampler_name / batch_size /
    /// filename_prefix）不能靠点号键直写。
    #[test]
    fn rejects_unknown_dotted_raw_targets() {
        let map = param_map(&[]);
        let policy = ControlPolicy::default();
        for (key, value) in [
            ("3.sampler_name", json!("euler")),
            ("5.batch_size", json!(2)),
            ("9.filename_prefix", json!("hack")),
        ] {
            let error = write_error(key, value, &map, &policy);
            assert!(
                error.contains("not mapped to a semantic input"),
                "{key}: {error}"
            );
        }
    }

    /// R2：显式关闭 negative 后，另建 advanced 别名指向同一目标也必须拒绝。
    #[test]
    fn rejects_alias_writes_to_locked_target() {
        let map = param_map(&[
            ("negative", Vec::new()),
            ("myneg", vec!["7.text".to_string()]),
        ]);
        let policy = policy(json!({ "negative": { "exposure": "locked" } }));
        let error = write_error("myneg", json!("alias"), &map, &policy);
        assert!(error.contains("which is locked"), "{error}");
        // 点号键同样不能改写被锁目标（`7.text` 反查到 negative）。
        let error = write_error("7.inputs.text", json!("alias"), &map, &policy);
        assert!(error.contains("which is locked"), "{error}");
        // 显式关闭的语义名本身也不能写。
        let error = write_error("negative", json!("blurry"), &map, &policy);
        assert!(error.contains("disabled by paramMap"), "{error}");
    }

    /// R3：字符串 / 布尔不能写进数字语义，数字不能写进字符串语义。
    #[test]
    fn rejects_scalar_type_mismatches_from_review_examples() {
        let map = param_map(&[("sampler_name", vec!["3.sampler_name".to_string()])]);
        let steps_policy = policy(json!({ "steps": { "min": 1, "max": 50 } }));
        for value in [json!("99999"), json!(false)] {
            let error = write_error("steps", value.clone(), &map, &steps_policy);
            assert!(error.contains("must be an integer"), "{value}: {error}");
        }
        // 点号键走同一套策略校验。
        let error = write_error("3.steps", json!("99999"), &map, &steps_policy);
        assert!(error.contains("must be an integer"), "{error}");

        let sampler_policy = policy(json!({
            "sampler_name": { "exposure": "advanced", "options": ["euler", "dpmpp_2m"] }
        }));
        let error = write_error("sampler_name", json!(123), &map, &sampler_policy);
        assert!(error.contains("must be a string"), "{error}");
        let error = write_error("3.sampler_name", json!(123), &map, &sampler_policy);
        assert!(error.contains("must be a string"), "{error}");
    }

    /// R3：策略未声明边界时，节点 `/object_info` 的 min/max/step 仍然生效。
    #[test]
    fn applies_node_technical_bounds() {
        let map = param_map(&[("sampler_name", vec!["3.sampler_name".to_string()])]);
        let default_policy = ControlPolicy::default();
        let error = write_error("steps", json!(10001), &map, &default_policy);
        assert!(error.contains("must be <= 10000"), "{error}");
        let error = write_error("5.width", json!(1023), &map, &default_policy);
        assert!(error.contains("align to step 8"), "{error}");
        // 对齐的尺寸仍须走顶层 size，点号键不能绕过尺寸所有权。
        let derived = derived();
        let locked = locked_targets(&default_policy, &map, &derived);
        assert!(check_param_write(
            "5.width",
            &json!(1024),
            &map,
            &derived,
            &locked,
            Some(&object_info()),
            &template(),
            &default_policy,
        )
        .is_err());
    }

    /// 已映射语义与合法点号键正常放行（不能把拒绝做成无差别伤害）。
    #[test]
    fn accepts_mapped_semantic_and_known_dotted_targets() {
        let map = param_map(&[("sampler_name", vec!["3.sampler_name".to_string()])]);
        let policy = policy(json!({
            "steps": { "min": 1, "max": 50 },
            "sampler_name": { "exposure": "advanced" }
        }));
        let derived = derived();
        let locked = locked_targets(&policy, &map, &derived);
        for (key, value) in [
            ("prompt", json!("cat")),
            ("steps", json!(30)),
            ("3.steps", json!(30)),
            ("sampler_name", json!("euler")),
            ("6.text", json!("dog")),
            ("3.cfg", json!(6.0)),
        ] {
            assert!(
                check_param_write(
                    key,
                    &value,
                    &map,
                    &derived,
                    &locked,
                    Some(&object_info()),
                    &template(),
                    &policy,
                )
                .is_ok(),
                "{key} should be accepted"
            );
        }
        // 图上不存在、object_info 也没声明的可选输入仍然拒绝（拼写保护）。
        assert!(check_param_write(
            "20.strict",
            &json!(true),
            &map,
            &derived,
            &locked,
            Some(&object_info()),
            &template(),
            &policy,
        )
        .is_err());
    }

    /// P1：同一目标上的多个语义约束必须取交集，别名不能放宽原语义的 max。
    #[test]
    fn enforces_intersection_of_alias_constraints_on_same_target() {
        let map = param_map(&[("fast_steps", vec!["3.steps".to_string()])]);
        let policy = policy(json!({
            "steps": { "min": 1, "max": 30 },
            "fast_steps": { "exposure": "advanced", "min": 1, "max": 100 }
        }));
        // 别名自己的 max=100 允许 80，但同目标的 steps.max=30 必须生效。
        let error = write_error("fast_steps", json!(80), &map, &policy);
        assert!(error.contains("<= 30"), "{error}");
        // 点号键走同一目标集合，不能只查 find() 命中的那个语义。
        let error = write_error("3.steps", json!(80), &map, &policy);
        assert!(error.contains("<= 30"), "{error}");
        // 交集内的值仍然放行。
        let derived = derived();
        let locked = locked_targets(&policy, &map, &derived);
        assert!(check_param_write(
            "fast_steps",
            &json!(20),
            &map,
            &derived,
            &locked,
            Some(&object_info()),
            &template(),
            &policy,
        )
        .is_ok());
    }

    /// 顶层 `seed` 与 `params.seed` 共用同一套策略范围：换个入口不能绕过
    /// `agentControls.seed.max`。隐式 seed（随机/模板值）不受范围约束。
    #[test]
    fn rejects_top_level_seed_outside_agent_controls() {
        let policy = ControlPolicy::from_json(Some(&json!({ "seed": { "max": 10 } }))).unwrap();
        let mut map = HashMap::new();
        map.insert("seed".to_string(), vec!["3.seed".to_string()]);
        let locked = std::collections::HashSet::new();
        let graph = template();
        let writes = [("seed", json!(100), true)];
        let error = validate_top_level_writes(
            &writes,
            &policy,
            &map,
            &no_derived(),
            &locked,
            Some(&object_info()),
            &graph,
        )
        .expect_err("explicit seed above agentControls.max must be rejected");
        assert!(error.contains("seed"), "{error}");

        let writes = [("seed", json!(100), false)];
        assert!(
            validate_top_level_writes(
                &writes,
                &policy,
                &map,
                &no_derived(),
                &locked,
                Some(&object_info()),
                &graph
            )
            .is_ok(),
            "implicit seed must not be rejected by the policy range"
        );
    }

    /// 顶层尺寸同样受策略范围约束。
    #[test]
    fn rejects_top_level_size_outside_agent_controls() {
        let policy = ControlPolicy::from_json(Some(&json!({ "height": { "max": 512 } }))).unwrap();
        let mut map = HashMap::new();
        map.insert("width".to_string(), vec!["5.width".to_string()]);
        map.insert("height".to_string(), vec!["5.height".to_string()]);
        let locked = std::collections::HashSet::new();
        let graph = template();
        let writes = [("width", json!(512), true), ("height", json!(1024), true)];
        let error = validate_top_level_writes(
            &writes,
            &policy,
            &map,
            &no_derived(),
            &locked,
            Some(&object_info()),
            &graph,
        )
        .expect_err("height above agentControls.max must be rejected");
        assert!(error.contains("height"), "{error}");
    }

    /// 顶层写入的目标路径被锁定时同样拒绝（不能靠顶层参数直写锁定语义）。
    #[test]
    fn rejects_top_level_write_to_locked_target() {
        let policy = ControlPolicy::from_json(None).unwrap();
        let mut map = HashMap::new();
        map.insert("seed".to_string(), vec!["3.seed".to_string()]);
        let mut locked = std::collections::HashSet::new();
        locked.insert(workflow::normalize_path("3.seed").to_ascii_lowercase());
        let graph = template();
        let writes = [("seed", json!(7), true)];
        let error = validate_top_level_writes(
            &writes,
            &policy,
            &map,
            &no_derived(),
            &locked,
            Some(&object_info()),
            &graph,
        )
        .expect_err("locked target must be rejected");
        assert!(error.contains("locked"), "{error}");
    }

    /// P1：顶层 seed 也必须满足映射到同一目标的所有别名约束。
    #[test]
    fn rejects_top_level_seed_when_alias_on_same_target_is_stricter() {
        let policy = ControlPolicy::from_json(Some(&json!({
            "seed": { "max": 100 },
            "frozen_seed": { "exposure": "advanced", "max": 10 }
        })))
        .unwrap();
        let mut map = HashMap::new();
        map.insert("seed".to_string(), vec!["3.seed".to_string()]);
        map.insert("frozen_seed".to_string(), vec!["3.seed".to_string()]);
        let mut derived = BTreeMap::new();
        derived.insert("seed".to_string(), vec!["3.seed".to_string()]);
        let locked = std::collections::HashSet::new();
        let graph = template();
        let writes = [("seed", json!(50), true)];
        let error = validate_top_level_writes(
            &writes,
            &policy,
            &map,
            &derived,
            &locked,
            Some(&object_info()),
            &graph,
        )
        .expect_err("stricter alias on the same target must win");
        assert!(error.contains("<= 10"), "{error}");
    }

    /// P1：只有覆盖本次请求全部槽位的 paramMap 才算显式消歧。
    #[test]
    fn requires_full_slot_coverage_for_explicit_image_slots() {
        let mut overrides = HashMap::new();
        overrides.insert("image".to_string(), vec!["1.image".to_string()]);
        assert!(explicit_image_slots_from_overrides(&overrides, 1));
        // 两张图只映射一个槽位：不算消歧。
        assert!(!explicit_image_slots_from_overrides(&overrides, 2));
        overrides.insert("image2".to_string(), vec!["2.image".to_string()]);
        assert!(explicit_image_slots_from_overrides(&overrides, 2));
        // 空数组是显式关闭，不算覆盖。
        overrides.insert("image2".to_string(), Vec::new());
        assert!(!explicit_image_slots_from_overrides(&overrides, 2));
        assert!(!explicit_image_slots_from_overrides(&overrides, 0));
    }

    /// P1：锁集合由原始映射计算，显式重映射目标不能被丢失。
    #[test]
    fn locked_targets_keep_explicit_remaps() {
        let policy =
            ControlPolicy::from_json(Some(&json!({ "seed": { "exposure": "locked" } }))).unwrap();
        let map = param_map(&[("seed", vec!["9.seed".to_string()])]);
        let derived = derived();
        let locked = locked_targets(&policy, &map, &derived);
        assert!(locked.contains("9.inputs.seed"), "{locked:?}");
        assert!(!locked.contains("3.inputs.seed"), "{locked:?}");
    }

    // ---- HTTP 边界：Agent 被告知能改的参数真的改得动，被告知锁定的真的发不出去 ----

    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    /// 隔离夹具：标准 SD 节点，不碰真实 Anima 配置，`cfg` 由测试自己开放/锁定。
    pub(super) fn isolated_template() -> Value {
        json!({
            "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "mock-model.safetensors" } },
            "2": { "class_type": "CLIPTextEncode", "inputs": { "text": "template positive", "clip": ["1", 1] } },
            "3": { "class_type": "CLIPTextEncode", "inputs": { "text": "template negative", "clip": ["1", 1] } },
            "4": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512, "batch_size": 1 } },
            "5": { "class_type": "KSampler", "inputs": {
                "model": ["1", 0], "positive": ["2", 0], "negative": ["3", 0], "latent_image": ["4", 0],
                "seed": 1, "steps": 20, "cfg": 8.0,
                "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0
            } },
            "6": { "class_type": "VAEDecode", "inputs": { "samples": ["5", 0], "vae": ["1", 2] } },
            "7": { "class_type": "SaveImage", "inputs": { "images": ["6", 0], "filename_prefix": "snow" } }
        })
    }

    pub(super) fn isolated_param_map() -> HashMap<String, Vec<String>> {
        [
            ("prompt", "2.text"),
            ("negative", "3.text"),
            ("seed", "5.seed"),
            ("width", "4.width"),
            ("height", "4.height"),
            ("cfg", "5.cfg"),
            ("steps", "5.steps"),
        ]
        .into_iter()
        .map(|(name, path)| (name.to_string(), vec![path.to_string()]))
        .collect()
    }

    /// 假 ComfyUI 的节点声明：够 `validate_graph` 通过，并给 cfg 声明技术边界。
    pub(super) fn isolated_object_info() -> Value {
        json!({
            "CheckpointLoaderSimple": {
                "input": { "required": { "ckpt_name": [["mock-model.safetensors"]] } },
                "output": ["MODEL", "CLIP", "VAE"]
            },
            "CLIPTextEncode": {
                "input": { "required": { "text": ["STRING", {}], "clip": ["CLIP", {}] } },
                "output": ["CONDITIONING"]
            },
            "EmptyLatentImage": {
                "input": { "required": {
                    "width": ["INT", { "default": 512, "min": 16, "max": 8192, "step": 8 }],
                    "height": ["INT", { "default": 512, "min": 16, "max": 8192, "step": 8 }],
                    "batch_size": ["INT", { "default": 1, "min": 1, "max": 64 }]
                } },
                "output": ["LATENT"]
            },
            "KSampler": {
                "input": { "required": {
                    "model": ["MODEL", {}],
                    "positive": ["CONDITIONING", {}],
                    "negative": ["CONDITIONING", {}],
                    "latent_image": ["LATENT", {}],
                    "seed": ["INT", { "default": 0, "min": 0, "max": 18446744073709551615u64 }],
                    "steps": ["INT", { "default": 20, "min": 1, "max": 10000 }],
                    "cfg": ["FLOAT", { "default": 8.0, "min": 0.0, "max": 100.0 }],
                    "sampler_name": [["euler", "dpmpp_2m"]],
                    "scheduler": [["normal", "karras"]],
                    "denoise": ["FLOAT", { "default": 1.0, "min": 0.0, "max": 1.0 }]
                } },
                "output": ["LATENT"]
            },
            "VAEDecode": {
                "input": { "required": { "samples": ["LATENT", {}], "vae": ["VAE", {}] } },
                "output": ["IMAGE"]
            },
            "SaveImage": {
                "input": { "required": { "images": ["IMAGE", {}], "filename_prefix": ["STRING", {}] } },
                "output": []
            }
        })
    }

    /// 读一个完整 HTTP 请求：按 `Content-Length` 把 body 收全，避免只读到半截 JSON。
    fn read_http_request(stream: &mut TcpStream) -> (String, String, String) {
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        let mut header_end: Option<usize> = None;
        while header_end.is_none() {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|window| window == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                    }
                }
                Err(_) => break,
            }
        }
        let Some(header_end) = header_end else {
            return (String::new(), String::new(), String::new());
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let content_length = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.eq_ignore_ascii_case("content-length") {
                    value.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_length {
            match stream.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => break,
            }
        }
        let body = String::from_utf8_lossy(&buf[header_end..]).to_string();
        let mut parts = head.lines().next().unwrap_or("").split_whitespace();
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("/").to_string();
        (method, path, body)
    }

    /// 极简假 ComfyUI：记录每一次 `POST /prompt` 的请求体，足够跑完整提交链路。
    pub(super) struct MockComfy {
        pub(super) base_url: String,
        addr: String,
        posts: Arc<Mutex<Vec<String>>>,
        stop: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl MockComfy {
        pub(super) fn start() -> Self {
            Self::start_with_object_info(isolated_object_info())
        }

        /// 用指定的节点声明起服务：不同工作流需要各自可用的 `object_info`
        /// （预检按 class_type 校验，缺一个就判不可提交）。
        fn start_with_object_info(object_info: Value) -> Self {
            Self::with_outputs(
                object_info,
                json!({"7":{"images":[{"filename":"mock.png","subfolder":"","type":"output"}]}}),
            )
        }

        pub(super) fn with_outputs(object_info: Value, outputs: Value) -> Self {
            Self::scripted(object_info, outputs, |_, _, _| None)
        }

        /// 按请求覆盖队列、history 或失败响应；None 继续使用默认处理。
        pub(super) fn scripted(
            object_info: Value,
            outputs: Value,
            mut reply: impl FnMut(&str, &str, &str) -> Option<(u16, Value)> + Send + 'static,
        ) -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock comfy");
            let addr = listener.local_addr().expect("mock addr").to_string();
            let base_url = format!("http://{addr}");
            let posts = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let posts_for_thread = Arc::clone(&posts);
            let stop_for_thread = Arc::clone(&stop);
            let handle = std::thread::spawn(move || {
                for stream in listener.incoming() {
                    if stop_for_thread.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(mut stream) = stream else { continue };
                    let (method, path, body) = read_http_request(&mut stream);
                    if let Some((status, value)) = reply(&method, &path, &body) {
                        if path == "/prompt" && method == "POST" {
                            posts_for_thread.lock().unwrap().push(body);
                        }
                        let data = value.to_string();
                        let _ = write!(stream, "HTTP/1.1 {status} Mock\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}", data.len());
                        continue;
                    }
                    // 二进制端点单独处理，避免按 JSON 回。
                    if path.starts_with("/view") {
                        let mut png = std::io::Cursor::new(Vec::new());
                        let bytes: &[u8] = if path.contains("spoof.png") {
                            b"....ftypmp42"
                        } else if path.contains("truncated.png") {
                            b"\x89PNG\r\n\x1a\n"
                        } else if path.contains("animated.png") {
                            b"RIFF\x16\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x00"
                        } else {
                            image::DynamicImage::new_rgba8(1, 1)
                                .write_to(&mut png, image::ImageFormat::Png)
                                .unwrap();
                            png.get_ref()
                        };
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            bytes.len()
                        );
                        let _ = stream.write_all(head.as_bytes());
                        let _ = stream.write_all(bytes);
                        let _ = stream.flush();
                        continue;
                    }
                    let response_body = if path.starts_with("/object_info") {
                        object_info.to_string()
                    } else if path == "/prompt" && method == "POST" {
                        posts_for_thread.lock().unwrap().push(body);
                        r#"{"prompt_id":"mock-prompt-1","number":1}"#.to_string()
                    } else if path.starts_with("/history/mock-prompt-1") {
                        json!({"mock-prompt-1":{"outputs":outputs,"status":{"status_str":"success","completed":true}}}).to_string()
                    } else {
                        "{}".to_string()
                    };
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        response_body.len()
                    );
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(response_body.as_bytes());
                    let _ = stream.flush();
                }
            });
            Self {
                base_url,
                addr,
                posts,
                stop,
                handle: Some(handle),
            }
        }

        pub(super) fn prompt_count(&self) -> usize {
            self.posts.lock().unwrap().len()
        }

        /// 最近一次 `POST /prompt` 的请求体，形如 `{ "prompt": <graph>, "client_id": ... }`。
        pub(super) fn last_prompt_body(&self) -> Value {
            self.posts
                .lock()
                .unwrap()
                .last()
                .and_then(|body| serde_json::from_str::<Value>(body).ok())
                .unwrap_or(Value::Null)
        }
    }

    impl Drop for MockComfy {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            // 唤醒阻塞在 accept 上的线程，让 join 能拿到控制权。
            let _ = TcpStream::connect(&self.addr);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    pub(super) fn test_runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
    }

    /// 走真实提交函数（含校验、预检、`POST /prompt`），只把 HTTP 目标换成假服务。
    pub(super) async fn run_isolated_request(
        base_url: &str,
        policy: &ControlPolicy,
        extra: Option<&serde_json::Map<String, Value>>,
    ) -> napi::Result<(Vec<Value>, Vec<String>, ComfyRequestSummary)> {
        let client = ComfyUiClient::new(base_url, Some(10))
            .await
            .expect("client");
        let template = isolated_template();
        let map = isolated_param_map();
        let derived = crate::comfyui::convert::semantic_param_map(&template);
        let locked = locked_targets(policy, &map, &derived);
        let requested = json!({});
        run_comfyui_request(
            &client,
            "mock-client",
            &template,
            &map,
            "agent prompt",
            None,
            512,
            512,
            Some(7),
            &[],
            extra,
            Some(10),
            None,
            None,
            true,
            false,
            policy,
            false,
            None,
            &mut RunReceipt::default(),
            false,
            &locked,
            None,
            false,
            &map,
            &requested,
        )
        .await
    }

    #[test]
    fn explicit_outputs_prune_unselected_branch_before_http_submit() {
        let mock = MockComfy::start();
        let mut template = isolated_template();
        template["8"] = json!({"class_type":"SaveImage","inputs":{"images":["6",0],"filename_prefix":"unselected"}});
        let hash = crate::comfyui::profile::workflow_hash(&template);
        let item: ImageGenModelItem = serde_json::from_value(json!({
            "model":"demo", "id":"stable-id", "taskContract":{
                "operation":"t2i", "outputs":{"nodeIds":["7"]},
                "profile":{"revision":1,"label":"Demo","workflowHash":hash,"ui":{}}
            }
        }))
        .unwrap();
        let args = json!({"workflowHash":hash,"profileRevision":1,"workflowProfileId":"stable-id"});
        let exec =
            profile_runtime::Execution::resolve(&args, Some(&item), &template, [0].into_iter())
                .unwrap();
        let map = isolated_param_map();
        let policy = ControlPolicy::default();
        let locked = locked_targets(
            &policy,
            &map,
            &crate::comfyui::convert::semantic_param_map(&template),
        );
        let mut receipt = RunReceipt::default();
        test_runtime().block_on(async {
            let client = ComfyUiClient::new(&mock.base_url, Some(10)).await.unwrap();
            run_comfyui_request(
                &client,
                "mock-profile",
                &template,
                &map,
                "new prompt",
                None,
                512,
                512,
                None,
                &[],
                None,
                Some(10),
                None,
                None,
                true,
                false,
                &policy,
                false,
                Some(&exec),
                &mut receipt,
                false,
                &locked,
                None,
                false,
                &map,
                &args,
            )
            .await
            .unwrap();
        });
        assert_eq!(mock.prompt_count(), 1);
        let body = mock.last_prompt_body();
        let graph = &body["prompt"];
        assert!(graph.get("8").is_none());
        assert_eq!(graph["7"]["inputs"]["images"], json!(["6", 0]));
        assert_eq!(graph["5"]["inputs"]["seed"], 1);
        assert_eq!(receipt.prompt_ids, ["mock-prompt-1"]);
    }

    /// 省略 `size` 的完整闭环：模型默认尺寸 → 解析 → 提交图两个尺寸落点。
    ///
    /// 集成测试里直接把 `1536x1024` 喂给 `prepare_graph`，只证明了准备层。
    /// 这条从**模型项 `defaultSize`** 出发，按 `generate_comfyui` 同一套规则
    /// （`resolve_comfy_size`：模型项 > 渠道）解析出尺寸，再走真实提交路径，
    /// 断言 `/prompt` 请求体里布局板与 latent 的四个尺寸字段全部一致。
    #[test]
    fn omitting_size_uses_the_model_default_in_the_posted_graph() {
        let mock = MockComfy::start_with_object_info(moss_merge_object_info());
        let policy = ControlPolicy::default();
        let template = moss_merge_isolated_template();
        let map = moss_merge_isolated_param_map();

        // 与 options::resolve_options 一致：清洗模型默认值，而非清洗空请求。
        let configured_default = Some("1536x1024");
        let resolved = crate::servers::imagegen::sanitize_size(configured_default, "", "");
        let (width, height, sync_size, _warnings) = crate::comfyui::workflow::resolve_comfy_size(
            None,
            configured_default,
            resolved.as_deref(),
            template_size(&template, &map),
            "none declared",
        )
        .expect("the model default must resolve to a usable size");
        assert_eq!(
            (width, height),
            (1536, 1024),
            "omitting size must resolve to the model default, not the template"
        );
        assert!(sync_size);

        // --- 2) 走真实提交路径 ---
        test_runtime()
            .block_on(run_moss_merge_request(
                &mock.base_url,
                &template,
                &map,
                &policy,
                width,
                height,
                sync_size,
            ))
            .expect("the request must submit");

        assert_eq!(mock.prompt_count(), 1, "exactly one POST /prompt");
        let body = mock.last_prompt_body();
        let posted = &body["prompt"];

        // 布局板（20）与 latent（6）必须都是模型默认尺寸。
        assert_eq!(
            posted["20"]["inputs"]["width"],
            json!(1536),
            "layout board width must follow the model default; body: {body}"
        );
        assert_eq!(
            posted["20"]["inputs"]["height"],
            json!(1024),
            "layout board height must follow the model default; body: {body}"
        );
        assert_eq!(
            posted["6"]["inputs"]["width"],
            json!(1536),
            "latent width must follow the model default; body: {body}"
        );
        assert_eq!(
            posted["6"]["inputs"]["height"],
            json!(1024),
            "latent height must follow the model default; body: {body}"
        );
    }

    /// 闭环对照：请求里显式给 size 时，提交图用的是请求值而不是模型默认。
    #[test]
    fn an_explicit_size_overrides_the_model_default_in_the_posted_graph() {
        let mock = MockComfy::start_with_object_info(moss_merge_object_info());
        let policy = ControlPolicy::default();
        let template = moss_merge_isolated_template();
        let map = moss_merge_isolated_param_map();

        let (width, height, sync_size, _warnings) = crate::comfyui::workflow::resolve_comfy_size(
            Some("1024x1536"), // 显式请求
            Some("1536x1024"), // 模型默认
            None,
            template_size(&template, &map),
            "none declared",
        )
        .expect("an explicit size must resolve");
        assert_eq!((width, height), (1024, 1536));

        test_runtime()
            .block_on(run_moss_merge_request(
                &mock.base_url,
                &template,
                &map,
                &policy,
                width,
                height,
                sync_size,
            ))
            .expect("the request must submit");

        let body = mock.last_prompt_body();
        let posted = &body["prompt"];
        for (node, field, expected) in [
            ("20", "width", 1024),
            ("20", "height", 1536),
            ("6", "width", 1024),
            ("6", "height", 1536),
        ] {
            assert_eq!(
                posted[node]["inputs"][field],
                json!(expected),
                "node {node}.{field} must use the explicit size; body: {body}"
            );
        }
    }

    /// 省略 `size`：**生产函数** `resolve_request_size` 走模型项默认值。
    ///
    /// 覆盖范围（如实说明）：`resolve_request_size` 是 `generate_comfyui` 里
    /// 决定尺寸的那段生产代码，已原样抽出；本测试驱动它 + 真实提交函数，
    /// 断言捕获的 `/prompt` 请求体。
    ///
    /// 未覆盖：`generate_comfyui` 的外层编排（拿并发名额 → `runtime::request_started`
    /// 写 SQLite 任务表 → 逐请求提交）。那段需要数据库里存在真实的 queued 任务，
    /// 测试环境不具备，因此本测试**不是** `imagegen-generate` 的端到端闭环。
    ///
    /// 工作流用**内联 JSON** 传入（`resolve_workflow_graph` 见到 `{` 按内联解析），
    /// 不读也不改用户的工作流库。
    #[test]
    fn omitting_size_resolves_the_model_default_and_posts_it() {
        let mock = MockComfy::start_with_object_info(moss_merge_object_info());
        let template = moss_merge_isolated_template();
        let map = moss_merge_isolated_param_map();
        let policy = ControlPolicy::default();

        // --- 1) 生产函数决定尺寸：请求无 size，只给模型项 defaultSize ---
        let (width, height, sync_size, _warnings) = resolve_request_size(
            None,              // explicit_size：请求里没有 size
            None,              // ratio_request
            Some("1536x1024"), // sanitized_size
            Some("1536x1024"), // configured_default：模型项 defaultSize
            "none declared",
            "",
            template_size(&template, &map),
        )
        .expect("the model default must resolve to a usable size");
        assert_eq!(
            (width, height),
            (1536, 1024),
            "omitting size must resolve to the model default, not the template (1024x1024)"
        );
        assert!(sync_size);

        // --- 2) 真实提交路径 ---
        test_runtime()
            .block_on(run_moss_merge_request(
                &mock.base_url,
                &template,
                &map,
                &policy,
                width,
                height,
                sync_size,
            ))
            .expect("the request must submit");

        assert_eq!(mock.prompt_count(), 1, "exactly one POST /prompt");
        let body = mock.last_prompt_body();
        let posted = &body["prompt"];
        // 布局板（20）与 latent（6）四处都必须是模型默认尺寸。
        for (node, field, expected) in [
            ("20", "width", 1536),
            ("20", "height", 1024),
            ("6", "width", 1536),
            ("6", "height", 1024),
        ] {
            assert_eq!(
                posted[node]["inputs"][field],
                json!(expected),
                "node {node}.{field} must come from the model defaultSize; body: {body}"
            );
        }
    }

    /// 对照：显式 `size` 优先于模型默认值（同样驱动生产函数 + 提交路径）。
    #[test]
    fn an_explicit_size_wins_over_the_model_default_and_posts_itself() {
        let mock = MockComfy::start_with_object_info(moss_merge_object_info());
        let template = moss_merge_isolated_template();
        let map = moss_merge_isolated_param_map();
        let policy = ControlPolicy::default();

        let (width, height, sync_size, _warnings) = resolve_request_size(
            Some("1024x1536"), // explicit_size
            None,
            Some("1024x1536"), // sanitized_size（未被能力白名单过滤）
            Some("1536x1024"), // configured_default
            "none declared",
            "",
            template_size(&template, &map),
        )
        .expect("an explicit size must resolve");
        assert_eq!((width, height), (1024, 1536));
        assert!(sync_size, "an explicit request is an explicit size source");

        test_runtime()
            .block_on(run_moss_merge_request(
                &mock.base_url,
                &template,
                &map,
                &policy,
                width,
                height,
                sync_size,
            ))
            .expect("the request must submit");

        let body = mock.last_prompt_body();
        let posted = &body["prompt"];
        for (node, field, expected) in [
            ("20", "width", 1024),
            ("20", "height", 1536),
            ("6", "width", 1024),
            ("6", "height", 1536),
        ] {
            assert_eq!(
                posted[node]["inputs"][field],
                json!(expected),
                "node {node}.{field} must use the explicit size; body: {body}"
            );
        }
    }

    /// MOSS merge 的隔离夹具：布局板 1024×1024、latent 1536×1024（刻意不一致）。
    fn moss_merge_isolated_template() -> Value {
        json!({
            "2": { "class_type": "CLIPLoader", "inputs": { "clip_name": "mock-clip.safetensors", "type": "moss_image" } },
            "3": { "class_type": "VAELoader", "inputs": { "vae_name": "mock-vae.safetensors" } },
            "20": { "class_type": "MOSSLayoutBoard", "inputs": {
                "width": 1024, "height": 1024,
                "prompt": "template layout prompt",
                "layout": "",
                "character_boxes": ""
            } },
            "4": { "class_type": "CLIPTextEncode", "inputs": { "text": ["20", 0], "clip": ["2", 0] } },
            "6": { "class_type": "EmptyLatentImage", "inputs": { "width": 1536, "height": 1024, "batch_size": 1 } },
            "7": { "class_type": "KSampler", "inputs": {
                "model": ["2", 0], "positive": ["4", 0], "negative": ["4", 0],
                "latent_image": ["6", 0],
                "seed": 42, "steps": 50, "cfg": 3.0,
                "sampler_name": "euler", "scheduler": "sgm_uniform", "denoise": 1.0
            } },
            "8": { "class_type": "VAEDecode", "inputs": { "samples": ["7", 0], "vae": ["3", 0] } },
            "9": { "class_type": "SaveImage", "inputs": { "images": ["8", 0], "filename_prefix": "mock/layout" } }
        })
    }

    fn moss_merge_isolated_param_map() -> HashMap<String, Vec<String>> {
        [
            ("prompt", vec!["20.prompt"]),
            ("negative", Vec::new()),
            ("seed", vec!["7.seed"]),
            ("width", vec!["6.width", "20.width"]),
            ("height", vec!["6.height", "20.height"]),
            ("layout", vec!["20.layout"]),
        ]
        .into_iter()
        .map(|(name, paths)| {
            (
                name.to_string(),
                paths.into_iter().map(str::to_string).collect(),
            )
        })
        .collect()
    }

    /// 假 ComfyUI 的 MOSS 节点声明：够 `validate_graph` 通过。
    fn moss_merge_object_info() -> Value {
        json!({
            "CLIPLoader": {
                "input": { "required": { "clip_name": [["mock-clip.safetensors"]], "type": [["moss_image"]] } },
                "output": ["CLIP"]
            },
            "VAELoader": {
                "input": { "required": { "vae_name": [["mock-vae.safetensors"]] } },
                "output": ["VAE"]
            },
            "MOSSLayoutBoard": {
                "input": { "required": {
                    "width": ["INT", { "default": 1024, "min": 256, "max": 4096, "step": 16 }],
                    "height": ["INT", { "default": 1024, "min": 256, "max": 4096, "step": 16 }],
                    "prompt": ["STRING", { "multiline": true }],
                    "layout": ["STRING", { "multiline": true }]
                }, "optional": {
                    "character_boxes": ["STRING", {}]
                } },
                "output": ["STRING", "STRING"]
            },
            "CLIPTextEncode": {
                "input": { "required": { "text": ["STRING", {}], "clip": ["CLIP", {}] } },
                "output": ["CONDITIONING"]
            },
            "EmptyLatentImage": {
                "input": { "required": {
                    "width": ["INT", { "default": 512, "min": 16, "max": 8192, "step": 8 }],
                    "height": ["INT", { "default": 512, "min": 16, "max": 8192, "step": 8 }],
                    "batch_size": ["INT", { "default": 1, "min": 1, "max": 64 }]
                } },
                "output": ["LATENT"]
            },
            "KSampler": {
                "input": { "required": {
                    "model": ["MODEL", {}], "positive": ["CONDITIONING", {}],
                    "negative": ["CONDITIONING", {}], "latent_image": ["LATENT", {}],
                    "seed": ["INT", { "default": 0, "min": 0, "max": 18446744073709551615u64 }],
                    "steps": ["INT", { "default": 20, "min": 1, "max": 10000 }],
                    "cfg": ["FLOAT", { "default": 8.0, "min": 0.0, "max": 100.0 }],
                    "sampler_name": [["euler", "dpmpp_2m"]],
                    "scheduler": [["normal", "sgm_uniform"]],
                    "denoise": ["FLOAT", { "default": 1.0, "min": 0.0, "max": 1.0 }]
                } },
                "output": ["LATENT"]
            },
            "VAEDecode": {
                "input": { "required": { "samples": ["LATENT", {}], "vae": ["VAE", {}] } },
                "output": ["IMAGE"]
            },
            "SaveImage": {
                "input": { "required": { "images": ["IMAGE", {}], "filename_prefix": ["STRING", {}] } },
                "output": []
            }
        })
    }

    /// 跑一次 MOSS merge 的真实提交（含校验、预检、`POST /prompt`、轮询、取图）。
    #[allow(clippy::too_many_arguments)]
    async fn run_moss_merge_request(
        base_url: &str,
        template: &Value,
        map: &HashMap<String, Vec<String>>,
        policy: &ControlPolicy,
        width: u64,
        height: u64,
        sync_size: bool,
    ) -> napi::Result<(Vec<Value>, Vec<String>, ComfyRequestSummary)> {
        let client = ComfyUiClient::new(base_url, Some(10))
            .await
            .expect("client");
        let derived = crate::comfyui::convert::semantic_param_map(template);
        let locked = locked_targets(policy, map, &derived);
        run_comfyui_request(
            &client,
            "mock-client",
            template,
            map,
            "a girl in a snowy field",
            None,
            width,
            height,
            Some(7),
            &[],
            None,
            Some(10),
            None,
            None,
            sync_size,
            false,
            policy,
            false,
            None,
            &mut RunReceipt::default(),
            false,
            &locked,
            None,
            false,
            map,
            &json!({}),
        )
        .await
    }

    #[test]
    fn moss_rejects_lossy_layout_before_submit_and_keeps_degraded_images() {
        let mock = MockComfy::with_outputs(
            moss_merge_object_info(),
            json!({
                "9":{"images":[{"filename":"mock.png","subfolder":"","type":"output"}]},
                "20":{"moss_ok":[true],"moss_prompt":[r#"{"items":[{}]}"#],"moss_warnings":["private note"]}
            }),
        );
        let map = moss_merge_isolated_param_map();
        let policy = ControlPolicy::default();
        let mut template = moss_merge_isolated_template();
        let mut layout = json!({"items":[
            {"caption":"cup", "box":[64,176,800,848]},
            {"label":"text", "text":"TEA", "box":[864,320,1472,704]}
        ]});
        let rt = test_runtime();
        let run = |graph: &Value| {
            rt.block_on(run_moss_merge_request(
                &mock.base_url,
                graph,
                &map,
                &policy,
                1536,
                1024,
                true,
            ))
        };
        template["20"]["inputs"]["layout"] = json!(layout.to_string());
        let error = run(&template).err().expect("missing caption");
        assert_eq!(error.status, napi::Status::InvalidArg);
        assert!(error.reason.contains("caption"), "{}", error.reason);
        assert_eq!(mock.prompt_count(), 0);
        layout["items"][1]["caption"] = json!("bold title");
        template["20"]["inputs"]["layout"] = json!(layout.to_string());
        let (blocks, notes, _) = run(&template).expect("keep the returned image");
        assert_eq!(mock.prompt_count(), 1);
        assert_eq!(blocks.len(), 1);
        let notes = notes.join(" ");
        assert!(
            notes.contains("compiled 1 of 2") && notes.contains("1 layout warning"),
            "{notes}"
        );
        assert!(!notes.contains("private note"));
    }

    // 两个历史双框样本的几何数据。使用独立的编译常量，不靠被测代码反推回执。
    fn moss_pair(mirrored: bool) -> (Value, Value) {
        let (object, text, a, b) = if mirrored {
            (
                [736, 176, 1472, 848],
                [64, 320, 672, 704],
                [-336, -32, 336, 704],
                [-192, -704, 192, -96],
            )
        } else {
            (
                [64, 176, 800, 848],
                [864, 320, 1472, 704],
                [-336, -704, 336, 32],
                [-192, 96, 192, 704],
            )
        };
        let layout = json!({"width":1536, "height":1024, "caption":"document", "items":[
            {"caption":"  cup  ","box":object},
            {"label":"text","caption":"title","text":" 夜航\n西飞 ","box":text}
        ]});
        let compiled = json!({
            "summary":{"meta":["image"],"canvas":"single","caption":"STYLE"},
            "items":[
                {"label":"object","caption":"cup","bbox":a},
                {"label":"text","caption":"title","text":" 夜航\n西飞 ","bbox":b}
            ],
            "bbox_coord_space":"abs_centralized", "bbox_format":"yxyx"
        });
        (layout, compiled)
    }

    fn moss_history(compiled: &Value) -> Value {
        json!({"20":{"moss_ok":[true], "moss_prompt":[compiled.to_string()], "moss_warnings":[]}})
    }

    #[test]
    fn moss_checks_only_requested_layouts_and_distinguishes_unknown_status() {
        let counts = [("20".to_string(), 1)];
        let (mut layout, mut compiled) = moss_pair(false);
        layout["items"].as_array_mut().unwrap().pop();
        compiled["items"].as_array_mut().unwrap().pop();
        let graph = json!({"20":{"inputs":{"layout":layout, "prompt":"  STYLE "}}});
        let mut outputs = moss_history(&compiled);
        outputs["21"] = json!({"moss_ok":[false]});
        assert!(layout_notes(&counts, &graph, &outputs).is_empty());
        outputs["20"]["moss_ok"][0] = json!(false);
        assert!(layout_notes(&counts, &graph, &outputs)[0].contains("not applied"));
        assert!(layout_notes(&[], &graph, &outputs).is_empty());
        outputs["20"]["moss_ok"] = json!([]);
        assert!(layout_notes(&counts, &graph, &outputs)[0].contains("unconfirmed"));
        outputs["20"]["moss_ok"] = json!([true]);
        for raw in ["plain prompt", r#"{"items":[{}]}"#] {
            outputs["20"]["moss_prompt"][0] = json!(raw);
            assert!(layout_notes(&counts, &graph, &outputs)[0].contains("could not verify"));
        }
        assert!(layout_notes(&counts, &graph, &json!({}))[0].contains("could not verify"));
    }

    #[test]
    fn moss_refuses_ambiguous_or_disabled_drafts_and_keeps_same_count_substitutions() {
        let (mut layout, mut compiled) = moss_pair(false);
        compiled["items"][1]["text"] = json!("RED");
        let mut outputs = moss_history(&compiled);
        outputs["9"] = json!({"images":[{"filename":"mock.png","subfolder":"","type":"output"}]});
        let mock = MockComfy::with_outputs(moss_merge_object_info(), outputs);
        let rt = test_runtime();
        let client = rt
            .block_on(ComfyUiClient::new(&mock.base_url, Some(10)))
            .unwrap();
        let template = moss_merge_isolated_template();
        let map = moss_merge_isolated_param_map();
        let policy = ControlPolicy::default();
        let derived = crate::comfyui::convert::semantic_param_map(&template);
        let locked = locked_targets(&policy, &map, &derived);
        let run = |prompt: &str, draft: &Value, receipt: &mut RunReceipt| {
            let extra = json!({"layout":draft});
            rt.block_on(run_comfyui_request(
                &client,
                "mock-client",
                &template,
                &map,
                prompt,
                None,
                1536,
                1024,
                Some(7),
                &[],
                extra.as_object(),
                Some(10),
                None,
                None,
                true,
                false,
                &policy,
                true,
                None,
                receipt,
                false,
                &locked,
                None,
                false,
                &map,
                &json!({}),
            ))
        };
        let mut receipt = RunReceipt::default();
        let inline = format!("STYLE\n<<layout>>\n{compiled}");
        let error = run(&inline, &layout, &mut receipt).err().expect("conflict");
        assert_eq!(error.status, napi::Status::InvalidArg);
        assert!(error.reason.contains("inline layout") && !error.reason.contains("RED"));
        let mut off = layout.clone();
        for item in off["items"].as_array_mut().unwrap() {
            item["enabled"] = json!(false);
        }
        let error = run("STYLE", &off, &mut receipt)
            .err()
            .expect("all disabled");
        assert!(error.reason.contains("enabled"));
        assert_eq!(
            mock.prompt_count(),
            0,
            "overflow opt-in cannot waive either error"
        );
        layout["items"][0]["id"] = json!("private-id");
        layout["items"][0]["locked"] = json!(true);
        layout["items"]
            .as_array_mut()
            .unwrap()
            .push(off["items"][0].clone());
        let (blocks, notes, _) = run("STYLE", &layout, &mut receipt).expect("keep image");
        assert_eq!(mock.prompt_count(), 1);
        let body = mock.last_prompt_body();
        let submitted: Value =
            serde_json::from_str(body["prompt"]["20"]["inputs"]["layout"].as_str().unwrap())
                .unwrap();
        assert_eq!(submitted, moss_pair(false).0);
        assert_eq!(blocks.len(), 1);
        let warning = notes.join(" ");
        assert!(
            warning.contains("differs") && !warning.contains("RED") && !warning.contains("夜航")
        );
        let mut result = json!({});
        receipt.finish(&mut result, blocks.len(), false);
        assert_eq!(result["layoutWarning"], true);
        assert_eq!(result["partial"], false);
        assert_eq!(result["missingOutputCount"], 0);
    }

    #[test]
    fn moss_compares_ordered_content_even_with_a_consistent_plugin_digest() {
        use sha2::{Digest, Sha256};
        let counts = [("20".to_string(), 2)];
        let (layout, compiled) = moss_pair(false);
        let graph = json!({"20":{"inputs":{"layout":layout.to_string(), "prompt":" STYLE\n"}}});
        let notes = |outputs: &Value| layout_notes(&counts, &graph, outputs).join(" ");
        let with_digest = |value: &Value| {
            let mut history = moss_history(value);
            history["20"]["moss_source"] = json!(["layout"]);
            history["20"]["moss_digest"] = json!([format!(
                "{:x}",
                Sha256::digest(value.to_string().as_bytes())
            )]);
            history
        };
        assert!(notes(&moss_history(&compiled)).is_empty());
        assert!(notes(&with_digest(&compiled)).is_empty());
        for (path, value) in [
            ("/items/1/text", json!("RED")),
            ("/items/1/text", json!("夜航\n西飞")),
            ("/items/0/bbox/1", json!(-703)),
            ("/items/0/label", json!("character")),
            ("/items/1/caption", json!("private style")),
            ("/summary/caption", json!("document")),
            ("/bbox_format", json!("xyxy")),
            ("/bbox_coord_space", json!("abs")),
        ] {
            let mut changed = compiled.clone();
            *changed.pointer_mut(path).unwrap() = value;
            for report in [moss_history(&changed), with_digest(&changed)] {
                let warning = notes(&report);
                assert!(warning.contains("differs"), "{path}");
                for secret in ["RED", "夜航", "private style", "document", "STYLE"] {
                    assert!(!warning.contains(secret));
                }
            }
        }
        let mut swapped = compiled.clone();
        swapped["items"].as_array_mut().unwrap().reverse();
        assert!(notes(&moss_history(&swapped)).contains("differs"));
        let (mirror, other) = moss_pair(true);
        assert!(notes(&moss_history(&other)).contains("differs"));
        let other_graph = json!({"20":{"inputs":{"layout":mirror,"prompt":"STYLE"}}});
        assert!(layout_notes(&counts, &other_graph, &moss_history(&other)).is_empty());
        for source in ["inline", "fallback", "prompt", "private source"] {
            let mut history = with_digest(&compiled);
            history["20"]["moss_source"] = json!([source]);
            let warning = notes(&history);
            assert!(warning.contains("source") && !warning.contains("private source"));
        }
        let mut history = with_digest(&compiled);
        history["20"]["moss_digest"] = json!(["0".repeat(64)]);
        assert!(notes(&history).contains("digest"));
        for key in ["moss_prompt", "moss_ok"] {
            let mut history = with_digest(&compiled);
            history["20"].as_object_mut().unwrap().remove(key);
            assert!(!notes(&history).is_empty());
        }
        for path in [
            "/summary/caption",
            "/items/1/text",
            "/items/0/caption",
            "/items/0/label",
            "/items/1/bbox",
        ] {
            let mut incomplete = compiled.clone();
            let (parent, key) = path.rsplit_once('/').unwrap();
            incomplete
                .pointer_mut(parent)
                .unwrap()
                .as_object_mut()
                .unwrap()
                .remove(key);
            assert!(
                notes(&with_digest(&incomplete)).contains("could not verify"),
                "{path}"
            );
        }
    }

    #[test]
    fn moss_uses_stage_dimensions_caption_fallback_span_and_original_character_indexes() {
        let (mut layout, mut compiled) = moss_pair(true);
        layout.as_object_mut().unwrap().remove("width");
        layout.as_object_mut().unwrap().remove("height");
        layout["summary"] = json!({"caption":"  summary  "});
        layout["items"][0]["span"] = json!(true);
        layout["items"][1]["span"] = json!(true);
        layout["items"][1]["caption"] = json!("SPANNING title");
        layout["items"].as_array_mut().unwrap().insert(
            0,
            json!({
                "enabled":false, "caption":"unused", "box":[0,0,900,2000]
            }),
        );
        compiled["summary"]["caption"] = json!("document");
        compiled["items"][0]["label"] = json!("character");
        compiled["items"][0]["caption"] =
            json!("One continuous foreground subject spanning multiple panels; cup");
        compiled["items"][1]["caption"] = json!("SPANNING title");
        let mut template = moss_merge_isolated_template();
        template["20"]["inputs"]["width"] = json!(1536);
        template["20"]["inputs"]["prompt"] = json!("  ");
        template["20"]["inputs"]["character_boxes"] = json!("+2; 3");
        for caption in ["document", "summary"] {
            if caption == "summary" {
                layout["caption"] = json!("  ");
                compiled["summary"]["caption"] = json!("summary");
            }
            template["20"]["inputs"]["layout"] = json!(layout.to_string());
            let prepared = workflow::prepare_graph(
                &template,
                &HashMap::new(),
                "",
                None,
                512,
                512,
                None,
                None,
                false,
                &Default::default(),
            );
            assert!(prepared.layout_error.is_none() && prepared.layout_overflow.is_none());
            assert_eq!(prepared.layout_counts, [("20".into(), 2)]);
            let history = moss_history(&compiled);
            assert!(layout_notes(&prepared.layout_counts, &prepared.graph, &history).is_empty());
            let mut wrong = compiled.clone();
            wrong["items"][0]["label"] = json!("object");
            assert!(!layout_notes(
                &prepared.layout_counts,
                &prepared.graph,
                &moss_history(&wrong)
            )
            .is_empty());
        }
    }

    /// describe 宣布可写 → 提交图里必须看到覆盖值。
    ///
    /// 判据是假 ComfyUI 记录的 `POST /prompt` 请求体，不是返回状态。
    #[test]
    fn open_cfg_is_listed_by_describe_and_lands_in_the_posted_graph() {
        let mock = MockComfy::start();
        let policy = ControlPolicy::from_json(Some(&json!({
            "cfg": { "exposure": "basic" }
        })))
        .expect("valid policy");
        let template = isolated_template();
        let map = isolated_param_map();
        let object_info = isolated_object_info();

        // 1) Agent 看到的契约：cfg 在、未锁定、落点就是 5.cfg。
        let contract = contract::derive_contract_with_policy(
            &template,
            Some(&object_info),
            Some(&map),
            Some(&policy),
        );
        let cfg = contract
            .inputs
            .iter()
            .find(|input| input.name == "cfg")
            .expect("describe must list cfg");
        assert!(cfg.exposed, "open cfg must be exposed: {cfg:?}");
        assert_ne!(
            cfg.exposure, "locked",
            "describe must not report an open cfg as locked"
        );
        assert_eq!(cfg.maps_to, vec!["5.cfg".to_string()]);

        // 2) 真提交：请求体里必须是覆盖后的值。
        let mut extra = serde_json::Map::new();
        extra.insert("cfg".to_string(), json!(6.5));
        test_runtime()
            .block_on(run_isolated_request(&mock.base_url, &policy, Some(&extra)))
            .expect("an open cfg must submit");

        assert_eq!(mock.prompt_count(), 1, "exactly one POST /prompt");
        let body = mock.last_prompt_body();
        assert_eq!(
            body["prompt"]["5"]["inputs"]["cfg"],
            json!(6.5),
            "the posted graph must carry the overridden cfg; body: {body}"
        );
        // 没被请求的参数保持模板值，不能因为「能改」就顺手写一遍。
        assert_eq!(body["prompt"]["5"]["inputs"]["steps"], json!(20));
        assert_eq!(body["prompt"]["5"]["inputs"]["seed"], json!(7));
    }

    /// describe 宣布锁定 → 错误点名 cfg，且 `POST /prompt` 计数为 0。
    #[test]
    fn locked_cfg_is_rejected_by_name_with_zero_prompt_posts() {
        let mock = MockComfy::start();
        let policy = ControlPolicy::from_json(Some(&json!({
            "cfg": { "exposure": "locked" }
        })))
        .expect("valid policy");
        let template = isolated_template();
        let map = isolated_param_map();

        // 契约层面也要一致：锁定就是 locked，不能一边说 locked 一边放行。
        let contract = contract::derive_contract_with_policy(
            &template,
            Some(&isolated_object_info()),
            Some(&map),
            Some(&policy),
        );
        let cfg = contract
            .inputs
            .iter()
            .find(|input| input.name == "cfg")
            .expect("describe must still list a locked cfg");
        assert_eq!(cfg.exposure, "locked");

        let mut extra = serde_json::Map::new();
        extra.insert("cfg".to_string(), json!(6.5));
        let result =
            test_runtime().block_on(run_isolated_request(&mock.base_url, &policy, Some(&extra)));
        let error = match result {
            Ok(_) => panic!("a locked cfg must be rejected before submit"),
            Err(error) => error,
        };

        assert!(
            error.reason.contains("cfg"),
            "error must name the field: {}",
            error.reason
        );
        assert!(
            error.reason.contains("locked"),
            "error must say why: {}",
            error.reason
        );
        assert_eq!(
            mock.prompt_count(),
            0,
            "no POST /prompt may be sent when a locked param is overridden; body: {:?}",
            mock.last_prompt_body()
        );
    }

    /// 非默认工作流：KSampler 在节点 15，`cfg` 落点与默认模板（节点 5）不同。
    fn isolated_template_open() -> Value {
        json!({
            "11": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "mock-model.safetensors" } },
            "12": { "class_type": "CLIPTextEncode", "inputs": { "text": "template positive", "clip": ["11", 1] } },
            "13": { "class_type": "CLIPTextEncode", "inputs": { "text": "template negative", "clip": ["11", 1] } },
            "14": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512, "batch_size": 1 } },
            "15": { "class_type": "KSampler", "inputs": {
                "model": ["11", 0], "positive": ["12", 0], "negative": ["13", 0], "latent_image": ["14", 0],
                "seed": 2, "steps": 30, "cfg": 5.0,
                "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0
            } },
            "16": { "class_type": "VAEDecode", "inputs": { "samples": ["15", 0], "vae": ["11", 2] } },
            "17": { "class_type": "SaveImage", "inputs": { "images": ["16", 0], "filename_prefix": "snow" } }
        })
    }

    fn isolated_param_map_open() -> HashMap<String, Vec<String>> {
        [
            ("prompt", "12.text"),
            ("negative", "13.text"),
            ("seed", "15.seed"),
            ("width", "14.width"),
            ("height", "14.height"),
            ("cfg", "15.cfg"),
            ("steps", "15.steps"),
        ]
        .into_iter()
        .map(|(name, path)| (name.to_string(), vec![path.to_string()]))
        .collect()
    }

    /// 一个渠道、两个模型项：默认项锁定 cfg，非默认项开放 cfg 且工作流不同。
    pub(super) fn comfy_channel_json(base_url: &str) -> Value {
        json!({
            "id": "mock-comfy",
            "name": "Mock Comfy",
            "provider": "comfyui",
            "enabled": true,
            "baseUrl": base_url,
            "model": "workflow-locked",
            "models": [
                {
                    "id": "workflow-locked",
                    "model": "workflow-locked",
                    "enabled": true,
                    "workflow": isolated_template().to_string(),
                    "paramMap": serde_json::to_string(&isolated_param_map()).unwrap(),
                    "agentControls": { "cfg": { "exposure": "locked" } }
                },
                {
                    "id": "workflow-open",
                    "model": "workflow-open",
                    "enabled": true,
                    "workflow": isolated_template_open().to_string(),
                    "paramMap": serde_json::to_string(&isolated_param_map_open()).unwrap(),
                    "agentControls": { "cfg": { "exposure": "basic" } }
                }
            ]
        })
    }

    /// 用**解析后的模型项**提交：workflow / paramMap / policy 全部来自同一条目，
    /// 不再由测试自己拼一套与生产无关的配置。
    async fn run_from_model_item(
        base_url: &str,
        item: &super::super::ImageGenModelItem,
        extra: &serde_json::Map<String, Value>,
    ) -> napi::Result<()> {
        let client = ComfyUiClient::new(base_url, Some(10))
            .await
            .expect("client");
        let template: Value = serde_json::from_str(&item.workflow).expect("workflow json");
        let map =
            crate::comfyui::workflow::parse_param_map(&item.param_map).expect("valid param map");
        let policy = ControlPolicy::from_json(item.agent_controls.as_ref()).expect("valid policy");
        let derived = crate::comfyui::convert::semantic_param_map(&template);
        let locked = locked_targets(&policy, &map, &derived);
        let requested = json!({});
        run_comfyui_request(
            &client,
            "mock-client",
            &template,
            &map,
            "agent prompt",
            None,
            512,
            512,
            Some(7),
            &[],
            Some(extra),
            Some(10),
            None,
            None,
            true,
            false,
            &policy,
            false,
            None,
            &mut RunReceipt::default(),
            false,
            &locked,
            None,
            false,
            &map,
            &requested,
        )
        .await
        .map(|_| ())
    }

    /// 两个入口必须对同一个非默认模型说同一件事。
    ///
    /// 之前只比较「契约推导」与「提交函数」的输入/输出，绕过了 describe 与
    /// generate 各自的渠道、模型、工作流与策略解析——两个入口选错模型项也能绿。
    /// 这条测试显式选非默认模型，走真实 describe 入口，再用同一渠道与模型
    /// 走提交路径，核对落点与锁定行为。
    #[test]
    fn describe_and_generate_resolve_the_same_non_default_workflow() {
        let mock = MockComfy::start();
        let channel_json = comfy_channel_json(&mock.base_url);
        let server = crate::servers::comfyui::parse_comfy_server(&channel_json)
            .expect("comfyui channel must project to a server");
        assert_eq!(server.primary_model, "workflow-locked");
        assert_eq!(
            server.models.len(),
            2,
            "both model workflows must survive projection"
        );

        let settings: super::super::ImageGenSettings =
            serde_json::from_value(json!({ "channels": [channel_json] })).expect("settings");
        let args = json!({ "provider": "mock-comfy", "model": "workflow-open" });
        let (_, channel) = super::super::resolve_channel(&args, &settings).expect("channel");
        let open_item = channel
            .get_model_items()
            .into_iter()
            .find(|item| item.model == "workflow-open")
            .expect("non-default model item");

        // 1) 真实 describe 入口：显式选非默认模型，契约必须指向它自己的节点。
        let described = test_runtime()
            .block_on(async {
                let client = ComfyUiClient::new(&mock.base_url, Some(10))
                    .await
                    .expect("client");
                crate::servers::comfyui::describe_contract::describe_contract_for_server(
                    &client,
                    &server,
                    &json!({ "model": "workflow-open" }),
                )
                .await
            })
            .expect("describe must succeed");
        let inputs = described["contract"]["inputs"]
            .as_array()
            .expect("contract inputs");
        let cfg = inputs
            .iter()
            .find(|input| input.get("name") == Some(&json!("cfg")))
            .expect("cfg must be listed");
        assert_eq!(
            cfg.get("mapsTo"),
            Some(&json!(["15.cfg"])),
            "describe must resolve the selected model's workflow, not the default one"
        );
        assert_ne!(
            cfg.get("exposure"),
            Some(&json!("locked")),
            "the non-default model opens cfg"
        );

        // 2) generate 入口：同一渠道 + 模型，覆盖值必须落到同一个节点。
        let mut extra = serde_json::Map::new();
        extra.insert("cfg".to_string(), json!(6.5));
        test_runtime()
            .block_on(run_from_model_item(&mock.base_url, &open_item, &extra))
            .expect("open cfg must submit");
        assert_eq!(mock.prompt_count(), 1, "exactly one POST /prompt");
        let body = mock.last_prompt_body();
        assert_eq!(
            body["prompt"]["15"]["inputs"]["cfg"],
            json!(6.5),
            "cfg must land in the selected workflow's node; body: {body}"
        );
        assert!(
            body["prompt"].get("5").is_none(),
            "must not fall back to the default model's graph; body: {body}"
        );

        // 3) 默认模型锁定 cfg：describe 说 locked，提交必须零 POST。
        let described_locked = test_runtime()
            .block_on(async {
                let client = ComfyUiClient::new(&mock.base_url, Some(10))
                    .await
                    .expect("client");
                crate::servers::comfyui::describe_contract::describe_contract_for_server(
                    &client,
                    &server,
                    &json!({ "model": "workflow-locked" }),
                )
                .await
            })
            .expect("describe locked must succeed");
        let locked_cfg = described_locked["contract"]["inputs"]
            .as_array()
            .expect("contract inputs")
            .iter()
            .find(|input| input.get("name") == Some(&json!("cfg")))
            .expect("cfg must still be listed");
        assert_eq!(locked_cfg.get("exposure"), Some(&json!("locked")));

        let locked_item = channel
            .get_model_items()
            .into_iter()
            .find(|item| item.model == "workflow-locked")
            .expect("default model item");
        let error = test_runtime()
            .block_on(run_from_model_item(&mock.base_url, &locked_item, &extra))
            .expect_err("locked cfg must be rejected before submit");
        assert!(
            error.reason.contains("cfg"),
            "error must name the field: {}",
            error.reason
        );
        assert_eq!(
            mock.prompt_count(),
            1,
            "locked override must not add a POST; body: {:?}",
            mock.last_prompt_body()
        );
    }
}
