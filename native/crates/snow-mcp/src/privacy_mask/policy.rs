//! 预览、工具返回和请求副本共用同一份本地策略。

use super::{
    add_match, apply_matches, collect_local_sensitive_matches, custom_rules, guards, mask_with_api,
    protect_image_payloads, restore_image_payloads, ApiResult, PrivacyCustomRule, PrivacySettings,
    RuleFilter, SensitiveMatch,
};
use chrono::{Datelike, NaiveDate};
use napi::{Error, Result};
use regex::{Regex, RegexBuilder};
use serde_json::Value;
use snow_storage::chat_conversations::{ChatContextMessage, ORIGIN_INTERNAL};
use std::{collections::BTreeSet, path::Path};

struct Policy<'a> {
    filter: RuleFilter<'a>,
    allowlist: BTreeSet<&'a str>,
    rules: Vec<(&'a PrivacyCustomRule, Regex)>,
    words: Vec<Regex>,
    warnings: BTreeSet<&'a str>,
}

fn sensitive_field(key: &str) -> bool {
    let key: String = key.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_ascii_lowercase();
    if ["id", "count", "tokens", "tokentype", "publickey"].iter().any(|suffix| key.ends_with(suffix)) {
        return false;
    }
    key == "key" || ["password", "passwd", "pwd", "passphrase", "secret", "token", "apikey",
        "accesskey", "privatekey", "secretkey", "signingkey", "credential", "credentials",
        "authorization", "cookie", "cookies"].iter().any(|suffix| key.ends_with(suffix))
}

const MONTH_NAMES: [(&str, &str); 12] = [
    ("Jan", "January"), ("Feb", "February"), ("Mar", "March"), ("Apr", "April"),
    ("May", "May"), ("Jun", "June"), ("Jul", "July"), ("Aug", "August"),
    ("Sep", "September"), ("Oct", "October"), ("Nov", "November"), ("Dec", "December"),
];

fn parse_date_word(value: &str) -> Option<NaiveDate> {
    let value = value.trim();
    let tokens: Vec<&str> = value.split_whitespace().collect();
    let (year, month, day) = if tokens.len() == 3 {
        let month = MONTH_NAMES.iter().position(|(short, full)| {
            tokens[0].trim_end_matches('.').eq_ignore_ascii_case(short)
                || tokens[0].eq_ignore_ascii_case(full)
        })? as u32 + 1;
        (tokens[2].parse().ok()?, month, tokens[1].trim_end_matches(',').parse().ok()?)
    } else if let Some((year, rest)) = value.split_once('年') {
        let (month, day) = rest.strip_suffix('日')?.split_once('月')?;
        (year.parse().ok()?, month.parse().ok()?, day.parse().ok()?)
    } else {
        let delimiter = value.chars().find(|c| matches!(c, '-' | '/' | '.'));
        if let Some(delimiter) = delimiter {
            let mut parts = value.split(delimiter);
            let date = (parts.next()?.parse().ok()?, parts.next()?.parse().ok()?, parts.next()?.parse().ok()?);
            if parts.next().is_some() { return None; }
            date
        } else if value.len() == 8 && value.bytes().all(|b| b.is_ascii_digit()) {
            (value[..4].parse().ok()?, value[4..6].parse().ok()?, value[6..].parse().ok()?)
        } else {
            return None;
        }
    };
    NaiveDate::from_ymd_opt(year, month, day)
}

fn date_pattern(date: NaiveDate) -> String {
    let (year, month, day) = (date.year(), date.month(), date.day());
    let (short, full) = MONTH_NAMES[month as usize - 1];
    format!(
        "(?i:{year}[-/.]0?{month}[-/.]0?{day}|{year}年0?{month}月0?{day}日|(?:{short}\\.?|{full})[ \\t]+0?{day},[ \\t]*{year})"
    )
}

fn word_pattern(word: &crate::storage::services::privacy_settings::PrivacyWord) -> String {
    let mut pattern = regex::escape(&word.value);
    if let Some(date) = parse_date_word(&word.value) {
        pattern = format!("(?:{pattern}|{})", date_pattern(date));
    }
    if word.whole_word { format!(r"\b(?:{pattern})\b") } else { pattern }
}

