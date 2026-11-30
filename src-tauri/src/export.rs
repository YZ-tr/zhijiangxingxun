//! 提交文件导出：把任务结果库里的已排程观测转成赛题要求的 JSON，并做提交前校验。
//!
//! 输出格式（《赛题四》）：
//! [{ "noradId": 28446, "siteCode": "site_1",
//!    "startTime": "2026-08-01T10:01:00Z", "endTime": "2026-08-01T10:04:30Z" }, ...]
//! 顺序：按 site_1..site_10 分组，组内按 startTime 升序。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use crate::db;
use crate::tasks;

/// 允许的时域（赛题四 §4）
const MIN_START_ISO: &str = "2026-07-31T00:00:00Z";
const MAX_END_ISO: &str = "2026-08-06T23:59:59Z";
/// 同站相邻观测最小间隔（秒，赛题四 §7.1）
const MIN_GAP_S: i64 = 30;
/// 同星冷却（秒，赛题四 §7.3）
const COOLDOWN_S: i64 = 48 * 3600;
/// 单次观测最短时长（秒，赛题四 §7.2）
const MIN_DWELL_S: i64 = 120;
/// 超过这个时长按满分计（只提示，不算错）
const FULL_SCORE_DWELL_S: i64 = 240;
/// 错误/警告只保留前 N 条文字，避免刷屏
const MAX_MESSAGES: usize = 20;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionObservation {
    pub norad_id: i64,
    pub site_code: String,
    pub start_time: String,
    pub end_time: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub path: String,
    pub observations: usize,
    pub satellites: usize,
    pub sites: usize,
    pub base_score: f64,
    pub error_rate: f64,
    pub estimated_score: f64,
    pub error_count: usize,
    pub warning_count: usize,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
}

/* ---------------- 纯函数：时间 / 编目号 / 站点编码 ---------------- */

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// "2026-08-01T00:00:05Z" / "2026-08-01 00:00:05Z" -> epoch 秒
pub fn iso_to_epoch(text: &str) -> Option<i64> {
    let core = text.trim().strip_suffix('Z')?;
    let mut parts = core.split(|ch| ch == 'T' || ch == ' ');
    let date = parts.next()?;
    let clock = parts.next()?;
    let date_parts: Vec<i64> = date.split('-').filter_map(|item| item.parse().ok()).collect();
    let clock_parts: Vec<i64> = clock.split(':').filter_map(|item| item.parse().ok()).collect();
    if date_parts.len() != 3 || clock_parts.len() < 2 {
        return None;
    }
    let days = days_from_civil(date_parts[0], date_parts[1], date_parts[2]);
    Some(
        days * 86_400
            + clock_parts[0] * 3600
            + clock_parts[1] * 60
            + clock_parts.get(2).copied().unwrap_or(0),
    )
}

pub fn epoch_to_iso(seconds: i64) -> String {
    let days = seconds.div_euclid(86_400);
    let rest = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year,
        month,
        day,
        rest / 3600,
        (rest % 3600) / 60,
        rest % 60
    )
}

const ALPHA5: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ";

/// TLE 编目号 -> 整数（支持 Alpha-5，如 A9999 -> 109999）
pub fn norad_id(raw: &str) -> Option<i64> {
    let text = raw.trim().trim_end_matches(['U', 'u']).to_string();
    if text.is_empty() {
        return None;
    }
    if text.chars().all(|ch| ch.is_ascii_digit()) {
        return text.parse().ok();
    }
    let bytes = text.as_bytes();
    let head = ALPHA5.iter().position(|ch| *ch == bytes[0].to_ascii_uppercase())? as i64;
    let tail = std::str::from_utf8(&bytes[1..]).ok()?;
    if tail.len() != 4 || !tail.chars().all(|ch| ch.is_ascii_digit()) {
        return None;
    }
    Some((head + 10) * 10_000 + tail.parse::<i64>().ok()?)
}

/// "STA-03" / "3" -> "site_3"
pub fn site_code(station: &str) -> Option<String> {
    let digits: String = station.chars().filter(|ch| ch.is_ascii_digit()).collect();
    let value: i64 = digits.trim_start_matches('0').parse().ok()?;
    if (1..=10).contains(&value) {
        Some(format!("site_{value}"))
    } else {
        None
    }
}

fn push_capped(list: &mut Vec<String>, counter: &mut usize, message: String) {
    *counter += 1;
    if list.len() < MAX_MESSAGES {
        list.push(message);
    }
}

/* ---------------- 导出命令 ---------------- */

struct Built {
    observations: Vec<SubmissionObservation>,
    errors: Vec<String>,
    warnings: Vec<String>,
    error_count: usize,
    warning_count: usize,
    satellites: usize,
    sites: usize,
    base_score: f64,
}

