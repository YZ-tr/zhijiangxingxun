//! 计算编排 + 结果库查询。
//!
//! 链路：
//!   前端「开始规划」-> invoke('start_real_calculation')
//!     -> Rust 用 Command 拉起 Python（隐藏控制台）main_engine.py
//!     -> Python 逐行 stdout 汇报 {"type":"progress"|"log"|"done"|"error"}
//!     -> Rust 转成 Tauri Event：calc-progress / calc-log / calc-done / calc-error
//!     -> Python 把 60 万条结果写进 results.db（SQLite + WAL）
//!     -> 前端分页时 invoke('get_windows_paginated')，Rust 只读 SQLite 取一页
//!
//! 事件契约：
//!   calc-progress  { current, total }
//!   calc-done      { dbPath, total, scheduled, maxScore, elapsedMs }
//!   calc-error     { message }
//!   calc-log       { level, message, source }

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::db::{self, DbInfo, GanttRow, OccupancyCell, StationRow, WindowFilters, WindowPage};
use crate::sidecar;

#[derive(Default)]
pub struct CalcState {
    pub running: Arc<AtomicBool>,
    pub cancelled: Arc<AtomicBool>,
    pub child: Arc<Mutex<Option<Child>>>,
    /// Python 引擎产出的 results.db
    pub db_path: Arc<Mutex<Option<PathBuf>>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressPayload {
    pub current: u32,
    pub total: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DonePayload {
    pub db_path: String,
    pub total: u32,
    pub scheduled: u32,
    pub max_score: f64,
    pub elapsed_ms: u64,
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

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentInfo {
    pub python_path: Option<String>,
    pub sidecar_path: Option<String>,
    pub platform: String,
    pub tauri: bool,
}

/// 前端下发的真实计算参数（全部可选，缺省走 --input_dir 自动发现）
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RealCalcOptions {
    pub input_dir: Option<String>,
    /// 结果库归属的任务 id（决定 app_data/results/<id>.db）
    pub task_id: Option<String>,
    /// 显式指定结果库路径（优先级高于 task_id）
    pub out_db: Option<String>,
    pub tle_path: Option<String>,
    pub stations_path: Option<String>,
    pub high_priority_path: Option<String>,
    pub mid_priority_path: Option<String>,
    pub low_priority_path: Option<String>,
    pub start: Option<String>,
    pub end: Option<String>,
    pub step: Option<f64>,
    pub max_sats: Option<i64>,
    /// 同一地面站同一时刻最多观测几颗（1=竞赛口径；缺省由引擎按 1 处理）
    pub max_per_station: Option<i64>,
    /// 同站相邻观测最小间隔（秒）
    pub guard_s: Option<i64>,
    /// 同星冷却（小时）
    pub cooldown_hours: Option<f64>,
    /// 单次观测最长保留秒数
    pub max_obs_seconds: Option<i64>,
    /// 排程策略：coverage / priority / balanced
    pub algorithm: Option<String>,
    pub jobs: Option<i64>,
    pub illum: Option<bool>,
    /// 地球动力学模型开关（EOP/固体潮/阻力/光压/三体）；模型包接口预留
    pub earth_dynamics: Option<bool>,
}

/// Python 引擎的 stdout 协议
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum EngineMessage {
    Progress {
        current: u32,
        total: u32,
    },
    Log {
        level: String,
        message: String,
    },
    Done {
        db_path: String,
        total: u32,
        scheduled: u32,
        max_score: f64,
    },
    Error {
        message: String,
    },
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

fn emit_error(app: &AppHandle, message: &str) {
    let _ = app.emit(
        "calc-error",
        ErrorPayload {
            message: message.to_string(),
        },
    );
}

fn app_data_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("satellite-observer"))
}

/// 当前活动结果库：只认 CalcState.db_path（由前端 set_active_db 切换）。
/// 新建任务时会被清空，因此不会读到别的任务的结果。
fn resolve_db_path(state: &CalcState) -> Option<PathBuf> {
    if let Ok(slot) = state.db_path.lock() {
        if let Some(path) = slot.as_ref() {
            if path.exists() {
                return Some(path.clone());
            }
        }
    }
    None
}

fn require_db(state: &CalcState) -> Result<(PathBuf, rusqlite::Connection), String> {
    let path = resolve_db_path(state)
        .ok_or_else(|| "尚未生成结果库，请先在左侧导入数据并点击「开始规划」".to_string())?;
    let connection = db::connect(&path)?;
    Ok((path, connection))
}

#[tauri::command]
pub fn probe_environment(app: AppHandle) -> EnvironmentInfo {
    EnvironmentInfo {
        python_path: sidecar::engine_python_for(&app).map(|launcher| launcher.join(" ")),
        sidecar_path: sidecar::engine_script(&app).map(|path| path.to_string_lossy().to_string()),
        platform: format!("{}/{}", std::env::consts::OS, std::env::consts::ARCH),
        tauri: true,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EarthModelStatus {
    pub available: bool,
    pub detail: String,
    pub path: Option<String>,
}

/// 探测地球动力学模型包：EOP、EGM2008、NRLMSISE/JB2008、DE440、DEM。
/// 不加载模型，只检查目录与关键文件，供 UI 决定开关是否可用。
#[tauri::command]
pub fn probe_earth_model(app: AppHandle, path: Option<String>) -> EarthModelStatus {
    let bundled = sidecar::engine_script(&app)
        .and_then(|script| script.parent().map(|parent| parent.join("earth_dynamics")))
        .or_else(|| {
            app.path()
                .resource_dir()
                .ok()
                .map(|dir| dir.join("sidecar/earth_dynamics"))
        });
    let raw = path
        .filter(|value| !value.trim().is_empty())
        .or_else(|| std::env::var("DSH_EARTH_MODEL_DIR").ok())
        .or_else(|| bundled.as_ref().map(|value| value.to_string_lossy().to_string()))
        .unwrap_or_else(|| "earth_dynamics".to_string());
    let dir = PathBuf::from(&raw);
    if !dir.is_dir() {
        return EarthModelStatus {
            available: false,
            detail: format!("环境约束包目录不存在：{}", raw),
            path: Some(raw),
        };
    }
    let mut missing = Vec::new();
    for (label, rel) in [
        ("窗口表", "env/windows_env_min1.csv"),
        ("排程表", "env/schedule_env.csv"),
        ("方案 JSON", "env/方案_env.json"),
        ("EOP", "env/data/finals2000A.all"),
        ("月球星历", "de421.bsp"),
        ("环境算法", "env/envlib/__init__.py"),
    ] {
        if !dir.join(rel).exists() {
            missing.push(label);
        }
    }
    EarthModelStatus {
        available: missing.is_empty(),
        detail: if missing.is_empty() {
            format!("内置环境约束包就绪：{}", raw)
        } else {
            format!("缺少：{}", missing.join("、"))
        },
        path: Some(raw),
    }
}

/// 需求 3·任务 2：拉起 Python 引擎并逐行读取 stdout
#[tauri::command]
pub fn start_real_calculation(
    app: AppHandle,
    state: State<'_, CalcState>,
    options: RealCalcOptions,
) -> Result<(), String> {
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("已有计算任务在运行".to_string());
    }
    state.cancelled.store(false, Ordering::SeqCst);

    let launcher = sidecar::engine_python_for(&app).ok_or_else(|| {
        "未找到可用的 Python 解释器（需要带 numpy + skyfield，可设置 PLANNER_PYTHON 指定绝对路径）".to_string()
    })?;
    let script = sidecar::engine_script(&app)
        .ok_or_else(|| "未找到 sidecar/main_engine.py".to_string())?;

    let out_db = match options
        .task_id
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        Some(task_id) => crate::tasks::results_db_path(&app, task_id)?,
        None => match options.out_db.as_ref().filter(|value| !value.is_empty()) {
            Some(path) => PathBuf::from(path),
            None => db::default_db_path(&app_data_dir(&app)),
        },
    };
    if let Some(parent) = out_db.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建结果目录失败：{error}"))?;
    }

    let mut command = sidecar::build_command(&launcher, &script);
    command.arg("--out_db").arg(&out_db);
    if let Some(input_dir) = options.input_dir.as_ref().filter(|value| !value.is_empty()) {
        command.arg("--input_dir").arg(input_dir);
    }
    if let Some(path) = options.tle_path.as_ref().filter(|value| !value.is_empty()) {
        command.arg("--tle").arg(path);
    }
    if let Some(path) = options.stations_path.as_ref().filter(|value| !value.is_empty()) {
        command.arg("--stations").arg(path);
    }
    if let Some(path) = options.high_priority_path.as_ref().filter(|value| !value.is_empty()) {
        command.arg("--high-priority").arg(path);
    }
    if let Some(path) = options.mid_priority_path.as_ref().filter(|value| !value.is_empty()) {
        command.arg("--mid-priority").arg(path);
    }
    if let Some(path) = options.low_priority_path.as_ref().filter(|value| !value.is_empty()) {
        command.arg("--low-priority").arg(path);
    }
    if let Some(start) = options.start.as_ref().filter(|value| !value.is_empty()) {
        command.arg("--start").arg(start);
    }
    if let Some(end) = options.end.as_ref().filter(|value| !value.is_empty()) {
        command.arg("--end").arg(end);
    }
    if let Some(step) = options.step.filter(|value| *value > 0.0) {
        command.arg("--step").arg(step.to_string());
    }
    if let Some(max_sats) = options.max_sats.filter(|value| *value > 0) {
        command.arg("--max-sats").arg(max_sats.to_string());
    }
    if let Some(limit) = options.max_per_station.filter(|value| *value > 0) {
        command.arg("--max-per-station").arg(limit.to_string());
    }
    if let Some(guard) = options.guard_s.filter(|value| *value >= 0) {
        command.arg("--guard-s").arg(guard.to_string());
    }
    if let Some(hours) = options.cooldown_hours.filter(|value| *value >= 0.0) {
        command.arg("--cooldown-hours").arg(hours.to_string());
    }
    if let Some(seconds) = options.max_obs_seconds.filter(|value| *value > 0) {
        command.arg("--max-obs-seconds").arg(seconds.to_string());
    }
    if let Some(algorithm) = options.algorithm.as_deref().filter(|value| !value.is_empty()) {
        command.arg("--algorithm").arg(algorithm);
    }
    if let Some(jobs) = options.jobs.filter(|value| *value >= 0) {
        command.arg("--jobs").arg(jobs.to_string());
    }
    if options.illum == Some(false) {
        command.arg("--no-illum");
    }
    if options.earth_dynamics == Some(true) {
        command.arg("--earth-dynamics");
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());

    emit_log(
        &app,
        "info",
        &format!(
            "启动 Python 引擎：{} {}（输出库 {}）",
            launcher.join(" "),
            script.to_string_lossy(),
            out_db.to_string_lossy()
        ),
        "engine",
    );

    let mut child = command
        .spawn()
        .map_err(|error| format!("启动 Python 引擎失败：{error}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    if let Ok(mut slot) = state.child.lock() {
        *slot = Some(child);
    }

    let running = state.running.clone();
    let cancelled = state.cancelled.clone();
    let child_slot = state.child.clone();
    let db_slot = state.db_path.clone();
    let app_handle = app.clone();

    thread::spawn(move || {
        let started = Instant::now();

        if let Some(stderr_pipe) = stderr {
            let stderr_app = app_handle.clone();
            thread::spawn(move || {
                for line in BufReader::new(stderr_pipe).lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        emit_log(&stderr_app, "warn", trimmed, "engine");
                    }
                }
            });
        }

        let mut finished = false;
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
                let line = String::from_utf8_lossy(&buffer).trim().to_string();
                if line.is_empty() {
                    continue;
                }
                match serde_json::from_str::<EngineMessage>(&line) {
                    Ok(EngineMessage::Progress { current, total }) => {
                        emit_progress(&app_handle, current, total);
                    }
                    Ok(EngineMessage::Log { level, message }) => {
                        emit_log(&app_handle, &level, &message, "engine");
                    }
                    Ok(EngineMessage::Done {
                        db_path,
                        total,
                        scheduled,
                        max_score,
                    }) => {
                        if let Ok(mut slot) = db_slot.lock() {
                            *slot = Some(PathBuf::from(&db_path));
                        }
                        finished = true;
                        let _ = app_handle.emit(
                            "calc-done",
                            DonePayload {
                                db_path,
                                total,
                                scheduled,
                                max_score,
                                elapsed_ms: started.elapsed().as_millis() as u64,
                            },
                        );
                    }
                    Ok(EngineMessage::Error { message }) => {
                        emit_error(&app_handle, &message);
                    }
                    Err(_) => emit_log(&app_handle, "info", &line, "engine"),
                }
                if cancelled.load(Ordering::SeqCst) {
                    break;
                }
            }
        }

