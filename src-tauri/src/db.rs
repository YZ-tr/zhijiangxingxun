//! SQLite 访问层。
//!
//! Python 引擎把 60 万条窗口写进 results.db，Rust 只做「只读 + 分页」：
//!   · 窗口分页：WHERE 过滤 + ORDER BY score DESC LIMIT/OFFSET
//!   · 占用聚合：station × 1 小时的预聚合表
//!   · 站址、元信息
//!
//! 连接一律用 SQLITE_OPEN_READ_ONLY + busy_timeout，避免与仍在写入的 Python
//! 进程抢锁（引擎侧已开启 WAL）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::types::Value;
use rusqlite::{params_from_iter, Connection, OpenFlags};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRow {
    pub id: String,
    /// TLE 编目号：同名卫星可能有多颗（例如 9 个 "IUS R/B(2)"），3D 轨迹必须按它取
    pub sat_id: String,
    pub satellite: String,
    pub station: String,
    pub start_time: String,
    pub duration: i64,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowPage {
    pub data: Vec<WindowRow>,
    pub total: i64,
    pub max_score: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowFilters {
    pub min_score: Option<f64>,
    pub only_scheduled: Option<bool>,
}

/// 甘特图一行：一条已排程观测窗口
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GanttRow {
    pub id: i64,
    pub station: String,
    pub satellite: String,
    pub sat_id: String,
    pub start_time: String,
    pub duration: i64,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OccupancyCell {
    pub station: String,
    pub hour_start: String,
    pub count: i64,
    pub conflicts: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StationRow {
    pub id: String,
    pub name: String,
    pub lon: f64,
    pub lat: f64,
    pub alt_m: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbInfo {
    pub db_path: String,
    pub total: i64,
    pub scheduled: i64,
    pub max_score: f64,
    pub stations: i64,
    pub mode: String,
    pub algorithm: String,
    pub generated_at: String,
}

fn open_readonly(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    Ok(connection)
}

/// 统一的「打开当前结果库」入口：文件不存在时给出可读的错误
pub fn connect(path: &Path) -> Result<Connection, String> {
    if !path.exists() {
        return Err("尚未生成结果库，请先导入数据并开始规划".to_string());
    }
    open_readonly(path).map_err(|error| format!("打开结果库失败：{error}"))
}

fn build_where(filters: &WindowFilters) -> (String, Vec<Value>) {
    let mut clause = String::new();
    let mut params: Vec<Value> = Vec::new();
    if let Some(min_score) = filters.min_score {
        clause.push_str(" AND score >= ?");
        params.push(Value::Real(min_score));
    }
    if filters.only_scheduled.unwrap_or(false) {
        clause.push_str(" AND scheduled = 1");
    }
    (clause, params)
}

/// 分页查询：LIMIT/OFFSET + 同条件的 COUNT(*)，一次返回当前页与总数
pub fn query_windows(
    connection: &Connection,
    page: i64,
    page_size: i64,
    filters: &WindowFilters,
) -> Result<WindowPage, String> {
    let (clause, params) = build_where(filters);

    let total: i64 = connection
        .query_row(
            &format!("SELECT COUNT(*) FROM windows WHERE 1 = 1{clause}"),
            params_from_iter(params.iter()),
            |row| row.get(0),
        )
        .map_err(|error| format!("统计窗口总数失败：{error}"))?;

    let max_score: f64 = connection
        .query_row(
            &format!("SELECT COALESCE(MAX(score), 0) FROM windows WHERE 1 = 1{clause}"),
            params_from_iter(params.iter()),
            |row| row.get(0),
        )
        .unwrap_or(0.0);

    let limit = page_size.clamp(1, 1000);
    let offset = page.max(0) * limit;
    let sql = format!(
        "SELECT id, sat_id, satellite, station, start_time, duration, score FROM windows \
         WHERE 1 = 1{clause} ORDER BY score DESC, id ASC LIMIT ? OFFSET ?"
    );

    let mut page_params = params;
    page_params.push(Value::Integer(limit));
    page_params.push(Value::Integer(offset));

    let mut statement = connection
        .prepare(&sql)
        .map_err(|error| format!("准备分页查询失败：{error}"))?;
    let mut rows = statement
        .query(params_from_iter(page_params.iter()))
        .map_err(|error| format!("执行分页查询失败：{error}"))?;

    let mut data = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let id: i64 = row.get(0).map_err(|error| error.to_string())?;
        data.push(WindowRow {
            id: format!("W-{id:06}"),
            sat_id: row.get(1).map_err(|error| error.to_string())?,
            satellite: row.get(2).map_err(|error| error.to_string())?,
            station: row.get(3).map_err(|error| error.to_string())?,
            start_time: row.get(4).map_err(|error| error.to_string())?,
            duration: row.get(5).map_err(|error| error.to_string())?,
            score: row.get(6).map_err(|error| error.to_string())?,
        });
    }

    Ok(WindowPage {
        data,
        total,
        max_score,
    })
}

/// 甘特图数据：只取已排程窗口，可按时间范围收窄并限制条数（避免一次塞进图表）
pub fn query_gantt(
    connection: &Connection,
    from: Option<&str>,
    to: Option<&str>,
    limit: i64,
) -> Result<Vec<GanttRow>, String> {
    let mut sql = String::from(
        "SELECT id, station, satellite, sat_id, start_time, duration, score FROM windows WHERE scheduled = 1",
    );
    let mut params: Vec<Value> = Vec::new();
    if let Some(from) = from.filter(|value| !value.is_empty()) {
        sql.push_str(" AND start_time >= ?");
        params.push(Value::Text(from.to_string()));
    }
    if let Some(to) = to.filter(|value| !value.is_empty()) {
        sql.push_str(" AND start_time < ?");
        params.push(Value::Text(to.to_string()));
    }
    sql.push_str(" ORDER BY start_time LIMIT ?");
    params.push(Value::Integer(limit.clamp(1, 50_000)));

    let mut statement = connection
        .prepare(&sql)
        .map_err(|error| format!("准备甘特查询失败：{error}"))?;
    let mut rows = statement
        .query(params_from_iter(params.iter()))
        .map_err(|error| format!("执行甘特查询失败：{error}"))?;

    let mut data = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        data.push(GanttRow {
            id: row.get(0).map_err(|error| error.to_string())?,
            station: row.get(1).map_err(|error| error.to_string())?,
            satellite: row.get(2).map_err(|error| error.to_string())?,
            sat_id: row.get(3).map_err(|error| error.to_string())?,
            start_time: row.get(4).map_err(|error| error.to_string())?,
            duration: row.get(5).map_err(|error| error.to_string())?,
            score: row.get(6).map_err(|error| error.to_string())?,
        });
    }
    Ok(data)
}

pub fn query_occupancy(connection: &Connection) -> Result<Vec<OccupancyCell>, String> {
    let mut statement = connection
        .prepare("SELECT station, hour_start, count, conflicts FROM occupancy ORDER BY station, hour_start")
        .map_err(|error| format!("准备占用查询失败：{error}"))?;
    let mut rows = statement.query([]).map_err(|error| error.to_string())?;
    let mut cells = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        cells.push(OccupancyCell {
            station: row.get(0).map_err(|error| error.to_string())?,
            hour_start: row.get(1).map_err(|error| error.to_string())?,
            count: row.get(2).map_err(|error| error.to_string())?,
            conflicts: row.get(3).map_err(|error| error.to_string())?,
        });
    }
    Ok(cells)
}

pub fn query_stations(connection: &Connection) -> Result<Vec<StationRow>, String> {
    let mut statement = connection
        .prepare("SELECT id, name, lon, lat, alt_m FROM stations ORDER BY CAST(id AS INTEGER)")
        .map_err(|error| format!("准备站址查询失败：{error}"))?;
    let mut rows = statement.query([]).map_err(|error| error.to_string())?;
    let mut stations = Vec::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        stations.push(StationRow {
            id: row.get(0).map_err(|error| error.to_string())?,
            name: row.get(1).map_err(|error| error.to_string())?,
            lon: row.get(2).map_err(|error| error.to_string())?,
            lat: row.get(3).map_err(|error| error.to_string())?,
            alt_m: row.get(4).map_err(|error| error.to_string())?,
        });
    }
    Ok(stations)
}

pub fn read_info(connection: &Connection, db_path: &Path) -> Result<DbInfo, String> {
    let mut statement = connection
        .prepare("SELECT key, value FROM meta")
        .map_err(|error| format!("准备元信息查询失败：{error}"))?;
    let mut rows = statement.query([]).map_err(|error| error.to_string())?;
    let mut doc: HashMap<String, String> = HashMap::new();
    while let Some(row) = rows.next().map_err(|error| error.to_string())? {
        let key: String = row.get(0).map_err(|error| error.to_string())?;
        let value: String = row.get(1).map_err(|error| error.to_string())?;
        doc.insert(key, value);
    }

    Ok(DbInfo {
        db_path: db_path.to_string_lossy().to_string(),
        total: doc.get("total_windows").and_then(|value| value.parse().ok()).unwrap_or(0),
        scheduled: doc
            .get("scheduled_windows")
            .and_then(|value| value.parse().ok())
            .unwrap_or(0),
        max_score: doc.get("max_score").and_then(|value| value.parse().ok()).unwrap_or(0.0),
        stations: doc.get("stations").and_then(|value| value.parse().ok()).unwrap_or(0),
        mode: doc.get("mode").cloned().unwrap_or_default(),
        // 这一份结果是用哪种排程策略跑出来的（balanced / coverage / priority）
        algorithm: doc.get("algorithm").cloned().unwrap_or_default(),
        generated_at: doc.get("generated_at").cloned().unwrap_or_default(),
    })
}

/// 结果库默认位置：应用数据目录 / results.db
pub fn default_db_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("results.db")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_connection() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE windows (
                    id INTEGER PRIMARY KEY, sat_id TEXT, satellite TEXT, station TEXT,
                    start_time TEXT, duration INTEGER, score REAL, scheduled INTEGER
                );
                INSERT INTO windows VALUES
                    (1, '1', 'SAT-A', '1', '2026-08-01T00:00:00Z', 120, 5.0, 1),
                    (2, '2', 'SAT-B', '2', '2026-08-01T01:00:00Z', 240, 3.0, 0),
                    (3, '3', 'SAT-C', '1', '2026-08-01T02:00:00Z', 120, 1.2, 1);",
            )
            .unwrap();
        connection
    }

    #[test]
    fn pagination_slices_and_counts() {
        let connection = fixture_connection();
        let page = query_windows(&connection, 0, 2, &WindowFilters::default()).unwrap();
        assert_eq!(page.total, 3);
        assert_eq!(page.data.len(), 2);
        assert_eq!(page.data[0].id, "W-000001");
        assert_eq!(page.data[0].score, 5.0);
        assert_eq!(page.max_score, 5.0);

        let second = query_windows(&connection, 1, 2, &WindowFilters::default()).unwrap();
        assert_eq!(second.data.len(), 1);
        assert_eq!(second.data[0].id, "W-000003");
    }

    #[test]
    fn gantt_returns_only_scheduled_rows_in_range() {
        let connection = fixture_connection();
        let all = query_gantt(&connection, None, None, 100).unwrap();
        assert_eq!(all.len(), 2, "只有 scheduled=1 的两行");
        assert_eq!(all[0].station, "1");
        assert_eq!(all[0].satellite, "SAT-A");
        assert_eq!(all[0].sat_id, "1");

        let ranged = query_gantt(
            &connection,
            Some("2026-08-01T01:00:00Z"),
            Some("2026-08-01T03:00:00Z"),
            100,
        )
        .unwrap();
        assert_eq!(ranged.len(), 1);
        assert_eq!(ranged[0].start_time, "2026-08-01T02:00:00Z");
    }

    #[test]
    fn filters_apply_to_rows_and_total() {
        let connection = fixture_connection();
        let filters = WindowFilters {
            min_score: Some(2.0),
            only_scheduled: Some(true),
        };
        let page = query_windows(&connection, 0, 50, &filters).unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.data.len(), 1);
        assert_eq!(page.data[0].satellite, "SAT-A");
    }
}