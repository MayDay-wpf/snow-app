//! 纯解析：工作流定义（选定输出的上游）→ 绑定（语义与真实落点）→ 预设。
//! 不读配置，不改图。工作台权限只能由宿主选择，不能由 MCP 参数选择。
use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};

use super::contract::{self, WorkflowContract};
use super::convert;
use super::policy::{is_image_semantic, ControlPolicy, Exposure};
use super::profile::{Candidate, WorkflowScope};
use super::workflow;

type Paths = HashMap<String, Vec<String>>;

fn canonical(path: &str) -> String {
    workflow::normalize_path(path).to_ascii_lowercase()
}

/// 同一个目标上的策略取交集。空映射锁住被删除的内置落点；检查别名时也必须保留它。
pub(super) struct Binding {
    pub paths: Paths,
    pub candidates: Vec<Candidate>,
    aliases: HashMap<String, HashSet<String>>,
    unsafe_names: HashSet<String>,
    scoped: bool,
    legacy_images: HashSet<String>,
    disabled_targets: HashSet<String>,
}

impl Binding {
    pub fn new(
        scope: &WorkflowScope<'_>,
        info: Option<&Value>,
        overrides: &Paths,
        policy: &ControlPolicy,
    ) -> Self {
        let derived = convert::scoped_param_map(scope);
        let candidates = scope.candidates_for(info, policy);
        let safe: HashMap<_, _> = candidates
            .iter()
            .map(|c| (workflow::normalize_path(&c.path), c))
            .collect();
        let mut disabled_targets = HashSet::new();
        let mut aliases = HashMap::<String, HashSet<String>>::new();
        for (name, targets) in derived.iter().chain(overrides) {
            for target in targets {
                let key = canonical(target);
                if overrides.get(name).is_some_and(Vec::is_empty) {
                    disabled_targets.insert(key.clone());
                }
                let names = aliases.entry(key).or_default();
                names.insert(name.clone());
                if let Some(field @ ("sampler_name" | "scheduler")) = target.rsplit('.').next() {
                    names.insert(field.to_owned());
                }
            }
        }
        let paths = workflow::merge_param_map(derived, overrides.clone());
        let scoped =
            scope.has_profile || !scope.output_nodes.is_empty() || scope.ensure_valid().is_err();
        let mut unsafe_names = HashSet::new();
        let mut legacy_images = HashSet::new();
        for (name, targets) in &paths {
            if !scoped
                && is_image_semantic(name)
                && targets.iter().all(|target| {
                    workflow::builtin_image_target(&scope.graph, target)
                        && scope.image_target_confirmed(name, &workflow::normalize_path(target))
                })
            {
                legacy_images.insert(name.clone());
            }
            let invalid = targets.is_empty()
                || name.trim().is_empty()
                || name.contains('.')
                || (workflow::RESERVED_EXTRA_KEYS.contains(&name.as_str())
                    && !matches!(name.as_str(), "prompt" | "seed" | "size"))
                || targets.iter().any(|target| {
                    let path = workflow::normalize_path(target);
                    let Some(candidate) = safe.get(&path) else {
                        return true;
                    };
                    if is_image_semantic(name) || candidate.value_type == "image" {
                        return !is_image_semantic(name)
                            || candidate.value_type != "image"
                            || !scope.image_target_confirmed(name, &path);
                    }
                    let field = path.rsplit('.').next().unwrap_or_default();
                    // 顶层种子和图片不接受 params 别名；采样算法不得借普通语义开锁。
                    if matches!(field, "seed" | "noise_seed") && name != "seed"
                        || matches!(field, "sampler_name" | "scheduler")
                            && (name != field || !policy.allows_sampler_field(field))
                    {
                        return true;
                    }
                    match name.as_str() {
                        "prompt" | "negative" | "sampler_name" | "scheduler" => {
                            candidate.value_type != "string"
                        }
                        "seed" | "width" | "height" | "steps" => candidate.value_type != "integer",
                        "cfg" => !matches!(candidate.value_type.as_str(), "number" | "integer"),
                        _ => false,
                    }
                });
            if invalid {
                unsafe_names.insert(name.clone());
            }
        }
        Self {
            paths,
            candidates,
            aliases,
            unsafe_names,
            scoped,
            legacy_images,
            disabled_targets,
        }
    }

    pub fn safe(&self, name: &str) -> bool {
        !self.unsafe_names.contains(name)
    }

    pub fn aliases(&self, paths: &[String]) -> HashSet<&str> {
        paths
            .iter()
            .filter_map(|path| self.aliases.get(&canonical(path)))
            .flatten()
            .map(String::as_str)
            .collect()
    }

