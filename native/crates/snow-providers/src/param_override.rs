//! 请求体参数覆盖：snowcfg.paramOverride 与 modelOverrides[*].params。
//!
//! 规则参考 new-api 的 param override：顶层键按字面量写入请求体，
//! operations 数组按顺序执行路径操作，支持条件、通配符与负数索引。

use std::cmp::Ordering;

use napi::bindgen_prelude::*;
use regex::Regex;
use serde_json::{Map, Value};

use crate::api::config::{model_override_params, profile_param_override};
use crate::storage::ApiConfigRecord;

/// 依次应用模型级、档案级覆盖，模型级先执行、档案级最后生效。
pub(crate) fn apply_api_config_param_override(
    api_config: &ApiConfigRecord,
    model: &str,
    payload: &mut Value,
) -> Result<()> {
    if let Some(spec) = model_override_params(api_config, model) {
        apply_override_spec(payload, &spec).map_err(|message| {
            Error::from_reason(format!("Model parameter override failed: {message}"))
        })?;
    }
    if let Some(spec) = profile_param_override(api_config) {
        apply_override_spec(payload, &spec).map_err(|message| {
            Error::from_reason(format!("Parameter override failed: {message}"))
        })?;
    }
    Ok(())
}

#[derive(Clone, Debug)]
enum Segment {
    Key(String),
    Wildcard,
}

fn push_segment(segments: &mut Vec<Segment>, raw: &str) {
    if raw == "*" {
        segments.push(Segment::Wildcard);
    } else {
        segments.push(Segment::Key(raw.to_string()));
    }
}

/// 解析 `a.b.0.c` / `a.b[0].c` 形式的路径；空路径表示请求体根节点。
fn parse_path(path: &str) -> Vec<Segment> {
    let mut segments = Vec::new();
    for raw in path.split('.') {
        let mut rest = raw.trim();
        while let Some(open) = rest.find('[') {
            let name = rest[..open].trim();
            if !name.is_empty() {
                push_segment(&mut segments, name);
            }
            let Some(close) = rest[open..].find(']') else {
                rest = "";
                break;
            };
            let inner = rest[open + 1..open + close].trim();
            if !inner.is_empty() {
                push_segment(&mut segments, inner);
            }
            rest = &rest[open + close + 1..];
        }
        if !rest.is_empty() {
            push_segment(&mut segments, rest);
        }
    }
    segments
}

fn has_wildcard(segments: &[Segment]) -> bool {
    segments
        .iter()
        .any(|segment| matches!(segment, Segment::Wildcard))
}

fn resolve_index(raw: &str, len: usize) -> Option<usize> {
    let parsed: i64 = raw.parse().ok()?;
    let index = if parsed < 0 {
        len as i64 + parsed
    } else {
        parsed
    };
    if index < 0 || index as usize >= len {
        return None;
    }
    Some(index as usize)
}

fn child_at<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
    match node {
        Value::Object(map) => map.get(key),
        Value::Array(items) => items.get(resolve_index(key, items.len())?),
        _ => None,
    }
}

fn child_at_mut<'a>(node: &'a mut Value, key: &str) -> Option<&'a mut Value> {
    match node {
        Value::Object(map) => map.get_mut(key),
        Value::Array(items) => {
            let index = resolve_index(key, items.len())?;
            items.get_mut(index)
        }
        _ => None,
    }
}

fn get_at<'a>(mut current: &'a Value, segments: &[Segment]) -> Option<&'a Value> {
    for segment in segments {
        match segment {
            Segment::Key(key) => current = child_at(current, key)?,
            Segment::Wildcard => return None,
        }
    }
    Some(current)
}

fn get_at_mut<'a>(mut current: &'a mut Value, segments: &[Segment]) -> Option<&'a mut Value> {
    for segment in segments {
        match segment {
            Segment::Key(key) => current = child_at_mut(current, key)?,
            Segment::Wildcard => return None,
        }
    }
    Some(current)
}

fn is_index_like(key: &str) -> bool {
    key.parse::<i64>().is_ok()
}

