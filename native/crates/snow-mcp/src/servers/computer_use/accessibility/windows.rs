use super::Node;
use base64::{engine::general_purpose::STANDARD, Engine};
use snow_process::process_tree::ProcessTreeGuard;
use std::io::{Read, Write};
use std::os::windows::{io::AsRawHandle, process::CommandExt};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use windows_sys::Win32::{
    Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
    System::Threading::{WaitForSingleObject, CREATE_NO_WINDOW},
};

#[link(name = "user32")]
unsafe extern "system" {
    fn GetForegroundWindow() -> isize;
    fn GetWindowThreadProcessId(hwnd: isize, pid: *mut u32) -> u32;
    fn GetAncestor(hwnd: isize, flags: u32) -> isize;
    fn IsWindowVisible(hwnd: isize) -> i32;
    fn IsIconic(hwnd: isize) -> i32;
}

const SCRIPT: &str = include_str!("windows.ps1");
const TIMEOUT: Duration = Duration::from_secs(8);
const MAX_BYTES: u64 = 4 * 1024 * 1024;

pub(super) fn scan(hit: Option<(i32, i32)>) -> Result<Vec<Node>, String> {
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd == 0 {
        return Ok(Vec::new());
    }
    let nodes = run(hwnd as i32, None, hit, None)?;
    if unsafe { GetForegroundWindow() } != hwnd {
        return Err("Foreground window changed during UIAutomation scan".into());
    }
    Ok(nodes)
}

pub(super) fn scoped(
    pid: u32,
    id: u32,
    action: Option<(&Node, Option<&str>)>,
) -> Result<Vec<Node>, String> {
    // xcap 的 u32 保留 HWND 低 32 位，UIA 使用有符号 Int32。
    let hwnd = id as i32 as isize;
    let verify = || {
        let mut owner = 0;
        let valid = unsafe {
            hwnd != 0 && pid != 0 && GetWindowThreadProcessId(hwnd, &mut owner) != 0
                && owner == pid && GetAncestor(hwnd, 2) == hwnd
                && IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0
        };
        valid.then_some(()).ok_or("UIAutomation window unavailable or changed")
    };
    verify()?;
    let nodes = run(id as i32, Some(pid), None, action)?;
    // Invoke 可关闭窗口，成功后不再检查窗口存活。
    if action.is_none() {
        verify()?;
    }
    Ok(nodes)
}

fn run(
    hwnd: i32,
    pid: Option<u32>,
    hit: Option<(i32, i32)>,
    action: Option<(&Node, Option<&str>)>,
) -> Result<Vec<Node>, String> {
    let request = serde_json::to_vec(&serde_json::json!({
        "hwnd": hwnd, "owner": pid, "hit": hit,
        "expected": action.map(|a| a.0), "text": action.and_then(|a| a.1),
    })).map_err(|_| "Invalid UIAutomation request")?;
    let system = PathBuf::from(std::env::var_os("SystemRoot").ok_or("Missing SystemRoot")?)
        .join("System32");
    let script = SCRIPT.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>();
    let mut cmd = Command::new(system.join(r"WindowsPowerShell\v1.0\powershell.exe"));
    cmd.current_dir(&system)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-MTA", "-EncodedCommand"])
        .arg(STANDARD.encode(script))
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let deadline = Instant::now() + TIMEOUT;
    let mut child = cmd.spawn().map_err(|e| format!("Start Windows PowerShell: {e}"))?;
    let _tree = ProcessTreeGuard::new("UIAutomation", child.id());
    let result = (|| {
        // 脚本读完 stdin 才输出，管道读写共用进程截止时间。
        let mut stdin = child.stdin.take().ok_or("Missing UIAutomation stdin")?;
        let stdout = child.stdout.take().ok_or("Missing UIAutomation stdout")?;
        let (tx, rx) = mpsc::channel();
        std::thread::Builder::new()
            .spawn(move || {
                let written = stdin.write_all(&request);
                drop(stdin);
                let mut bytes = Vec::new();
                let read = written.and_then(|_| stdout.take(MAX_BYTES + 1).read_to_end(&mut bytes));
                let _ = tx.send(read.map(|_| bytes));
            })
            .map_err(|e| format!("Start UIAutomation I/O: {e}"))?;
        let remaining = || deadline.saturating_duration_since(Instant::now());
        match unsafe { WaitForSingleObject(child.as_raw_handle(), remaining().as_millis() as u32) } {
            WAIT_OBJECT_0 => (),
            WAIT_TIMEOUT => return Err("UIAutomation timed out".to_string()),
            _ => return Err(format!("Wait for PowerShell: {}", std::io::Error::last_os_error())),
        }
        let status = child.wait().map_err(|e| format!("Reap PowerShell: {e}"))?;
        if !status.success() {
            return Err(format!("UIAutomation request rejected or failed ({status})"));
        }
        let bytes = rx.recv_timeout(remaining()).map_err(|_| "UIAutomation output unavailable")?
            .map_err(|_| "UIAutomation pipe failed")?;
        if bytes.len() as u64 > MAX_BYTES {
            return Err("UIAutomation output too large".to_string());
        }
        Ok(bytes)
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let bytes = result?;
    if action.is_some() {
        return (bytes.as_slice() == b"[]")
            .then(Vec::new)
            .ok_or_else(|| "Invalid UIAutomation acknowledgement".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "Invalid UIAutomation JSON".into())
}
