use super::super::platform;
use super::Node;
use std::collections::HashSet;
use std::ffi::c_void;
use std::ptr;
use std::time::{Duration, Instant};

const MAX_NODES: usize = 500;
const MAX_VISITS: usize = 1000;
const MAX_DEPTH: usize = 32;
const BUDGET: Duration = Duration::from_millis(1500);
const RPC_SECONDS: f32 = 0.08;

type Ref = *const c_void;

#[repr(C)]
struct Range {
    location: isize,
    length: isize,
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFRelease(obj: Ref);
    fn CFRetain(obj: Ref) -> Ref;
    fn CFGetTypeID(obj: Ref) -> usize;
    fn CFHash(obj: Ref) -> usize;
    fn CFEqual(a: Ref, b: Ref) -> u8;
    fn CFBooleanGetTypeID() -> usize;
    fn CFBooleanGetValue(obj: Ref) -> u8;
    fn CFArrayGetTypeID() -> usize;
    fn CFArrayGetCount(array: Ref) -> isize;
    fn CFArrayGetValueAtIndex(array: Ref, index: isize) -> Ref;
    fn CFStringGetTypeID() -> usize;
    fn CFStringCreateWithBytes(
        allocator: Ref, bytes: *const u8, len: isize, encoding: u32, external: u8,
    ) -> Ref;
    fn CFStringGetLength(s: Ref) -> isize;
    fn CFStringGetCharacters(s: Ref, range: Range, dst: *mut u16);
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementCreateSystemWide() -> Ref;
    fn AXUIElementCreateApplication(pid: i32) -> Ref;
    fn AXUIElementPerformAction(el: Ref, action: Ref) -> i32;
    fn AXUIElementIsAttributeSettable(el: Ref, key: Ref, result: *mut u8) -> i32;
    fn AXUIElementSetAttributeValue(el: Ref, key: Ref, value: Ref) -> i32;
    fn AXUIElementGetTypeID() -> usize;
    fn AXUIElementGetPid(el: Ref, pid: *mut i32) -> i32;
    fn AXUIElementSetMessagingTimeout(el: Ref, seconds: f32) -> i32;
    fn AXUIElementCopyAttributeValue(el: Ref, key: Ref, out: *mut Ref) -> i32;
    fn AXUIElementCopyAttributeValues(
        el: Ref, key: Ref, index: isize, max: isize, out: *mut Ref,
    ) -> i32;
    fn AXUIElementCopyElementAtPosition(el: Ref, x: f32, y: f32, out: *mut Ref) -> i32;
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetType(value: Ref) -> u32;
    fn AXValueGetValue(value: Ref, kind: u32, dst: *mut c_void) -> u8;
}

// 只接管 Create / Copy / Retain 返回的 +1 引用。
struct Owned(Ref);

impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}

impl Owned {
    unsafe fn take(raw: Ref) -> Option<Self> {
        if raw.is_null() { None } else { Some(Self(raw)) }
    }

    fn key(name: &str) -> Option<Self> {
        const UTF8: u32 = 0x0800_0100;
        unsafe {
            Self::take(CFStringCreateWithBytes(
                ptr::null(), name.as_ptr(), name.len() as isize, UTF8, 0,
            ))
        }
    }

    fn element(self) -> Option<Element> {
        (unsafe { CFGetTypeID(self.0) == AXUIElementGetTypeID() }).then_some(Element(self))
    }

    fn text(&self) -> Option<String> {
        let mut buf = [0u16; 256];
        unsafe {
            if CFGetTypeID(self.0) != CFStringGetTypeID() {
                return None;
            }
            let length = CFStringGetLength(self.0).min(buf.len() as isize);
            if length <= 0 {
                return None;
            }
            CFStringGetCharacters(self.0, Range { location: 0, length }, buf.as_mut_ptr());
            let text = String::from_utf16_lossy(&buf[..length as usize]);
            let text = text.trim();
            (!text.is_empty()).then(|| text.to_owned())
        }
    }

