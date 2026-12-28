//! Portable Windows updates. The WebView can neither supply a URL nor choose the install directory.
use crate::worker;
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    sync::Mutex,
};
use windows::{
    core::w,
    Win32::{
        System::Threading::CREATE_NO_WINDOW,
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    },
};

const SCRIPT: &str = include_str!("update.ps1");
const PUBLIC: &str = include_str!("update-public.xml");
static PENDING: Mutex<Option<String>> = Mutex::new(None);

#[derive(Serialize, Deserialize)]
pub struct Update {
    version: String,
    notes: String,
    source: String,
    #[serde(skip_serializing)]
    manifest: String,
}

fn helper(app: &tauri::AppHandle, action: &str) -> Result<Command, String> {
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

#[tauri::command]
pub fn open_releases() -> Result<(), String> {
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            w!("https://github.com/JasonMa0012/Fast-HEIF-Viewer/releases"),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err("network".into());
    }
    Ok(())
}
