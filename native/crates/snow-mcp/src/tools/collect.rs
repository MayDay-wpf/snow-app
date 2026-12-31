use super::*;

use std::path::PathBuf;

use super::super::builtin::{
    get_builtin_servers_with_tools, get_builtin_tools, READONLY_TOOL_NAMES,
};
use super::super::servers::comfyui::PROFILES_FULL_NAME;
use super::super::servers::skills::SkillsService;
use super::super::servers::sub_agents::{
    is_sub_agent_reserved_tool, SUB_AGENT_COMMS_TOOL_FULL_NAMES, SUB_AGENT_MAIN_TOOL_FULL_NAMES,
};
use crate::storage::services::system_settings::{McpGlobalScopeSettings, McpProjectScopeSettings};

pub async fn collect_all_mcp_tools(
    project_id: Option<&str>,
    include_workflow_tool: bool,
    active_plugin_ids: Option<&std::collections::HashSet<String>>,
) -> Result<Vec<McpTool>> {
    // 供 UI / 诊断列举工具：不做按需加载，保持完整清单。
    collect_all_mcp_tools_for_workspace(
        project_id,
        None,
        include_workflow_tool,
        active_plugin_ids,
        false,
        None,
    )
    .await
}

pub async fn collect_all_mcp_tools_for_workspace(
    project_id: Option<&str>,
    analysis_root: Option<&Path>,
    include_workflow_tool: bool,
    active_plugin_ids: Option<&std::collections::HashSet<String>>,
    defer_searchable_tools: bool,
    conversation_id: Option<&str>,
) -> Result<Vec<McpTool>> {
    let (mut tools, _) = collect_mcp_tools(
        project_id,
        include_workflow_tool,
        None,
        analysis_root,
        false,
        false,
        active_plugin_ids,
        defer_searchable_tools,
        conversation_id,
        false,
    )
    .await?;
    apply_semantic_routing(&mut tools);
    Ok(tools)
}

/// Only final request tools are allowed to contribute routing recommendations.
fn apply_semantic_routing(tools: &mut [McpTool]) {
    super::super::servers::lsp::prompt_context::append_tool_guidance(tools);
}

