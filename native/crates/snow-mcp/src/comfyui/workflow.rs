//! API 格式工作流的纯函数工具：语义参数注入、点号键解析、输出收集、错误提取。
//!
//! 「点号键」指 `6.text` / `3.inputs.seed` 这类路径，等价于
//! `graph["6"]["inputs"]["text"]`，与 ComfyUI 导出的 API 格式一一对应。

use std::collections::HashMap;

use napi::bindgen_prelude::*;
use serde_json::{json, Value};

/// 单次生成的全局像素预算（约 4096x4096）：技术边界之外还要挡住资源滥用。
const MAX_PIXELS: u64 = 16_777_216;

/// 工具保留键：调用方不得通过 `params` 改写工具自己负责的字段。
pub const RESERVED_EXTRA_KEYS: &[&str] = &[
    "model",
    "prompt",
    "n",
    "size",
    "quality",
    "response_format",
    "images",
    "stream",
    "partial_images",
    "output_format",
    "outputFormat",
    "output_compression",
    "outputCompression",
    "background",
    "moderation",
    "seed",
    "workflowHash",
    "executionHash",
    "profileRevision",
    "input_fidelity",
    "inputFidelity",
    "aspect_ratio",
    "resolution",
    "style",
];

/// 解析渠道 `paramMap`：**只包含用户写下的那些语义名**。
///
/// 刻意不再拿一套写死的默认映射打底 —— 那套 `6.text` / `3.seed` / `5.width`
/// 是桥接方案时代的假设，套到别的图上只会把参数写到错误的节点。留空时由调用方
/// 从工作流图推导（`convert::semantic_param_map`）。
///
/// 值支持两种形态：
/// - 字符串：一个点号键（`"6.text"`）；
/// - 字符串数组：同一个语义写到多个节点输入（`["6.width", "20.width"]`，
///   布局类工作流需要把尺寸同时同步到 latent 与布局节点）。
/// 空数组表示**显式关闭**该语义（工作流里已固定，不允许被覆盖）。
pub fn parse_param_map(raw: &str) -> Result<HashMap<String, Vec<String>>> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();

    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(map);
    }
    let parsed: Value = serde_json::from_str(raw)
        .map_err(|error| Error::from_reason(format!("Invalid ComfyUI `paramMap` JSON: {error}")))?;
    let Some(entries) = parsed.as_object() else {
        return Err(Error::from_reason(
            "Invalid ComfyUI `paramMap`: expected a JSON object of `semantic name -> dotted workflow key (or an array of keys)`",
        ));
    };
    for (key, value) in entries {
        let paths: Vec<String> = match value {
            Value::String(text) => {
                let path = text.trim();
                if path.is_empty() {
                    Vec::new()
                } else {
                    vec![path.to_string()]
                }
            }
            Value::Array(items) => items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
                .collect(),
            _ => {
                return Err(Error::from_reason(format!(
                    "Invalid ComfyUI `paramMap` entry \"{key}\": expected a dotted key string or an array of them"
                )))
            }
        };
        map.insert(key.clone(), paths);
    }
    Ok(map)
}

/// 合并「图推导出来的映射」与「用户显式覆盖」。
///
/// 语义是**逐项覆盖**，不是整表替换：只写 `{"negative": []}` 的渠道不该因此
/// 丢掉 prompt / seed / width / height 的自动推导；空数组表示刻意关闭该语义。
pub fn merge_param_map(
    derived: std::collections::BTreeMap<String, Vec<String>>,
    overrides: HashMap<String, Vec<String>>,
) -> HashMap<String, Vec<String>> {
    let mut map: HashMap<String, Vec<String>> = derived.into_iter().collect();
    for (name, paths) in overrides {
        map.insert(name, paths);
    }
    map
}

/// 解析 `WxH` 尺寸（大小写 x / `*` 都接受）；无法解析时返回 None。
pub fn parse_size(size: Option<&str>) -> Option<(u64, u64)> {
    let raw = size?.trim();
    let (width, height) = raw.split_once(|c: char| matches!(c, 'x' | 'X' | '*'))?;
    let width = width.trim().parse::<u64>().ok()?;
    let height = height.trim().parse::<u64>().ok()?;
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

/// 全局像素预算：**所有**尺寸来源（显式 WxH、比例候选、模型/渠道默认、
/// 模板自带）都必须通过，不能只挡显式 `WxH`。
pub fn ensure_pixel_budget(width: u64, height: u64) -> std::result::Result<(), String> {
    if width.saturating_mul(height) > MAX_PIXELS {
        return Err(format!(
            "size {width}x{height} exceeds the {MAX_PIXELS}-pixel budget (about 4096x4096); \
             pick a smaller size"
        ));
    }
    Ok(())
}

/// ComfyUI 原生分支的尺寸决策：显式请求必须先通过语法与能力白名单，
/// 不允许被通用链路静默丢弃后退回模板尺寸。
///
/// - `explicit`：调用方**显式传入**的 `size`（原始值，未经 `sanitize_size`）；
/// - `configured_default`：模型/渠道配置的默认尺寸（用于区分「没配」与
///   「配了但被能力白名单过滤」）；
/// - `resolved`：通用链路清洗后的尺寸；`None` 表示声明了
///   `supportedRatios` / `supportedResolutions` 但取值不匹配（被过滤掉）；
/// - `template`：工作流模板自带的宽高；
/// - `capabilities`：能力声明的可读摘要，仅用于错误/告警消息。
///
/// 返回 `(width, height, sync_size, warnings)`；`sync_size` 表示「尺寸有明确
/// 来源（显式或模型/渠道默认）」，与「是否显式请求」是两件事。
pub fn resolve_comfy_size(
    explicit: Option<&str>,
    configured_default: Option<&str>,
    resolved: Option<&str>,
    template: Option<(u64, u64)>,
    capabilities: &str,
) -> std::result::Result<(u64, u64, bool, Vec<String>), String> {
    let mut warnings = Vec::new();
    if let Some(raw) = explicit {
        // 先判语法：`abc` / `16:9` / `1K` 的问题不该被误报成「能力白名单」。
        let Some((width, height)) = parse_size(Some(raw)) else {
            return Err(format!(
                "invalid size `{raw}` for the native ComfyUI provider: only pixel dimensions like \
                 `1024x1024` are supported; aspect ratios (`16:9`) and tiers (`1K`) are not supported \
                 yet — pass an allowed pixel size instead"
            ));
        };
        // 精确 WxH 表达用户明确要的像素尺寸：不要求命中 supportedResolutions
        // （C-10/C-20），但必须过全局像素预算。
        ensure_pixel_budget(width, height)?;
        return Ok((width, height, true, warnings));
    }

    // 省略 size：模型/渠道默认值仍走通用清洗；被白名单过滤或不是 WxH 时只
    // 告警并回退模板（不能静默，否则调用方会以为默认尺寸生效了）。
    if let Some(raw) = resolved {
        if let Some((width, height)) = parse_size(Some(raw)) {
            // 默认尺寸同样受预算约束：不能因为「没显式传 size」就放大到 8K。
            ensure_pixel_budget(width, height)?;
            return Ok((width, height, true, warnings));
        }
        warnings.push(format!(
            "configured default size `{raw}` is not `WIDTHxHEIGHT`; falling back to the workflow template size"
        ));
    } else if let Some(raw) = configured_default {
        if parse_size(Some(raw)).is_some() {
            warnings.push(format!(
                "configured default size `{raw}` is a valid pixel size but not allowed by this \
                 model's image capabilities ({capabilities}); falling back to the workflow template size"
            ));
        } else {
            warnings.push(format!(
                "configured default size `{raw}` is not `WIDTHxHEIGHT`; falling back to the workflow template size"
            ));
        }
    }
    match template {
        Some((width, height)) => {
            // 模板尺寸也不能突破预算：否则「省略 size」就是绕过口。
            ensure_pixel_budget(width, height)?;
            Ok((width, height, false, warnings))
        }
        None => Ok((1024, 1024, false, warnings)),
    }
}

/// 某个语义映射到的规范化目标路径（小写，已去空）。
///
/// 空数组既表示「没有映射」，也表示「paramMap 显式关闭」（`"negative": []`）。
pub fn semantic_targets(
    param_map: &HashMap<String, Vec<String>>,
    semantic: &str,
) -> Vec<String> {
    param_map
        .get(semantic)
        .map(|paths| {
            paths
                .iter()
                .map(|path| normalize_path(path).to_ascii_lowercase())
                .filter(|path| !path.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// 该语义**实际写进图**的目标里，哪些没写成功（空 = 全部成功）。
///
/// 「有映射」不等于「写成功」：目标被连线接管时 `set_value` 会保留连线并
/// `continue`，`value` 与路径都不会进入 `injected`。显式值必须按 `injected`
/// 校验，否则调用方会以为参数已生效。
pub fn missing_applied_targets(
    param_map: &HashMap<String, Vec<String>>,
    injected: &[String],
    semantic: &str,
) -> Vec<String> {
    semantic_targets(param_map, semantic)
        .into_iter()
        .filter(|target| !injected.iter().any(|path| path == target))
        .collect()
}

/// 校验「**显式**尺寸确实写进了图」：`width` / `height` 必须存在可写目标、
/// 两者不能映射到同一个输入、且全部落图，否则提交前报错。
///
/// 只让 `resolve_comfy_size` 通过是不够的：`paramMap` 写成 `{"width": []}`、
/// 路径拼错或节点没有该输入时，注入会静默跳过，最终仍按模板尺寸执行 ——
/// 调用方看到的却是「尺寸已生效」。
pub fn ensure_size_applied(
    param_map: &HashMap<String, Vec<String>>,
    injected: &[String],
    width: u64,
    height: u64,
) -> std::result::Result<(), String> {
    let width_targets = semantic_targets(param_map, "width");
    let height_targets = semantic_targets(param_map, "height");
    for (semantic, targets) in [("width", &width_targets), ("height", &height_targets)] {
        if targets.is_empty() {
            return Err(format!(
                "size {width}x{height} was requested but the workflow has no writable `{semantic}` target; \
                 add an explicit paramMap entry like `\"{semantic}\": \"<node>.{semantic}\"` or omit `size` \
                 (upscale/restore workflows usually have no size input)"
            ));
        }
    }
    if let Some(shared) = width_targets
        .iter()
        .find(|target| height_targets.iter().any(|other| other == *target))
    {
        return Err(format!(
            "size {width}x{height} cannot be applied: `width` and `height` both map to `{shared}`; \
             give them separate node inputs"
        ));
    }
    for semantic in ["width", "height"] {
        let missing: Vec<String> = missing_applied_targets(param_map, injected, semantic);
        if !missing.is_empty() {
            return Err(format!(
                "size {width}x{height} could not be written to `{semantic}` target(s): {}; \
                 check the paramMap paths and that the node inputs exist (a target wired to \
                 another node keeps its wiring and cannot receive a literal value)",
                missing.join(", ")
            ));
        }
    }
    Ok(())
}

/// 把 `supportedResolutions` 里的像素项解析成候选；档位（`1K`）不参与比例归一化。
pub fn resolution_candidates(supported_resolutions: &str) -> Vec<(u64, u64)> {
    // 与设置面板的填写习惯保持一致：逗号/分号/竖线/空白都可分隔；
    // `1K (1792x1008)` 这种档位说明里的括号像素项也要能提取。
    supported_resolutions
        .split(|c: char| c == ',' || c == ';' || c == '|' || c.is_whitespace())
        .filter_map(|item| {
            let trimmed = item
                .trim()
                .trim_matches(|c| c == '(' || c == ')' || c == '[' || c == ']');
            parse_size(Some(trimmed))
        })
        .collect()
}

fn parse_ratio(raw: &str) -> Option<(f64, f64)> {
    let (width, height) = raw.split_once(':')?;
    let width: f64 = width.trim().parse().ok()?;
    let height: f64 = height.trim().parse().ok()?;
    if width <= 0.0 || height <= 0.0 {
        return None;
    }
    Some((width, height))
}

/// 按模型声明的像素候选把比例请求归一化（容差 2%）。
///
/// 误差最小优先；并列取像素面积最接近 `default_size` 的候选；再并列保持
/// 候选列表顺序。无候选或全部超出容差时**明确拒绝**，不静默近似。
pub fn resolve_ratio_size(
    ratio: &str,
    candidates: &[(u64, u64)],
    default_size: Option<(u64, u64)>,
) -> std::result::Result<(u64, u64), String> {
    let Some((ratio_width, ratio_height)) = parse_ratio(ratio) else {
        return Err(format!(
            "invalid aspect ratio `{ratio}`; expected `WIDTH:HEIGHT` like `16:9`"
        ));
    };
    let target = ratio_width / ratio_height;
    let mut best: Option<(f64, u64, u64, u64)> = None;
    for &(width, height) in candidates {
        if width == 0 || height == 0 {
            continue;
        }
        let error = ((width as f64 / height as f64) / target - 1.0).abs();
        if error > 0.02 {
            continue;
        }
        let area_delta = match default_size {
            Some((default_width, default_height)) => {
                (width * height).abs_diff(default_width * default_height)
            }
            None => 0,
        };
        let replace = match best {
            None => true,
            Some((best_error, best_area, _, _)) => {
                error < best_error - f64::EPSILON
                    || ((error - best_error).abs() <= f64::EPSILON && area_delta < best_area)
            }
        };
        if replace {
            best = Some((error, area_delta, width, height));
        }
    }
    match best {
        Some((_, _, width, height)) => Ok((width, height)),
        None if candidates.is_empty() => Err(format!(
            "no pixel resolutions declared for ratio `{ratio}`; configure supportedResolutions \
             (e.g. `1344x768`) or pass an explicit `WIDTHxHEIGHT`"
        )),
        None => Err(format!(
            "no declared resolution matches `{ratio}` within 2%; available: {}",
            candidates
                .iter()
                .map(|(width, height)| format!("{width}x{height}"))
                .collect::<Vec<_>>()
                .join(", ")
        )),
    }
}

/// 输出家族识别的结构化结果。
///
/// 调用方不能靠错误文本来决定能否用 `taskContract` 放行：已知视频/音频输出
/// 与「完全无法识别」是两种不同状态，必须区分。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutputFamilyIssue {
    /// 没有找到任何保存/预览/合成类终止节点。
    NoTerminal,
    /// 找到疑似输出节点，但无法确认会返回图片（可能是未知自定义输出）。
    Unconfirmed(Vec<String>),
    /// 会保存图片，但不会把 `images[]` 回传给调用方（如 Image Saver 关闭预览）。
    SavesOnly(Vec<String>),
    /// 只有已知的非图片输出（视频 / 音频 / 3D / latent / 文本等）。
    Unsupported(Vec<String>),
    /// 同时存在图片输出与非图片/未知终止节点。
    Mixed { image: usize, others: Vec<String> },
}

impl OutputFamilyIssue {
    pub fn message(&self) -> String {
        match self {
            Self::NoTerminal => "no recognized image output node (SaveImage / PreviewImage / \
                 SaveAnimated*) in this workflow; the native ComfyUI provider only accepts image \
                 workflows"
                .to_string(),
            Self::Unconfirmed(classes) => format!(
                "could not confirm an image output (candidate: {}); declare \
                 taskContract.outputs.adapter=image, or export the API workflow from ComfyUI \
                 and re-import it",
                classes.join(", ")
            ),
            Self::SavesOnly(classes) => format!(
                "workflow saves images but does not return them to Snow ({}): \
                 show_preview is disabled. Enable the preview on the output node \
                 (or use an output node that returns images[])",
                classes.join(", ")
            ),
            Self::Unsupported(classes) => format!(
                "workflow only produces non-image outputs ({}); the native ComfyUI provider \
                 currently supports image workflows only",
                classes.join(", ")
            ),
            Self::Mixed { image, others } => format!(
                "workflow mixes {image} image output(s) with non-image output(s) ({}); \
                 mixed-media workflows are not supported by the image provider",
                others.join(", ")
            ),
        }
    }
}

/// 终止节点分类（类名兜底）：`Some(true)` = 图片，`Some(false)` = 已知非图片，
/// `None` = 类名不像终止节点或无法归类。
fn terminal_output_kind(class: &str) -> Option<bool> {
    let is_terminal = class.contains("save")
        || class.contains("preview")
        || class.contains("combine")
        || class.contains("export");
    if !is_terminal {
        return None;
    }
    // 图片白名单必须先判：SaveAnimatedWEBP 同时含 "save"/"webp"。
    if class.contains("saveimage")
        || class.contains("previewimage")
        || class.contains("imagesave")
        || class.contains("saveanimated")
        || class.contains("savegif")
        || class.contains("savewebp")
    {
        return Some(true);
    }
    let non_image = class.contains("video")
        || class.contains("audio")
        || class.contains("sound")
        || class.contains("webm")
        || class.contains("mesh")
        || class.contains("gltf")
        || class.contains("glb")
        || class.contains("latent")
        || class.contains("text")
        || class.contains("3d");
    if non_image {
        Some(false)
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeOutputKind {
    Image,
    NonImage,
    SavesOnly,
    Uncertain,
    NotTerminal,
}

fn declared_output_types(entry: &Value) -> Vec<String> {
    entry
        .get("output")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|kind| kind.trim().to_ascii_uppercase())
                .collect()
        })
        .unwrap_or_default()
}

/// 节点注册名可能含空格与标点（`Image Saver` / `Image Saver Simple`），
/// 而 Python 类名是 `ImageSaver` / `ImageSaverSimple`。匹配前统一去掉
/// 非字母数字字符，避免只转小写导致真实工作流漏判。
fn normalized_node_key(class_raw: &str) -> String {
    class_raw
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase()
}

/// 结合 `/object_info` 的 `output_node` / `output` 判断终止节点类别。
///
/// 类名匹配只作为兜底；自定义输出节点（如 Image Saver）声明了
/// `output_node = true`，即使类名不含 `SaveImage` 也必须能识别。
fn classify_node_output(
    class_raw: &str,
    node: &Value,
    info_entry: Option<&Value>,
) -> NodeOutputKind {
    let class = class_raw.to_ascii_lowercase();
    // 已知 Image Saver：show_preview=false 时只写盘，不返回 ui.images。
    if matches!(
        normalized_node_key(class_raw).as_str(),
        "imagesaver" | "imagesaversimple"
    ) {
        let show_preview = node
            .get("inputs")
            .and_then(|inputs| inputs.get("show_preview"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        return if show_preview {
            NodeOutputKind::Image
        } else {
            NodeOutputKind::SavesOnly
        };
    }
    let looks_terminal = class.contains("save")
        || class.contains("preview")
        || class.contains("combine")
        || class.contains("export");
    if let Some(entry) = info_entry {
        let is_output = entry
            .get("output_node")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if is_output {
            let types = declared_output_types(entry);
            let non_image = types.iter().any(|kind| {
                matches!(
                    kind.as_str(),
                    "VIDEO" | "AUDIO" | "SOUND" | "MESH" | "GLTF" | "GLB" | "LATENT" | "3D"
                )
            });
            if non_image {
                return NodeOutputKind::NonImage;
            }
            if types.iter().any(|kind| kind == "IMAGE") {
                return NodeOutputKind::Image;
            }
            // 输出节点返回空或元数据字符串：类名明确是文本/媒体输出才排除；
            // 类名明确是图片输出才放行；其余只能判「无法确认」。
            if terminal_output_kind(&class) == Some(false) {
                return NodeOutputKind::NonImage;
            }
            if class.contains("image") || terminal_output_kind(&class) == Some(true) {
                return NodeOutputKind::Image;
            }
            return NodeOutputKind::Uncertain;
        }
        // 未声明 output_node，但输出类型明确是 IMAGE 且类名像终止节点。
        if looks_terminal
            && declared_output_types(entry)
                .iter()
                .any(|kind| kind == "IMAGE")
        {
            return NodeOutputKind::Image;
        }
    }
    match terminal_output_kind(&class) {
        Some(true) => NodeOutputKind::Image,
        Some(false) => NodeOutputKind::NonImage,
        None if looks_terminal => NodeOutputKind::Uncertain,
        None => NodeOutputKind::NotTerminal,
    }
}

/// 结合节点清单的输出家族识别（结构化版本）。
pub fn classify_output_family_with_info(
    graph: &Value,
    object_info: Option<&Value>,
) -> std::result::Result<(), OutputFamilyIssue> {
    let Some(nodes) = graph.as_object() else {
        return Err(OutputFamilyIssue::NoTerminal);
    };
    let mut image_outputs = 0usize;
    let mut non_image_outputs: Vec<String> = Vec::new();
    let mut saves_only_outputs: Vec<String> = Vec::new();
    let mut uncertain_outputs: Vec<String> = Vec::new();
    for node in nodes.values() {
        let class_raw = node
            .get("class_type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if class_raw.is_empty() {
            continue;
        }
        let entry = object_info.and_then(|info| info.get(class_raw));
        match classify_node_output(class_raw, node, entry) {
            NodeOutputKind::Image => image_outputs += 1,
            NodeOutputKind::NonImage => non_image_outputs.push(class_raw.to_ascii_lowercase()),
            NodeOutputKind::SavesOnly => saves_only_outputs.push(class_raw.to_ascii_lowercase()),
            NodeOutputKind::Uncertain => uncertain_outputs.push(class_raw.to_ascii_lowercase()),
            NodeOutputKind::NotTerminal => {}
        }
    }
    non_image_outputs.sort();
    non_image_outputs.dedup();
    saves_only_outputs.sort();
    saves_only_outputs.dedup();
    uncertain_outputs.sort();
    uncertain_outputs.dedup();
    if image_outputs == 0 {
        return Err(if !saves_only_outputs.is_empty() {
            OutputFamilyIssue::SavesOnly(saves_only_outputs)
        } else if !non_image_outputs.is_empty() {
            OutputFamilyIssue::Unsupported(non_image_outputs)
        } else if !uncertain_outputs.is_empty() {
            OutputFamilyIssue::Unconfirmed(uncertain_outputs)
        } else {
            OutputFamilyIssue::NoTerminal
        });
    }
    if !non_image_outputs.is_empty() {
        return Err(OutputFamilyIssue::Mixed {
            image: image_outputs,
            others: non_image_outputs,
        });
    }
    Ok(())
}

/// 兼容入口：没有节点清单时只按类名判断。
pub fn classify_output_family_detail(
    graph: &Value,
) -> std::result::Result<(), OutputFamilyIssue> {
    classify_output_family_with_info(graph, None)
}

/// 多参考图角色消歧：没有 Autogrow 槽位、但有多个 LoadImage 时，不能按节点
/// ID 顺序猜 base / mask / control / reference 角色；必须由 `taskContract.inputs`
/// 显式声明。单张参考图或存在 Autogrow 槽位时不受影响。
pub fn ensure_reference_roles(
    graph: &Value,
    explicit_image_slots: bool,
    requested_images: usize,
    declared_roles: Option<&Value>,
) -> std::result::Result<(), String> {
    if requested_images < 2 {
        return Ok(());
    }
    let Some(nodes) = graph.as_object() else {
        return Ok(());
    };
    let has_autogrow = nodes.values().any(|node| {
        node.get("inputs")
            .and_then(Value::as_object)
            .map(|inputs| inputs.keys().any(|key| key.starts_with("images.image_")))
            .unwrap_or(false)
    });
    if has_autogrow {
        return Ok(());
    }
    // 只有**用户显式**在 paramMap 里同时映射 image 与 image2 才算解歧；
    // 自动推导出来的 image/image2 不能用来证明角色已明确。
    if explicit_image_slots {
        return Ok(());
    }
    let loaders = image_input_paths(graph, None).len();
    if loaders < 2 {
        return Ok(());
    }
    // 只声明 role、不声明有效 `nodePath` 不算解歧：必须覆盖
    // `image` / `image2` … `imageN` 这些**具体槽位**，数量够但缺 image2
    // 仍然会让第二张图走自动映射。
    let declared_paths = declared_image_slot_map(declared_roles, graph).unwrap_or_default();
    let covers_all_slots = (0..requested_images).all(|index| {
        let semantic = if index == 0 {
            "image".to_string()
        } else {
            format!("image{}", index + 1)
        };
        declared_paths.contains_key(&semantic)
    });
    if covers_all_slots {
        return Ok(());
    }
    Err(format!(
        "this workflow has {loaders} LoadImage nodes and no autogrow slots; multiple \
         reference-image roles (base / mask / control / reference) are ambiguous — declare them \
         in the model's taskContract.inputs or pass a single reference image"
    ))
}

/// 发现契约时，任务槽位可改写普通映射，但不能重新开启 paramMap 显式关闭的输入。
pub fn merge_declared_image_slots(
    overrides: &mut HashMap<String, Vec<String>>,
    declared: HashMap<String, Vec<String>>,
) {
    for (name, paths) in declared {
        if !overrides.get(&name).is_some_and(Vec::is_empty) {
            overrides.insert(name, paths);
        }
    }
}

/// 内置文件名控件可离线验证。第三方节点不能仅靠类名包含 LoadImage 获得授权。
pub(super) fn builtin_image_loader(class: &str) -> bool {
    matches!(class, "LoadImage" | "LoadImageMask" | "LoadImageOutput")
}

pub(super) fn input_declaration<'a>(
    info: Option<&'a Value>,
    class: &str,
    name: &str,
) -> Option<&'a Value> {
    let input = info?.get(class)?.get("input")?;
    ["required", "optional"]
        .into_iter()
        .find_map(|section| input.get(section)?.get(name))
}

/// 只认普通字面量控件，不将强制连线、隐藏参数或损坏的声明降级为字符串。
pub(super) fn literal_widget(decl: &Value) -> bool {
    decl.as_array()
        .is_some_and(|items| (1..=2).contains(&items.len()))
        && decl.get(1).is_none_or(|opts| {
            opts.is_object()
                && ["forceInput", "rawLink", "hidden", "readOnly"]
                    .iter()
                    .all(|flag| opts.get(*flag).is_none_or(|v| v.as_bool() == Some(false)))
        })
}

pub(super) fn upload_marker(decl: &Value) -> bool {
    decl.get(1)
        .and_then(|opts| opts.get("image_upload"))
        .is_some()
}

fn filename_widget(decl: &Value) -> bool {
    let strings = |v: &Value| v.as_array().is_some_and(|a| a.iter().all(Value::is_string));
    literal_widget(decl)
        && (matches!(decl[0].as_str(), Some("STRING" | "COMBO")) || strings(&decl[0]))
        && decl[1].get("options").is_none_or(strings)
}

/// 发现的是可接收上传结果的控件，不是分配给它的角色。枚举快照不含新上传的文件。
pub(super) fn image_input(node: &Value, name: &str, info: Option<&Value>) -> bool {
    let Some(class) = node.get("class_type").and_then(Value::as_str) else {
        return false;
    };
    if !node["inputs"][name].is_string() {
        return false;
    }
    let declaration = input_declaration(info, class, name);
    if builtin_image_loader(class) && name == "image" {
        return declaration.is_none_or(filename_widget);
    }
    let Some(decl) = declaration else {
        return false;
    };
    // 上传只能替换文件名控件，不授予改写路径、凭据、输出配置或专用语义的权限。
    let field = name.rsplit('.').next().unwrap_or_default();
    let upload_name = matches!(
        name,
        "image"
            | "file"
            | "filename"
            | "image_file"
            | "image_filename"
            | "image_name"
            | "source_file"
            | "upload"
            | "upload_image"
    );
    if !upload_name && (super::profile::unsafe_key(name) || super::profile::unsafe_key(field))
        || matches!(
            field,
            "prompt"
                | "text"
                | "negative"
                | "seed"
                | "noise_seed"
                | "width"
                | "height"
                | "size"
                | "layout"
        )
    {
        return false;
    }
    filename_widget(decl)
        && decl[1].get("image_upload").and_then(Value::as_bool) == Some(true)
        && info
            .and_then(|i| i.get(class))
            .and_then(|e| e.get("output"))
            .and_then(Value::as_array)
            .is_some_and(|outputs| outputs.iter().any(|v| v == "IMAGE"))
}

pub(super) fn input_path(id: &str, name: &str) -> String {
    // 保留扁平键；真实键以 inputs 开头时需额外一层路径前缀。
    if name
        .split('.')
        .next()
        .is_some_and(|s| s.eq_ignore_ascii_case("inputs"))
    {
        format!("{id}.inputs.{name}")
    } else {
        format!("{id}.{name}")
    }
}

pub fn image_input_paths(graph: &Value, info: Option<&Value>) -> Vec<String> {
    let mut paths = Vec::new();
    for (id, node) in graph.as_object().into_iter().flatten() {
        if id.contains('.') || !super::profile::valid_segment(id) {
            continue;
        }
        for (name, _) in node["inputs"].as_object().into_iter().flatten() {
            if name.split('.').all(super::profile::valid_segment) && image_input(node, name, info) {
                paths.push(input_path(id, name));
            }
        }
    }
    paths.sort();
    paths
}

/// 旧版按槽位名定位图像连线；陌生上游还须确认实际输出索引和唯一上传控件。
fn linked_image_target(
    graph: &Value,
    info: Option<&Value>,
    class: &str,
    input: &str,
    value: &Value,
) -> Option<String> {
    let source = super::profile::link_source(value)?;
    let index = usize::try_from(value.get(1)?.as_u64()?).ok()?;
    let node = graph.get(source)?;
    let upstream = node.get("class_type")?.as_str()?;
    let image_link = input_declaration(info, class, input).map_or_else(
        || input.to_ascii_lowercase().contains("image"),
        |decl| decl[0] == "IMAGE",
    );
    if !image_link || source.contains('.') || !super::profile::valid_segment(source) {
        return None;
    }
    if builtin_image_loader(upstream) {
        return image_input(node, "image", info).then(|| format!("{source}.image"));
    }
    if info?.get(upstream)?.get("output")?.get(index)?.as_str()? != "IMAGE" {
        return None;
    }
    let mut fields = node
        .get("inputs")?
        .as_object()?
        .keys()
        .filter(|name| image_input(node, name, info));
    let name = fields.next()?;
    (fields.next().is_none() && name.split('.').all(super::profile::valid_segment))
        .then(|| input_path(source, name))
}

/// 把 `taskContract.inputs` 的显式 `nodePath` 变成真正的注入目标。
///
/// 仅仅「声明了 role」不足以放行：如果执行侧仍按 LoadImage 节点 ID 排序，
/// 声明为 base 的图可能被写进 mask 槽。这里校验并在执行时直接使用显式路径。
pub fn declared_image_slot_map(
    declared: Option<&Value>,
    graph: &Value,
) -> std::result::Result<HashMap<String, Vec<String>>, String> {
    declared_image_slot_map_with_info(declared, graph, None)
}

pub fn declared_image_slot_map_with_info(
    declared: Option<&Value>,
    graph: &Value,
    info: Option<&Value>,
) -> std::result::Result<HashMap<String, Vec<String>>, String> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    let Some(roles) = declared.and_then(Value::as_object) else {
        return Ok(map);
    };
    let mut used: HashMap<String, String> = HashMap::new();
    for (name, entry) in roles {
        if !super::policy::is_image_semantic(name) {
            continue;
        }
        let Some(path) = entry
            .get("nodePath")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|path| !path.is_empty())
        else {
            return Err(format!(
                "taskContract.inputs.`{name}` must declare a `nodePath` like \"9.image\""
            ));
        };
        let Some((node_id, input_name)) = split_node_input(path) else {
            return Err(format!(
                "taskContract.inputs.`{name}`.nodePath must be a dotted node input like \"9.image\""
            ));
        };
        if !path.split('.').all(super::profile::valid_segment) {
            return Err(format!(
                "taskContract.inputs.`{name}` has an invalid nodePath `{path}`"
            ));
        }
        let node = &graph[&node_id];
        let class = node["class_type"].as_str().unwrap_or_default();
        // 只解析真实扁平输入。read_path 的嵌套对象回退不用于授予上传权限。
        let target_path = if image_input(node, &input_name, info) {
            path.to_owned()
        } else {
            linked_image_target(graph, info, class, &input_name, &node["inputs"][&input_name])
                .ok_or_else(|| format!(
                    "taskContract.inputs.`{name}`.nodePath `{path}` is not a LoadImage input or a confirmed image upload; check object_info and the selected outputs"
                ))?
        };
        let role = entry.get("role");
        if (role.is_some() || !builtin_image_target(graph, &target_path))
            && role
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty())
        {
            return Err(format!(
                "taskContract.inputs.`{name}` requires an explicit image role"
            ));
        }
        let canonical = normalize_path(&target_path);
        if let Some(previous) = used.insert(canonical, name.clone()) {
            return Err(format!(
                "taskContract.inputs.`{name}` and `{previous}` point at the same image input `{target_path}`"
            ));
        }
        map.insert(name.clone(), vec![target_path]);
    }
    Ok(map)
}

