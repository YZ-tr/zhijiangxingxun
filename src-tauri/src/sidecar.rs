//! Sidecar 探针：定位 Python 解释器与引擎脚本，构造不弹控制台的子进程。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

/// Windows 下隐藏控制台黑框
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
                let mut command = Command::new(&candidate[0]);
                command
                    .args(&candidate[1..])
                    .arg("-c")
                    .arg("import sys; print(sys.version_info[0])");
                hide_console(&mut command);
                if let Ok(output) = command.output() {
                    if output.status.success() {
                        return Some(candidate);
                    }
                }
            }
            None
        })
        .clone()
}

/// 真实计算用的 Python —— 解析顺序：
/// 1. 环境变量 `PLANNER_PYTHON`（显式指定，最高优先级）
/// 2. **安装包自带的便携运行时** `<resource_dir>/sidecar/python/python.exe`
/// 3. 开发机上的 `final/final-codes/.venv`（`CARGO_MANIFEST_DIR` 是编译期常量，
///    这条只对编译它的那台机器有效）
/// 4. `sidecar/.venv`
/// 5. 系统解释器
///
/// 只有真正能 `import numpy, skyfield` 的候选才会被采纳。
#[allow(dead_code)] // 无 AppHandle 场景（单测）用；应用内一律走 engine_python_for
pub fn engine_python() -> Option<Vec<String>> {
    static CACHE: OnceLock<Option<Vec<String>>> = OnceLock::new();
    CACHE.get_or_init(|| resolve_engine_python(None)).clone()
}

/// 安装后的应用走这个入口：能命中随包分发的便携 Python，不再依赖用户机器上的环境。
pub fn engine_python_for(app: &AppHandle) -> Option<Vec<String>> {
    static CACHE: OnceLock<Option<Vec<String>>> = OnceLock::new();
    CACHE
        .get_or_init(|| resolve_engine_python(app.path().resource_dir().ok().as_deref()))
        .clone()
}

fn resolve_engine_python(resource_dir: Option<&Path>) -> Option<Vec<String>> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(custom) = std::env::var("PLANNER_PYTHON") {
        candidates.push(PathBuf::from(custom));
    }
    // 安装包里的便携运行时
    if let Some(dir) = resource_dir {
        candidates.push(dir.join("sidecar/python/python.exe"));
        candidates.push(dir.join("python/python.exe"));
    }
    // 开发机的 venv（安装到别处后这两条自然失效）
    candidates.push(manifest.join("../../../final/final-codes/.venv/Scripts/python.exe"));
    candidates.push(manifest.join("../sidecar/.venv/Scripts/python.exe"));
    candidates.push(manifest.join("../../../final/final-codes/.venv/bin/python"));
    candidates.push(manifest.join("../sidecar/.venv/bin/python"));

    for candidate in candidates {
        if !candidate.exists() {
            continue;
        }
        let mut command = Command::new(&candidate);
        command.arg("-c").arg("import numpy, skyfield");
        hide_console(&mut command);
        if let Ok(output) = command.output() {
            if output.status.success() {
                return Some(vec![candidate.to_string_lossy().to_string()]);
            }
        }
    }
    // 都没有时退回系统解释器；引擎会明确报错缺依赖
    python_launcher()
}

/// 开发目录下的引擎脚本（单测与 engine_script 共用）
pub fn engine_script_path() -> Option<PathBuf> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let candidates = [
        manifest.join("../sidecar/main_engine.py"),
        manifest.join("sidecar/main_engine.py"),
        PathBuf::from("sidecar/main_engine.py"),
    ];
    for candidate in candidates {
        if candidate.exists() {
            return Some(candidate.canonicalize().unwrap_or(candidate));
        }
    }
    None
}

/// 定位 main_engine.py：环境变量 → 开发目录 → 打包资源目录
pub fn engine_script(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("PLANNER_ENGINE") {
        let path = PathBuf::from(custom);
        if path.exists() {
            return Some(path);
        }
    }
    if let Some(path) = engine_script_path() {
        return Some(path);
    }
    if let Ok(dir) = app.path().resource_dir() {
        for candidate in [
            dir.join("sidecar/main_engine.py"),
            dir.join("main_engine.py"),
        ] {
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 单星轨迹脚本 satellite_track.py：环境变量 → 开发目录 → 打包资源目录
pub fn track_script_path() -> Option<PathBuf> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    for candidate in [
        manifest.join("../sidecar/satellite_track.py"),
        manifest.join("sidecar/satellite_track.py"),
        PathBuf::from("sidecar/satellite_track.py"),
    ] {
        if candidate.exists() {
            return Some(candidate.canonicalize().unwrap_or(candidate));
        }
    }
    None
}

pub fn track_script(app: &AppHandle) -> Option<PathBuf> {
    if let Some(path) = track_script_path() {
        return Some(path);
    }
    if let Ok(dir) = app.path().resource_dir() {
        for candidate in [
            dir.join("sidecar/satellite_track.py"),
            dir.join("satellite_track.py"),
        ] {
            if candidate.exists() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 构造指向引擎脚本的子进程命令
pub fn build_command(launcher: &[String], script: &PathBuf) -> Command {
    let mut command = Command::new(&launcher[0]);
    if launcher.len() > 1 {
        command.args(&launcher[1..]);
    }
    command.arg(script);
    hide_console(&mut command);
    command
}

pub fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = command;
    }
}