/// Apply request restrictions before fallback suppression and routing text.
/// `project_override`：子代理显式白名单，豁免项目级启停（仅保留全局黑名单）。
async fn collect_mcp_tools(
    project_id: Option<&str>,
    include_workflow_tool: bool,
    allowed_names: Option<&std::collections::HashSet<String>>,
    analysis_root: Option<&Path>,
    project_override: bool,
    explicit_child_comms: bool,
    active_plugin_ids: Option<&std::collections::HashSet<String>>,
    defer_searchable_tools: bool,
    conversation_id: Option<&str>,
    cache_only: bool,
) -> Result<(Vec<McpTool>, std::collections::HashSet<String>)> {
    let search_generation = super::super::servers::tool_search::generation();
    let project_override = project_override && allowed_names.is_some();
    let scope = load_project_scope(project_id).await?;
    let global_scope = load_global_scope().await?;

    // Determine whether the codebase search tool should be included.
    // It requires: (1) a project id, (2) codebase enabled in project scope,
    // and (3) at least one embedded chunk in the vector table.
    let codebase_available = is_codebase_available(project_id).await?;

    // Image generation tool is only exposed when at least one channel
    // (OpenAI / Gemini) is configured and enabled in Settings -> Image
    // generation; when both are unconfigured the tool disappears entirely.
    // The non-sensitive summary of the current default channel is also
    // loaded here (single blocking read) and injected into the tool
    // definition so the agent sees the real model/provider instead of
    // guessing from static text (issue #63).
    let imagegen_context =
        tokio::task::spawn_blocking(|| crate::mcp::servers::imagegen::default_channel_context())
            .await
            .map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("Failed to check image generation configuration: {error}"),
                )
            })??;
    let imagegen_configured = imagegen_context.is_some();

    // Configuration/authorization stays project-scoped while stack detection
    // and negotiated capability/health checks use the actual analysis worktree.
    // No server is started by discovery; failures keep static fallbacks.
    let lsp_exposure = super::super::servers::lsp::prompt_context::tool_exposure_for_workspace(
        project_id,
        analysis_root,
    )
    .await
    .unwrap_or_else(|error| {
        eprintln!("LSP discovery unavailable; retaining static fallbacks: {error}");
        Default::default()
    });
    let lsp_available_tools = lsp_exposure.tools;

    // 精简模式（全局开关）：启用后 LITE_MODE_DISABLED_SERVER_IDS 中的
    // 内置服务器（browser / app-control / terminal）整体排除在请求上下文
    // 之外，为上下文窗口较短的模型节约 token。用户在 MCP 面板手动重新
    // 启用任一服务器时会自动关闭该模式（见 set_mcp_project_server_enabled）。
    let lite_mode = with_database_path(|database_path| {
        crate::storage::services::system_settings::get_lite_mode(&database_path)
    })
    .await?;
    // 上下文回溯工具只服务于分层增量压缩：开关关闭时不进入请求上下文。
    let context_fold = with_database_path(|database_path| {
        crate::storage::services::system_settings::get_context_fold(&database_path)
    })
    .await?;

    let builtin_tools = get_builtin_tools();
    let known_builtin_server_ids = builtin_tools
        .iter()
        .map(|tool| tool.server_id.clone())
        .collect::<std::collections::HashSet<_>>();

    // Read effective searchable source configuration without connecting to servers.
    let mut search_servers = super::super::external::available_search_servers(
        project_id, scope.as_ref(),
    ).await?;
    // 延迟加载的内置服务器也参与工具搜索：身份键为内置公开服务器名
    // （内置名不会与外部公开名冲突），用于 prepare_session 的注入校验。
    let deferred_builtin_scope_ids = scope
        .as_ref()
        .map(|scope| {
            scope
                .deferred_server_ids
                .iter()
                .filter(|scope_server_id| {
                    scope_server_id.strip_prefix("builtin:").is_some_and(|server_id| {
                        server_id != "toolSearch" && known_builtin_server_ids.contains(server_id)
                    })
                })
                .cloned()
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for scope_server_id in &deferred_builtin_scope_ids {
        if let Some(server_id) = scope_server_id.strip_prefix("builtin:") {
            search_servers
                .entry(server_id.to_string())
                .or_insert((scope_server_id.clone(), String::new()));
        }
    }
    if defer_searchable_tools {
        if let Some(names) = allowed_names {
            search_servers.retain(|server, _| {
                let prefix = format!("{server}-");
                names.iter().any(|name| {
                    name.starts_with(&prefix)
                        && !global_scope.as_ref().is_some_and(|global| global.is_tool_disabled(name))
                        && scope.as_ref().is_none_or(|scope| scope.is_tool_enabled(name))
                })
            });
        }
    }
    let tool_search_available = !search_servers.is_empty();

    let visibility = BuiltinVisibility {
        allowed_names,
        project_override,
        include_workflow_tool,
        explicit_child_comms,
        lite_mode,
        codebase_available,
        imagegen_configured,
        context_fold,
        lsp_available_tools: &lsp_available_tools,
    };
    // 搜索命中可能来自上一轮：重新用当前绑定和项目开关约束缓存中的内置 ComfyUI 工具。
    let mut deferred_comfy_tools = std::collections::HashSet::new();
    let mut tools = builtin_tools
        .into_iter()
        .filter(|tool| {
            if tool.server_id == "toolSearch" {
                // 搜索能力只由有效启用的工具插件与延迟加载服务器派生；忽略遗留的人工启停记录。
                return tool_search_available
                    && (!defer_searchable_tools || conversation_id.is_some());
            }
            if defer_searchable_tools
                && scope.as_ref().is_some_and(|scope| {
                    scope.is_server_deferred(&builtin_scope_server_id(&tool.server_id))
                })
            {
                // 延迟加载：工具 schema 不进请求上下文，由 toolSearch 按需注入。
                if tool.server_id == "comfyui"
                    && (imagegen_configured || tool.full_name() != PROFILES_FULL_NAME)
                    && tool_is_enabled(tool, global_scope.as_ref(), scope.as_ref())
                {
                    deferred_comfy_tools.insert(tool.full_name());
                }
                return false;
            }
            builtin_tool_visible(tool, &visibility, global_scope.as_ref(), scope.as_ref())
        })
        .collect::<Vec<_>>();

    // A tool-less request must not revoke another concurrent request's state.

    // Inject the current default image channel summary (non-sensitive, no
    // API key) into the imagegen-generate description so the agent can see
    // the actual configured channel/provider/model/size/quality.
    if let Some(context) = imagegen_context {
        if let Some(tool) = tools.iter_mut().find(|tool| {
            tool.server_id == "imagegen"
                && tool.name == super::super::servers::imagegen::TOOL_GENERATE
        }) {
            tool.description = format!(
                "{}\n\nCurrent configuration:\n{}",
                tool.description, context
            );
        }
    }

    // Each tool lists only the languages/configurations supporting that operation.
    for tool in tools.iter_mut().filter(|tool| tool.server_id == "lsp") {
        if let Some(summary) = lsp_exposure.tool_summaries.get(&tool.full_name()) {
            tool.description
                .push_str(&format!("\n\nCurrent tool support:\n{summary}"));
        }
    }

    if let Some(skill_tool) = SkillsService::new().tool(project_id).await? {
        if allowed_names.is_none_or(|names| names.contains(&skill_tool.full_name()))
            && tool_visible(
                &skill_tool,
                global_scope.as_ref(),
                scope.as_ref(),
                project_override,
            )
        {
            tools.push(skill_tool);
        }
    }

    if defer_searchable_tools {
        if let Some(search_tool) = tools.iter_mut().find(|tool| {
            tool.server_id == "toolSearch" && tool.name == "discover"
        }) {
            super::super::servers::tool_search::validate_session(project_id, conversation_id, false).await?;
            let summary = super::super::servers::tool_search::searchable_summary(project_id, &search_servers).await?;
            search_tool.description.push_str(&format!("\n\nSearchable tool sources (name and description):\n{summary}"));
            let matched = super::super::servers::tool_search::prepare_session(
                project_id, conversation_id, &search_servers, allowed_names,
                scope.as_ref(), global_scope.as_ref(), search_generation,
            )?;
            tools.extend(matched.into_iter().filter(|tool| {
                tool.server_id != "comfyui" || deferred_comfy_tools.contains(&tool.full_name())
            }));
        }
    }

    let pending = match super::super::external::discover_tools(
        project_id, scope.as_ref(), allowed_names, project_override,
        active_plugin_ids, defer_searchable_tools, false, cache_only,
    ).await {
        Ok((external_tools, _, _, _, pending)) => {
            tools.extend(external_tools.into_iter()
                // 同名外部工具不能借用内置应用发现的默认放行规则。
                .filter(|tool| tool.full_name() != PROFILES_FULL_NAME
                    && tool_is_enabled(tool, global_scope.as_ref(), None)));
            pending.into_iter()
                .filter(|name| !global_scope.as_ref().is_some_and(|global| global.is_tool_disabled(name)))
                .collect()
        }
        Err(error) => {
            super::super::external::log_discovery_failure(project_id, "external", &error.to_string());
            if defer_searchable_tools { return Err(error); }
            eprintln!("Failed to discover external MCP tools: {error}");
            std::collections::HashSet::new()
        }
    };
    Ok((tools, pending))
}

/// 内置工具的可见性条件：请求收集与 toolSearch 索引共用。延迟工具也只在
/// 满足这些条件时才进入搜索范围，避免搜索命中不可用工具。
struct BuiltinVisibility<'a> {
    allowed_names: Option<&'a std::collections::HashSet<String>>,
    project_override: bool,
    include_workflow_tool: bool,
    explicit_child_comms: bool,
    lite_mode: bool,
    codebase_available: bool,
    imagegen_configured: bool,
    context_fold: bool,
    lsp_available_tools: &'a [String],
}

