//! 工作流参数契约：从工作流图 + `/object_info` + 当前值，推导「Agent 怎么调」。
//!
//! 设计原则：
//! - 只描述**能确认**的东西。`layout` 这类 STRING 输入的真实结构从当前值反推，
//!   数组元素合并所有样本；无法确定必填/枚举时明确标注 `confidence: low`。
//! - 不凭字段名编造语义。节点级 `display_name` / `description` 优先，找不到就
//!   如实写「工作流输入 `name` (type)」。
//! - 执行器与 Agent 用同一份契约：工具描述取摘要，`comfyui-validate` /
//!   `comfyui-workflows` 返回完整结构与就绪状态，提交前用 `validate_params`
//!   校验参数键与 JSON 文本。

use std::collections::HashMap;

use serde_json::{json, Map, Value};

use super::convert;
use super::effective::Binding;
use super::policy::{ControlPolicy, Exposure};
use super::workflow::{read_path as value_at, RESERVED_EXTRA_KEYS};

/// 一个可被 Agent 传入的语义输入。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractInput {
    /// 语义名（`prompt` / `layout` / `image2` …）。
    pub name: String,
    /// 实际写入的点号键（可能多个落点）。
    pub maps_to: Vec<String>,
    /// string / integer / number / boolean / object / array / image
    pub value_type: String,
    /// 节点定义里的 required（Autogrow 视为非必填）；兼容字段，等同 `node_required`。
    pub required: bool,
    /// 节点定义里的 required，显式命名，避免与 `agent_required` 混淆。
    pub node_required: bool,
    /// Agent 是否**必须**提供覆盖值：节点必填且模板里没有可读值。
    pub agent_required: bool,
    #[serde(skip)]
    pub(crate) redact_values: bool,
    pub agent_writable: bool,
    pub workbench_editable: bool,
    pub role: Option<String>,
    pub template_value: Option<Value>,
    pub preset_value: Option<Value>,
    pub effective_default: Option<Value>,
    pub default_source: &'static str,
    /// `basic` / `advanced` / `locked`：该语义是否允许 Agent 修改。
    pub exposure: String,
    /// 落点来源：`builtin`（图推导）或 `paramMap`（显式配置）。
    pub resolved_from: String,
    /// 语义是否仍然暴露；`paramMap` 空数组表示显式关闭。
    pub exposed: bool,
    /// 未暴露的原因（如 `disabled by paramMap`）。
    pub reason: Option<String>,
    pub description: String,
    /// 结构化输入的子 schema（JSON Schema 子集 + `x-observed*` 标注）。
    pub schema: Option<Value>,
    /// 从当前值提取的精简示例（长字符串截断）。
    pub example: Option<Value>,
    /// `example` 是否被裁剪过（对象字段/数组元素/字符串长度）。
    ///
    /// 为 true 时示例**不能**当作可回传的完整默认值：被省略的字段/元素仍然
    /// 存在于模板中，Agent 需要完整结构时必须读取原始工作流或按 schema 构造。
    pub example_truncated: bool,
    /// 策略声明的推荐值/范围（仅 `agentControls.recommended` 提供时存在）。
    pub recommended: Option<String>,
    /// `high`（来自节点定义）/ `medium`（仅从当前样本推断）/ `low`（都没有）。
    /// 与 required 无关：节点是否必填不决定推导信心。
    pub confidence: String,
}

/// 一个工作流的完整调用契约。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowContract {
    /// 目前固定 `derived`：由工作流与节点定义自动分析得出。
    pub provenance: String,
    /// 原始 API 图的内容指纹，不含输出选择、参数覆盖和策略。
    pub workflow_hash: String,
    pub inputs: Vec<ContractInput>,
    pub warnings: Vec<String>,
}

/// 从工作流图推导契约；`object_info` 不可用时仍返回输入清单，但标注缺文档。
///
/// `overrides` 是当前生效模型项的显式 `paramMap`：必须与执行路径完全一致，
/// 否则 Agent 查到的落点会和实际写入的节点不同。
pub fn derive_contract(
    graph: &Value,
    object_info: Option<&Value>,
    overrides: Option<&HashMap<String, Vec<String>>>,
) -> WorkflowContract {
    derive_contract_with_policy(graph, object_info, overrides, None)
}

/// 同 [`derive_contract`]，但用模型项的控制策略决定每个语义的 exposure。
///
/// 解析结果同时供 describe、工具提示、校验与执行使用：`resolved_from` 说明
/// 落点来自内置推导还是 `paramMap`，`exposed` / `reason` 说明语义是否被关闭。
pub fn derive_contract_with_policy(
    graph: &Value,
    object_info: Option<&Value>,
    overrides: Option<&HashMap<String, Vec<String>>>,
    policy: Option<&ControlPolicy>,
) -> WorkflowContract {
    let scope = super::profile::WorkflowScope::new(graph, object_info, None);
    derive_scoped_contract(graph, &scope, object_info, overrides, policy)
}

/// 与设置页、工具共享已选输出的语义范围。显式覆盖和内容指纹仍基于原图。
pub fn derive_scoped_contract(
    graph: &Value,
    scope: &super::profile::WorkflowScope<'_>,
    object_info: Option<&Value>,
    overrides: Option<&HashMap<String, Vec<String>>>,
    policy: Option<&ControlPolicy>,
) -> WorkflowContract {
    let empty = HashMap::new();
    let overrides = overrides.unwrap_or(&empty);
    let default_policy = ControlPolicy::default();
    let policy = policy.unwrap_or(&default_policy);
    let binding = Binding::new(scope, object_info, overrides, policy);
    derive_bound(graph, scope, object_info, overrides, policy, &binding)
}

pub(super) fn derive_bound(
    graph: &Value,
    scope: &super::profile::WorkflowScope<'_>,
    object_info: Option<&Value>,
    overrides: &HashMap<String, Vec<String>>,
    policy: &ControlPolicy,
    binding: &Binding,
) -> WorkflowContract {
    let mut warnings = Vec::new();
    if scope
        .graph
        .as_object()
        .is_some_and(|nodes| convert::sampler_nodes(nodes).len() > 1)
    {
        warnings.push(convert::AMBIGUOUS_SAMPLERS.to_owned());
    }
    if object_info.is_none() {
        warnings.push(
            "object_info unavailable: required-ness and node documentation are unknown".to_string(),
        );
    }

    let mut inputs: Vec<ContractInput> = Vec::new();
    for (name, paths) in &binding.paths {
        let exposure = binding.exposure(name, policy);
        let resolved_from = if overrides.contains_key(name) {
            "paramMap"
        } else {
            "builtin"
        };
        // 显式关闭的语义必须继续出现在契约里（exposed=false + 原因），
        // 否则 Agent 会以为它不存在，或者以为可以绕过。
        if paths.is_empty() {
            inputs.push(ContractInput {
                name: name.clone(),
                template_value: None,
                preset_value: None,
                effective_default: None,
                default_source: "template",
                redact_values: true,
                role: None,
                agent_writable: false,
                workbench_editable: false,
                maps_to: Vec::new(),
                value_type: "disabled".to_string(),
                required: false,
                node_required: false,
                agent_required: false,
                exposure: Exposure::Locked.as_str().to_string(),
                resolved_from: resolved_from.to_string(),
                exposed: false,
                reason: Some("disabled by paramMap".to_string()),
                description: "该语义已被 paramMap 显式关闭；执行时保留模板值".to_string(),
                schema: None,
                example: None,
                example_truncated: false,
                recommended: None,
                confidence: "high".to_string(),
            });
            continue;
        }
        let Some(path) = paths.first() else {
            continue;
        };
        let current = value_at(&scope.graph, path);
        let (value_type, mut schema) = classify(graph, object_info, path, current, name);
        let control = policy.control(name);
        // 与写入侧一致：所有落点、同一落点的所有语义都参与边界收窄。
        for target in paths {
            schema = with_node_bounds(schema, object_info, graph, target, &value_type);
        }
        if value_type != "image" {
            for alias in binding.aliases(paths) {
                if let Some(control) = policy.control(alias) {
                    if control.min.is_some() || control.max.is_some() || control.options.is_some() {
                        schema.get_or_insert_with(|| json!({"type":value_type}));
                        schema = with_policy_bounds(schema, Some(control));
                    }
                }
            }
        }
        if matches!(value_type.as_str(), "object" | "array")
            && schema
                .as_ref()
                .and_then(|schema| schema.get("x-layoutStructure"))
                .is_none()
        {
            warnings.push(format!(
                "`{name}` schema is inferred from one sample; required keys and enums still need confirmation"
            ));
        }
        if current.is_none() {
            warnings.push(format!(
                "`{name}` maps to `{path}` but the current value could not be read"
            ));
        }
        let mut required_targets = paths
            .iter()
            .filter(|p| required_in_object_info(object_info, graph, p))
            .peekable();
        let node_required = required_targets.peek().is_some();
        // 任一必填落点未赋值才需要覆盖，不能只看多落点中的第一项。
        let agent_required =
            required_targets.any(|p| value_at(&scope.graph, p).is_none_or(Value::is_null));
        // confidence 只反映推导来源，不从 required 派生。
        let confidence = if has_node_definition(object_info, graph, path) {
            "high"
        } else if current.is_some() {
            "medium"
        } else {
            "low"
        };
        let description = control
            .and_then(|control| control.description.clone())
            .unwrap_or_else(|| describe_input(object_info, graph, path, name, &value_type));
        // 示例是「模板当前长什么样」的提示，不是可回传的默认值；裁剪必须显式标注。
        let (example, example_truncated) =
            match current.filter(|_| value_type != "image" && exposure != Exposure::Locked) {
                Some(value) => {
                    let (example, truncated) = example_for(value, 120);
                    (Some(example), truncated)
                }
                None => (None, false),
            };
        // `exposed` 必须与 `exposure` 一致：locked 的语义不能同时被标记为可写。
        // 之前这里硬编码 true，导致 agentControls 里显式标 locked 的语义
        // （例如 `character_boxes`）在 describe 输出里暴露成 `exposed: true`，
        // Agent 会以为它可以覆盖，直到提交时才被 policy 拒绝。
        let exposed = exposure != Exposure::Locked;
        let template_value = current
            .filter(|_| value_type != "image" && binding.safe(name))
            .cloned();
        inputs.push(ContractInput {
            description,
            name: name.clone(),
            maps_to: paths.clone(),
            effective_default: template_value.clone(),
            template_value,
            preset_value: None,
            default_source: "template",
            redact_values: !binding.safe(name),
            role: None,
            agent_writable: exposed,
            workbench_editable: exposed && binding.safe(name),
            value_type,
            required: node_required,
            node_required,
            agent_required: exposed && agent_required,
            exposure: exposure.as_str().to_string(),
            resolved_from: resolved_from.to_string(),
            exposed,
            reason: if exposed {
                None
            } else {
                Some("locked by agentControls".to_string())
            },
            schema,
            example,
            example_truncated,
            recommended: control.and_then(|control| control.recommended.clone()),
            confidence: confidence.to_string(),
        });
    }

    // 让 Agent 先看到最常用的语义，而不是字母序里排在后面的 layout。
    inputs.sort_by(|a, b| {
        contract_rank(&a.name)
            .cmp(&contract_rank(&b.name))
            .then_with(|| a.name.cmp(&b.name))
    });

    WorkflowContract {
        provenance: "derived".to_string(),
        workflow_hash: super::profile::workflow_hash(graph),
        inputs,
        warnings,
    }
}

