//! 原生工作流的执行契约。展示元数据不授予写权限；校验的是注入前的同一份图。
use std::collections::{HashMap, HashSet};

use napi::{Error, Result, Status};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::{required_string, ImageGenChannel, ImageGenModelItem, TOOL_GENERATE};
use crate::comfyui::{contract, policy::is_image_semantic, profile::workflow_hash, workflow};

type Paths = HashMap<String, Vec<String>>;

pub(super) fn invalid(reason: impl Into<String>) -> Error {
    let reason: String = reason.into();
    Error::new(Status::InvalidArg, reason)
}

/// 身份约束必须命中真实 ID，不能用名称、协议或两个空值互相匹配。
fn check_identity(args: &Value, field: &str, actual: Option<&str>) -> Result<()> {
    if let Some(expected) = args.get(field) {
        let id = actual.map(str::trim).filter(|id| !id.is_empty());
        if id.is_none() || expected.as_str().map(str::trim) != id {
            return Err(invalid(format!(
                "missing or mismatched {field}; refusing workflow reroute"
            )));
        }
    }
    Ok(())
}

/// 最新重跑仍带身份约束；任何工作流约束（包括非法值）都不能走云端。
pub(super) fn check_route(args: &Value, channel: &ImageGenChannel) -> Result<()> {
    if !channel.provider.eq_ignore_ascii_case("comfyui")
        && [
            "workflowChannelId",
            "workflowProfileId",
            "workflowHash",
            "executionHash",
            "profileRevision",
        ]
        .iter()
        .any(|key| args.get(*key).is_some())
    {
        return Err(invalid(
            "Workflow constraints require a ComfyUI channel; refusing cloud fallback",
        ));
    }
    check_identity(args, "workflowChannelId", Some(&channel.id))
}

/// 仅宿主确认工作台身份后调用。参数只用于核对路由，不可授予工作台权限。
pub(super) fn check_workbench_route(
    args: &Value,
    channel: &ImageGenChannel,
    item: Option<&ImageGenModelItem>,
    base_url: &str,
) -> Result<()> {
    let local = crate::comfyui::client::is_loopback_endpoint(base_url);
    let model = args
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !local
        || !channel.enabled
        || !channel.provider.eq_ignore_ascii_case("comfyui")
        || base_url != super::channel_base_url(channel)
        || channel.id.trim().is_empty()
        || channel.id.trim().eq_ignore_ascii_case("auto")
        || args.get("provider").and_then(Value::as_str).map(str::trim) != Some(channel.id.trim())
        || model.is_empty()
        || item.is_none_or(|m| !m.enabled || !(model == m.model.trim() || model == m.id.trim()))
    {
        return Err(invalid(
            "workbench requires an explicit local ComfyUI channel ID and enabled model",
        ));
    }
    check_route(args, channel)
}

pub(super) fn request_prompt<'a>(args: &'a Value, channel: &ImageGenChannel) -> Result<&'a str> {
    let required = required_string(args, "prompt", TOOL_GENERATE);
    if required.is_ok()
        || !channel.provider.eq_ignore_ascii_case("comfyui")
        || args.get("prompt").is_some_and(|v| !v.is_string())
        || !args
            .get("provider")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty() && !s.trim().eq_ignore_ascii_case("auto"))
    {
        return required;
    }
    let Some(model) = args
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return required;
    };
    let item = channel.find_model_config_strict(model).map_err(invalid)?;
    let image_only = matches!(
        item.as_ref()
            .and_then(|m| m.task_contract.as_ref())
            .and_then(|task| task.get("operation"))
            .and_then(Value::as_str),
        Some("upscale" | "process")
    );
    let has_images = |v: &Value| v.as_array().is_some_and(|items| !items.is_empty());
    let supplied = match args.get("requestImages").and_then(Value::as_array) {
        Some(groups) if !groups.is_empty() => groups.iter().all(has_images),
        _ => args.get("images").is_some_and(has_images),
    };
    if image_only && supplied {
        Ok("")
    } else {
        required
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Profile {
    label: String,
    revision: u64,
    workflow_hash: String,
    // UI 不参与执行；只校验容器类型，允许展示端扩展控件属性。
    #[serde(rename = "ui")]
    _ui: HashMap<String, Map<String, Value>>,
    #[serde(default)]
    defaults: Map<String, Value>,
}

pub(super) struct ParamSources {
    pub(super) explicit: Map<String, Value>,
    pub(super) defaults: Map<String, Value>,
}

pub(super) struct Execution<'a> {
    item: Option<&'a ImageGenModelItem>,
    profile: Option<Profile>,
    pub(super) hash: String,
    pub(super) inputs: Option<&'a Value>,
    pub(super) image_output: bool,
    pub(super) node_ids: Vec<String>,
    pub(super) slots: Paths,
    pub(super) fixed_defaults: Map<String, Value>,
}

