//! Only unpackaged installs may use the signed ZIP updater.
use crate::worker;
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    sync::Mutex,
};
use windows::{
    core::{w, HSTRING},
    Win32::{
        Foundation::{APPMODEL_ERROR_NO_PACKAGE, WIN32_ERROR},
        Storage::Packaging::Appx::GetCurrentPackageFullName,
        System::Threading::CREATE_NO_WINDOW,
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    },
};

const SCRIPT: &str = include_str!("update.ps1");
const PUBLIC: &str = include_str!("update-public.xml");
// Tauri omits bundle.homepage from the generated runtime configuration.
const PROJECT_URL: &str = "https://github.com/JasonMa0012/Fast-HEIF-Viewer";
static PENDING: Mutex<Option<String>> = Mutex::new(None);

// A zero-sized query returns ERROR_INSUFFICIENT_BUFFER for a packaged process.
// Only an explicit "no package" permits a direct download or file replacement.
fn allow_direct_update(status: WIN32_ERROR) -> Result<(), String> {
    if status == APPMODEL_ERROR_NO_PACKAGE {
        Ok(())
    } else {
        Err("managed".into())
    }
}

pub fn direct_updates() -> Result<(), String> {
    let mut length = 0;
    allow_direct_update(unsafe { GetCurrentPackageFullName(&mut length, None) })
}

#[derive(Serialize, Deserialize)]
pub struct Update {
    version: String,
    notes: String,
    source: String,
    #[serde(skip_serializing)]
    manifest: String,
}

fn helper(app: &tauri::AppHandle, action: &str) -> Result<Command, String> {
    direct_updates()?;
    let system =
        std::path::PathBuf::from(std::env::var_os("SystemRoot").ok_or("install")?).join("System32");
    let mut cmd = Command::new(system.join(r"WindowsPowerShell\v1.0\powershell.exe"));
    cmd.current_dir(&system)
        .creation_flags(CREATE_NO_WINDOW.0)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            SCRIPT,
        ])
        .env("FHV_CURRENT", app.package_info().version.to_string())
        .env("FHV_PUBLIC", PUBLIC.trim())
        .env("FHV_BUNDLED", env!("FHV_BUNDLED"))
        .env("FHV_ACTION", action)
        .env("FHV_PARENT", std::process::id().to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    Ok(cmd)
}

fn failure(message: &str) -> String {
    match message.trim() {
        e @ ("network" | "invalid" | "readonly") => e.into(),
        _ => "install".into(),
    }
}

#[tauri::command]
pub async fn check_update(app: tauri::AppHandle) -> Result<Option<Update>, String> {
    worker(move || {
        let mut pending = PENDING.try_lock().map_err(|_| "busy")?;
        *pending = None;
        let output = helper(&app, "check")?.output().map_err(|_| "network")?;
        let msg = String::from_utf8(output.stdout).map_err(|_| "invalid")?;
        if !output.status.success() {
            return Err(failure(&msg));
        }
        let response: Option<Update> = serde_json::from_str(msg.trim()).map_err(|_| "invalid")?;
        *pending = response.as_ref().map(|update| update.manifest.clone());
        Ok(response)
    })
    .await
}

#[tauri::command]
pub async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    worker(move || {
        let mut pending = PENDING.try_lock().map_err(|_| "busy")?;
        let mut process = helper(&app, "install")?
            .env("FHV_MANIFEST", pending.as_ref().ok_or("invalid")?)
            .spawn()
            .map_err(|_| "install")?;
        let mut line = String::new();
        BufReader::new(process.stdout.take().ok_or("install")?)
            .read_line(&mut line)
            .map_err(|_| "install")?;
        if line.trim() != "ready" {
            let _ = process.wait();
            return Err(failure(&line));
        }
        // Commit only after the signed bundle has been staged and the UI has
        // locked edits. A failed download leaves the current process running.
        process
            .stdin
            .take()
            .ok_or("install")?
            .write_all(b"install\r\n")
            .map_err(|_| "install")?;
        *pending = None;
        app.exit(0);
        Ok(())
    })
    .await
}

// Only the built-in project homepage and a native-selected suffix reach the shell.
fn open_project_page(suffix: &str) -> Result<(), String> {
    let url = HSTRING::from(format!("{PROJECT_URL}{suffix}"));
    let result = unsafe { ShellExecuteW(None, w!("open"), &url, None, None, SW_SHOWNORMAL) };
    if result.0 as isize <= 32 {
        return Err("network".into());
    }
    Ok(())
}

#[tauri::command]
pub fn open_project() -> Result<(), String> {
    open_project_page("")
}

#[tauri::command]
pub fn open_releases() -> Result<(), String> {
    direct_updates()?;
    open_project_page("/releases")
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::{
        ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS,
    };

    #[test]
    fn project_link_matches_the_address_shown_in_about() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["bundle"]["homepage"], PROJECT_URL);
        assert!(SCRIPT.contains(&format!("'{PROJECT_URL}/releases'")));
    }

    #[test]
    fn direct_update_requires_an_explicit_unpacked_process() {
        assert!(allow_direct_update(APPMODEL_ERROR_NO_PACKAGE).is_ok());
        for status in [
            ERROR_SUCCESS,
            ERROR_INSUFFICIENT_BUFFER,
            ERROR_ACCESS_DENIED,
        ] {
            assert_eq!(allow_direct_update(status).unwrap_err(), "managed");
        }
    }
}