fn builtin_tool_visible(
    tool: &McpTool,
    visibility: &BuiltinVisibility,
    global_scope: Option<&McpGlobalScopeSettings>,
    scope: Option<&McpProjectScopeSettings>,
) -> bool {
    if visibility.allowed_names.is_some_and(|names| !names.contains(&tool.full_name())) {
        return false;
    }
    // 蜂群看板由请求作用域单独追加（swarm_tools_for_project），常规收集一律排除。
    if tool.server_id == "swarm" {
        return false;
    }
    // The WorkFlow graph tool is request-scoped: it only exists while the
    // current request is in WorkFlow Mode.
    if tool.server_id == "workflow" {
        return visibility.include_workflow_tool;
    }
    // 精简模式：LITE_MODE_DISABLED_SERVER_IDS 中的服务器整体禁用。
    if visibility.lite_mode && LITE_MODE_DISABLED_SERVER_IDS.contains(&tool.server_id.as_str()) {
        return false;
    }
    // Communication requires an explicit runtime token, even for '*'.
    // Configuration permission alone never grants per-run collaboration.
    if SUB_AGENT_COMMS_TOOL_FULL_NAMES.contains(&tool.full_name().as_str())
        && !visibility.explicit_child_comms
    {
        return false;
    }
    // Exclude codebase search tool unless the project has codebase enabled and
    // an existing index.
    if tool.server_id == "codebase" && !visibility.codebase_available {
        return false;
    }
    // Exclude image generation when no channel is configured.
    if !visibility.imagegen_configured
        && (tool.server_id == "imagegen" || tool.full_name() == PROFILES_FULL_NAME)
    {
        return false;
    }
    if tool.server_id == "context" && !visibility.context_fold {
        return false;
    }
    // LSP tools are off by default: excluded unless at least one enabled
    // language server supports the operation.
    if tool.server_id == "lsp"
        && !visibility.lsp_available_tools.contains(&tool.full_name())
    {
        return false;
    }
    tool_visible(tool, global_scope, scope, visibility.project_override)
}

/// 项目 scope 中是否配置了延迟加载的内置服务器（toolSearch 自身除外）。
pub(crate) fn has_deferred_builtin_servers(scope: Option<&McpProjectScopeSettings>) -> bool {
    scope.is_some_and(|scope| {
        scope.deferred_server_ids.iter().any(|scope_server_id| {
            scope_server_id
                .strip_prefix("builtin:")
                .is_some_and(|server_id| server_id != "toolSearch")
        })
    })
}

/// 延迟加载内置服务器的可搜索工具：与请求收集共用同一套可见性规则，
/// 供 toolSearch 建立索引。项目未配置延迟内置服务器时直接返回空。
pub async fn collect_deferred_builtin_tools(
    project_id: Option<&str>,
) -> Result<Vec<McpTool>> {
    let scope = load_project_scope(project_id).await?;
    let Some(scope) = scope else {
        return Ok(Vec::new());
    };
    if !has_deferred_builtin_servers(Some(&scope)) {
        return Ok(Vec::new());
    }
    let global_scope = load_global_scope().await?;
    let lite_mode = with_database_path(|database_path| {
        crate::storage::services::system_settings::get_lite_mode(&database_path)
    })
    .await?;
    let context_fold = with_database_path(|database_path| {
        crate::storage::services::system_settings::get_context_fold(&database_path)
    })
    .await?;
    let codebase_available = is_codebase_available(project_id).await?;
    let imagegen_configured =
        tokio::task::spawn_blocking(|| crate::mcp::servers::imagegen::default_channel_context())
            .await
            .map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("Failed to check image generation configuration: {error}"),
                )
            })??.is_some();
    let lsp_available_tools =
        super::super::servers::lsp::prompt_context::tool_exposure_for_workspace(project_id, None)
            .await
            .unwrap_or_else(|error| {
                eprintln!("LSP discovery unavailable; retaining static fallbacks: {error}");
                Default::default()
            })
            .tools;
    let visibility = BuiltinVisibility {
        allowed_names: None,
        project_override: false,
        include_workflow_tool: false,
        explicit_child_comms: false,
        lite_mode,
        codebase_available,
        imagegen_configured,
        context_fold,
        lsp_available_tools: &lsp_available_tools,
    };
    Ok(get_builtin_tools()
        .into_iter()
        .filter(|tool| {
            tool.server_id != "toolSearch"
                && scope.is_server_deferred(&builtin_scope_server_id(&tool.server_id))
                && builtin_tool_visible(tool, &visibility, global_scope.as_ref(), Some(&scope))
        })
        .collect())
}