fn new_container(next: &Segment) -> Value {
    match next {
        Segment::Key(key) if is_index_like(key) => Value::Array(Vec::new()),
        _ => Value::Object(Map::new()),
    }
}

fn resolve_or_append_index(
    raw: &str,
    items: &mut Vec<Value>,
) -> std::result::Result<usize, String> {
    let parsed: i64 = raw
        .parse()
        .map_err(|_| format!("array index expected, got \"{raw}\""))?;
    let len = items.len() as i64;
    let index = if parsed < 0 { len + parsed } else { parsed };
    if index < 0 || index as usize > items.len() {
        return Err(format!("array index {parsed} is out of range"));
    }
    let index = index as usize;
    if index == items.len() {
        items.push(Value::Null);
    }
    Ok(index)
}

fn set_at(
    root: &mut Value,
    segments: &[Segment],
    value: Value,
) -> std::result::Result<(), String> {
    let Some((first, rest)) = segments.split_first() else {
        *root = value;
        return Ok(());
    };
    let Segment::Key(key) = first else {
        return Err("wildcard path cannot be written".to_string());
    };

    if let Value::Array(items) = root {
        let index = resolve_or_append_index(key, items)?;
        if rest.is_empty() {
            items[index] = value;
            return Ok(());
        }
        let placeholder = new_container(&rest[0]);
        let child = &mut items[index];
        if !child.is_object() && !child.is_array() {
            *child = placeholder;
        }
        return set_at(child, rest, value);
    }

    if !root.is_object() {
        *root = Value::Object(Map::new());
    }
    let map = root.as_object_mut().expect("object");
    if rest.is_empty() {
        map.insert(key.clone(), value);
        return Ok(());
    }
    let placeholder = new_container(&rest[0]);
    let child = map.entry(key.clone()).or_insert(placeholder);
    if !child.is_object() && !child.is_array() {
        *child = new_container(&rest[0]);
    }
    set_at(child, rest, value)
}

fn remove_at(root: &mut Value, segments: &[Segment]) -> bool {
    let Some((last, parents)) = segments.split_last() else {
        return false;
    };
    let Segment::Key(key) = last else {
        return false;
    };
    let Some(parent) = get_at_mut(root, parents) else {
        return false;
    };
    match parent {
        Value::Object(map) => map.remove(key).is_some(),
        Value::Array(items) => {
            let Some(index) = resolve_index(key, items.len()) else {
                return false;
            };
            items.remove(index);
            true
        }
        _ => false,
    }
}

fn collect_paths(
    node: &Value,
    segments: &[Segment],
    prefix: &mut Vec<Segment>,
    out: &mut Vec<Vec<Segment>>,
) {
    let Some((first, rest)) = segments.split_first() else {
        out.push(prefix.clone());
        return;
    };
    match first {
        Segment::Wildcard => match node {
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                for key in keys {
                    if let Some(child) = map.get(key) {
                        prefix.push(Segment::Key(key.clone()));
                        collect_paths(child, rest, prefix, out);
                        prefix.pop();
                    }
                }
            }
            Value::Array(items) => {
                for (index, child) in items.iter().enumerate() {
                    prefix.push(Segment::Key(index.to_string()));
                    collect_paths(child, rest, prefix, out);
                    prefix.pop();
                }
            }
            _ => {}
        },
        Segment::Key(key) => {
            if let Some(child) = child_at(node, key) {
                prefix.push(Segment::Key(key.clone()));
                collect_paths(child, rest, prefix, out);
                prefix.pop();
            }
        }
    }
}

/// 通配符路径展开为具体路径；无通配符时保留原路径（允许后续创建）。
fn operation_paths(root: &Value, path: &str, allow_root: bool) -> Vec<Vec<Segment>> {
    let segments = parse_path(path);
    if segments.is_empty() {
        return if allow_root { vec![Vec::new()] } else { Vec::new() };
    }
    if !has_wildcard(&segments) {
        return vec![segments];
    }
    let mut paths = Vec::new();
    collect_paths(root, &segments, &mut Vec::new(), &mut paths);
    paths
}