    fn flag(&self) -> Option<bool> {
        unsafe {
            (CFGetTypeID(self.0) == CFBooleanGetTypeID()).then(|| CFBooleanGetValue(self.0) != 0)
        }
    }

    fn geometry(&self, kind: u32) -> Option<[f64; 2]> {
        // 64 位 macOS 的 CGPoint / CGSize 均为两个 CGFloat。
        let mut pair = [0.0_f64; 2];
        unsafe {
            if !matches!(kind, 1 | 2) || CFGetTypeID(self.0) != AXValueGetTypeID()
                || AXValueGetType(self.0) != kind
                || AXValueGetValue(self.0, kind, pair.as_mut_ptr().cast()) == 0
            {
                return None;
            }
        }
        pair.iter().all(|v| v.is_finite()).then_some(pair)
    }
}

struct Element(Owned);

impl Element {
    fn raw(&self) -> Ref {
        self.0.0
    }

    fn same(&self, other: &Self) -> bool {
        unsafe { CFEqual(self.raw(), other.raw()) != 0 }
    }

    fn identity(&self) -> usize {
        unsafe { CFHash(self.raw()) }
    }

    fn pid(&self) -> Option<i32> {
        let mut pid = 0;
        (unsafe { AXUIElementGetPid(self.raw(), &mut pid) } == 0 && pid > 0).then_some(pid)
    }

    fn attr(&self, name: &str, end: Instant) -> Option<Owned> {
        if Instant::now() >= end {
            return None;
        }
        let key = Owned::key(name)?;
        let mut out = ptr::null();
        unsafe {
            if AXUIElementCopyAttributeValue(self.raw(), key.0, &mut out) != 0 {
                return None;
            }
            Owned::take(out)
        }
    }

    fn flag(&self, name: &str, end: Instant) -> bool {
        self.attr(name, end).and_then(|v| v.flag()).unwrap_or(false)
    }

    fn bounds(&self, end: Instant) -> Option<[i32; 4]> {
        let [x, y] = self.attr("AXPosition", end)?.geometry(1)?;
        let [w, h] = self.attr("AXSize", end)?.geometry(2)?;
        if w <= 0.0 || h <= 0.0 {
            return None;
        }
        let x0 = x.floor() as i64;
        let y0 = y.floor() as i64;
        let width = ((x + w).ceil() as i64).checked_sub(x0)?;
        let height = ((y + h).ceil() as i64).checked_sub(y0)?;
        if width <= 0 || height <= 0 {
            return None;
        }
        Some([x0.try_into().ok()?, y0.try_into().ok()?, width.try_into().ok()?, height.try_into().ok()?])
    }
}

// 系统对象的超时是进程级设置，退出时恢复默认值。
struct Timeout<'a>(&'a Element);

impl Drop for Timeout<'_> {
    fn drop(&mut self) {
        unsafe { AXUIElementSetMessagingTimeout(self.0.raw(), 0.0); }
    }
}

fn hit_path(system: &Element, window: &Element, point: (i32, i32), end: Instant) -> Vec<Element> {
    let mut path = Vec::new();
    let mut out = ptr::null();
    let (x, y) = point;
    if Instant::now() >= end || unsafe {
        AXUIElementCopyElementAtPosition(system.raw(), x as f32, y as f32, &mut out)
    } != 0 {
        return path;
    }
    let mut next = unsafe { Owned::take(out) }.and_then(Owned::element);
    for _ in 0..=MAX_DEPTH {
        let Some(el) = next else { break };
        if el.same(window) {
            path.push(el);
            return path;
        }
        next = el.attr("AXParent", end).and_then(Owned::element);
        path.push(el);
    }
    // 未确认属于聚焦窗口时，不按矩形推断命中。
    Vec::new()
}

struct Tree {
    end: Instant,
    prefix: String,
    path: Vec<Element>,
    seen: HashSet<usize>,
    visits: usize,
    nodes: Vec<Node>,
}

impl Tree {
    fn full(&self) -> bool {
        self.visits >= MAX_VISITS || self.nodes.len() >= MAX_NODES || Instant::now() >= self.end
    }

