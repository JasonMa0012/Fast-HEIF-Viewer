#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod assist;
mod cache;
mod catalog;
mod convert;
mod files;
mod imaging;
mod metadata;
mod update;

use catalog::{Album, Store, Summary};
use imaging::{Details, Request};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::{atomic::Ordering, Arc},
};
use tauri::{ipc::Response, Manager, State};
type Shared<'a> = State<'a, Arc<Store>>;

// The Windows display language can differ from the regional format and WebView2 language.
#[tauri::command]
fn system_languages() -> Vec<String> {
    use windows::{
        core::PWSTR,
        Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME},
    };
    let (mut count, mut len) = (0, 0);
    unsafe {
        if GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, None, &mut len).is_err() {
            return Vec::new();
        }
        let mut buffer = vec![0u16; len as usize];
        if GetUserPreferredUILanguages(
            MUI_LANGUAGE_NAME,
            &mut count,
            Some(PWSTR(buffer.as_mut_ptr())),
            &mut len,
        )
        .is_err()
        {
            return Vec::new();
        }
        buffer
            .split(|&c| c == 0)
            .take_while(|tag| !tag.is_empty())
            .map(String::from_utf16_lossy)
            .collect()
    }
}

async fn worker<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

fn hif_to_acr() -> Option<PathBuf> {
    std::env::var_os("HIFTOACR_PATH")
        .map(PathBuf::from)
        .into_iter()
        .chain(
            std::env::current_exe()
                .ok()
                .map(|p| p.with_file_name("HIFtoACR.exe")),
        )
        .find(|p| p.is_absolute() && p.is_file())
}

#[derive(Serialize)]
struct Startup {
    #[serde(rename = "skipAutoUpdate")]
    skip_auto_update: bool,
    #[serde(rename = "storeManaged")]
    store_managed: bool,
    plugins: Vec<String>,
    canon: Option<u32>,
    errors: Vec<String>,
    path: Option<PathBuf>,
    acr: Option<PathBuf>,
}
#[tauri::command]
async fn startup(store: Shared<'_>) -> Result<Startup, String> {
    let store = store.inner().clone();
    worker(move || {
        let path = std::env::args_os()
            .nth(1)
            .map(PathBuf::from)
            .filter(|p| p.exists());
        Ok(Startup {
            skip_auto_update: cfg!(debug_assertions) || std::env::var_os("FHV_DATA_DIR").is_some(),
            store_managed: update::direct_updates().is_err(),
            canon: store.engines.canon_id(),
            plugins: store
                .engines
                .loaded
                .iter()
                .map(|p| p.name.clone())
                .collect(),
            errors: store.engines.errors.clone(),
            path,
            acr: hif_to_acr(),
        })
    })
    .await
}

#[tauri::command]
async fn open_album(
    path: PathBuf,
    plugins: bool,
    plugin_exceptions: Option<Vec<String>>,
    store: Shared<'_>,
) -> Result<Arc<Album>, String> {
    let store = store.inner().clone();
    let generation = store.generation.fetch_add(1, Ordering::AcqRel) + 1;
    worker(move || {
        store.open(
            path,
            plugins,
            &plugin_exceptions.unwrap_or_default(),
            generation,
        )
    })
    .await
}