/// 把结果库里的已排程窗口转成提交结构 + 校验结果（不落盘，便于单测）
fn build(connection: &rusqlite::Connection) -> Result<Built, String> {
    let mut statement = connection
        .prepare(
            "SELECT sat_id, station, start_time, duration, score FROM windows \
             WHERE scheduled = 1 ORDER BY station, start_time",
        )
        .map_err(|error| format!("准备导出查询失败：{error}"))?;
    let rows: Vec<(String, String, String, i64, f64)> = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, f64>(4)?,
            ))
        })
        .map_err(|error| format!("导出查询失败：{error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("读取导出结果失败：{error}"))?;

    if rows.is_empty() {
        return Err("该任务还没有已排程观测，请先运行规划".to_string());
    }

    let min_start = iso_to_epoch(MIN_START_ISO).ok_or("时域常量解析失败")?;
    let max_end = iso_to_epoch(MAX_END_ISO).ok_or("时域常量解析失败")?;

    let mut observations: Vec<SubmissionObservation> = Vec::new();
    let mut items: Vec<(String, i64, i64, i64)> = Vec::new(); // site, start, end, norad
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut error_count = 0usize;
    let mut warning_count = 0usize;
    let mut satellites: BTreeSet<i64> = BTreeSet::new();
    let mut sites: BTreeSet<String> = BTreeSet::new();
    let mut base_score = 0.0f64;

    for (sat_id, station, start_text, duration, score) in rows {
        let start = iso_to_epoch(&start_text)
            .ok_or_else(|| format!("时间格式无法解析：{start_text}"))?;
        let end = start + duration.max(0);
        let norad = norad_id(&sat_id)
            .ok_or_else(|| format!("编目号无法解析为整数：{sat_id}"))?;
        let site = site_code(&station)
            .ok_or_else(|| format!("站点无法映射到 site_N：{station}"))?;

        observations.push(SubmissionObservation {
            norad_id: norad,
            site_code: site.clone(),
            start_time: epoch_to_iso(start),
            end_time: epoch_to_iso(end),
        });
        items.push((site.clone(), start, end, norad));
        satellites.insert(norad);
        sites.insert(site);
        base_score += score;

        if start < min_start || end > max_end {
            push_capped(&mut errors, &mut error_count, format!(
                "{sat_id} @ {station} 超出允许时域（2026-07-31 ~ 2026-08-06）"
            ));
        }
        if duration < MIN_DWELL_S {
            push_capped(&mut errors, &mut error_count, format!(
                "{sat_id} @ {station} 时长 {duration} s < {MIN_DWELL_S} s（硬错误）"
            ));
        } else if duration > FULL_SCORE_DWELL_S {
            push_capped(&mut warnings, &mut warning_count, format!(
                "{sat_id} @ {station} 时长 {duration} s > {FULL_SCORE_DWELL_S} s（按满分计，但会长时间占用站点）"
            ));
        }
        if norad > 99_999 {
            push_capped(&mut warnings, &mut warning_count, format!(
                "{sat_id} 编目号 {norad} 超过 5 位（Alpha-5 编目，提交前请确认赛事接受）"
            ));
        }
    }

    // 同站相邻间隔 ≥ 30 s
    let mut by_site: BTreeMap<String, Vec<(i64, i64)>> = BTreeMap::new();
    for (site, start, end, _) in &items {
        by_site.entry(site.clone()).or_default().push((*start, *end));
    }
    for (site, mut windows) in by_site {
        windows.sort();
        for pair in windows.windows(2) {
            let gap = pair[1].0 - pair[0].1;
            if gap < MIN_GAP_S {
                push_capped(&mut errors, &mut error_count, format!(
                    "{site} 相邻观测间隔 {gap} s < {MIN_GAP_S} s（硬错误）"
                ));
            }
        }
    }

    // 同星 48 h 冷却：赛题口径是「相邻两次观测的间隔」，
    // 按 上一次结束 → 下一次开始 判（比 开始→开始 严格，差一次观测的时长）
    let mut by_sat: BTreeMap<i64, Vec<(i64, i64)>> = BTreeMap::new();
    for (_, start, end, norad) in &items {
        by_sat.entry(*norad).or_default().push((*start, *end));
    }
    for (norad, mut spans) in by_sat {
        spans.sort();
        for pair in spans.windows(2) {
            let gap = pair[1].0 - pair[0].1;
            if gap < COOLDOWN_S {
                push_capped(&mut errors, &mut error_count, format!(
                    "编目号 {norad} 两次观测间隔 {gap} s < 48 h（硬错误，第二次起不计分）"
                ));
            }
        }
    }

    Ok(Built {
        observations,
        errors,
        warnings,
        error_count,
        warning_count,
        satellites: satellites.len(),
        sites: sites.len(),
        base_score,
    })
}

#[tauri::command]
pub fn export_submission(app: AppHandle, task_id: String) -> Result<ExportReport, String> {
    let db_path = tasks::results_db_path(&app, &task_id)?;
    let connection = db::connect(&db_path)?;
    let built = build(&connection)?;

    let covered = built.satellites.max(1) as f64;
    let error_rate = (1.0 - (built.error_count as f64) / covered).max(0.0);
    let estimated_score = (built.base_score * error_rate * 1000.0).round() / 1000.0;

    let plan_dir: PathBuf = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("获取应用数据目录失败：{error}"))?
        .join("plans");
    fs::create_dir_all(&plan_dir).map_err(|error| format!("创建导出目录失败：{error}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0);
    let path = plan_dir.join(format!("submission_{stamp}.json"));
    let text = serde_json::to_string_pretty(&built.observations)
        .map_err(|error| format!("序列化提交文件失败：{error}"))?;
    fs::write(&path, text).map_err(|error| format!("写入提交文件失败：{error}"))?;

    Ok(ExportReport {
        path: path.to_string_lossy().to_string(),
        observations: built.observations.len(),
        satellites: built.satellites,
        sites: built.sites,
        base_score: (built.base_score * 1000.0).round() / 1000.0,
        error_rate: (error_rate * 1000.0).round() / 1000.0,
        estimated_score,
        error_count: built.error_count,
        warning_count: built.warning_count,
        errors: built.errors,
        warnings: built.warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_roundtrip() {
        for text in ["2026-07-31T00:00:00Z", "2026-08-01T23:59:59Z", "2020-02-29T12:34:56Z"] {
            let epoch = iso_to_epoch(text).unwrap();
            assert_eq!(epoch_to_iso(epoch), text);
        }
        assert!(iso_to_epoch("2026/08/01 00:00:00Z").is_none());
        assert!(iso_to_epoch("2026-08-01 00:00:00Z").is_some());
    }

    #[test]
    fn norad_decoding() {
        assert_eq!(norad_id("28446"), Some(28446));
        assert_eq!(norad_id("A9999"), Some(109999));
        assert_eq!(norad_id("100003U"), Some(100003));
        assert_eq!(norad_id(""), None);
        assert_eq!(norad_id("XX"), None);
    }

    fn fixture() -> rusqlite::Connection {
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE windows (
                    id INTEGER PRIMARY KEY, sat_id TEXT, satellite TEXT, station TEXT,
                    start_time TEXT, duration INTEGER, score REAL, scheduled INTEGER
                );
                INSERT INTO windows VALUES
                    (1, '28446', 'SAT-A', 'STA-01', '2026-08-01T00:00:00Z', 240, 5.0, 1),
                    (2, '28446', 'SAT-A', 'STA-01', '2026-08-01T01:00:00Z', 240, 3.0, 1),
                    (3, '25544', 'SAT-B', 'STA-02', '2026-08-01T00:10:00Z', 60, 2.0, 1),
                    (4, '99999', 'SAT-C', 'STA-03', '2026-08-01T00:10:00Z', 240, 1.0, 0);",
            )
            .unwrap();
        connection
    }

    #[test]
    fn build_groups_sorts_and_validates() {
        let connection = fixture();
        let built = build(&connection).unwrap();
        assert_eq!(built.observations.len(), 3, "只导出 scheduled=1");
        assert_eq!(built.observations[0].site_code, "site_1");
        assert_eq!(built.observations[1].site_code, "site_1");
        assert_eq!(built.observations[2].site_code, "site_2");
        assert_eq!(built.observations[0].start_time, "2026-08-01T00:00:00Z");
        assert_eq!(built.observations[0].end_time, "2026-08-01T00:04:00Z");
        // 同站两条相隔 1 h（不违规）；SAT-B 只有 60 s（硬错误）；
        // SAT-A 两条：上一次结束 00:04 → 下一次开始 01:00，间隔 56 min < 48 h（硬错误）
        assert_eq!(built.error_count, 2, "{}", built.errors.join(" | "));
        assert_eq!(built.satellites, 2, "只统计已排程的 28446 与 25544");
    }

    #[test]
    fn cooldown_uses_end_to_start() {
        // 间隔正好 48 h（开始→开始）：按 结束→开始 只差 48 h - 240 s → 必须判硬错误。
        // 若口径错用 开始→开始，这条会被放过，提交后第二次起不计分。
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE windows (
                    id INTEGER PRIMARY KEY, sat_id TEXT, satellite TEXT, station TEXT,
                    start_time TEXT, duration INTEGER, score REAL, scheduled INTEGER
                );
                INSERT INTO windows VALUES
                    (1, '11111', 'SAT-X', 'STA-01', '2026-08-01T00:00:00Z', 240, 5.0, 1),
                    (2, '11111', 'SAT-X', 'STA-01', '2026-08-03T00:00:00Z', 240, 5.0, 1);",
            )
            .unwrap();
        let built = build(&connection).unwrap();
        assert_eq!(built.error_count, 1, "{}", built.errors.join(" | "));
        assert!(built.errors[0].contains("48 h"), "{}", built.errors[0]);
    }

    #[test]
    fn site_mapping() {
        assert_eq!(site_code("STA-01").as_deref(), Some("site_1"));
        assert_eq!(site_code("STA-10").as_deref(), Some("site_10"));
        assert_eq!(site_code("3").as_deref(), Some("site_3"));
        assert_eq!(site_code("STA-11"), None);
    }
}