/// 把点号键拆成「节点 id → inputs → 输入名」的段序列。
/// `6.text` 与 `6.inputs.text` 归一为同一路径。
fn canonical_segments(path: &str) -> Vec<String> {
    let parts: Vec<&str> = path
        .split('.')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() < 2 {
        return Vec::new();
    }
    let mut segments: Vec<String> = Vec::with_capacity(parts.len() + 1);
    segments.push(parts[0].to_string());
    if !parts[1].eq_ignore_ascii_case("inputs") {
        segments.push("inputs".to_string());
    }
    segments.extend(parts[1..].iter().map(|part| (*part).to_string()));
    segments
}

/// 归一化点号路径：`5.image` 与 `5.inputs.image` 指向同一个输入。
///
/// 参考图目标冲突检测必须用它作为 key，否则两个别名会绕过检查并互相覆盖。
pub fn normalize_path(path: &str) -> String {
    canonical_segments(path).join(".")
}

/// 原生数组输入不能写入能被 API 解释为节点连线的二元组。
pub fn would_inject_link(graph: &Value, target: &str, raw: &Value) -> bool {
    if !matches!(read_path(graph, target), Some(Value::Array(_) | Value::Object(_))) {
        return false;
    }
    let parsed = raw.as_str().and_then(|s| serde_json::from_str::<Value>(s).ok());
    super::profile::link_source(parsed.as_ref().unwrap_or(raw)).is_some()
}

/// 目标输入当前是否是连线（`[node_id, slot]`，含悬空连线）。
///
/// 语义参数与 `params` 覆盖都必须保留连线：直接写入会把连线替换成字面值，
/// 模型收不到上游输出，甚至提交失败。
pub fn is_link_target(graph: &Value, path: &str) -> bool {
    // 悬空连线仍是连线；不要因上游被裁剪或尚未安装就将它当作字面量。
    read_path(graph, path).and_then(super::profile::link_source).is_some()
}

/// 旧模板仅对内置加载器保留无角色映射；新控件不能借用这个例外。
pub fn builtin_image_target(graph: &Value, path: &str) -> bool {
    split_node_input(path)
        .is_some_and(|(id, name)| name == "image" && image_input(&graph[&id], &name, None))
}

/// 校验声明本身，供裁剪前的批量校验和裁剪后的实际执行共用。
pub(crate) fn task_image_slots(
    graph: &Value,
    info: Option<&Value>,
    task: Option<&Value>,
) -> std::result::Result<HashMap<String, Vec<String>>, String> {
    let inputs = task.and_then(|t| t.get("inputs"));
    if inputs.is_some_and(|v| !v.is_object()) {
        return Err("taskContract.inputs must be an object".into());
    }
    if inputs
        .and_then(Value::as_object)
        .is_some_and(|fields| fields.keys().any(|name| name.starts_with("image_")))
    {
        return Err("taskContract.inputs uses image, image2, ...; do not use image_N".into());
    }
    let slots = declared_image_slot_map_with_info(inputs, graph, info)?;
    let profile = task.and_then(|t| t.get("profile")).is_some();
    for index in 1..=slots.len() {
        let name = if index == 1 {
            "image".to_owned()
        } else {
            format!("image{index}")
        };
        if !slots.contains_key(&name)
            || (profile
                && inputs
                    .and_then(|i| i.get(&name))
                    .and_then(|entry| entry.get("role"))
                    .and_then(Value::as_str)
                    .is_none_or(|s| s.trim().is_empty()))
        {
            return Err(format!("taskContract.inputs requires contiguous image slots with role and nodePath; check `{name}`"));
        }
    }
    if profile
        && slots.is_empty()
        && matches!(
            task.and_then(|t| t.get("operation"))
                .and_then(Value::as_str),
            Some("upscale" | "process" | "edit" | "i2i")
        )
    {
        return Err(
            "image profiles require taskContract.inputs.image with role and nodePath".into(),
        );
    }
    Ok(slots)
}

/// 新预设必须覆盖所有可达上传输入，不能留下模板图。此检查不得在完整原图上做。
pub(super) fn scoped_image_slots(
    graph: &Value,
    info: Option<&Value>,
    task: Option<&Value>,
) -> std::result::Result<HashMap<String, Vec<String>>, String> {
    let slots = task_image_slots(graph, info, task)?;
    if task.and_then(|t| t.get("profile")).is_some() {
        let bound: std::collections::HashSet<_> = slots
            .values()
            .flatten()
            .map(|p| normalize_path(p))
            .collect();
        if image_input_paths(graph, info)
            .iter()
            .any(|path| !bound.contains(&normalize_path(path)))
        {
            return Err("taskContract.inputs requires an explicit role and nodePath for every reachable image".into());
        }
    }
    Ok(slots)
}

/// 点号键 → `(节点 id, 输入名)`；`5.image` 与 `5.inputs.image` 归一为同一输入。
pub(super) fn split_node_input(path: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = path
        .split('.')
        .filter(|part| !part.trim().is_empty())
        .collect();
    let node_id = parts.first()?.to_string();
    let input_name = if parts
        .get(1)
        .map(|part| part.eq_ignore_ascii_case("inputs"))
        .unwrap_or(false)
    {
        parts[2..].join(".")
    } else {
        parts[1..].join(".")
    };
    if input_name.is_empty() {
        return None;
    }
    Some((node_id, input_name))
}

/// 点号键在 `/object_info` 的 required/optional 中是否声明。
///
/// 用于允许「图里没存、但节点定义支持」的合法可选输入（如
/// `MOSSLayoutBoard.strict`），同时拦住拼错的可选键。
pub fn input_declared_in_object_info(
    object_info: Option<&Value>,
    graph: &Value,
    path: &str,
) -> bool {
    let Some(info) = object_info else {
        return false;
    };
    let Some((node_id, input_name)) = split_node_input(path) else {
        return false;
    };
    let Some(class_type) = graph
        .get(&node_id)
        .and_then(|node| node.get("class_type"))
        .and_then(Value::as_str)
    else {
        return false;
    };
    let Some(input) = info.get(class_type).and_then(|node| node.get("input")) else {
        return false;
    };
    ["required", "optional"].iter().any(|section| {
        input
            .get(*section)
            .and_then(|declared| declared.get(&input_name))
            .is_some()
    })
}

/// 节点输入的技术边界（来自 `/object_info`）：标量类型、枚举、min/max/step。
///
/// 只描述引擎声明的硬约束；Agent 权限（exposure）由 `policy` 单独负责，
/// 两者同时满足才允许写入。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct InputBounds {
    pub scalar: Option<crate::comfyui::policy::ScalarKind>,
    pub options: Option<Vec<String>>,
    /// 枚举选项是否完整可信；`false` = 只解析出一部分或声明形状未知。
    pub options_complete: bool,
    /// 声明看起来是枚举，但无法可靠解析（区别于「确实没有任何可选值」）。
    pub options_unknown: bool,
    pub min: Option<f64>,
    pub max: Option<f64>,
    /// 精确整数边界：seed 级别的 u64 在 f64 比较中会丢精度。
    pub min_int: Option<i128>,
    pub max_int: Option<i128>,
    pub step: Option<f64>,
}

fn number_field(config: &serde_json::Map<String, Value>, key: &str) -> Option<f64> {
    match config.get(key) {
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::String(text)) => text.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn int_field(config: &serde_json::Map<String, Value>, key: &str) -> Option<i128> {
    match config.get(key) {
        Some(Value::Number(number)) => number
            .as_i64()
            .map(i128::from)
            .or_else(|| number.as_u64().map(i128::from)),
        Some(Value::String(text)) => text.trim().parse::<i128>().ok(),
        _ => None,
    }
}

/// 枚举解析结果：Known = 完整；Partial = 只认出一部分；Unknown = 形状不认识。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ComboParse {
    Known,
    Partial,
    Unknown,
}

/// 解析枚举选项。**不能把解析失败当成空列表**：空列表是「本机确实没有
/// 可选值」，解析失败必须单独标成 Unknown。
fn parse_combo_options(value: Option<&Value>) -> (Vec<String>, ComboParse) {
    let Some(items) = value.and_then(Value::as_array) else {
        return (Vec::new(), ComboParse::Unknown);
    };
    if items.is_empty() {
        return (Vec::new(), ComboParse::Known);
    }
    let mut values = Vec::new();
    let mut recognized = 0usize;
    for item in items {
        let text = match item {
            Value::String(text) => Some(text.as_str()),
            // ComfyUI 0.4x 的 DynamicCombo 选项是 `{key, inputs}` 对象。
            Value::Object(object) => object
                .get("key")
                .or_else(|| object.get("name"))
                .and_then(Value::as_str),
            _ => None,
        };
        if let Some(text) = text {
            values.push(text.to_string());
            recognized += 1;
        }
    }
    let parse = if recognized == 0 {
        ComboParse::Unknown
    } else if recognized == items.len() {
        ComboParse::Known
    } else {
        ComboParse::Partial
    };
    (values, parse)
}

fn apply_combo_parse(bounds: &mut InputBounds, value: Option<&Value>) {
    let (values, parse) = parse_combo_options(value);
    match parse {
        ComboParse::Known => {
            bounds.options = Some(values);
            bounds.options_complete = true;
            bounds.options_unknown = false;
            bounds.scalar = Some(crate::comfyui::policy::ScalarKind::String);
        }
        ComboParse::Partial => {
            bounds.options = Some(values);
            bounds.options_complete = false;
            bounds.options_unknown = false;
            bounds.scalar = Some(crate::comfyui::policy::ScalarKind::String);
        }
        ComboParse::Unknown => {
            bounds.options = None;
            bounds.options_complete = false;
            bounds.options_unknown = true;
        }
    }
}

