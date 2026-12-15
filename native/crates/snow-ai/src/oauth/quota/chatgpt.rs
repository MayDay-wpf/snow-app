//! ChatGPT 登录只查本机 Codex CLI 的个人共享额度，不传递 Snow 凭据。

use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use napi::{Error, Result};
use serde_json::{json, Value};
use snow_process::{lsp_probe::get_augmented_search_dirs, process, process_tree::ProcessTreeGuard};
use tokio::io::{
    AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader,
};
use tokio::process::Child;
use tokio::time::timeout;

use super::{parse_reset_ms, remaining_from_used, QuotaBucket, QuotaGroup, QuotaParts};
use crate::oauth::plugin;

const MAX_OUTPUT: u64 = 512 * 1024;
const INSTALL: &str =
    "Install the official Codex CLI on PATH and sign in with the same personal ChatGPT account";
const ACCOUNT: &str =
    "Verify that Snow and Codex CLI are signed in to the same personal ChatGPT account";
const READ: &str =
    "Failed to read quota from Codex CLI. Check the CLI version and sign-in, then retry";
const EMPTY: &str = "No valid Codex quota windows. Check usage in Codex CLI and retry";

#[derive(Clone, PartialEq)]
struct Identity {
    email: String,
    plan: String,
    id: String,
}

impl Identity {
    fn profile(source: &str, config_json: &str) -> Result<Self> {
        let config: Value =
            serde_json::from_str(config_json).map_err(|_| Error::from_reason(ACCOUNT))?;
        let meta = &config["oauth"];
        let email = meta["email"].as_str().unwrap_or_default().trim();
        if !matches!(source, "oauth-chatgpt" | "manual")
            || config.get(plugin::METADATA_KEY).is_some()
            || email.contains(|c: char| c.is_whitespace() || c.is_control())
            || !email.split_once('@').is_some_and(|(local, domain)| {
                !local.is_empty()
                    && !domain.contains('@')
                    && domain.split('.').all(|s| !s.is_empty())
            })
        {
            return Err(Error::from_reason(ACCOUNT));
        }
        let mut profile = Self {
            email: email.to_owned(),
            plan: String::new(),
            id: String::new(),
        };
        profile.check(meta)?;
        Ok(profile)
    }

    // 同一字段可能出现在 result、account、限额组或窗口。缺失不猜测，已知值必须一致。
    fn check(&mut self, data: &Value) -> Result<()> {
        if !data["email"].is_null()
            && !data["email"]
                .as_str()
                .is_some_and(|s| s.trim().eq_ignore_ascii_case(&self.email))
        {
            return Err(Error::from_reason(ACCOUNT));
        }
        for (key, known) in [("planType", &mut self.plan), ("accountId", &mut self.id)] {
            if data[key].is_null() {
                continue;
            }
            let mut value = data[key]
                .as_str()
                .ok_or_else(|| Error::from_reason(ACCOUNT))?
                .trim()
                .to_owned();
            if value.is_empty() && known.is_empty() {
                continue;
            }
            if key == "planType" {
                value.make_ascii_lowercase();
                if !matches!(value.as_str(), "free" | "go" | "plus" | "pro") {
                    return Err(Error::from_reason(ACCOUNT));
                }
            }
            if !known.is_empty() && *known != value {
                return Err(Error::from_reason(ACCOUNT));
            }
            *known = value;
        }
        Ok(())
    }

    fn verify(&self, result: &Value) -> Result<Self> {
        let account = &result["account"];
        if account["type"] != "chatgpt"
            || !account["email"].is_string()
            || !account["planType"]
                .as_str()
                .is_some_and(|p| !p.trim().is_empty())
        {
            return Err(Error::from_reason(ACCOUNT));
        }
        let mut verified = self.clone();
        verified.check(account)?;
        verified.check(result)?;
        Ok(verified)
    }
}

