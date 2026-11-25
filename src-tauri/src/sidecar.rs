//! Python Sidecar 探针：定位解释器与工作脚本，并构造不弹控制台的子进程。

use std::path::PathBuf;
use std::process::Command;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

/// Windows 下隐藏控制台窗口
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 依次尝试 py -3 / python / python3，返回可用的启动命令（含附加参数）
pub fn python_launcher() -> Option<Vec<String>> {
    static CACHE: OnceLock<Option<Vec<String>>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let candidates: Vec<Vec<String>> = vec![
                vec!["py".to_string(), "-3".to_string()],
                vec!["python".to_string()],
                vec!["python3".to_string()],
            ];
            for candidate in candidates {
                let mut cmd = Command::new(&candidate[0]);
                cmd.args(&candidate[1..])
                    .arg("-c")
                    .arg("import sys; print(sys.version_info[0])");
                hide_console(&mut cmd);
                if let Ok(output) = cmd.output() {
                    if output.status.success() {
                        return Some(candidate);
                    }
                }
            }
            None
        })
        .clone()
}

/// 定位 planner_worker.py：环境变量 → 开发目录 → 打包资源目录
pub fn script_path(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("PLANNER_SIDECAR") {
        let path = PathBuf::from(custom);
        if path.exists() {
            return Some(path);
        }
    }

    if let Some(path) = dev_script_path() {
        return Some(path);
    }

    if let Ok(dir) = app.path().resource_dir() {
        for candidate in [dir.join("sidecar/planner_worker.py"), dir.join("planner_worker.py")] {
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 开发目录下的工作脚本（单测与 script_path 共用）
pub fn dev_script_path() -> Option<PathBuf> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let candidates = [
        manifest.join("../sidecar/planner_worker.py"),
        manifest.join("sidecar/planner_worker.py"),
        PathBuf::from("sidecar/planner_worker.py"),
    ];
    for candidate in candidates {
        if candidate.exists() {
            return Some(candidate.canonicalize().unwrap_or(candidate));
        }
    }
    None
}

/// 构造指向工作脚本的子进程命令
pub fn build_command(launcher: &[String], script: &PathBuf) -> Command {
    let mut cmd = Command::new(&launcher[0]);
    if launcher.len() > 1 {
        cmd.args(&launcher[1..]);
    }
    cmd.arg(script);
    hide_console(&mut cmd);
    cmd
}

pub fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}