/// 节点定义里是否能找到该输入所属的 class（决定 confidence，与 required 无关）。
fn has_node_definition(object_info: Option<&Value>, graph: &Value, path: &str) -> bool {
    let Some(info) = object_info else {
        return false;
    };
    let Some(node_id) = path.split('.').next() else {
        return false;
    };
    let Some(class_type) = graph
        .get(node_id)
        .and_then(|node| node.get("class_type"))
        .and_then(Value::as_str)
    else {
        return false;
    };
    info.get(class_type).is_some()
}

fn contract_rank(name: &str) -> usize {
    match name {
        "prompt" => 0,
        "negative" => 1,
        "image" => 2,
        "width" | "height" => 3,
        "seed" => 4,
        _ if name.starts_with("image") => 5,
        _ => 6,
    }
}

/// MOSSLayoutBoard 的稳定语义结构。
///
/// 不能只从模板样本反推：merge 版模板的 `layout` 是空字符串，样本推断会退化
/// 成 `string`/无 schema，导致缺 `box`/`text` 的布局也能通过校验并提交。
fn moss_layout_schema() -> Value {
    json!({
        "type": "object",
        "required": ["items"],
        "description": "Pixel layout only. Do not mix box with bbox, bbox_coord_space or bbox_format. Each item needs a non-blank caption; text items also need the exact text.",
        "x-forbiddenKeys": ["bbox", "bbox_coord_space", "bbox_format"],
        "properties": {
            "width": {"type": "integer"},
            "height": {"type": "integer"},
            "caption": {"type": "string"},
            "items": {
                "type": "array",
                "minItems": 1,
                "maxItems": 16,
                "items": {
                    "type": "object",
                    "required": ["box", "caption"],
                    "x-forbiddenKeys": ["bbox", "bbox_coord_space", "bbox_format"],
                    "properties": {
                        "label": {
                            "type": "string",
                            "enum": ["object", "text", "character"]
                        },
                        "enabled": {"type": "boolean", "description": "False excludes this box from generation. At least one box must remain enabled."},
                        "caption": {"type": "string", "x-nonBlank": true},
                        "text": {"type": "string"},
                        "box": {
                            "type": "array",
                            "items": {"type": "integer"},
                            "x-exactLength": 4,
                            "x-minPixelEdge": 8,
                            // 坐标语义必须写进 schema：这是 agent 唯一能发现它的地方。
                            // 曾有调用按 [x, y, w, h] 填写，x2 < x1 被判越界。
                            "description": "Pixel corners [x1, y1, x2, y2] (top-left, bottom-right), NOT [x, y, width, height]; requires 0 <= x1 < x2 <= canvas width and 0 <= y1 < y2 <= canvas height. Each side must be at least 8 pixels."
                        }
                    },
                    // label=text 的项必须带 text；object 项不要求。
                    "x-labelTextRequired": true
                }
            }
        },
        "x-layoutStructure": "moss"
    })
}

/// 只认已知节点的 layout 输入；不能把其它插件的同名字段当作 MOSS 像素稿。
pub(super) fn is_moss_board(node: &Value) -> bool {
    node.get("class_type")
        .and_then(Value::as_str)
        .is_some_and(|name| name.eq_ignore_ascii_case("MOSSLayoutBoard"))
}

fn is_moss_layout_node(graph: &Value, path: &str) -> bool {
    super::workflow::split_node_input(path)
        .is_some_and(|(id, field)| field == "layout" && is_moss_board(&graph[&id]))
}

/// 参数、就绪检查、最终执行图共用契约。后者还覆盖锁定模板、预设值及多目标写入。
pub(super) fn moss_layout_problems(value: &Value, path: &str) -> Vec<String> {
    let mut problems = Vec::new();
    validate_value(&moss_layout_schema(), value, path, &mut problems);
    problems
}

/// 类型判定：JSON 字符串会被解析为结构化类型，并生成子 schema。
pub(super) fn classify(
    graph: &Value,
    object_info: Option<&Value>,
    path: &str,
    current: Option<&Value>,
    name: &str,
) -> (String, Option<Value>) {
    if super::policy::is_image_semantic(name) {
        return ("image".to_string(), None);
    }
    // 已识别的布局节点使用稳定结构契约，不因模板为空串而退化成 string。
    if is_moss_layout_node(graph, path) {
        return ("object".to_string(), Some(moss_layout_schema()));
    }
    // 节点声明优先于模板值：模板里 `cfg: 1` 恰好是整数，不代表这个输入是整数
    // （KSampler 的 cfg 声明为 FLOAT）。按值定类型会把合法的 `cfg: 1.5` 判成
    // 「must be integer」，而 4.5 这类模板值又会显示成 number，同一语义两种口径。
    let declared = object_info
        .and_then(|info| object_info_declaration(info, graph, path))
        .and_then(|declaration| declaration.get(0))
        .and_then(Value::as_str);
    match (declared, current) {
        (Some("INT"), None | Some(Value::Number(_))) => return ("integer".to_string(), None),
        (Some("FLOAT"), None | Some(Value::Number(_))) => return ("number".to_string(), None),
        (Some("BOOLEAN"), None) => return ("boolean".to_string(), None),
        // 只有节点明确声明 BOOLEAN，才解释字符串值；普通文本里的 true/false 仍是字符串。
        (Some("BOOLEAN"), Some(Value::String(s)))
            if s.eq_ignore_ascii_case("true") || s.eq_ignore_ascii_case("false") =>
        {
            return ("boolean".to_string(), None);
        }
        _ => {}
    }
    let Some(value) = current else {
        return ("string".to_string(), None);
    };
    match value {
        Value::Object(_) => ("object".to_string(), Some(infer_schema(value))),
        Value::Array(_) => ("array".to_string(), Some(infer_schema(value))),
        Value::Bool(_) => ("boolean".to_string(), None),
        Value::Number(number) if number.is_i64() || number.is_u64() => {
            ("integer".to_string(), None)
        }
        Value::Number(_) => ("number".to_string(), None),
        Value::String(text) => {
            if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                if parsed.is_object() || parsed.is_array() {
                    let kind = if parsed.is_object() {
                        "object"
                    } else {
                        "array"
                    };
                    return (kind.to_string(), Some(infer_schema(&parsed)));
                }
            }
            ("string".to_string(), None)
        }
        Value::Null => ("string".to_string(), None),
    }
}

