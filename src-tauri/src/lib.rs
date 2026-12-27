use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

fn decode_percent_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[tauri::command]
async fn save_export_file(
    window: tauri::WebviewWindow,
    request: Request<'_>,
) -> Result<Option<String>, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(raw) => raw.clone(),
        InvokeBody::Json(_) => {
            return Err("Expected raw binary payload for save_export_file.".to_string());
        }
    };

    let headers = request.headers();
    let file_name = headers
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .map(decode_percent_utf8)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "export.bin".to_string());

    let filter_name = headers
        .get("x-filter-name")
        .and_then(|v| v.to_str().ok())
        .map(decode_percent_utf8)
        .filter(|s| !s.is_empty());

    let extensions: Vec<String> = headers
        .get("x-filter-extensions")
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(',')
                .map(|ext| ext.trim().trim_start_matches('.').to_string())
                .filter(|ext| !ext.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let mut builder = window.dialog().file().set_parent(&window).set_file_name(&file_name);

    if let Some(ref name) = filter_name {
        if !extensions.is_empty() {
            let ext_refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
            builder = builder.add_filter(name, &ext_refs);
        }
    }

    let (tx, rx) = std::sync::mpsc::channel();
    builder.save_file(move |picked| {
        let _ = tx.send(picked);
    });

    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| format!("Save dialog task failed: {e}"))?;

    let Some(file_path) = picked else {
        return Ok(None);
    };

    let path = file_path
        .into_path()
        .map_err(|e| format!("Invalid save destination path: {e}"))?;

    std::fs::write(&path, &bytes).map_err(|e| format!("Failed to write file: {e}"))?;

    Ok(Some(path.to_string_lossy().into_owned()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![save_export_file])
        .run(tauri::generate_context!())
        .expect("error while running MagicalLute");
}
