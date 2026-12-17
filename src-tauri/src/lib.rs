mod calc;
mod db;
mod export;
mod sidecar;
mod tasks;

use calc::CalcState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(CalcState::default())
        .invoke_handler(tauri::generate_handler![
            calc::probe_environment,
            calc::probe_earth_model,
            calc::start_real_calculation,
            calc::start_mock_calculation,
            calc::demo_progress,
            calc::cancel_planning,
            calc::export_result,
            export::export_submission,
            calc::set_active_db,
            calc::get_windows_paginated,
            calc::get_occupancy,
            calc::get_gantt_data,
            calc::get_satellite_trajectory,
            calc::get_stations,
            calc::get_db_info,
            calc::read_text_file,
            calc::save_priority_file,
            tasks::save_task_config,
            tasks::get_all_tasks,
            tasks::delete_task,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}