fn quota(mut account: Identity, result: &Value) -> Result<QuotaParts> {
    let map = &result["rateLimitsByLimitId"];
    let legacy = &result["rateLimits"];
    let limit = match map.get("codex") {
        Some(named) => named,
        None if map.is_null() => legacy,
        None if map.is_object() && legacy["limitId"] == "codex" => legacy,
        None => return Err(Error::from_reason(EMPTY)),
    };
    for data in [result, limit, &limit["primary"], &limit["secondary"]] {
        account.check(data)?;
        if !data["limitId"].is_null() && data["limitId"] != "codex" {
            return Err(Error::from_reason(EMPTY));
        }
    }
    let mut buckets = Vec::new();
    for window in [&limit["primary"], &limit["secondary"]] {
        let (key, label) = match window["windowDurationMins"].as_u64() {
            Some(300) => ("five_hour", "5h"),
            Some(10080) => ("weekly", "7d"),
            _ => continue,
        };
        let Some(used) = window["usedPercent"]
            .as_f64()
            .filter(|n| (0.0..=100.0).contains(n))
        else {
            continue;
        };
        if buckets.iter().any(|b: &QuotaBucket| b.key == key) {
            return Err(Error::from_reason(EMPTY));
        }
        let reset = window
            .get("resetsAt")
            .filter(|t| matches!(t.as_u64(), Some(1..100_000_000_000)));
        buckets.push(QuotaBucket {
            key: key.to_string(),
            label: label.to_string(),
            remaining_percent: Some(remaining_from_used(used)),
            reset_at_ms: parse_reset_ms(reset),
        });
    }
    if buckets.is_empty() {
        return Err(Error::from_reason(EMPTY));
    }
    let group = QuotaGroup {
        id: "codex".to_string(),
        label: "Codex CLI (shared plan)".to_string(),
        buckets,
    };
    Ok((Some(account.plan), vec![group]))
}

async fn request(
    input: &mut (impl AsyncWrite + Unpin),
    output: &mut (impl AsyncBufRead + Unpin),
    message: Value,
) -> Result<Value> {
    input
        .write_all(format!("{message}\n").as_bytes())
        .await
        .map_err(|_| Error::from_reason(READ))?;
    let mut line = String::new();
    loop {
        line.clear();
        output
            .read_line(&mut line)
            .await
            .map_err(|_| Error::from_reason(READ))?;
        if !line.ends_with('\n') {
            return Err(Error::from_reason(READ));
        }
        let mut reply: Value = serde_json::from_str(&line).map_err(|_| Error::from_reason(READ))?;
        if reply.get("id").is_none() && reply["method"].is_string() {
            continue;
        }
        if reply["id"] != message["id"]
            || reply.get("method").is_some()
            || !reply["error"].is_null()
            || !reply["result"].is_object()
        {
            return Err(Error::from_reason(READ));
        }
        return Ok(reply["result"].take());
    }
}

async fn query(
    profile: &Identity,
    mut input: impl AsyncWrite + Unpin,
    output: impl AsyncRead + Unpin,
) -> Result<QuotaParts> {
    // 在按行解码前限制整个会话的字节数，包括通知和没有换行的输出。
    let mut output = BufReader::new(output.take(MAX_OUTPUT));
    let client =
        json!({"name":"snow_app", "title":"Snow App", "version":env!("CARGO_PKG_VERSION")});
    request(
        &mut input,
        &mut output,
        json!({"id":1, "method":"initialize", "params":{"clientInfo":client}}),
    )
    .await?;
    input
        .write_all(b"{\"method\":\"initialized\",\"params\":{}}\n")
        .await
        .map_err(|_| Error::from_reason(READ))?;
    let read = |id: u32| json!({"id":id, "method":"account/read", "params":{"refreshToken":false}});
    let before = profile.verify(&request(&mut input, &mut output, read(2)).await?)?;
    let limits = request(
        &mut input,
        &mut output,
        json!({"id":3,"method":"account/rateLimits/read"}),
    )
    .await?;
    let after = profile.verify(&request(&mut input, &mut output, read(4)).await?)?;
    if before != after {
        return Err(Error::from_reason(ACCOUNT));
    }
    quota(before, &limits)
}