    fn visit(&mut self, el: &Element, parent: Option<&str>, depth: usize) {
        let end = self.end;
        let identity = el.identity();
        if !self.seen.insert(identity) || el.flag("AXHidden", end) {
            return;
        }
        let Some(role) = el.attr("AXRole", end).and_then(|v| v.text()) else { return };
        let subrole = el.attr("AXSubrole", end).and_then(|v| v.text());
        let secure = |s: &str| s.contains("Secure") || s.contains("Password");
        if secure(&role) || subrole.as_deref().is_some_and(secure) || el.flag("AXProtectedContent", end) {
            return;
        }

        let id = format!("{}:{identity:x}", self.prefix);
        let parent = if let Some(bounds) = el.bounds(end) {
            let name = ["AXTitle", "AXDescription"]
                .iter().find_map(|key| el.attr(key, end)?.text()).unwrap_or_default();
            self.nodes.push(Node {
                id: id.clone(),
                parent: parent.map(str::to_owned),
                role,
                name,
                bounds,
                enabled: el.attr("AXEnabled", end).and_then(|v| v.flag()).unwrap_or(true),
                focused: el.flag("AXFocused", end),
                hit: self.path.iter().any(|target| el.same(target)),
            });
            Some(id.as_str())
        } else {
            parent
        };
        if depth >= MAX_DEPTH || self.full() {
            return;
        }
        let Some(key) = Owned::key("AXChildren") else { return };
        let mut index = 0;
        while !self.full() {
            let limit = (MAX_VISITS - self.visits).min(32) as isize;
            let mut out = ptr::null();
            let status = unsafe {
                AXUIElementCopyAttributeValues(el.raw(), key.0, index, limit, &mut out)
            };
            if status != 0 { break; }
            let Some(array) = (unsafe { Owned::take(out) }) else { break };
            if unsafe { CFGetTypeID(array.0) != CFArrayGetTypeID() } { break; }
            let count = unsafe { CFArrayGetCount(array.0) }.min(limit);
            for i in 0..count {
                if self.full() { return; }
                self.visits += 1;
                let child = unsafe {
                    let raw = CFArrayGetValueAtIndex(array.0, i);
                    if raw.is_null() { continue; }
                    Owned::take(CFRetain(raw)).and_then(Owned::element)
                };
                if let Some(child) = child {
                    self.visit(&child, parent, depth + 1);
                }
            }
            if count < limit { break; }
            index += count;
        }
    }
}

static SCAN: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn focused_pid() -> Option<i32> {
    let system = unsafe { Owned::take(AXUIElementCreateSystemWide()) }
        .and_then(Owned::element)?;
    if unsafe { AXUIElementSetMessagingTimeout(system.raw(), RPC_SECONDS) } != 0 {
        return None;
    }
    let _timeout = Timeout(&system);
    let app = system.attr("AXFocusedApplication", Instant::now() + BUDGET)
        .and_then(Owned::element)?;
    app.pid()
}

pub(super) fn scan(hit: Option<(i32, i32)>) -> Result<Vec<Node>, String> {
    if !platform::has_input_permission() {
        return Err(platform::input_permission_hint());
    }
    // 涉及本进程窗口时 AX 会在调用线程同步回调 Electron 的无障碍实现
    // （Chromium 要求主线程），后台线程触发 SIGTRAP 闪退，整体切到主线程。
    let self_pid = std::process::id() as i32;
    let touches_self = focused_pid() == Some(self_pid)
        || hit.is_some_and(|(x, y)| super::super::window::point_owned_by_self(x, y));
    if touches_self {
        return platform::run_on_main(move || scan_inner(hit));
    }
    scan_inner(hit)
}

