//! 窗口模式不接入全局输入控制器。
use serde_json::{json, Value};
use xcap::Window;
use super::{accessibility, capture, napi_error, optional_bool, required_str, SCREENSHOT_SETTLE_MS};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Scope {
    pub pid: u32,
    pub id: u32,
}

impl Scope {
    fn of(window: &Window) -> Option<Self> {
        Some(Self { pid: window.pid().ok()?, id: window.id().ok()? })
    }

    fn key(self) -> String {
        format!("{}:{}", self.pid, self.id)
    }

    fn parse(args: &Value) -> Result<Self, String> {
        let key = args["windowId"].as_str().unwrap_or_default();
        let invalid = "Use the exact windowId from screen action=windows";
        let (pid, id) = key.split_once(':').ok_or(invalid)?;
        let scope = Self { pid: pid.parse().map_err(|_| invalid)?, id: id.parse().map_err(|_| invalid)? };
        if scope.pid == 0 || scope.id == 0 || scope.key() != key { return Err(invalid.into()); }
        if args.get("region").is_some() || args.get("display").is_some() {
            return Err("windowId cannot be combined with display or region".into());
        }
        Ok(scope)
    }

    fn resolve(self) -> Result<Window, String> {
        windows()?.into_iter().find(|w| Self::of(w) == Some(self) && w.is_minimized().ok() == Some(false))
            .ok_or_else(|| "Window unavailable or minimized. List windows again.".into())
    }
}

fn windows() -> Result<Vec<Window>, String> {
    if !cfg!(any(windows, target_os = "macos")) {
        return Err("Window mode requires macOS or Windows".into());
    }
    Window::all().map_err(|e| e.to_string())
}

fn frame(w: &Window) -> Result<[i64;4], String> {
    let width = w.width().map_err(|e| e.to_string())?;
    let height = w.height().map_err(|e| e.to_string())?;
    if width == 0 || height == 0 { return Err("Empty window".into()); }
    let x = w.x().map_err(|e| e.to_string())?;
    let y = w.y().map_err(|e| e.to_string())?;
    Ok([x.into(), y.into(), width.into(), height.into()])
}

pub(super) fn list() -> napi::Result<Value> {
    let rows: Vec<_> = windows().map_err(napi_error)?.iter().filter_map(|w| {
        let scope = Scope::of(w)?;
        if scope.pid == 0 || scope.id == 0 || w.is_minimized().ok()? { return None; }
        Some(json!({"windowId":scope.key(), "app":w.app_name().unwrap_or_default(),
            "title":w.title().unwrap_or_default().chars().take(160).collect::<String>(),
            "bounds":frame(w).ok()?}))
    }).collect();
    Ok(json!({"windows":rows, "boundsFormat":"global x,y,width,height"}))
}

pub(super) fn observe(args: &Value, image: bool) -> napi::Result<Value> {
    let scope = Scope::parse(args).map_err(napi_error)?;
    observe_window(scope, args, image).map_err(napi_error)
}

fn observe_window(scope: Scope, args: &Value, image: bool) -> Result<Value, String> {
    let w = scope.resolve()?;
    let bounds = frame(&w)?;
    let mut result = json!({"windowId":scope.key(), "bounds":bounds});
    let mut text = format!("Window {} only. Use invoke or set-value with this windowId and ref. No desktop coordinates.", scope.key());
    let size = if image {
        if !super::platform::has_screen_capture_permission() {
            return Err(super::platform::screen_capture_permission_hint());
        }
        let raw = w.capture_image().map_err(|e| e.to_string())?;
        let max = super::bounded_u64(args, "maxWidth", 1280, 200, 4000) as u32;
        let png = super::optional_str(args, "format", "jpeg").eq_ignore_ascii_case("png");
        let (width, height, mime, data) = capture::encode_window(raw, max, png).map_err(|e| e.describe())?;
        result["imageSize"] = json!({"width":width,"height":height});
        result["content"] = json!([null, {"type":"image", "mimeType":mime, "data":data}]);
        Some((width,height))
    } else { None };
    if !image || optional_bool(args, "accessibility", true) {
        if let Err(reason) = accessibility::append_window(&mut text, scope, bounds, size, args) {
            if !image { return Err(reason); }
            text.push_str(&format!("\nWindow accessibility unavailable: {reason}"));
        }
    }
    if frame(&scope.resolve()?)? != bounds { return Err("Window moved or resized. Capture again.".into()); }
    if image { result["content"][0] = json!({"type":"text","text":text}); }
    else { result["tree"] = json!(text); }
    Ok(result)
}

pub(super) fn act(args: &Value, action: &str) -> napi::Result<Value> {
    let scope = Scope::parse(args).map_err(napi_error)?;
    let mut requests = Vec::new();
    let steps = if action == "steps" {
        if args.get("ref").is_some() { return Err(napi_error("Place ref inside each step".into())); }
        args["actions"].as_array().filter(|v| !v.is_empty() && v.len() <= super::chain::MAX_CHAIN_ACTIONS)
            .ok_or_else(|| napi_error("Invalid window action count".into()))?.as_slice()
    } else { std::slice::from_ref(args) };
    for step in steps {
        let kind = if action == "steps" { step["type"].as_str().unwrap_or_default() } else { action };
        if step.get("x").is_some() || step.get("y").is_some() || (action == "steps" && step.get("windowId").is_some()) {
            return Err(napi_error("Use one top-level windowId and refs only".into()));
        }
        let value = match kind {
            "invoke" if step.get("text").is_none() => None,
            "set-value" => Some(step["text"].as_str().filter(|s| s.len() <= 65536 && !s.contains('\0'))
                .ok_or_else(|| napi_error("set-value requires text up to 64 KiB without NUL".into()))?),
            _ => return Err(napi_error("windowId allows only invoke or set-value; no global input".into())),
        };
        let key = required_str(step, "ref")?;
        let target = accessibility::Target::for_window(&key, scope).map_err(napi_error)?;
        requests.push((kind, key, target, value));
    }
    // 与桌面输入互斥，但不创建鼠标键盘控制器。
    let _guard = super::input::lock_actions();
    let mut outcomes = Vec::new();
    let mut result = json!({"windowId":scope.key(),"mode":"background","total":requests.len()});
    for (index, (kind, key, target, value)) in requests.into_iter().enumerate() {
        let status = scope.resolve().and_then(|_| target.perform(scope, value));
        let mut step = json!({"index":index,"detail":kind,"ref":key,"ok":status.is_ok()});
        if let Err(reason) = status {
            step["error"] = json!(reason);
            result["error"] = json!(format!("Window step {index}: {reason}. Inspect the window before retrying."));
            result["failedIndex"] = json!(index);
            outcomes.push(step);
            break;
        }
        outcomes.push(step);
    }
    result["completed"] = json!(result.get("error").is_none());
    result["performed"] = json!(outcomes.len());
    result["steps"] = Value::Array(outcomes);
    drop(_guard);
    if optional_bool(args, "screenshotAfter", false) {
        std::thread::sleep(std::time::Duration::from_millis(SCREENSHOT_SETTLE_MS));
        match observe_window(scope, args, true) {
            Ok(mut shot) => {
                result["content"] = shot["content"].take();
                result["screenshot"] = shot;
            }
            Err(reason) => result["screenshotError"] = json!(reason),
        }
    }
    Ok(result)
}