/// 延迟内置工具的来源身份（scope id，如 `builtin:bash`）；非延迟工具返回 None。
/// 调用链用它要求「本轮请求注入过」才允许执行。
pub(crate) async fn deferred_builtin_identity(
    project_id: Option<&str>,
    tool_full_name: &str,
) -> Result<Option<String>> {
    let scope = load_project_scope(project_id).await?;
    let Some(scope) = scope else {
        return Ok(None);
    };
    let Some((server_id, _)) = split_tool_full_name(tool_full_name) else {
        return Ok(None);
    };
    if server_id == "toolSearch" {
        return Ok(None);
    }
    let is_known_tool = get_builtin_tools()
        .iter()
        .any(|tool| tool.server_id == server_id && tool.full_name() == tool_full_name);
    if !is_known_tool {
        return Ok(None);
    }
    let scope_server_id = builtin_scope_server_id(server_id);
    Ok(scope.is_server_deferred(&scope_server_id).then_some(scope_server_id))
}

/// Check whether the codebase search tool should be available for the
/// given project: the project must have codebase enabled AND have at
/// least one embedded chunk in its vector table.
pub(crate) async fn is_codebase_available(project_id: Option<&str>) -> Result<bool> {
    let Some(project_id) = project_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(false);
    };

    let project_id = project_id.to_string();
    let storage_info = crate::storage::initialize_app_storage()?;
    let database_path = PathBuf::from(storage_info.database_path);

    tokio::task::spawn_blocking(move || {
        let scope = crate::storage::services::system_settings::get_codebase_project_scope_settings(
            &database_path,
            &project_id,
        )?;
        if !scope.enabled.unwrap_or(false) {
            return Ok(false);
        }
        match crate::storage::services::codebase_index::get_index_stats(&database_path, &project_id)
        {
            Ok(stats) => Ok(stats.total_chunks > 0),
            Err(_) => Ok(false),
        }
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("Failed to check codebase availability: {error}"),
        )
    })?
}