/// 取某个语义路径在 `/object_info` 里的输入声明（`["INT", {...}]` 这种数组）。
///
/// 路径形如 `6.text` / `6.inputs.text`；`images.image_1` 这类带点号的输入名
/// 必须整体保留，不能按点继续拆。先查 required，再查 optional。
fn object_info_declaration<'a>(
    object_info: &'a Value,
    graph: &Value,
    path: &str,
) -> Option<&'a Value> {
    let (node_id, name) = super::workflow::split_node_input(path)?;
    let class = graph.get(&node_id)?.get("class_type")?.as_str()?;
    super::workflow::input_declaration(Some(object_info), class, &name)
}

/// 把 `/object_info` 里的数值范围 / 枚举并入契约 schema。
///
/// 只补「节点明确声明」的信息；缺定义时保持原样，不猜范围。
fn with_node_bounds(
    schema: Option<Value>,
    object_info: Option<&Value>,
    graph: &Value,
    path: &str,
    value_type: &str,
) -> Option<Value> {
    let Some(info) = object_info else {
        return schema;
    };
    let Some(declaration) = object_info_declaration(info, graph, path) else {
        return schema;
    };
    // image 输入的 COMBO 是 ComfyUI input 目录里的文件名清单：不进契约。它既是
    // 本机文件列表（含用户私有图片名），也没有可操作价值 —— 参考图由 `images`
    // 参数注入，用户不需要从枚举里挑一个服务器上已有的文件。
    if value_type == "image" || super::workflow::upload_marker(declaration) {
        // 被拒绝的字符串别名也不能取得上传控件的文件枚举。
        return schema;
    }
    // COMBO：`[["euler", "dpmpp_2m"]]`
    let options = declaration.get(0).and_then(Value::as_array).or_else(|| {
        let config = declaration.get(1)?;
        config
            .as_array()
            .or_else(|| config.get("options")?.as_array())
    });
    let options = options.filter(|items| {
        !items.is_empty()
            && items
                .iter()
                .all(|v| v.is_string() || v.is_boolean() || v.is_number())
    });
    // INT / FLOAT：`["INT", { "min": .., "max": .., "step": .. }]`
    let bounds = declaration.get(1);
    if options.is_none() && bounds.is_none() {
        return schema;
    }
    let mut merged = schema.unwrap_or_else(|| json!({ "type": value_type }));
    let Some(map) = merged.as_object_mut() else {
        return Some(merged);
    };
    if let Some(options) = options {
        if let Some(existing) = map.get_mut("enum").and_then(Value::as_array_mut) {
            existing.retain(|option| options.contains(option));
        } else {
            map.insert("enum".to_string(), Value::Array(options.clone()));
        }
    }
    let Some(bounds) = bounds else {
        return Some(merged);
    };
    for (from, to) in [
        ("min", "minimum"),
        ("max", "maximum"),
        ("step", "multipleOf"),
    ] {
        if let Some(value) = bounds.get(from).filter(|v| v.is_number()) {
            let tighter = match (map.get(to).and_then(Value::as_f64), value.as_f64()) {
                (Some(old), Some(new)) if from == "max" => new < old,
                (Some(old), Some(new)) => new > old,
                _ => true,
            };
            if tighter {
                map.insert(to.to_string(), value.clone());
            }
        }
    }
    Some(merged)
}

/// 把 `agentControls` 的 min / max / options 并入契约 schema（与节点边界取交集）。
///
/// 与 `ControlPolicy::check_value` 同一组约束：执行侧拒绝的值，契约里就不能
/// 显示成允许。策略没声明的维度保持节点边界原样。
fn with_policy_bounds(
    schema: Option<Value>,
    control: Option<&super::policy::AgentControl>,
) -> Option<Value> {
    let Some(control) = control else {
        return schema;
    };
    if control.min.is_none() && control.max.is_none() && control.options.is_none() {
        return schema;
    }
    let mut merged = schema?;
    let Some(map) = merged.as_object_mut() else {
        return Some(merged);
    };
    let is_integer = map.get("type").and_then(Value::as_str) == Some("integer");
    // 整数输入保持整数边界：策略写 256.0 也不能把 schema 变成浮点。
    let render = |number: f64| -> Value {
        if is_integer && number.fract() == 0.0 {
            json!(number as i64)
        } else {
            json!(number)
        }
    };
    if let Some(min) = control.min {
        let tighter = map
            .get("minimum")
            .and_then(Value::as_f64)
            .map(|node| min > node)
            .unwrap_or(true);
        if tighter {
            map.insert("minimum".to_string(), render(min));
        }
    }
    if let Some(max) = control.max {
        let tighter = map
            .get("maximum")
            .and_then(Value::as_f64)
            .map(|node| max < node)
            .unwrap_or(true);
        if tighter {
            map.insert("maximum".to_string(), render(max));
        }
    }
    if let Some(options) = control.options.as_ref() {
        // 节点有枚举时取交集（策略不能放出节点不接受的值），否则直接用策略枚举。
        let allowed: Vec<Value> = match map.get("enum").and_then(Value::as_array) {
            Some(node_options) => options
                .iter()
                .filter(|option| {
                    node_options
                        .iter()
                        .any(|node| node.as_str() == Some(option))
                })
                .map(|option| json!(option))
                .collect(),
            None => options.iter().map(|option| json!(option)).collect(),
        };
        map.insert("enum".to_string(), Value::Array(allowed));
    }
    Some(merged)
}

/// 节点定义里是否把该输入声明为 required；Autogrow 允许 0 个，按非必填处理。
fn required_in_object_info(object_info: Option<&Value>, graph: &Value, path: &str) -> bool {
    let Some(info) = object_info else {
        return false;
    };
    let parts: Vec<&str> = path.split('.').collect();
    let Some(node_id) = parts.first() else {
        return false;
    };
    let Some(class_type) = graph
        .get(*node_id)
        .and_then(|node| node.get("class_type"))
        .and_then(Value::as_str)
    else {
        return false;
    };
    let input_name = if parts
        .get(1)
        .map(|part| part.eq_ignore_ascii_case("inputs"))
        .unwrap_or(false)
    {
        parts[2..].join(".")
    } else {
        parts[1..].join(".")
    };
    let Some(decl) = info
        .get(class_type)
        .and_then(|node| node.get("input"))
        .and_then(|input| input.get("required"))
        .and_then(|required| required.get(&input_name))
    else {
        return false;
    };
    let type_name = decl
        .get(0)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_uppercase();
    !type_name.contains("AUTOGROW")
}

fn describe_input(
    object_info: Option<&Value>,
    graph: &Value,
    path: &str,
    name: &str,
    value_type: &str,
) -> String {
    if let Some(info) = object_info {
        let parts: Vec<&str> = path.split('.').collect();
        if let Some(node_id) = parts.first() {
            if let Some(class_type) = graph
                .get(*node_id)
                .and_then(|node| node.get("class_type"))
                .and_then(Value::as_str)
            {
                if let Some(definition) = info.get(class_type) {
                    if let Some(description) = definition
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                    {
                        return format!("{description} (input `{name}`, {value_type})");
                    }
                    if let Some(display) = definition
                        .get("display_name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|text| !text.is_empty())
                    {
                        return format!("{display} input `{name}` ({value_type})");
                    }
                }
            }
        }
    }
    match name {
        "image" | "image2" | "image3" => "参考图上传后写入的工作流输入文件名".to_string(),
        "layout" => "JSON 文本；内部结构见 schema（从当前值推断，需确认）".to_string(),
        "character_boxes" => "JSON 文本；角色框列表（结构见 schema）".to_string(),
        "prompt" => "正向提示词".to_string(),
        "negative" => "负向提示词".to_string(),
        "seed" => "随机种子".to_string(),
        "width" | "height" => "输出尺寸".to_string(),
        _ => format!("工作流输入 `{name}` ({value_type})"),
    }
}

/// 从单个值推断 JSON Schema 子集；不写死 `required`，用 `x-observed*` 标注样本信息。
pub fn infer_schema(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let properties: Map<String, Value> = map
                .iter()
                .map(|(key, item)| (key.clone(), infer_schema(item)))
                .collect();
            json!({
                "type": "object",
                "properties": properties,
                "x-observedKeys": map.keys().cloned().collect::<Vec<_>>(),
            })
        }
        Value::Array(items) => {
            let items_schema = if items.is_empty() {
                json!({})
            } else if items.iter().all(Value::is_object) {
                // 合并所有元素的键：当前样本里出现过的字段都列出来，
                // 但不把它们标成 required（单样本不足以断言）。
                let mut merged: Map<String, Value> = Map::new();
                for item in items {
                    if let Some(map) = item.as_object() {
                        for (key, value) in map {
                            let next = infer_schema(value);
                            match merged.get_mut(key) {
                                Some(existing) => {
                                    // 同名字段在不同样本里可能是 integer / number：
                                    // 合并而不是保留首次观察，避免 schema 比模板
                                    // 自身还严格（例如 weight: 1 与 1.5）。
                                    *existing = merge_schema(existing, &next);
                                }
                                None => {
                                    merged.insert(key.clone(), next);
                                }
                            }
                        }
                    }
                }
                json!({ "type": "object", "properties": merged })
            } else if items.iter().all(Value::is_number) {
                // `box: [x1, y1, x2, y2]` 这类整数数组：不能让 Agent 看到 array<any>。
                if items
                    .iter()
                    .all(|item| item.as_i64().is_some() || item.as_u64().is_some())
                {
                    json!({ "type": "integer" })
                } else {
                    json!({ "type": "number" })
                }
            } else if items.iter().all(Value::is_string) {
                json!({ "type": "string" })
            } else if items.iter().all(Value::is_boolean) {
                json!({ "type": "boolean" })
            } else {
                json!({})
            };
            json!({
                "type": "array",
                "items": items_schema,
                "x-observedLength": items.len(),
            })
        }
        Value::String(text) => {
            if text.contains('\n') {
                json!({ "type": "string", "x-multiline": true })
            } else {
                json!({ "type": "string" })
            }
        }
        Value::Bool(_) => json!({ "type": "boolean" }),
        Value::Number(number) if number.is_i64() || number.is_u64() => {
            json!({ "type": "integer" })
        }
        Value::Number(_) => json!({ "type": "number" }),
        Value::Null => json!({ "type": "null" }),
    }
}