impl<'a> Execution<'a> {
    #[cfg(test)]
    pub(super) fn resolve(
        args: &Value,
        item: Option<&'a ImageGenModelItem>,
        graph: &Value,
        image_counts: impl Iterator<Item = usize>,
    ) -> Result<Self> {
        Self::resolve_with_info(args, item, graph, image_counts, None)
    }

    /// 角色在上传前落到真实的文件名控件；未知加载器不能仅凭 nodePath 授权。
    pub(super) fn resolve_with_info(
        args: &Value,
        item: Option<&'a ImageGenModelItem>,
        graph: &Value,
        image_counts: impl Iterator<Item = usize>,
        info: Option<&Value>,
    ) -> Result<Self> {
        // 同图、同版本也可属于不同预设。以 annotate 返回的模型项 ID 为准。
        check_identity(args, "workflowProfileId", item.map(|m| m.id.as_str()))?;
        let task = item.and_then(|m| m.task_contract.as_ref());
        let profile = task
            .and_then(|t| t.get("profile"))
            .map(|p| serde_json::from_value::<Profile>(p.clone()))
            .transpose()
            .map_err(|_| invalid("invalid taskContract.profile: check label, revision, workflowHash, ui and defaults"))?;
        let hash = workflow_hash(graph);
        if let Some(p) = &profile {
            if item.is_none_or(|m| m.id.trim().is_empty()) || p.label.trim().is_empty() {
                return Err(invalid(
                    "a workflow profile requires a model item id and label",
                ));
            }
            if p.workflow_hash != hash {
                return Err(invalid(
                    "stale profile workflowHash: graph changed; review and save the preset again",
                ));
            }
        }
        if args
            .get("workflowHash")
            .is_some_and(|v| v.as_str() != Some(hash.as_str()))
        {
            return Err(invalid(
                "stale or invalid workflowHash; refresh the workflow contract",
            ));
        }
        if let Some(revision) = args.get("profileRevision") {
            if profile
                .as_ref()
                .is_none_or(|p| revision.as_u64() != Some(p.revision))
            {
                return Err(invalid(
                    "stale or invalid profileRevision; refresh the workflow profile",
                ));
            }
        }
        let operation = task.and_then(|t| t.get("operation"));
        let needs_image = match operation.and_then(Value::as_str) {
            Some("upscale" | "process" | "edit" | "i2i") => true,
            Some("t2i") => false,
            None if operation.is_none() && profile.is_none() => false,
            _ => {
                return Err(invalid(
                    "taskContract.operation must be t2i, edit, i2i, process or upscale",
                ))
            }
        };
        let inputs = task.and_then(|t| t.get("inputs"));
        let slots = workflow::task_image_slots(graph, info, task).map_err(invalid)?;
        // 在上传第一张前检查整批，不能按最大组的长度放过较短的组。
        for count in image_counts {
            if needs_image && count == 0 {
                return Err(invalid(
                    "this workflow operation requires an image for every request",
                ));
            }
            if !slots.is_empty() && count != slots.len() {
                return Err(invalid(format!("taskContract.inputs requires exactly {} image(s) per request, got {count}; refusing template images", slots.len())));
            }
        }
        let outputs = task.and_then(|t| t.get("outputs"));
        let image_output = outputs
            .and_then(|v| v.get("adapter"))
            .and_then(Value::as_str)
            .is_some_and(|s| s.eq_ignore_ascii_case("image"));
        if outputs.is_some_and(|o| !o.is_object() || (o.get("adapter").is_some() && !image_output))
        {
            return Err(invalid("taskContract.outputs requires the image adapter"));
        }
        let mut node_ids = Vec::new();
        if let Some(raw) = outputs.and_then(|v| v.get("nodeIds")) {
            let ids = raw
                .as_array()
                .filter(|a| !a.is_empty())
                .ok_or_else(|| invalid("outputs.nodeIds must be a non-empty string array"))?;
            let mut seen = HashSet::new();
            for id in ids {
                let id = id
                    .as_str()
                    .map(str::trim)
                    .filter(|id| !id.is_empty() && graph.get(*id).is_some_and(Value::is_object))
                    .ok_or_else(|| invalid("outputs.nodeIds must name existing workflow nodes"))?;
                if !seen.insert(id) {
                    return Err(invalid("duplicate outputs.nodeIds"));
                }
                node_ids.push(id.to_owned());
            }
        }
        Ok(Self {
            item,
            profile,
            hash,
            inputs,
            image_output,
            node_ids,
            slots,
            fixed_defaults: Map::new(),
        })
    }