/// 读取某个点号键的节点输入声明；节点 / 输入未声明时返回 None。
pub fn input_bounds(object_info: Option<&Value>, graph: &Value, path: &str) -> Option<InputBounds> {
    let info = object_info?;
    let (node_id, input_name) = split_node_input(path)?;
    let class_type = graph
        .get(&node_id)
        .and_then(|node| node.get("class_type"))
        .and_then(Value::as_str)?;
    let declaration = input_declaration(Some(info), class_type, &input_name)?;
    // ComfyUI 的声明是 `[<type-or-options>, {options}]`；旧式 COMBO 把选项放第一位。
    let declaration = declaration.as_array()?;
    let mut bounds = InputBounds {
        options_complete: true,
        ..Default::default()
    };
    let mut expects_options = false;
    match declaration.first()? {
        Value::String(kind) => {
            let kind = kind.trim().to_ascii_uppercase();
            bounds.scalar = match kind.as_str() {
                "INT" => Some(crate::comfyui::policy::ScalarKind::Integer),
                "FLOAT" => Some(crate::comfyui::policy::ScalarKind::Float),
                "STRING" => Some(crate::comfyui::policy::ScalarKind::String),
                "BOOLEAN" => Some(crate::comfyui::policy::ScalarKind::Boolean),
                _ => None,
            };
            if kind == "COMBO" || kind.starts_with("COMFY_DYNAMICCOMBO") {
                expects_options = true;
                // COMBO 的旧式选项可能直接放在第二位；否则留给 config.options。
                if declaration.get(1).is_some_and(Value::is_array) {
                    apply_combo_parse(&mut bounds, declaration.get(1));
                }
            }
        }
        Value::Array(_) => {
            expects_options = true;
            apply_combo_parse(&mut bounds, declaration.first());
        }
        _ => {}
    }
    if let Some(config) = declaration.get(1).and_then(Value::as_object) {
        bounds.min = number_field(config, "min");
        bounds.max = number_field(config, "max");
        bounds.min_int = int_field(config, "min");
        bounds.max_int = int_field(config, "max");
        bounds.step = number_field(config, "step");
        // COMBO 的选项也可能写在 `{options: [...]}` 里。
        if bounds.options.is_none() && !bounds.options_unknown && config.contains_key("options") {
            apply_combo_parse(&mut bounds, config.get("options"));
        }
    }
    // 上传控件的旧式 COMBO 在技术上仍只接受文件名字符串。跳过过期枚举不跳过类型。
    if image_input(&graph[&node_id], &input_name, Some(info)) {
        bounds.scalar = Some(crate::comfyui::policy::ScalarKind::String);
    }
    // 声明明确是枚举，却一个选项也没解析出来：标记为 Unknown，
    // 不能伪装成本机「空清单」。
    if expects_options && bounds.options.is_none() && !bounds.options_unknown {
        apply_combo_parse(&mut bounds, None);
    }
    Some(bounds)
}

/// 按节点声明校验一个将被写入的值。
///
/// `skip_options` 用于参考图槽位：上传后的文件名不在 120 秒缓存的
/// `/object_info` 里，按枚举校验会把刚上传的图误判成非法。
pub fn check_input_bounds(
    bounds: &InputBounds,
    value: &Value,
    label: &str,
    skip_options: bool,
) -> Option<String> {
    if let Some(kind) = bounds.scalar {
        if let Some(problem) = crate::comfyui::policy::check_scalar(kind, value) {
            return Some(format!("`{label}` {problem}"));
        }
    }
    if !skip_options && bounds.options_complete {
        if let (Some(options), Some(text)) = (&bounds.options, value.as_str()) {
            if !options.iter().any(|option| option == text) {
                return Some(format!(
                    "`{label}` must be one of [{}], got `{text}`",
                    options.join(", ")
                ));
            }
        }
    }
    // 整数走 i128 精确比较：u64 量级的 seed 不能因为 f64 丢精度而绕过
    // min/max/step（`u64::MAX` 与 max=u64::MAX 必须判等）。
    let value_int = value
        .as_i64()
        .map(i128::from)
        .or_else(|| value.as_u64().map(i128::from));
    if let Some(integer) = value_int {
        let min_int = bounds
            .min_int
            .or_else(|| bounds.min.map(|min| min as i128));
        if let Some(min) = min_int {
            if integer < min {
                return Some(format!("`{label}` must be >= {min}, got {integer}"));
            }
        }
        let max_int = bounds
            .max_int
            .or_else(|| bounds.max.map(|max| max as i128));
        if let Some(max) = max_int {
            if integer > max {
                return Some(format!("`{label}` must be <= {max}, got {integer}"));
            }
        }
        if let Some(step) = bounds.step.filter(|step| *step >= 1.0) {
            let step = step as i128;
            let base = min_int.unwrap_or(0);
            if (integer - base) % step != 0 {
                return Some(format!(
                    "`{label}` must align to step {step} from {base}, got {integer}"
                ));
            }
        }
        return None;
    }
    // 非整数（FLOAT）：f64 比较 + 容差 step。
    let Some(number) = value.as_f64() else {
        return None;
    };
    const EXACT_LIMIT: f64 = 9_007_199_254_740_992.0;
    if let Some(min) = bounds.min {
        if min.abs() <= EXACT_LIMIT && number < min {
            return Some(format!("`{label}` must be >= {min}, got {number}"));
        }
    }
    if let Some(max) = bounds.max {
        if max.abs() <= EXACT_LIMIT && number > max {
            return Some(format!("`{label}` must be <= {max}, got {number}"));
        }
    }
    let Some(step) = bounds.step.filter(|step| *step > 0.0) else {
        return None;
    };
    let base = bounds.min.unwrap_or(0.0);
    let ratio = (number - base) / step;
    let remainder = (ratio - ratio.round()).abs();
    if remainder > 1e-6 {
        return Some(format!(
            "`{label}` must align to step {step} from {base}, got {number}"
        ));
    }
    None
}

/// `params` 值的写入形态：对象 / 数组会被序列化成 JSON 文本（与
/// `apply_extra_params` 一致），校验必须针对最终写入值而不是原始形状。
pub fn serialize_param_value(value: &Value) -> Value {
    match value {
        Value::Object(_) | Value::Array(_) => Value::String(value.to_string()),
        other => other.clone(),
    }
}

/// Workflow Readiness：工作流引用、但 `/object_info` 里不存在的节点类。
///
/// 只做只读诊断，不自动安装节点；空数组表示已知节点全部可用。
pub fn missing_node_classes(graph: &Value, object_info: &Value) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    let Some(nodes) = graph.as_object() else {
        return missing;
    };
    for node in nodes.values() {
        let Some(class) = node.get("class_type").and_then(Value::as_str) else {
            continue;
        };
        if class.trim().is_empty() || object_info.get(class).is_some() {
            continue;
        }
        missing.push(class.to_string());
    }
    missing.sort();
    missing.dedup();
    missing
}

/// Workflow Readiness：模板里引用的**资源文件**是否装在本机。
///
/// 只检查节点声明为 combo 的模型类输入（checkpoint / unet / vae / clip / lora）。
/// 参考图、视频、音频这些运行时上传的媒体不参与，否则每份示例模板都会因为
/// 模板里的示例文件名不存在而误报「未就绪」。只做只读诊断，不自动下载。
const MODEL_FILE_EXTENSIONS: &[&str] = &[
    ".safetensors",
    ".sft",
    ".ckpt",
    ".pt",
    ".pth",
    ".bin",
    ".gguf",
    ".onnx",
    ".pkl",
    ".engine",
];

fn skip_model_input_check(class: &str, name: &str) -> bool {
    class.is_empty()
        || class.contains("LoadImage")
        || class.contains("LoadVideo")
        || class.contains("LoadAudio")
        || name == "image"
        || name == "video"
        || name == "audio"
        || name.contains("text")
}

/// 是否**确认**该输入是模型资源：文件名扩展名、输入名或加载器类名至少一项命中。
///
/// 普通枚举（缩放模式、采样器、输出格式）不该被当成模型文件。
fn is_model_resource(class: &str, name: &str, options: &[String]) -> bool {
    let class = class.to_ascii_lowercase();
    let name = name.to_ascii_lowercase();
    let name_hint = [
        "ckpt",
        "checkpoint",
        "lora",
        "vae",
        "unet",
        "clip_name",
        "control_net",
        "controlnet",
        "model_name",
        "ipadapter",
        "upscale_model",
        "style_model",
        "gligen",
        "diffusion_model",
    ]
    .iter()
    .any(|hint| name.contains(hint));
    let class_hint = [
        "checkpointloader",
        "loraloader",
        "vaeloader",
        "unetloader",
        "controlloader",
        "upscaleloader",
        "clipvisionloader",
        "ipadapter",
        "modelloader",
    ]
    .iter()
    .any(|hint| class.contains(hint));
    // 加载器类名不能给整个节点一刀切：`UNETLoader.weight_dtype` 只是精度选项。
    // 类名证据必须叠加「具体输入名像文件」才成立。
    let loader_input_hint = class_hint
        && (name.ends_with("_name")
            || name.ends_with("_file")
            || name == "name"
            || name == "file");
    let file_hint = options.iter().any(|option| {
        let option = option.to_ascii_lowercase();
        MODEL_FILE_EXTENSIONS
            .iter()
            .any(|extension| option.ends_with(extension))
    });
    name_hint || loader_input_hint || file_hint
}

/// 模型文件检查的结构化结果：确认缺失 vs 无法确认，不能混为一谈。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ModelFileScan {
    pub missing: Vec<String>,
    pub unverified: Vec<String>,
}

pub fn scan_model_files(graph: &Value, object_info: &Value) -> ModelFileScan {
    let mut scan = ModelFileScan::default();
    let Some(nodes) = graph.as_object() else {
        return scan;
    };
    for (node_id, node) in nodes {
        let class = node
            .get("class_type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let Some(inputs) = node.get("inputs").and_then(Value::as_object) else {
            continue;
        };
        for (name, value) in inputs {
            if skip_model_input_check(class, name) || image_input(node, name, Some(object_info)) {
                continue;
            }
            let Some(text) = value.as_str() else {
                continue;
            };
            if text.trim().is_empty() {
                continue;
            }
            let path = format!("{node_id}.{name}");
            let Some(bounds) = input_bounds(Some(object_info), graph, &path) else {
                if is_model_resource(class, name, &[]) {
                    scan.unverified.push(format!(
                        "{class}.{name} = {text} (input declaration unavailable)"
                    ));
                }
                continue;
            };
            let options = bounds.options.as_deref().unwrap_or(&[]);
            if !is_model_resource(class, name, options) {
                continue;
            }
            let label = format!("{class}.{name} = {text}");
            match bounds.options.as_ref() {
                Some(options) if bounds.options_complete => {
                    if !options.iter().any(|option| option == text) {
                        scan.missing.push(format!("{label} (not installed)"));
                    }
                }
                // 解析失败 / 只解析出一部分：说「无法确认」，不能说没装。
                _ => scan.unverified.push(format!("{label} (options unverified)")),
            }
        }
    }
    scan.missing.sort();
    scan.missing.dedup();
    scan.unverified.sort();
    scan.unverified.dedup();
    scan
}

pub fn missing_model_files(graph: &Value, object_info: &Value) -> Vec<String> {
    scan_model_files(graph, object_info).missing
}

/// 普通枚举值不在当前选项内：报具体参数，不混进「缺模型」。
pub fn invalid_option_values(graph: &Value, object_info: &Value) -> Vec<String> {
    let mut invalid: Vec<String> = Vec::new();
    let Some(nodes) = graph.as_object() else {
        return invalid;
    };
    for (node_id, node) in nodes {
        let class = node
            .get("class_type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let Some(inputs) = node.get("inputs").and_then(Value::as_object) else {
            continue;
        };
        for (name, value) in inputs {
            if skip_model_input_check(class, name) || image_input(node, name, Some(object_info)) {
                continue;
            }
            let Some(text) = value.as_str() else {
                continue;
            };
            if text.trim().is_empty() {
                continue;
            }
            let path = format!("{node_id}.{name}");
            let Some(bounds) = input_bounds(Some(object_info), graph, &path) else {
                continue;
            };
            if !bounds.options_complete {
                continue;
            }
            let Some(options) = bounds.options.as_ref() else {
                continue;
            };
            if is_model_resource(class, name, options) {
                continue;
            }
            if !options.iter().any(|option| option == text) {
                invalid.push(format!("{class}.{name} = {text} (not in current options)"));
            }
        }
    }
    invalid.sort();
    invalid.dedup();
    invalid
}

/// 写入一个语义参数（可能落到多个节点输入）；返回所有已注入的规范化路径。
pub fn set_value(
    graph: &mut Value,
    paths: Option<&Vec<String>>,
    value: Value,
    label: &str,
    warnings: &mut Vec<String>,
) -> Vec<String> {
    let Some(paths) = paths else {
        warnings.push(format!("paramMap has no \"{label}\" entry; skipped"));
        return Vec::new();
    };
    if paths.is_empty() {
        // 显式关闭（工作流里已固定，不允许覆盖）
        return Vec::new();
    }
    let mut injected: Vec<String> = Vec::with_capacity(paths.len());
    for path in paths {
        let segments = canonical_segments(path);
        if segments.len() < 3 {
            warnings.push(format!(
                "paramMap \"{label}\" -> \"{path}\" must be a dotted node key like \"6.text\"; skipped"
            ));
            continue;
        }
        if is_link_target(graph, path) {
            warnings.push(format!(
                "paramMap \"{label}\" -> \"{path}\" targets a link; wiring was preserved"
            ));
            continue;
        }
        if set_value_at(graph, &segments, value.clone(), path, false, warnings) {
            injected.push(segments.join(".").to_ascii_lowercase());
        }
    }
    injected
}

/// 递归下钻写入。
///
/// `create_missing = true` 时允许在**已存在的节点**下补一个新的输入键
/// （显式 `params` 覆盖可选输入，如布局工作流的 `strict` / `on_overflow`）；
/// 语义参数（prompt/seed/width…）走严格模式，避免把参数写到错误节点还不知道。
fn set_value_at(
    root: &mut Value,
    segments: &[String],
    value: Value,
    full_path: &str,
    create_missing: bool,
    warnings: &mut Vec<String>,
) -> bool {
    let Some(first) = segments.first() else {
        return false;
    };
    let Some(object) = root.as_object_mut() else {
        warnings.push(format!(
            "workflow path \"{full_path}\" hits a non-object node; skipped"
        ));
        return false;
    };
    if segments.len() == 1 {
        if !object.contains_key(first) {
            if !create_missing {
                warnings.push(format!("workflow has no \"{full_path}\"; skipped"));
                return false;
            }
            warnings.push(format!(
                "workflow has no optional input \"{full_path}\"; created it from params"
            ));
        }
        object.insert(first.clone(), value);
        return true;
    }
    // Autogrow / 动态输入的真实键可能含点号（`inputs["images.image_1"]`）。
    // 当剩余段拼起来正好是当前对象已存在的键时，优先按扁平键写入；硬拆成
    // 嵌套对象会被 ComfyUI 静默忽略（输入收不到，出图退化成默认行为）。
    if segments.len() >= 2 {
        let flat = segments.join(".");
        if object.contains_key(&flat) {
            object.insert(flat, value);
            return true;
        }
    }
    let Some(next) = object.get_mut(first) else {
        warnings.push(format!("workflow has no \"{full_path}\"; skipped"));
        return false;
    };
    set_value_at(next, &segments[1..], value, full_path, create_missing, warnings)
}

/// 合并 `params` 里的自定义节点参数。
///
/// 键有两种写法：
/// - **点号键**：`"7.steps"` / `"20.layout"`，直接落到该输入；
/// - **语义名**：`"layout"` / `"strict"`，按渠道 `paramMap` 映射到路径。
///
/// 值是对象 / 数组时自动序列化成 JSON 文本（`MOSSLayoutBoard.layout` 这类
/// 声明为 STRING 但要求 JSON 的输入就靠它）。
pub fn apply_extra_params(
    graph: &mut Value,
    extra: Option<&serde_json::Map<String, Value>>,
    param_map: &HashMap<String, Vec<String>>,
    injected: &[String],
    warnings: &mut Vec<String>,
) {
    let Some(extra) = extra else {
        return;
    };
    for (key, raw_value) in extra {
        if RESERVED_EXTRA_KEYS.contains(&key.as_str()) {
            continue;
        }
        let value = serialize_param_value(raw_value);
        let direct = canonical_segments(key);
        let targets: Vec<String> = if direct.len() >= 3 {
            vec![key.clone()]
        } else if let Some(mapped) = param_map.get(key) {
            mapped.clone()
        } else {
            warnings.push(format!(
                "params key \"{key}\" is neither a dotted workflow key (\"7.steps\") nor a mapped semantic name; skipped"
            ));
            continue;
        };
        for target in targets {
            let segments = canonical_segments(&target);
            if segments.len() < 3 {
                warnings.push(format!(
                    "params target \"{target}\" is not a dotted node key; skipped"
                ));
                continue;
            }
            if injected
                .iter()
                .any(|path| *path == segments.join(".").to_ascii_lowercase())
            {
                // 工具已注入该路径（prompt / negative / seed / width / height / image）。
                // 不能静默丢弃 params：值不同时必须告诉调用方实际生效的是哪一个。
                if is_link_target(graph, &target) {
                    continue;
                }
                if read_path(graph, &target) != Some(&value) {
                    warnings.push(format!(
                        "params target \"{target}\" is also set by a top-level parameter; the top-level value is used and the params value was ignored"
                    ));
                }
                continue;
            }
            if is_link_target(graph, &target) {
                warnings.push(format!(
                    "params target \"{target}\" is wired to another node; wiring was preserved"
                ));
                continue;
            }
            // JSON 文本槽保持字符串；原生容器槽保留 JSON 类型，且不能新建连线。
            let write = match read_path(graph, &target) {
                Some(Value::Object(_) | Value::Array(_)) => {
                    let parsed = raw_value.as_str().and_then(|s| serde_json::from_str::<Value>(s).ok());
                    let structured = parsed.as_ref().unwrap_or(raw_value);
                    if super::profile::link_source(structured).is_some() {
                        warnings.push(format!("params target `{target}` cannot introduce a node link"));
                        continue;
                    }
                    structured.clone()
                }
                _ => value.clone(),
            };
            set_value_at(graph, &segments, write, &target, true, warnings);
        }
    }
}

/// 一次执行产出的媒体（图片与视频分开）。
///
/// ComfyUI 把**视频也放在 `ui.images` 键里**（`SaveVideo` / `SaveWEBM` /
/// `PreviewVideo` 都这么做，并附带 `animated: true`），VHS 系列则用 `gifs` 键。
/// 以前只按 `images` 键收、且回传时按扩展名猜 mime（未知一律 `image/png`），
/// 结果是 mp4 被当成 PNG 交给 UI —— 一张裂图，还骗过了「生成成功」的判断。
#[derive(Debug, Default)]
pub struct OutputMedia {
    /// 可当图片回传的产物（含 gif / 动画 webp）。
    pub images: Vec<Value>,
    /// 与 images 同序；不把引擎返回的文件路径混入产物摘要。
    pub image_nodes: Vec<String>,
    /// 视频产物引用：只报文件名，不下载（本版本不回传视频字节）。
    pub videos: Vec<Value>,
    /// `images` 中包含 temp 预览图（自动回退或显式选中）。
    pub used_preview: bool,
    /// 产物来自 `gifs` 键（VHS 的 SaveAnimated* 系列）。
    pub from_gifs_key: bool,
}

/// 按扩展名判定输出引用是不是视频。
pub fn is_video_output(reference: &Value) -> bool {
    let name = reference
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("");
    matches!(
        name.rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "mp4" | "webm" | "mov" | "mkv" | "avi" | "m4v"
    )
}

/// 从 history entry 的 outputs 里收集产物，按图片 / 视频分类。
///
/// `SaveImage` 的产物 `type=output`，`PreviewImage` 的产物 `type=temp`。
/// 优先只收最终产物；只有工作流完全没有 SaveImage 时才回退 temp，并把
/// 「拿到的是预览图」告知调用方，避免把临时图当成成品。
pub fn collect_output_media(outputs: Option<&Value>) -> OutputMedia {
    collect_selected_media(outputs, &[])
}

/// 显式选择按 nodeIds 顺序返回，缺失节点绝不回退到其它节点。
pub fn collect_selected_media(outputs: Option<&Value>, node_ids: &[String]) -> OutputMedia {
    let mut media = OutputMedia::default();
    let Some(nodes) = outputs.and_then(Value::as_object) else {
        return media;
    };
    let mut preview_images = Vec::new();
    let mut preview_nodes = Vec::new();
    let selected: Vec<_> = if node_ids.is_empty() {
        nodes.iter().collect()
    } else {
        node_ids.iter().filter_map(|id| nodes.get(id).map(|node| (id, node))).collect()
    };
    // `gifs` 是 VHS 的动图/视频键：有些版本只写这个键，完全不写 `images`。
    for (node_id, node_output) in selected {
        for key in ["images", "gifs"] {
            let Some(list) = node_output.get(key).and_then(Value::as_array) else {
                continue;
            };
            for reference in list {
                let has_name = reference
                    .get("filename")
                    .and_then(Value::as_str)
                    .map(|name| !name.trim().is_empty())
                    .unwrap_or(false);
                if !has_name {
                    continue;
                }
                if is_video_output(reference) {
                    media.videos.push(reference.clone());
                    continue;
                }
                if key == "gifs" {
                    media.from_gifs_key = true;
                }
                let preview = reference.get("type").and_then(Value::as_str) == Some("temp");
                // 仅自动选择时暂存预览；显式混选时按指定顺序保留全部图片。
                if preview && node_ids.is_empty() {
                    preview_images.push(reference.clone());
                    preview_nodes.push(node_id.clone());
                    continue;
                }
                media.used_preview |= preview;
                media.images.push(reference.clone());
                media.image_nodes.push(node_id.clone());
            }
        }
    }
    if media.images.is_empty() && !preview_images.is_empty() {
        media.images = preview_images;
        media.image_nodes = preview_nodes;
        media.used_preview = true;
    }
    media
}

/// 只要图片引用的旧接口（历史统计用），保持原语义。
pub fn collect_output_images(outputs: Option<&Value>) -> (Vec<Value>, bool) {
    let media = collect_output_media(outputs);
    (media.images, media.used_preview)
}