fn compare_paths_desc(left: &[Segment], right: &[Segment]) -> Ordering {
    for (a, b) in left.iter().zip(right.iter()) {
        let (Segment::Key(a), Segment::Key(b)) = (a, b) else {
            continue;
        };
        let ordering = match (a.parse::<i64>(), b.parse::<i64>()) {
            (Ok(a), Ok(b)) => a.cmp(&b),
            _ => a.cmp(b),
        };
        if ordering != Ordering::Equal {
            return ordering.reverse();
        }
    }
    left.len().cmp(&right.len()).reverse()
}

fn sort_for_delete(paths: &mut [Vec<Segment>]) {
    paths.sort_by(|left, right| compare_paths_desc(left, right));
}

fn values_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        _ => left == right,
    }
}

fn value_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn evaluate_condition(
    root: &Value,
    condition: &Map<String, Value>,
) -> std::result::Result<bool, String> {
    let path = condition
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("condition path is required")?;
    let mode = condition
        .get("mode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("full")
        .to_ascii_lowercase();
    let invert = condition
        .get("invert")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let pass_missing_key = condition
        .get("pass_missing_key")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let Some(actual) = get_at(root, &parse_path(path)) else {
        return Ok(pass_missing_key);
    };
    let expected = condition.get("value").cloned().unwrap_or(Value::Null);
    let matched = match mode.as_str() {
        "full" => values_equal(actual, &expected),
        "prefix" => value_text(actual).starts_with(&value_text(&expected)),
        "suffix" => value_text(actual).ends_with(&value_text(&expected)),
        "contains" => value_text(actual).contains(&value_text(&expected)),
        "regex" => {
            let pattern = expected
                .as_str()
                .ok_or("regex condition value must be a string")?;
            let regex = Regex::new(pattern)
                .map_err(|error| format!("invalid regex pattern: {error}"))?;
            regex.is_match(&value_text(actual))
        }
        "gt" | "gte" | "lt" | "lte" => {
            let left = actual
                .as_f64()
                .ok_or_else(|| format!("numeric condition requires a number at {path}"))?;
            let right = expected
                .as_f64()
                .ok_or_else(|| format!("numeric condition requires a numeric value ({path})"))?;
            match mode.as_str() {
                "gt" => left > right,
                "gte" => left >= right,
                "lt" => left < right,
                _ => left <= right,
            }
        }
        other => return Err(format!("unsupported condition mode: {other}")),
    };
    Ok(if invert { !matched } else { matched })
}

fn conditions_pass(
    root: &Value,
    operation: &Map<String, Value>,
) -> std::result::Result<bool, String> {
    let Some(raw) = operation.get("conditions") else {
        return Ok(true);
    };
    let conditions: Vec<Map<String, Value>> = match raw {
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(index, item)| {
                item.as_object()
                    .cloned()
                    .ok_or_else(|| format!("condition #{} must be an object", index + 1))
            })
            .collect::<std::result::Result<_, _>>()?,
        Value::Object(map) => map
            .iter()
            .map(|(path, value)| {
                let mut condition = Map::new();
                condition.insert("path".to_string(), Value::String(path.clone()));
                condition.insert("mode".to_string(), Value::String("full".to_string()));
                condition.insert("value".to_string(), value.clone());
                condition
            })
            .collect(),
        _ => return Err("conditions must be an array or object".to_string()),
    };
    if conditions.is_empty() {
        return Ok(true);
    }
    let logic = operation
        .get("logic")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("OR")
        .to_ascii_uppercase();
    let mut results = Vec::with_capacity(conditions.len());
    for condition in &conditions {
        results.push(evaluate_condition(root, condition)?);
    }
    Ok(if logic == "AND" {
        results.iter().all(|value| *value)
    } else {
        results.iter().any(|value| *value)
    })
}