fn scan_inner(hit: Option<(i32, i32)>) -> Result<Vec<Node>, String> {
    if !platform::has_input_permission() {
        return Err(platform::input_permission_hint());
    }
    let _lock = SCAN.try_lock().map_err(|_| "Accessibility scan already running")?;
    let end = Instant::now() + BUDGET;
    let system = unsafe { Owned::take(AXUIElementCreateSystemWide()) }
        .and_then(Owned::element).ok_or("Cannot create system accessibility element")?;
    if unsafe { AXUIElementSetMessagingTimeout(system.raw(), RPC_SECONDS) } != 0 {
        return Err("Cannot set accessibility timeout".into());
    }
    let _timeout = Timeout(&system);
    let app = system.attr("AXFocusedApplication", end).and_then(Owned::element)
        .ok_or("No focused application")?;
    if app.flag("AXHidden", end) {
        return Ok(Vec::new());
    }
    let window = app.attr("AXFocusedWindow", end).and_then(Owned::element)
        .ok_or("No focused window")?;
    let pid = app.pid().ok_or("Cannot identify focused application")?;
    if window.pid() != Some(pid) {
        return Err("Focused window does not belong to focused application".into());
    }
    if window.flag("AXMinimized", end) {
        return Ok(Vec::new());
    }
    let mut tree = Tree {
        end,
        prefix: format!("mac:{pid}:{:x}", window.identity()),
        path: hit.map(|p| hit_path(&system, &window, p, end)).unwrap_or_default(),
        seen: HashSet::new(),
        visits: 1,
        nodes: Vec::new(),
    };
    if let Some(point) = hit {
        // 复核只读命中路径，不重新遍历整棵树。
        let mut parent = None;
        let path = std::mem::take(&mut tree.path);
        for element in path.iter().rev() {
            let before = tree.nodes.len();
            tree.visit(element, parent.as_deref(), MAX_DEPTH);
            if tree.nodes.len() > before {
                let node = &mut tree.nodes[before];
                node.hit = true;
                parent = Some(node.id.clone());
            }
        }
        let current = hit_path(&system, &window, point, end);
        if current.is_empty() || !path.iter().map(Element::identity).eq(current.iter().map(Element::identity)) {
            return Err("Target changed or scan timed out. Capture again.".into());
        }
    } else {
        tree.visit(&window, None, 0);
    }
    if tree.nodes.is_empty() && Instant::now() >= end {
        return Err("Accessibility scan timed out".into());
    }
    Ok(tree.nodes)
}

const CHANGED: &str = "Window or element changed, unavailable or ambiguous. Capture again.";
const LIMIT: &str = "Cannot verify the complete accessibility tree within scan limits";
type WindowId = unsafe extern "C" fn(Ref, *mut u32) -> i32;
type Checked<T> = Result<T, &'static str>;

#[link(name = "System", kind = "dylib")]
unsafe extern "C" {
    fn dlsym(handle: *mut c_void, name: *const std::ffi::c_char) -> *mut c_void;
}

fn window_id_api() -> Checked<WindowId> {
    // Darwin RTLD_DEFAULT；私有符号不可用时不猜测窗口。
    let symbol = unsafe { dlsym(-2isize as *mut c_void, c"_AXUIElementGetWindow".as_ptr()) };
    if symbol.is_null() {
        return Err("Exact AX window identification unavailable");
    }
    Ok(unsafe { std::mem::transmute::<*mut c_void, WindowId>(symbol) })
}

fn deadline(end: Instant) -> Checked<()> {
    (Instant::now() < end).then_some(()).ok_or(LIMIT)
}

impl Element {
    fn window_id(&self, api: WindowId, end: Instant) -> Checked<u32> {
        deadline(end)?;
        let mut id = 0;
        if unsafe { api(self.raw(), &mut id) } != 0 || id == 0 {
            return Err(CHANGED);
        }
        Ok(id)
    }

    // 仅区分属性不支持、无值和真正的通信错误。
    fn checked(&self, name: &str, end: Instant) -> Checked<Option<Owned>> {
        deadline(end)?;
        let key = Owned::key(name).ok_or(CHANGED)?;
        let mut out = ptr::null();
        match unsafe { AXUIElementCopyAttributeValue(self.raw(), key.0, &mut out) } {
            0 => unsafe { Owned::take(out) }.map(Some).ok_or(CHANGED),
            -25205 | -25212 => Ok(None),
            _ => Err(CHANGED),
        }
    }