    pub(super) fn scope<'g>(
        &self,
        graph: &'g Value,
        info: Option<&Value>,
    ) -> Result<crate::comfyui::profile::WorkflowScope<'g>> {
        let task = self.item.and_then(|m| m.task_contract.as_ref());
        let scope = crate::comfyui::profile::WorkflowScope::new(graph, info, task);
        scope.ensure_valid().map_err(invalid)?;
        if self.profile.is_some() || !self.slots.is_empty() {
            let active = scope
                .image_slots
                .as_ref()
                .map_err(|message| invalid(message.clone()))?;
            // 清单缺失、输出改选或插件声明改变时，绝不能继续使用上一次解析的上传目标。
            if active != &self.slots {
                return Err(invalid(
                    "image slots changed; refresh the workflow contract",
                ));
            }
            let bound: HashSet<_> = active
                .values()
                .flatten()
                .map(|p| workflow::normalize_path(p))
                .collect();
            let derived = crate::comfyui::convert::scoped_param_map(&scope);
            if derived
                .iter()
                .filter(|(name, _)| is_image_semantic(name))
                .flat_map(|(_, paths)| paths)
                .any(|path| !bound.contains(&workflow::normalize_path(path)))
            {
                return Err(invalid(
                    "taskContract.inputs leaves active image slots bound to template images",
                ));
            }
        }
        Ok(scope)
    }

    pub(super) fn annotate(&self, result: &mut Value) {
        result["workflowHash"] = json!(self.hash);
        result["profileId"] = json!(self.item.map(|m| m.id.trim()).filter(|id| !id.is_empty()));
        result["profileLabel"] = json!(self.profile.as_ref().map(|p| p.label.as_str()));
        result["profileRevision"] = json!(self.profile.as_ref().map(|p| p.revision));
    }

    /// 默认值只补足未明确指定的语义；别名/点号键按实际落点判重。
    /// 保留来源，调用方即使显式传入相同的值，也不能借用预设的写权限。
    pub(super) fn params(
        &self,
        args: &Value,
        paths: &Paths,
        derived: &std::collections::BTreeMap<String, Vec<String>>,
    ) -> Result<ParamSources> {
        let params = match args.get("params") {
            None => Map::new(),
            Some(Value::Object(map)) => map.clone(),
            _ => return Err(invalid("`params` must be an object")),
        };
        if let Some(key) = params
            .keys()
            .find(|key| matches!(key.as_str(), "prompt" | "seed" | "size" | "executionHash"))
        {
            return Err(invalid(format!(
                "`{key}` must be passed at the top level, not inside params"
            )));
        }
        let mut defaults = Map::new();
        let Some(profile) = &self.profile else {
            return Ok(ParamSources {
                explicit: params,
                defaults,
            });
        };
        let owned = |name: &str| {
            workflow::RESERVED_EXTRA_KEYS.contains(&name)
                || is_image_semantic(name)
                || matches!(
                    name,
                    "width" | "height" | "negative" | "negativePrompt" | "noise_seed"
                )
        };
        let canonical = |s: &str| workflow::normalize_path(s).to_ascii_lowercase();
        let protected: HashSet<_> = paths
            .iter()
            .chain(derived.iter())
            .filter(|(name, _)| owned(name))
            .flat_map(|(_, targets)| targets.iter().map(|s| canonical(s)))
            .collect();
        let mut explicit = HashSet::new();
        for key in params.keys() {
            let targets = if key.contains('.') {
                std::slice::from_ref(key)
            } else {
                paths.get(key).map(Vec::as_slice).unwrap_or_default()
            };
            if targets.iter().any(|path| !explicit.insert(canonical(path))) {
                return Err(invalid("conflicting explicit params targets"));
            }
        }
        let mut assigned = HashSet::new();
        for (key, value) in &profile.defaults {
            let targets = paths
                .get(key)
                .filter(|targets| !targets.is_empty() && !key.contains('.') && !owned(key))
                .ok_or_else(|| {
                    invalid(format!(
                        "profile.defaults.`{key}` is not a controllable params input"
                    ))
                })?;
            if targets.iter().any(|path| {
                protected.contains(&canonical(path)) || path.rsplit('.').next().is_some_and(owned)
            }) {
                return Err(invalid(format!(
                    "profile.defaults.`{key}` targets a reserved input"
                )));
            }
            if targets
                .iter()
                .any(|path| explicit.contains(&canonical(path)))
            {
                continue;
            }
            if targets.iter().any(|path| !assigned.insert(canonical(path))) {
                return Err(invalid("conflicting profile.defaults targets"));
            }
            defaults.insert(key.clone(), value.clone());
        }
        Ok(ParamSources {
            explicit: params,
            defaults,
        })
    }
}

