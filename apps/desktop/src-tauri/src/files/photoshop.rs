//! Built-in Photoshop and Camera Raw launchers. Keep all scripting native:
//! the webview only supplies album indices, never script text or program paths.
use super::{selected, shell::Ole, Source};
use crate::{hif_to_acr, worker, Shared};
use std::{
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};
use windows::{
    core::{w, GUID, PCWSTR},
    Win32::System::{
        Com::{
            CLSIDFromProgIDEx, CoCreateInstance, IDispatch, CLSCTX_LOCAL_SERVER, DISPATCH_METHOD,
            DISPATCH_PROPERTYPUT, DISPPARAMS,
        },
        Ole::DISPID_PROPERTYPUT,
        Threading::CREATE_NO_WINDOW,
        Variant::VARIANT,
    },
};

#[tauri::command]
pub async fn open_photoshop(
    store: Shared<'_>,
    album: u64,
    ids: Vec<usize>,
) -> Result<bool, String> {
    let a = store.album(album)?;
    let files = selected(&a, ids)?;
    worker(move || open(files, Mode::Photoshop)).await
}

#[tauri::command]
pub async fn open_camera_raw(
    store: Shared<'_>,
    album: u64,
    ids: Vec<usize>,
    convert_hif: bool,
) -> Result<bool, String> {
    let a = store.album(album)?;
    let files = selected(&a, ids)?;
    worker(move || open(files, Mode::CameraRaw { convert_hif })).await
}

#[derive(Clone, Copy)]
enum Mode {
    Photoshop,
    CameraRaw { convert_hif: bool },
}

fn extension(path: &Path) -> String {
    path.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
}

fn validate(file: &Source, mode: Mode) -> Result<(), String> {
    let ext = extension(&file.path);
    let accepted = match mode {
        Mode::Photoshop => file.image || matches!(ext.as_str(), "psd" | "psb"),
        Mode::CameraRaw { convert_hif } => {
            if ext == "hif" && !convert_hif {
                return Err("请先确认创建或复用 HIF 的 JXL 工作副本".into());
            }
            file.image
                && (crate::catalog::raw_type(&ext)
                    || matches!(
                        ext.as_str(),
                        "hif"
                            | "heic"
                            | "heif"
                            | "jpg"
                            | "jpeg"
                            | "jpe"
                            | "jfif"
                            | "tif"
                            | "tiff"
                            | "jxl"
                            | "avif"
                    ))
        }
    };
    if !accepted {
        return Err(format!("所选格式不适用 · {}", file.path.display()));
    }
    if !file.path.is_file() || file.path.is_symlink() {
        return Err(format!("无法读取原文件 · {}", file.path.display()));
    }
    Ok(())
}

// Only the HIF path needs the optional, lossless PQ converter. Never run the
// external launcher's multi-file workflow, which combines images as layers.
fn convert(path: &Path) -> Result<PathBuf, String> {
    let home = hif_to_acr()
        .and_then(|p| p.parent().map(Path::to_owned))
        .filter(|p| {
            p.is_absolute()
                && p.join("convert.py").is_file()
                && p.join("runtime/python.exe").is_file()
        })
        .ok_or("HIF 转换需要完整的 HIFtoACR 安装，请检查 HIFTOACR_PATH")?;
    let mut name = path.file_stem().unwrap_or_default().to_owned();
    name.push("_ACR.jxl");
    let target = path.with_file_name(name);
    if target.is_symlink() {
        return Err(format!("工作副本不能是链接 · {}", target.display()));
    }
    let output = Command::new(home.join("runtime/python.exe"))
        .current_dir(&home)
        .args(["-I", "-B", "-X", "utf8"])
        .arg(home.join("convert.py"))
        .arg(path)
        .creation_flags(CREATE_NO_WINDOW.0)
        .output()
        .map_err(|e| format!("启动 HIF 转换器失败 · {e}"))?;
    if !output.status.success() || !target.is_file() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "HIF 转换失败 · {}",
            stderr.trim().lines().last().unwrap_or("未生成 JXL")
        ));
    }
    Ok(target)
}

fn script(path: &Path, camera_raw: bool) -> Result<String, String> {
    let json = serde_json::to_string(path)
        .map_err(|_| "Photoshop 无法识别所选文件名")?
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    Ok(format!(
        "{}({json},{camera_raw})",
        include_str!("open.jsx").trim_end()
    ))
}