    fn boolean(&self, name: &str, end: Instant) -> Checked<Option<bool>> {
        self.checked(name, end)?.map(|v| v.flag().ok_or(CHANGED)).transpose()
    }

    fn label(&self, name: &str, end: Instant) -> Checked<String> {
        let Some(value) = self.checked(name, end)? else { return Ok(String::new()) };
        if unsafe { CFGetTypeID(value.0) != CFStringGetTypeID() } {
            return Err(CHANGED);
        }
        Ok(value.text().unwrap_or_default())
    }

    fn visible_role(&self, end: Instant) -> Checked<Option<String>> {
        if self.boolean("AXHidden", end)? == Some(true)
            || self.boolean("AXProtectedContent", end)? == Some(true)
        {
            return Ok(None);
        }
        let role = self.label("AXRole", end)?;
        let sub = self.label("AXSubrole", end)?;
        for tag in [&role, &sub] {
            let tag = tag.to_ascii_lowercase();
            if tag.contains("secure") || tag.contains("password") || tag.contains("protected") {
                return Ok(None);
            }
        }
        Ok((!role.is_empty()).then_some(role))
    }

    fn page(&self, name: &str, index: isize, limit: isize, end: Instant) -> Checked<Vec<Element>> {
        deadline(end)?;
        let key = Owned::key(name).ok_or(CHANGED)?;
        let mut out = ptr::null();
        let paged = unsafe { AXUIElementCopyAttributeValues(self.raw(), key.0, index, limit, &mut out) } == 0;
        if !paged {
            // 区间读取在多数元素上返回 -25201，退回整取数组再本地切片。
            let mut full = ptr::null();
            if unsafe { AXUIElementCopyAttributeValue(self.raw(), key.0, &mut full) } != 0 {
                if name == "AXChildren" { return Ok(Vec::new()); }
                return Err(CHANGED);
            }
            out = full;
        }
        let array = unsafe { Owned::take(out) }.ok_or(CHANGED)?;
        if unsafe { CFGetTypeID(array.0) != CFArrayGetTypeID() } {
            return Err(CHANGED);
        }
        let count = unsafe { CFArrayGetCount(array.0) };
        let (start, stop) = if paged {
            if !(0..=limit).contains(&count) { return Err(CHANGED); }
            (0, count)
        } else {
            if count < 0 { return Err(CHANGED); }
            (index.min(count), (index + limit).min(count))
        };
        (start..stop).map(|i| {
            let raw = unsafe { CFArrayGetValueAtIndex(array.0, i) };
            if raw.is_null() { return Err(CHANGED); }
            unsafe { Owned::take(CFRetain(raw)) }.and_then(Owned::element).ok_or(CHANGED)
        }).collect()
    }
}

struct Scope {
    app: Element,
    window: Element,
    api: WindowId,
    pid: i32,
    id: u32,
    end: Instant,
}

impl Scope {
    fn select(pid: i32, id: u32, end: Instant) -> Checked<Self> {
        let api = window_id_api()?;
        let app = unsafe { Owned::take(AXUIElementCreateApplication(pid)) }
            .and_then(Owned::element).ok_or(CHANGED)?;
        if app.pid() != Some(pid) || app.boolean("AXHidden", end)? != Some(false) {
            return Err(CHANGED);
        }
        let mut found = None;
        let mut index = 0;
        loop {
            let windows = app.page("AXWindows", index, 64, end)?;
            let count = windows.len();
            for window in windows {
                if window.pid() != Some(pid) { return Err(CHANGED); }
                if window.window_id(api, end)? == id && found.replace(window).is_some() {
                    return Err(CHANGED);
                }
            }
            if count < 64 { break; }
            index += 64;
            if index > 256 { return Err(LIMIT); }
        }
        let scope = Self { app, window: found.ok_or(CHANGED)?, api, pid, id, end };
        scope.validate()?;
        Ok(scope)
    }