#[tauri::command]
async fn inspect(album: u64, ids: Vec<usize>, store: Shared<'_>) -> Result<Vec<Summary>, String> {
    if ids.len() > 48 {
        return Err("请求过大".into());
    }
    let store = store.inner().clone();
    worker(move || {
        let mut out = Vec::new();
        for id in ids {
            let a = store.album(album)?;
            out.push(store.scan(&a, id)?);
        }
        Ok(out)
    })
    .await
}
#[tauri::command]
async fn exif(album: u64, id: usize, store: Shared<'_>) -> Result<Details, String> {
    let a = store.album(album)?;
    worker(move || imaging::details(&a.entry(id)?.path)).await
}
#[tauri::command]
async fn preview(
    album: u64,
    id: usize,
    req: Request,
    store: Shared<'_>,
) -> Result<Response, String> {
    let store = store.inner().clone();
    worker(move || {
        let a = store.album(album)?;
        let bytes = store.preview(&a, id, req)?;
        store.album(album)?;
        Ok(Response::new(bytes))
    })
    .await
}
#[tauri::command]
async fn save_metadata(
    album: u64,
    id: usize,
    edit: catalog::Edit,
    store: Shared<'_>,
) -> Result<Summary, String> {
    let store = store.inner().clone();
    worker(move || {
        let a = store.album(album)?;
        store.write(&a, id, edit)
    })
    .await
}
#[tauri::command]
async fn external(
    album: u64,
    ids: Vec<usize>,
    exe: PathBuf,
    store: Shared<'_>,
) -> Result<u32, String> {
    let a = store.album(album)?;
    worker(move || {
        if !exe.is_absolute()
            || !exe.is_file()
            || !exe
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
        {
            return Err("找不到外部程序，请在设置中选择 EXE 文件".into());
        }
        if ids.is_empty() {
            return Err("请先选择照片".into());
        }
        let mut cmd = Command::new(&exe);
        let mut len = exe.as_os_str().len();
        for id in ids {
            let file = &a.entry(id)?.path;
            len += imaging::wide(file).len() + 3;
            if len > 32760 {
                return Err("所选文件路径超过 Windows 命令行上限，请分批打开".into());
            }
            cmd.arg(file);
        }
        cmd.current_dir(exe.parent().unwrap_or(Path::new(".")));
        cmd.spawn()
            .map(|proc| proc.id())
            .map_err(|e| format!("启动失败 · {e}"))
    })
    .await
}
#[tauri::command]
async fn display_info(window: tauri::WebviewWindow) -> Result<(bool, u32), String> {
    let handle = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    worker(move || Ok(imaging::display(handle as *mut _))).await
}
#[tauri::command]
async fn configure_cache(store: Shared<'_>, settings: cache::Settings) -> Result<PathBuf, String> {
    let store = store.inner().clone();
    worker(move || store.cache.configure(settings).map_err(|e| e.to_string())).await
}
#[tauri::command]
async fn clear_cache(store: Shared<'_>) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.cache.clear().map_err(|e| e.to_string())).await
}
fn main() {
    let cache = cache::default_root(std::env::var_os("FHV_DATA_DIR"));
    let mut context = tauri::generate_context!();
    let browser_args = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    for window in &mut context.config_mut().app.windows {
        cache::set_webview_cache(&mut window.additional_browser_args, &cache, &browser_args);
    }
    tauri::Builder::default()
        .manage(assist::Current::default())
        .manage(convert::Current::default())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            app.manage(Arc::new(Store::new(cache)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            update::check_update,
            update::install_update,
            update::open_releases,
            update::open_project,
            system_languages,
            startup,
            open_album,
            catalog::list_folders,
            files::transfer_files,
            files::rename_file,
            files::create_folder,
            files::recycle_files,
            files::reveal_files,
            files::open_folder_in_explorer,
            files::open_map,
            files::photoshop::open_photoshop,
            files::photoshop::open_camera_raw,
            files::copy_files,
            files::clipboard_files,
            files::drag_files,
            inspect,
            exif,
            imaging::metadata_fields,
            metadata::advanced::tag_values,
            metadata::advanced::tag_names,
            metadata::advanced::release_metadata_workers,
            convert::prepare_export,
            convert::cancel_export,
            convert::export_photo,
            convert::heif_caps,
            preview,
            assist::canon_preview,
            assist::cancel_canon,
            save_metadata,
            external,
            display_info,
            configure_cache,
            clear_cache
        ])
        .build(context)
        .expect("Failed to start FastHeifViewer")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<Arc<Store>>().tags.close();
            }
        });
}
