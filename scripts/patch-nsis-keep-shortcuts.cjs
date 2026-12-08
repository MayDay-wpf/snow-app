/**
 * 给 electron-builder 的 NSIS 模板打补丁：覆盖升级时保留 Windows 任务栏固定项（issue #370）。
 *
 * 背景
 * ----
 * electron-builder 的卸载器在未收到 `--keep-shortcuts` 参数时，会执行
 * `WinShell::UninstShortcut`（内部调用 IStartMenuPinnedList::RemoveFromList），
 * 把开始菜单与任务栏的固定项一起移除；`WinShell::UninstAppUserModelId` 还会清掉 JumpList。
 * 上游记录：electron-userland/electron-builder#926、#2514（后者至今仍有人复现）。
 *
 * 安装器是否给旧卸载器传 `--keep-shortcuts`，取决于
 * templates/nsis/include/installUtil.nsh 里的 setIsTryToKeepShortcuts 宏。该模板为了支持
 * 「升级时可改安装目录」，在定义了 allowToChangeInstallationDirectory 且本次运行没有
 * `--updated`（即用户手动双击新 Setup）时，直接把 keepShortcuts 机制关掉。
 *
 * 本项目需要保留「安装时可选目录」（package.json → build.nsis.allowToChangeInstallationDirectory），
 * 于是用户每次手动运行新 Setup 覆盖安装，任务栏固定项都会被清掉——这正是 #370。
 *
 * 补丁内容
 * --------
 * 把「非 --updated 就关闭」收紧为「非 --updated 且安装目录里没有上一版可执行文件时才关闭」。
 * $INSTDIR 下已存在 <productFilename>.exe 说明本次是覆盖升级，继续走 keepShortcuts；
 * 全新安装、或用户把目录换到别处时保持原有行为（由卸载器清掉指向旧 exe 的固定项）。
 *
 * 后续仍有两道兜底，补丁不会放宽到危险范围：
 * - installSection.nsh 二次校验：注册表 Software\<appGuid> 的 KeepShortcuts=true 且 $appExe 存在，
 *   才真正给旧卸载器传 --keep-shortcuts；
 * - 只有旧卸载器支持该参数（electron-builder 2017 起）才生效，否则照旧重建快捷方式。
 *
 * 维护须知
 * --------
 * 本脚本改的是 node_modules 内的第三方模板，必须在安装依赖（postinstall）以及产出 Windows
 * 安装包之前执行。electron-builder 升级后若模板文本变化，脚本会报错退出并提示更新下面的
 * ORIGINAL 片段，避免补丁静默失效、issue #370 悄悄复发。
 */

const fs = require("node:fs");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..");
const TEMPLATE_RELATIVE = path.join(
  "templates",
  "nsis",
  "include",
  "installUtil.nsh",
);
const PATCH_MARKER = "snow-app keep-shortcuts patch";

// electron-builder 26.18.1 的原始宏，逐行匹配；模板升级导致不匹配时应显式报错。
const ORIGINAL = [
  "!macro setIsTryToKeepShortcuts",
  '  StrCpy $isTryToKeepShortcuts "true"',
  "  !ifdef allowToChangeInstallationDirectory",
  "    ${ifNot} ${isUpdated}",
  '      StrCpy $isTryToKeepShortcuts "false"',
  "    ${endIf}",
  "  !endif",
  "!macroend",
].join("\n");

const PATCHED = [
  "!macro setIsTryToKeepShortcuts",
  '  StrCpy $isTryToKeepShortcuts "true"',
  "  !ifdef allowToChangeInstallationDirectory",
  "    ${ifNot} ${isUpdated}",
  `      # ${PATCH_MARKER}: 覆盖升级时安装目录里已有上一版可执行文件，`,
  "      # 按升级处理以保留开始菜单/任务栏固定项；换目录或全新安装仍重建快捷方式。",
  '      ${ifNot} ${FileExists} "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"',
  '        StrCpy $isTryToKeepShortcuts "false"',
  "      ${endIf}",
  "    ${endIf}",
  "  !endif",
  "!macroend",
].join("\n");

function collectTargets() {
  const targets = new Set();

  const direct = path.join(
    projectRoot,
    "node_modules",
    "app-builder-lib",
    TEMPLATE_RELATIVE,
  );
  if (fs.existsSync(direct)) {
    targets.add(direct);
  }

  // pnpm 布局：真实文件位于 node_modules/.pnpm/app-builder-lib@<ver>/node_modules
  const pnpmDir = path.join(projectRoot, "node_modules", ".pnpm");
  if (fs.existsSync(pnpmDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(pnpmDir);
    } catch {
      entries = [];
    }
    for (const item of entries) {
      if (!item.startsWith("app-builder-lib@")) {
        continue;
      }
      const candidate = path.join(
        pnpmDir,
        item,
        "node_modules",
        "app-builder-lib",
        TEMPLATE_RELATIVE,
      );
      if (fs.existsSync(candidate)) {
        targets.add(candidate);
      }
    }
  }

  return targets;
}

const targets = collectTargets();
let patchedCount = 0;
let skippedCount = 0;
let failedCount = 0;

for (const file of targets) {
  const display = path.relative(projectRoot, file);
  const content = fs.readFileSync(file, "utf-8");

  if (content.includes(PATCH_MARKER)) {
    skippedCount++;
    continue;
  }

  if (!content.includes(ORIGINAL)) {
    failedCount++;
    console.error(
      `[patch-nsis-keep-shortcuts] 模板与预期不符，无法打补丁：${display}\n` +
        "  electron-builder 升级后 setIsTryToKeepShortcuts 可能已变化，\n" +
        "  请对照该文件更新 scripts/patch-nsis-keep-shortcuts.cjs 里的 ORIGINAL 片段。\n" +
        "  未打补丁时，手动运行新版 Setup 覆盖安装会再次清掉任务栏固定项（issue #370）。",
    );
    continue;
  }

  fs.writeFileSync(file, content.replace(ORIGINAL, PATCHED), "utf-8");
  patchedCount++;
  console.log(`[patch-nsis-keep-shortcuts] Patched ${display}`);
}

if (targets.size === 0) {
  console.warn(
    "[patch-nsis-keep-shortcuts] 未找到 app-builder-lib 的 NSIS 模板，已跳过（依赖未安装完整？）",
  );
} else if (patchedCount === 0 && skippedCount > 0 && failedCount === 0) {
  console.log(
    `[patch-nsis-keep-shortcuts] Already patched (${skippedCount} file(s))`,
  );
}

if (failedCount > 0) {
  process.exitCode = 1;
}
