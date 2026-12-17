//! 工作流身份和设置页发现。候选只描述可映射的落点，不提供默认值，也不授予写权限。

use std::borrow::Cow;
use std::collections::HashSet;

use serde_json::Value;

/// 对完整 API 图计算指纹。递归排序对象键（包括数组中的对象），保留数组顺序和数值类型。
pub fn workflow_hash(graph: &Value) -> String {
    let mut canonical = graph.clone();
    canonical.sort_all_objects();
    blake3::hash(canonical.to_string().as_bytes())
        .to_hex()
        .to_string()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputNode {
    pub id: String,
    pub node_type: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub path: String,
    pub node_type: String,
    #[serde(rename = "type")]
    pub value_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ambiguity: Option<&'static str>,
}

/// 连线按 ComfyUI API 形式识别。即便上游节点缺失也不能把坏连线当作数组控件。
pub(super) fn link_source(value: &Value) -> Option<&str> {
    let [source, slot] = value.as_array()?.as_slice() else {
        return None;
    };
    slot.as_i64()?;
    source.as_str()
}

fn is_output(class: &str, info: Option<&Value>, profile: bool) -> bool {
    if let Some(marker) = info
        .and_then(|info| info.get(class))
        .and_then(|entry| entry.get("output_node"))
    {
        // 在线明确否定或声明损坏时，新预设不能靠类名重新获得终点身份。
        if profile || marker.as_bool() == Some(true) {
            return marker.as_bool() == Some(true);
        }
    }
    // 离线时只认明确的终止节点，不能把任意无下游的孤立节点当输出。
    let key = class
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    [
        "saveimage",
        "imagesave",
        "previewimage",
        "saveanimated",
        "savevideo",
        "videosave",
        "previewvideo",
        "savewebm",
        "videocombine",
        "saveaudio",
        "previewaudio",
        "savegif",
        "savewebp",
    ]
    .iter()
    .any(|kind| {
        if profile {
            key == *kind
        } else {
            key.contains(*kind)
        }
    }) || matches!(
        key.as_str(),
        "imagesaver"
            | "imagesaversimple"
            | "saveanimatedwebp"
            | "saveanimatedpng"
            | "vhsvideocombine"
    )
}

/// `output_nodes` 是可供改选的全部终点，`output_node_ids` 是执行根；
/// `graph` 是这些根的上游闭包。旧版无选择的图片段仍可离线推导。
pub struct WorkflowScope<'a> {
    pub graph: Cow<'a, Value>,
    pub output_nodes: Vec<OutputNode>,
    pub output_node_ids: Vec<String>,
    pub has_profile: bool,
    // 绑定与直接 derive_scoped_contract 都必须校验同一份角色，不信任 paramMap 自证。
    pub(crate) image_slots: Result<std::collections::HashMap<String, Vec<String>>, String>,
    error: Option<&'static str>,
}

fn select_outputs(
    outputs: &[OutputNode],
    task: Option<&Value>,
    profile: bool,
) -> Result<Vec<String>, &'static str> {
    if profile
        && task
            .and_then(|t| t.get("outputs"))
            .is_some_and(|o| !o.is_object())
    {
        return Err("taskContract.outputs must be an object");
    }
    if let Some(raw) = task.and_then(|t| t.pointer("/outputs/nodeIds")) {
        let ids = raw
            .as_array()
            .filter(|ids| !ids.is_empty())
            .ok_or("outputs.nodeIds must be a non-empty string array")?;
        let known: HashSet<_> = outputs.iter().map(|n| n.id.as_str()).collect();
        let mut seen = HashSet::new();
        return ids
            .iter()
            .map(|id| {
                let id = id.as_str().map(str::trim).unwrap_or_default();
                if id.is_empty() || !known.contains(id) || !seen.insert(id) {
                    return Err("outputs.nodeIds must select distinct terminal workflow outputs");
                }
                Ok(id.to_owned())
            })
            .collect();
    }
    let mut selected: Vec<_> = outputs
        .iter()
        .filter(|n| !n.node_type.to_ascii_lowercase().contains("preview"))
        .map(|n| n.id.clone())
        .collect();
    if selected.is_empty() {
        if profile {
            return Err("No confirmed non-preview workflow output; check object_info or explicitly select outputs.nodeIds");
        }
        selected.extend(outputs.iter().map(|n| n.id.clone()));
    }
    Ok(selected)
}