impl<'a> Policy<'a> {
    fn new(settings: &'a PrivacySettings) -> ApiResult<Self> {
        let mut rules = Vec::new();
        for rule in settings.custom_rules.iter().filter(|rule| rule.enabled) {
            let regex = custom_rules::build_regex(&rule.pattern)
                .map_err(|_| format!("Invalid privacy rule: {}", rule.name))?;
            rules.push((rule, regex));
        }
        let mut words = Vec::new();
        for word in &settings.words {
            if word.value.trim().is_empty() { continue; }
            let pattern = word_pattern(word);
            words.push(RegexBuilder::new(&pattern).case_insensitive(word.ignore_case).build()
                .map_err(|_| "Invalid privacy word".to_string())?);
        }
        Ok(Self {
            filter: RuleFilter { disabled: &settings.disabled_rules },
            allowlist: settings.allowlist.iter().map(String::as_str).collect(),
            rules, words, warnings: BTreeSet::new(),
        })
    }

    fn custom(&mut self, text: &str, matches: &mut Vec<SensitiveMatch>) -> ApiResult<()> {
        for &(rule, ref regex) in &self.rules {
            let groups = if rule.groups.is_empty() { std::slice::from_ref(&rule.group) } else { &rule.groups[..] };
            let kind = if rule.replacement.is_empty() { custom_rules::MATCH_TYPE.to_owned() }
                else { format!("{}{}", custom_rules::TEXT_PREFIX, rule.replacement) };
            for caps in regex.captures_iter(text) {
                for m in groups.iter().filter_map(|&g| caps.get(g as usize)) {
                    if m.is_empty() || self.allowlist.contains(m.as_str())
                        || rule.allowlist.iter().any(|value| value.as_str() == m.as_str())
                        || !rule.guards.iter().all(|g| guards::accepts(g, text, m.start(), m.end())) {
                        continue;
                    }
                    match rule.action.as_str() {
                        "block" => return Err(format!("[Privacy block] Rule \"{}\" ({}) blocked outgoing content", rule.name, rule.id)),
                        "warn" => { self.warnings.insert(&rule.name); }
                        _ => add_match(matches, m.start(), m.end(), &kind, 1.0),
                    }
                }
            }
        }
        Ok(())
    }

    fn plain(&mut self, text: &str, builtins: bool) -> ApiResult<String> {
        let mut matches = Vec::new();
        self.custom(text, &mut matches)?;
        if builtins {
            matches.extend(collect_local_sensitive_matches(text, &self.filter).into_iter()
                .filter(|m| !self.allowlist.contains(&text[m.start..m.end])));
        }
        for word in &self.words {
            for m in word.find_iter(text) {
                add_match(&mut matches, m.start(), m.end(), custom_rules::MATCH_TYPE, 1.1);
            }
        }
        Ok(apply_matches(text, matches))
    }

    fn scan(&mut self, text: &str, builtins: bool, depth: usize) -> ApiResult<String> {
        if depth < 4 && (text.trim_start().starts_with('{') || text.trim_start().starts_with('[')) {
            if let Ok(mut value) = serde_json::from_str::<Value>(text) {
                // 跨字段的拦截必须看到整段原文，不受 JSON 整值遮罩影响。
                self.custom(text, &mut Vec::new())?;
                self.walk(&mut value, builtins, depth + 1)?;
                return Ok(value.to_string());
            }
        }
        self.plain(text, builtins)
    }

    fn walk(&mut self, value: &mut Value, builtins: bool, depth: usize) -> ApiResult<()> {
        match value {
            Value::Object(map) => {
                for (key, item) in map {
                    let mask = self.filter.on("json_sensitive") && sensitive_field(key) && !item.is_null()
                        && !item.as_str().is_some_and(|v| self.allowlist.contains(v));
                    self.walk(item, builtins, depth)?;
                    if mask { *item = Value::String("********".to_string()); }
                }
            }
            Value::Array(items) => for item in items { self.walk(item, builtins, depth)?; },
            Value::String(text) => *text = self.scan(text, builtins, depth)?,
            Value::Number(number) => {
                let raw = number.to_string();
                let masked = self.plain(&raw, builtins)?;
                if raw != masked { *value = Value::String(masked); }
            }
            _ => {}
        }
        Ok(())
    }

    fn local(&mut self, text: &str, builtins: bool) -> ApiResult<String> {
        if let Some((protected, images)) = protect_image_payloads(text) {
            let masked = self.scan(&protected, builtins, 0)?;
            return restore_image_payloads(&masked, &images).ok_or_else(|| "Privacy: image placeholder lost".into());
        }
        self.scan(text, builtins, 0)
    }

    fn warning(&self) -> String {
        self.warnings.iter().copied().collect::<Vec<_>>().join(", ")
    }
}

pub fn preview(sample: &str, settings: &PrivacySettings) -> String {
    let result = Policy::new(settings).and_then(|mut policy| {
        let masked = policy.local(sample, true)?;
        Ok(if policy.warnings.is_empty() { masked } else { format!("[Privacy warn] {}\n{masked}", policy.warning()) })
    });
    result.unwrap_or_else(|reason| reason)
}