/// 合并两个观察到的 schema 类型；无法安全合并时放宽为 any。
fn merge_schema(left: &Value, right: &Value) -> Value {
    let left_type = left.get("type").and_then(Value::as_str).unwrap_or("");
    let right_type = right.get("type").and_then(Value::as_str).unwrap_or("");
    if left_type == right_type {
        return match left_type {
            // 同名对象/数组必须递归合并，否则嵌套字段会保留首样本的类型，
            // 导致模板自身第二份数据被拒。
            "object" => {
                let mut merged = left.clone();
                if let (Some(left_props), Some(right_props)) = (
                    left.get("properties").and_then(Value::as_object),
                    right.get("properties").and_then(Value::as_object),
                ) {
                    let mut properties = left_props.clone();
                    for (key, value) in right_props {
                        match properties.get_mut(key) {
                            Some(existing) => {
                                *existing = merge_schema(existing, value);
                            }
                            None => {
                                properties.insert(key.clone(), value.clone());
                            }
                        }
                    }
                    merged["properties"] = Value::Object(properties);
                }
                merged
            }
            "array" => {
                let mut merged = left.clone();
                if let (Some(left_items), Some(right_items)) =
                    (left.get("items"), right.get("items"))
                {
                    merged["items"] = merge_schema(left_items, right_items);
                }
                merged
            }
            _ => left.clone(),
        };
    }
    if matches!(
        (left_type, right_type),
        ("integer", "number") | ("number", "integer")
    ) {
        return json!({ "type": "number" });
    }
    // 类型冲突：低置信度样本不应拒绝模板自身的数据。
    json!({})
}

/// 从当前值生成精简示例：JSON 字符串先解析，长字符串截断，数组最多 2 项。
///
/// 返回 `(example, truncated)`：`truncated` 为 true 时调用方必须在契约里标注，
/// 否则 Agent 会把「省略了 4 个布局块」的示例当成完整模板回传。
fn example_for(value: &Value, max_string: usize) -> (Value, bool) {
    if let Value::String(text) = value {
        if let Ok(parsed) = serde_json::from_str::<Value>(text) {
            if parsed.is_object() || parsed.is_array() {
                return compact_example(&parsed, max_string);
            }
        }
    }
    compact_example(value, max_string)
}

fn compact_example(value: &Value, max_string: usize) -> (Value, bool) {
    match value {
        Value::String(text) => {
            let truncated: String = text.chars().take(max_string).collect();
            if text.chars().count() > max_string {
                (json!(format!("{truncated}…")), true)
            } else {
                (json!(text), false)
            }
        }
        Value::Array(items) => {
            // 对象数组（layout.items）只保留 2 个样本；坐标/标量数组
            // （box: [x1,y1,x2,y2]）必须完整保留，截断会教模型构造错误报文。
            let scalar = items
                .iter()
                .all(|item| !item.is_object() && !item.is_array());
            let limit = if scalar { 16 } else { 2 };
            let mut truncated = items.len() > limit;
            let compacted: Vec<Value> = items
                .iter()
                .take(limit)
                .map(|item| {
                    let (value, child_truncated) = compact_example(item, max_string);
                    truncated |= child_truncated;
                    value
                })
                .collect();
            (Value::Array(compacted), truncated)
        }
        Value::Object(map) => {
            let mut out = Map::new();
            let mut truncated = map.len() > 12;
            for (key, item) in map.iter().take(12) {
                let (value, child_truncated) = compact_example(item, max_string);
                truncated |= child_truncated;
                out.insert(key.clone(), value);
            }
            (Value::Object(out), truncated)
        }
        other => (other.clone(), false),
    }
}

/// 把「字符串形态的 JSON」压成一行类型摘要，供工具描述使用。
///
/// 例：`JSON object{width:integer, height:integer, items:array<object{label:string, caption:string, box:array<integer>}>}`
pub fn summarize_json_text(text: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(text).ok()?;
    if !(parsed.is_object() || parsed.is_array()) {
        return None;
    }
    Some(format!(
        "JSON {}",
        summarize_schema(&infer_schema(&parsed), 3)
    ))
}

/// Schema 的紧凑类型描述（限制深度与字段数，避免工具描述爆炸）。
pub fn summarize_schema(schema: &Value, depth: usize) -> String {
    let kind = schema.get("type").and_then(Value::as_str).unwrap_or("any");
    match kind {
        "object" => {
            if depth == 0 {
                return "object{…}".to_string();
            }
            let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
                return "object".to_string();
            };
            if properties.is_empty() {
                return "object{}".to_string();
            }
            let inner: Vec<String> = properties
                .iter()
                .take(10)
                .map(|(key, value)| format!("{key}:{}", summarize_schema(value, depth - 1)))
                .collect();
            let more = if properties.len() > 10 { ", …" } else { "" };
            format!("object{{{}{more}}}", inner.join(", "))
        }
        "array" => {
            let items = schema.get("items").unwrap_or(&Value::Null);
            format!(
                "array<{}>",
                summarize_schema(items, depth.saturating_sub(1))
            )
        }
        "integer" | "number" => {
            let mut text = kind.to_string();
            let min = schema.get("minimum");
            let max = schema.get("maximum");
            if min.is_some() || max.is_some() {
                text.push_str(&format!(
                    " (min={}, max={})",
                    min.map(Value::to_string).unwrap_or_else(|| "-".to_string()),
                    max.map(Value::to_string).unwrap_or_else(|| "-".to_string())
                ));
            }
            if let Some(step) = schema.get("multipleOf") {
                text.push_str(&format!(" step={step}"));
            }
            text
        }
        "string" => {
            let mut text = if schema.get("x-multiline").and_then(Value::as_bool) == Some(true) {
                "string(multiline)".to_string()
            } else {
                "string".to_string()
            };
            if let Some(options) = schema.get("enum").and_then(Value::as_array) {
                let rendered: Vec<String> = options.iter().take(8).map(Value::to_string).collect();
                text.push_str(&format!(
                    " one of [{}]{}",
                    rendered.join(", "),
                    if options.len() > 8 { ", …" } else { "" }
                ));
            }
            text
        }
        other => other.to_string(),
    }
}

