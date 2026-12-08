use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::{is_git_repo, run_git};

/// 添加工作区目录前的 Git 环境探测结果。
#[napi(object)]
pub struct WorkspaceGitState {
    /// git 可执行文件能否在当前 shell 环境运行。
    pub git_available: bool,
    /// 目录本身是否已是 Git 仓库（与 Git 面板的判定一致）。
    pub is_repository: bool,
}

pub fn inspect_workspace_git(path: &str) -> Result<WorkspaceGitState> {
    Ok(WorkspaceGitState {
        // --version 不读取仓库内容，只验证 git 是否可执行。
        git_available: run_git(path, &["--version"]).is_ok(),
        is_repository: is_git_repo(path),
    })
}

/// 初始化仓库；目录已是仓库时保持原样，不做重复初始化。
pub fn init_workspace_git_repository(path: &str) -> Result<()> {
    if is_git_repo(path) {
        return Ok(());
    }
    run_git(path, &["init"])?;
    Ok(())
}