pub async fn collect_allowed_mcp_tools_for_workspace(
    project_id: Option<&str>,
    analysis_root: Option<&Path>,
    tools_json: &str,
    allow_wildcard: bool,
    active_plugin_ids: Option<&std::collections::HashSet<String>>,
    conversation_id: Option<&str>,
) -> Result<Vec<McpTool>> {
    let (tools, unavailable) = collect_allowed_mcp_tools_with_report(
        project_id,
        analysis_root,
        tools_json,
        allow_wildcard,
        active_plugin_ids,
        conversation_id,
        false,
    )
    .await?;
    if !unavailable.is_empty() {
        eprintln!(
            "Sub-agent configured tools are unavailable (skipped): {}",
            unavailable
                .iter()
                .map(|item| format!("{} ({})", item.name, item.reason))
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    Ok(tools)
}

/// 子代理工具集解析，同时返回白名单中不可用的工具及原因。
/// 显式白名单豁免项目级启停（L3）；`["*"]` 仍按项目开关过滤。
pub(crate) async fn collect_allowed_mcp_tools_with_report(
    project_id: Option<&str>,
    analysis_root: Option<&Path>,
    tools_json: &str,
    allow_wildcard: bool,
    active_plugin_ids: Option<&std::collections::HashSet<String>>,
    conversation_id: Option<&str>,
    diagnostic_only: bool,
) -> Result<(Vec<McpTool>, Vec<SubAgentUnavailableTool>)> {
    let configured_names = parse_configured_tool_names(tools_json)?;
    let wildcard_enabled = configured_names.contains("*");
    if wildcard_enabled && !allow_wildcard {
        return Err(Error::new(
            Status::InvalidArg,
            "Only built-in sub-agents may enable the wildcard tool configuration".to_string(),
        ));
    }

    let (all_tools, pending_external) = collect_mcp_tools(
        project_id,
        false,
        if wildcard_enabled {
            None
        } else {
            Some(&configured_names)
        },
        analysis_root,
        !wildcard_enabled,
        configured_names.contains("sub-agents-sendMessage"),
        active_plugin_ids,
        true,
        conversation_id,
        diagnostic_only,
    )
    .await?;
    if wildcard_enabled {
        let mut result = all_tools;
        result.retain(|tool| !is_sub_agent_reserved_tool(&tool.full_name()));
        apply_semantic_routing(&mut result);
        return Ok((result, Vec::new()));
    }

    // 不可用工具跳过并结构化报因，保留可用工具，而不是整体失败（整体失败会让
    // provider 层把子代理请求静默降级为无工具）。
    let mut result = all_tools
        .into_iter()
        .filter(|tool| {
            let full_name = tool.full_name();
            configured_names.contains(&full_name) && !is_sub_agent_reserved_tool(&full_name)
        })
        .collect::<Vec<_>>();
    let available_names = result
        .iter()
        .map(McpTool::full_name)
        .collect::<std::collections::HashSet<_>>();
    let mut unavailable_names = configured_names
        .iter()
        .filter(|name| !available_names.contains(*name))
        .cloned()
        .collect::<Vec<_>>();
    // A cache miss does not prove that a configured external tool is unavailable.
    unavailable_names.retain(|name| !pending_external.contains(name));
    let search_server = super::super::servers::tool_search::SERVER_ID;
    let discover_name = format!("{}-{}", search_server, super::super::servers::tool_search::TOOL_DISCOVER);
    let list_name = format!("{}-{}", search_server, super::super::servers::tool_search::TOOL_SEARCH);
    if configured_names.contains(&discover_name) || (diagnostic_only && configured_names.contains(&list_name)) {
        // A configured searchable tool may be absent only because discovery is deferred.
        // Check ownership and switches without connecting or claiming that it exists.
        let scope = load_project_scope(project_id).await?;
        let global = load_global_scope().await?;
        let servers = super::super::external::available_search_servers(project_id, scope.as_ref()).await?;
        let pending = unavailable_names.iter().filter(|name| {
            split_tool_full_name(name).is_some_and(|(server, _)| servers.contains_key(server))
                && !global.as_ref().is_some_and(|global| global.is_tool_disabled(name))
                && scope.as_ref().is_none_or(|scope| scope.is_tool_enabled(name))
        }).cloned().collect::<std::collections::HashSet<_>>();
        let discover_enabled = !pending.is_empty()
            && configured_names.contains(&discover_name)
            && tool_name_is_enabled(&discover_name, search_server, global.as_ref(), scope.as_ref())
            && (diagnostic_only || available_names.contains(&discover_name));
        let list_enabled = diagnostic_only && !pending.is_empty()
            && configured_names.contains(&list_name)
            && tool_name_is_enabled(&list_name, search_server, global.as_ref(), scope.as_ref());
        unavailable_names.retain(|name| {
            !(discover_enabled && (name == &discover_name || pending.contains(name))
                || list_enabled && name == &list_name)
        });
    }
    unavailable_names.sort();
    let unavailable = if unavailable_names.is_empty() {
        Vec::new()
    } else {
        diagnose_unavailable_tools(project_id, unavailable_names).await
    };

    // No implicit communication tools: runtime whitelist is authoritative.
    apply_semantic_routing(&mut result);
    Ok((result, unavailable))
}

/// 为不可用工具归因。只读诊断：任一查询失败按保守原因返回，不影响请求。
async fn diagnose_unavailable_tools(
    project_id: Option<&str>,
    names: Vec<String>,
) -> Vec<SubAgentUnavailableTool> {
    let global_scope = load_global_scope().await.ok().flatten();
    let lite_mode = with_database_path(|database_path| {
        crate::storage::services::system_settings::get_lite_mode(&database_path)
    })
    .await
    .unwrap_or(false);
    let builtin_names = get_builtin_tools()
        .iter()
        .map(McpTool::full_name)
        .collect::<std::collections::HashSet<_>>();
    let needs_external = names.iter().any(|name| {
        !builtin_names.contains(name)
            && !name.starts_with("skills-")
            && !is_sub_agent_reserved_tool(name)
    });
    let external_servers = if needs_external {
        super::super::external::discover_project_servers(project_id)
            .await
            .unwrap_or_default()
    } else {
        Vec::new()
    };

    names
        .into_iter()
        .map(|name| {
            let reason = if is_sub_agent_reserved_tool(&name) {
                "reserved"
            } else if is_globally_disabled(&name, global_scope.as_ref()) {
                "global_disabled"
            } else if builtin_names.contains(&name) {
                let server_id = split_tool_full_name(&name)
                    .map(|(server_id, _)| server_id)
                    .unwrap_or_default();
                if lite_mode && LITE_MODE_DISABLED_SERVER_IDS.contains(&server_id) {
                    "lite_mode"
                } else {
                    "not_ready"
                }
            } else if name.starts_with("skills-") {
                "not_ready"
            } else {
                match external_servers
                    .iter()
                    .find(|server| name.starts_with(&format!("{}-", server.public_name)))
                {
                    None => "not_found",
                    Some(server) if !server.global_enabled => "global_disabled",
                    Some(server) if !server.enabled => "server_disabled",
                    Some(_) => "server_unavailable",
                }
            };
            SubAgentUnavailableTool {
                name,
                reason: reason.to_string(),
            }
        })
        .collect()
}

/// 诊断子代理白名单（不发起模型请求），供渲染端激活时回传主控。
pub async fn diagnose_sub_agent_tools(
    project_id: Option<String>,
    tools_json: String,
) -> Result<Vec<SubAgentUnavailableTool>> {
    let project_id = project_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let (_, unavailable) = collect_allowed_mcp_tools_with_report(
        project_id.as_deref(), None, &tools_json, true, None, None, true,
    )
    .await?;
    Ok(unavailable)
}

/// Parse a JSON array of tool full names into a trimmed, non-empty set.
fn parse_configured_tool_names(tools_json: &str) -> Result<std::collections::HashSet<String>> {
    let names = serde_json::from_str::<Vec<String>>(tools_json).map_err(|error| {
        Error::new(
            Status::InvalidArg,
            format!("Allowed tools configuration must be a JSON string array: {error}"),
        )
    })?;
    Ok(names
        .into_iter()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .collect())
}

/// Resolve a request-scoped tool whitelist without sub-agent semantics.
///
/// Used by stateless side channels (the desktop pet chat) that run with
/// `skip_context`: they still need real tools (web search, file search, file
/// read) but must never receive the full main-conversation tool set, the
/// teammate communication tools, or the main-session sub-agent management
/// tools. Tools that are disabled for the project or unavailable are silently
/// skipped so one missing tool never disables the whole set.
pub async fn collect_restricted_mcp_tools_for_workspace(
    project_id: Option<&str>,
    analysis_root: Option<&Path>,
    tools_json: &str,
    active_plugin_ids: Option<&std::collections::HashSet<String>>,
    conversation_id: Option<&str>,
) -> Result<Vec<McpTool>> {
    let configured_names = parse_configured_tool_names(tools_json)?;
    if configured_names.is_empty() {
        return Ok(Vec::new());
    }
    let (all_tools, _) = collect_mcp_tools(
        project_id,
        false,
        Some(&configured_names),
        analysis_root,
        false,
        false,
        active_plugin_ids,
        true,
        conversation_id,
        false,
    )
    .await?;
    let mut result = all_tools
        .into_iter()
        .filter(|tool| {
            configured_names.contains(&tool.full_name())
                // 子代理管理工具属于主会话职权，受限请求一律排除。
                && !SUB_AGENT_MAIN_TOOL_FULL_NAMES.contains(&tool.full_name().as_str())
        })
        .collect::<Vec<_>>();
    apply_semantic_routing(&mut result);
    Ok(result)
}

/// Built-in server ids that are disabled by default and must be explicitly
/// enabled per project. This keeps their tools out of the model context
/// (saving tokens) until the user opts in.
const DEFAULT_DISABLED_SERVER_IDS: &[&str] = &[
    "terminal",
    "lsp",
    "computer-use",
    "browser",
    "html",
    "decision",
    // 仅日常应用发现例外；运维面仍需在 MCP 面板按项目开启。
    "comfyui",
];

/// 日常发现继承生图权限，但不要求打开运维面。显式禁用工具或服务器仍优先。
/// 子代理显式白名单照常豁免项目开关，不能豁免任何全局黑名单。
fn profiles_allowed(
    global: Option<&McpGlobalScopeSettings>,
    scope: Option<&McpProjectScopeSettings>,
) -> bool {
    !is_globally_disabled(PROFILES_FULL_NAME, global)
        && !is_globally_disabled("imagegen-generate", global)
        && scope.is_none_or(|s| {
            !s.disabled_server_ids.contains("builtin:comfyui")
                && s.is_tool_enabled(PROFILES_FULL_NAME)
                && s.is_server_enabled("builtin:imagegen")
                && s.is_tool_enabled("imagegen-generate")
        })
}

fn server_opted_in(scope: &McpProjectScopeSettings, server_id: &str) -> bool {
    let id = builtin_scope_server_id(server_id);
    scope.is_server_enabled(&id)
        && (server_id != "comfyui" || scope.enabled_server_ids.contains(&id))
}

/// 按「完整工具名 + server_id」判定工具级开关（`tool_is_enabled` 的按名版本）：
/// 系统提示词注入复用同一逻辑，保证「注入的工具 = 实际可见的工具」
/// （2026-09-25 一致性修复——此前 LSP 章节/清单只看域级与能力级开关，用户
/// 单独禁用某个 lsp-* 时仍会被注入，诱导模型调用不可见的工具）。
pub(crate) fn tool_name_is_enabled(
    full_name: &str,
    server_id: &str,
    global_scope: Option<&McpGlobalScopeSettings>,
    scope: Option<&McpProjectScopeSettings>,
) -> bool {
    if server_id == "comfyui" && full_name == PROFILES_FULL_NAME {
        return profiles_allowed(global_scope, scope);
    }
    // The global blacklist has the highest priority: a tool disabled
    // globally stays disabled regardless of project scope.
    if global_scope.is_some_and(|global| global.is_tool_disabled(full_name)) {
        return false;
    }
    // Default-disabled servers are excluded when there is no project
    // scope (no project context = user hasn't opted in).
    if DEFAULT_DISABLED_SERVER_IDS.contains(&server_id) {
        return scope.is_some_and(|s| server_opted_in(s, server_id) && s.is_tool_enabled(full_name));
    }

    let Some(scope) = scope else {
        // 无项目上下文：默认关闭的工具不暴露
        return !crate::storage::services::system_settings::is_default_disabled_tool(full_name);
    };

    scope.is_server_enabled(&builtin_scope_server_id(server_id)) && scope.is_tool_enabled(full_name)
}

fn tool_is_enabled(
    tool: &McpTool,
    global_scope: Option<&McpGlobalScopeSettings>,
    scope: Option<&McpProjectScopeSettings>,
) -> bool {
    tool_name_is_enabled(&tool.full_name(), &tool.server_id, global_scope, scope)
}

fn is_globally_disabled(full_name: &str, global_scope: Option<&McpGlobalScopeSettings>) -> bool {
    global_scope.is_some_and(|global| global.is_tool_disabled(full_name))
}

/// 子代理显式白名单（project_override）只受全局黑名单约束，跳过项目级与默认关闭开关。
fn tool_visible(
    tool: &McpTool,
    global_scope: Option<&McpGlobalScopeSettings>,
    scope: Option<&McpProjectScopeSettings>,
    project_override: bool,
) -> bool {
    if project_override {
        if tool.full_name() == PROFILES_FULL_NAME {
            return profiles_allowed(global_scope, None);
        }
        return !is_globally_disabled(&tool.full_name(), global_scope);
    }
    tool_is_enabled(tool, global_scope, scope)
}

fn explicitly_allows_tool(allowed_tools: Option<&[String]>, name: &str) -> bool {
    allowed_tools.is_some_and(|tools| tools.iter().any(|tool| tool == name))
}

/// Call-time LSP visibility. Use the caller's existing allowed-tools snapshot
/// and intersect it with current exposure/scope (configuration can change after
/// the model request). Failure omits advisory text without blocking grep.
pub(crate) async fn visible_lsp_tool_names(
    project_id: Option<&str>,
    allowed_tools: Option<&[String]>,
    analysis_root: Option<&Path>,
) -> Vec<String> {
    let Ok(exposure) = super::super::servers::lsp::prompt_context::tool_exposure_for_workspace(
        project_id,
        analysis_root,
    )
    .await
    else {
        return Vec::new();
    };
    let Ok(global_scope) = load_global_scope().await else {
        return Vec::new();
    };
    let Ok(scope) = load_project_scope(project_id).await else {
        return Vec::new();
    };
    get_builtin_tools()
        .iter()
        .filter(|tool| {
            let full_name = tool.full_name();
            tool.server_id == "lsp"
                && exposure.tools.contains(&full_name)
                && request_allows_tool(allowed_tools, &full_name)
                && tool_visible(
                    tool,
                    global_scope.as_ref(),
                    scope.as_ref(),
                    explicitly_allows_tool(allowed_tools, &full_name),
                )
        })
        .map(McpTool::full_name)
        .collect()
}

pub(super) fn request_allows_tool(allowed_tools: Option<&[String]>, name: &str) -> bool {
    allowed_tools.is_none_or(|tools| tools.iter().any(|tool| tool == "*" || tool == name))
}

pub fn builtin_scope_server_id(server_id: &str) -> String {
    format!("builtin:{server_id}")
}

pub fn server_id_from_tool_name(tool_name: &str) -> Option<&str> {
    split_tool_full_name(tool_name).map(|(server_id, _)| server_id)
}

pub fn builtin_server_name(server_id: &str) -> &str {
    match server_id {
        "filesystem" => "Filesystem",
        "bash" => "Terminal",
        "todo" => "TODO",
        "grep" => "Search",
        "websearch" => "Web search",
        "browser" => "Browser",
        "user-interaction" => "User interaction",
        "app-control" => "App Control",
        "sub-agents" => "Sub-agents",
        "codebase" => "Codebase",
        "computer-use" => "Computer Use",
        "terminal" => "Terminal Control",
        "config" => "Config",
        "imagegen" => "Image Generation",
        "lsp" => "LSP",
        "memory" => "Project Memory",
        "workflow" => "WorkFlow",
        "html" => "HTML Renderer",
        "decision" => "Decision Model",
        "toolSearch" => "ToolSearch",
        "comfyui" => "ComfyUI",
        "context" => "Context Recall",
        "swarm" => "Swarm",
        _ => server_id,
    }
}

/// `project_override`：子代理显式白名单中的工具，跳过项目级与默认关闭开关，
/// 精简模式与全局黑名单仍然生效。
pub async fn ensure_project_tool_enabled(
    project_id: Option<&str>,
    tool_name: &str,
    project_override: bool,
) -> Result<()> {
    // 精简模式执行层（与 collect 阶段排除保持一致）：Lite Mode 禁用的
    // browser / app-control / terminal 工具即使出现在陈旧工具列表中也
    // 拒绝执行。
    {
        let lite_mode = with_database_path(|database_path| {
            crate::storage::services::system_settings::get_lite_mode(&database_path)
        })
        .await?;
        if lite_mode {
            let Some(server_id) = server_id_from_tool_name(tool_name) else {
                return Err(Error::new(
                    Status::InvalidArg,
                    format!("Invalid MCP tool name: {tool_name}"),
                ));
            };
            if LITE_MODE_DISABLED_SERVER_IDS.contains(&server_id) {
                return Err(Error::new(
                    Status::GenericFailure,
                    format!("MCP server \"{server_id}\" is disabled by Lite mode: {tool_name}"),
                ));
            }
        }
    }
    let global_scope = load_global_scope().await?;
    if global_scope
        .as_ref()
        .is_some_and(|scope| scope.disabled_tool_names.contains(tool_name))
    {
        return Err(Error::new(
            Status::GenericFailure,
            format!("MCP tool is disabled globally: {tool_name}"),
        ));
    }
    let Some(server_id) = server_id_from_tool_name(tool_name) else {
        return Err(Error::new(
            Status::InvalidArg,
            format!("Invalid MCP tool name: {tool_name}"),
        ));
    };
    // 全局服务器总闸。
    if global_scope
        .as_ref()
        .is_some_and(|scope| scope.is_server_disabled(&builtin_scope_server_id(server_id)))
    {
        return Err(Error::new(
            Status::GenericFailure,
            format!("MCP server is disabled globally: builtin:{server_id}"),
        ));
    }
    // 必须在绘画台只读豁免之前核对日常应用权限；执行器再读取当前绑定。
    if tool_name == PROFILES_FULL_NAME {
        let scope = if project_override { None } else { load_project_scope(project_id).await? };
        if !profiles_allowed(global_scope.as_ref(), scope.as_ref()) {
            return Err(Error::from_reason("ComfyUI app discovery or image generation is disabled"));
        }
        return Ok(());
    }
    if project_override {
        return Ok(());
    }
    let scope = load_project_scope(project_id).await?;
    // 默认关闭的内置服务器（terminal/lsp/computer-use/browser/html）：必须在项目 scope
    // 中显式启用才可调用。无项目 scope（无项目上下文）= 用户从未启用，直接
    // 拒绝——与 collect 阶段 tool_is_enabled 的无 scope 判定保持一致，防止
    // 绕过工具列表的调用仍被执行。
    if DEFAULT_DISABLED_SERVER_IDS.contains(&server_id) {
        // ComfyUI 的只读观测工具同时被 app 自身消费（绘画台的实时契约、设置页
        // 预览）：这些调用没有项目上下文，也不该要求用户为一个「给模型用的排障
        // 工具面」去 MCP 面板按项目启用。只读集合不写队列、不执行工作流，且
        // collect 阶段仍不把它们注入模型上下文（模型看不到）。执行类
        // `comfyui-queue` 继续要求项目显式启用。
        if server_id == "comfyui" && READONLY_TOOL_NAMES.contains(&tool_name) {
            return Ok(());
        }
        let Some(scope) = scope else {
            return Err(Error::new(
                Status::GenericFailure,
                format!(
                    "MCP server \"{server_id}\" is disabled by default and requires explicit per-project enablement: {tool_name}"
                ),
            ));
        };
        if !server_opted_in(&scope, server_id) {
            return Err(Error::new(
                Status::GenericFailure,
                format!("MCP server is disabled for the current project: builtin:{server_id}"),
            ));
        }
        if !scope.is_tool_enabled(tool_name) {
            return Err(Error::new(
                Status::GenericFailure,
                format!("MCP tool is disabled for the current project: {tool_name}"),
            ));
        }
        return Ok(());
    }
    let Some(scope) = scope else {
        if crate::storage::services::system_settings::is_default_disabled_tool(tool_name) {
            return Err(Error::new(
                Status::GenericFailure,
                format!(
                    "MCP tool is disabled by default and requires explicit per-project enablement: {tool_name}"
                ),
            ));
        }
        return Ok(());
    };
    let (server_scope_id, project_owned) = if server_id == "skills"
        || get_builtin_servers_with_tools()
            .iter()
            .any(|(builtin_server_id, _)| builtin_server_id == server_id)
    {
        (builtin_scope_server_id(server_id), false)
    } else {
        let resolved_server =
            super::super::external::resolve_project_scope_server(project_id, tool_name)
                .await?
                .ok_or_else(|| {
                    Error::new(
                        Status::GenericFailure,
                        format!("MCP tool is no longer available: {tool_name}"),
                    )
                })?;
        (
            resolved_server.scope_server_id,
            resolved_server.project_owned,
        )
    };

    if !project_owned && !scope.is_server_enabled(&server_scope_id) {
        return Err(Error::new(
            Status::GenericFailure,
            format!("MCP server is disabled for the current project: {server_scope_id}"),
        ));
    }
    if !scope.is_tool_enabled(tool_name) {
        return Err(Error::new(
            Status::GenericFailure,
            format!("MCP tool is disabled for the current project: {tool_name}"),
        ));
    }

    Ok(())
}

pub async fn load_project_scope(
    project_id: Option<&str>,
) -> Result<Option<McpProjectScopeSettings>> {
    let Some(project_id) = project_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let project_id = project_id.to_string();
    with_database_path(move |database_path| {
        crate::storage::services::system_settings::get_mcp_project_scope_settings(
            &database_path,
            &project_id,
        )
        .map(Some)
    })
    .await
}

/// 加载全局 MCP 工具级 scope（无记录时 storage 层返回默认空黑名单）。
pub async fn load_global_scope() -> Result<Option<McpGlobalScopeSettings>> {
    with_database_path(move |database_path| {
        crate::storage::services::system_settings::get_mcp_global_scope_settings(&database_path)
            .map(Some)
    })
    .await
}

pub async fn with_database_path<T, F>(operation: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(PathBuf) -> Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let storage_info = crate::storage::initialize_app_storage()?;
        operation(PathBuf::from(storage_info.database_path))
    })
    .await
    .map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("Failed to access project MCP scope storage: {error}"),
        )
    })?
}