/// 没有 object_info 时，标量可能只有 value_type；仍按 exposed 契约闭合类型。
pub(super) fn validate_params(
    paths: &Paths,
    contract: &contract::WorkflowContract,
    params: Option<&Map<String, Value>>,
) -> Result<()> {
    let Some(params) = params else { return Ok(()) };
    for (key, value) in params {
        if workflow::RESERVED_EXTRA_KEYS.contains(&key.as_str()) {
            continue;
        }
        let input = contract
            .inputs
            .iter()
            .find(|i| {
                i.name == *key
                    || (key.contains('.')
                        && i.maps_to
                            .iter()
                            .any(|p| workflow::normalize_path(p) == workflow::normalize_path(key)))
            })
            .filter(|i| i.exposed)
            .ok_or_else(|| invalid(format!("params.`{key}` is not exposed")))?;
        let ok = match input.value_type.as_str() {
            "boolean" => value.is_boolean(),
            "string" => value.is_string(),
            "object" => value.is_object() || value.is_string(),
            "array" => value.is_array() || value.is_string(),
            "integer" => value.is_i64() || value.is_u64(),
            "number" => value.is_number(),
            _ => false,
        };
        if !ok {
            return Err(invalid(format!(
                "invalid params.`{key}` for contract type {}",
                input.value_type
            )));
        }
    }
    let problems = contract::validate_params(paths, Some(contract), Some(params));
    if !problems.is_empty() {
        return Err(invalid(format!(
            "ComfyUI params rejected before submit: {}",
            problems.join(" | ")
        )));
    }
    Ok(())
}

#[cfg(test)]
#[path = "profile_slot_cases.rs"]
mod profile_slot_cases;

#[cfg(test)]
mod tests {
    use super::super::{resolve_channel, ImageGenService, ImageGenSettings, McpService};
    use super::*;
    use crate::comfyui::policy::ControlPolicy;