/// 只检查可达分支。迭代遍历避免深图递归；共享上游不是环。
fn active_graph<'a>(
    graph: &'a Value,
    roots: &[String],
    profile: bool,
) -> Result<Cow<'a, Value>, &'static str> {
    if roots.is_empty() {
        return Ok(Cow::Borrowed(graph));
    }
    let nodes = graph.as_object().ok_or("Invalid API workflow")?;
    let mut stack: Vec<_> = roots.iter().map(|id| (id.as_str(), false)).collect();
    let mut active = HashSet::new();
    let mut visiting = HashSet::new();
    while let Some((id, done)) = stack.pop() {
        if done {
            visiting.remove(id);
            continue;
        }
        if profile && visiting.contains(id) {
            return Err("Cycle in selected workflow graph");
        }
        if !active.insert(id) {
            continue;
        }
        let Some(node) = nodes.get(id) else {
            if profile {
                return Err("Missing upstream node in selected workflow graph");
            }
            active.remove(id);
            continue;
        };
        let inputs = node.get("inputs").and_then(Value::as_object);
        if profile {
            if id.trim().is_empty()
                || node["class_type"]
                    .as_str()
                    .is_none_or(|s| s.trim().is_empty())
                || inputs.is_none()
            {
                return Err("Malformed node in selected workflow graph");
            }
            visiting.insert(id);
            stack.push((id, true));
        }
        if let Some(inputs) = inputs {
            for value in inputs.values() {
                if let Some(source) = link_source(value) {
                    if profile && value[1].as_u64().is_none() {
                        return Err("Invalid output index in selected workflow graph");
                    }
                    stack.push((source, false));
                }
            }
        }
    }
    if active.len() == nodes.len() {
        Ok(Cow::Borrowed(graph))
    } else {
        Ok(Cow::Owned(Value::Object(
            nodes
                .iter()
                .filter(|(id, _)| active.contains(id.as_str()))
                .map(|(id, node)| (id.clone(), node.clone()))
                .collect(),
        )))
    }
}

impl<'a> WorkflowScope<'a> {
    pub fn new(graph: &'a Value, info: Option<&Value>, task: Option<&Value>) -> Self {
        let has_profile = task.and_then(|t| t.get("profile")).is_some();
        let mut output_nodes = Vec::new();
        for (id, node) in graph.as_object().into_iter().flatten() {
            let Some(class) = node.get("class_type").and_then(Value::as_str) else {
                continue;
            };
            if is_output(class, info, has_profile) {
                output_nodes.push(OutputNode {
                    id: id.clone(),
                    node_type: class.to_owned(),
                });
            }
        }
        output_nodes.sort_by(|a, b| a.id.cmp(&b.id));
        let plan = select_outputs(&output_nodes, task, has_profile)
            .and_then(|ids| active_graph(graph, &ids, has_profile).map(|graph| (graph, ids)));
        let (graph, output_node_ids, error) = match plan {
            Ok((graph, ids)) => (graph, ids, None),
            // 保持发现 API 不抛错，但未确认的图绝不退回整个模板或部分选择。
            Err(message) => (
                Cow::Owned(Value::Object(Default::default())),
                Vec::new(),
                Some(message),
            ),
        };
        let image_slots = super::workflow::scoped_image_slots(&graph, info, task);
        Self {
            graph,
            output_nodes,
            output_node_ids,
            has_profile,
            image_slots,
            error,
        }
    }

    pub fn ensure_valid(&self) -> Result<(), String> {
        self.error.map_or(Ok(()), |message| Err(message.to_owned()))
    }

    /// 一个节点声明了上传能力不代表任意 imageN 都能用；必须精确命中已确认的角色。
    pub(super) fn image_target_confirmed(&self, name: &str, path: &str) -> bool {
        let Ok(slots) = &self.image_slots else {
            return false;
        };
        if slots.is_empty() && !self.has_profile {
            return super::workflow::builtin_image_target(&self.graph, path);
        }
        slots.get(name).is_some_and(|targets| {
            targets
                .iter()
                .any(|p| super::workflow::normalize_path(p) == path)
        })
    }