#[cfg(test)]
mod comfy_discovery_tests {
    use super::*;

    #[test]
    fn only_profiles_are_visible_without_operational_opt_in() {
        let mut scope = McpProjectScopeSettings::default();
        for project in [None, Some(&scope)] {
            assert!(tool_name_is_enabled(PROFILES_FULL_NAME, "comfyui", None, project));
            for name in ["describe", "workflows", "queue", "models", "history", "status", "nodes", "validate"] {
                assert!(!tool_name_is_enabled(&format!("comfyui-{name}"), "comfyui", None, project));
            }
        }
        scope.enabled_server_ids.insert("builtin:comfyui".into());
        assert!(tool_name_is_enabled("comfyui-queue", "comfyui", None, Some(&scope)));
        scope.disabled_tool_names.insert("comfyui-queue".into());
        assert!(!tool_name_is_enabled("comfyui-queue", "comfyui", None, Some(&scope)));
    }

    #[test]
    fn discovery_checks_server_and_tool_denials_in_both_scopes() {
        for name in ["builtin:imagegen", "builtin:comfyui", PROFILES_FULL_NAME, "imagegen-generate"] {
            let mut global = McpGlobalScopeSettings::default();
            let mut project = McpProjectScopeSettings::default();
            if name.starts_with("builtin:") {
                global.disabled_server_ids.insert(name.into());
                project.disabled_server_ids.insert(name.into());
            } else {
                global.disabled_tool_names.insert(name.into());
                project.disabled_tool_names.insert(name.into());
            }
            assert!(!profiles_allowed(Some(&global), None), "{name}");
            assert!(!profiles_allowed(None, Some(&project)), "{name}");
        }
    }

