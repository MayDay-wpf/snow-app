//! 隐私设置（隐私模式 API 配置）的 NAPI 类型与转发。

use super::*;

#[napi(object)]
pub struct PrivacyApiConfigNapi {
    pub url: String,
    pub api_key: String,
    pub model: String,
}

#[napi(object)]
pub struct PrivacyToolResultsConfigNapi {
    pub tools: Vec<String>,
}

#[napi(object)]
pub struct PrivacySettingsNapi {
    pub enabled: bool,
    pub mode: String,
    pub api: PrivacyApiConfigNapi,
    pub tool_results: PrivacyToolResultsConfigNapi,
    /// 省略时保留已存储的值（兼容旧调用方）。
    pub disabled_rules: Option<Vec<String>>,
    /// 省略时保留已存储的自定义规则。
    pub custom_rules: Option<Vec<PrivacyCustomRuleNapi>>,
    pub allowlist: Option<Vec<String>>,
    pub words: Option<Vec<PrivacyWordNapi>>,
}

#[napi(object)]
pub struct PrivacyWordNapi {
    pub value: String,
    pub ignore_case: Option<bool>,
    pub whole_word: Option<bool>,
}

impl From<PrivacyWord> for PrivacyWordNapi {
    fn from(word: PrivacyWord) -> Self {
        Self {
            value: word.value,
            ignore_case: Some(word.ignore_case),
            whole_word: Some(word.whole_word),
        }
    }
}

impl From<PrivacyWordNapi> for PrivacyWord {
    fn from(word: PrivacyWordNapi) -> Self {
        Self {
            value: word.value,
            ignore_case: word.ignore_case.unwrap_or_default(),
            whole_word: word.whole_word.unwrap_or_default(),
        }
    }
}

#[napi(object)]
pub struct PrivacyCustomRuleNapi {
    pub id: String,
    pub name: String,
    pub pattern: String,
    pub group: u32,
    pub replacement: String,
    pub enabled: bool,
    pub category: Option<String>,
    pub groups: Option<Vec<u32>>,
    pub action: Option<String>,
    pub guards: Option<Vec<String>>,
    pub allowlist: Option<Vec<String>>,
}

impl From<PrivacyCustomRule> for PrivacyCustomRuleNapi {
    fn from(rule: PrivacyCustomRule) -> Self {
        Self {
            id: rule.id,
            name: rule.name,
            pattern: rule.pattern,
            group: rule.group,
            replacement: rule.replacement,
            enabled: rule.enabled,
            category: Some(rule.category),
            groups: Some(rule.groups),
            action: Some(rule.action),
            guards: Some(rule.guards),
            allowlist: Some(rule.allowlist),
        }
    }
}

impl PrivacyCustomRuleNapi {
    fn into_rule(self, base: PrivacyCustomRule) -> PrivacyCustomRule {
        PrivacyCustomRule {
            id: self.id,
            name: self.name,
            pattern: self.pattern,
            group: self.group,
            replacement: self.replacement,
            enabled: self.enabled,
            category: self.category.unwrap_or(base.category),
            groups: self.groups.unwrap_or(base.groups),
            action: self.action.unwrap_or(base.action),
            guards: self.guards.unwrap_or(base.guards),
            allowlist: self.allowlist.unwrap_or(base.allowlist),
        }
    }
}

#[napi(object)]
pub struct PrivacyRuleInfoNapi {
    pub id: String,
    pub group: String,
    pub label: String,
    pub example: String,
}

impl From<PrivacySettings> for PrivacySettingsNapi {
    fn from(settings: PrivacySettings) -> Self {
        PrivacySettingsNapi {
            enabled: settings.enabled,
            mode: settings.mode,
            api: PrivacyApiConfigNapi {
                url: settings.api.url,
                api_key: settings.api.api_key,
                model: settings.api.model,
            },
            tool_results: PrivacyToolResultsConfigNapi {
                tools: settings.tool_results.tools,
            },
            disabled_rules: Some(settings.disabled_rules),
            custom_rules: Some(settings.custom_rules.into_iter().map(Into::into).collect()),
            allowlist: Some(settings.allowlist),
            words: Some(settings.words.into_iter().map(Into::into).collect()),
        }
    }
}