    /// 在首张上传之前整组核验最终映射。路径必须可达、可写，且与已确认槽位完全一致。
    /// 不能仅凭 paramMap 有一个名为 image 的字符串输入就向该输入写入上传结果。
    pub fn ensure_image_targets(
        &self,
        paths: &std::collections::HashMap<String, Vec<String>>,
        info: Option<&Value>,
        explicit_image_slots: bool,
        count: usize,
    ) -> Result<(), String> {
        use super::workflow;
        self.ensure_valid()?;
        let slots = self.image_slots.as_ref().map_err(Clone::clone)?;
        if !slots.is_empty() && slots.len() != count {
            return Err("Every declared image role must be supplied exactly once".into());
        }
        if count == 0 {
            return Ok(());
        }
        let mut used = HashSet::new();
        for index in 1..=count {
            let name = if index == 1 {
                "image".to_owned()
            } else {
                format!("image{index}")
            };
            let targets = paths
                .get(&name)
                .or_else(|| {
                    if index == 1 {
                        None
                    } else {
                        paths.get(&format!("image_{index}"))
                    }
                })
                .filter(|p| !p.is_empty())
                .ok_or_else(|| format!("No `{name}` image upload target"))?;
            for target in targets {
                let path = workflow::normalize_path(target);
                let writable = workflow::split_node_input(target).is_some_and(|(id, field)| {
                    workflow::image_input(&self.graph[&id], &field, info)
                });
                if !writable || !self.image_target_confirmed(&name, &path) || !used.insert(path) {
                    return Err(format!("Unconfirmed, unreachable or duplicate image target `{target}` for `{name}`"));
                }
            }
        }
        workflow::ensure_reference_roles(
            &self.graph,
            explicit_image_slots || !slots.is_empty(),
            count,
            None,
        )
    }

    pub fn candidates(&self, info: Option<&Value>) -> Vec<Candidate> {
        self.candidates_for(info, &super::policy::ControlPolicy::default())
    }

    /// 采样器不是普通候选；只认该工作流对真实字段的显式授权，不接受别名代授权。
    pub fn candidates_for(
        &self,
        info: Option<&Value>,
        policy: &super::policy::ControlPolicy,
    ) -> Vec<Candidate> {
        let mut candidates = Vec::new();
        if self.output_nodes.is_empty() {
            return candidates;
        }
        let Some(nodes) = self.graph.as_object() else {
            return candidates;
        };
        let stages = super::convert::sampler_nodes(nodes);
        for (id, node) in nodes {
            let ambiguity = (stages.len() > 1 && stages.iter().any(|(stage, _)| *stage == id))
                .then_some(super::convert::AMBIGUOUS_SAMPLERS);
            let Some(class) = node.get("class_type").and_then(Value::as_str) else {
                continue;
            };
            if id.contains('.') || !valid_segment(id) {
                continue;
            }
            let terminal = self
                .output_nodes
                .binary_search_by(|output| output.id.cmp(id))
                .is_ok();
            let Some(inputs) = node.get("inputs").and_then(Value::as_object) else {
                continue;
            };
            for (name, value) in inputs {
                if !name.split('.').all(valid_segment)
                    || value.is_null()
                    || link_source(value).is_some()
                {
                    continue;
                }
                let path = super::workflow::input_path(id, name);
                let image = super::workflow::image_input(node, name, info);
                // 无法证明上传声明时也不能把文件名作为普通字符串供别名写入。
                if !image
                    && (super::workflow::input_declaration(info, class, name)
                        .is_some_and(super::workflow::upload_marker)
                        || terminal && !terminal_scalar(class, name, value, info, policy))
                {
                    continue;
                }
                // 文字内容（例如 MOSS 的 3/4 构图）不是字段身份。Agent 仍独立过滤示例值。
                let literal_prompt = matches!(
                    name.as_str(),
                    "prompt" | "text" | "text_l" | "text_g" | "negative_prompt"
                ) && value.as_str().is_some_and(|s| {
                    let s = s.trim();
                    !s.starts_with(['/', '\\', '{', '['])
                        && !s.contains("://")
                        && !s.contains(":\\")
                        && !s.contains(":/")
                        && !s.starts_with("Bearer ")
                        && !s.starts_with("sk-")
                        && s.contains(char::is_whitespace)
                });
                if !image
                    && ((unsafe_key(name) && !policy.allows_sampler_field(name))
                        || (!literal_prompt && unsafe_value(value)))
                {
                    continue;
                }
                let value_type = if image {
                    "image".to_owned()
                } else {
                    // 原始输入名不是 imageN 语义，只有上面的加载器才能接收上传。
                    let semantic = if name == "layout" { "layout" } else { "" };
                    super::contract::classify(&self.graph, info, &path, Some(value), semantic).0
                };
                candidates.push(Candidate {
                    path,
                    node_type: class.to_owned(),
                    value_type,
                    ambiguity,
                });
            }
        }
        candidates.sort_by(|a, b| a.path.cmp(&b.path));
        candidates
    }
}