    #[test]
    fn child_needs_its_own_profile_grant_and_cannot_override_global_denials() {
        let tool = McpTool {
            server_id: "comfyui".into(), name: "profiles".into(),
            description: String::new(), input_schema: serde_json::json!({}),
        };
        let names = std::collections::HashSet::from(["imagegen-generate".to_owned()]);
        let granted = std::collections::HashSet::from([PROFILES_FULL_NAME.to_owned()]);
        let mut visibility = BuiltinVisibility {
            allowed_names: Some(&names), project_override: true,
            include_workflow_tool: false, explicit_child_comms: false, lite_mode: false,
            codebase_available: false, imagegen_configured: true, context_fold: false,
            lsp_available_tools: &[],
        };
        assert!(!builtin_tool_visible(&tool, &visibility, None, None));
        visibility.allowed_names = Some(&granted);
        visibility.imagegen_configured = false;
        assert!(!builtin_tool_visible(&tool, &visibility, None, None));
        visibility.imagegen_configured = true;
        assert!(builtin_tool_visible(&tool, &visibility, None, None));
        let mut global = McpGlobalScopeSettings::default();
        global.disabled_server_ids.insert("builtin:imagegen".into());
        assert!(!builtin_tool_visible(&tool, &visibility, Some(&global), None));
    }
}