async fn session(profile: &Identity, mut child: Child, deadline: Duration) -> Result<QuotaParts> {
    // npm 入口可能再派生原生进程，取消和超时都要回收整个进程树。
    let tree = child
        .id()
        .map(|pid| ProcessTreeGuard::new("codex-quota", pid));
    let input = child.stdin.take().ok_or_else(|| Error::from_reason(READ))?;
    let output = child
        .stdout
        .take()
        .ok_or_else(|| Error::from_reason(READ))?;
    let result = timeout(deadline, query(profile, input, output))
        .await
        .unwrap_or_else(|_| {
            Err(Error::from_reason(
                "Codex CLI quota query timed out. Check your connection and retry",
            ))
        });
    // 关闭 stdin 后给 CLI 正常退出的机会；部分版本在 EOF 后继续驻留。
    if result.is_ok() {
        if let Ok(status) = timeout(
            Duration::from_millis(500),
            process::poll_child_exit(&mut child),
        )
        .await
        {
            if !status.is_ok_and(|s| s.success()) {
                return Err(Error::from_reason(READ));
            }
        }
    }
    drop(tree);
    if child.id().is_some() {
        let _ = child.start_kill();
        let _ = timeout(
            Duration::from_millis(750),
            process::poll_child_exit(&mut child),
        )
        .await;
    }
    result
}

// GUI 的 PATH 可能不完整。复用安装目录列表，但不探测执行、不搜索工作目录；
// npm 的可执行脚本还需要通过同一份过滤后的 PATH 找到 node。
fn search_path(home: &Path, dirs: Vec<PathBuf>) -> Result<(PathBuf, std::ffi::OsString)> {
    let cwd = env::current_dir()
        .and_then(|p| p.canonicalize())
        .map_err(|_| Error::from_reason(INSTALL))?;
    let project = cwd.parent().is_some() && home.canonicalize().as_ref().ok() != Some(&cwd);
    let trusted = |p: &Path| {
        if p == cwd || (project && p.starts_with(&cwd)) || p.ends_with("node_modules/.bin") {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            p.metadata().is_ok_and(|m| {
                let mode = m.permissions().mode();
                mode & 0o002 == 0 && mode & 0o111 != 0
            })
        }
        #[cfg(windows)]
        {
            p.is_dir()
                || p.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        }
    };
    let dirs: Vec<_> = dirs
        .into_iter()
        .filter(|p| p.is_absolute())
        .filter_map(|p| p.canonicalize().ok())
        .filter(|p| p.is_dir() && trusted(p))
        .collect();
    let name = if cfg!(windows) { "codex.exe" } else { "codex" };
    let executable = dirs
        .iter()
        .filter_map(|dir| dir.join(name).canonicalize().ok())
        .find(|p| p.is_file() && p.parent() != Some(&cwd) && trusted(p))
        .ok_or_else(|| Error::from_reason(INSTALL))?;
    let path = env::join_paths(dirs).map_err(|_| Error::from_reason(INSTALL))?;
    Ok((executable, path))
}

