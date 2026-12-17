// 仅用于原生集成测试。Windows 的已知目录不随 USERPROFILE 变化；隔离副本编译时
// 替换 home 解析并导出无副作用路径证明，生产代码、正式 target 与安装包均不变。
import { spawnSync } from "node:child_process";
import {
  cpSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const root = fileURLToPath(new URL("../", import.meta.url));
const temp = join(root, "native", "target", "comfy-qa");
mkdirSync(temp, { recursive: true });
const qa = mkdtempSync(join(temp, "comfy-native-src-"));
const target = join(temp, "comfy-test-target");
try {
  for (const name of ["src", "crates", "Cargo.toml", "Cargo.lock", "build.rs"])
    cpSync(join(root, "native", name), join(qa, name), { recursive: true });
  let count = 0;
  for (const name of readdirSync(qa, { recursive: true }).filter((p) =>
    p.endsWith(".rs"),
  )) {
    const file = join(qa, name),
      code = readFileSync(file, "utf8");
    const patched = code.replaceAll(
      "dirs_next::home_dir()",
      'std::env::current_dir().ok().map(|dir| dir.join("home"))',
    );
    if (patched !== code) {
      writeFileSync(file, patched);
      count++;
    }
  }
  assert(count > 0);
  const paths = readFileSync(
    join(qa, "crates/snow-support/src/app_paths.rs"),
    "utf8",
  );
  assert(paths.includes('dir.join("home")') && !paths.includes("home_dir()"));
  appendFileSync(
    join(qa, "crates/snow-exports/src/api_exports.rs"),
    `
#[napi]
pub fn comfy_test_storage_root() -> napi::Result<String> {
    Ok(snow_support::app_paths::app_storage_dir()?.to_string_lossy().into_owned())
}
`,
  );
  const built = spawnSync(
    "cargo",
    [
      "build",
      "--locked",
      "--offline",
      "--manifest-path",
      join(qa, "Cargo.toml"),
      "--target-dir",
      target,
      "-p",
      "snow_native",
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || "3",
        SNOW_DISABLE_SCCACHE: "1",
      },
    },
  );
  if (built.error) throw built.error;
  assert.equal(built.status, 0, "isolated native build failed");
  const lib =
    process.platform === "win32"
      ? "snow_native.dll"
      : process.platform === "darwin"
        ? "libsnow_native.dylib"
        : "libsnow_native.so";
  copyFileSync(join(target, "debug", lib), join(temp, "comfy-isolated.node"));
  console.log(
    "Isolated debug binding ready; run node scripts/check-comfy-native-roundtrip.mjs",
  );
} finally {
  rmSync(qa, { recursive: true, force: true, maxRetries: 3 });
}