/// history entry 里的执行错误（`status.status_str == "error"`）。
pub fn entry_error(entry: &Value) -> Option<String> {
    let status = entry.get("status")?;
    let status_str = status
        .get("status_str")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !status_str.eq_ignore_ascii_case("error") {
        return None;
    }
    let messages = status
        .get("messages")
        .map(|value| value.to_string())
        .unwrap_or_default();
    Some(if messages.is_empty() || messages == "null" {
        "workflow execution failed".to_string()
    } else {
        messages
    })
}

#[path = "output_image.rs"]
mod output_image;
pub use output_image::OutputImage;

/// 兼容旧调用；无法识别的字节不生成图片块。
pub fn image_block(bytes: &[u8], _filename: &str) -> Value {
    OutputImage::decode(bytes, "", false).map_or(Value::Null, |(_, block)| block)
}

/// 工作流文本上限（2 MB）：防止把超大文件读进内存。
pub const MAX_WORKFLOW_BYTES: usize = 2 * 1024 * 1024;

/// 工作流库目录：`<userData>/comfyui-workflows`（与 snowapp.db 同级）。
///
/// 前端只保存**逻辑标识**（库里的文件名 / ComfyUI 画布工作流名 / 内联 JSON），
/// 真实路径一律在这里解析 —— 换机器、换安装目录都不用改配置。
pub fn library_dir() -> Result<std::path::PathBuf> {
    let info = crate::storage::initialize_app_storage()?;
    let database = std::path::PathBuf::from(info.database_path);
    let root = database
        .parent()
        .map(std::path::Path::to_path_buf)
        .unwrap_or_else(|| std::path::PathBuf::from("."));
    let dir = root.join("comfyui-workflows");
    std::fs::create_dir_all(&dir).map_err(|error| {
        Error::from_reason(format!("Failed to create workflow library: {error}"))
    })?;
    Ok(dir)
}

/// 把「逻辑标识」解析为磁盘上的工作流文件。
///
/// 依次尝试：
/// 1. 绝对路径（必须是 `.json`，且拒绝 `..` 穿越）；
/// 2. 工作流库内的文件名（`anima-t2i.api.json`）；
/// 3. 工作流库内自动补后缀（`anima-t2i` → `.api.json` / `.json`）。
///
/// 返回 `None` 表示这不是本地文件标识（可能是 ComfyUI 画布工作流名，由调用方走 API 拉取）。
///
/// 绝对路径不锁死在库目录（老配置与用户自备工作流要用），改由
/// `read_workflow_text` 校验内容必须是 API 格式工作流 —— 只读工具不能变成
/// 「读本机任意 JSON」的通道。
pub fn resolve_workflow_path(identifier: &str) -> Option<std::path::PathBuf> {
    let trimmed = identifier.trim();
    if trimmed.is_empty() || trimmed.starts_with('{') {
        return None;
    }
    if trimmed.contains("..") {
        return None;
    }
    let direct = std::path::PathBuf::from(trimmed);
    if direct.is_absolute() {
        return if trimmed.ends_with(".json") && direct.is_file() {
            Some(direct)
        } else {
            None
        };
    }
    let dir = library_dir().ok()?;
    let mut candidates = vec![dir.join(trimmed)];
    for suffix in [".api.json", ".json"] {
        candidates.push(dir.join(format!("{trimmed}{suffix}")));
    }
    candidates.into_iter().find(|path| path.is_file())
}

/// 读到的内容必须像 ComfyUI API 格式工作流：对象，且至少一个节点声明了
/// `class_type`。
///
/// `comfyui-describe` / `comfyui-validate` 是免审批的只读工具，不做形状校验
/// 的话，本机任意 JSON（含密钥的配置文件）都能被读进来并回显到契约的
/// `example` 字段里。
fn looks_like_api_workflow(text: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    let Some(nodes) = value.as_object() else {
        return false;
    };
    nodes
        .values()
        .any(|node| node.get("class_type").and_then(Value::as_str).is_some())
}

/// 读取工作流：内联 JSON 文本，或逻辑标识 / 路径（有大小上限、扩展名受限）。
pub fn read_workflow_text(raw: &str) -> Result<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(Error::from_reason("ComfyUI workflow is empty"));
    }
    // 内联 JSON：直接返回原文。
    if raw.starts_with('{') {
        return Ok(raw.to_string());
    }
    let path = resolve_workflow_path(raw).ok_or_else(|| {
        Error::from_reason(format!(
            "ComfyUI workflow \"{raw}\" was not found in the workflow library ({}). Bind it by file name from the workflow picker, or copy the .json into that directory.",
            library_dir()
                .map(|dir| dir.join("").to_string_lossy().to_string())
                .unwrap_or_else(|_| "unknown directory".to_string())
        ))
    })?;
    let display = path.to_string_lossy().to_string();
    let metadata = std::fs::metadata(&path).map_err(|error| {
        Error::from_reason(format!(
            "Failed to read ComfyUI workflow file \"{display}\": {error}"
        ))
    })?;
    if metadata.len() as usize > MAX_WORKFLOW_BYTES {
        return Err(Error::from_reason(format!(
            "ComfyUI workflow file \"{display}\" is {} bytes (limit {MAX_WORKFLOW_BYTES})",
            metadata.len()
        )));
    }
    let text = std::fs::read_to_string(&path).map_err(|error| {
        Error::from_reason(format!(
            "Failed to read ComfyUI workflow file \"{display}\": {error}"
        ))
    })?;
    // 绝对路径允许指向库外，但内容必须是工作流本身：只读工具不能变成
    // 「读本机任意 JSON」的通道。
    if !looks_like_api_workflow(&text) {
        return Err(Error::from_reason(format!(
            "ComfyUI workflow file \"{display}\" is not an API-format workflow (expected a JSON object mapping node ids to nodes with `class_type`). Export it from ComfyUI's \"Save (API Format)\" or pick a workflow from the library."
        )));
    }
    Ok(text)
}

/// 把 `size` 同步进布局文档：调用方不该被要求手动保持三处尺寸一致。
///
/// 只处理 `params.layout`（语义名）或映射到 `param_map["layout"]` 的点号键；
/// 值可以是对象，也可以是一段 JSON 文本（都会就地改写 width/height）。
pub fn sync_layout_size(
    extra: &mut serde_json::Map<String, Value>,
    param_map: &HashMap<String, Vec<String>>,
    width: u64,
    height: u64,
    warnings: &mut Vec<String>,
) {
    let layout_paths = param_map.get("layout").cloned().unwrap_or_default();
    let key = extra
        .keys()
        .find(|key| {
            key.as_str() == "layout"
                || layout_paths
                    .iter()
                    .any(|path| canonical_segments(path).join(".") == canonical_segments(key).join("."))
        })
        .cloned();
    let Some(key) = key else {
        return;
    };

    let current = extra.get(&key).cloned().unwrap_or(Value::Null);
    let was_string = current.is_string();
    let mut layout = match current {
        Value::Object(map) => Some(map),
        Value::String(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => Some(map),
            Ok(_) => None,
            Err(error) => {
                warnings.push(format!(
                    "params.layout is not valid JSON ({error}); size was not synced into the layout"
                ));
                None
            }
        },
        Value::Null => None,
        _ => None,
    };
    let Some(layout) = layout.as_mut() else {
        return;
    };

    layout.insert("width".to_string(), json!(width));
    layout.insert("height".to_string(), json!(height));
    let synced = Value::Object(layout.clone());
    // 原样回写：对象保持对象（后面会被统一序列化），字符串保持字符串。
    if was_string {
        extra.insert(key, Value::String(synced.to_string()));
    } else {
        extra.insert(key, synced);
    }
}

/// 读取点号键指向的当前值；兼容 `node.input` 与 `node.inputs.input`。
pub fn read_path<'a>(graph: &'a Value, path: &str) -> Option<&'a Value> {
    let parts: Vec<&str> = path
        .split('.')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    let node = graph.get(parts.first()?)?;
    let inputs = node.get("inputs")?;
    let is_inputs_segment = parts
        .get(1)
        .map(|part| part.eq_ignore_ascii_case("inputs"))
        .unwrap_or(false);
    let rest = if is_inputs_segment { &parts[2..] } else { &parts[1..] };
    if rest.is_empty() {
        return None;
    }
    if let Some(value) = inputs.get(rest.join(".")) {
        return Some(value);
    }
    let mut current = inputs;
    for part in rest {
        current = current.get(*part)?;
    }
    Some(current)
}

/// 结构错误不可由 allowLayoutOverflow 放行；只有画布裁切是可选择接受的。
#[derive(Default)]
struct LayoutCheck {
    errors: Vec<String>,
    overflow: Vec<String>,
    expected: Vec<(String, usize)>,
}

/// 只识别节点会当成第二份稿件的输入，不把普通括号、JSON 示例等一概当成布局。
fn has_inline_moss_layout(prompt: &str) -> bool {
    let text = prompt.trim();
    if text.contains("<<layout>>") {
        return true;
    }
    let Some(start) = text.find('{') else {
        return false;
    };
    static FENCE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?s)```(?:json|moss-layout|moss_layout)?\s*\n(.*?)```").unwrap()
    });
    let candidate = if start == 0 {
        text
    } else {
        FENCE
            .captures(text)
            .and_then(|c| c.get(1))
            .map_or(&text[start..], |m| m.as_str().trim())
    };
    serde_json::from_str::<Value>(candidate).is_ok_and(|v| {
        v["items"]
            .as_array()
            .is_some_and(|items| !items.is_empty() && items.iter().all(Value::is_object))
    })
}

pub(crate) fn moss_character_tokens(spec: &str) -> impl Iterator<Item = &str> {
    spec.split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .filter(|s| !s.is_empty())
}

/// 仅投影已校验的像素稿到执行图，避免旧节点把停用框也编进提示词。保留原稿顺序，
/// character_boxes 按删框前的 1-based 序号解析；不能把被删框的编号移交给下一框。
fn project_moss_items(
    layout: &mut Value,
    inputs: &mut Value,
    id: &str,
    locked_paths: &std::collections::HashSet<String>,
) -> std::result::Result<(), &'static str> {
    let items = layout["items"]
        .as_array_mut()
        .expect("validated layout items");
    let mut positions = Vec::with_capacity(items.len());
    let mut changed = false;
    let mut kept = 0;
    items.retain_mut(|item| {
        if item["enabled"] == false {
            positions.push(None);
            return false;
        }
        kept += 1;
        positions.push(Some(kept));
        if let Some(fields) = item.as_object_mut() {
            let before = fields.len();
            fields.retain(|key, _| {
                !matches!(key.as_str(), "id" | "enabled") && !key.starts_with("lock")
            });
            changed |= fields.len() != before;
        }
        true
    });
    if items.is_empty() {
        return Err("must contain at least one enabled box");
    }
    let filtered = items.len() != positions.len();
    if !filtered && !changed {
        return Ok(());
    }
    let locked =
        |field| locked_paths.contains(&format!("{id}.inputs.{field}").to_ascii_lowercase());
    if locked("layout") {
        return Err("is locked; cannot project editor fields into the execution graph");
    }
    if filtered && !inputs["character_boxes"].is_null() {
        let spec = inputs["character_boxes"]
            .as_str()
            .ok_or("cannot remap dynamic character_boxes with disabled boxes")?;
        let mut remap = false;
        let tokens: Vec<_> = moss_character_tokens(spec)
            .filter_map(|token| {
                let index = token.parse::<usize>().ok().and_then(|n| n.checked_sub(1));
                match index.and_then(|i| positions.get(i).map(|n| (i, *n))) {
                    Some((i, pos)) if pos != Some(i + 1) => {
                        remap = true;
                        pos.map(|n| n.to_string())
                    }
                    _ => Some(token.to_owned()), // 保留无效序号，让节点照常告警。
                }
            })
            .collect();
        if remap {
            if locked("character_boxes") {
                return Err("cannot remap locked character_boxes with disabled boxes");
            }
            inputs["character_boxes"] = Value::String(tokens.join(","));
        }
    }
    inputs["layout"] = if inputs["layout"].is_string() {
        Value::String(layout.to_string())
    } else {
        layout.clone()
    };
    Ok(())
}

/// 检查执行图而非首个可写映射：锁定模板、固定预设、别名和后续阶段也会实际执行。
fn check_moss_layouts(
    graph: &mut Value,
    fallback: (u64, u64),
    locked_paths: &std::collections::HashSet<String>,
) -> LayoutCheck {
    let mut check = LayoutCheck::default();
    let Some(nodes) = graph.as_object_mut() else {
        return check;
    };
    for (id, node) in nodes {
        if !super::contract::is_moss_board(node) {
            continue;
        }
        let Some(inputs) = node.get_mut("inputs") else {
            continue;
        };
        let Some(raw) = inputs.get("layout") else {
            continue;
        };
        // 空白模板表示纯提示词。上游连线的运行时值由节点负责，不能当作文档。
        if raw.as_str().is_some_and(|s| s.trim().is_empty())
            || super::profile::link_source(raw).is_some()
        {
            continue;
        }
        let path = format!("{id}.layout");
        if inputs["prompt"]
            .as_str()
            .is_some_and(has_inline_moss_layout)
        {
            check.errors.push(format!(
                "`{path}` conflicts with an inline layout in `prompt`; use one layout source only"
            ));
            continue;
        }
        let mut layout = if let Some(text) = raw.as_str() {
            match serde_json::from_str::<Value>(text) {
                Ok(value) => value,
                // 非 JSON 原生稿由插件解析，不将它重写成 Snow 的像素稿。
                Err(_) if !text.trim_start().starts_with(['{', '[']) => continue,
                Err(_) => {
                    check.errors.push(format!("`{path}` must be valid JSON"));
                    continue;
                }
            }
        } else {
            raw.clone()
        };
        let problems = super::contract::moss_layout_problems(&layout, &path);
        if !problems.is_empty() {
            check.errors.extend(problems.into_iter().take(4));
            continue;
        }
        if let Err(reason) = project_moss_items(&mut layout, inputs, id, locked_paths) {
            check.errors.push(format!("`{path}` {reason}"));
            continue;
        }
        // 文档尺寸影响插件的中心坐标。无统一 size 时不可将其他阶段的尺寸写进此节点。
        let stage = inputs["width"].as_u64().zip(inputs["height"].as_u64());
        let (width, height) = stage.unwrap_or(fallback);
        let doc_width = layout["width"].as_u64().unwrap_or(width);
        let doc_height = layout["height"].as_u64().unwrap_or(height);
        if stage.is_some() && (doc_width, doc_height) != (width, height) {
            check.errors.push(format!(
                "`{path}` dimensions must match the board {width}x{height}"
            ));
        }
        // 同时检查文档与执行画布：文档不能放大边界，缺少节点尺寸时也不能忽略较小的稿面。
        let width = width.min(doc_width);
        let height = height.min(doc_height);
        let Some(items) = layout["items"].as_array() else {
            continue;
        };
        check.expected.push((id.clone(), items.len()));
        let outside = items
            .iter()
            .filter(|item| {
                let b = &item["box"];
                b[0].as_u64().is_none()
                    || b[1].as_u64().is_none()
                    || b[2].as_u64().is_none_or(|x| x > width)
                    || b[3].as_u64().is_none_or(|y| y > height)
            })
            .count();
        if outside > 0 {
            check.overflow.push(format!(
                "`{path}` has {outside} box(es) outside {width}x{height}; use pixel corners [x1, y1, x2, y2] within the canvas (boxes were not changed automatically)"
            ));
        }
    }
    check
}

/// 模板里已有布局 JSON、但本次请求没有覆盖 layout 时，直接同步它的宽高。
///
/// 这里只同步尺寸。所有目标都在最终构图后统一校验，不自动修改构图。
fn sync_template_layout_size(
    graph: &mut Value,
    param_map: &HashMap<String, Vec<String>>,
    extra: Option<&serde_json::Map<String, Value>>,
    width: u64,
    height: u64,
    warnings: &mut Vec<String>,
) {
    for path in param_map.get("layout").into_iter().flatten() {
        if extra.is_some_and(|extra| {
            extra
                .keys()
                .any(|key| key == "layout" || normalize_path(key) == normalize_path(path))
        }) {
            continue;
        }
        let Some(text) = read_path(graph, path).and_then(Value::as_str) else {
            continue;
        };
        if text.trim().is_empty() {
            continue;
        }
        let Ok(mut layout) = serde_json::from_str::<Value>(text) else {
            warnings.push(format!(
                "workflow layout `{path}` is not valid JSON; size was not synced"
            ));
            continue;
        };
        if !layout.is_object() {
            continue;
        }
        layout["width"] = json!(width);
        layout["height"] = json!(height);
        let mut local_warnings = Vec::new();
        set_value(
            graph,
            Some(&vec![path.clone()]),
            Value::String(layout.to_string()),
            "layout",
            &mut local_warnings,
        );
        warnings.extend(local_warnings);
    }
}

/// 从有效 `paramMap` 中剔除被锁定的目标路径。
///
/// 这是所有写入的**最后一道统一收口**：无论语义来自显式参数、隐式默认值
/// 还是布局尺寸同步，只要目标在锁集合里就不写。显式写入的拒绝在
/// `providers_comfyui` 里先行返回错误；这里兜住隐式/同步路径。
pub fn filter_locked_paths(
    param_map: &HashMap<String, Vec<String>>,
    locked_paths: &std::collections::HashSet<String>,
) -> HashMap<String, Vec<String>> {
    param_map
        .iter()
        .map(|(semantic, paths)| {
            let kept: Vec<String> = paths
                .iter()
                .filter(|path| {
                    !locked_paths.contains(&normalize_path(path).to_ascii_lowercase())
                })
                .cloned()
                .collect();
            (semantic.clone(), kept)
        })
        .collect()
}

/// 一次请求的可提交图 + 注入记录（不含参考图上传，那一步需要异步 HTTP）。
pub struct PreparedGraph {
    pub graph: Value,
    pub injected: Vec<String>,
    pub warnings: Vec<String>,
    /// 布局 box 越界说明；默认应拒绝提交，显式允许时才只保留告警。
    pub layout_overflow: Option<String>,
    /// 不可由裁切选项绕过的结构错误。
    pub layout_error: Option<String>,
    /// 只保留节点与期望框数，用于回执核对，不回传原始布局。
    pub(crate) layout_counts: Vec<(String, usize)>,
    /// 注入后图里的**最终**宽高（读不到时回退模板值）。调用方必须用它
    /// 复查像素预算，不能只信 resolve 阶段的默认尺寸。
    pub effective_size: Option<(u64, u64)>,
}

/// 节点写入与布局文档同步是两项独立的承诺。模板尺寸只是读回值，不是写入指令。
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SizeMode {
    Template,
    NodesOnly,
    NodesAndLayout,
}

/// 兼容已有构图调用方：传入的宽高始终用于节点，开关只控制布局文档同步。
#[allow(clippy::too_many_arguments)]
pub fn prepare_graph(
    template: &Value,
    param_map: &HashMap<String, Vec<String>>,
    prompt: &str,
    negative: Option<&str>,
    width: u64,
    height: u64,
    // 只有调用方**显式**给 seed 时才写入；None = 保留模板值（可复现），
    // 不能悄悄换成随机 seed 让调用方以为模板 seed 仍在生效。
    seed: Option<u64>,
    extra: Option<&serde_json::Map<String, Value>>,
    sync_size: bool,
    locked_paths: &std::collections::HashSet<String>,
) -> PreparedGraph {
    let mode = if sync_size {
        SizeMode::NodesAndLayout
    } else {
        SizeMode::NodesOnly
    };
    prepare_graph_with_size_mode(
        template, param_map, prompt, negative, width, height, seed, extra, mode, locked_paths,
    )
}

