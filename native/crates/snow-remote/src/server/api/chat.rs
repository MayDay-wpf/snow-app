//! 会话、消息与发送接口。

use axum::body::Body;
use axum::http::{HeaderMap, Response, StatusCode};
use serde_json::{json, Value};
use url::Url;

use super::super::limits::{MAX_CONVERSATION_TITLE_UTF16_UNITS, MAX_SEND_ATTACHMENTS};
use super::super::request::{
    is_bounded_string, query_param, read_json_body, require_json, string_array_field,
};
use super::super::response::json_response;
use super::super::{
    completed_send_result, send_tracker, store_completed_send, ApiError, ServerContext,
};
use super::attachments::api_error_from_attach;
use super::{bridge_call, ensure_current_pairing};
use crate::remote_control::attachments::{self, RemoteAttachmentContext};

pub(super) async fn state(
    context: &ServerContext,
    generation: u64,
) -> Result<Response<Body>, ApiError> {
    ensure_current_pairing(context, generation)?;
    let value = bridge_call("getState", json!([])).await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

pub(super) async fn messages(
    context: &ServerContext,
    url: &Url,
    generation: u64,
) -> Result<Response<Body>, ApiError> {
    ensure_current_pairing(context, generation)?;
    let conversation_id = query_param(url, "conversationId").unwrap_or_default();
    let before_message_id = query_param(url, "beforeMessageId").unwrap_or_default();
    let limit = match query_param(url, "limit") {
        None => Some(20i64),
        Some(raw) => raw.parse::<i64>().ok(),
    };
    let Some(limit) = limit else {
        return Err(ApiError::bad_request("消息分页参数无效"));
    };
    if !is_bounded_string(&conversation_id, false)
        || !is_bounded_string(&before_message_id, true)
        || !(1..=50).contains(&limit)
    {
        return Err(ApiError::bad_request("消息分页参数无效"));
    }
    let value = bridge_call(
        "getMessages",
        json!([conversation_id, before_message_id, limit]),
    )
    .await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

pub(super) async fn conversations(
    context: &ServerContext,
    url: &Url,
    generation: u64,
) -> Result<Response<Body>, ApiError> {
    ensure_current_pairing(context, generation)?;
    let directory_id = query_param(url, "directoryId").unwrap_or_default();
    let offset = match query_param(url, "offset") {
        None => Some(0i64),
        Some(raw) => raw.parse::<i64>().ok(),
    };
    let limit = match query_param(url, "limit") {
        None => Some(20i64),
        Some(raw) => raw.parse::<i64>().ok(),
    };
    let (Some(offset), Some(limit)) = (offset, limit) else {
        return Err(ApiError::bad_request("会话分页参数无效"));
    };
    if !is_bounded_string(&directory_id, false)
        || !(0..=100_000).contains(&offset)
        || !(1..=100).contains(&limit)
    {
        return Err(ApiError::bad_request("会话分页参数无效"));
    }
    let value = bridge_call("getConversations", json!([directory_id, limit, offset])).await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

fn conversation_mutation_args(payload: &Value) -> Option<Value> {
    // 两个标识、action 和对应的值；expectedRevision 可选。拒绝混入其他字段（包括 null）。
    let fields = payload.as_object()?;
    let has_revision = fields.contains_key("expectedRevision");
    if fields.len() != if has_revision { 5 } else { 4 } {
        return None;
    }
    let conversation_id = fields.get("conversationId")?.as_str()?.trim();
    let directory_id = fields.get("directoryId")?.as_str()?.trim();
    if !is_bounded_string(conversation_id, false) || !is_bounded_string(directory_id, false) {
        return None;
    }
    let revision = match fields.get("expectedRevision") {
        None => None,
        Some(value) => {
            let raw = value.as_str()?;
            if raw.is_empty() || raw.trim() != raw || raw.len() > 200 {
                return None;
            }
            Some(raw)
        }
    };

    let mut mutation = match fields.get("action")?.as_str()? {
        "rename" => {
            let title = fields.get("title")?.as_str()?.trim();
            if title.is_empty()
                || title.encode_utf16().count() > MAX_CONVERSATION_TITLE_UTF16_UNITS
                || title.chars().any(|ch| ch.is_ascii_control())
            {
                return None;
            }
            json!({ "action": "rename", "title": title })
        }
        "pin" => {
            let pinned = fields.get("pinned")?.as_bool()?;
            json!({ "action": "pin", "pinned": pinned })
        }
        _ => return None,
    };
    if let Some(revision) = revision {
        mutation["expectedRevision"] = json!(revision);
    }
    Some(json!([conversation_id, directory_id, mutation]))
}

pub(super) async fn mutate_conversation(
    context: &ServerContext,
    headers: &HeaderMap,
    body: &mut Option<Body>,
    generation: u64,
) -> Result<Response<Body>, ApiError> {
    require_json(headers)?;
    let payload = read_json_body(body.take()).await?;
    let args = conversation_mutation_args(&payload)
        .ok_or_else(|| ApiError::bad_request("会话修改参数无效"))?;
    ensure_current_pairing(context, generation)?;
    let value = bridge_call("mutateConversation", args).await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

pub(super) async fn send(
    context: &ServerContext,
    headers: &HeaderMap,
    body: &mut Option<Body>,
    generation: u64,
) -> Result<Response<Body>, ApiError> {
    require_json(headers)?;
    let payload = read_json_body(body.take()).await?;
    let Some(text) = payload.get("text").and_then(Value::as_str) else {
        return Err(ApiError::bad_request("text 必须是字符串"));
    };
    let attachment_ids = match string_array_field(payload.get("attachmentIds")) {
        Some(items) => items,
        None => return Err(ApiError::bad_request("附件或请求标识无效")),
    };
    let request_id = payload.get("requestId").and_then(Value::as_str);
    let ids_valid = attachment_ids
        .iter()
        .all(|id| is_bounded_string(id, false))
        && attachment_ids.len() <= MAX_SEND_ATTACHMENTS;
    let valid = ids_valid
        && request_id
            .map(|value| is_bounded_string(value, false))
            .unwrap_or(false);
    if !valid {
        return Err(ApiError::bad_request("附件或请求标识无效"));
    }
    let request_id = request_id.unwrap_or_default().to_string();
    ensure_current_pairing(context, generation)?;
    if let Some(cached) = completed_send_result(&request_id, generation) {
        return Ok(json_response(StatusCode::OK, &cached, Vec::new()));
    }
    let result = dispatch_remote_send(
        context,
        text.to_string(),
        attachment_ids,
        request_id,
        generation,
    )
    .await?;
    Ok(json_response(StatusCode::OK, &result, Vec::new()))
}

pub(super) async fn abort(
    headers: &HeaderMap,
    body: &mut Option<Body>,
) -> Result<Response<Body>, ApiError> {
    require_json(headers)?;
    let _ = read_json_body(body.take()).await?;
    let value = bridge_call("abort", json!([])).await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

pub(super) async fn pending(
    context: &ServerContext,
    headers: &HeaderMap,
    body: &mut Option<Body>,
    generation: u64,
) -> Result<Response<Body>, ApiError> {
    require_json(headers)?;
    let payload = read_json_body(body.take()).await?;
    let action = payload.get("action").and_then(Value::as_str);
    let index = payload.get("index").and_then(Value::as_i64);
    let queue_key = payload.get("queueKey");
    let valid_action = matches!(action, Some("send-now") | Some("withdraw"));
    if !valid_action {
        return Err(ApiError::bad_request("action 必须是 send-now 或 withdraw"));
    }
    let Some(index) = index.filter(|value| *value >= 0) else {
        return Err(ApiError::bad_request("index 必须是非负整数"));
    };
    let queue_key = match queue_key {
        None | Some(Value::Null) => Value::Null,
        Some(Value::String(text)) if is_bounded_string(text, false) => Value::String(text.clone()),
        _ => return Err(ApiError::bad_request("queueKey 必须是字符串或 null")),
    };
    ensure_current_pairing(context, generation)?;
    let bridge_action = if action == Some("send-now") {
        "sendPendingNow"
    } else {
        "withdrawPending"
    };
    let value = bridge_call(bridge_action, json!([index, queue_key])).await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

pub(super) async fn new_chat(
    headers: &HeaderMap,
    body: &mut Option<Body>,
) -> Result<Response<Body>, ApiError> {
    require_json(headers)?;
    let _ = read_json_body(body.take()).await?;
    let value = bridge_call("newChat", json!([])).await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

pub(super) async fn fork(
    context: &ServerContext,
    headers: &HeaderMap,
    body: &mut Option<Body>,
    generation: u64,
) -> Result<Response<Body>, ApiError> {
    require_json(headers)?;
    let payload = read_json_body(body.take()).await?;
    let conversation_id = payload
        .get("conversationId")
        .and_then(Value::as_str)
        .filter(|value| is_bounded_string(value, false));
    let Some(conversation_id) = conversation_id else {
        return Err(ApiError::bad_request("会话标识无效"));
    };
    // responseId 可缺省：空串表示派生整段会话（与桌面分支按钮一致）。
    let response_id = payload
        .get("responseId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !is_bounded_string(response_id, true) {
        return Err(ApiError::bad_request("分支目标无效"));
    }
    ensure_current_pairing(context, generation)?;
    let value = bridge_call("forkConversation", json!([conversation_id, response_id])).await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

pub(super) async fn select(
    headers: &HeaderMap,
    body: &mut Option<Body>,
) -> Result<Response<Body>, ApiError> {
    require_json(headers)?;
    let payload = read_json_body(body.take()).await?;
    let conversation_id = payload.get("conversationId").and_then(Value::as_str);
    let directory_arg = match payload.get("directoryId") {
        None => Value::Null,
        Some(Value::String(text)) => Value::String(text.clone()),
        Some(_) => Value::Null,
    };
    let directory_valid = match payload.get("directoryId") {
        None => true,
        Some(Value::String(_)) => true,
        Some(_) => false,
    };
    if conversation_id.is_none() || !directory_valid {
        return Err(ApiError::bad_request("会话参数无效"));
    }
    let value = bridge_call("select", json!([conversation_id, directory_arg])).await?;
    Ok(json_response(StatusCode::OK, &value, Vec::new()))
}

/// 派发一次远程发送：绑定当前上下文、消费附件并缓存幂等结果。
async fn dispatch_remote_send(
    context: &ServerContext,
    text: String,
    attachment_ids: Vec<String>,
    request_id: String,
    generation: u64,
) -> Result<Value, ApiError> {
    send_tracker::acquire();
    let result = async {
        ensure_current_pairing(context, generation)?;
        let remote_state = bridge_call("getState", json!([])).await?;
        ensure_current_pairing(context, generation)?;
        let attachment_context = RemoteAttachmentContext::from_state(&remote_state);
        let value = bridge_call(
            "send",
            json!([
                text,
                attachment_ids,
                request_id,
                attachment_context.to_json(),
                generation
            ]),
        )
        .await?;
        attachments::mark_consumed(&attachment_ids, &attachment_context, generation)
            .await
            .map_err(api_error_from_attach)?;
        store_completed_send(request_id, generation, value.clone());
        Ok::<Value, ApiError>(value)
    }
    .await;
    send_tracker::release();
    result
}

#[cfg(test)]
mod tests {
    use super::conversation_mutation_args;
    use crate::server::limits::MAX_IDENTIFIER_LENGTH;
    use serde_json::{json, Value};

    fn rename(title: &str) -> Value {
        json!({
            "conversationId": " c ", "directoryId": " d ", "action": "rename", "title": title
        })
    }

    #[test]
    fn conversation_mutation_builds_only_normalized_bridge_args() {
        assert_eq!(
            conversation_mutation_args(&rename("\t 项目 A \n")),
            Some(json!(["c", "d", { "action": "rename", "title": "项目 A" }]))
        );
        for pinned in [true, false] {
            let payload = json!({
                "conversationId": " c ", "directoryId": " d ", "action": "pin", "pinned": pinned
            });
            assert_eq!(
                conversation_mutation_args(&payload),
                Some(json!(["c", "d", { "action": "pin", "pinned": pinned }]))
            );
        }
    }

    #[test]
    fn conversation_mutation_checks_trimmed_title_in_utf16_units() {
        let title = "🚀".repeat(250); // 500 个 UTF-16 代码单元
        assert!(conversation_mutation_args(&rename(&format!(" {title} "))).is_some());
        assert!(conversation_mutation_args(&rename(&format!("{title}字"))).is_none());
        for title in ["", " \t", "a\0b", "a\nb", "a\tb", "a\x1fb", "a\x7fb"] {
            assert!(conversation_mutation_args(&rename(title)).is_none(), "{title:?}");
        }
    }

    #[test]
    fn conversation_mutation_requires_both_bounded_ids() {
        for key in ["conversationId", "directoryId"] {
            let mut payload = rename("标题");
            payload[key] = json!("x".repeat(MAX_IDENTIFIER_LENGTH));
            assert!(conversation_mutation_args(&payload).is_some());
            for invalid in [json!(" "), json!(123), json!("x".repeat(MAX_IDENTIFIER_LENGTH + 1))] {
                payload[key] = invalid;
                assert!(conversation_mutation_args(&payload).is_none(), "{payload}");
            }
            payload.as_object_mut().unwrap().remove(key);
            assert!(conversation_mutation_args(&payload).is_none());
        }
    }

    #[test]
    fn conversation_mutation_accepts_optional_expected_revision_without_breaking_legacy() {
        let mut payload = rename("标题");
        payload["expectedRevision"] = json!("name:abc");
        assert_eq!(
            conversation_mutation_args(&payload),
            Some(json!(["c", "d", { "action": "rename", "title": "标题", "expectedRevision": "name:abc" }]))
        );
        let mut pin = json!({
            "conversationId": "c", "directoryId": "d", "action": "pin", "pinned": true
        });
        pin["expectedRevision"] = json!("status:active");
        assert_eq!(
            conversation_mutation_args(&pin),
            Some(json!(["c", "d", { "action": "pin", "pinned": true, "expectedRevision": "status:active" }]))
        );
        for invalid in [json!(""), json!(" x "), json!("x".repeat(201)), json!(12), json!(null)] {
            payload["expectedRevision"] = invalid;
            assert!(conversation_mutation_args(&payload).is_none());
        }
    }

    #[test]
    fn conversation_mutation_rejects_unknown_actions_and_invalid_fields() {
        for mut payload in [
            json!({ "action": "delete", "title": "标题" }),
            json!({ "action": "rename" }),
            json!({ "action": "rename", "title": 123 }),
            json!({ "action": "rename", "title": "标题", "pinned": false }),
            json!({ "action": "pin", "pinned": true, "title": null }),
            json!({ "action": "pin", "pinned": true, "extra": 1 }),
            json!({ "action": "pin" }),
            json!({ "action": "pin", "pinned": "false" }),
            json!({ "action": "pin", "pinned": 1 }),
            json!({ "action": "pin", "pinned": null }),
        ] {
            payload["conversationId"] = json!("c");
            payload["directoryId"] = json!("d");
            assert!(conversation_mutation_args(&payload).is_none(), "{payload}");
        }
    }
}
