//! The webview identifies files by album generation and index. A paste may also
//! name files outside the album, but only from the current CF_HDROP selection.
mod clipboard;
pub mod photoshop;
mod shell;
#[cfg(test)]
mod tests;
mod transfer;

use crate::{catalog::Album, worker, Shared};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::WebviewWindow;

#[derive(Clone)]
struct Source {
    path: PathBuf,
    image: bool,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Copy,
    Move,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Conflict {
    Rename,
    Overwrite,
    Skip,
}

#[derive(Serialize, Default, Debug)]
pub struct Report {
    completed: usize,
    skipped: usize,
    errors: Vec<String>,
    paths: Vec<PathBuf>,
}

fn selected(album: &Album, ids: Vec<usize>) -> Result<Vec<Source>, String> {
    if ids.is_empty() {
        return Err("请先选择文件".into());
    }
    let mut seen = std::collections::HashSet::new();
    ids.into_iter()
        .filter(|i| seen.insert(*i))
        .map(|id| {
            let item = album.entry(id)?;
            Ok(Source {
                path: item.path.clone(),
                image: item.image,
            })
        })
        .collect()
}

pub(crate) fn directory(path: &Path) -> Result<(), String> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(format!("无法访问文件夹 {}", path.display()));
    }
    Ok(())
}

pub(crate) fn file_name(name: &str) -> Result<(), String> {
    let base = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_uppercase();
    let reserved = matches!(
        base.as_str(),
        "CON" | "AUX" | "PRN" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        base.strip_prefix(prefix)
            .is_some_and(|s| s.chars().count() == 1 && "123456789¹²³".contains(s))
    });
    if name.is_empty()
        || reserved
        || name.ends_with(['.', ' '])
        || name.to_ascii_lowercase().starts_with(".fhv-")
        || name.chars().any(|c| c < ' ' || r#"<>:"/\|?*"#.contains(c))
    {
        return Err("请输入有效的 Windows 文件名，不包含路径或保留名称".into());
    }
    Ok(())
}

// One mutation batch at a time, including while collision names are reserved.
static MUTATIONS: Mutex<()> = Mutex::new(());

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn transfer_files(
    store: Shared<'_>,
    album: u64,
    ids: Vec<usize>,
    destination: PathBuf,
    action: Action,
    conflict: Conflict,
    paths: Option<Vec<PathBuf>>,
) -> Result<Report, String> {
    let a = store.album(album)?;
    worker(move || {
        let _guard = MUTATIONS.lock().map_err(|e| e.to_string())?;
        directory(&destination)?;
        let (sources, cut) = match paths {
            Some(paths) if ids.is_empty() => clipboard::paste(paths, action)?,
            Some(_) => return Err("不能混用所选文件和剪贴板".into()),
            None => (selected(&a, ids)?, None),
        };
        let mut report = transfer::batch(&sources, &destination, action, conflict)?;
        if let Some(sequence) = cut {
            if report.completed == sources.len() {
                if let Err(e) = clipboard::clear_if_unchanged(sequence) {
                    report.errors.push(format!("已移动，清空剪贴板失败 · {e}"));
                }
            }
        }
        Ok(report)
    })
    .await
}

#[tauri::command]
pub async fn rename_file(
    store: Shared<'_>,
    album: u64,
    id: usize,
    name: String,
) -> Result<PathBuf, String> {
    file_name(&name)?;
    let a = store.album(album)?;
    worker(move || {
        let _guard = MUTATIONS.lock().map_err(|e| e.to_string())?;
        let p = a.entry(id)?;
        transfer::rename(&p.path, p.image, &name)
    })
    .await
}

#[tauri::command]
pub async fn create_folder(parent: PathBuf, name: String) -> Result<PathBuf, String> {
    file_name(&name)?;
    worker(move || {
        directory(&parent)?;
        let folder = parent.join(name);
        match fs::create_dir(&folder) {
            Ok(()) => Ok(folder),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && folder.is_dir() => {
                Ok(folder)
            }
            Err(e) => Err(format!("创建文件夹失败 · {e}")),
        }
    })
    .await
}

#[tauri::command]
pub async fn recycle_files(
    store: Shared<'_>,
    album: u64,
    ids: Vec<usize>,
) -> Result<Report, String> {
    let sources = selected(store.album(album)?.as_ref(), ids)?;
    worker(move || {
        let _guard = MUTATIONS.lock().map_err(|e| e.to_string())?;
        shell::recycle(&sources)
    })
    .await
}

#[tauri::command]
pub async fn reveal_files(store: Shared<'_>, album: u64, ids: Vec<usize>) -> Result<(), String> {
    let a = store.album(album)?;
    let sources = selected(&a, ids)?;
    worker(move || shell::reveal(&a.root, &sources)).await
}

#[tauri::command]
pub async fn open_folder_in_explorer(path: PathBuf) -> Result<(), String> {
    worker(move || {
        directory(&path)?;
        shell::open_folder(&path)
    })
    .await
}

// Only numeric WGS-84 coordinates cross the IPC boundary. The webview
// cannot pass arbitrary URLs, file paths or shell arguments.
fn map_url(provider: &str, lat: f64, lon: f64) -> Option<String> {
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return None;
    }
    Some(match provider {
        "google" => format!("https://www.google.com/maps/search/?api=1&query={lat:.6}%2C{lon:.6}"),
        "amap" => format!("https://uri.amap.com/marker?position={lon:.6},{lat:.6}&coordinate=wgs84&src=FastHeifViewer"),
        "baidu" => format!("https://api.map.baidu.com/marker?location={lat:.6},{lon:.6}&coord_type=wgs84&title=GPS&content={lat:.6},{lon:.6}&output=html&src=webapp.JasonMa0012.FastHeifViewer"),
        "osm" => format!("https://www.openstreetmap.org/?mlat={lat:.6}&mlon={lon:.6}#map=16/{lat:.6}/{lon:.6}"),
        _ => return None,
    })
}

#[tauri::command]
pub async fn open_map(provider: String, lat: f64, lon: f64) -> Result<(), String> {
    let url = map_url(&provider, lat, lon).ok_or("map")?;
    worker(move || shell::open_map(&url)).await
}

#[tauri::command]
pub async fn copy_files(
    window: WebviewWindow,
    store: Shared<'_>,
    album: u64,
    ids: Vec<usize>,
    cut: bool,
) -> Result<(), String> {
    let sources = selected(store.album(album)?.as_ref(), ids)?;
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    worker(move || clipboard::write(hwnd, sources, cut)).await
}

#[tauri::command]
pub async fn clipboard_files() -> Result<clipboard::Selection, String> {
    worker(clipboard::read).await
}

#[tauri::command]
pub async fn drag_files(
    window: WebviewWindow,
    store: Shared<'_>,
    album: u64,
    ids: Vec<usize>,
) -> Result<&'static str, String> {
    let a = store.album(album)?;
    let sources = selected(&a, ids)?;
    // OLE's modal drag loop belongs to the UI thread. Dispatch after WebView2's
    // IPC handler returns so Windows can continue pumping drag messages.
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    window
        .run_on_main_thread(move || {
            let _ = tx.try_send(shell::drag(&a.root, &sources));
        })
        .map_err(|e| e.to_string())?;
    rx.recv().await.ok_or("拖放中断")?
}