        let exit_status = match child_slot.lock() {
            Ok(mut slot) => slot.take().map(|mut child| child.wait()),
            Err(_) => None,
        };

        if cancelled.load(Ordering::SeqCst) {
            emit_log(&app_handle, "warn", "计算已按用户取消终止", "engine");
        } else if !finished {
            match exit_status {
                Some(Ok(status)) => emit_error(
                    &app_handle,
                    &format!("引擎退出码 {}", status.code().unwrap_or(-1)),
                ),
                _ => emit_error(&app_handle, "引擎异常退出，请查看日志"),
            }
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

/// 需求 2 自检：Mock 计算，100 步 × 100 ms 推送进度
#[tauri::command]
pub fn start_mock_calculation(app: AppHandle, state: State<'_, CalcState>) -> Result<(), String> {
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("已有计算任务在运行".to_string());
    }
    state.cancelled.store(false, Ordering::SeqCst);

    let running = state.running.clone();
    let cancelled = state.cancelled.clone();

    tauri::async_runtime::spawn(async move {
        const TOTAL: u32 = 100;
        for current in 1..=TOTAL {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if cancelled.load(Ordering::SeqCst) {
                emit_log(&app, "warn", "Mock 计算已被取消", "solver");
                running.store(false, Ordering::SeqCst);
                return;
            }
            emit_progress(&app, current, TOTAL);
        }
        emit_log(&app, "info", "Mock 计算完成：100 / 100", "solver");
        running.store(false, Ordering::SeqCst);
    });

    Ok(())
}

/// 需求 1 自检：每秒一次伪进度（也可以在前端手动触发验证事件通道）
#[tauri::command]
pub fn demo_progress(app: AppHandle, total: u32) -> Result<(), String> {
    thread::spawn(move || {
        let total = total.max(1);
        for step in 1..=total {
            thread::sleep(Duration::from_secs(1));
            emit_progress(&app, step, total);
        }
    });
    Ok(())
}

/// 甘特图数据：按任务取已排程窗口（可按时间范围收窄、限条数）
#[tauri::command]
pub fn get_gantt_data(
    app: AppHandle,
    task_id: String,
    from: Option<String>,
    to: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<GanttRow>, String> {
    let path = crate::tasks::results_db_path(&app, &task_id)?;
    let connection = db::connect(&path)?;
    db::query_gantt(&connection, from.as_deref(), to.as_deref(), limit.unwrap_or(30_000))
}

/// 需求 3·任务 2：SQLite 分页查询（只读，LIMIT/OFFSET）
/// 切换当前活动结果库：task_id 为空表示「没有结果库」（新建任务时用）
#[tauri::command]
pub fn set_active_db(
    app: AppHandle,
    state: State<'_, CalcState>,
    task_id: Option<String>,
) -> Result<bool, String> {
    let mut slot = state.db_path.lock().map_err(|_| "结果库状态锁失败".to_string())?;
    match task_id.as_deref().filter(|value| !value.is_empty()) {
        Some(id) => {
            let path = crate::tasks::results_db_path(&app, id)?;
            if path.exists() {
                *slot = Some(path);
                Ok(true)
            } else {
                *slot = None;
                Ok(false)
            }
        }
        None => {
            *slot = None;
            Ok(false)
        }
    }
}

#[tauri::command]
pub fn get_windows_paginated(
    state: State<'_, CalcState>,
    page: i64,
    page_size: i64,
    filters: WindowFilters,
) -> Result<WindowPage, String> {
    let (_path, connection) = require_db(&state)?;
    db::query_windows(&connection, page, page_size, &filters)
}

#[tauri::command]
pub fn get_occupancy(state: State<'_, CalcState>) -> Result<Vec<OccupancyCell>, String> {
    let (_path, connection) = require_db(&state)?;
    db::query_occupancy(&connection)
}

#[tauri::command]
pub fn get_stations(state: State<'_, CalcState>) -> Result<Vec<StationRow>, String> {
    let (_path, connection) = require_db(&state)?;
    db::query_stations(&connection)
}

#[tauri::command]
pub fn get_db_info(state: State<'_, CalcState>) -> Result<DbInfo, String> {
    let (path, connection) = require_db(&state)?;
    db::read_info(&connection, &path)
}

/// 单颗卫星的星下点轨迹（按需计算，绝不全量）：Python + Skyfield，一次只算一颗
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackPoint {
    pub t: String,
    pub lat: f64,
    pub lon: f64,
    pub alt: f64,
    /// GCRS（准惯性系）坐标，km —— 惯性系视图用
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub z: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SatelliteTrack {
    pub name: String,
    pub points: Vec<TrackPoint>,
}

#[derive(Debug, Deserialize)]
struct TrackScriptOutput {
    ok: bool,
    name: Option<String>,
    points: Option<Vec<TrackPoint>>,
    error: Option<String>,
}

#[tauri::command]
pub async fn get_satellite_trajectory(
    app: AppHandle,
    satellite_name: String,
    sat_catalog_id: Option<String>,
    start_time: String,
    end_time: String,
) -> Result<SatelliteTrack, String> {
    let launcher = sidecar::engine_python_for(&app)
        .ok_or_else(|| "未找到可用的 Python 环境（需要 numpy + skyfield）".to_string())?;
    let script = sidecar::track_script(&app)
        .ok_or_else(|| "未找到 sidecar/satellite_track.py".to_string())?;
    let requested = satellite_name.clone();

    tauri::async_runtime::spawn_blocking(move || {
        let mut command = sidecar::build_command(&launcher, &script);
        command.arg("--name").arg(&satellite_name);
        if let Some(catalog) = sat_catalog_id.as_deref().filter(|value| !value.is_empty()) {
            // 同名卫星（如多个 "IUS R/B(2)"）必须按编目号区分，否则会取到另一颗的轨道
            command.arg("--cat").arg(catalog);
        }
        command
            .arg("--start")
            .arg(&start_time)
            .arg("--end")
            .arg(&end_time)
            .arg("--step")
            .arg("60")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let output = command
            .output()
            .map_err(|error| format!("启动轨迹计算失败：{error}"))?;
        let stdout = String::from_utf8_lossy(&output.stdout).to_string();
        let line = stdout
            .lines()
            .rev()
            .find(|line| line.trim_start().starts_with('{'))
            .unwrap_or("");
        if line.is_empty() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(format!(
                "轨迹计算没有输出：{}",
                stderr.chars().take(300).collect::<String>()
            ));
        }
        let parsed: TrackScriptOutput =
            serde_json::from_str(line).map_err(|error| format!("轨迹输出解析失败：{error}"))?;
        if !parsed.ok {
            return Err(parsed
                .error
                .unwrap_or_else(|| "轨迹计算失败".to_string()));
        }
        Ok(SatelliteTrack {
            name: parsed.name.unwrap_or(requested),
            points: parsed.points.unwrap_or_default(),
        })
    })
    .await
    .map_err(|error| format!("轨迹任务失败：{error}"))?
}

/// 导入优先级清单：把内容落到应用数据目录，返回真实路径（浏览器无该能力）
#[tauri::command]
pub fn save_priority_file(app: AppHandle, level: String, content: String) -> Result<String, String> {
    let label = match level.as_str() {
        "high" => "high",
        "mid" => "mid",
        "low" => "low",
        _ => return Err("未知的优先级等级".to_string()),
    };
    if content.len() > 4 * 1024 * 1024 {
        return Err("优先级文件过大（>4 MB）".to_string());
    }
    let dir = app_data_dir(&app).join("priority");
    fs::create_dir_all(&dir).map_err(|error| format!("创建目录失败：{error}"))?;
    let path = dir.join(format!("{label}.txt"));
    fs::write(&path, content).map_err(|error| format!("写入失败：{error}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// 导入用：把文本文件读成字符串（限制大小，避免把 TLE 大文件整个塞进内存）
#[tauri::command]
pub fn read_text_file(path: String, max_bytes: Option<u64>) -> Result<String, String> {
    let limit = max_bytes.unwrap_or(8 * 1024 * 1024);
    let metadata = fs::metadata(&path).map_err(|error| format!("读取文件失败：{error}"))?;
    if metadata.len() > limit {
        return Err(format!(
            "文件过大（{:.1} MB），请先在外部拆分后再导入",
            metadata.len() as f64 / 1024.0 / 1024.0
        ));
    }
    let bytes = fs::read(&path).map_err(|error| format!("读取文件失败：{error}"))?;
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

/// 导出当前已加载的窗口为 CSV
#[tauri::command]
pub fn export_result(app: AppHandle, rows: Vec<ExportRow>) -> Result<String, String> {
    let dir = app_data_dir(&app).join("plans");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join(format!("schedule_{}.csv", now_millis()));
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

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_payload_serializes_to_camel_case() {
        let payload = ProgressPayload { current: 45, total: 100 };
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("\"current\":45"));
        assert!(json.contains("\"total\":100"));
    }

    #[test]
    fn engine_protocol_lines_parse() {
        let progress: EngineMessage =
            serde_json::from_str("{\"type\":\"progress\",\"current\":10,\"total\":609764}").unwrap();
        match progress {
            EngineMessage::Progress { current, total } => {
                assert_eq!(current, 10);
                assert_eq!(total, 609764);
            }
            _ => panic!("应为 progress"),
        }

        let done: EngineMessage = serde_json::from_str(
            "{\"type\":\"done\",\"db_path\":\"C:/x/results.db\",\"total\":609764,\"scheduled\":11582,\"max_score\":5.0}",
        )
        .unwrap();
        match done {
            EngineMessage::Done { total, scheduled, .. } => {
                assert_eq!(total, 609764);
                assert_eq!(scheduled, 11582);
            }
            _ => panic!("应为 done"),
        }
    }

    /// 端到端：真跑一次「窗口搜索 + 均衡排程 + 写库」，再用 rusqlite 分页读取
    #[test]
    fn engine_writes_sqlite_that_rust_can_page() {
        let Some(launcher) = sidecar::engine_python() else {
            eprintln!("跳过：未找到带 numpy/skyfield 的 Python");
            return;
        };
        let Some(script) = sidecar::engine_script_path() else {
            eprintln!("跳过：未找到 main_engine.py");
            return;
        };
        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let input_dir = repo_root.join("final/final-codes");
        if !input_dir.exists() {
            eprintln!("跳过：没有 final/final-codes 数据目录");
            return;
        }

        let out_db = std::env::temp_dir().join("satobs_engine_test.db");
        let _ = fs::remove_file(&out_db);
        let mut command = sidecar::build_command(&launcher, &script);
        command
            .arg("--input_dir")
            .arg(&input_dir)
            .arg("--out_db")
            .arg(&out_db)
            .arg("--start")
            .arg("2026-08-01 00:00:00")
            .arg("--end")
            .arg("2026-08-01 06:00:00")
            .arg("--step")
            .arg("60")
            .arg("--max-sats")
            .arg("20")
            .arg("--jobs")
            .arg("1")
            .stdout(Stdio::piped());

        let mut child = command.spawn().expect("引擎应能启动");
        let stdout = child.stdout.take().expect("应能读取 stdout");
        let mut saw_progress = false;
        let mut saw_done = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<EngineMessage>(trimmed) {
                Ok(EngineMessage::Progress { .. }) => saw_progress = true,
                Ok(EngineMessage::Done { .. }) => saw_done = true,
                Ok(EngineMessage::Error { message }) => panic!("引擎报错：{message}"),
                Ok(_) => {}
                Err(_) => panic!("无法解析的输出行：{trimmed}"),
            }
        }
        assert!(child.wait().expect("应能等待引擎退出").success());
        assert!(saw_progress, "应收到 progress");
        assert!(saw_done, "应收到 done");

        let connection = db::connect(&out_db).expect("结果库应能打开");
        let page = db::query_windows(&connection, 0, 100, &WindowFilters::default()).expect("分页查询应成功");
        assert!(page.total > 0, "真实计算应产出窗口");
        assert_eq!(page.data.len(), page.total.min(100) as usize);
        assert!(page.max_score > 0.0);

        let filtered = db::query_windows(
            &connection,
            0,
            100,
            &WindowFilters {
                min_score: Some(page.max_score),
                only_scheduled: None,
            },
        )
        .expect("带过滤的分页应成功");
        assert!(filtered.total <= page.total);

        let stations = db::query_stations(&connection).expect("站址应能读取");
        assert_eq!(stations.len(), 10);

        let _ = fs::remove_file(&out_db);
    }
}