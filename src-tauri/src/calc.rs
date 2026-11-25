//! 计算编排：Rust 负责启动 Python Sidecar / 内置模拟，并通过 Tauri Event 把进度推给前端。
//!
//! 事件契约（与前端 src/lib/backend.ts 一一对应）：
//!   calc-progress  { current, total, phase, elapsedMs, source }
//!   calc-finished  { total, elapsedMs, windows, score, planPath }
//!   calc-error     { message }
//!   calc-log       { level, message, source }

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::sidecar;

#[derive(Default)]
pub struct CalcState {
    pub running: Arc<AtomicBool>,
    pub cancelled: Arc<AtomicBool>,
    pub child: Arc<Mutex<Option<Child>>>,
}

/// calc-progress 事件载荷：只需 current / total，阶段与耗时由前端 Store 派生
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressPayload {
    pub current: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedPayload {
    pub total: u32,
    pub elapsed_ms: u64,
    pub windows: u32,
    pub score: f64,
    pub plan_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorPayload {
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPayload {
    pub level: String,
    pub message: String,
    pub source: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Constraints {
    pub min_elev_deg: f64,
    pub dwell_s: f64,
    pub guard_s: f64,
    pub max_dwell_s: f64,
    pub cooldown_hours: f64,
    pub max_simultaneous: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRequest {
    pub task_id: String,
    pub task_name: String,
    pub preset_id: String,
    pub window_count: u32,
    pub total_steps: u32,
    pub horizon_hours: u32,
    pub constraints: Constraints,
    pub weights: serde_json::Value,
    pub station_count: u32,
    pub sat_count: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentInfo {
    pub python_path: Option<String>,
    pub sidecar_path: Option<String>,
    pub platform: String,
    pub tauri: bool,
}

/// Sidecar 通过 stdout 输出的 JSON 行
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum WorkerMessage {
    Progress {
        current: u32,
        total: u32,
        /// 阶段文案：前端按进度自行派生，这里只保证解析兼容
        #[serde(default, rename = "phase")]
        _phase: String,
    },
    Log { level: String, message: String },
    Result { windows: u32, score: f64, out: Option<String> },
    Error { message: String },
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ExportRow {
    pub station: String,
    pub sat_id: String,
    pub start_utc: String,
    pub end_utc: String,
    pub dwell_s: f64,
    pub points: i64,
    pub score: f64,
}

fn emit_progress(app: &AppHandle, current: u32, total: u32) {
    let _ = app.emit("calc-progress", ProgressPayload { current, total });
}

fn emit_finished(app: &AppHandle, total: u32, elapsed_ms: u64, windows: u32, score: f64, plan_path: Option<String>) {
    let _ = app.emit(
        "calc-finished",
        FinishedPayload {
            total,
            elapsed_ms,
            windows,
            score,
            plan_path,
        },
    );
}

fn emit_error(app: &AppHandle, message: &str) {
    let _ = app.emit(
        "calc-error",
        ErrorPayload {
            message: message.to_string(),
        },
    );
}

fn emit_log(app: &AppHandle, level: &str, message: &str, source: &str) {
    let _ = app.emit(
        "calc-log",
        LogPayload {
            level: level.to_string(),
            message: message.to_string(),
            source: source.to_string(),
        },
    );
}

#[tauri::command]
pub fn probe_environment(app: AppHandle) -> EnvironmentInfo {
    EnvironmentInfo {
        python_path: sidecar::python_launcher().map(|launcher| launcher.join(" ")),
        sidecar_path: sidecar::script_path(&app).map(|path| path.to_string_lossy().to_string()),
        platform: format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH),
        tauri: true,
    }
}

/// 开发期自检：每秒推送一次伪进度，专门用于验证 Event 通道
#[tauri::command]
pub fn demo_progress(app: AppHandle, total: u32) -> Result<(), String> {
    thread::spawn(move || {
        let total = total.max(1);
        for step in 1..=total {
            thread::sleep(Duration::from_secs(1));
            emit_progress(&app, step, total);
        }
        emit_finished(&app, total, total as u64 * 1000, 342, 8241.6, None);
    });
    Ok(())
}

/// 需求 2·任务 3：Mock 计算。
/// 用 tauri::async_runtime::spawn 起异步任务，循环 100 次、每次 sleep 100 ms，
/// 通过 calc-progress 事件把 current / total 推给前端（前端 useCalcProgress 监听）。
#[tauri::command]
pub fn start_mock_calculation(app: AppHandle, state: State<'_, CalcState>) -> Result<(), String> {
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("已有计算任务在运行".to_string());
    }
    state.cancelled.store(false, Ordering::SeqCst);
    if let Ok(mut slot) = state.child.lock() {
        if let Some(child) = slot.as_mut() {
            let _ = child.kill();
        }
        *slot = None;
    }

    let running = state.running.clone();
    let cancelled = state.cancelled.clone();

    tauri::async_runtime::spawn(async move {
        const TOTAL: u32 = 100;
        let started = Instant::now();
        emit_log(&app, "info", "Mock 计算开始：100 步，每步 100 ms", "solver");
        for current in 1..=TOTAL {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if cancelled.load(Ordering::SeqCst) {
                emit_log(&app, "warn", "Mock 计算已被取消", "solver");
                running.store(false, Ordering::SeqCst);
                return;
            }
            emit_progress(&app, current, TOTAL);
        }
        emit_log(
            &app,
            "info",
            &format!("Mock 计算完成：{}/{}，用时 {:.1}s", TOTAL, TOTAL, started.elapsed().as_secs_f64()),
            "solver",
        );
        running.store(false, Ordering::SeqCst);
    });

    Ok(())
}

/// 开始规划：优先走 Python Sidecar，找不到解释器或脚本时回退到内置模拟
#[tauri::command]
pub fn start_planning(app: AppHandle, state: State<'_, CalcState>, request: PlanRequest) -> Result<(), String> {
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("已有规划任务在运行".to_string());
    }
    state.cancelled.store(false, Ordering::SeqCst);
    if let Ok(mut slot) = state.child.lock() {
        *slot = None;
    }

    let running = state.running.clone();
    let cancelled = state.cancelled.clone();
    let child_slot = state.child.clone();

    thread::spawn(move || {
        let started = Instant::now();
        emit_log(
            &app,
            "info",
            &format!(
                "收到规划请求：{}（{}）· 预设 {} · 时域 {} h · 窗口 {} · 站 {} · 星 {}",
                request.task_name,
                request.task_id,
                request.preset_id,
                request.horizon_hours,
                request.window_count,
                request.station_count,
                request.sat_count
            ),
            "solver",
        );

        let mut outcome = SidecarOutcome::NotAvailable;
        if let (Some(launcher), Some(script)) = (sidecar::python_launcher(), sidecar::script_path(&app)) {
            emit_log(
                &app,
                "info",
                &format!("启动 Sidecar：{} {}", launcher.join(" "), script.to_string_lossy()),
                "solver",
            );
            outcome = run_sidecar(&app, &launcher, &script, &request, &cancelled, &child_slot, started);
        } else {
            emit_log(&app, "warn", "未检测到 Python 解释器或 planner_worker.py", "solver");
        }

        if matches!(outcome, SidecarOutcome::NotAvailable) {
            emit_log(&app, "warn", "改用 Rust 内置模拟进度（界面与通信链路照常验证）", "demo");
            simulate(&app, &request, &cancelled, started);
        }

        running.store(false, Ordering::SeqCst);
    });

    Ok(())
}

#[tauri::command]
pub fn cancel_planning(state: State<'_, CalcState>) -> Result<(), String> {
    state.cancelled.store(true, Ordering::SeqCst);
    if let Ok(mut slot) = state.child.lock() {
        if let Some(child) = slot.as_mut() {
            let _ = child.kill();
        }
        *slot = None;
    }
    Ok(())
}

/// 导出当前视图为 CSV，写到应用数据目录并返回绝对路径
#[tauri::command]
pub fn export_result(app: AppHandle, rows: Vec<ExportRow>) -> Result<String, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("plans");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join(format!("schedule_{}.csv", unix_seconds()));
    let mut text = String::from("\u{feff}station,sat_id,start_utc,end_utc,dwell_s,points,score\n");
    for row in &rows {
        text.push_str(&format!(
            "{},{},{},{},{:.1},{},{:.3}\n",
            row.station, row.sat_id, row.start_utc, row.end_utc, row.dwell_s, row.points, row.score
        ));
    }
    fs::write(&path, text).map_err(|error| error.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

enum SidecarOutcome {
    NotAvailable,
    Finished,
    Aborted,
}

fn run_sidecar(
    app: &AppHandle,
    launcher: &[String],
    script: &PathBuf,
    request: &PlanRequest,
    cancelled: &Arc<AtomicBool>,
    child_slot: &Arc<Mutex<Option<Child>>>,
    started: Instant,
) -> SidecarOutcome {
    let out_dir = std::env::temp_dir().join("satobs-plans");
    if let Err(error) = fs::create_dir_all(&out_dir) {
        emit_log(app, "warn", &format!("无法创建输出目录：{}", error), "solver");
        return SidecarOutcome::NotAvailable;
    }
    let out_path = out_dir.join(format!("schedule_{}.csv", unix_seconds()));

    let mut cmd = sidecar::build_command(launcher, script);
    let weights = serde_json::to_string(&request.weights).unwrap_or_else(|_| "{}".to_string());
    cmd.arg("--total")
        .arg(request.total_steps.max(1).to_string())
        .arg("--window-count")
        .arg(request.window_count.to_string())
        .arg("--station-count")
        .arg(request.station_count.to_string())
        .arg("--min-elev")
        .arg(request.constraints.min_elev_deg.to_string())
        .arg("--dwell")
        .arg(request.constraints.dwell_s.to_string())
        .arg("--max-dwell")
        .arg(request.constraints.max_dwell_s.to_string())
        .arg("--guard")
        .arg(request.constraints.guard_s.to_string())
        .arg("--cooldown")
        .arg(request.constraints.cooldown_hours.to_string())
        .arg("--max-simultaneous")
        .arg(request.constraints.max_simultaneous.to_string())
        .arg("--weights")
        .arg(&weights)
        .arg("--out")
        .arg(&out_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            emit_log(app, "warn", &format!("Sidecar 启动失败：{}", error), "solver");
            return SidecarOutcome::NotAvailable;
        }
    };

    let stdout = child.stdout.take();
    if let Ok(mut slot) = child_slot.lock() {
        *slot = Some(child);
    }

    let mut windows: Option<u32> = None;
    let mut score: Option<f64> = None;
    let mut plan_path: Option<String> = None;
    let mut aborted = false;

    if let Some(pipe) = stdout {
        let mut reader = BufReader::new(pipe);
        let mut buffer: Vec<u8> = Vec::new();
        loop {
            buffer.clear();
            match reader.read_until(b'\n', &mut buffer) {
                Ok(0) => break,
                Ok(_) => {}
                Err(_) => break,
            }
            let line = String::from_utf8_lossy(&buffer).to_string();
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<WorkerMessage>(trimmed) {
                Ok(WorkerMessage::Progress { current, total, .. }) => {
                    emit_progress(app, current, total);
                }
                Ok(WorkerMessage::Log { level, message }) => {
                    emit_log(app, &level, &message, "sidecar");
                }
                Ok(WorkerMessage::Result { windows: count, score: total_score, out }) => {
                    windows = Some(count);
                    score = Some(total_score);
                    plan_path = out;
                }
                Ok(WorkerMessage::Error { message }) => {
                    emit_error(app, &message);
                    aborted = true;
                }
                Err(_) => {
                    emit_log(app, "info", trimmed, "sidecar");
                }
            }
            if cancelled.load(Ordering::SeqCst) {
                aborted = true;
                break;
            }
        }
    }

    let exit_status = match child_slot.lock() {
        Ok(mut slot) => slot.take().map(|mut child| child.wait()),
        Err(_) => None,
    };

    if cancelled.load(Ordering::SeqCst) {
        emit_log(app, "warn", "Sidecar 已按用户取消终止", "solver");
        return SidecarOutcome::Aborted;
    }
    if aborted {
        return SidecarOutcome::Aborted;
    }
    match exit_status {
        Some(Ok(status)) if !status.success() => {
            emit_error(app, &format!("Sidecar 退出码 {}", status.code().unwrap_or(-1)));
            return SidecarOutcome::Aborted;
        }
        _ => {}
    }

    let elapsed_ms = started.elapsed().as_millis() as u64;
    let total = request.total_steps.max(1);
    emit_finished(
        app,
        total,
        elapsed_ms,
        windows.unwrap_or((request.window_count / 36).max(1)),
        score.unwrap_or(0.0),
        plan_path,
    );
    SidecarOutcome::Finished
}

fn simulate(app: &AppHandle, request: &PlanRequest, cancelled: &Arc<AtomicBool>, started: Instant) {
    let total = request.total_steps.max(1);
    for step in 1..=total {
        thread::sleep(Duration::from_secs(1));
        if cancelled.load(Ordering::SeqCst) {
            emit_log(app, "warn", "模拟进度已取消", "demo");
            return;
        }
        emit_progress(app, step, total);
    }
    emit_finished(
        app,
        total,
        started.elapsed().as_millis() as u64,
        (request.window_count / 36).max(1),
        8241.6,
        None,
    );
}

fn unix_seconds() -> u64 {
    static START: OnceLock<u64> = OnceLock::new();
    let base = *START.get_or_init(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_secs())
            .unwrap_or(0)
    });
    base
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_payload_serializes_to_camel_case() {
        let payload = ProgressPayload { current: 3, total: 100 };
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("\"current\":3"));
        assert!(json.contains("\"total\":100"));
    }

    /// 端到端验证 Rust 能启动 Python Sidecar 并解析它的 JSON 行（没有 Python 时跳过）
    #[test]
    fn sidecar_worker_speaks_protocol() {
        let Some(launcher) = sidecar::python_launcher() else {
            eprintln!("跳过：未找到 Python 解释器");
            return;
        };
        let Some(script) = sidecar::dev_script_path() else {
            eprintln!("跳过：未找到 sidecar/planner_worker.py");
            return;
        };

        let out_path = std::env::temp_dir().join("satobs_protocol_test.csv");
        let mut cmd = sidecar::build_command(&launcher, &script);
        cmd.arg("--total")
            .arg("3")
            .arg("--window-count")
            .arg("360")
            .arg("--step-delay")
            .arg("0")
            .arg("--out")
            .arg(&out_path)
            .stdout(Stdio::piped());
        let mut child = cmd.spawn().expect("Sidecar 应能启动");
        let stdout = child.stdout.take().expect("应能拿到 stdout");
        let mut reader = BufReader::new(stdout);
        let mut buffer: Vec<u8> = Vec::new();
        let mut saw_progress = false;
        let mut saw_result = false;
        loop {
            buffer.clear();
            match reader.read_until(b'\n', &mut buffer) {
                Ok(0) => break,
                Ok(_) => {}
                Err(_) => break,
            }
            let line = String::from_utf8_lossy(&buffer).trim().to_string();
            if line.is_empty() {
                continue;
            }
            match serde_json::from_str::<WorkerMessage>(&line) {
                Ok(WorkerMessage::Progress { .. }) => saw_progress = true,
                Ok(WorkerMessage::Result { .. }) => saw_result = true,
                Ok(_) => {}
                Err(error) => panic!("无法解析的 Sidecar 输出行：{}（{}）", line, error),
            }
        }
        let status = child.wait().expect("应能等待 Sidecar 结束");
        assert!(status.success(), "Sidecar 退出码异常：{:?}", status);
        assert!(saw_progress, "应收到 progress 行");
        assert!(saw_result, "应收到 result 行");
        assert!(out_path.exists(), "应生成计划 CSV");
        let _ = std::fs::remove_file(&out_path);
    }

    #[test]
    fn sidecar_message_parsing() {
        let message: WorkerMessage =
            serde_json::from_str("{\"type\":\"progress\",\"current\":5,\"total\":24,\"phase\":\"载入窗口表\"}")
                .expect("progress 行应能解析");
        match message {
            WorkerMessage::Progress { current, total, .. } => {
                assert_eq!(current, 5);
                assert_eq!(total, 24);
            }
            _ => panic!("解析结果应为 Progress"),
        }
    }
}