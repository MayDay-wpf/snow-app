//! 用户自定义脱敏规则：解析、校验、编译与匹配。

use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};

use crate::storage::services::privacy_settings::{PrivacyCustomRule, PrivacySettings};

use super::guards;

pub(crate) const CUSTOM_RULES_MAX: usize = 200;
const PATTERN_MAX_CHARS: usize = 2000;
const NAME_MAX_CHARS: usize = 120;
const REGEX_SIZE_LIMIT: usize = 1 << 20;
pub(super) const MATCH_TYPE: &str = "custom";
pub(super) const TEXT_PREFIX: &str = "custom_text:";

fn check_list<'a>(values: impl Iterator<Item = &'a String>) -> Result<(), String> {
    for (index, value) in values.enumerate() {
        if index >= 1000 || value.trim().is_empty() || value.chars().count() > 1024 {
            return Err("Expected at most 1000 non-blank entries of up to 1024 characters".into());
        }
    }
    Ok(())
}

pub fn validate_settings(settings: &PrivacySettings) -> Result<(), String> {
    check_list(settings.allowlist.iter())?;
    check_list(settings.words.iter().map(|word| &word.value))?;
    validate_rules(&settings.custom_rules)
}

pub(super) fn build_regex(pattern: &str) -> Result<Regex, String> {
    RegexBuilder::new(pattern)
        .size_limit(REGEX_SIZE_LIMIT)
        .build()
        .map_err(|error| error.to_string())
}

fn new_rule_id() -> String {
    let id = uuid::Uuid::new_v4().simple().to_string();
    format!("custom_{}", &id[..10])
}

/// 校验整组规则：数量、名称、正则可编译、捕获组存在、id 唯一。
pub fn validate_rules(rules: &[PrivacyCustomRule]) -> Result<(), String> {
    if rules.len() > CUSTOM_RULES_MAX {
        return Err(format!("At most {CUSTOM_RULES_MAX} custom rules are allowed"));
    }
    let mut ids: Vec<&str> = Vec::new();
    for rule in rules {
        let label = if rule.name.is_empty() { &rule.id } else { &rule.name };
        if rule.id.trim().is_empty() {
            return Err(format!("Rule \"{label}\": id must not be empty"));
        }
        if ids.contains(&rule.id.as_str()) {
            return Err(format!("Duplicate custom rule id: {}", rule.id));
        }
        ids.push(rule.id.as_str());
        if rule.name.trim().is_empty() {
            return Err(format!("Rule \"{}\": name is required", rule.id));
        }
        if rule.name.chars().count() > NAME_MAX_CHARS {
            return Err(format!("Rule \"{label}\": name exceeds {NAME_MAX_CHARS} characters"));
        }
        if rule.pattern.is_empty() {
            return Err(format!("Rule \"{label}\": pattern is required"));
        }
        if rule.pattern.chars().count() > PATTERN_MAX_CHARS {
            return Err(format!("Rule \"{label}\": pattern exceeds {PATTERN_MAX_CHARS} characters"));
        }
        let regex = build_regex(&rule.pattern)
            .map_err(|error| format!("Rule \"{label}\": invalid regex: {error}"))?;
        if !matches!(rule.action.as_str(), "mask" | "warn" | "block") {
            return Err(format!("Rule \"{label}\": action must be mask, warn or block"));
        }
        if let Some(name) = rule.guards.iter().find(|name| !guards::NAMES.contains(&name.as_str())) {
            return Err(format!("Rule \"{label}\": unknown guard {name}"));
        }
        check_list(rule.allowlist.iter())?;
        if rule.category.chars().count() > NAME_MAX_CHARS || rule.groups.len() > regex.captures_len()
            || rule.guards.len() > guards::NAMES.len()
        {
            return Err(format!("Rule \"{label}\": invalid category, groups or guards length"));
        }
        for group in std::iter::once(&rule.group).chain(&rule.groups) {
            if *group as usize >= regex.captures_len() {
                return Err(format!("Rule \"{label}\": group {group} does not exist"));
            }
        }
    }
    Ok(())
}

fn field_str<'a>(map: &'a serde_json::Map<String, Value>, key: &str) -> Result<Option<&'a str>, String> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

