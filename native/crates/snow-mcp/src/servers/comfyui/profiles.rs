//! 日常生图只发现已绑定的应用；不复用运维面允许自由指定工作流的参数。

use napi::{Error, Result};
use serde_json::{json, Value};

use super::{describe_contract::describe_contract_for_server, ComfyServer, ComfyUiClient, McpTool};

pub(super) const NAME: &str = "profiles";

pub(super) fn definition(servers: &[ComfyServer]) -> Option<McpTool> {
    routes(servers).next()?;
    Some(super::tool(
        NAME,
        "List enabled, bound ComfyUI generation apps (no arguments), or pass a listed model route to read its input contract. Use server as provider and model as the route for imagegen-generate. Read-only; no workflow names, paths or JSON accepted.",
        json!({
            "type": "object",
            "properties": {
                "server": {"type":"string", "description":"Channel ID from the list; omit to search all enabled channels."},
                "model": {"type":"string", "description":"Exact model route from the list; omit to list apps."}
            },
            "additionalProperties": false
        }),
    ))
}

struct Route<'a> {
    server: &'a ComfyServer,
    model: &'a str,
    profile_id: Option<&'a str>,
    task: Option<&'a Value>,
}

impl Route<'_> {
    fn summary(&self) -> Value {
        let profile = self.task.and_then(|task| task.get("profile"));
        json!({
            "server": self.server.id,
            "model": self.model,
            "profileId": self.profile_id,
            "label": profile.and_then(|p| p.get("label")).and_then(Value::as_str),
            "revision": profile.and_then(|p| p.get("revision")).and_then(Value::as_u64),
            "operation": self.task.and_then(|t| t.get("operation")).and_then(Value::as_str),
        })
    }
}

/// 与工作台使用相同的本机范围。缺渠道 ID 时运维面会用 URL 代替，不能
/// 将端点地址作为生图渠道 ID 返回给 Agent。
fn local_channel(server: &ComfyServer) -> bool {
    server.enabled
        && !server.id.is_empty()
        && !server.id.eq_ignore_ascii_case("auto")
        && server.id != server.base_url
        && crate::comfyui::client::is_loopback_endpoint(&server.base_url)
}

// 旧数据可能把内联图或文件路径直接写进 model；不将其当成公开路由。
fn public_route(model: &str) -> bool {
    !model.is_empty() && !model.starts_with(['{', '[']) && !model.contains(['/', '\\'])
}

/// 只有没有子项时才合成旧版单模型。绝不以路由名猜测工作流。
fn routes(servers: &[ComfyServer]) -> impl Iterator<Item = Route<'_>> {
    servers.iter().filter(|s| local_channel(s)).flat_map(|server| {
        let channel_bound = !server.workflow.trim().is_empty();
        let legacy = (server.models.is_empty() && channel_bound && !server.primary_model.is_empty())
            .then_some(Route {
                server,
                model: &server.primary_model,
                profile_id: None,
                task: None,
            });
        server.models.iter()
            .filter(move |entry| entry.enabled && (channel_bound || !entry.workflow.trim().is_empty()))
            .map(move |entry| Route {
                server,
                model: &entry.model,
                profile_id: (!entry.id.is_empty()).then_some(entry.id.as_str()),
                task: entry.task_contract.as_ref(),
            })
            .chain(legacy)
            .filter(|route| public_route(route.model))
    })
}

fn selector<'a>(args: &'a Value, key: &str) -> Result<Option<&'a str>> {
    args.get(key).map(|value| {
        value.as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| {
            Error::from_reason(format!("`{key}` must be a non-empty string when supplied"))
        })
    }).transpose()
}

enum Query<'a> {
    List(Vec<Value>),
    Describe(Route<'a>),
}

fn query<'a>(servers: &'a [ComfyServer], args: &Value) -> Result<Query<'a>> {
    if !args.as_object().is_some_and(|obj| obj.keys().all(|k| matches!(k.as_str(), "server" | "model"))) {
        return Err(Error::from_reason("comfyui-profiles accepts only `server` and `model`"));
    }
    let server = selector(args, "server")?;
    let model = selector(args, "model")?;
    let mut matches = routes(servers).filter(|route| {
        server.is_none_or(|id| route.server.id.eq_ignore_ascii_case(id))
            && model.is_none_or(|key| route.model.eq_ignore_ascii_case(key))
    });
    let first = matches.next().ok_or_else(|| {
        Error::from_reason("No matching enabled, bound ComfyUI app. Check Image generation settings or list apps with comfyui-profiles({}).")
    })?;
    if model.is_none() {
        let profiles = std::iter::once(first).chain(matches).map(|r| r.summary()).collect();
        return Ok(Query::List(profiles));
    }
    // describe 按 model 取首项；若同名未绑定项排在前面，绝不能借它回退到文件名。
    let duplicate = first.server.models.iter()
        .filter(|entry| entry.enabled && entry.model.eq_ignore_ascii_case(first.model))
        .nth(1).is_some();
    if duplicate || matches.next().is_some() {
        return Err(Error::from_reason(
            "Ambiguous ComfyUI model route. Specify `server` and ensure routes are unique within the channel.",
        ));
    }
    Ok(Query::Describe(first))
}