fn merge_into(target: &mut Value, incoming: &Value) {
    if target.is_object() && incoming.is_object() {
        let target_map = target.as_object_mut().expect("object");
        if let Value::Object(incoming_map) = incoming {
            for (key, value) in incoming_map {
                match (target_map.get_mut(key), value) {
                    (Some(existing), Value::Object(_)) if existing.is_object() => {
                        merge_into(existing, value);
                    }
                    _ => {
                        target_map.insert(key.clone(), value.clone());
                    }
                }
            }
        }
        return;
    }
    *target = incoming.clone();
}

fn update_string_at(
    root: &mut Value,
    path: &str,
    mode: &str,
    apply: impl Fn(&str) -> String,
) -> std::result::Result<(), String> {
    let paths = operation_paths(root, path, false);
    if paths.is_empty() {
        return Err(format!("{mode} target path does not exist: {path}"));
    }
    for target in paths {
        match get_at_mut(root, &target) {
            Some(Value::String(text)) => {
                *text = apply(text);
            }
            Some(_) => return Err(format!("{mode} requires a string at {path}")),
            None => return Err(format!("{mode} target path does not exist: {path}")),
        }
    }
    Ok(())
}

pub(crate) fn apply_override_spec(root: &mut Value, spec: &Value) -> std::result::Result<(), String> {
    if !root.is_object() {
        return Err("request body is not a JSON object".to_string());
    }
    let object = spec
        .as_object()
        .ok_or("override must be a JSON object")?;

    // 字面量键直接写入请求体顶层；null 表示删除该键。
    for (key, value) in object {
        if key.eq_ignore_ascii_case("operations") {
            continue;
        }
        let map = root.as_object_mut().expect("object");
        if value.is_null() {
            map.remove(key);
        } else {
            map.insert(key.clone(), value.clone());
        }
    }

    let Some(operations) = object.get("operations") else {
        return Ok(());
    };
    let operations = operations
        .as_array()
        .ok_or("operations must be an array")?;
    for (index, raw) in operations.iter().enumerate() {
        let operation = raw
            .as_object()
            .ok_or_else(|| format!("operation #{} must be an object", index + 1))?;
        apply_operation(root, operation)
            .map_err(|message| format!("operation #{}: {message}", index + 1))?;
    }
    Ok(())
}