fn member(app: &IDispatch, name: PCWSTR) -> windows::core::Result<i32> {
    let mut id = 0;
    unsafe { app.GetIDsOfNames(&GUID::zeroed(), &name, 1, 0, &mut id)? };
    Ok(id)
}

// Use the registered local server, including non-default installation paths.
// The STA guard outlives all IDispatch and VARIANT values.
fn photoshop() -> windows::core::Result<IDispatch> {
    unsafe {
        let clsid = CLSIDFromProgIDEx(w!("Photoshop.Application"))?;
        let app: IDispatch = CoCreateInstance(&clsid, None, CLSCTX_LOCAL_SERVER)?;
        let mut visible = VARIANT::from(true);
        let mut put = DISPID_PROPERTYPUT;
        let args = DISPPARAMS {
            rgvarg: &mut visible,
            cArgs: 1,
            rgdispidNamedArgs: &mut put,
            cNamedArgs: 1,
        };
        app.Invoke(
            member(&app, w!("Visible"))?,
            &GUID::zeroed(),
            0,
            DISPATCH_PROPERTYPUT,
            &args,
            None,
            None,
            None,
        )?;
        Ok(app)
    }
}

fn execute(app: &IDispatch, script: &str) -> windows::core::Result<String> {
    let mut code = VARIANT::from(script);
    let args = DISPPARAMS {
        rgvarg: &mut code,
        cArgs: 1,
        ..Default::default()
    };
    let mut result = VARIANT::default();
    unsafe {
        app.Invoke(
            member(app, w!("DoJavaScript"))?,
            &GUID::zeroed(),
            0,
            DISPATCH_METHOD,
            &args,
            Some(&mut result),
            None,
            None,
        )?;
    }
    Ok(result.to_string())
}

fn open(files: Vec<Source>, mode: Mode) -> Result<bool, String> {
    static ACTIVE: Mutex<()> = Mutex::new(());
    let _guard = ACTIVE
        .try_lock()
        .map_err(|_| "请先完成当前 Photoshop 操作")?;
    for file in &files {
        validate(file, mode)?;
    }
    let _ole = Ole::enter()?;
    let app = photoshop()
        .map_err(|e| format!("无法连接 Photoshop，请检查安装或关闭未处理的对话框 · {e}"))?;
    let camera_raw = matches!(mode, Mode::CameraRaw { .. });
    // Convert just in time: cancelling the current dialog must not create
    // working copies for any of the remaining photographs.
    for file in files {
        let path = if camera_raw && extension(&file.path) == "hif" {
            convert(&file.path)?
        } else {
            file.path
        };
        let result = execute(&app, &script(&path, camera_raw)?)
            .map_err(|e| format!("Photoshop 调用失败 · {e}"))?;
        match result.as_str() {
            "ok" => (),
            "cancelled" => return Ok(false),
            "" => return Err("Photoshop 未返回处理结果".into()),
            _ => return Err(result),
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_and_conversion_consent() {
        let dir = tempfile::tempdir().unwrap();
        let make = |name: &str, image| {
            let path = dir.path().join(name);
            std::fs::write(&path, b"test").unwrap();
            Source { path, image }
        };
        let hif = make("照片.HIF", true);
        let raw = Mode::CameraRaw { convert_hif: false };
        assert!(validate(&hif, raw).is_err());
        validate(&hif, Mode::CameraRaw { convert_hif: true }).unwrap();
        validate(&hif, Mode::Photoshop).unwrap();
        validate(&make("IMG.CR3", true), raw).unwrap();
        let psd = make("edit.PSD", false);
        validate(&psd, Mode::Photoshop).unwrap();
        assert!(validate(&psd, raw).is_err());
        let jsx = make("input.jsx", false);
        assert!(validate(&jsx, Mode::Photoshop).is_err());
        assert!(validate(&jsx, raw).is_err());
    }

    #[test]
    fn path_is_serialized_as_data() {
        let paths = [
            PathBuf::from(r"C:\拍摄 100%\');alert(1);.HIF"),
            PathBuf::from("a\u{2028}b\u{2029}.CR3"),
        ];
        for path in paths {
            let source = script(&path, true).unwrap();
            let args = source
                .strip_prefix(include_str!("open.jsx").trim_end())
                .unwrap()
                .strip_prefix('(')
                .unwrap()
                .strip_suffix(",true)")
                .unwrap();
            assert!(!args.contains(['\u{2028}', '\u{2029}']));
            assert_eq!(serde_json::from_str::<PathBuf>(args).unwrap(), path);
        }
    }
}