/// 输出节点上的写入可能影响存盘和路由。只接纳明确声明的数值、布尔和提示词，
/// 不将任意 STRING、路径选择器、组合框或结构化配置当作生成参数。
fn terminal_scalar(
    class: &str,
    name: &str,
    value: &Value,
    info: Option<&Value>,
    policy: &super::policy::ControlPolicy,
) -> bool {
    let Some(entry) = info.and_then(|info| info.get(class)) else {
        return false;
    };
    if entry.get("output_node").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    let Some(decl) = super::workflow::input_declaration(info, class, name) else {
        return false;
    };
    let key = name.to_ascii_lowercase();
    if !super::workflow::literal_widget(decl)
        || name.starts_with('_')
        || name
            .split('.')
            .any(|part| unsafe_key(part) && !policy.allows_sampler_field(part))
        || [
            "internal",
            "metadata",
            "overwrite",
            "subfolder",
            "extension",
            "prefix",
            "suffix",
            "compression",
            "encrypt",
            "port",
            "debug",
        ]
        .iter()
        .any(|word| key.contains(*word))
    {
        return false;
    }
    let kind = decl.get(0);
    if policy.allows_sampler_field(name) {
        return value.is_string()
            && (kind.is_some_and(Value::is_array)
                || matches!(kind.and_then(Value::as_str), Some("STRING" | "COMBO")));
    }
    if decl.get(1).and_then(|opts| opts.get("options")).is_some() {
        return false;
    }
    match kind.and_then(Value::as_str) {
        Some("INT") => value.is_i64() || value.is_u64(),
        Some("FLOAT") => value.is_number(),
        Some("BOOLEAN") => value.is_boolean(),
        Some("STRING") => {
            matches!(
                name,
                "prompt"
                    | "text"
                    | "text_l"
                    | "text_g"
                    | "brief"
                    | "caption"
                    | "instruction"
                    | "positive"
                    | "positive_prompt"
                    | "negative"
                    | "negative_prompt"
                    | "negative_text"
            ) && value
                .as_str()
                .is_some_and(|s| !s.trim_start().starts_with(['{', '[']))
        }
        _ => false,
    }
}

pub(super) fn valid_segment(s: &str) -> bool {
    !s.is_empty() && s.trim() == s && !s.contains(['/', '\\']) && !s.chars().any(char::is_control)
}

pub(super) fn unsafe_key(name: &str) -> bool {
    let key = name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    key.is_empty()
        || key.ends_with("key")
        || key.ends_with("dir")
        || key.ends_with("name")
        || matches!(
            key.as_str(),
            "image"
                | "video"
                | "audio"
                | "model"
                | "vae"
                | "clip"
                | "lora"
                | "unet"
                | "prefix"
                | "format"
                | "seedcontrol"
                | "host"
                | "server"
                | "user"
                | "login"
                | "pwd"
        )
        || [
            "file",
            "path",
            "directory",
            "folder",
            "url",
            "uri",
            "endpoint",
            "output",
            "preview",
            "save",
            "upload",
            "download",
            "ckpt",
            "checkpoint",
            "sampler",
            "scheduler",
            "apikey",
            "password",
            "passwd",
            "token",
            "secret",
            "credential",
            "auth",
            "cookie",
            "header",
            "privatekey",
            "accesskey",
            "bearer",
            "session",
            "webhook",
            "proxy",
            "command",
            "script",
        ]
        .iter()
        .any(|word| key.contains(word))
}

pub(super) fn unsafe_value(value: &Value) -> bool {
    match value {
        Value::Object(fields) => fields
            .iter()
            .any(|(key, v)| unsafe_key(key) || unsafe_value(v)),
        Value::Array(items) => items.iter().any(unsafe_value),
        Value::String(text) => {
            let text = text.trim();
            if text.starts_with(['{', '[']) {
                if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                    return unsafe_value(&parsed);
                }
            }
            text.contains(['/', '\\'])
                || text.starts_with("Bearer ")
                || text.starts_with("sk-")
                || text.rsplit_once('.').is_some_and(|(_, ext)| {
                    matches!(
                        ext.to_ascii_lowercase().as_str(),
                        "safetensors"
                            | "ckpt"
                            | "pt"
                            | "pth"
                            | "onnx"
                            | "gguf"
                            | "bin"
                            | "png"
                            | "jpg"
                            | "jpeg"
                            | "webp"
                            | "mp4"
                            | "webm"
                    )
                })
        }
        _ => false,
    }
}