pub(super) async fn fetch(source: &str, config_json: &str) -> Result<QuotaParts> {
    let profile = Identity::profile(source, config_json)?;
    let home = env::home_dir()
        .filter(|p| p.is_absolute())
        .ok_or_else(|| Error::from_reason(INSTALL))?;
    let (executable, path) = search_path(&home, get_augmented_search_dirs())?;
    let mut command = process::cmd_async(executable);
    command
        .args([
            "app-server",
            "--listen",
            "stdio://",
            "-c",
            "analytics.enabled=false",
        ])
        .current_dir(&home)
        .env_clear()
        .env("HOME", &home)
        .env("PATH", path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    {
        command.env("USERPROFILE", &home);
        for key in ["SystemRoot", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"] {
            if let Some(value) = env::var_os(key) {
                command.env(key, value);
            }
        }
    }
    let child = command.spawn().map_err(|_| Error::from_reason(INSTALL))?;
    session(&profile, child, Duration::from_secs(15)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oauth::quota::uses_local_cli;
    use futures::executor::block_on;

    const PROFILE: &str = r#"{"oauth":{"provider":"chatgpt","email":"test@example.invalid"}}"#;

    fn profile() -> Identity {
        Identity::profile("oauth-chatgpt", PROFILE).unwrap()
    }

    fn account() -> Value {
        json!({"account":{"type":"chatgpt","email":" TEST@example.invalid ","planType":"plus"}})
    }

    fn usage() -> Value {
        json!({"accountId":"A","rateLimits":{"limitId":"other"},"rateLimitsByLimitId":{"codex":{
            "primary":{"windowDurationMins":300,"usedPercent":0,"resetsAt":2000000000},
            "secondary":{"windowDurationMins":10080,"usedPercent":100}
        }}})
    }

    fn exchange(first: Value, limits: Value, last: Value) -> (Result<QuotaParts>, Vec<Value>) {
        let mut output = String::from("{\"method\":\"account/updated\"}\r\n");
        for (i, result) in [json!({}), first, limits, last].into_iter().enumerate() {
            output.push_str(&format!("{}\r\n", json!({"id":i+1,"result":result})));
        }
        let mut input = Vec::new();
        let result = block_on(query(&profile(), &mut input, output.as_bytes()));
        let sent = std::str::from_utf8(&input)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        (result, sent)
    }

    #[test]
    fn only_builtin_chatgpt_uses_cli() {
        assert!(uses_local_cli("manual", PROFILE));
        assert!(uses_local_cli("oauth-chatgpt", PROFILE));
        for provider in ["codex", "anthropic", "xai", "antigravity", "snowrouter"] {
            assert!(!uses_local_cli(
                "manual",
                &PROFILE.replace("chatgpt", provider)
            ));
        }
        let plugin = json!({"oauth":{"provider":"chatgpt"},"oauthPlugin":{"provider":"test","pluginId":"test"}}).to_string();
        assert!(!uses_local_cli("manual", &plugin));
        assert!(Identity::profile("manual", &plugin).is_err());
        assert!(Identity::profile("oauth-codex", PROFILE).is_err());
        for email in ["", "missing", "a@b@c", "@domain", "a b@c"] {
            assert!(
                Identity::profile("manual", &PROFILE.replace("test@example.invalid", email))
                    .is_err()
            );
        }
    }

    #[test]
    fn no_implicit_executable_or_ambiguous_account() {
        let cwd = env::current_dir().unwrap();
        assert!(search_path(&cwd, vec![".".into(), cwd.clone()]).is_err());
        let mut known = profile();
        known.check(&json!({"accountId":"A"})).unwrap();
        let mut other = account();
        other["accountId"] = json!("B");
        assert!(known.verify(&other).is_err());
        for plan in ["free", "go", "plus", "pro"] {
            let mut same = account();
            same["account"]["planType"] = json!(plan);
            assert!(known.verify(&same).is_ok());
        }
        let mut result = usage();
        result["rateLimitsByLimitId"]["codex"]["primary"]["limitId"] = json!("other");
        assert!(exchange(account(), result, account()).0.is_err());
    }

    #[test]
    fn fixed_protocol_and_shared_windows_without_stored_plan_or_id() {
        let (result, sent) = exchange(account(), usage(), account());
        let (plan, groups) = result.unwrap();
        assert_eq!(
            json!(sent),
            json!([
                {"id":1,"method":"initialize","params":{"clientInfo":{"name":"snow_app","title":"Snow App","version":env!("CARGO_PKG_VERSION")}}},
                {"method":"initialized","params":{}},
                {"id":2,"method":"account/read","params":{"refreshToken":false}},
                {"id":3,"method":"account/rateLimits/read"},
                {"id":4,"method":"account/read","params":{"refreshToken":false}}
            ])
        );
        assert_eq!(plan.as_deref(), Some("plus"));
        assert_eq!(groups[0].label, "Codex CLI (shared plan)");
        let b = &groups[0].buckets;
        assert_eq!(b.len(), 2);
        assert_eq!(
            (b[0].key.as_str(), b[0].remaining_percent),
            ("five_hour", Some(100.0))
        );
        assert_eq!(b[0].reset_at_ms, Some(2_000_000_000_000.0));
        assert_eq!(
            (b[1].key.as_str(), b[1].remaining_percent),
            ("weekly", Some(0.0))
        );
        assert_eq!(b[1].reset_at_ms, None);
    }

    #[test]
    fn invalid_identity_stops_before_reading_limits() {
        for (field, value) in [
            ("type", "apiKey"),
            ("email", "other@example.invalid"),
            ("email", ""),
            ("planType", "enterprise"),
            ("planType", "team"),
            ("planType", "unknown"),
            ("planType", ""),
        ] {
            let mut first = account();
            first["account"][field] = json!(value);
            let (result, sent) = exchange(first, usage(), account());
            assert!(result.is_err());
            assert_eq!(sent.len(), 3);
        }
        let mut known = profile();
        known.check(&json!({"planType":"pro"})).unwrap();
        assert!(known.verify(&account()).is_err());
        let mut first = account();
        first["accountId"] = json!("B");
        assert!(exchange(first.clone(), usage(), first.clone()).0.is_err());
        assert!(exchange(first, usage(), account()).0.is_err());
        let mut changed = account();
        changed["account"]["planType"] = json!("pro");
        assert!(exchange(account(), usage(), changed).0.is_err());
    }

    #[test]
    fn legacy_single_window_and_no_guessed_balance() {
        let weekly = json!({"windowDurationMins":10080,"usedPercent":36.75,"resetsAt":"invalid"});
        let good = json!({"limitId":"codex","primary":weekly});
        let verified = profile().verify(&account()).unwrap();
        let (_, groups) = quota(verified.clone(), &json!({"rateLimits":good})).unwrap();
        let bucket = &groups[0].buckets[0];
        assert_eq!(bucket.key, "weekly");
        assert_eq!(bucket.remaining_percent, Some(63.25));
        assert_eq!(bucket.reset_at_ms, None);
        for used in [Value::Null, json!("0"), json!(-0.1), json!(101)] {
            assert!(quota(
                verified.clone(),
                &json!({"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":used}}})
            )
            .is_err());
        }
        for bad in [
            json!({}),
            json!({"rateLimitsByLimitId":{"codex":{}},"rateLimits":good}),
            json!({"rateLimits":{"limitId":"other","primary":weekly}}),
            json!({"rateLimits":{"primary":weekly,"secondary":weekly}}),
            json!({"rateLimits":{"primary":{"windowDurationMins":60,"usedPercent":0}}}),
            json!({"accountId":"A","rateLimits":{"accountId":"B","primary":weekly}}),
            json!({"rateLimits":{"primary":weekly,"secondary":{"planType":"team"}}}),
        ] {
            assert!(quota(verified.clone(), &bad).is_err());
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn timeout_reaps_the_child() {
        let child = process::cmd_async("/bin/sleep")
            .arg("10")
            .process_group(0)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id().unwrap();
        let result = session(&profile(), child, Duration::from_millis(100)).await;
        assert!(result.err().unwrap().reason.contains("timed out"));
        assert!(!Path::new(&format!("/proc/{pid}")).exists());
    }

    #[test]
    fn malformed_unmatched_and_oversized_replies_are_redacted() {
        for line in [
            "private".to_owned(),
            json!({"id":9,"result":{}}).to_string(),
            json!({"id":1,"error":{"message":"private"}}).to_string(),
            json!({"id":1,"method":"unexpected","result":{}}).to_string(),
            "x".repeat(MAX_OUTPUT as usize + 1),
        ] {
            let input = format!("{line}\n");
            let result = block_on(query(&profile(), Vec::new(), input.as_bytes()));
            assert_eq!(result.err().unwrap().reason, READ);
        }
    }
}
