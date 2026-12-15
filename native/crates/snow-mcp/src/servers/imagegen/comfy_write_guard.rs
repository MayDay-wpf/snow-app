//! 写入所有权按节点输入判定，不能靠策略改名、点号键或另一个顶层字段绕开。
use super::{workflow, Value};
use std::collections::{BTreeMap, HashMap};

type Paths = HashMap<String, Vec<String>>;

fn owner(field: &str) -> Option<&'static str> {
    match field {
        "seed" | "noise_seed" | "noiseseed" | "random_seed" => Some("seed"),
        "size" => Some("size"),
        "width" => Some("width"),
        "height" => Some("height"),
        _ => None,
    }
}

/// 只保护专用输入；steps/cfg 不按字段名共享授权，两个阶段可有不同的策略。
pub(super) fn check_target(
    source: Option<&str>,
    path: &str,
    paths: &Paths,
    derived: &BTreeMap<String, Vec<String>>,
) -> Result<(), String> {
    let target = workflow::normalize_path(path).to_ascii_lowercase();
    let field = target.rsplit('.').next().unwrap_or_default();
    let check = |name: &str| -> Result<(), String> {
        if matches!(
            name,
            "sampler"
                | "sampler_name"
                | "samplername"
                | "scheduler"
                | "scheduler_name"
                | "schedulername"
        ) {
            return Err(format!(
                "`{path}` is locked; sampler and scheduler cannot be changed"
            ));
        }
        if let Some(required) = owner(name) {
            if source != Some(required) {
                return Err(format!("`{path}` is reserved for top-level seed or size"));
            }
        }
        Ok(())
    };
    check(field)?;
    for (name, targets) in derived.iter().chain(paths.iter()) {
        if targets
            .iter()
            .any(|p| workflow::normalize_path(p).eq_ignore_ascii_case(&target))
        {
            check(name)?;
        }
    }
    Ok(())
}

/// 映射必须在实际执行分支；且同一路径即使被别的写入标记为 injected，也要读回真值。
pub(super) fn verify_prompt(
    prompt: &str,
    active: &Value,
    graph: &Value,
    paths: &Paths,
    injected: &[String],
) -> Result<(), String> {
    if prompt.trim().is_empty() {
        return Ok(());
    }
    super::ensure_explicit_write_applied(
        paths,
        injected,
        "prompt",
        "`prompt`",
        "map prompt to a reachable text input",
        "remap prompt to a free text input",
    )?;
    for path in paths.get("prompt").into_iter().flatten() {
        if !workflow::read_path(active, path).is_some_and(Value::is_string)
            || workflow::read_path(graph, path).and_then(Value::as_str) != Some(prompt)
        {
            return Err(format!(
                "`prompt` must be written to a reachable literal text input: `{path}`"
            ));
        }
    }
    Ok(())
}