    fn validate(&self) -> Checked<()> {
        if self.app.boolean("AXHidden", self.end)? != Some(false)
            || self.window.pid() != Some(self.pid)
            || self.window.window_id(self.api, self.end)? != self.id
            || self.window.boolean("AXMinimized", self.end)? != Some(false)
            || self.window.visible_role(self.end)?.as_deref() != Some("AXWindow")
        {
            return Err(CHANGED);
        }
        Ok(())
    }

    fn belongs(&self, el: &Element) -> Checked<bool> {
        if el.pid() != Some(self.pid) { return Ok(false); }
        if el.same(&self.window) { return Ok(true); }
        // 无该属性时以父链是否回到窗口为准，避免漏掉不支持 AXWindow 的控件。
        Ok(match el.checked("AXWindow", self.end)? {
            Some(window) => window.element().is_some_and(|w| w.same(&self.window)),
            None => true,
        })
    }

    fn key(&self, el: &Element) -> String {
        format!("mac:{}:{}:{:x}:{:x}", self.pid, self.id, self.window.identity(), el.identity())
    }

    fn node(&self, el: &Element, role: String, parent: Option<&str>) -> Checked<Option<Node>> {
        let Some(bounds) = el.bounds(self.end) else { return Ok(None) };
        let mut name = el.label("AXTitle", self.end)?;
        if name.is_empty() { name = el.label("AXDescription", self.end)?; }
        Ok(Some(Node {
            id: self.key(el), parent: parent.map(str::to_owned), role, name, bounds,
            enabled: el.boolean("AXEnabled", self.end)? == Some(true),
            focused: el.flag("AXFocused", self.end), hit: false,
        }))
    }

    fn verify(&self, el: &Element, expected: &Node) -> Checked<()> {
        self.validate()?;
        if !expected.enabled || el.same(&self.window) { return Err(CHANGED); }
        let mut parent = None;
        let mut next = el.attr("AXParent", self.end).and_then(Owned::element);
        for _ in 0..MAX_DEPTH {
            let ancestor = next.take().ok_or(CHANGED)?;
            if !self.belongs(&ancestor)? || ancestor.visible_role(self.end)?.is_none() {
                return Err(CHANGED);
            }
            if parent.is_none() && ancestor.bounds(self.end).is_some() {
                parent = Some(self.key(&ancestor));
            }
            if ancestor.same(&self.window) {
                let role = el.visible_role(self.end)?.ok_or(CHANGED)?;
                let now = self.node(el, role, parent.as_deref())?.ok_or(CHANGED)?;
                if now.id != expected.id || now.parent != expected.parent || now.name != expected.name
                    || now.role != expected.role || now.bounds != expected.bounds || !now.enabled
                    || !self.belongs(el)?
                {
                    return Err(CHANGED);
                }
                return deadline(self.end);
            }
            next = ancestor.attr("AXParent", self.end).and_then(Owned::element);
        }
        Err(CHANGED)
    }

    fn perform(&self, el: &Element, expected: &Node, text: Option<&str>) -> Checked<()> {
        let status = if let Some(text) = text {
            if !matches!(expected.role.as_str(), "AXTextField" | "AXTextArea") {
                return Err("Expected an ordinary editable text control");
            }
            let key = Owned::key("AXValue").ok_or(CHANGED)?;
            let value = Owned::key(text).ok_or(CHANGED)?;
            let mut writable = 0;
            self.verify(el, expected)?;
            if !matches!(el.label("AXSubrole", self.end)?.as_str(), "" | "AXSearchField")
                || el.boolean("AXEditable", self.end)? == Some(false)
                || el.boolean("AXReadOnly", self.end)? == Some(true)
                || unsafe { AXUIElementIsAttributeSettable(el.raw(), key.0, &mut writable) } != 0
                || writable == 0
            {
                return Err("Text control is not editable");
            }
            deadline(self.end)?;
            unsafe { AXUIElementSetAttributeValue(el.raw(), key.0, value.0) }
        } else {
            let press = Owned::key("AXPress").ok_or(CHANGED)?;
            self.verify(el, expected)?;
            unsafe { AXUIElementPerformAction(el.raw(), press.0) }
        };
        if status != 0 { return Err("AX action failed or timed out; outcome unknown"); }
        Ok(())
    }
}