#[cfg(test)]
#[path = "scope_cases.rs"]
mod scope_cases;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prose_with_slashes_is_still_a_prompt_but_not_an_agent_example() {
        let graph = json!({
            "20":{"class_type":"MOSSLayoutBoard","inputs":{"prompt":"portrait, 3/4 view", "path":"/tmp/picture.png"}},
            "21":{"class_type":"SaveImage","inputs":{"images":["20",0]}}
        });
        let map = std::collections::HashMap::from([(
            "prompt".to_string(),
            vec!["20.prompt".to_string()],
        )]);
        let live = crate::comfyui::effective::resolve(&graph, None, &map, None, None).unwrap();
        assert!(live.candidates.iter().any(|c| c.path == "20.prompt"));
        assert!(!live.candidates.iter().any(|c| c.path == "20.path"));
        let public = crate::comfyui::effective::agent_projection(&live.contract);
        let prompt = public.inputs.iter().find(|i| i.name == "prompt").unwrap();
        assert!(prompt.workbench_editable && prompt.agent_writable);
        assert!(prompt.example.is_none());
    }

    #[test]
    fn hash_recursively_orders_keys_but_not_arrays() {
        let graph = json!({"z":[{"b":2,"a":1},3],"a":0});
        assert_eq!(
            workflow_hash(&graph),
            blake3::hash(br#"{"a":0,"z":[{"a":1,"b":2},3]}"#)
                .to_hex()
                .to_string()
        );
        assert_ne!(
            workflow_hash(&graph),
            workflow_hash(&json!({"a":0,"z":[3,{"a":1,"b":2}]}))
        );
    }

    #[test]
    fn cyclic_branches_terminate_and_unconnected_loaders_are_not_candidates() {
        let graph = json!({
            "1":{"class_type":"LoadImage","inputs":{"image":"unused.png"}},
            "2":{"class_type":"Custom","inputs":{"in":["3",0], "inputs.strength":0.4}},
            "3":{"class_type":"Custom","inputs":{"in":["2",0]}},
            "4":{"class_type":"VHS_VideoCombine","inputs":{"images":["2",0],"frame_rate":25}}
        });
        let scope = WorkflowScope::new(&graph, None, None);
        let candidates = scope.candidates(None);
        assert_eq!(candidates.len(), 1);
        let path = &candidates[0].path;
        assert_eq!(path, "2.inputs.inputs.strength");
        assert_eq!(
            super::super::workflow::read_path(&graph, path),
            Some(&json!(0.4))
        );
    }

    #[test]
    fn candidates_are_value_free_and_selected_by_reachable_output() {
        let graph = json!({
            "1":{"class_type":"LoadImage","inputs":{"image":"private.jpg"}},
            "2":{"class_type":"LoadImage","inputs":{"image":"unused.png"}},
            "3":{"class_type":"Edit","inputs":{"images.image_1":["1",0],"x.scale":1,"enabled":false,"words":"hello","list":[1,2],"config":"{\"n\":1}","n":1,
                "api_key":"hidden","auth.token":"hidden","options":{"password":"hidden"},"bad":["missing",0],"scheduler":"normal","sampler_name":"euler","ckpt_name":"m","src":"C:/private","output_dir":"tmp","filename_prefix":"test"}},
            "4":{"class_type":"SaveImage","inputs":{"images":["3",0],"quality":90}},
            "5":{"class_type":"CustomSink","inputs":{"image":["2",0]}},
            "6":{"class_type":"LoadImage","inputs":{"image":"orphan.png"}}
        });
        let info = json!({"CustomSink":{"output_node":true},"Edit":{"input":{"optional":{"x.scale":["FLOAT",{"min":0}]}}}});
        let task = json!({"outputs":{"nodeIds":["4"]}});
        let scope = WorkflowScope::new(&graph, Some(&info), Some(&task));
        assert_eq!(scope.output_nodes.len(), 2);
        let candidates = scope.candidates(Some(&info));
        let types: Vec<_> = candidates
            .iter()
            .map(|c| (c.path.as_str(), c.value_type.as_str()))
            .collect();
        assert_eq!(
            types,
            [
                ("1.image", "image"),
                ("3.config", "object"),
                ("3.enabled", "boolean"),
                ("3.list", "array"),
                ("3.n", "integer"),
                ("3.words", "string"),
                ("3.x.scale", "number")
            ]
        );
        assert_eq!(
            json!(candidates[0]),
            json!({"path":"1.image","nodeType":"LoadImage","type":"image"})
        );
        let stale = json!({"outputs":{"nodeIds":["missing"]}});
        assert!(WorkflowScope::new(&graph, Some(&info), Some(&stale))
            .candidates(Some(&info))
            .is_empty());
    }
}