    fn item(graph: &Value) -> ImageGenModelItem {
        ImageGenModelItem {
            enabled: true,
            id: "entity".into(),
            model: "route".into(),
            task_contract: Some(json!({
                "operation":"upscale", "inputs":{"image":{"role":"base","nodePath":"1.image"}},
                "outputs":{"adapter":"image","nodeIds":["2"]},
                "profile":{"revision":3,"label":"Large","ui":{},"workflowHash":workflow_hash(graph)}
            })),
            ..Default::default()
        }
    }

    fn graph() -> Value {
        json!({"1":{"class_type":"LoadImage","inputs":{"image":"old.png"}},
            "2":{"class_type":"SaveImage","inputs":{"images":["1",0]}}})
    }

    #[test]
    fn schema_and_route_fail_closed_before_cloud_dispatch() {
        let schema = &ImageGenService::new()
            .tools()
            .into_iter()
            .find(|t| t.name == TOOL_GENERATE)
            .unwrap()
            .input_schema;
        for key in ["allOf", "oneOf", "anyOf", "required"] {
            assert!(schema.get(key).is_none());
        }
        assert_eq!(schema["properties"]["workflowHash"]["type"], "string");
        assert_eq!(schema["properties"]["profileRevision"]["type"], "integer");
        let settings: ImageGenSettings = serde_json::from_value(json!({"channels":[
            {"provider":"openai","enabled":true,"apiKey":"mock","model":"cloud"},
            {"provider":"comfyui","enabled":true,"model":"route","models":[item(&graph())]}
        ]}))
        .unwrap();
        for args in [
            json!({"workflowHash":"old"}),
            json!({"executionHash":null}),
            json!({"provider":"openai","model":"route","profileRevision":3}),
            json!({"model":"missing","profileRevision":null}),
        ] {
            assert_eq!(
                resolve_channel(&args, &settings).unwrap_err().status,
                Status::InvalidArg
            );
        }
        assert_eq!(
            resolve_channel(&json!({"model":"route","workflowHash":"h"}), &settings)
                .unwrap()
                .0,
            "comfyui"
        );
        assert_eq!(
            resolve_channel(&json!({"model":"cloud"}), &settings)
                .unwrap()
                .0,
            "openai"
        );
    }

    #[test]
    fn reruns_pin_the_actual_channel_and_model_item_even_without_versions() {
        let settings: ImageGenSettings = serde_json::from_value(json!({"channels":[
            {"id":"cloud","provider":"openai","enabled":true,"apiKey":"mock","model":"cloud"},
            {"id":"local","name":"alias","provider":"comfyui","enabled":true,"model":"route"}
        ]}))
        .unwrap();
        for args in [
            json!({"workflowChannelId":"cloud"}),
            json!({"workflowProfileId":"entity"}),
            json!({"provider":"alias","workflowChannelId":"alias"}),
            json!({"provider":"local","workflowChannelId":null}),
            json!({"provider":"local","workflowChannelId":" "}),
            json!({"provider":"local","workflowChannelId":"other","workflowHash":"h"}),
        ] {
            assert_eq!(
                resolve_channel(&args, &settings).unwrap_err().status,
                Status::InvalidArg
            );
        }
        let args = json!({"provider":"local","model":"route","workflowChannelId":"local",
            "workflowProfileId":"entity"});
        assert!(resolve_channel(&args, &settings).is_ok());
        let g = graph();
        let model = item(&g);
        assert!(Execution::resolve(&args, Some(&model), &g, [1].into_iter()).is_ok());
        assert!(Execution::resolve(&args, None, &g, [0].into_iter()).is_err());
        for id in [json!(null), json!(""), json!("route"), json!("other")] {
            for mut bad in [
                args.clone(),
                json!({"workflowHash":workflow_hash(&g),"profileRevision":3}),
            ] {
                bad["workflowProfileId"] = id.clone();
                assert!(Execution::resolve(&bad, Some(&model), &g, [1].into_iter()).is_err());
            }
        }
    }

