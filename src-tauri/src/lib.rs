mod calc;
mod sidecar;

use calc::CalcState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(CalcState::default())
        .invoke_handler(tauri::generate_handler![
            calc::probe_environment,
            calc::start_mock_calculation,
            calc::start_planning,
            calc::demo_progress,
            calc::cancel_planning,
            calc::export_result,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}