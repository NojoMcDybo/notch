//! Mac: AirPods gehoeren dort schon zum System, keine eigene Karte (siehe airpods.rs).

#[tauri::command]
pub async fn airpods_connect() -> Result<(), String> {
    Err("Nur unter Windows".into())
}

#[tauri::command]
pub async fn airpods_release() -> Result<(), String> {
    Err("Nur unter Windows".into())
}

pub fn spawn(_app: tauri::AppHandle) {}