    #[test]
    fn new_profiles_cannot_leave_reachable_template_images_undeclared() {
        let g = graph();
        let mut model = item(&g);
        let task = model.task_contract.as_mut().unwrap();
        task["operation"] = json!("t2i");
        task["inputs"] = json!({});
        for count in [0, 1] {
            let resolved = Execution::resolve(&json!({}), Some(&model), &g, [count].into_iter())
                .and_then(|exec| exec.scope(&g, None));
            assert_eq!(resolved.err().unwrap().status, Status::InvalidArg);
        }
        model.task_contract = Some(json!({"operation":"t2i"}));
        assert!(
            Execution::resolve(&json!({}), Some(&model), &g, [0].into_iter())
                .and_then(|exec| exec.scope(&g, None))
                .is_ok()
        );
    }

    #[test]
    fn only_explicit_registered_image_operations_can_omit_prompt() {
        let mut local = ImageGenChannel {
            provider: "comfyui".into(),
            models: vec![item(&graph())],
            ..Default::default()
        };
        let valid = json!({"provider":"comfyui","model":"route","images":[{"path":"a.png"}]});
        assert_eq!(request_prompt(&valid, &local).unwrap(), "");
        local.models[0].task_contract.as_mut().unwrap()["operation"] = json!("process");
        assert_eq!(request_prompt(&valid, &local).unwrap(), "");
        assert!(
            Execution::resolve(&valid, Some(&local.models[0]), &graph(), [1, 0].into_iter())
                .is_err()
        );
        for key in ["provider", "model", "images"] {
            let mut args = valid.clone();
            args.as_object_mut().unwrap().remove(key);
            assert!(request_prompt(&args, &local).is_err());
        }
        for (key, value) in [
            ("model", json!("rou")),
            ("provider", json!("auto")),
            ("requestImages", json!([[{}], []])),
            ("prompt", json!(12)),
        ] {
            let mut args = valid.clone();
            args[key] = value;
            assert!(request_prompt(&args, &local).is_err());
        }
        local.provider = "openai".into();
        assert!(request_prompt(&valid, &local).is_err());
        local.provider = "comfyui".into();
        local.models[0].task_contract = Some(json!({"operation":"edit"}));
        assert!(request_prompt(&valid, &local).is_err());
        local.models[0].task_contract = None;
        assert!(request_prompt(&valid, &local).is_err());
        assert_eq!(
            request_prompt(&json!({"prompt":" old "}), &local).unwrap(),
            "old"
        );
    }

    #[test]
    fn version_pins_check_saved_profile_and_actual_template_independently() {
        let graph = graph();
        let model = item(&graph);
        let args = json!({"workflowHash":workflow_hash(&graph),"profileRevision":3});
        let resolve = |args: &Value, graph: &Value| {
            Execution::resolve(args, Some(&model), graph, [1].into_iter())
        };
        let mut result = json!({});
        resolve(&args, &graph).unwrap().annotate(&mut result);
        assert_eq!(result["profileId"], "entity");
        assert_eq!(result["profileLabel"], "Large");
        assert_eq!(result["workflowHash"], args["workflowHash"]);
        assert_eq!(result["profileRevision"], 3);
        for bad in [
            json!({"workflowHash":"wrong"}),
            json!({"profileRevision":4}),
            json!({"profileRevision":"3"}),
            json!({"workflowHash":null}),
        ] {
            assert_eq!(
                resolve(&bad, &graph).err().unwrap().status,
                Status::InvalidArg
            );
        }
        let mut changed = graph.clone();
        changed["1"]["inputs"]["image"] = json!("changed.png");
        assert!(resolve(&json!({}), &changed).is_err());
        assert!(resolve(&json!({"workflowHash":workflow_hash(&changed)}), &changed).is_err());
        assert!(Execution::resolve(&args, None, &graph, [0].into_iter()).is_err());
        assert!(Execution::resolve(&json!({}), None, &graph, [0].into_iter()).is_ok());
    }