/// 运行时按尺寸来源选择模式，不从某一个节点推断其他阶段应写入的尺寸。
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_graph_with_size_mode(
    template: &Value,
    param_map: &HashMap<String, Vec<String>>,
    prompt: &str,
    negative: Option<&str>,
    width: u64,
    height: u64,
    seed: Option<u64>,
    extra: Option<&serde_json::Map<String, Value>>,
    mode: SizeMode,
    // 被锁定的目标路径：隐式/同步写入也不得落地（显式写入已在调用层拒绝）。
    locked_paths: &std::collections::HashSet<String>,
) -> PreparedGraph {
    let sync_size = mode == SizeMode::NodesAndLayout;
    let mut warnings: Vec<String> = Vec::new();
    let mut injected: Vec<String> = Vec::new();
    let mut graph = template.clone();
    // 最后一道统一收口：任何语义（含默认 seed、默认尺寸、布局同步）只要
    // 目标被锁就不写。这里保留原始映射用于读取模板当前值。
    let raw_param_map = param_map;
    let size_target_locked = ["width", "height"].iter().any(|semantic| {
        raw_param_map
            .get(*semantic)
            .map(|paths| {
                paths.iter().any(|path| {
                    locked_paths.contains(&normalize_path(path).to_ascii_lowercase())
                })
            })
            .unwrap_or(false)
    });
    let mut param_map = filter_locked_paths(raw_param_map, locked_paths);
    // width/height 必须成对：任一侧被锁就整体保留模板尺寸，避免只改一边。
    if size_target_locked {
        param_map.remove("width");
        param_map.remove("height");
        warnings.push(
            "width/height are locked for this workflow; the template size is preserved"
                .to_string(),
        );
    }
    let param_map = &param_map;

    // 无提示词放大：空值表示缺省，既不清空模板，也不要求图上存在文本节点。
    if !prompt.trim().is_empty() {
        injected.extend(set_value(
            &mut graph,
            param_map.get("prompt"),
            json!(prompt),
            "prompt",
            &mut warnings,
        ));
    }
    if let Some(text) = negative {
        injected.extend(set_value(
            &mut graph,
            param_map.get("negative"),
            json!(text),
            "negative",
            &mut warnings,
        ));
    }
    // 未显式给 seed 时不写入：省略 seed 应保留模板值，不能注入随机值。
    if let Some(seed_value) = seed {
        injected.extend(set_value(
            &mut graph,
            param_map.get("seed"),
            json!(seed_value),
            "seed",
            &mut warnings,
        ));
    }
    // 工作流**完全没有**尺寸输入（编辑/放大类）时不写也不告警：尺寸本就由
    // 工作流决定。显式 size 落空由调用层 `ensure_size_applied` 拒绝，这里的
    // 「paramMap has no ... entry」只是噪音。只缺一侧时仍保留告警。
    if mode != SizeMode::Template
        && (param_map.contains_key("width") || param_map.contains_key("height"))
    {
        injected.extend(set_value(
            &mut graph,
            param_map.get("width"),
            json!(width),
            "width",
            &mut warnings,
        ));
        injected.extend(set_value(
            &mut graph,
            param_map.get("height"),
            json!(height),
            "height",
            &mut warnings,
        ));
    }

    // 布局文档的 width/height 跟着 size 走（第三处同步，代码负责而不是调用方）。
    let mut extra_owned = extra.cloned();
    if sync_size {
        if let Some(extra_map) = extra_owned.as_mut() {
            sync_layout_size(extra_map, param_map, width, height, &mut warnings);
        }
        // 本次没有覆盖 layout 时，模板里的布局 JSON 也要跟着 size 走，
        // 否则 latent / 布局节点 / 布局文档三处尺寸会不一致。
        sync_template_layout_size(
            &mut graph,
            param_map,
            extra_owned.as_ref(),
            width,
            height,
            &mut warnings,
        );
    }
    apply_extra_params(
        &mut graph,
        extra_owned.as_ref(),
        param_map,
        &injected,
        &mut warnings,
    );

    // 覆盖后的最终布局也要检查：显式 `params.layout` 不能绕过 box 越界。
    // 1) 即使 `sync_size=false`（省略 size）也要用模板当前尺寸检查；
    // 2) 遍历**所有** layout 映射，不能只看第一处。
    let check_size = if sync_size {
        (width, height)
    } else {
        let current = |semantic: &str| -> Option<u64> {
            let path = raw_param_map.get(semantic)?.first()?;
            // 图里读不到（映射被关闭/锁定）时回退模板值：最终执行仍按模板尺寸。
            read_path(&graph, path)
                .or_else(|| read_path(template, path))
                .and_then(Value::as_u64)
        };
        match (current("width"), current("height")) {
            (Some(width), Some(height)) => (width, height),
            _ => (width, height),
        }
    };
    let check = check_moss_layouts(&mut graph, check_size, locked_paths);
    let layout_error = (!check.errors.is_empty()).then(|| check.errors.join(" | "));
    let layout_overflow = (!check.overflow.is_empty()).then(|| check.overflow.join(" | "));
    warnings.extend(check.overflow);

    // 已识别采样链的 negative 在 CFG=1 时没有实际作用；按本次覆盖后的有效值
    // 判断，避免 Agent 以为负向词已经生效。
    if negative.is_some() {
        if let Some(cfg) = effective_number(&graph, param_map.get("cfg")) {
            if (cfg - 1.0).abs() <= f64::EPSILON {
                warnings.push(CFG_ONE_WARNING.to_string());
            }
        }
    }

    PreparedGraph {
        graph,
        injected,
        warnings,
        layout_overflow,
        layout_error,
        layout_counts: check.expected,
        effective_size: Some(check_size),
    }
}

pub(crate) const CFG_ONE_WARNING: &str =
    "negative prompt has no effect at CFG=1; raise cfg above 1 to make it effective";