/// 提交前校验 `params` 的键与结构化值。
///
/// 检查分两层：
/// 1. 键：未知键（既不是点号键，也不是当前工作流的语义名）→ 错误；
/// 2. 值：如果契约里有该输入的 schema，按类型递归校验（对象字段 / 数组元素）。
///    字符串形态的 JSON 会先解析再校验，`20.layout` 这类点号键也走同一条路径。
pub fn validate_params(
    param_map: &HashMap<String, Vec<String>>,
    contract: Option<&WorkflowContract>,
    extra: Option<&Map<String, Value>>,
) -> Vec<String> {
    let Some(extra) = extra else {
        return Vec::new();
    };
    let mut problems = Vec::new();
    for (key, raw_value) in extra {
        if RESERVED_EXTRA_KEYS.contains(&key.as_str()) {
            continue;
        }
        let is_dotted = key
            .split('.')
            .filter(|part| !part.trim().is_empty())
            .count()
            >= 2;
        // 点号键（`20.layout`）可以绕过语义名直接写节点：此时不应该因为
        // `param_map` 里没有这个 key 就跳过 schema 校验。
        let mapped_paths = param_map.get(key);
        if mapped_paths.is_none() && !is_dotted {
            let available: Vec<&str> = param_map.keys().map(String::as_str).collect();
            problems.push(format!(
                "params key `{key}` is neither a dotted workflow key nor a mapped semantic name; available: {}",
                available.join(", ")
            ));
            continue;
        }
        if mapped_paths.map(|paths| paths.is_empty()).unwrap_or(false) {
            // 显式关闭的语义：不注入，也不校验。
            continue;
        }

        let schema = contract
            .and_then(|contract| {
                contract
                    .inputs
                    .iter()
                    .find(|input| input.name == *key)
                    .or_else(|| {
                        contract.inputs.iter().find(|input| {
                            input
                                .maps_to
                                .iter()
                                .any(|path| canonical_path(path) == canonical_path(key))
                        })
                    })
            })
            .and_then(|input| input.schema.as_ref());

        let Some(schema) = schema else {
            // 没有 schema 时保留旧的最小检查（兼容手写 paramMap / 纯字符串字段）。
            if matches!(key.as_str(), "layout" | "character_boxes") {
                if let Value::String(text) = raw_value {
                    if serde_json::from_str::<Value>(text).is_err() {
                        problems.push(format!("params `{key}` must be valid JSON text"));
                    }
                }
            }
            continue;
        };

        let value = match raw_value {
            Value::String(text)
                if matches!(
                    schema.get("type").and_then(Value::as_str),
                    Some("object") | Some("array")
                ) =>
            {
                match serde_json::from_str::<Value>(text) {
                    Ok(parsed) => parsed,
                    Err(_) => {
                        problems.push(format!("params `{key}` must be valid JSON text"));
                        continue;
                    }
                }
            }
            other => other.clone(),
        };
        validate_value(schema, &value, key, &mut problems);
    }
    problems
}

/// Readiness 用：模板**当前值**与推导契约的结构是否一致。
///
/// 只检查结构化输入（object / array，例如 `layout` / `character_boxes`）：
/// 标量枚举属于「资源是否安装」，由 `workflow::missing_model_files` 单独负责，
/// 混在一起会让「模型缺失」和「schema 不兼容」难以区分。
pub fn current_structural_problems(graph: &Value, contract: &WorkflowContract) -> Vec<String> {
    let mut problems = Vec::new();
    for input in &contract.inputs {
        let Some(schema) = input.schema.as_ref() else {
            continue;
        };
        if !matches!(
            schema.get("type").and_then(Value::as_str),
            Some("object") | Some("array")
        ) {
            continue;
        }
        let Some(path) = input.maps_to.first() else {
            continue;
        };
        let Some(raw) = value_at(graph, path) else {
            continue;
        };
        let value = match raw {
            Value::String(text) => {
                // 空字符串是「未设置」，不是「非法 JSON」：MOSS 的 `layout` /
                // `character_boxes` 用空串表示「走纯提示词模式 / 无角色框」，
                // 这里报成 schema 错误会让 readiness 一直红灯，而其实际语义
                // 完全合法（真机提交验证过）。
                if text.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(text) {
                    Ok(parsed) => parsed,
                    Err(_) => {
                        problems.push(format!(
                            "`{}` ({}): current value is not valid JSON text",
                            input.name, path
                        ));
                        continue;
                    }
                }
            }
            other => other.clone(),
        };
        let mut local = Vec::new();
        validate_value(schema, &value, &input.name, &mut local);
        problems.extend(local);
    }
    problems
}