pub(super) async fn execute(servers: &[ComfyServer], args: &Value) -> Result<Value> {
    let route = match query(servers, args)? {
        Query::List(profiles) => return Ok(json!({"profiles": profiles})),
        Query::Describe(route) => route,
    };
    // 只从配置重建参数。底层错误可能含画布清单、内联图或本地路径，不透传。
    let client = ComfyUiClient::new(&route.server.base_url, Some(120))
        .await
        .map_err(|_| Error::from_reason("Check the configured ComfyUI channel address."))?;
    let bound_args = json!({"model": route.model});
    let described = describe_contract_for_server(&client, route.server, &bound_args)
        .await
        .map_err(|_| {
            Error::from_reason("Cannot read this app's contract. Check its binding and ComfyUI availability in Image generation settings.")
        })?;
    Ok(description(&route, described))
}

fn description(route: &Route<'_>, mut described: Value) -> Value {
    let mut result = route.summary();
    for key in ["contract", "workflowHash", "executionHash", "profileRevision", "profileStale"] {
        if let Some(value) = described.get_mut(key) {
            result[key] = value.take();
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::servers::comfyui::{parse_comfy_server, PROFILES_FULL_NAME};

    fn local() -> ComfyServer {
        parse_comfy_server(&json!({
            "provider":"comfyui", "id":"local", "model":"disabled",
            "models":[
                {"model":"disabled", "enabled":false, "workflow":"private.json"},
                {"model":"unbound", "workflow":" "},
                {"id":"stable", "model":"edit", "workflow":"{\"private\":true}",
                 "taskContract":{"operation":"edit", "profile":{
                     "label":"修图", "revision":2, "ui":{"private":true}
                 }}}
            ]
        })).unwrap()
    }

    #[test]
    fn discovery_requires_an_enabled_local_binding() {
        assert!(definition(&[]).is_none());
        assert!(parse_comfy_server(&json!({"provider":"openai"})).is_none());
        let mut server = local();
        for url in ["http://localhost:8188", "https://[::1]:8188", "http://127.0.0.1"] {
            server.base_url = url.into();
            assert!(definition(std::slice::from_ref(&server)).is_some());
        }
        server.base_url = "http://localhost.invalid:8188".into();
        assert!(definition(&[server]).is_none());
        for model in [r"C:\private\wf.json", "../wf.json", "{\"private\":true}"] {
            let mut invalid = local();
            invalid.models[2].model = model.into();
            assert!(definition(&[invalid]).is_none());
        }
        let mut server = local();
        server.enabled = false;
        assert!(definition(std::slice::from_ref(&server)).is_none());
        server.enabled = true;
        server.models[2].enabled = false;
        assert!(definition(std::slice::from_ref(&server)).is_none());
        server.models[1].enabled = false;
        server.workflow = "channel.json".into();
        assert!(definition(&[server]).is_none(), "must not revive disabled children");
    }

    #[test]
    fn schema_and_runtime_only_accept_listed_routes() {
        let servers = [local()];
        let tool = definition(&servers).unwrap();
        assert_eq!(tool.full_name(), PROFILES_FULL_NAME);
        let schema = tool.input_schema;
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(schema["properties"].as_object().unwrap().len(), 2);
        for key in ["oneOf", "allOf", "anyOf", "required"] {
            assert!(schema.get(key).is_none());
        }
        for args in [
            json!(null), json!({"model":null}), json!({"server":" "}),
            json!({"model":"disabled"}), json!({"model":"unbound"}),
            json!({"model":"stable"}), json!({"model":"../private.json"}),
            json!({"model":"edit", "workflow":"{}"}), json!({"action":"queue"}),
            json!({"server":"http://127.0.0.1:8188"}),
        ] {
            assert!(query(&servers, &args).is_err(), "{args}");
        }
        let Query::List(rows) = query(&servers, &json!({})).unwrap() else { panic!() };
        assert_eq!(rows, vec![json!({
            "server":"local", "model":"edit", "profileId":"stable",
            "label":"修图", "operation":"edit", "revision":2
        })]);
    }

    #[test]
    fn describe_resolves_exact_route_and_omits_operational_metadata() {
        let legacy = parse_comfy_server(&json!({
            "provider":"comfyui", "id":"other", "model":"edit", "workflow":"legacy.json"
        })).unwrap();
        let servers = [legacy, local()];
        assert!(query(&servers, &json!({"model":"edit"})).is_err());
        assert!(query(&servers, &json!({"server":"other", "model":"legacy.json"})).is_err());
        let Query::List(rows) = query(&servers, &json!({"server":"other"})).unwrap() else { panic!() };
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["model"], "edit");
        let args = json!({"server":"LOCAL", "model":"Edit"});
        let Query::Describe(route) = query(&servers, &args).unwrap() else { panic!() };
        let payload = description(&route, json!({
            "source":"private/path", "workflow":"private.json", "contract":{"inputs":[]},
            "workflowHash":"digest", "profileRevision":2, "profileStale":true
        }));
        assert_eq!(payload["model"], "edit");
        assert_eq!(payload["profileId"], "stable");
        assert_eq!(payload["profileStale"], true);
        assert_eq!(payload["workflowHash"], "digest");
        assert!(payload["contract"]["inputs"].is_array());
        assert!(!payload.to_string().contains("private"));
        let mut duplicate = local();
        duplicate.models[1].model = "EDIT".into();
        assert!(query(&[duplicate], &args).is_err());
    }
}