/// 读取某个语义在**注入后**图里的有效数值（用于 CFG 等条件判断）。
fn effective_number(graph: &Value, paths: Option<&Vec<String>>) -> Option<f64> {
    for path in paths? {
        if let Some(value) = read_path(graph, path).and_then(Value::as_f64) {
            return Some(value);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 省略 seed 必须保留模板值：注入随机值会让调用方以为模板 seed 可复现。
    #[test]
    fn omitted_seed_preserves_template_value() {
        let template = json!({
            "3": { "class_type": "KSampler", "inputs": { "seed": 11 } }
        });
        let map: HashMap<String, Vec<String>> =
            [("seed".to_string(), vec!["3.seed".to_string()])]
                .into_iter()
                .collect();
        let prepared = prepare_graph(
            &template,
            &map,
            "p",
            None,
            512,
            512,
            None,
            None,
            false,
            &std::collections::HashSet::new(),
        );
        assert_eq!(read_path(&prepared.graph, "3.seed"), Some(&json!(11)));
        assert!(
            prepared.injected.iter().all(|path| !path.contains("seed")),
            "省略 seed 不能产生任何注入路径"
        );
    }

    /// 「有映射」不等于「写成功」：目标被连线接管时值不落图，必须能识别出来。
    #[test]
    fn wired_target_is_reported_as_not_applied() {
        let template = json!({
            "1": { "class_type": "CLIPTextEncode", "inputs": { "text": "linked" } },
            "3": { "class_type": "KSampler", "inputs": { "negative": ["1", 0] } }
        });
        let map: HashMap<String, Vec<String>> = [(
            "negative".to_string(),
            vec!["3.negative".to_string()],
        )]
        .into_iter()
        .collect();
        let prepared = prepare_graph(
            &template,
            &map,
            "p",
            Some("bad hands"),
            512,
            512,
            None,
            None,
            false,
            &std::collections::HashSet::new(),
        );
        // 映射非空、目标也存在，但目标是连线 → 值没有被写入。
        assert!(prepared.injected.is_empty(), "连线目标不能产生写入记录");
        let missing = missing_applied_targets(&map, &prepared.injected, "negative");
        assert_eq!(missing, vec!["3.inputs.negative".to_string()]);
        // 连线本身被保留：显式值没有替换掉上游节点。
        assert_eq!(
            read_path(&prepared.graph, "3.negative"),
            Some(&json!(["1", 0]))
        );
    }

    /// 真正写进图的目标不能被误报为未生效。
    #[test]
    fn written_target_is_not_reported_as_missing() {
        let template = json!({
            "1": { "class_type": "CLIPTextEncode", "inputs": { "text": "" } }
        });
        let map: HashMap<String, Vec<String>> = [(
            "negative".to_string(),
            vec!["1.text".to_string()],
        )]
        .into_iter()
        .collect();
        let prepared = prepare_graph(
            &template,
            &map,
            "p",
            Some("bad hands"),
            512,
            512,
            None,
            None,
            false,
            &std::collections::HashSet::new(),
        );
        assert_eq!(prepared.injected, vec!["1.inputs.text".to_string()]);
        assert!(missing_applied_targets(&map, &prepared.injected, "negative").is_empty());
    }

    /// 编辑类工作流没有任何尺寸输入：不写、也不吐「paramMap has no width」噪音；
    /// 只缺一侧时仍要告警（部分生效最容易误导）。
    #[test]
    fn size_injection_is_silent_only_when_workflow_has_no_size_slots() {
        let template = json!({
            "8": { "class_type": "KSampler", "inputs": { "cfg": 1.0 } }
        });
        let empty: HashMap<String, Vec<String>> = HashMap::new();
        let prepared = prepare_graph(
            &template,
            &empty,
            "p",
            None,
            1024,
            1024,
            None,
            None,
            true,
            &std::collections::HashSet::new(),
        );
        assert!(prepared.injected.is_empty());
        assert!(
            prepared.warnings.iter().all(|w| !w.contains("width") && !w.contains("height")),
            "warnings: {:?}",
            prepared.warnings
        );

        let only_width: HashMap<String, Vec<String>> =
            [("width".to_string(), vec!["8.width".to_string()])]
                .into_iter()
                .collect();
        let prepared = prepare_graph(
            &template,
            &only_width,
            "p",
            None,
            1024,
            1024,
            None,
            None,
            true,
            &std::collections::HashSet::new(),
        );
        assert!(
            prepared.warnings.iter().any(|w| w.contains("\"height\"")),
            "warnings: {:?}",
            prepared.warnings
        );
    }

    /// 测试辅助：默认无锁；需要验证锁语义的用例直接调用 `prepare_graph`。
    fn prepare_graph_unlocked(
        template: &Value,
        param_map: &HashMap<String, Vec<String>>,
        prompt: &str,
        negative: Option<&str>,
        width: u64,
        height: u64,
        seed: u64,
        extra: Option<&serde_json::Map<String, Value>>,
        sync_size: bool,
    ) -> PreparedGraph {
        prepare_graph(
            template,
            param_map,
            prompt,
            negative,
            width,
            height,
            Some(seed),
            extra,
            sync_size,
            &std::collections::HashSet::new(),
        )
    }

    fn graph() -> Value {
        json!({
            "6": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512, "batch_size": 1 } },
            "20": { "class_type": "MOSSLayoutBoard", "inputs": { "width": 512, "height": 512, "prompt": "", "layout": "" } }
        })
    }

    #[test]
    fn parses_single_and_multi_path_mappings() {
        let map = parse_param_map(
            r#"{"prompt":"20.prompt","width":["6.width","20.width"],"negative":[]}"#,
        )
        .unwrap();
        assert_eq!(map.get("prompt"), Some(&vec!["20.prompt".to_string()]));
        assert_eq!(
            map.get("width"),
            Some(&vec!["6.width".to_string(), "20.width".to_string()])
        );
        // 空数组 = 显式关闭
        assert_eq!(map.get("negative"), Some(&Vec::<String>::new()));
        // 没写的语义**不注入**：写死默认映射会在别人的图上落到错节点。
        assert_eq!(map.get("seed"), None);
        assert_eq!(map.len(), 3);
    }

    /// 显式 paramMap 是**逐项覆盖**：只关掉 negative 不该连带丢掉 prompt/size。
    #[test]
    fn overrides_merge_with_derived_instead_of_replacing_them() {
        let mut derived = std::collections::BTreeMap::new();
        derived.insert("prompt".to_string(), vec!["20.prompt".to_string()]);
        derived.insert("seed".to_string(), vec!["7.seed".to_string()]);
        derived.insert("width".to_string(), vec!["6.width".to_string()]);
        let overrides = parse_param_map(r#"{"negative":[]}"#).unwrap();
        let map = merge_param_map(derived, overrides);
        assert_eq!(map.get("prompt"), Some(&vec!["20.prompt".to_string()]));
        assert_eq!(map.get("seed"), Some(&vec!["7.seed".to_string()]));
        assert_eq!(map.get("width"), Some(&vec!["6.width".to_string()]));
        assert_eq!(map.get("negative"), Some(&Vec::<String>::new()));
    }

    #[test]
    fn writes_one_semantic_to_several_nodes() {
        let map = parse_param_map(r#"{"width":["6.width","20.width"]}"#).unwrap();
        let mut g = graph();
        let mut warnings = Vec::new();
        let injected = set_value(
            &mut g,
            map.get("width"),
            json!(1024),
            "width",
            &mut warnings,
        );
        assert_eq!(g["6"]["inputs"]["width"], json!(1024));
        assert_eq!(g["20"]["inputs"]["width"], json!(1024));
        assert_eq!(injected.len(), 2);
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    #[test]
    fn routes_semantic_params_and_stringifies_objects() {
        let map = parse_param_map(r#"{"layout":"20.layout","strict":"20.strict"}"#).unwrap();
        let mut g = graph();
        let mut warnings = Vec::new();
        let extra = json!({
            "layout": { "width": 512, "height": 512, "items": [] },
            "strict": true,
            "20.prompt": "a cat",
            "unknown": 1
        });
        let extra = extra.as_object().unwrap().clone();
        apply_extra_params(&mut g, Some(&extra), &map, &[], &mut warnings);

        // 对象被序列化成 JSON 文本写进 STRING 输入
        let layout = g["20"]["inputs"]["layout"].as_str().expect("layout as string");
        assert!(layout.starts_with(r#"{"height":512"#), "{layout}");
        assert_eq!(g["20"]["inputs"]["strict"], json!(true));
        assert_eq!(g["20"]["inputs"]["prompt"], json!("a cat"));
        assert!(warnings.iter().any(|w| w.contains("unknown")), "{warnings:?}");
    }

    #[test]
    fn explicit_empty_mapping_is_silently_skipped() {
        let map = parse_param_map(r#"{"negative":[]}"#).unwrap();
        let mut g = graph();
        let mut warnings = Vec::new();
        let injected = set_value(&mut g, map.get("negative"), json!("x"), "negative", &mut warnings);
        assert!(injected.is_empty());
        assert!(warnings.is_empty(), "explicit disable must not warn: {warnings:?}");
    }

    // ---- 外部裁判：golden 快照 + 布局尺寸同步 ----

    const ANIMA_MAP: &str = r#"{"prompt":"11.text","negative":"12.text","seed":"19.seed","width":"28.width","height":"28.height"}"#;

    fn anima_template() -> Value {
        serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/anima-t2i.api.json"
        )))
        .unwrap()
    }

    /// 给定固定输入，提交的图必须与快照逐字节一致。
    /// 快照缺失或需要更新时：`GOLDEN_UPDATE=1 cargo test --lib golden_prepared_graph`。
    #[test]
    fn golden_prepared_graph_for_anima() {
        let map = parse_param_map(ANIMA_MAP).unwrap();
        let prepared = prepare_graph_unlocked(
            &anima_template(),
            &map,
            "1girl, solo, masterpiece",
            Some("blurry, worst quality"),
            768,
            1024,
            424242,
            None,
            true,
        );
        let actual = serde_json::to_string_pretty(&prepared.graph).unwrap();
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/anima-t2i.prepared.golden.json"
        );
        if std::env::var("GOLDEN_UPDATE").is_ok() {
            std::fs::write(path, &actual).unwrap();
            return;
        }
        let expected = std::fs::read_to_string(path).unwrap_or_else(|_| {
            panic!("golden snapshot missing at {path}; run with GOLDEN_UPDATE=1")
        });
        assert_eq!(actual, expected, "prepared graph drifted from golden snapshot");
    }

    #[test]
    fn golden_asserts_semantic_values_are_really_injected() {
        let map = parse_param_map(ANIMA_MAP).unwrap();
        let prepared = prepare_graph_unlocked(
            &anima_template(),
            &map,
            "P",
            Some("N"),
            768,
            1024,
            424242,
            None,
            true,
        );
        assert_eq!(prepared.graph["11"]["inputs"]["text"], json!("P"));
        assert_eq!(prepared.graph["12"]["inputs"]["text"], json!("N"));
        assert_eq!(prepared.graph["19"]["inputs"]["seed"], json!(424242));
        assert_eq!(prepared.graph["28"]["inputs"]["width"], json!(768));
        assert_eq!(prepared.graph["28"]["inputs"]["height"], json!(1024));
    }

    /// size 必须被写进布局文档（第三处同步由代码负责）。
    #[test]
    fn syncs_size_into_layout_document() {
        let map = parse_param_map(
            r#"{"prompt":"20.prompt","negative":[],"seed":"7.seed","width":["6.width","20.width"],"height":["6.height","20.height"],"layout":"20.layout"}"#,
        )
        .unwrap();
        let template: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/moss-image-layout.api.json"
        )))
        .unwrap();

        // 调用方故意传了与 size 不一致的 layout 尺寸
        let mut extra = serde_json::Map::new();
        extra.insert(
            "layout".to_string(),
            json!({ "width": 1, "height": 1, "items": [] }),
        );
        let prepared = prepare_graph_unlocked(
            &template,
            &map,
            "poster",
            None,
            1024,
            1536,
            7,
            Some(&extra),
            true,
        );

        // 布局节点收到的是一段 JSON 文本，里面的尺寸已被改写
        let layout_text = prepared.graph["20"]["inputs"]["layout"]
            .as_str()
            .expect("layout must be serialized as a string");
        let layout: Value = serde_json::from_str(layout_text).unwrap();
        assert_eq!(layout["width"], json!(1024));
        assert_eq!(layout["height"], json!(1536));
        assert_eq!(prepared.graph["6"]["inputs"]["width"], json!(1024));
        assert_eq!(prepared.graph["20"]["inputs"]["width"], json!(1024));
        assert_eq!(prepared.graph["20"]["inputs"]["height"], json!(1536));
    }

    #[test]
    fn normalizes_equivalent_dotted_paths() {
        assert_eq!(normalize_path("5.image"), normalize_path("5.inputs.image"));
        assert_eq!(normalize_path("5.image"), "5.inputs.image".to_string());
        assert_ne!(normalize_path("5.image"), normalize_path("6.image"));
    }

    /// 只改 size、不重新传 layout 时，模板里的 layout 宽高也要同步。
    #[test]
    fn syncs_template_layout_when_only_size_changes() {
        let template: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/moss-image-layout.api.json"
        )))
        .unwrap();
        let map = parse_param_map(r#"{"layout":"20.layout"}"#).unwrap();
        let prepared = prepare_graph_unlocked(&template, &map, "p", None, 1024, 768, 1, None, true);
        let layout_text = prepared.graph["20"]["inputs"]["layout"]
            .as_str()
            .expect("layout string");
        let layout: Value = serde_json::from_str(layout_text).unwrap();
        assert_eq!(layout["width"], json!(1024));
        assert_eq!(layout["height"], json!(768));
    }

    /// 绝对路径允许指向库外，但内容必须是 API 格式工作流：否则免审批的
    /// `comfyui-describe` 就能把本机任意 JSON（比如带密钥的配置）读进契约。
    #[test]
    fn rejects_files_that_are_not_api_workflows() {
        assert!(looks_like_api_workflow(
            r#"{"3":{"class_type":"KSampler","inputs":{"seed":1}}}"#
        ));
        assert!(!looks_like_api_workflow(r#"{"apiKey":"secret"}"#));
        assert!(!looks_like_api_workflow(r#"{"nodes":[]}"#));
        assert!(!looks_like_api_workflow("not json"));
        assert!(!looks_like_api_workflow("[1,2,3]"));
    }

    #[test]
    fn read_workflow_text_rejects_oversized_files() {
        let dir = std::env::temp_dir();
        let path = dir.join("snow-comfyui-too-big.json");
        std::fs::write(&path, vec![b' '; MAX_WORKFLOW_BYTES + 1]).unwrap();
        let error = read_workflow_text(path.to_str().unwrap()).unwrap_err();
        assert!(error.to_string().contains("limit"), "unexpected: {error}");
        let _ = std::fs::remove_file(&path);
    }

    /// 内联 JSON 绝不走磁盘解析：否则一个以 `{` 开头的配置会被当成路径。
    #[test]
    fn reads_inline_json_without_touching_the_filesystem() {
        let text = r#"{"3":{"class_type":"KSampler","inputs":{"seed":1}}}"#;
        assert_eq!(read_workflow_text(text).unwrap(), text);
        assert!(resolve_workflow_path(text).is_none());
    }

    /// 逻辑名解析失败时必须告诉用户去哪儿找 —— 不是笼统的「file not found」。
    #[test]
    fn unknown_logical_name_points_at_the_workflow_library() {
        let error = read_workflow_text("__definitely_missing_workflow__").unwrap_err();
        let message = error.to_string();
        assert!(message.contains("workflow library"), "unexpected: {message}");
    }

    /// 预检的判决力：拿一台「没有这些节点」的 object_info 去校验同一张图，必须报错。
    #[test]
    fn preflight_rejects_graph_against_object_info_without_its_nodes() {
        let template = anima_template();
        let wrong_info: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/object-info-sd15-t2i-lora.json"
        )))
        .unwrap();
        let problems = crate::comfyui::validate::validate_graph(&template, &wrong_info);
        assert!(!problems.is_empty(), "preflight must reject a mismatched workflow");
        assert!(
            problems.iter().any(|problem| problem.code == "NODE_CLASS_MISSING"),
            "{problems:?}"
        );
        // 报错信息里必须带节点 id，否则用户无从下手
        assert!(
            problems.iter().any(|problem| !problem.node.is_empty()),
            "{problems:?}"
        );
    }

    /// Autogrow 的真实输入名含点号（`inputs["images.image_1"]`）：必须写扁平键，
    /// 写成嵌套对象 ComfyUI 会静默忽略（参考图不生效）。
    #[test]
    fn writes_dotted_autogrow_input_as_flat_key() {
        let mut g = json!({
            "7": {
                "class_type": "TextEncodeQwenImage21",
                "inputs": { "images.image_1": ["5", 0] }
            }
        });
        let mut warnings = Vec::new();
        let path = "7.images.image_1";
        // 语义注入必须保留悬空连线。路径写入器本身仍必须优先使用扁平键。
        let injected = set_value(&mut g, Some(&vec![path.into()]), json!("ref.png"), "image", &mut warnings);
        assert!(injected.is_empty());
        assert_eq!(g["7"]["inputs"]["images.image_1"], json!(["5", 0]));
        assert!(warnings.iter().any(|w| w.contains("wiring was preserved")));
        warnings.clear();
        assert!(set_value_at(&mut g, &canonical_segments(path), json!(["9", 0]), path, false, &mut warnings));
        assert_eq!(g["7"]["inputs"]["images.image_1"], json!(["9", 0]));
        assert!(g["7"]["inputs"].get("images").is_none(), "must not nest: {g}");
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    #[test]
    fn native_containers_keep_their_types_and_reject_links() {
        let mut graph = json!({"1":{"inputs":{"opts":{},"list":[1]}}});
        let map = parse_param_map(r#"{"opts":"1.opts","list":"1.list"}"#).unwrap();
        let values=json!({"opts":{"a":2},"list":[2,3]});
        apply_extra_params(&mut graph, values.as_object(), &map, &[], &mut Vec::new());
        assert_eq!(graph["1"]["inputs"],values);
        for link in [json!(["1",0]),json!("[\"1\",0]")] {
            assert!(would_inject_link(&graph,"1.list",&link));
        }
    }

    #[test]
    fn empty_upscale_prompt_preserves_text_and_does_not_require_a_slot() {
        let template = json!({"1":{"class_type":"Text","inputs":{"text":"keep","seed":19}}});
        for map in [parse_param_map(r#"{"prompt":"1.text","seed":"1.seed"}"#).unwrap(), HashMap::new()] {
            let prepared = prepare_graph(&template, &map, "", None, 512, 512, None, None, false, &Default::default());
            assert_eq!(prepared.graph,template);
            assert!(prepared.injected.is_empty());
            assert!(prepared.warnings.is_empty());
        }
    }

    #[test]
    fn output_selection_never_falls_back_to_an_unselected_node() {
        let outputs = json!({
            "1":{"images":[{"filename":"a.png"}]},
            "2":{"images":[{"filename":"b.png","type":"temp"}]},
            "3":{"gifs":[{"filename":"c.gif"}]}
        });
        let media = collect_selected_media(Some(&outputs), &["3".into(),"1".into()]);
        assert_eq!(media.image_nodes, vec!["3","1"]);
        assert_eq!(media.images[0]["filename"], "c.gif");
        let preview = collect_selected_media(Some(&outputs), &["2".into()]);
        assert!(preview.used_preview);
        assert_eq!(preview.image_nodes,vec!["2"]);
        assert!(collect_selected_media(Some(&outputs), &["4".into()]).images.is_empty());
    }

    #[test]
    fn explicit_selection_keeps_previews_and_final_images_in_requested_order() {
        let outputs = json!({
            "1": {"images": [{"filename":"final.png", "type":"output"}]},
            "2": {"images": [{"filename":"preview.png", "type":"temp"}]},
            "3": {"images": [{"filename":"other.png", "type":"output"}]}
        });
        let media = collect_selected_media(Some(&outputs), &["2".into(), "1".into()]);
        assert_eq!(media.image_nodes, vec!["2", "1"]);
        assert_eq!(media.images.len(), 2);
        assert_eq!(media.images[0]["filename"], "preview.png");
        assert_eq!(media.images[1]["filename"], "final.png");
        assert!(media.used_preview);
    }

    #[test]
    fn collects_final_outputs_before_previews() {
        let outputs = json!({
            "8": { "images": [{ "filename": "final.png", "subfolder": "", "type": "output" }] },
            "9": { "images": [{ "filename": "preview.png", "subfolder": "", "type": "temp" }] }
        });
        let (images, used_preview) = collect_output_images(Some(&outputs));
        assert!(!used_preview);
        assert_eq!(images.len(), 1);
        assert_eq!(images[0]["filename"], json!("final.png"));
    }

    /// 只有 PreviewImage 时回退 temp，并明确标记「这是预览图」。
    #[test]
    fn falls_back_to_preview_images_with_a_flag() {
        let outputs = json!({
            "9": { "images": [{ "filename": "preview.png", "subfolder": "", "type": "temp" }] }
        });
        let (images, used_preview) = collect_output_images(Some(&outputs));
        assert!(used_preview);
        assert_eq!(images.len(), 1);
    }

    /// ComfyUI 把视频也塞进 `images` 键（SaveVideo / PreviewVideo）：
    /// 绝不能当成图片下载并标成 image/png。
    #[test]
    fn separates_video_outputs_from_images() {
        let outputs = json!({
            "12": { "images": [
                { "filename": "clip_00001.mp4", "subfolder": "", "type": "output" },
                { "filename": "frame.png", "subfolder": "", "type": "output" }
            ], "animated": [true] }
        });
        let media = collect_output_media(Some(&outputs));
        assert_eq!(media.images.len(), 1, "只有 png 算图片");
        assert_eq!(media.images[0]["filename"], json!("frame.png"));
        assert_eq!(media.videos.len(), 1);
        assert_eq!(media.videos[0]["filename"], json!("clip_00001.mp4"));
        assert!(!media.used_preview);
    }

    /// 只有视频时不能回退成「没有输出」以外的假象：images 必须为空、videos 非空。
    #[test]
    fn video_only_output_is_not_reported_as_images() {
        let outputs = json!({
            "12": { "images": [{ "filename": "clip.webm", "subfolder": "", "type": "temp" }] }
        });
        let media = collect_output_media(Some(&outputs));
        assert!(media.images.is_empty(), "webm 不能落进 images");
        assert!(!media.used_preview, "视频不是预览图");
        assert_eq!(media.videos.len(), 1);
    }

    /// VHS 系列把动图写到 `gifs` 键；以前整键被忽略 → 「成功但没图」。
    #[test]
    fn collects_animation_from_the_vhs_gifs_key() {
        let outputs = json!({
            "7": { "gifs": [{ "filename": "anim.webp", "subfolder": "", "type": "output" }] }
        });
        let media = collect_output_media(Some(&outputs));
        assert_eq!(media.images.len(), 1);
        assert!(media.from_gifs_key);
        assert_eq!(media.images[0]["filename"], json!("anim.webp"));

        // `gifs` 键里也可能是 mp4，同样按视频处理。
        let outputs = json!({
            "7": { "gifs": [{ "filename": "anim.mp4", "subfolder": "", "type": "output" }] }
        });
        let media = collect_output_media(Some(&outputs));
        assert!(media.images.is_empty());
        assert_eq!(media.videos.len(), 1);
        assert!(!media.from_gifs_key, "视频不该打上「动图」标记");
    }

    /// mime 以文件头为准：即使扩展名说 .png，内容是 JPEG 也要报 image/jpeg。
    #[test]
    fn image_block_trusts_magic_bytes_over_the_extension() {
        for bad in [b"....ftypmp42".as_slice(), b"<html>error", b"", b"RIFF1234WAVE"] {
            assert!(image_block(bad, "spoof.png").is_null());
        }
        let jpeg = [0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        let block = image_block(&jpeg, "mislabelled.png");
        assert_eq!(block["mimeType"], json!("image/jpeg"));
        let png = [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        assert_eq!(
            image_block(&png, "noext")["mimeType"],
            json!("image/png")
        );
    }

    /// 比例语法在原生 ComfyUI 分支不支持：必须报错，不能静默回退模板尺寸。
    #[test]
    fn rejects_explicit_ratio_size_for_comfyui() {
        let error = resolve_comfy_size(Some("16:9"), None, Some("16:9"), None, "none declared")
            .expect_err("ratio must fail");
        assert!(error.contains("16:9"), "{error}");
        assert!(error.contains("1024x1024"), "{error}");
        assert!(error.contains("not supported"), "{error}");
    }

    /// 档位语法（`1K`）同样不支持。
    #[test]
    fn rejects_explicit_tier_size_for_comfyui() {
        let error = resolve_comfy_size(Some("1K"), None, Some("1K"), None, "none declared")
            .expect_err("tier must fail");
        assert!(error.contains("1K"), "{error}");
        assert!(error.contains("not supported"), "{error}");
    }

    /// 非法字符串（含 0 尺寸）必须报错。
    #[test]
    fn rejects_explicit_invalid_size_for_comfyui() {
        assert!(resolve_comfy_size(Some("abc"), None, Some("abc"), None, "").is_err());
        assert!(resolve_comfy_size(Some("0x1024"), None, Some("0x1024"), None, "").is_err());
    }

    /// 合法 WxH 直接生效，并标记需要同步模板布局。
    #[test]
    fn accepts_explicit_pixel_size_for_comfyui() {
        let (width, height, sync_size, warnings) =
            resolve_comfy_size(Some("1536x1024"), None, Some("1536x1024"), Some((512, 512)), "")
                .expect("valid pixel size");
        assert_eq!((width, height), (1536, 1024));
        assert!(sync_size);
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    /// 精确 WxH 不要求命中 supportedResolutions（C-10/C-20）。
    #[test]
    fn accepts_explicit_pixel_size_outside_capabilities() {
        let (width, height, sync_size, _) = resolve_comfy_size(
            Some("1536x1024"),
            None,
            None,
            Some((512, 512)),
            "supportedResolutions=`1K`",
        )
        .expect("explicit pixel size is a user decision");
        assert_eq!((width, height), (1536, 1024));
        assert!(sync_size);
    }

    /// 超出全局像素预算的尺寸必须拒绝。
    #[test]
    fn rejects_size_above_pixel_budget() {
        let error = resolve_comfy_size(Some("100000x100000"), None, None, None, "")
            .expect_err("pixel budget");
        assert!(error.contains("pixel budget"), "{error}");
    }

    /// 完全省略 size 时保留模板尺寸，且不触发布局同步。
    #[test]
    fn keeps_template_size_when_size_is_omitted() {
        let (width, height, sync_size, warnings) =
            resolve_comfy_size(None, None, None, Some((1536, 1024)), "")
                .expect("omitted size");
        assert_eq!((width, height), (1536, 1024));
        assert!(!sync_size);
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    /// 省略 size 但配置了合法默认像素尺寸时，默认优先于模板且需要同步布局。
    #[test]
    fn prefers_configured_default_over_template_size() {
        let (width, height, sync_size, warnings) =
            resolve_comfy_size(None, None, Some("1024x768"), Some((512, 512)), "")
                .expect("configured default");
        assert_eq!((width, height), (1024, 768));
        assert!(sync_size);
        assert!(warnings.is_empty(), "{warnings:?}");
    }

    /// 既没有 size 也没有模板尺寸时才用 1024 兜底。
    #[test]
    fn falls_back_to_1024_when_size_and_template_are_absent() {
        let (width, height, sync_size, _) =
            resolve_comfy_size(None, None, None, None, "").expect("no size at all");
        assert_eq!((width, height), (1024, 1024));
        assert!(!sync_size);
    }

    /// 模型/渠道配了非 WxH 默认值时：告警并回退模板，不静默当作比例生效。
    #[test]
    fn warns_when_configured_default_is_not_pixel_size() {
        let (width, height, sync_size, warnings) =
            resolve_comfy_size(None, Some("16:9"), Some("16:9"), Some((1536, 1024)), "")
                .expect("default size");
        assert_eq!((width, height), (1536, 1024));
        assert!(!sync_size);
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(warnings[0].contains("16:9"), "{warnings:?}");
    }

    /// 默认值是合法像素但被能力白名单过滤时，告警必须说明是能力问题。
    #[test]
    fn warns_when_configured_default_is_filtered_by_capabilities() {
        let (width, height, sync_size, warnings) = resolve_comfy_size(
            None,
            Some("1536x1024"),
            None,
            Some((512, 512)),
            "supportedResolutions=`1K`",
        )
        .expect("filtered default");
        assert_eq!((width, height), (512, 512));
        assert!(!sync_size);
        assert_eq!(warnings.len(), 1, "{warnings:?}");
        assert!(warnings[0].contains("1536x1024"), "{warnings:?}");
        assert!(warnings[0].contains("1K"), "{warnings:?}");
    }

    fn prepare_with_size_targets(
        width_paths: Vec<String>,
        height_paths: Vec<String>,
    ) -> (PreparedGraph, HashMap<String, Vec<String>>) {
        let template = json!({
            "1": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } }
        });
        let mut map = HashMap::new();
        map.insert("width".to_string(), width_paths);
        map.insert("height".to_string(), height_paths);
        let prepared = prepare_graph_unlocked(&template, &map, "a prompt", None, 1536, 1024, 7, None, true);
        (prepared, map)
    }

    /// `paramMap` 把 width 显式关闭（`[]`）时，尺寸请求必须失败而不是静默按模板跑。
    #[test]
    fn rejects_size_when_width_target_is_disabled() {
        let (prepared, map) =
            prepare_with_size_targets(Vec::new(), vec!["1.height".to_string()]);
        let error = ensure_size_applied(&map, &prepared.injected, 1536, 1024)
            .expect_err("disabled width target must fail");
        assert!(error.contains("width"), "{error}");
        assert!(error.contains("upscale/restore"), "{error}");
    }

    /// height 同样是空数组时也不能静默。
    #[test]
    fn rejects_size_when_height_target_is_disabled() {
        let (prepared, map) =
            prepare_with_size_targets(vec!["1.width".to_string()], Vec::new());
        let error = ensure_size_applied(&map, &prepared.injected, 1536, 1024)
            .expect_err("disabled height target must fail");
        assert!(error.contains("height"), "{error}");
    }

    /// 路径拼错 / 节点没有该输入时（注入被跳过），尺寸请求也必须失败。
    #[test]
    fn rejects_size_when_height_target_path_does_not_exist() {
        let (prepared, map) = prepare_with_size_targets(
            vec!["1.width".to_string()],
            vec!["1.missing".to_string()],
        );
        let error = ensure_size_applied(&map, &prepared.injected, 1536, 1024)
            .expect_err("missing height target must fail");
        assert!(error.contains("1.inputs.missing"), "{error}");
    }

    /// 节点 id 本身不存在时也要报错，而不是当成「没写」。
    #[test]
    fn rejects_size_when_target_node_does_not_exist() {
        let (prepared, map) = prepare_with_size_targets(
            vec!["9.width".to_string()],
            vec!["1.height".to_string()],
        );
        let error = ensure_size_applied(&map, &prepared.injected, 1536, 1024)
            .expect_err("missing node must fail");
        assert!(error.contains("9.inputs.width"), "{error}");
    }

    /// `1.inputs.width` 形式与 `1.width` 归一，不能因此误报。
    #[test]
    fn accepts_size_targets_in_inputs_form() {
        let (prepared, map) = prepare_with_size_targets(
            vec!["1.inputs.width".to_string()],
            vec!["1.inputs.height".to_string()],
        );
        ensure_size_applied(&map, &prepared.injected, 1536, 1024).expect("normalized targets");
    }

    /// 多个目标（数组路径）必须全部落图。
    #[test]
    fn accepts_multiple_size_targets() {
        let template = json!({
            "1": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } },
            "2": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } }
        });
        let mut map = HashMap::new();
        map.insert(
            "width".to_string(),
            vec!["1.width".to_string(), "2.width".to_string()],
        );
        map.insert(
            "height".to_string(),
            vec!["1.height".to_string(), "2.height".to_string()],
        );
        let prepared = prepare_graph_unlocked(&template, &map, "a", None, 1536, 1024, 7, None, true);
        ensure_size_applied(&map, &prepared.injected, 1536, 1024).expect("all targets written");
    }

    /// width 与 height 映射到同一个输入时必须拒绝（否则后写的会覆盖前一个）。
    #[test]
    fn rejects_size_when_width_and_height_share_a_target() {
        let (prepared, map) = prepare_with_size_targets(
            vec!["1.width".to_string()],
            vec!["1.width".to_string()],
        );
        let error = ensure_size_applied(&map, &prepared.injected, 1536, 1024)
            .expect_err("shared target must fail");
        assert!(error.contains("both map to"), "{error}");
    }

    /// 两个目标都可写时正常通过，并且值确实落进图里。
    #[test]
    fn accepts_size_when_both_targets_are_written() {
        let (prepared, map) = prepare_with_size_targets(
            vec!["1.width".to_string()],
            vec!["1.height".to_string()],
        );
        ensure_size_applied(&map, &prepared.injected, 1536, 1024).expect("both targets written");
        assert_eq!(prepared.graph["1"]["inputs"]["width"], json!(1536));
        assert_eq!(prepared.graph["1"]["inputs"]["height"], json!(1024));
    }

    /// 尺寸变化导致布局 box 越界时，必须把越界说明带回给调用方（默认拒绝）。
    #[test]
    fn reports_layout_overflow_for_box_outside_requested_size() {
        let template = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": {
                "width": 1536,
                "height": 1024,
                "layout": "{\"width\":1536,\"height\":1024,\"items\":[{\"caption\":\"a wide banner\",\"box\":[0,0,1400,900]}]}"
            } }
        });
        let mut map = HashMap::new();
        map.insert("layout".to_string(), vec!["20.layout".to_string()]);
        let prepared = prepare_graph_unlocked(&template, &map, "a", None, 1024, 1024, 7, None, true);
        let overflow = prepared.layout_overflow.expect("overflow reported");
        assert!(overflow.contains("outside 1024x1024"), "{overflow}");
    }

    #[test]
    fn inverted_corners_are_structural_and_cannot_be_accepted_as_cropping() {
        let check = |x2| {
            check_moss_layouts(
                &mut json!({
                    "20": {"class_type":"MOSSLayoutBoard", "inputs":{"layout":{
                        "items":[{"label":"text","caption":"title","text":"雪","box":[980,100,x2,800]}]
                    }}}
                }),
                (1536, 1024),
                &Default::default(),
            )
        };
        assert!(check(500).errors.join(" ").contains("[x1, y1, x2, y2]"));
        assert!(check(1480).errors.is_empty());
        assert!(check(1600).overflow[0].contains("outside 1536x1024"));
    }

    /// box 全部在新画布内时不得误报越界。
    #[test]
    fn keeps_layout_overflow_empty_when_boxes_fit() {
        let template = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": {
                "width": 512,
                "height": 512,
                "layout": "{\"width\":512,\"height\":512,\"items\":[{\"caption\":\"a square subject\",\"box\":[0,0,400,400]}]}"
            } }
        });
        let mut map = HashMap::new();
        map.insert("layout".to_string(), vec!["20.layout".to_string()]);
        let prepared = prepare_graph_unlocked(&template, &map, "a", None, 1024, 1024, 7, None, true);
        assert!(prepared.layout_overflow.is_none());
    }

    /// 2% 容差内的比例归一化：16:9 选中 1344x768（误差约 1.56%）。
    #[test]
    fn normalizes_ratio_within_two_percent() {
        let (width, height) = resolve_ratio_size("16:9", &[(1344, 768), (1024, 1024)], None)
            .expect("close candidate");
        assert_eq!((width, height), (1344, 768));
    }

    /// 超出 2% 的候选必须拒绝，不能取最近值。
    #[test]
    fn rejects_ratio_without_close_candidate() {
        let error = resolve_ratio_size("21:9", &[(1024, 1024)], None)
            .expect_err("no candidate within 2%");
        assert!(error.contains("within 2%"), "{error}");
    }

    /// 没有声明任何像素候选时，提示补配置或改用显式 WxH。
    #[test]
    fn rejects_ratio_without_candidates() {
        let error = resolve_ratio_size("16:9", &[], None).expect_err("no candidates");
        assert!(error.contains("no pixel resolutions"), "{error}");
    }

    /// 只有图片输出节点时允许走 imagegen 管线。
    #[test]
    fn classifies_image_outputs() {
        let graph = json!({
            "1": { "class_type": "SaveImage", "inputs": { "images": ["2", 0] } }
        });
        assert!(classify_output_family_detail(&graph).is_ok());
    }

    /// 没有可识别的图片输出时，提交前拒绝（不能烧完 GPU 才报无图片）。
    /// 纯视频工作流是**已知非图片**（`Unsupported`），不是「未知」。
    #[test]
    fn rejects_workflow_without_image_output() {
        let graph = json!({
            "1": { "class_type": "SaveVideo", "inputs": { "video": ["2", 0] } }
        });
        let issue = classify_output_family_detail(&graph).expect_err("video only must fail");
        match &issue {
            OutputFamilyIssue::Unsupported(classes) => {
                assert_eq!(classes, &vec!["savevideo".to_string()]);
            }
            other => panic!("expected Unsupported, got {other:?}"),
        }
        assert!(issue.message().contains("non-image"), "{}", issue.message());
    }

    /// 图片 + 视频混合输出属于混合媒体，同样拒绝。
    #[test]
    fn rejects_mixed_media_outputs() {
        let graph = json!({
            "1": { "class_type": "SaveImage", "inputs": { "images": ["2", 0] } },
            "2": { "class_type": "SaveVideo", "inputs": { "video": ["3", 0] } }
        });
        let issue = classify_output_family_detail(&graph).expect_err("mixed media must fail");
        match &issue {
            OutputFamilyIssue::Mixed { image, others } => {
                assert_eq!(*image, 1);
                assert_eq!(others, &vec!["savevideo".to_string()]);
            }
            other => panic!("expected Mixed, got {other:?}"),
        }
    }

    /// 自定义节点的视频合成器（名字里没有 save/preview）也必须被识别为
    /// 非图片输出，不能被漏检成「只有图片」。
    #[test]
    fn rejects_mixed_output_with_custom_video_combiner() {
        let graph = json!({
            "1": { "class_type": "SaveImage", "inputs": { "images": ["2", 0] } },
            "2": { "class_type": "VHS_VideoCombine", "inputs": { "images": ["3", 0] } }
        });
        let issue =
            classify_output_family_detail(&graph).expect_err("VHS_VideoCombine must be mixed");
        match &issue {
            OutputFamilyIssue::Mixed { image, others } => {
                assert_eq!(*image, 1);
                assert_eq!(others, &vec!["vhs_videocombine".to_string()]);
            }
            other => panic!("expected Mixed, got {other:?}"),
        }
    }

    /// 纯自定义视频合成器没有任何图片输出 → Unsupported（而不是 NoTerminal）。
    #[test]
    fn rejects_custom_video_combiner_only() {
        let graph = json!({
            "1": { "class_type": "VHS_VideoCombine", "inputs": { "images": ["2", 0] } }
        });
        let issue = classify_output_family_detail(&graph).expect_err("video only must fail");
        assert!(matches!(issue, OutputFamilyIssue::Unsupported(_)), "{issue:?}");
    }

    /// 完全没有终止节点才是 NoTerminal。
    #[test]
    fn reports_no_terminal_output_separately() {
        let graph = json!({
            "1": { "class_type": "KSampler", "inputs": {} }
        });
        let issue = classify_output_family_detail(&graph).expect_err("no terminal");
        assert_eq!(issue, OutputFamilyIssue::NoTerminal);
    }

    /// 多 LoadImage 且无 Autogrow / 无角色声明时，多参考图必须拒绝。
    #[test]
    fn rejects_ambiguous_multi_loader_without_roles() {
        let graph = json!({
            "1": { "class_type": "LoadImage", "inputs": { "image": "a.png" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "b.png" } }
        });
        let error =
            ensure_reference_roles(&graph, false, 2, None).expect_err("ambiguous roles");
        assert!(error.contains("taskContract.inputs"), "{error}");
    }

    /// Autogrow 槽位是节点显式声明的多图输入，不需要额外角色声明。
    #[test]
    fn accepts_autogrow_slots_for_multiple_images() {
        let graph = json!({
            "1": { "class_type": "LoadImage", "inputs": { "image": "a.png" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "b.png" } },
            "3": { "class_type": "TextEncodeQwenImage21", "inputs": {
                "images.image_1": ["1", 0],
                "images.image_2": ["2", 0]
            } }
        });
        assert!(ensure_reference_roles(&graph, false, 2, None).is_ok());
    }

    /// taskContract 显式声明了角色时可以放行。
    #[test]
    fn accepts_declared_reference_roles() {
        let graph = json!({
            "1": { "class_type": "LoadImage", "inputs": { "image": "a.png" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "b.png" } }
        });
        let roles = json!({
            "image": { "role": "base", "nodePath": "1.image" },
            "image2": { "role": "mask", "nodePath": "2.image" }
        });
        assert!(ensure_reference_roles(&graph, false, 2, Some(&roles)).is_ok());
        // 只有 role、没有 nodePath 的声明不能放行：执行侧仍会按节点顺序分图。
        let role_only = json!({
            "image": { "role": "base" },
            "image2": { "role": "mask" }
        });
        assert!(ensure_reference_roles(&graph, false, 2, Some(&role_only)).is_err());
    }

    /// 只请求一张参考图时不触发角色消歧。
    #[test]
    fn ignores_single_reference_image() {
        let graph = json!({
            "1": { "class_type": "LoadImage", "inputs": { "image": "a.png" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "b.png" } }
        });
        assert!(ensure_reference_roles(&graph, false, 1, None).is_ok());
    }

    /// 显式 paramMap 同时映射 image 与 image2 时视为已解歧。
    #[test]
    fn accepts_explicit_param_map_roles() {
        let graph = json!({
            "1": { "class_type": "LoadImage", "inputs": { "image": "a.png" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "b.png" } }
        });
        let mut map = HashMap::new();
        map.insert("image".to_string(), vec!["1.image".to_string()]);
        map.insert("image2".to_string(), vec!["2.image".to_string()]);
        assert!(ensure_reference_roles(&graph, true, 2, None).is_ok());
    }

    /// supportedResolutions 的常见写法都要能提取像素候选。
    #[test]
    fn parses_resolution_candidates_from_common_formats() {
        let items = resolution_candidates("1K (1792x1008), 2K (2560x1440)");
        assert_eq!(items, vec![(1792, 1008), (2560, 1440)]);
        let items = resolution_candidates("1024x1024 1344x768");
        assert_eq!(items, vec![(1024, 1024), (1344, 768)]);
        assert!(resolution_candidates("1K, 2K").is_empty());
    }

    /// 中间 LoadVideo 节点不影响图片输出判定。
    #[test]
    fn ignores_intermediate_video_nodes_for_image_outputs() {
        let graph = json!({
            "1": { "class_type": "SaveImage", "inputs": { "images": ["2", 0] } },
            "2": { "class_type": "LoadVideo", "inputs": { "file": "x.mp4" } }
        });
        assert!(classify_output_family_detail(&graph).is_ok());
    }

    /// 动画图（SaveAnimatedWEBP）算图片输出。
    #[test]
    fn accepts_animated_image_outputs() {
        let graph = json!({
            "1": { "class_type": "SaveAnimatedWEBP", "inputs": { "images": ["2", 0] } }
        });
        assert!(classify_output_family_detail(&graph).is_ok());
    }

    /// 负坐标 / 退化 box 也算越界。
    #[test]
    fn reports_negative_and_degenerate_layout_boxes() {
        let template = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": {
                "width": 512,
                "height": 512,
                "layout": "{\"width\":512,\"height\":512,\"items\":[{\"caption\":\"negative origin\",\"box\":[-10,0,400,400]},{\"caption\":\"degenerate box\",\"box\":[400,400,100,100]}]}"
            } }
        });
        let mut map = HashMap::new();
        map.insert("layout".to_string(), vec!["20.layout".to_string()]);
        let prepared = prepare_graph_unlocked(&template, &map, "a", None, 1024, 1024, 7, None, true);
        let error = prepared.layout_error.expect("inverted box is not a cropping option");
        assert!(error.contains("items[1].box"), "{error}");
    }

    /// 只声明一个 role 或未知 role 不算解歧。
    #[test]
    fn rejects_partial_or_unknown_reference_roles() {
        let graph = json!({
            "1": { "class_type": "LoadImage", "inputs": { "image": "a.png" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "b.png" } }
        });
        let partial = json!({ "image": { "role": "base" } });
        assert!(ensure_reference_roles(&graph, false, 2, Some(&partial)).is_err());
        let unknown = json!({
            "image": { "role": "base" },
            "image2": { "role": "mystery" }
        });
        assert!(ensure_reference_roles(&graph, false, 2, Some(&unknown)).is_err());
    }

    /// 语义参数不能覆盖连线：必须保留 wiring。
    #[test]
    fn preserves_wiring_when_semantic_path_is_a_link() {
        let template = json!({
            "1": { "class_type": "EmptyLatentImage", "inputs": { "width": ["9", 0], "height": 512 } },
            "9": { "class_type": "Primitive", "inputs": { "value": 1024 } }
        });
        let mut map = HashMap::new();
        map.insert("width".to_string(), vec!["1.width".to_string()]);
        map.insert("height".to_string(), vec!["1.height".to_string()]);
        let prepared = prepare_graph_unlocked(&template, &map, "a", None, 1536, 1024, 7, None, true);
        assert_eq!(prepared.graph["1"]["inputs"]["width"], json!(["9", 0]));
        assert!(prepared
            .warnings
            .iter()
            .any(|warning| warning.contains("wiring was preserved")));
    }

    /// `params` 点号键同样不能覆盖连线。
    #[test]
    fn preserves_wiring_when_params_target_is_a_link() {
        let template = json!({
            "1": { "class_type": "EmptyLatentImage", "inputs": { "width": ["9", 0], "height": 512 } },
            "9": { "class_type": "Primitive", "inputs": { "value": 1024 } }
        });
        let mut extra = serde_json::Map::new();
        extra.insert("1.width".to_string(), json!(1536));
        let prepared = prepare_graph_unlocked(
            &template,
            &HashMap::new(),
            "a",
            None,
            1024,
            1024,
            7,
            Some(&extra),
            false,
        );
        assert_eq!(prepared.graph["1"]["inputs"]["width"], json!(["9", 0]));
        assert!(prepared
            .warnings
            .iter()
            .any(|warning| warning.contains("wiring was preserved")));
    }

    /// CFG=1 时 negative 没有实际作用，必须明确告警。
    #[test]
    fn warns_when_negative_has_no_effect_at_cfg_one() {
        let template = json!({
            "1": { "class_type": "CLIPTextEncode", "inputs": { "text": "" } },
            "2": { "class_type": "KSampler", "inputs": { "cfg": 1.0, "steps": 25 } }
        });
        let mut map = HashMap::new();
        map.insert("cfg".to_string(), vec!["2.cfg".to_string()]);
        map.insert("negative".to_string(), vec!["1.text".to_string()]);
        let prepared = prepare_graph_unlocked(
            &template,
            &map,
            "a",
            Some("blurry"),
            1024,
            1024,
            7,
            None,
            false,
        );
        assert!(
            prepared
                .warnings
                .iter()
                .any(|warning| warning.contains("CFG=1")),
            "{:?}",
            prepared.warnings
        );
    }

    /// CFG>1 时不告警。
    #[test]
    fn keeps_negative_effective_when_cfg_above_one() {
        let template = json!({
            "1": { "class_type": "CLIPTextEncode", "inputs": { "text": "" } },
            "2": { "class_type": "KSampler", "inputs": { "cfg": 4.5, "steps": 30 } }
        });
        let mut map = HashMap::new();
        map.insert("cfg".to_string(), vec!["2.cfg".to_string()]);
        map.insert("negative".to_string(), vec!["1.text".to_string()]);
        let prepared = prepare_graph_unlocked(
            &template,
            &map,
            "a",
            Some("blurry"),
            1024,
            1024,
            7,
            None,
            false,
        );
        assert!(!prepared
            .warnings
            .iter()
            .any(|warning| warning.contains("CFG=1")));
    }

    /// 图里不存在但节点定义声明为 optional 的输入允许新增；拼错的键拒绝。
    #[test]
    fn accepts_optional_input_declared_by_object_info() {
        let graph = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": { "layout": "" } }
        });
        let info = json!({
            "MOSSLayoutBoard": {
                "input": {
                    "optional": { "strict": ["BOOLEAN", {}] },
                    "required": { "layout": ["STRING", {}] }
                }
            }
        });
        assert!(input_declared_in_object_info(
            Some(&info),
            &graph,
            "20.strict"
        ));
        assert!(input_declared_in_object_info(
            Some(&info),
            &graph,
            "20.inputs.layout"
        ));
        assert!(!input_declared_in_object_info(
            Some(&info),
            &graph,
            "20.missing"
        ));
    }

    /// Readiness：只报告 object_info 里不存在的节点类。
    #[test]
    fn reports_missing_node_classes() {
        let graph = json!({
            "1": { "class_type": "SaveImage", "inputs": {} },
            "2": { "class_type": "MissingCustomNode", "inputs": {} }
        });
        let info = json!({ "SaveImage": {} });
        let missing = missing_node_classes(&graph, &info);
        assert_eq!(missing, vec!["MissingCustomNode".to_string()]);
    }

    fn bounds_graph() -> Value {
        json!({
            "3": { "class_type": "KSampler", "inputs": { "steps": 20, "cfg": 8.0, "sampler_name": "euler" } },
            "5": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } },
            "6": { "class_type": "LoadImage", "inputs": { "image": "old.png" } }
        })
    }

    fn bounds_info() -> Value {
        json!({
            "KSampler": {
                "input": {
                    "required": {
                        "steps": ["INT", { "default": 20, "min": 1, "max": 10000 }],
                        "cfg": ["FLOAT", { "default": 8.0, "min": 0.0, "max": 100.0, "step": 0.1 }],
                        "sampler_name": [["euler", "dpmpp_2m"]]
                    }
                }
            },
            "EmptyLatentImage": {
                "input": {
                    "required": {
                        "width": ["INT", { "default": 512, "min": 16, "max": 8192, "step": 8 }],
                        "height": ["INT", { "default": 512, "min": 16, "max": 8192, "step": 8 }]
                    }
                }
            },
            "LoadImage": {
                "input": { "required": { "image": [["old.png", "other.png"]] } }
            }
        })
    }

    /// 技术边界解析：INT / FLOAT / COMBO 与 min/max/step 都要落到结构里。
    #[test]
    fn parses_node_input_bounds() {
        let graph = bounds_graph();
        let info = bounds_info();
        let steps = input_bounds(Some(&info), &graph, "3.steps").expect("steps bounds");
        assert_eq!(
            steps.scalar,
            Some(crate::comfyui::policy::ScalarKind::Integer)
        );
        assert_eq!((steps.min, steps.max), (Some(1.0), Some(10000.0)));
        let cfg = input_bounds(Some(&info), &graph, "3.inputs.cfg").expect("cfg bounds");
        assert_eq!(cfg.scalar, Some(crate::comfyui::policy::ScalarKind::Float));
        assert_eq!(cfg.step, Some(0.1));
        let sampler = input_bounds(Some(&info), &graph, "3.sampler_name").expect("enum bounds");
        assert_eq!(
            sampler.options,
            Some(vec!["euler".to_string(), "dpmpp_2m".to_string()])
        );
        // 未声明的点号键没有技术边界，不能凭空拒绝。
        assert!(input_bounds(Some(&info), &graph, "3.missing").is_none());
    }

    /// 值校验：类型 / 枚举 / 范围 / 对齐；上传的参考图文件名跳过枚举。
    #[test]
    fn rejects_values_outside_node_contract() {
        let graph = bounds_graph();
        let info = bounds_info();
        let steps = input_bounds(Some(&info), &graph, "3.steps").unwrap();
        // R3 的三个反例：字符串、布尔、越界。
        assert!(check_input_bounds(&steps, &json!("99999"), "3.steps", false)
            .unwrap()
            .contains("must be an integer"));
        assert!(check_input_bounds(&steps, &json!(false), "3.steps", false)
            .unwrap()
            .contains("must be an integer"));
        assert!(check_input_bounds(&steps, &json!(10001), "3.steps", false)
            .unwrap()
            .contains("<= 10000"));
        assert!(check_input_bounds(&steps, &json!(20), "3.steps", false).is_none());

        let sampler = input_bounds(Some(&info), &graph, "3.sampler_name").unwrap();
        assert!(check_input_bounds(&sampler, &json!(123), "3.sampler_name", false)
            .unwrap()
            .contains("must be a string"));
        assert!(check_input_bounds(&sampler, &json!("unknown"), "3.sampler_name", false)
            .unwrap()
            .contains("must be one of"));
        assert!(check_input_bounds(&sampler, &json!("euler"), "3.sampler_name", false).is_none());

        let width = input_bounds(Some(&info), &graph, "5.width").unwrap();
        assert!(check_input_bounds(&width, &json!(1000), "5.width", false).is_none());
        assert!(check_input_bounds(&width, &json!(1023), "5.width", false)
            .unwrap()
            .contains("align to step 8"));
        assert!(check_input_bounds(&width, &json!(8), "5.width", false)
            .unwrap()
            .contains(">= 16"));

        // 参考图上传后的文件名不在缓存枚举里，不能被当成非法值。
        let image = input_bounds(Some(&info), &graph, "6.image").unwrap();
        assert!(check_input_bounds(&image, &json!("snow-ref-1.png"), "6.image", false)
            .unwrap()
            .contains("must be one of"));
        assert!(check_input_bounds(&image, &json!("snow-ref-1.png"), "6.image", true).is_none());
    }

    /// 多参考图的 `nodePath` 必须真正决定注入目标：声明 base@9 / mask@2 时，
    /// `image` 不能按节点 ID 顺序落到 2.image（那是 mask 槽）。
    #[test]
    fn declared_image_slots_follow_node_path_not_node_order() {
        let graph = json!({
            "2": { "class_type": "LoadImage", "inputs": { "image": "mask.png" } },
            "9": { "class_type": "LoadImage", "inputs": { "image": "base.png" } }
        });
        let declared = json!({
            "image": { "role": "base", "nodePath": "9.image" },
            "image2": { "role": "mask", "nodePath": "2.image" }
        });
        let map = declared_image_slot_map(Some(&declared), &graph).expect("valid declarations");
        assert_eq!(map.get("image"), Some(&vec!["9.image".to_string()]));
        assert_eq!(map.get("image2"), Some(&vec!["2.image".to_string()]));
    }

    /// 声明指向非 LoadImage 节点必须拒绝，不能当成放行凭证。
    #[test]
    fn rejects_declared_image_slot_that_is_not_a_loader() {
        let graph = json!({
            "2": { "class_type": "LoadImage", "inputs": { "image": "mask.png" } },
            "9": { "class_type": "KSampler", "inputs": { "seed": 1 } }
        });
        let declared = json!({ "image": { "role": "base", "nodePath": "9.image" } });
        let error = declared_image_slot_map(Some(&declared), &graph).expect_err("not a loader");
        assert!(error.contains("not a LoadImage"), "{error}");
    }

    /// 两个语义指向同一输入会让后写入的图覆盖前一张，必须拒绝。
    #[test]
    fn rejects_duplicate_declared_image_slots() {
        let graph = json!({
            "2": { "class_type": "LoadImage", "inputs": { "image": "mask.png" } }
        });
        let declared = json!({
            "image": { "role": "base", "nodePath": "2.image" },
            "image2": { "role": "mask", "nodePath": "2.image" }
        });
        let error = declared_image_slot_map(Some(&declared), &graph).expect_err("duplicate target");
        assert!(error.contains("same image input"), "{error}");
    }

    /// 只写 role 不写 nodePath 仍然拒绝（声明不是放行凭证）。
    #[test]
    fn rejects_declared_image_role_without_node_path() {
        let graph = json!({ "2": { "class_type": "LoadImage", "inputs": { "image": "a.png" } } });
        let declared = json!({ "image": { "role": "base" } });
        let error = declared_image_slot_map(Some(&declared), &graph).expect_err("missing nodePath");
        assert!(error.contains("nodePath"), "{error}");
    }

    #[test]
    fn moss_rejects_two_sources_only_on_the_same_explicit_board() {
        let inline =
            r#"{"items":[{"label":"text","caption":"title","text":"RED","box":[8,16,72,80]}]}"#;
        let extra = json!({"layout":{"items":[{"caption":"private draft","box":[0,0,100,100]}]}});
        let map = parse_param_map(r#"{"prompt":"20.prompt","layout":"20.layout"}"#).unwrap();
        let prepare = |prompt: &str, extra: Option<&Value>| {
            prepare_graph_unlocked(
                &graph(),
                &map,
                prompt,
                None,
                512,
                512,
                7,
                extra.and_then(Value::as_object),
                false,
            )
        };
        for prompt in [
            format!("STYLE\n<<layout>>\n{inline}"),
            "<<layout>>".to_string(),
            inline.to_string(),
            format!("plain prefix {inline}"),
            format!("```json\n{inline}\n```"),
            format!("STYLE\n```moss-layout\r\n{inline}\r\n```\nend"),
            format!("```moss_layout\n{inline}\n```"),
            format!("```\n{inline}\n```"),
        ] {
            let rejected = prepare(&prompt, Some(&extra));
            let message = rejected.layout_error.expect("two layout sources");
            assert!(message.contains("inline layout") && rejected.layout_overflow.is_none());
            assert!(!message.contains("RED") && !message.contains("private draft"));
            let legacy = prepare(&prompt, None);
            assert!(legacy.layout_error.is_none() && legacy.layout_counts.is_empty());
            assert_eq!(legacy.graph["20"]["inputs"]["prompt"], prompt);
        }
        for prompt in [
            "blue sky, {clouds|rain}",
            "items and a box",
            r#"{"color":"red"}"#,
            r#"prefix {"items":[]}"#,
            r#"{"items":[1,"cup"]}"#,
            "```json\n{bad}\n```",
        ] {
            let allowed = prepare(prompt, Some(&extra));
            assert!(allowed.layout_error.is_none());
            assert_eq!(allowed.layout_counts, [("20".into(), 1)]);
        }
        let mut other = json!({
            "1":{"class_type":"OtherBoard", "inputs":{"layout":inline, "prompt":inline}},
            "2":{"class_type":"MOSSLayoutBoard", "inputs":{"layout":["1",0], "prompt":inline}},
            "3":{"class_type":"MOSSLayoutBoard", "inputs":{"layout":"  ", "prompt":inline}},
            "4":{"class_type":"MOSSLayoutBoard", "inputs":{"layout":inline, "prompt":"prose"}}
        });
        let before = other.clone();
        let check = check_moss_layouts(&mut other, (512, 512), &Default::default());
        assert!(check.errors.is_empty());
        assert_eq!(check.expected, [("4".into(), 1)]);
        assert_eq!(other, before);
    }

    #[test]
    fn moss_filters_editor_state_without_redirecting_character_boxes_or_bypassing_locks() {
        let layout = json!({"items":[
            {"caption":"off", "box":[0,0,800,900], "enabled":false},
            {"caption":"object", "box":[0,0,64,64], "enabled":true, "id":"private", "locked":true},
            {"caption":"person", "box":[80,80,160,160], "locks":{"box":true}, "depth":0.7}
        ]});
        let mut original = graph();
        original["20"]["inputs"]["layout"] = layout;
        original["20"]["inputs"]["character_boxes"] = json!("1; +3");
        let mut submitted = original.clone();
        let check = check_moss_layouts(&mut submitted, (512, 512), &Default::default());
        assert!(check.errors.is_empty() && check.overflow.is_empty());
        assert_eq!(check.expected, [("20".into(), 2)]);
        assert_eq!(submitted["20"]["inputs"]["character_boxes"], "2");
        assert_eq!(
            submitted["20"]["inputs"]["layout"]["items"],
            json!([
                {"caption":"object", "box":[0,0,64,64]},
                {"caption":"person", "box":[80,80,160,160], "depth":0.7}
            ])
        );
        for field in ["layout", "character_boxes"] {
            let mut unchanged = original.clone();
            let locked = [format!("20.inputs.{field}")].into_iter().collect();
            let check = check_moss_layouts(&mut unchanged, (512, 512), &locked);
            assert!(check.errors[0].contains("locked"));
            assert_eq!(unchanged, original);
        }
        original["20"]["inputs"]["layout"]["items"][0]["enabled"] = json!("false");
        let check = check_moss_layouts(&mut original, (512, 512), &Default::default());
        assert!(check.errors[0].contains("enabled") && check.errors[0].contains("boolean"));
    }

    #[test]
    fn validates_moss_layouts_even_when_locked_and_ignores_other_boards() {
        let layout = json!({"items": [
            {"label": "object", "caption": "a cup", "box": [0, 0, 100, 100]},
            {"label": "text", "caption":"title", "text": "夜航西飞", "box": [0, 100, 200, 200]}
        ]});
        let mut graph = json!({
            "1":{"class_type":"MOSSLayoutBoard","inputs":{"layout":layout.to_string()}},
            "2":{"class_type":"MOSSLayoutBoard","inputs":{"layout":""}},
            "3":{"class_type":"OtherLayoutBoard","inputs":{"layout":"{bad"}},
            "4":{"class_type":"MOSSLayoutBoard","inputs":{"layout":["1",1]}}
        });
        let original = graph.clone();
        let check = check_moss_layouts(&mut graph, (512, 512), &Default::default());
        assert_eq!(graph, original);
        assert!(check.errors.is_empty() && check.overflow.is_empty());
        assert_eq!(check.expected, vec![("1".to_string(), 2)]);
        let mut bad = layout;
        bad["items"][1].as_object_mut().unwrap().remove("caption");
        graph["2"]["inputs"]["layout"] = json!(bad.to_string());
        let map = parse_param_map(r#"{"layout":["1.layout","2.layout"]}"#).unwrap();
        let locked = [normalize_path("2.layout")].into_iter().collect();
        let prepared = prepare_graph_with_size_mode(
            &graph,
            &map,
            "",
            None,
            512,
            512,
            None,
            None,
            SizeMode::Template,
            &locked,
        );
        assert_eq!(prepared.graph, graph);
        let error = prepared.layout_error.expect("invalid locked template");
        assert!(
            error.contains("2.layout.items[1]") && error.contains("caption"),
            "{error}"
        );
    }

    /// Readiness：模板引用但本机未装的模型文件必须报出来；示例参考图不参与。
    #[test]
    fn reports_missing_model_files_and_ignores_reference_images() {
        let graph = json!({
            "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "missing.safetensors" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "example-not-uploaded.png" } },
            "3": { "class_type": "CLIPTextEncode", "inputs": { "text": "hi" } }
        });
        let info = json!({
            "CheckpointLoaderSimple": { "input": { "required": {
                "ckpt_name": [["installed.safetensors"]]
            } } },
            "LoadImage": { "input": { "required": { "image": [["available.png"]] } } },
            "CLIPTextEncode": { "input": { "required": { "text": ["STRING", {}] } } }
        });
        let missing = missing_model_files(&graph, &info);
        assert_eq!(
            missing,
            vec!["CheckpointLoaderSimple.ckpt_name = missing.safetensors (not installed)"]
        );
    }

    /// ComfyUI 0.4x 的 DynamicCombo 选项是 `{key, inputs}` 对象。
    /// 只认字符串会把合法枚举读成空列表，进而误报成「模型未安装」。
    #[test]
    fn dynamic_combo_keys_are_valid_model_options() {
        let graph = json!({
            "60": {
                "class_type": "RTXVideoSuperResolution",
                "inputs": {
                    "images": ["8", 0],
                    "resize_type": "scale by multiplier",
                    "resize_type.scale": 2.0
                }
            }
        });
        let info = json!({
            "RTXVideoSuperResolution": { "input": { "required": {
                "images": ["IMAGE", {}],
                "resize_type": ["COMFY_DYNAMICCOMBO_V3", {
                    "options": [
                        {"key": "scale by multiplier", "inputs": {"scale": ["FLOAT", {"default": 2.0}]}},
                        {"key": "target dimensions", "inputs": {"width": ["INT", {"default": 1920}]}}
                    ]
                }]
            } } }
        });
        let bounds = input_bounds(Some(&info), &graph, "60.resize_type").unwrap();
        assert_eq!(
            bounds.options,
            Some(vec![
                "scale by multiplier".to_string(),
                "target dimensions".to_string()
            ])
        );
        assert!(check_input_bounds(
            &bounds,
            &json!("scale by multiplier"),
            "60.resize_type",
            false
        )
        .is_none());
        assert!(missing_model_files(&graph, &info).is_empty());
    }

    /// 三类输入必须分开：确认缺模型 / 普通枚举不匹配 / 选项格式未知。
    #[test]
    fn separates_missing_models_from_enum_and_unknown_options() {
        let graph = json!({
            "1": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "missing.safetensors" } },
            "2": { "class_type": "KSampler", "inputs": { "sampler_name": "future_sampler" } },
            "3": { "class_type": "RTXVideoSuperResolution", "inputs": { "resize_type": "scale by multiplier" } },
            "4": { "class_type": "MysteryLoader", "inputs": { "model_name": "mystery.gguf" } }
        });
        let info = json!({
            "CheckpointLoaderSimple": { "input": { "required": {
                "ckpt_name": [["installed.safetensors"]]
            } } },
            "KSampler": { "input": { "required": {
                "sampler_name": [["euler", "dpmpp_2m"]]
            } } },
            "RTXVideoSuperResolution": { "input": { "required": {
                "resize_type": ["COMFY_DYNAMICCOMBO_V3", {
                    "options": [
                        {"key": "scale by multiplier", "inputs": {}},
                        {"key": "target dimensions", "inputs": {}}
                    ]
                }]
            } } },
            "MysteryLoader": { "input": { "required": {
                "model_name": ["COMBO", { "options": [{"opaque": "shape"}] }]
            } } }
        });

        let scan = scan_model_files(&graph, &info);
        assert_eq!(
            scan.missing,
            vec!["CheckpointLoaderSimple.ckpt_name = missing.safetensors (not installed)"]
        );
        assert!(
            scan.unverified
                .iter()
                .any(|item| item.contains("MysteryLoader.model_name")),
            "unknown option shape must be unverified, got {:?}",
            scan.unverified
        );
        assert_eq!(
            invalid_option_values(&graph, &info),
            vec!["KSampler.sampler_name = future_sampler (not in current options)"]
        );
    }

    /// 加载器上的普通选项（如 UNETLoader.weight_dtype）不是模型文件：
    /// 只报参数问题，不能报「模型未安装」。
    #[test]
    fn loader_precision_option_is_not_a_model_resource() {
        let graph = json!({
            "1": { "class_type": "UNETLoader", "inputs": {
                "unet_name": "installed.safetensors",
                "weight_dtype": "fp8_e4m3fn"
            } }
        });
        let info = json!({
            "UNETLoader": { "input": { "required": {
                "unet_name": [["installed.safetensors"]],
                "weight_dtype": [["default", "fp16", "bf16"]]
            } } }
        });
        let scan = scan_model_files(&graph, &info);
        assert!(scan.missing.is_empty(), "{:?}", scan.missing);
        assert!(scan.unverified.is_empty(), "{:?}", scan.unverified);
        assert_eq!(
            invalid_option_values(&graph, &info),
            vec!["UNETLoader.weight_dtype = fp8_e4m3fn (not in current options)"]
        );

        let missing = json!({
            "1": { "class_type": "UNETLoader", "inputs": { "unet_name": "missing.gguf" } }
        });
        assert_eq!(
            scan_model_files(&missing, &info).missing,
            vec!["UNETLoader.unet_name = missing.gguf (not installed)"]
        );
    }

    /// MOSS 的 `reference_images.reference_N` 是图像连线：声明槽位后应解析到
    /// 上游 LoadImage.image，而不是按节点编号猜。
    #[test]
    fn declared_moss_image_links_resolve_to_upstream_loaders() {
        let graph = json!({
            "2": { "class_type": "LoadImage", "inputs": { "image": "base.png" } },
            "3": { "class_type": "LoadImage", "inputs": { "image": "ref.png" } },
            "5": {
                "class_type": "ApplyMossImageEdit",
                "inputs": {
                    "image": ["2", 0],
                    "reference_images.reference_0": ["3", 0]
                }
            }
        });
        let declared = json!({
            "image": { "nodePath": "5.image" },
            "image2": { "nodePath": "5.reference_images.reference_0" }
        });
        let map = declared_image_slot_map(Some(&declared), &graph).expect("valid MOSS slots");
        assert_eq!(map.get("image"), Some(&vec!["2.image".to_string()]));
        assert_eq!(map.get("image2"), Some(&vec!["3.image".to_string()]));
    }

    /// `output_node` 是权威信号：Image Saver 这类自定义输出节点必须能识别；
    /// 无法确认时是 Unconfirmed，不能冒充「确认不支持」。
    #[test]
    fn output_node_flag_recognizes_custom_savers_and_unconfirmed_nodes() {
        let image_saver = json!({
            "1": { "class_type": "Image Saver Simple", "inputs": {
                "images": ["2", 0],
                "show_preview": true
            } }
        });
        let info = json!({
            "Image Saver Simple": { "output_node": true, "output": ["STRING", "STRING"] }
        });
        assert!(classify_output_family_with_info(&image_saver, Some(&info)).is_ok());

        let saver_without_preview = json!({
            "1": { "class_type": "Image Saver Simple", "inputs": {
                "images": ["2", 0],
                "show_preview": false
            } }
        });
        match classify_output_family_with_info(&saver_without_preview, Some(&info)) {
            Err(OutputFamilyIssue::SavesOnly(classes)) => {
                assert!(classes.contains(&"image saver simple".to_string()));
            }
            other => panic!("expected SavesOnly, got {other:?}"),
        }

        // 真实无后缀注册名也走同一条归一化路径。
        let plain_saver = json!({
            "1": { "class_type": "Image Saver", "inputs": {
                "images": ["2", 0],
                "show_preview": false
            } }
        });
        let plain_info = json!({
            "Image Saver": { "output_node": true, "output": ["STRING", "STRING"] }
        });
        match classify_output_family_with_info(&plain_saver, Some(&plain_info)) {
            Err(OutputFamilyIssue::SavesOnly(classes)) => {
                assert!(classes.contains(&"image saver".to_string()));
            }
            other => panic!("expected SavesOnly for `Image Saver`, got {other:?}"),
        }

        // 类名没有任何已知图片关键字：只能判「无法确认」。
        let unknown_saver = json!({
            "1": { "class_type": "CustomSinkSaver", "inputs": { "images": ["2", 0] } }
        });
        match classify_output_family_with_info(&unknown_saver, None) {
            Err(OutputFamilyIssue::Unconfirmed(classes)) => {
                assert!(classes.contains(&"customsinksaver".to_string()));
            }
            other => panic!("expected Unconfirmed, got {other:?}"),
        }

        let video = json!({ "1": { "class_type": "SaveVideo", "inputs": {} } });
        let video_info = json!({
            "SaveVideo": { "output_node": true, "output": ["VIDEO"] }
        });
        assert_eq!(
            classify_output_family_with_info(&video, Some(&video_info)),
            Err(OutputFamilyIssue::Unsupported(vec!["savevideo".to_string()]))
        );

        // output_node 但既非图片、也非明确文本/媒体：只能判「无法确认」。
        let csv = json!({ "1": { "class_type": "CSVSaver", "inputs": {} } });
        let csv_info = json!({
            "CSVSaver": { "output_node": true, "output": ["STRING"] }
        });
        match classify_output_family_with_info(&csv, Some(&csv_info)) {
            Err(OutputFamilyIssue::Unconfirmed(classes)) => {
                assert!(classes.contains(&"csvsaver".to_string()));
            }
            other => panic!("expected Unconfirmed, got {other:?}"),
        }
    }

    /// 顶层已注入同一路径时，`params` 里的不同值必须给出冲突告警，
    /// 而不是静默 no-op（用户传 1024 却得到 512 且毫无提示）。
    #[test]
    fn warns_when_params_conflict_with_top_level_parameter() {
        let template = json!({
            "5": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } },
            "9": { "class_type": "SaveImage", "inputs": { "images": ["5", 0] } }
        });
        let mut map = HashMap::new();
        map.insert("width".to_string(), vec!["5.width".to_string()]);
        map.insert("height".to_string(), vec!["5.height".to_string()]);
        let mut extra = serde_json::Map::new();
        extra.insert("width".to_string(), json!(1024));
        let prepared = prepare_graph_unlocked(&template, &map, "p", None, 512, 512, 7, Some(&extra), false);
        assert!(
            prepared
                .warnings
                .iter()
                .any(|warning| warning.contains("top-level")),
            "{:?}",
            prepared.warnings
        );
        // 最终生效的仍是顶层值，告警如实反映了这一点。
        assert_eq!(
            read_path(&prepared.graph, "5.width").and_then(Value::as_i64),
            Some(512)
        );
    }

    /// 隐式写入（默认尺寸）同样不能越过目标锁：被锁的路径保留模板值。
    #[test]
    fn locked_targets_block_implicit_writes() {
        let template = json!({
            "6": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } },
            "3": { "class_type": "KSampler", "inputs": { "seed": 7, "width": 512 } }
        });
        let map: HashMap<String, Vec<String>> = [
            (
                "width".to_string(),
                vec!["6.width".to_string(), "3.width".to_string()],
            ),
            ("height".to_string(), vec!["6.height".to_string()]),
            ("seed".to_string(), vec!["3.seed".to_string()]),
        ]
        .into_iter()
        .collect();
        let mut locked = std::collections::HashSet::new();
        locked.insert("6.inputs.width".to_string());
        let prepared = prepare_graph(
            &template,
            &map,
            "p",
            None,
            1024,
            1024,
            Some(42),
            None,
            true,
            &locked,
        );
        // width/height 必须成对：任一目标被锁就整体保留模板尺寸，避免
        // latent 与布局节点只更新一边。seed 不在尺寸语义里，仍可写。
        assert_eq!(read_path(&prepared.graph, "6.width"), Some(&json!(512)));
        assert_eq!(read_path(&prepared.graph, "3.width"), Some(&json!(512)));
        assert_eq!(read_path(&prepared.graph, "3.seed"), Some(&json!(42)));
    }

    /// 被锁定的 layout 目标不能被尺寸同步改写（否则锁只挡住了显式参数）。
    #[test]
    fn locked_layout_target_is_not_rewritten_by_size_sync() {
        let template_layout = json!({
            "width": 512,
            "height": 512,
            "items": []
        })
        .to_string();
        let template = json!({
            "6": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } },
            "20": { "class_type": "MOSSLayoutBoard", "inputs": { "layout": template_layout.clone() } }
        });
        let map: HashMap<String, Vec<String>> = [
            ("width".to_string(), vec!["6.width".to_string()]),
            ("height".to_string(), vec!["6.height".to_string()]),
            ("layout".to_string(), vec!["20.layout".to_string()]),
        ]
        .into_iter()
        .collect();
        let mut locked = std::collections::HashSet::new();
        locked.insert("20.inputs.layout".to_string());
        let prepared = prepare_graph(
            &template,
            &map,
            "p",
            None,
            1024,
            768,
            Some(7),
            None,
            true,
            &locked,
        );
        assert_eq!(
            read_path(&prepared.graph, "20.layout").and_then(Value::as_str),
            Some(template_layout.as_str())
        );
    }

    /// P2：只锁住 width 时 height 也必须保留，不能只改一边尺寸。
    #[test]
    fn one_sided_size_lock_preserves_both_dimensions() {
        let template = json!({
            "6": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } }
        });
        let map: HashMap<String, Vec<String>> = [
            ("width".to_string(), vec!["6.width".to_string()]),
            ("height".to_string(), vec!["6.height".to_string()]),
        ]
        .into_iter()
        .collect();
        let mut locked = std::collections::HashSet::new();
        locked.insert("6.inputs.width".to_string());
        let prepared = prepare_graph(
            &template,
            &map,
            "p",
            None,
            1024,
            768,
            Some(7),
            None,
            true,
            &locked,
        );
        assert_eq!(read_path(&prepared.graph, "6.width"), Some(&json!(512)));
        assert_eq!(read_path(&prepared.graph, "6.height"), Some(&json!(512)));
    }

    /// P1：两张图只声明一个槽位（即使 nodePath 有效）也必须拒绝。
    #[test]
    fn rejects_partial_node_path_declaration_for_two_images() {
        let graph = json!({
            "1": { "class_type": "LoadImage", "inputs": { "image": "a.png" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "b.png" } }
        });
        let roles = json!({
            "image": { "role": "base", "nodePath": "1.image" }
        });
        assert!(ensure_reference_roles(&graph, false, 2, Some(&roles)).is_err());
    }

    /// P1：声明必须覆盖具体槽位；image + image99 不能代替 image2。
    #[test]
    fn rejects_declared_roles_that_do_not_cover_image2() {
        let graph = json!({
            "1": { "class_type": "LoadImage", "inputs": { "image": "a.png" } },
            "2": { "class_type": "LoadImage", "inputs": { "image": "b.png" } },
            "3": { "class_type": "LoadImage", "inputs": { "image": "c.png" } }
        });
        let roles = json!({
            "image": { "role": "base", "nodePath": "1.image" },
            "image99": { "role": "reference", "nodePath": "3.image" }
        });
        assert!(ensure_reference_roles(&graph, false, 2, Some(&roles)).is_err());
    }

    /// 布局最终检查：省略 size（sync_size=false）也要用模板尺寸检查，
    /// 并且遍历所有 layout 映射，而不是只看第一处。
    #[test]
    fn checks_all_layout_paths_even_without_size_sync() {
        let layout = |box_coords: [i64; 4]| {
            json!({
                "width": 512,
                "height": 512,
                "items": [{ "caption": "panel", "box": box_coords }]
            })
            .to_string()
        };
        let make_graph = |first: [i64; 4], second: [i64; 4]| {
            json!({
                "6": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } },
                "20": { "class_type": "MOSSLayoutBoard", "inputs": { "layout": layout(first) } },
                "21": { "class_type": "MOSSLayoutBoard", "inputs": { "layout": layout(second) } }
            })
        };
        let map: HashMap<String, Vec<String>> = [
            ("width".to_string(), vec!["6.width".to_string()]),
            ("height".to_string(), vec!["6.height".to_string()]),
            (
                "layout".to_string(),
                vec!["20.layout".to_string(), "21.layout".to_string()],
            ),
        ]
        .into_iter()
        .collect();
        // 第一处越界（sync_size=false 也必须检查）。
        let prepared = prepare_graph_unlocked(
            &make_graph([0, 0, 600, 600], [0, 0, 100, 100]),
            &map,
            "p",
            None,
            1024,
            1024,
            7,
            None,
            false,
        );
        assert!(prepared.layout_overflow.is_some(), "{:?}", prepared.warnings);
        // 只有第二处越界：必须遍历全部 layout 路径才能发现。
        let prepared = prepare_graph_unlocked(
            &make_graph([0, 0, 100, 100], [0, 0, 600, 600]),
            &map,
            "p",
            None,
            1024,
            1024,
            7,
            None,
            false,
        );
        assert!(prepared.layout_overflow.is_some(), "{:?}", prepared.warnings);
    }

    #[test]
    fn layout_uses_its_stage_dimensions_without_broadcasting_template_size() {
        let map = parse_param_map(r#"{"width":["1.width","4.width"],"height":["1.height","4.height"],"layout":"4.layout"}"#).unwrap();
        for (edge, w, overflow) in [(950, 1024, false), (1050, 1024, true), (950, 2048, false)] {
            let layout = json!({"width":w,"height":960,
                "items":[{"caption":"stage 4", "box":[800, 100, edge, 300]}]});
            let template = json!({
                "1":{"inputs":{"width":768,"height":768}},
                "4":{"class_type":"MOSSLayoutBoard","inputs":{"width":1024,"height":960,"layout":layout.to_string()}}
            });
            let prepared = prepare_graph_with_size_mode(
                &template,
                &map,
                "",
                None,
                768,
                768,
                None,
                None,
                SizeMode::Template,
                &Default::default(),
            );
            assert_eq!(prepared.graph, template);
            assert_eq!(prepared.layout_error.is_some(), w != 1024);
            assert_eq!(prepared.layout_overflow.is_some(), overflow);
        }
    }

    /// 像素预算覆盖显式、默认/清洗后与模板三种来源。
    #[test]
    fn pixel_budget_covers_all_size_sources() {
        assert!(ensure_pixel_budget(4096, 4096).is_ok());
        assert!(ensure_pixel_budget(8192, 8192).is_err());
        assert!(
            resolve_comfy_size(Some("8192x8192"), None, None, None, "none")
                .unwrap_err()
                .contains("pixel budget")
        );
        assert!(resolve_comfy_size(
            None,
            Some("8192x8192"),
            Some("8192x8192"),
            None,
            "none"
        )
        .is_err());
        assert!(
            resolve_comfy_size(None, None, None, Some((8192, 8192)), "none")
                .unwrap_err()
                .contains("pixel budget")
        );
    }

    /// 大整数不能被「超过 2^53 就跳过」放行；FLOAT 的 step 也要检查。
    #[test]
    fn enforces_large_integer_bounds_and_float_step() {
        let int_bounds = InputBounds {
            scalar: Some(crate::comfyui::policy::ScalarKind::Integer),
            min: Some(1.0),
            max: Some(10000.0),
            ..Default::default()
        };
        assert!(check_input_bounds(&int_bounds, &json!(9007199254740994u64), "steps", false)
            .unwrap()
            .contains("<= 10000"));
        // u64::MAX 与同值边界必须精确判等，不能被 f64 截断误杀。
        let seed_bounds = InputBounds {
            scalar: Some(crate::comfyui::policy::ScalarKind::Integer),
            min_int: Some(0),
            max_int: Some(u64::MAX as i128),
            ..Default::default()
        };
        assert!(check_input_bounds(&seed_bounds, &json!(u64::MAX), "seed", false).is_none());
        let float_bounds = InputBounds {
            scalar: Some(crate::comfyui::policy::ScalarKind::Float),
            min: Some(0.0),
            max: Some(100.0),
            step: Some(0.1),
            ..Default::default()
        };
        assert!(check_input_bounds(&float_bounds, &json!(8.0), "cfg", false).is_none());
        assert!(check_input_bounds(&float_bounds, &json!(8.05), "cfg", false)
            .unwrap()
            .contains("align to step"));
    }
}