impl PrivacySettingsNapi {
    fn merge(self, mut stored: PrivacySettings) -> PrivacySettings {
        stored.enabled = self.enabled;
        stored.mode = self.mode;
        stored.api = PrivacyApiConfig {
            url: self.api.url,
            api_key: self.api.api_key,
            model: self.api.model,
        };
        stored.tool_results = PrivacyToolResultsConfig {
            tools: self.tool_results.tools,
        };
        if let Some(ids) = self.disabled_rules {
            stored.disabled_rules = ids;
        }
        if let Some(rules) = self.custom_rules {
            // 列表整体替换，旧调用方未传的扩展字段按 id 继承。
            let mut existing = std::mem::take(&mut stored.custom_rules);
            stored.custom_rules = rules
                .into_iter()
                .map(|rule| {
                    let base = existing
                        .iter()
                        .position(|old| old.id == rule.id.trim())
                        .map(|index| existing.swap_remove(index))
                        .unwrap_or_default();
                    rule.into_rule(base)
                })
                .collect();
        }
        if let Some(allowlist) = self.allowlist {
            stored.allowlist = allowlist;
        }
        if let Some(words) = self.words {
            stored.words = words.into_iter().map(Into::into).collect();
        }
        stored
    }
}

fn save_settings(settings: PrivacySettings) -> napi::Result<()> {
    crate::mcp::privacy_mask::custom_rules::validate_settings(&settings)
        .map_err(|error| Error::new(Status::InvalidArg, error))?;
    crate::storage::set_privacy_settings(settings)
}

#[napi]
pub async fn get_privacy_settings() -> napi::Result<PrivacySettingsNapi> {
    let settings = tokio::task::spawn_blocking(crate::storage::get_privacy_settings)
        .await
        .map_err(map_spawn_error)??;
    Ok(settings.into())
}

#[napi]
pub async fn set_privacy_settings(settings: PrivacySettingsNapi) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || {
        let stored = crate::storage::get_privacy_settings()?;
        save_settings(settings.merge(stored))
    })
    .await
    .map_err(map_spawn_error)?
}

/// 保存编辑器中的自定义规则 JSON（整体替换），返回规范化后的规则。
#[napi]
pub async fn save_privacy_custom_rules(content: String) -> napi::Result<Vec<PrivacyCustomRuleNapi>> {
    tokio::task::spawn_blocking(move || {
        let mut settings = crate::storage::get_privacy_settings()?;
        let rules = crate::mcp::privacy_mask::custom_rules::parse_rules_text(
            &content,
            &settings.custom_rules,
        )
        .map_err(|error| Error::new(Status::InvalidArg, error))?;
        settings.custom_rules = rules.clone();
        save_settings(settings)?;
        Ok(rules.into_iter().map(Into::into).collect())
    })
    .await
    .map_err(map_spawn_error)?
}

/// 按传入的规则状态（未保存的表单亦可）预览本地脱敏结果。
#[napi]
pub async fn preview_privacy_mask(
    sample: String,
    disabled_rules: Vec<String>,
    custom_rules: Vec<PrivacyCustomRuleNapi>,
    allowlist: Option<Vec<String>>,
    words: Option<Vec<PrivacyWordNapi>>,
) -> napi::Result<String> {
    tokio::task::spawn_blocking(move || {
        let settings = PrivacySettings {
            enabled: true,
            mode: "local".to_string(),
            disabled_rules,
            custom_rules: custom_rules
                .into_iter()
                .map(|rule| rule.into_rule(PrivacyCustomRule::default()))
                .collect(),
            allowlist: allowlist.unwrap_or_default(),
            words: words.unwrap_or_default().into_iter().map(Into::into).collect(),
            ..PrivacySettings::default()
        };
        crate::mcp::privacy_mask::preview(&sample, &settings)
    })
    .await
    .map_err(map_spawn_error)
}

/// 本地脱敏规则目录（静态数据，供隐私设置页渲染开关）。
#[napi]
pub async fn list_privacy_rules() -> napi::Result<Vec<PrivacyRuleInfoNapi>> {
    Ok(crate::mcp::privacy_mask::PRIVACY_RULES
        .iter()
        .map(|rule| PrivacyRuleInfoNapi {
            id: rule.id.to_string(),
            group: rule.group.to_string(),
            label: rule.label.to_string(),
            example: rule.example.to_string(),
        })
        .collect())
}