struct ScopedTree<'a> {
    scope: &'a Scope,
    expected: Option<&'a Node>,
    target: Option<Element>,
    seen: HashSet<usize>,
    nodes: Vec<Node>,
}

impl ScopedTree<'_> {
    fn visit(&mut self, el: &Element, parent: Option<&str>, depth: usize) -> Checked<()> {
        let scope = self.scope;
        deadline(scope.end)?;
        if depth > MAX_DEPTH || self.seen.len() >= MAX_VISITS || self.nodes.len() >= MAX_NODES {
            return Err(LIMIT);
        }
        // 同一元素可能被多处引用（如 Chromium 的 AXCell），去重跳过。
        if !self.seen.insert(el.identity()) {
            return Ok(());
        }
        if !scope.belongs(el)? { return Ok(()); }
        let Some(role) = el.visible_role(scope.end)? else { return Ok(()) };
        let mut parent = parent.map(str::to_owned);
        if let Some(node) = scope.node(el, role, parent.as_deref())? {
            if let Some(expected) = self.expected.filter(|e| e.id == node.id) {
                if self.target.is_some() || !expected.enabled || !node.enabled
                    || node.parent != expected.parent || node.role != expected.role
                    || node.name != expected.name || node.bounds != expected.bounds
                {
                    return Err(CHANGED);
                }
                self.target = Some(unsafe { Owned::take(CFRetain(el.raw())) }
                    .and_then(Owned::element).ok_or(CHANGED)?);
            }
            parent = Some(node.id.clone());
            self.nodes.push(node);
        }
        let mut index = 0;
        loop {
            let children = el.page("AXChildren", index, 32, scope.end)?;
            for child in &children {
                self.visit(child, parent.as_deref(), depth + 1)?;
            }
            if children.len() < 32 { return Ok(()); }
            index += 32;
        }
    }
}

pub(super) fn scoped(
    pid: u32, id: u32, action: Option<(&Node, Option<&str>)>,
) -> Result<Vec<Node>, String> {
    // 本进程元素的 AX 调用会同步回调自身无障碍实现，须在主线程执行。
    if pid == std::process::id() {
        return platform::run_on_main(move || scoped_inner(pid, id, action));
    }
    scoped_inner(pid, id, action)
}

fn scoped_inner(
    pid: u32, id: u32, action: Option<(&Node, Option<&str>)>,
) -> Result<Vec<Node>, String> {
    if !platform::has_input_permission() { return Err(platform::input_permission_hint()); }
    let pid = i32::try_from(pid).map_err(|_| CHANGED)?;
    if pid == 0 || id == 0 { return Err(CHANGED.into()); }
    let _lock = SCAN.try_lock().map_err(|_| "Accessibility scan already running")?;
    let end = Instant::now() + BUDGET;
    let system = unsafe { Owned::take(AXUIElementCreateSystemWide()) }
        .and_then(Owned::element).ok_or(CHANGED)?;
    if unsafe { AXUIElementSetMessagingTimeout(system.raw(), RPC_SECONDS) } != 0 {
        return Err("Cannot set accessibility timeout".into());
    }
    let _timeout = Timeout(&system);
    let scope = Scope::select(pid, id, end)?;
    let mut tree = ScopedTree {
        scope: &scope, expected: action.map(|a| a.0), target: None,
        seen: HashSet::new(), nodes: Vec::new(),
    };
    let result = tree.visit(&scope.window, None, 0);
    if let Some((expected, text)) = action {
        // 目标已定位时，超出遍历上限不影响本次动作校验。
        if let Err(reason) = result {
            if reason != LIMIT || tree.target.is_none() { return Err(reason.into()); }
        }
        scope.perform(tree.target.as_ref().ok_or(CHANGED)?, expected, text)?;
        return Ok(Vec::new());
    }
    if let Err(reason) = result {
        if reason != LIMIT || tree.nodes.is_empty() { return Err(reason.into()); }
    }
    Ok(tree.nodes)
}