/// 解析单条规则；`base` 为已存在的规则，省略字段沿用其值。
fn parse_rule(value: &Value, base: Option<&PrivacyCustomRule>) -> Result<PrivacyCustomRule, String> {
    let map = value
        .as_object()
        .ok_or_else(|| "each custom rule must be an object".to_string())?;
    let mut rule = base.cloned().unwrap_or(PrivacyCustomRule {
        enabled: true,
        ..PrivacyCustomRule::default()
    });
    if let Some(id) = field_str(map, "id")? {
        rule.id = id.trim().to_string();
    }
    if let Some(name) = field_str(map, "name")? {
        rule.name = name.trim().to_string();
    }
    if let Some(pattern) = field_str(map, "pattern")? {
        rule.pattern = pattern.to_string();
    }
    if let Some(replacement) = field_str(map, "replacement")? {
        rule.replacement = replacement.to_string();
    }
    if let Some(category) = field_str(map, "category")? {
        rule.category = category.trim().to_owned();
    }
    if let Some(action) = field_str(map, "action")? {
        rule.action = action.to_owned();
    }
    if let Some(groups) = map.get("groups").filter(|value| !value.is_null()) {
        rule.groups = serde_json::from_value(groups.clone())
            .map_err(|_| "groups must be an array of non-negative integers".to_string())?;
    }
    if let Some(guards) = map.get("guards").filter(|value| !value.is_null()) {
        rule.guards = serde_json::from_value(guards.clone())
            .map_err(|_| "guards must be a string array".to_string())?;
    }
    if let Some(allowlist) = map.get("allowlist").filter(|value| !value.is_null()) {
        rule.allowlist = serde_json::from_value(allowlist.clone())
            .map_err(|_| "allowlist must be a string array".to_string())?;
    }
    match map.get("group") {
        None | Some(Value::Null) => {}
        Some(group) => {
            rule.group = group
                .as_u64()
                .and_then(|value| u32::try_from(value).ok())
                .ok_or_else(|| "group must be a non-negative integer".to_string())?;
        }
    }
    match map.get("enabled") {
        None | Some(Value::Null) => {}
        Some(enabled) => {
            rule.enabled = enabled
                .as_bool()
                .ok_or_else(|| "enabled must be a boolean".to_string())?;
        }
    }
    if rule.id.is_empty() {
        rule.id = new_rule_id();
    }
    Ok(rule)
}

fn rule_items(value: &Value) -> Result<&Vec<Value>, String> {
    if value.get("version").is_some_and(|version| version.as_u64() != Some(1)) {
        return Err("Unsupported privacy rule set version (expected 1)".into());
    }
    let list = value.get("rules").unwrap_or(value);
    list.as_array()
        .ok_or_else(|| "custom rules must be a JSON array of rule objects".to_string())
}

/// 整体替换：按 id 合并已有规则的省略字段。
pub(crate) fn parse_rules(
    value: &Value,
    existing: &[PrivacyCustomRule],
) -> Result<Vec<PrivacyCustomRule>, String> {
    let mut rules = Vec::new();
    // 版本化规则包独立于当前配置，避免同 id 的旧例外或动作被带入。
    let existing = if value.get("version").is_some() { &[][..] } else { existing };
    for item in rule_items(value)? {
        let base = item
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| existing.iter().find(|rule| rule.id == id.trim()));
        rules.push(parse_rule(item, base)?);
    }
    validate_rules(&rules)?;
    Ok(rules)
}

/// 编辑器 JSON 文本解析。
pub fn parse_rules_text(
    content: &str,
    existing: &[PrivacyCustomRule],
) -> Result<Vec<PrivacyCustomRule>, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let value: Value =
        serde_json::from_str(trimmed).map_err(|error| format!("Invalid JSON: {error}"))?;
    parse_rules(&value, existing)
}

fn find_index(rules: &[PrivacyCustomRule], key: &str) -> Option<usize> {
    rules
        .iter()
        .position(|rule| rule.id == key)
        .or_else(|| rules.iter().position(|rule| rule.name == key))
}

/// 增量写入：按 id（其次 name）命中则更新，否则新增。
pub(crate) fn upsert_rules(
    mut rules: Vec<PrivacyCustomRule>,
    value: &Value,
) -> Result<Vec<PrivacyCustomRule>, String> {
    let items = value
        .as_array()
        .ok_or_else(|| "upsertCustomRules must be an array of rule objects".to_string())?;
    for item in items {
        let key = item
            .get("id")
            .and_then(Value::as_str)
            .or_else(|| item.get("name").and_then(Value::as_str))
            .map(str::trim)
            .unwrap_or_default();
        match find_index(&rules, key).filter(|_| !key.is_empty()) {
            Some(index) => {
                let updated = parse_rule(item, Some(&rules[index]))?;
                rules[index] = updated;
            }
            None => rules.push(parse_rule(item, None)?),
        }
    }
    validate_rules(&rules)?;
    Ok(rules)
}

/// 按 id 或 name 删除。
pub(crate) fn remove_rules(
    mut rules: Vec<PrivacyCustomRule>,
    value: &Value,
) -> Result<Vec<PrivacyCustomRule>, String> {
    let items = value
        .as_array()
        .ok_or_else(|| "removeCustomRules must be an array of rule ids or names".to_string())?;
    for item in items {
        let key = item.as_str().map(str::trim).unwrap_or_default();
        let index = find_index(&rules, key)
            .ok_or_else(|| format!("Unknown custom rule: {key}"))?;
        rules.remove(index);
    }
    Ok(rules)
}

pub(crate) fn rules_view(rules: &[PrivacyCustomRule]) -> Value {
    Value::Array(
        rules
            .iter()
            .map(|rule| {
                json!({
                    "id": rule.id,
                    "name": rule.name,
                    "pattern": rule.pattern,
                    "group": rule.group,
                    "groups": rule.groups,
                    "category": rule.category,
                    "action": rule.action,
                    "guards": rule.guards,
                    "allowlistCount": rule.allowlist.len(),
                    "replacement": rule.replacement,
                    "enabled": rule.enabled,
                })
            })
            .collect(),
    )
}