    pub fn exposure(&self, name: &str, policy: &ControlPolicy) -> Exposure {
        let paths = &self.paths[name];
        // 无终点的旧图片段只保留原 Agent 校验能力，不以此授予工作台权限。
        if (self.scoped && !self.safe(name))
            // 无终点旧片段的兼容例外也不允许把任意文本作为上传目标。
            || (!self.scoped && is_image_semantic(name) && !self.legacy_images.contains(name))
            || paths.is_empty()
            || paths
                .iter()
                .any(|p| self.disabled_targets.contains(&canonical(p)))
            || self
                .aliases(paths)
                .iter()
                .any(|alias| policy.exposure_for(alias) == Exposure::Locked)
        {
            Exposure::Locked
        } else {
            policy.exposure_for(name)
        }
    }

    /// 保留上下界、选项等全部约束，只调整 exposure。hidden 是表现属性，不参与授权。
    fn controls(
        &self,
        agent: Option<&Value>,
        policy: &ControlPolicy,
        task: Option<&Value>,
    ) -> Result<Value, String> {
        let mut controls = agent.cloned().unwrap_or_else(|| json!({}));
        let ui = task.and_then(|t| t.pointer("/profile/ui"));
        if ui.is_some_and(|u| !u.is_object()) {
            return Err("taskContract.profile.ui must be an object".into());
        }
        let mut locked = self.disabled_targets.clone();
        for (name, paths) in &self.paths {
            let editable = ui
                .and_then(|u| u.get(name))
                .and_then(|entry| entry.get("editable"))
                .map(|flag| {
                    flag.as_bool()
                        .ok_or_else(|| format!("profile.ui.`{name}`.editable must be boolean"))
                })
                .transpose()?;
            let was_open = policy.exposure_for(name) != Exposure::Locked;
            let protected_alias = !was_open
                && !is_image_semantic(name)
                && paths.iter().any(|path| {
                    let leaf = path.rsplit('.').next().unwrap_or_default();
                    let protected = |other: &str| {
                        other != name.as_str()
                            && (is_image_semantic(other)
                                || matches!(
                                    other,
                                    "seed" | "width" | "height" | "prompt" | "negative" | "layout"
                                ))
                    };
                    protected(leaf)
                        || self.aliases[&canonical(path)]
                            .iter()
                            .any(|alias| protected(alias))
                });
            let allow = self.safe(name)
                && !protected_alias
                && editable.unwrap_or(was_open)
                && (!matches!(name.as_str(), "sampler" | "sampler_name" | "scheduler") || was_open);
            if !allow {
                locked.extend(paths.iter().map(|p| canonical(p)));
                controls[name]["exposure"] = json!("locked");
            } else if !was_open {
                controls[name]["exposure"] = json!("advanced");
            }
        }
        // 一个别名拒绝，整个落点拒绝；不能通过同时勾选两个别名绕开另一个语义的锁。
        for (name, paths) in &self.paths {
            if paths.iter().any(|p| {
                locked.contains(&canonical(p))
                    || self.aliases[&canonical(p)].iter().any(|alias| {
                        alias != name && policy.exposure_for(alias) == Exposure::Locked
                    })
            }) {
                controls[name]["exposure"] = json!("locked");
            }
        }
        Ok(controls)
    }
}

/// 运行入口。`overrides` 为当前绑定的显式 paramMap；无效、不可达或被其他语义锁定的
/// 目标不能因 editable=true 变成可写。无 object_info 时只信可离线证明的候选。
pub fn workbench_controls(
    graph: &Value,
    overrides: &HashMap<String, Vec<String>>,
    agent: Option<&Value>,
    task: Option<&Value>,
) -> Result<Value, String> {
    workbench_controls_with_info(graph, overrides, agent, task, None)
}

/// 在线入口与 describe 使用相同的终点、输入声明和角色校验，不另建离线图。
pub fn workbench_controls_with_info(
    graph: &Value,
    overrides: &HashMap<String, Vec<String>>,
    agent: Option<&Value>,
    task: Option<&Value>,
    info: Option<&Value>,
) -> Result<Value, String> {
    let scope = WorkflowScope::new(graph, info, task);
    scope.ensure_valid()?;
    let overrides = with_slots(&scope, overrides)?;
    let policy = ControlPolicy::from_json(agent)?;
    Binding::new(&scope, info, &overrides, &policy).controls(agent, &policy, task)
}

fn with_slots(scope: &WorkflowScope<'_>, overrides: &Paths) -> Result<Paths, String> {
    let mut overrides = overrides.clone();
    workflow::merge_declared_image_slots(&mut overrides, scope.image_slots.clone()?);
    Ok(overrides)
}