    #[test]
    fn every_group_must_fill_declared_roles_and_select_real_outputs() {
        let mut g = graph();
        let mut model = item(&g);
        assert!(Execution::resolve(&json!({}), Some(&model), &g, [1, 0].into_iter()).is_err());
        let exec = Execution::resolve(&json!({}), Some(&model), &g, [1].into_iter()).unwrap();
        assert!(exec.scope(&g, None).is_ok());
        g["3"] = json!({"class_type":"LoadImage","inputs":{"image":"stale.png"}});
        g["2"]["inputs"]["second"] = json!(["3", 0]);
        model = item(&g);
        let exec = Execution::resolve(&json!({}), Some(&model), &g, [1].into_iter()).unwrap();
        assert!(exec.scope(&g, None).is_err());
        model.task_contract.as_mut().unwrap()["inputs"]["image2"] =
            json!({"role":"ref","nodePath":"3.image"});
        assert!(Execution::resolve(&json!({}), Some(&model), &g, [2, 1].into_iter()).is_err());
        for ids in [
            json!([]),
            json!(["missing"]),
            json!(["2", "2"]),
            json!(["1"]),
            json!([2]),
        ] {
            model.task_contract.as_mut().unwrap()["outputs"]["nodeIds"] = ids;
            let result = Execution::resolve(&json!({}), Some(&model), &g, [2].into_iter())
                .and_then(|e| e.scope(&g, None));
            assert!(result.is_err());
        }
    }

    #[test]
    fn defaults_respect_aliases_exposure_and_structured_types() {
        let g = json!({"3":{"class_type":"Options","inputs":{"mode":"x","flag":true,"obj":"{\"a\":1}","list":"[1]","seed":8,"width":64}}});
        let map=workflow::parse_param_map(r#"{"mode":"3.mode","flag":"3.flag","obj":"3.obj","list":"3.list","alias":"3.seed","w":"3.width"}"#).unwrap();
        let policy=ControlPolicy::from_json(Some(&json!({"mode":{"exposure":"advanced"},"flag":{"exposure":"advanced"},"obj":{"exposure":"advanced"},"list":{"exposure":"advanced"}}))).unwrap();
        let contract = contract::derive_contract_with_policy(&g, None, Some(&map), Some(&policy));
        let mut model = item(&g);
        let task = model.task_contract.as_mut().unwrap();
        task["operation"] = json!("t2i");
        task["inputs"] = json!({});
        task["outputs"] = json!({});
        task["profile"]["defaults"] = json!({"mode":"x","flag":true,"obj":{"a":3},"list":[2]});
        let exec = Execution::resolve(&json!({}), Some(&model), &g, [0].into_iter()).unwrap();
        let sources = exec
            .params(
                &json!({"params":{"3.inputs.mode":"y","flag":false}}),
                &map,
                &Default::default(),
            )
            .unwrap();
        assert!(!sources.defaults.contains_key("mode"));
        assert!(!sources.defaults.contains_key("flag"));
        assert_eq!(sources.explicit["flag"], false);
        assert_eq!(sources.defaults["obj"], json!({"a":3}));
        validate_params(&map, &contract, Some(&sources.explicit)).unwrap();
        validate_params(&map, &contract, Some(&sources.defaults)).unwrap();
        for bad in [
            json!({"flag":"true"}),
            json!({"mode":{}}),
            json!({"obj":[]}),
            json!({"list":"not JSON"}),
            json!({"alias":2}),
        ] {
            assert!(validate_params(&map, &contract, bad.as_object()).is_err());
        }
        for key in ["seed", "size", "alias", "w", "3.flag", "unknown"] {
            model.task_contract.as_mut().unwrap()["profile"]["defaults"] = json!({(key):2});
            let exec = Execution::resolve(&json!({}), Some(&model), &g, [0].into_iter()).unwrap();
            assert!(exec.params(&json!({}), &map, &Default::default()).is_err());
        }
    }
}
