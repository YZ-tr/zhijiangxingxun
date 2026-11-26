//! 任务配置持久化：app_data_dir/tasks/<task_id>.json
//!
//! 每个任务一个 JSON 文件，内容就是前端 TaskConfig 的序列化结果。
//! 写入前校验 id（只允许字母/数字/-/_），避免路径穿越。

use std::fs;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

fn tasks_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("获取应用数据目录失败：{error}"))?
        .join("tasks");
    if !dir.exists() {
        fs::create_dir_all(&dir).map_err(|error| format!("创建 tasks 目录失败：{error}"))?;
    }
    Ok(dir)
}

/// 任务 id 校验（也用于结果库文件名）
pub fn safe_id(id: &str) -> Result<&str, String> {
    if id.is_empty() || id.len() > 128 {
        return Err("任务 id 非法（长度需在 1–128 之间）".to_string());
    }
    if !id
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("任务 id 只能包含字母、数字、- 和 _".to_string());
    }
    Ok(id)
}

/// 每个任务一份结果库：app_data_dir/results/<task_id>.db
pub fn results_db_path(app: &AppHandle, task_id: &str) -> Result<PathBuf, String> {
    let id = safe_id(task_id)?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("获取应用数据目录失败：{error}"))?
        .join("results");
    if !dir.exists() {
        fs::create_dir_all(&dir).map_err(|error| format!("创建 results 目录失败：{error}"))?;
    }
    Ok(dir.join(format!("{id}.db")))
}

/* ---------------- 纯文件读写（便于单测） ---------------- */

fn write_task_json(dir: &Path, task_json: &str) -> Result<(), String> {
    let parsed: serde_json::Value =
        serde_json::from_str(task_json).map_err(|error| format!("任务 JSON 解析失败：{error}"))?;
    let id = parsed
        .get("id")
        .and_then(|value| value.as_str())
        .ok_or_else(|| "任务 JSON 缺少 id 字段".to_string())?;
    let id = safe_id(id)?;
    if !dir.exists() {
        fs::create_dir_all(dir).map_err(|error| format!("创建 tasks 目录失败：{error}"))?;
    }
    fs::write(dir.join(format!("{id}.json")), task_json).map_err(|error| format!("写入任务失败：{error}"))
}

fn read_task_jsons(dir: &Path) -> Result<Vec<String>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut items: Vec<(String, std::time::SystemTime)> = Vec::new();
    for entry in fs::read_dir(dir).map_err(|error| format!("读取 tasks 目录失败：{error}"))? {
        let entry = match entry {
            Ok(value) => value,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        let text = match fs::read_to_string(&path) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let modified = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        items.push((text, modified));
    }
    items.sort_by(|left, right| right.1.cmp(&left.1));
    Ok(items.into_iter().map(|(text, _)| text).collect())
}

fn remove_task_json(dir: &Path, task_id: &str) -> Result<(), String> {
    let id = safe_id(task_id)?;
    let path = dir.join(format!("{id}.json"));
    if path.exists() {
        fs::remove_file(&path).map_err(|error| format!("删除任务失败：{error}"))?;
    }
    Ok(())
}

/* ---------------- Commands ---------------- */

#[tauri::command]
pub fn save_task_config(app: AppHandle, task_json: String) -> Result<(), String> {
    write_task_json(&tasks_dir(&app)?, &task_json)
}

#[tauri::command]
pub fn get_all_tasks(app: AppHandle) -> Result<Vec<String>, String> {
    read_task_jsons(&tasks_dir(&app)?)
}

#[tauri::command]
pub fn delete_task(app: AppHandle, task_id: String) -> Result<(), String> {
    remove_task_json(&tasks_dir(&app)?, &task_id)?;
    // 顺带清掉这个任务的结果库（含 WAL 附属文件）
    let db_path = results_db_path(&app, &task_id)?;
    for suffix in ["", "-wal", "-shm"] {
        let path = PathBuf::from(format!("{}{}", db_path.to_string_lossy(), suffix));
        if path.exists() {
            let _ = fs::remove_file(path);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("satobs_tasks_{tag}_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn task_id_guard_rejects_path_traversal() {
        assert!(safe_id("b6a1c2d3-1234-5678-9abc-def012345678").is_ok());
        assert!(safe_id("task_01").is_ok());
        assert!(safe_id("../evil").is_err());
        assert!(safe_id("a/b").is_err());
        assert!(safe_id("").is_err());
    }

    #[test]
    fn save_list_delete_roundtrip() {
        let dir = temp_dir("roundtrip");
        let first = r#"{"id":"t1","name":"任务一"}"#;
        let second = r#"{"id":"t2","name":"任务二"}"#;
        write_task_json(&dir, first).unwrap();
        write_task_json(&dir, second).unwrap();

        let listed = read_task_jsons(&dir).unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().any(|item| item.contains("任务一")));

        remove_task_json(&dir, "t1").unwrap();
        let listed = read_task_jsons(&dir).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].contains("任务二"));

        // 不存在的 id 删除也不报错
        remove_task_json(&dir, "t3").unwrap();
        // 非法 id 会被拒绝
        assert!(remove_task_json(&dir, "../x").is_err());
        // 缺 id 的 JSON 会被拒绝
        assert!(write_task_json(&dir, r#"{"name":"no id"}"#).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}