/// 本地投影。候选和未裁剪的默认值仅供设置和工作台使用，不直接序列化到 MCP。
pub struct Effective<'a> {
    pub scope: WorkflowScope<'a>,
    pub candidates: Vec<Candidate>,
    pub contract: WorkflowContract,
    pub param_map: Paths,
    pub recommended_operation: &'static str,
    pub slot_error: Option<String>,
}

/// 无效的角色草稿仍应允许设置页改选；Agent 和提交入口必须拒绝。
pub fn resolve<'a>(
    graph: &'a Value,
    info: Option<&Value>,
    overrides: &Paths,
    agent: Option<&Value>,
    task: Option<&Value>,
) -> Result<Effective<'a>, String> {
    let scope = WorkflowScope::new(graph, info, task);
    scope.ensure_valid()?;
    let (overrides, slot_error) = match with_slots(&scope, overrides) {
        Ok(map) => (map, None),
        Err(message) => (overrides.clone(), Some(message)),
    };
    let policy = ControlPolicy::from_json(agent)?;
    let binding = Binding::new(&scope, info, &overrides, &policy);
    let mut contract = contract::derive_bound(graph, &scope, info, &overrides, &policy, &binding);
    // 同一份绑定同时决定两端的目标；工作台只调整权限，不再丢弃在线声明。
    let local = if slot_error.is_some() {
        None
    } else {
        let controls = binding.controls(agent, &policy, task)?;
        Some(ControlPolicy::from_json(Some(&controls))?)
    };
    let active =
        |name: &str| binding.paths.get(name).is_some_and(|p| !p.is_empty()) && binding.safe(name);
    let image_count = binding
        .paths
        .keys()
        .filter(|n| is_image_semantic(n) && active(n))
        .count();
    // 已有上传证据即可推荐操作，但没有明确角色不能推导顺序或授予写权限。
    let recommended_operation = if !binding.candidates.iter().any(|c| c.value_type == "image") {
        "t2i"
    } else if active("prompt")
        || scope
            .graph
            .as_object()
            .is_some_and(|nodes| !convert::sampler_nodes(nodes).is_empty())
    {
        "edit"
    } else {
        "process"
    };
    let operation = task
        .and_then(|t| t.get("operation"))
        .and_then(Value::as_str);
    let roles = task.and_then(|t| t.get("inputs"));
    let defaults = task.and_then(|t| t.pointer("/profile/defaults"));
    let autogrow = scope.graph.as_object().is_some_and(|nodes| {
        nodes.values().any(|n| {
            n["inputs"]
                .as_object()
                .is_some_and(|inputs| inputs.keys().any(|k| k.starts_with("images.image_")))
        })
    });
    let ui = task.and_then(|t| t.pointer("/profile/ui"));
    for input in &mut contract.inputs {
        let name = &input.name;
        // hidden 仅影响显示，同一落点的别名也不应重新展示隐藏值。
        input.redact_values |= binding.aliases(&input.maps_to).into_iter().any(|alias| {
            ui.and_then(|u| u.get(alias))
                .and_then(|entry| entry.get("hidden"))
                .and_then(Value::as_bool)
                == Some(true)
        });
        input.workbench_editable = binding.safe(name)
            && local
                .as_ref()
                .is_some_and(|p| binding.exposure(name, p) != Exposure::Locked);
        let declared = roles.and_then(|r| r.get(name));
        input.role = declared
            .and_then(|r| r.get("role"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if input.value_type == "image" {
            // 角色缺失不能把普通多图误标为已消歧。
            if input.role.is_none() && binding.safe(name) && (image_count == 1 || autogrow) {
                input.role = Some(if name == "image" { "base" } else { "reference" }.into());
            }
            input.agent_required = input.agent_writable
                && (declared.is_some()
                    || (name == "image"
                        && matches!(operation, Some("edit" | "i2i" | "upscale" | "process"))));
        } else if binding.safe(name) {
            if let Some(value) = defaults.and_then(|d| d.get(name)) {
                input.preset_value = Some(value.clone());
                input.effective_default = Some(value.clone());
                input.default_source = "preset";
                input.agent_required = false;
            }
        }
    }
    Ok(Effective {
        scope,
        candidates: binding.candidates,
        param_map: binding.paths,
        contract,
        recommended_operation,
        slot_error,
    })
}

/// Agent 仅取得能写的标量摘要。保留锁定条目的名称和拒绝原因，但不暴露真实落点、
/// 本地文件、枚举、文档、样本或预设。结构化内容即使很短也只给 schema。
pub fn agent_projection(contract: &WorkflowContract) -> WorkflowContract {
    let mut public = contract.clone();
    public.warnings.retain(|w| !w.contains(" maps to `"));
    for input in &mut public.inputs {
        if !input.agent_writable {
            input.maps_to.clear();
            input.schema = None;
            input.role = None;
        }
        if !input.agent_writable || input.redact_values {
            input.description.clear();
            input.recommended = None;
            input.default_source = "template";
            input.template_value = None;
            input.preset_value = None;
            input.effective_default = None;
            input.example = None;
            input.example_truncated = false;
            if let Some(schema) = input.schema.as_mut().and_then(Value::as_object_mut) {
                schema.remove("enum");
            }
        }
        let structured =
            matches!(input.value_type.as_str(), "object" | "array") || input.name == "layout";
        let mut truncated = false;
        for value in [
            &mut input.template_value,
            &mut input.preset_value,
            &mut input.effective_default,
            &mut input.example,
        ] {
            if !input.agent_writable || structured || input.value_type == "image" {
                truncated |= structured && input.agent_writable && value.is_some();
                *value = None;
            } else if let Some(raw) = value {
                if raw.is_array() || raw.is_object() || super::profile::unsafe_value(raw) {
                    *value = None;
                    truncated = true;
                } else if let Some(text) = raw.as_str() {
                    if text.chars().count() > 120 {
                        *raw = json!(format!("{}…", text.chars().take(120).collect::<String>()));
                        truncated = true;
                    }
                }
            }
        }
        input.example_truncated = input.agent_writable && (input.example_truncated || truncated);
        if let Some(schema) = input.schema.as_mut().and_then(Value::as_object_mut) {
            if schema.get("enum").is_some_and(super::profile::unsafe_value) {
                schema.remove("enum");
            }
        }
        for text in std::iter::once(&mut input.description)
            .chain(input.recommended.iter_mut())
            .chain(input.role.iter_mut())
        {
            if super::profile::unsafe_value(&Value::String(text.clone())) {
                text.clear();
            } else if text.chars().count() > 240 {
                *text = format!("{}…", text.chars().take(240).collect::<String>());
            }
        }
    }
    public
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input<'a>(contract: &'a WorkflowContract, name: &str) -> &'a contract::ContractInput {
        contract.inputs.iter().find(|i| i.name == name).unwrap()
    }

    #[test]
    fn stages_and_unknown_text_are_explicit_and_local_grants_match_execution() {
        let graph = json!({
            "1":{"class_type":"NovelEncoder","inputs":{"brief":"template"}},
            "4":{"class_type":"KSampler","inputs":{"positive":["1",0],"steps":20,"cfg":4.5}},
            "5":{"class_type":"KSampler","inputs":{"latent_image":["4",0],"steps":7,"cfg":2.5}},
            "6":{"class_type":"SaveImage","inputs":{"images":["5",0]}}
        });
        let auto = convert::semantic_param_map(&graph);
        for field in ["steps", "cfg", "prompt"] {
            assert!(!auto.contains_key(field));
        }
        let overrides = workflow::parse_param_map(r#"{"prompt":"1.brief","steps":"4.steps","refineSteps":"5.inputs.steps","cfg":"5.cfg"}"#).unwrap();
        let agent = json!({"refineSteps":{"exposure":"locked","min":2,"max":12},"steps":{"recommended":"15-30"}});
        let task = json!({"operation":"t2i","profile":{"ui":{
            "refineSteps":{"editable":true},"steps":{"editable":false},"cfg":{"hidden":true}
        },"defaults":{"refineSteps":9,"steps":21}}});
        let resolved = resolve(&graph, None, &overrides, Some(&agent), Some(&task)).unwrap();
        assert_eq!(
            resolved
                .candidates
                .iter()
                .filter(|c| c.path.ends_with(".steps") && c.ambiguity.is_some())
                .count(),
            2
        );
        let c = &resolved.contract;
        assert!(c.warnings.iter().any(|w| w.contains("ambiguous")));
        assert!(input(c, "prompt").agent_writable);
        assert_eq!(input(c, "steps").recommended.as_deref(), Some("15-30"));
        assert!(input(c, "steps").agent_writable && !input(c, "steps").workbench_editable);
        assert!(input(c, "cfg").workbench_editable);
        let local = input(c, "refineSteps");
        assert!(local.workbench_editable && !local.agent_writable && !local.exposed);
        assert_eq!(local.template_value, Some(json!(7)));
        assert_eq!(local.preset_value, Some(json!(9)));
        assert_eq!(local.effective_default, Some(json!(9)));
        assert_eq!(local.default_source, "preset");
        let controls = workbench_controls(&graph, &overrides, Some(&agent), Some(&task)).unwrap();
        let policy = ControlPolicy::from_json(Some(&controls)).unwrap();
        assert!(policy.check_value("refineSteps", &json!(13)).is_some());
        let execution =
            contract::derive_contract_with_policy(&graph, None, Some(&overrides), Some(&policy));
        for i in &c.inputs {
            assert_eq!(
                i.workbench_editable,
                input(&execution, &i.name).exposed,
                "{}",
                i.name
            );
        }
        let public = agent_projection(c);
        let hidden = input(&public, "cfg");
        assert!(hidden.agent_writable && hidden.workbench_editable);
        assert!(hidden.template_value.is_none() && hidden.example.is_none());
        let private = input(&public, "refineSteps");
        assert!(
            private.template_value.is_none()
                && private.preset_value.is_none()
                && private.schema.is_none()
        );
        assert_eq!(input(&public, "steps").effective_default, Some(json!(21)));
    }

    #[test]
    fn local_grants_cannot_reopen_locks_links_paths_or_sampler_fields() {
        let graph = json!({
            "1":{"class_type":"KSampler","inputs":{"steps":20,"cfg":4.5,"positive":["4",0],"sampler_name":"euler","scheduler":"normal","file_path":"abc","caption":"C:/private.jpg"}},
            "2":{"class_type":"SaveImage","inputs":{"images":["1",0]}},
            "3":{"class_type":"Other","inputs":{"gain":5}},
            "4":{"class_type":"Text","inputs":{"text":""}}
        });
        let map = workflow::parse_param_map(r#"{"steps":[],"other":"1.steps","gain":"1.inputs.cfg","wire":"1.positive","out":"1.file_path","file":"1.caption","orphan":"3.gain","sampler_name":"1.sampler_name","scheduler":"1.scheduler","multi":["4.text","1.file_path"]}"#).unwrap();
        let mut task = json!({"profile":{"ui":{}}});
        for key in map.keys() {
            task["profile"]["ui"][key] = json!({"editable":true});
        }
        let agent = json!({"cfg":{"exposure":"locked"}});
        let controls = workbench_controls(&graph, &map, Some(&agent), Some(&task)).unwrap();
        let policy = ControlPolicy::from_json(Some(&controls)).unwrap();
        for key in map.keys() {
            assert_eq!(policy.exposure_for(key), Exposure::Locked, "{key}");
        }
        let explicit = json!({"scheduler":{"exposure":"advanced","options":["normal"]}});
        let c = resolve(&graph, None, &map, Some(&explicit), Some(&task))
            .unwrap()
            .contract;
        assert!(input(&c, "scheduler").workbench_editable);
        assert!(!input(&c, "sampler_name").workbench_editable);
        let auto = resolve(&graph, None, &Paths::new(), Some(&explicit), None).unwrap();
        assert!(!auto.param_map.contains_key("scheduler"));
    }

    #[test]
    fn image_slots_are_scoped_and_structured_values_stay_local() {
        let graph = json!({
            "1":{"class_type":"LoadImage","inputs":{"image":"orphan.png"}},
            "2":{"class_type":"LoadImage","inputs":{"image":"local.png"}},
            "3":{"class_type":"TextEncodeQwenImage21","inputs":{"images.image_1":["2",0],"prompt":"positive"}},
            "4":{"class_type":"KSampler","inputs":{"positive":["3",0]}},
            "5":{"class_type":"MOSSLayoutBoard","inputs":{"image":["4",0],"layout":"{\"items\":[{\"caption\":\"private-layout\"}]}"}},
            "6":{"class_type":"SaveImage","inputs":{"images":["5",0]}}
        });
        let task = json!({"operation":"edit","inputs":{"image":{"nodePath":"3.images.image_1","role":"portrait"}}});
        let resolved = resolve(&graph, None, &Paths::new(), None, Some(&task)).unwrap();
        assert_eq!(resolved.recommended_operation, "edit");
        assert_eq!(resolved.param_map["image"], ["2.image"]);
        assert_eq!(
            resolved
                .candidates
                .iter()
                .filter(|c| c.value_type == "image")
                .count(),
            1
        );
        let public = agent_projection(&resolved.contract);
        let image = input(&public, "image");
        assert_eq!(image.role.as_deref(), Some("portrait"));
        assert!(image.agent_required && image.template_value.is_none());
        assert!(input(&public, "layout").example_truncated);
        let out = json!(public).to_string();
        for forbidden in ["orphan.png", "local.png", "private-layout"] {
            assert!(!out.contains(forbidden));
        }
    }
}