fn apply_operation(
    root: &mut Value,
    operation: &Map<String, Value>,
) -> std::result::Result<(), String> {
    let mode = operation
        .get("mode")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or("mode is required")?
        .to_ascii_lowercase();
    if !conditions_pass(root, operation)? {
        return Ok(());
    }
    let path = operation
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");

    match mode.as_str() {
        "set" => {
            let value = operation.get("value").cloned().unwrap_or(Value::Null);
            let keep_origin = operation
                .get("keep_origin")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            for target in operation_paths(root, path, true) {
                if keep_origin
                    && get_at(root, &target).is_some_and(|existing| !existing.is_null())
                {
                    continue;
                }
                set_at(root, &target, value.clone())?;
            }
            Ok(())
        }
        "delete" => {
            let mut paths = operation_paths(root, path, false);
            sort_for_delete(&mut paths);
            for target in paths {
                remove_at(root, &target);
            }
            Ok(())
        }
        "merge" => {
            let value = operation.get("value").cloned().unwrap_or(Value::Null);
            for target in operation_paths(root, path, true) {
                if target.is_empty() {
                    merge_into(root, &value);
                    continue;
                }
                if let Some(existing) = get_at_mut(root, &target) {
                    merge_into(existing, &value);
                } else {
                    set_at(root, &target, value.clone())?;
                }
            }
            Ok(())
        }
        "append" | "prepend" => {
            let value = operation.get("value").cloned().unwrap_or(Value::Null);
            let prepend = mode == "prepend";
            let paths = operation_paths(root, path, false);
            if paths.is_empty() {
                return Err(format!("{mode} target path does not exist: {path}"));
            }
            for target in paths {
                match get_at_mut(root, &target) {
                    Some(Value::Array(items)) => {
                        if let Value::Array(values) = &value {
                            if prepend {
                                for item in values.iter().rev() {
                                    items.insert(0, item.clone());
                                }
                            } else {
                                items.extend(values.iter().cloned());
                            }
                        } else if prepend {
                            items.insert(0, value.clone());
                        } else {
                            items.push(value.clone());
                        }
                    }
                    Some(Value::Object(map)) => {
                        let Value::Object(values) = &value else {
                            return Err(format!("{mode} on an object requires an object value"));
                        };
                        for (key, item) in values {
                            map.insert(key.clone(), item.clone());
                        }
                    }
                    Some(Value::String(text)) => {
                        let suffix = value_text(&value);
                        if prepend {
                            *text = format!("{suffix}{text}");
                        } else {
                            text.push_str(&suffix);
                        }
                    }
                    Some(current) if current.is_null() => {
                        *current = value.clone();
                    }
                    Some(_) => {
                        return Err(format!("{mode} does not support this value type at {path}"));
                    }
                    None => return Err(format!("{mode} target path does not exist: {path}")),
                }
            }
            Ok(())
        }
        "copy" | "move" => {
            let from = operation
                .get("from")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or("from is required")?;
            let to = operation
                .get("to")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or("to is required")?;
            let Some(value) = get_at(root, &parse_path(from)).cloned() else {
                return Err(format!("source path does not exist: {from}"));
            };
            set_at(root, &parse_path(to), value)?;
            if mode == "move" {
                remove_at(root, &parse_path(from));
            }
            Ok(())
        }
        "replace" => {
            let from = operation
                .get("from")
                .and_then(Value::as_str)
                .ok_or("from is required")?;
            if from.is_empty() {
                return Err("replace from is required".to_string());
            }
            let to = operation.get("to").and_then(Value::as_str).unwrap_or("");
            update_string_at(root, path, &mode, |text| text.replace(from, to))
        }
        "regex_replace" => {
            let pattern = operation
                .get("from")
                .and_then(Value::as_str)
                .ok_or("from is required")?;
            if pattern.is_empty() {
                return Err("regex_replace from is required".to_string());
            }
            let to = operation.get("to").and_then(Value::as_str).unwrap_or("");
            let regex =
                Regex::new(pattern).map_err(|error| format!("invalid regex pattern: {error}"))?;
            update_string_at(root, path, &mode, |text| {
                regex.replace_all(text, to).to_string()
            })
        }
        "trim_prefix" | "trim_suffix" | "ensure_prefix" | "ensure_suffix" => {
            let value = operation
                .get("value")
                .and_then(Value::as_str)
                .ok_or("value is required")?;
            if value.is_empty() {
                return Err(format!("{mode} value is required"));
            }
            update_string_at(root, path, &mode, |text| match mode.as_str() {
                "trim_prefix" => text.strip_prefix(value).unwrap_or(text).to_string(),
                "trim_suffix" => text.strip_suffix(value).unwrap_or(text).to_string(),
                "ensure_prefix" => {
                    if text.starts_with(value) {
                        text.to_string()
                    } else {
                        format!("{value}{text}")
                    }
                }
                _ => {
                    if text.ends_with(value) {
                        text.to_string()
                    } else {
                        format!("{text}{value}")
                    }
                }
            })
        }
        "trim_space" => update_string_at(root, path, &mode, |text| text.trim().to_string()),
        "to_lower" => update_string_at(root, path, &mode, |text| text.to_lowercase()),
        "to_upper" => update_string_at(root, path, &mode, |text| text.to_uppercase()),
        "return_error" => {
            let message = match operation.get("value") {
                Some(Value::String(text)) => text.trim().to_string(),
                Some(Value::Object(map)) => map
                    .get("message")
                    .or_else(|| map.get("msg"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string(),
                _ => String::new(),
            };
            if message.is_empty() {
                return Err("return_error message is required".to_string());
            }
            Err(format!("request blocked by parameter override: {message}"))
        }
        other => Err(format!("unsupported operation mode: {other}")),
    }
}
