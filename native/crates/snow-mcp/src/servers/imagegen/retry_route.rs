//! Preserve the resolved identity even when generation fails before a provider
//! receipt exists. Never reconstruct a route from a prompt or today's default.
use super::{
    options, profile_runtime::invalid, resolve_channel, ImageGenChannel, ImageGenSettings,
};
use serde_json::{json, Value};

fn exact_channel<'a>(settings: &'a ImageGenSettings, id: &str) -> Option<&'a ImageGenChannel> {
    let mut matches = settings
        .channels
        .iter()
        .filter(|c| c.id.trim().eq_ignore_ascii_case(id));
    let selected = matches.next()?;
    (!id.is_empty()
        && !id.eq_ignore_ascii_case("auto")
        && matches.next().is_none()
        && selected.id.trim() == id
        && selected.is_usable())
    .then_some(selected)
}

fn configured_model(channel: &ImageGenChannel, model: &str) -> bool {
    !model.is_empty()
        && channel
            .get_model_items()
            .iter()
            .filter(|item| item.model.trim() == model)
            .count()
            == 1
}

/// This extra assertion is only sent on an explicit retry of a failed cloud job.
/// Ordinary provider/model selection (including OpenAI-compatible aliases) is unchanged.
pub(super) fn cloud_channel<'a>(
    args: &Value,
    settings: &'a ImageGenSettings,
) -> napi::Result<&'a ImageGenChannel> {
    let denied = || {
        invalid(
            "The original image channel or model is unavailable; select it again in a new request",
        )
    };
    let id = args["retryChannelId"].as_str().ok_or_else(denied)?;
    let channel = exact_channel(settings, id).ok_or_else(denied)?;
    let model = args["model"].as_str().ok_or_else(denied)?;
    let protocol = channel.provider.trim().to_ascii_lowercase();
    if args["provider"].as_str() != Some(id)
        || !matches!(protocol.as_str(), "openai" | "gemini" | "novelai")
        || args
            .get("retryProvider")
            .is_some_and(|v| v.as_str() != Some(protocol.as_str()))
        || !configured_model(channel, model)
    {
        return Err(denied());
    }
    Ok(channel)
}

fn route(args: &Value, settings: &ImageGenSettings) -> Option<Value> {
    let (protocol, channel) = resolve_channel(args, settings).ok()?;
    let id = channel.id.trim();
    exact_channel(settings, id)?;
    let options = options::resolve_options(args, channel).ok()?;
    let mut result = json!({"channelId":id,"provider":protocol});
    if protocol.eq_ignore_ascii_case("comfyui") {
        let item = channel.find_model_config_strict(&options.model).ok()??;
        let model = item.model.trim();
        if model.starts_with(['{', '['])
            || model.contains(['/', '\\'])
            || !configured_model(channel, model)
        {
            return None;
        }
        result["model"] = json!(model);
        let profile_id = item.id.trim();
        if !profile_id.is_empty() {
            result["profileId"] = json!(profile_id);
        }
        if let Some(profile) = item.task_contract.as_ref().and_then(|t| t.get("profile")) {
            let hash = profile["workflowHash"].as_str()?;
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            result["workflowHash"] = json!(hash);
            result["profileRevision"] = json!(profile["revision"].as_u64()?);
        }
        // Never replace stale caller assertions with today's settings on failure.
        for (expected, field) in [
            ("workflowProfileId", "profileId"),
            ("profileRevision", "profileRevision"),
            ("workflowHash", "workflowHash"),
        ] {
            if let Some(value) = args.get(expected) {
                if result[field] != *value {
                    return None;
                }
            }
        }
    } else {
        if !configured_model(channel, &options.model) {
            return None;
        }
        result["model"] = json!(options.model);
    }
    Some(result)
}

pub(super) fn annotate_failure(
    result: &mut Value,
    args: &Value,
    settings: Option<&ImageGenSettings>,
) {
    let Some(fields) = settings.and_then(|settings| route(args, settings)) else {
        result["retryRouteUnavailable"] = json!(true);
        return;
    };
    if let (Some(out), Value::Object(fields)) = (result.as_object_mut(), fields) {
        for (key, value) in fields {
            out.entry(key).or_insert(value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn settings() -> ImageGenSettings {
        serde_json::from_value(json!({"channels":[
            {"id":"local-a","provider":"comfyui","enabled":true,"model":"design","models":[{"id":"a","model":"design","taskContract":{"profile":{"revision":3,"workflowHash":"e".repeat(64)}}}]},
            {"id":"cloud-a","provider":"openai","enabled":true,"apiKey":"fixture","model":"draw"}
        ]})).unwrap()
    }
    #[test]
    fn failed_automatic_route_is_pinned_or_unavailable() {
        let s = settings();
        let mut out = json!({"isError":true});
        annotate_failure(&mut out, &json!({"prompt":"local"}), Some(&s));
        assert_eq!(out["channelId"], "local-a");
        assert_eq!(out["profileId"], "a");
        assert_eq!(out["profileRevision"], 3);
        assert_eq!(out["workflowHash"], "e".repeat(64));
        for args in [
            json!({"provider":"removed"}),
            json!({"workflowProfileId":"old"}),
            json!({"profileRevision":2}),
        ] {
            let mut failure = json!({"isError":true});
            annotate_failure(&mut failure, &args, Some(&s));
            assert_eq!(failure["retryRouteUnavailable"], true);
            assert!(failure.get("channelId").is_none());
        }
    }
    #[test]
    fn retry_never_follows_name_default_protocol_or_disabled_model() {
        let mut s = settings();
        s.channels[0].name = "cloud-a".into();
        let req = json!({"retryChannelId":"cloud-a","provider":"cloud-a","model":"draw","retryProvider":"openai"});
        assert_eq!(resolve_channel(&req, &s).unwrap().1.id, "cloud-a");
        for (field, value) in [
            ("provider", "auto"),
            ("model", "gone"),
            ("retryProvider", "gemini"),
            ("retryChannelId", "gone"),
        ] {
            let mut bad = req.clone();
            bad[field] = json!(value);
            assert!(resolve_channel(&bad, &s).is_err());
        }
        s.channels[1].enabled = false;
        assert!(resolve_channel(&req, &s).is_err());
        s.channels.pop();
        assert!(resolve_channel(&req, &s).is_err());
    }
}