/// 按契约里的 JSON Schema 子集递归校验一个值。
///
/// 只校验类型与已知字段：单样本推断出的 `properties` 可能不全，未知字段放行；
/// `x-observedLength` 只作样本信息，不强制长度。
fn validate_value(schema: &Value, value: &Value, path: &str, problems: &mut Vec<String>) {
    let expected = schema.get("type").and_then(Value::as_str).unwrap_or("");
    let type_ok = match expected {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "integer" => value.as_i64().is_some() || value.as_u64().is_some(),
        "number" => value.is_number(),
        _ => true,
    };
    if !type_ok {
        problems.push(format!(
            "params `{path}` must be {expected}, got {}",
            value_type_name(value)
        ));
        return;
    }

    // required / enum / 精确长度：结构化契约不只在类型层面「看起来像」，缺字段
    // 或 box 长度不对必须在提交前失败（MOSS layout 的 fail-closed）。
    if let (Some(required), Some(map)) = (
        schema.get("required").and_then(Value::as_array),
        value.as_object(),
    ) {
        for key in required.iter().filter_map(Value::as_str) {
            if !map.contains_key(key) {
                problems.push(format!("params `{path}` is missing required field `{key}`"));
            }
        }
    }
    if let (Some(options), Some(text)) =
        (schema.get("enum").and_then(Value::as_array), value.as_str())
    {
        if !options.iter().any(|option| option.as_str() == Some(text)) {
            problems.push(format!(
                "params `{path}` must be one of [{}], got `{text}`",
                options
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
    }
    if let (Some(exact), Some(items)) = (
        schema.get("x-exactLength").and_then(Value::as_u64),
        value.as_array(),
    ) {
        if items.len() as u64 != exact {
            problems.push(format!(
                "params `{path}` must contain exactly {exact} item(s), got {}",
                items.len()
            ));
        }
    }
    if let (Some(min), Some(items)) = (
        schema.get("minItems").and_then(Value::as_u64),
        value.as_array(),
    ) {
        if (items.len() as u64) < min {
            problems.push(format!(
                "params `{path}` must contain at least {min} item(s), got {}",
                items.len()
            ));
        }
    }
    // label=text 的布局项必须带非空 text；object/character 项不要求。
    if schema.get("x-labelTextRequired").and_then(Value::as_bool) == Some(true) {
        if let Some(map) = value.as_object() {
            let label = map.get("label").and_then(Value::as_str).unwrap_or("");
            let has_text = map
                .get("text")
                .and_then(Value::as_str)
                .map(|text| !text.trim().is_empty())
                .unwrap_or(false);
            if label == "text" && !has_text {
                problems.push(format!(
                    "params `{path}.text` is required and must not be empty when `label` is `text`"
                ));
            }
        }
    }
    if schema["x-nonBlank"] == true && value.as_str().is_some_and(|s| s.trim().is_empty()) {
        problems.push(format!("params `{path}` must not be blank"));
    }
    if let (Some(keys), Some(map)) = (schema["x-forbiddenKeys"].as_array(), value.as_object()) {
        for key in keys.iter().filter_map(Value::as_str) {
            if map.contains_key(key) {
                problems.push(format!(
                    "params `{path}.{key}` cannot be used with pixel `box` coordinates"
                ));
            }
        }
    }
    if let (Some(max), Some(items)) = (schema["maxItems"].as_u64(), value.as_array()) {
        if items.len() as u64 > max {
            problems.push(format!("params `{path}` must contain at most {max} items"));
            return;
        }
    }
    if let Some(edge) = schema["x-minPixelEdge"].as_i64() {
        if let Some([x1, y1, x2, y2]) = value.as_array().map(Vec::as_slice) {
            let valid = |a: &Value, b: &Value| {
                a.as_i64()
                    .zip(b.as_i64())
                    .is_some_and(|(lo, hi)| hi.saturating_sub(lo) >= edge)
            };
            if !valid(x1, x2) || !valid(y1, y2) {
                problems.push(format!(
                    "params `{path}` must be ordered pixel corners [x1, y1, x2, y2] with both sides at least {edge}px"
                ));
            }
        }
    }

    if let (Some(properties), Some(map)) = (
        schema.get("properties").and_then(Value::as_object),
        value.as_object(),
    ) {
        for (key, child) in map {
            if let Some(child_schema) = properties.get(key) {
                validate_value(child_schema, child, &format!("{path}.{key}"), problems);
            }
        }
    }
    if let (Some(items_schema), Some(items)) = (schema.get("items"), value.as_array()) {
        for (index, item) in items.iter().enumerate() {
            validate_value(items_schema, item, &format!("{path}[{index}]"), problems);
        }
    }
}

/// 与写入器一致的路径归一化：`20.layout` 与 `20.inputs.layout` 视为同一目标。
fn canonical_path(path: &str) -> String {
    super::workflow::normalize_path(path)
}

fn value_type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(number) if number.is_i64() || number.is_u64() => "integer",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout_graph() -> Value {
        serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/moss-image-layout.api.json"
        )))
        .unwrap()
    }

    /// 模板值恰好是整数不代表输入是整数：`KSampler.cfg` 声明为 FLOAT，
    /// 模板里写成 `1` 时以前会把契约定成 integer，导致合法的 `cfg: 1.5`
    /// 在提交前被判为「must be integer」（真机 qwen-image-2.1-edit 即如此）。
    #[test]
    fn node_declared_float_overrides_integer_template_value() {
        let graph = json!({
            "8": { "class_type": "KSampler", "inputs": { "seed": 42, "cfg": 1, "steps": 25 } }
        });
        let object_info = json!({
            "KSampler": {
                "input": {
                    "required": {
                        "seed": ["INT", { "min": 0, "max": 1_000_000u64 }],
                        "cfg": ["FLOAT", { "min": 0.0, "max": 100.0, "step": 0.1 }],
                        "steps": ["INT", { "min": 1, "max": 10000 }]
                    }
                }
            }
        });

        let contract = derive_contract(&graph, Some(&object_info), None);
        let cfg = contract
            .inputs
            .iter()
            .find(|input| input.name == "cfg")
            .expect("cfg input");
        assert_eq!(cfg.value_type, "number", "cfg is declared FLOAT");
        assert_eq!(
            cfg.schema.as_ref().expect("cfg schema")["multipleOf"],
            json!(0.1)
        );

        let steps = contract
            .inputs
            .iter()
            .find(|input| input.name == "steps")
            .expect("steps input");
        assert_eq!(steps.value_type, "integer");
    }

    #[test]
    fn scoped_contract_keeps_flat_bounds_types_policy_and_original_hash() {
        let graph = json!({
            "1": {"class_type":"Custom", "inputs": {"tune.strength":1, "flag":"false", "text":"true", "config":"{\"x\":1}", "mode":"a"}},
            "2": {"class_type":"SaveImage", "inputs":{"images":["1",0]}},
            "3": {"class_type":"KSampler", "inputs":{"seed":42}},
            "4": {"class_type":"SaveImage", "inputs":{"images":["3",0]}}
        });
        let info = json!({"Custom":{"input":{"required":{
            "tune.strength":["FLOAT",{"min":0,"max":2,"step":0.5}], "flag":["BOOLEAN",{}],
            "text":["STRING",{}], "config":["STRING",{}], "mode":["COMBO",{"options":["a","b"]}]
        }}}});
        let task = json!({"outputs":{"nodeIds":["2"]}});
        let scope = super::super::profile::WorkflowScope::new(&graph, Some(&info), Some(&task));
        let overrides = ["tune.strength", "flag", "text", "config", "mode"]
            .into_iter()
            .map(|name| (name.to_owned(), vec![format!("1.inputs.{name}")]))
            .collect();
        let contract = derive_scoped_contract(&graph, &scope, Some(&info), Some(&overrides), None);
        let input = |name: &str| {
            contract
                .inputs
                .iter()
                .find(|item| item.name == name)
                .unwrap()
        };
        assert_eq!(contract.inputs.len(), 5);
        assert_eq!(
            input("tune.strength").schema,
            Some(json!({"type":"number","minimum":0,"maximum":2,"multipleOf":0.5}))
        );
        assert!(!input("tune.strength").exposed);
        assert_eq!(input("flag").value_type, "boolean");
        assert_eq!(input("text").value_type, "string");
        assert_eq!(input("config").value_type, "object");
        assert_eq!(
            input("mode").schema.as_ref().unwrap()["enum"],
            json!(["a", "b"])
        );
        assert_eq!(
            json!(contract)["workflowHash"],
            super::super::profile::workflow_hash(&graph)
        );
    }

    /// `image` 输入的 COMBO 是 ComfyUI input 目录里的文件名清单，不能进契约：
    /// 既泄露本机文件列表，也没有可操作价值（参考图走 `images` 注入）。
    #[test]
    fn image_input_does_not_leak_the_comfyui_input_directory() {
        let graph = json!({
            "4": { "class_type": "LoadImage", "inputs": { "image": "example.png" } }
        });
        let object_info = json!({
            "LoadImage": {
                "input": { "required": { "image": [["example.png", "private-photo.png"]] } }
            }
        });
        let contract = derive_contract(&graph, Some(&object_info), None);
        let image = contract
            .inputs
            .iter()
            .find(|input| input.name == "image")
            .expect("image input");
        assert_eq!(image.value_type, "image");
        assert!(
            image
                .schema
                .as_ref()
                .and_then(|schema| schema.get("enum"))
                .is_none(),
            "image enum must not leak the ComfyUI input directory: {:?}",
            image.schema
        );
    }

    #[test]
    fn derives_layout_contract_from_workflow() {
        let graph = layout_graph();
        let contract = derive_contract(&graph, None, None);
        let layout = contract
            .inputs
            .iter()
            .find(|input| input.name == "layout")
            .expect("layout input");

        assert_eq!(layout.value_type, "object");
        let schema = layout.schema.as_ref().expect("layout schema");
        assert_eq!(schema["type"], json!("object"));
        let properties = schema["properties"].as_object().expect("properties");
        assert!(properties.contains_key("items"), "{properties:?}");
        let items = &properties["items"];
        assert_eq!(items["type"], json!("array"));
        assert_eq!(items["items"]["type"], json!("object"));
        let item_properties = items["items"]["properties"].as_object().unwrap();
        for key in ["label", "caption", "box"] {
            assert!(
                item_properties.contains_key(key),
                "missing {key}: {item_properties:?}"
            );
        }
        assert_eq!(item_properties["box"]["type"], json!("array"));
        // 示例必须是结构化的，而不是一整段字符串；坐标元组不能被截断。
        let example = layout.example.as_ref().expect("layout example");
        assert!(example.is_object());
        let box_values = example["items"][0]["box"].as_array().expect("box example");
        assert_eq!(
            box_values.len(),
            4,
            "box must keep all 4 coordinates: {box_values:?}"
        );
    }

    #[test]
    fn summarizes_layout_json_without_dumping_the_string() {
        let graph = layout_graph();
        let value = value_at(&graph, "20.layout").expect("layout value");
        let text = value.as_str().unwrap();
        let summary = summarize_json_text(text).expect("summary");
        assert!(summary.contains("object{"), "{summary}");
        assert!(summary.contains("items:array<object{"), "{summary}");
        assert!(summary.contains("box:array<integer>"), "{summary}");
    }

    #[test]
    fn validates_unknown_keys_and_bad_layout_json() {
        let mut param_map = HashMap::new();
        param_map.insert("layout".to_string(), vec!["20.layout".to_string()]);
        param_map.insert("strict".to_string(), vec!["20.strict".to_string()]);

        let mut extra = Map::new();
        extra.insert("layout".to_string(), json!("{not json"));
        extra.insert("mystery".to_string(), json!(1));
        let problems = validate_params(&param_map, None, Some(&extra));
        assert!(problems.iter().any(|problem| problem.contains("mystery")));
        assert!(problems
            .iter()
            .any(|problem| problem.contains("valid JSON")));

        let mut good = Map::new();
        good.insert("layout".to_string(), json!({ "items": [] }));
        good.insert("strict".to_string(), json!(true));
        good.insert("7.steps".to_string(), json!(30));
        assert!(validate_params(&param_map, None, Some(&good)).is_empty());
    }

    /// 同名字段出现 integer / number 两种样本时，schema 必须放宽为 number，
    /// 否则 Agent 原样传回模板自身的数据会被拒绝。
    #[test]
    fn merges_integer_and_number_types_in_samples() {
        let schema = infer_schema(&json!([
            { "weight": 1 },
            { "weight": 1.5 }
        ]));
        assert_eq!(
            schema["items"]["properties"]["weight"]["type"],
            json!("number"),
            "{schema}"
        );
        let mut problems = Vec::new();
        validate_value(&schema, &json!([{ "weight": 1.5 }]), "items", &mut problems);
        assert!(problems.is_empty(), "{problems:?}");
    }

    /// 嵌套对象也要递归合并：只修直接字段会让第二份样本的 `cfg.strength`
    /// 仍被首样本的 integer 限制拒绝。
    #[test]
    fn merges_nested_object_types_in_samples() {
        let schema = infer_schema(&json!([
            { "cfg": { "strength": 1 } },
            { "cfg": { "strength": 1.5, "enabled": true } }
        ]));
        let cfg = &schema["items"]["properties"]["cfg"];
        assert_eq!(cfg["properties"]["strength"]["type"], json!("number"));
        assert_eq!(cfg["properties"]["enabled"]["type"], json!("boolean"));

        let mut problems = Vec::new();
        validate_value(
            &schema,
            &json!([{ "cfg": { "strength": 1.5, "enabled": true } }]),
            "items",
            &mut problems,
        );
        assert!(problems.is_empty(), "{problems:?}");
    }

    /// 契约里的 schema 必须真正参与校验：类型不符、点号键非法 JSON 都要拦截。
    #[test]
    fn validates_against_the_contract_schema() {
        let graph = layout_graph();
        let contract = derive_contract(&graph, None, None);
        let mut param_map = HashMap::new();
        param_map.insert("layout".to_string(), vec!["20.layout".to_string()]);

        let mut wrong_type = Map::new();
        wrong_type.insert("layout".to_string(), json!(42));
        let problems = validate_params(&param_map, Some(&contract), Some(&wrong_type));
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("must be object")),
            "{problems:?}"
        );

        let mut wrong_items = Map::new();
        wrong_items.insert("layout".to_string(), json!({ "items": "not an array" }));
        let problems = validate_params(&param_map, Some(&contract), Some(&wrong_items));
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("layout.items")),
            "{problems:?}"
        );

        // 点号键同样使用 layout 的 schema，不能绕过 JSON 检查。
        let mut dotted = Map::new();
        dotted.insert("20.layout".to_string(), json!("{not json"));
        let problems = validate_params(&param_map, Some(&contract), Some(&dotted));
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("valid JSON")),
            "{problems:?}"
        );

        // 等价写法 `20.inputs.layout` 必须命中同一份 schema。
        let mut canonical_dotted = Map::new();
        canonical_dotted.insert("20.inputs.layout".to_string(), json!("{not json"));
        let problems = validate_params(&param_map, Some(&contract), Some(&canonical_dotted));
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("valid JSON")),
            "{problems:?}"
        );
    }

    /// 节点 required 与 Agent required 必须分开：模板已有值的必填输入，
    /// 不需要 Agent 再提供覆盖；confidence 不从 required 派生。
    #[test]
    fn separates_node_required_from_agent_required() {
        let graph = json!({
            "1": { "class_type": "CLIPTextEncode", "inputs": { "text": "a cat" } },
            "2": { "class_type": "EmptyLatentImage", "inputs": { "width": 512, "height": 512 } }
        });
        let object_info = json!({
            "CLIPTextEncode": {
                "input": { "required": { "text": ["STRING", {}] } }
            },
            "EmptyLatentImage": {
                "input": { "required": { "width": ["INT", {}], "height": ["INT", {}] } }
            }
        });
        let mut overrides = HashMap::new();
        overrides.insert("prompt".to_string(), vec!["1.text".to_string()]);
        let contract = derive_contract(&graph, Some(&object_info), Some(&overrides));
        let prompt = contract
            .inputs
            .iter()
            .find(|input| input.name == "prompt")
            .expect("prompt");
        assert!(prompt.node_required, "node declares text as required");
        assert!(!prompt.agent_required, "template already has a value");
        assert_eq!(prompt.confidence, "high");
        assert_eq!(prompt.resolved_from, "paramMap");
    }

    /// `paramMap` 空数组表示显式关闭：契约里必须保留条目并说明原因。
    #[test]
    fn marks_disabled_semantic_as_not_exposed() {
        let graph = json!({
            "1": { "class_type": "CLIPTextEncode", "inputs": { "text": "a cat" } }
        });
        let mut overrides = HashMap::new();
        overrides.insert("negative".to_string(), Vec::new());
        let contract = derive_contract(&graph, None, Some(&overrides));
        let negative = contract
            .inputs
            .iter()
            .find(|input| input.name == "negative")
            .expect("negative stays visible");
        assert!(!negative.exposed);
        assert_eq!(negative.reason.as_deref(), Some("disabled by paramMap"));
        assert!(!negative.maps_to.iter().any(|path| path.contains("text")));
        assert_eq!(negative.exposure, "locked");
        assert_eq!(negative.resolved_from, "paramMap");
    }

    /// `agentControls` 里标成 locked 的语义，必须同时 `exposed = false`。
    ///
    /// 回归：这里曾把 `exposed` 硬编码为 true，于是 `character_boxes` 在
    /// describe 输出里既显示 `locked` 又显示 `exposed: true` —— Agent 会
    /// 以为可以覆盖，直到提交时才被 policy 拒绝。`exposed` 与 `exposure`
    /// 必须始终一致。
    #[test]
    fn locked_policy_marks_the_input_as_not_exposed() {
        let graph = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": {
                "width": 1536, "height": 1024,
                "layout": "",
                "character_boxes": "1, 3"
            } }
        });
        let mut overrides = HashMap::new();
        overrides.insert("layout".to_string(), vec!["20.layout".to_string()]);
        overrides.insert(
            "character_boxes".to_string(),
            vec!["20.character_boxes".to_string()],
        );
        let policy = crate::comfyui::policy::ControlPolicy::from_json(Some(&json!({
            "character_boxes": { "exposure": "locked" },
            "layout": { "exposure": "advanced" }
        })))
        .expect("valid policy");

        let contract = derive_contract_with_policy(&graph, None, Some(&overrides), Some(&policy));

        let boxes = contract
            .inputs
            .iter()
            .find(|input| input.name == "character_boxes")
            .expect("character_boxes stays visible for explainability");
        assert_eq!(boxes.exposure, "locked");
        assert!(
            !boxes.exposed,
            "a locked input must not be advertised as writable"
        );
        assert_eq!(boxes.reason.as_deref(), Some("locked by agentControls"));

        // 未被锁定的语义保持可写、无 reason。
        let layout = contract
            .inputs
            .iter()
            .find(|input| input.name == "layout")
            .expect("layout present");
        assert_eq!(layout.exposure, "advanced");
        assert!(layout.exposed, "an exposed input must be writable");
        assert_eq!(layout.reason, None);
    }

    /// 模型项的 agentControls 必须改变 exposure，而不是只影响展示。
    #[test]
    fn applies_policy_exposure_from_agent_controls() {
        let graph = json!({
            "1": { "class_type": "KSampler", "inputs": { "steps": 30, "cfg": 4.5 } }
        });
        let mut overrides = HashMap::new();
        overrides.insert("steps".to_string(), vec!["1.steps".to_string()]);
        overrides.insert("cfg".to_string(), vec!["1.cfg".to_string()]);
        let policy = ControlPolicy::from_json(Some(&json!({
            "steps": {"exposure": "basic"},
            "cfg": {"exposure": "locked"}
        })))
        .expect("valid policy");
        let contract = derive_contract_with_policy(&graph, None, Some(&overrides), Some(&policy));
        let steps = contract
            .inputs
            .iter()
            .find(|input| input.name == "steps")
            .unwrap();
        let cfg = contract
            .inputs
            .iter()
            .find(|input| input.name == "cfg")
            .unwrap();
        assert_eq!(steps.exposure, "basic");
        assert_eq!(cfg.exposure, "locked");
    }

    /// 契约范围 = 节点边界 ∩ agentControls：与执行侧 `check_value` 同源。
    ///
    /// 回归：契约曾只报节点边界（width 16-16384），策略限 256-4096 时
    /// 调用方按契约提交 8000 仍会被拒绝。
    #[test]
    fn contract_schema_intersects_node_and_policy_bounds() {
        let graph = json!({
            "1": { "class_type": "KSampler", "inputs": {
                "steps": 30, "cfg": 4.5, "sampler_name": "euler", "scheduler": "simple"
            } }
        });
        let info = json!({
            "KSampler": { "input": { "required": {
                "steps": ["INT", { "min": 1, "max": 10000 }],
                "cfg": ["FLOAT", { "min": 0.0, "max": 100.0, "step": 0.1 }],
                "sampler_name": [["euler", "dpmpp_2m", "ddim"]],
                "scheduler": [["simple", "karras"]]
            } } }
        });
        let mut overrides = HashMap::new();
        overrides.insert("steps".to_string(), vec!["1.steps".to_string()]);
        overrides.insert("cfg".to_string(), vec!["1.cfg".to_string()]);
        overrides.insert(
            "sampler_name".to_string(),
            vec!["1.sampler_name".to_string()],
        );
        overrides.insert("scheduler".to_string(), vec!["1.scheduler".to_string()]);
        let policy = ControlPolicy::from_json(Some(&json!({
            "steps": { "exposure": "advanced", "min": 10, "max": 60 },
            // 比节点更宽的下界不能放宽节点边界。
            "cfg": { "exposure": "advanced", "min": -5, "max": 8 },
            "sampler_name": { "exposure": "advanced", "options": ["euler", "uni_pc"] },
            // 只开放、不声明 options：必须保留节点全量枚举，不能被交集清空。
            "scheduler": { "exposure": "advanced" }
        })))
        .expect("valid policy");
        let contract =
            derive_contract_with_policy(&graph, Some(&info), Some(&overrides), Some(&policy));
        let schema_of = |name: &str| {
            contract
                .inputs
                .iter()
                .find(|input| input.name == name)
                .and_then(|input| input.schema.clone())
                .expect("schema present")
        };
        let steps = schema_of("steps");
        assert_eq!(steps["minimum"], json!(10));
        assert_eq!(steps["maximum"], json!(60));
        let cfg = schema_of("cfg");
        assert_eq!(cfg["minimum"].as_f64(), Some(0.0), "node lower bound wins");
        assert_eq!(cfg["maximum"].as_f64(), Some(8.0));
        let sampler = schema_of("sampler_name");
        assert_eq!(
            sampler["enum"],
            json!(["euler"]),
            "policy options cannot add values the node rejects"
        );
        assert_eq!(
            schema_of("scheduler")["enum"],
            json!(["simple", "karras"]),
            "no policy options = keep the full node enum"
        );
    }

    /// 示例被裁剪必须显式标记（C-05）：6 个布局项只留 2 个样本时，
    /// Agent 不能把这份示例当成完整模板原样回传。
    #[test]
    fn marks_truncated_layout_example() {
        let graph = layout_graph();
        let contract = derive_contract(&graph, None, None);
        let layout = contract
            .inputs
            .iter()
            .find(|input| input.name == "layout")
            .expect("layout input");
        let example = layout.example.as_ref().expect("layout example");
        assert_eq!(
            example["items"].as_array().expect("items example").len(),
            2,
            "object arrays are compacted to 2 samples"
        );
        assert!(
            layout.example_truncated,
            "6 sampled items were cut to 2; the contract must flag it"
        );
        let serialized = serde_json::to_value(layout).expect("serialize");
        assert_eq!(serialized["exampleTruncated"], json!(true));
    }

    /// MOSS 布局使用稳定的语义 schema，不从模板样本反推。
    #[test]
    fn uses_stable_schema_for_moss_layout_nodes() {
        let graph = layout_graph();
        let contract = derive_contract(&graph, None, None);
        let layout = contract
            .inputs
            .iter()
            .find(|input| input.name == "layout")
            .expect("layout input");
        let schema = layout.schema.as_ref().expect("layout schema");
        assert_eq!(schema["x-layoutStructure"], json!("moss"));
        assert_eq!(
            schema["properties"]["items"]["items"]["required"],
            json!(["box", "caption"])
        );
        assert_eq!(
            schema["properties"]["items"]["items"]["properties"]["box"]["x-exactLength"],
            json!(4)
        );
        // 坐标语义必须对 agent 可见，否则会按 [x, y, w, h] 误填。
        let box_description = schema["properties"]["items"]["items"]["properties"]["box"]
            ["description"]
            .as_str()
            .unwrap_or_default();
        assert!(
            box_description.contains("[x1, y1, x2, y2]"),
            "{box_description}"
        );
        // 稳定 schema 不需要「从单个样本推断」的告警。
        assert!(
            !contract
                .warnings
                .iter()
                .any(|warning| warning.contains("inferred from one sample")),
            "{:?}",
            contract.warnings
        );
    }

    /// 缺 required / 枚举 / 精确长度 / caption 的结构化输入必须 fail-closed。
    #[test]
    fn rejects_structurally_invalid_layout_values() {
        let cases = [
            (json!({"items": [{"caption": "x"}]}), "required field `box`"),
            (
                json!({"items": [{"caption": "x", "box": [0, 0, 1]}]}),
                "exactly 4",
            ),
            (
                json!({"items": [{"label": "text", "box": [0, 0, 1, 1]}]}),
                "must not be empty when `label` is `text`",
            ),
            (json!({"items": [{"box": [0, 0, 1, 1]}]}), "caption"),
            (json!({"items": []}), "at least 1 item"),
        ];
        for (value, needle) in cases {
            let problems = validate_layout_value(value);
            assert!(
                problems.iter().any(|problem| problem.contains(needle)),
                "expected `{needle}` in {problems:?}"
            );
        }
    }

    #[test]
    fn moss_pixel_schema_is_scoped_and_rejects_lossy_inputs() {
        let item = json!({"caption":"title", "box":[0,0,8,8],"text":"A","label":"text"});
        let valid = json!({"items":vec![item.clone(); 16]});
        assert!(validate_layout_value(valid).is_empty());
        for (value, field) in [
            (
                json!({"items":[{"label":"text","text":"A","box":[0,0,8,8]}]}),
                "caption",
            ),
            (json!({"items":[{"text":"A","box":[0,0,8,8]}]}), "caption"),
            (
                json!({"items":[{"caption":"  ","box":[0,0,8,8]}]}),
                "caption",
            ),
            (json!({"items":[{"caption":"cup","box":[0,0,7,8]}]}), "8px"),
            (
                json!({"items":[{"caption":"cup","box":[0,8,8,0]}]}),
                "[x1, y1, x2, y2]",
            ),
            (json!({"items":vec![item.clone(); 17]}), "16"),
        ] {
            let errors = validate_layout_value(value);
            assert!(errors.iter().any(|e| e.contains(field)), "{errors:?}");
        }
        for key in ["bbox", "bbox_coord_space", "bbox_format"] {
            let mut value = json!({"items":[item.clone()]});
            value[key] = json!("foreign");
            assert!(validate_layout_value(value.clone())
                .iter()
                .any(|e| e.contains(key)));
            value.as_object_mut().unwrap().remove(key);
            value["items"][0][key] = json!("foreign");
            assert!(validate_layout_value(value).iter().any(|e| e.contains(key)));
        }
        let other = json!({"20":{"class_type":"OtherLayoutBoard","inputs":{"layout":""}}});
        assert!(!is_moss_layout_node(&other, "20.layout"));
        assert!(is_moss_layout_node(&layout_graph(), "20.inputs.layout"));
    }

    /// 文字框的 caption 描述样式，text 保留原文，二者不可互相替代。
    #[test]
    fn accepts_structurally_valid_layout_value() {
        let problems = validate_layout_value(json!({"items": [
            {"label": "object", "caption": "a cup", "box": [0, 0, 10, 10]},
            {"label": "text", "caption": "title", "text": "标题", "box": [0, 10, 20, 20]}
        ]}));
        assert!(problems.is_empty(), "{problems:?}");
    }

    /// Readiness：模板当前的结构化值必须满足契约（缺 box 的布局要提前暴露）。
    #[test]
    fn flags_current_structural_problems() {
        let mut param_map = HashMap::new();
        param_map.insert("layout".to_string(), vec!["20.layout".to_string()]);
        let bad = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": {
                "layout": "{\"items\":[{\"label\":\"text\"}]}"
            } }
        });
        let contract = derive_contract(&bad, None, Some(&param_map));
        let problems = current_structural_problems(&bad, &contract);
        assert!(
            problems.iter().any(|problem| problem.contains("box")),
            "{problems:?}"
        );

        let good = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": {
                "layout": "{\"items\":[{\"caption\":\"a cup\",\"box\":[0,0,10,10]}]}"
            } }
        });
        let contract = derive_contract(&good, None, Some(&param_map));
        assert!(current_structural_problems(&good, &contract).is_empty());
    }

    /// 空字符串表示「未设置」，不是「非法 JSON」。
    ///
    /// 真机回归：`moss-image-layout-merge` 的 `20.layout` 是空串，节点把它定义
    /// 为「纯提示词模式」。旧逻辑用 `serde_json::from_str("")` 判失败，于是
    /// readiness 一直报 `not valid JSON text` 并 `ok=false`，但提交完全正常。
    #[test]
    fn empty_structured_value_is_unset_not_invalid_json() {
        let mut param_map = HashMap::new();
        param_map.insert("layout".to_string(), vec!["20.layout".to_string()]);

        for raw in ["", "   ", "\n"] {
            let graph = json!({
                "20": { "class_type": "MOSSLayoutBoard", "inputs": { "layout": raw } }
            });
            let contract = derive_contract(&graph, None, Some(&param_map));
            let problems = current_structural_problems(&graph, &contract);
            assert!(
                problems.is_empty(),
                "an empty `layout` is a valid unset value, not invalid JSON: {problems:?}"
            );
        }

        // 真正坏掉的 JSON 仍必须报出来 —— 放宽不能放宽到「什么都放过」。
        let broken = json!({
            "20": { "class_type": "MOSSLayoutBoard", "inputs": { "layout": "{not json" } }
        });
        let contract = derive_contract(&broken, None, Some(&param_map));
        assert!(
            current_structural_problems(&broken, &contract)
                .iter()
                .any(|problem| problem.contains("not valid JSON text")),
            "malformed JSON must still be reported"
        );
    }

    /// 用 MOSS 稳定 schema 校验一个 `layout` 值（与执行路径同一套规则）。
    fn validate_layout_value(value: Value) -> Vec<String> {
        let mut param_map = HashMap::new();
        param_map.insert("layout".to_string(), vec!["20.layout".to_string()]);
        let contract = WorkflowContract {
            provenance: "derived".to_string(),
            workflow_hash: String::new(),
            inputs: vec![ContractInput {
                name: "layout".to_string(),
                template_value: None,
                preset_value: None,
                effective_default: None,
                default_source: "template",
                redact_values: true,
                role: None,
                agent_writable: true,
                workbench_editable: true,
                maps_to: vec!["20.layout".to_string()],
                value_type: "object".to_string(),
                required: true,
                node_required: true,
                agent_required: false,
                exposure: "advanced".to_string(),
                resolved_from: "builtin".to_string(),
                exposed: true,
                reason: None,
                description: String::new(),
                schema: Some(moss_layout_schema()),
                example: None,
                example_truncated: false,
                recommended: None,
                confidence: "declared".to_string(),
            }],
            warnings: Vec::new(),
        };
        let mut extra = Map::new();
        extra.insert("layout".to_string(), value);
        validate_params(&param_map, Some(&contract), Some(&extra))
    }
}
