mod agent;
mod keys;
mod paths;
mod setup;

use tauri::Manager;

/// Copies a finished video to where the user chose to save it.
#[tauri::command]
async fn copy_file(src: String, dst: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || std::fs::copy(&src, &dst).map(|_| ()))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Writes binary bytes (e.g. a PNG frame snapshot) to a user-chosen path.
#[tauri::command]
async fn write_binary_file(dst: String, data: Vec<u8>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || std::fs::write(&dst, &data))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(agent::AgentProc::default())
        .invoke_handler(tauri::generate_handler![
            setup::env_status,
            setup::env_install,
            setup::env_remove,
            agent::agent_start,
            agent::agent_send,
            agent::agent_stop,
            keys::set_api_key,
            keys::has_api_key,
            keys::key_kind,
            keys::get_invite_code,
            keys::delete_api_key,
            copy_file,
            write_binary_file,
        ])
        .build(tauri::generate_context!())
        .expect("error while running Manim AI");

    app.run(|handle, event| {
        // don't leave the Python engine (or a render) running after the window closes
        if let tauri::RunEvent::Exit = event {
            handle.state::<agent::AgentProc>().stop();
        }
    });
}