async fn log_warning(path: &Path, warning: &str) {
    if !warning.is_empty() {
        crate::storage::services::app_logs::log_api_warning(path, "privacy", "Privacy rule matched", warning).await;
    }
}

// 只处理模型请求副本里的文本与工具负载，不改写调用 id、签名或实际执行参数。
fn filter_entries(
    raw: &mut Option<String>, policy: &mut Policy<'_>, tools: &[String], field: &str,
) -> ApiResult<()> {
    let Some(raw) = raw.as_mut().filter(|s| !s.trim().is_empty()) else { return Ok(()) };
    let mut entries: Vec<Value> = serde_json::from_str(raw.as_str())
        .map_err(|_| "Privacy: malformed tool history".to_string())?;
    let mut changed = false;
    for entry in &mut entries {
        let data = if field == "arguments" {
            if entry.get("function").is_some() {
                &mut entry["function"]
            } else if entry.get("functionCall").is_some() {
                &mut entry["functionCall"]
            } else {
                entry
            }
        } else {
            entry
        };
        let Some(name) = data.get("name").and_then(Value::as_str) else { continue };
        if !tools.iter().any(|tool| tool == name) { continue; }
        let fields: &[&str] = match field {
            "arguments" => &["arguments", "args", "input"],
            "input" => &["input"],
            _ => &["result"],
        };
        for key in fields {
            if let Some(payload) = data.get_mut(*key) {
                match payload {
                    Value::String(text) => *text = policy.local(text, true)?,
                    value => {
                        let masked = policy.local(&value.to_string(), true)?;
                        *value = serde_json::from_str(&masked).map_err(|_| "Privacy: invalid JSON output".to_string())?;
                    }
                }
                changed = true;
            }
        }
    }
    if changed { *raw = Value::Array(entries).to_string(); }
    Ok(())
}

pub async fn filter_conversation(
    mut messages: Vec<ChatContextMessage>, path: &Path,
) -> Result<Vec<ChatContextMessage>> {
    let db = path.to_owned();
    let (messages, warning) = tokio::task::spawn_blocking(move || {
        let settings = crate::storage::services::privacy_settings::get_privacy_settings(&db)
            .map_err(|_| "Privacy settings unavailable".to_string())?;
        if !settings.enabled { return Ok((messages, String::new())); }
        let mut policy = Policy::new(&settings)?;
        let tools = &settings.tool_results.tools;
        for message in &mut messages {
            if message.role == "user" && message.origin != ORIGIN_INTERNAL
                && (!policy.rules.is_empty() || !policy.words.is_empty()) {
                message.content = policy.local(&message.content, false)?;
            }
            if tools.is_empty() { continue; }
            filter_entries(&mut message.tool_calls_json, &mut policy, tools, "arguments")?;
            filter_entries(&mut message.content_blocks_json, &mut policy, tools, "input")?;
            filter_entries(&mut message.tool_results_json, &mut policy, tools, "result")?;
        }
        Ok::<_, String>((messages, policy.warning()))
    }).await.map_err(|_| Error::from_reason("Privacy filtering failed"))?.map_err(Error::from_reason)?;
    log_warning(path, &warning).await;
    Ok(messages)
}

pub(super) async fn filter_result(content: &str, settings: PrivacySettings) -> Result<String> {
    let content = content.to_string();
    let (masked, images, warning, settings) = tokio::task::spawn_blocking(move || {
        let (protected, images) = protect_image_payloads(&content).unwrap_or_else(|| (content, vec![]));
        let mut policy = Policy::new(&settings)?;
        let masked = policy.scan(&protected, true, 0)?;
        Ok::<_, String>((masked, images, policy.warning(), settings))
    }).await.map_err(|_| Error::from_reason("Privacy filtering failed"))?.map_err(Error::from_reason)?;
    if !warning.is_empty() {
        let path = tokio::task::spawn_blocking(crate::storage::ensure_database_file).await
            .map_err(|_| Error::from_reason("Privacy logging failed"))??;
        log_warning(&path, &warning).await;
    }
    if settings.mode == "api" && !settings.api.url.is_empty() {
        if let Ok(remote) = mask_with_api(&masked, &settings).await {
            if let Some(restored) = restore_image_payloads(&remote, &images) { return Ok(restored); }
        }
    }
    restore_image_payloads(&masked, &images).ok_or_else(|| Error::from_reason("Privacy: image placeholder lost"))
}
