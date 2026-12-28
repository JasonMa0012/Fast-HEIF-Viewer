use super::{Action, Source};
use serde::Serialize;
use std::{ffi::OsString, mem::size_of, os::windows::ffi::OsStringExt, path::PathBuf, sync::Mutex};
use windows::{
    core::Result as WinResult,
    Win32::{
        Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND},
        System::{
            DataExchange::{
                CloseClipboard, EmptyClipboard, GetClipboardData, GetClipboardSequenceNumber,
                OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
            },
            Memory::{GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE},
            Ole::{CF_HDROP, DROPEFFECT_COPY, DROPEFFECT_MOVE},
        },
        UI::Shell::{DragQueryFileW, CFSTR_PREFERREDDROPEFFECT, DROPFILES, HDROP},
    },
};

#[derive(Serialize)]
pub struct Selection {
    paths: Vec<PathBuf>,
    cut: bool,
    #[serde(skip)]
    sequence: u32,
}

// Preserve automatic XMP pairing across album switches for our own clipboard.
// External applications see only the explicitly selected file names.
static OWN: Mutex<Option<(u32, Vec<Source>)>> = Mutex::new(None);

struct Clipboard;
impl Clipboard {
    fn open(owner: Option<HWND>) -> Result<Self, String> {
        for _ in 0..6 {
            if unsafe { OpenClipboard(owner) }.is_ok() {
                return Ok(Self);
            }
            std::thread::sleep(std::time::Duration::from_millis(12));
        }
        Err("剪贴板正在使用，请稍后重试".into())
    }
}
impl Drop for Clipboard {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

struct Block(HGLOBAL);
impl Drop for Block {
    fn drop(&mut self) {
        unsafe {
            let _ = GlobalFree(Some(self.0));
        }
    }
}
impl Block {
    fn new(bytes: &[u8]) -> WinResult<Self> {
        unsafe {
            let block = Self(GlobalAlloc(GMEM_MOVEABLE, bytes.len())?);
            let ptr = GlobalLock(block.0);
            if ptr.is_null() {
                return Err(windows::core::Error::from_thread());
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr.cast(), bytes.len());
            let _ = GlobalUnlock(block.0);
            Ok(block)
        }
    }
    fn publish(self, format: u32) -> WinResult<()> {
        unsafe {
            SetClipboardData(format, Some(HANDLE(self.0 .0)))?;
        }
        // Windows owns the allocation only after SetClipboardData succeeds.
        std::mem::forget(self);
        Ok(())
    }
}

fn hdrop(sources: &[Source]) -> Vec<u8> {
    let mut bytes = vec![0; size_of::<DROPFILES>()];
    let header = DROPFILES {
        pFiles: bytes.len() as u32,
        fWide: true.into(),
        ..Default::default()
    };
    unsafe {
        bytes
            .as_mut_ptr()
            .cast::<DROPFILES>()
            .write_unaligned(header);
    }
    for item in sources {
        bytes.extend(
            crate::imaging::wide(&item.path)
                .into_iter()
                .flat_map(u16::to_le_bytes),
        );
    }
    bytes.extend([0, 0]); // Extra null terminates the list.
    bytes
}

pub(super) fn write(hwnd: usize, sources: Vec<Source>, cut: bool) -> Result<(), String> {
    let effect = if cut {
        DROPEFFECT_MOVE
    } else {
        DROPEFFECT_COPY
    };
    let format = unsafe { RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT) };
    if format == 0 {
        return Err("无法注册剪贴板格式".into());
    }
    let files = Block::new(&hdrop(&sources)).map_err(|e| e.to_string())?;
    let preferred = Block::new(&effect.0.to_le_bytes()).map_err(|e| e.to_string())?;
    let _clipboard = Clipboard::open(Some(HWND(hwnd as _)))?;
    unsafe { EmptyClipboard() }
        .and_then(|_| files.publish(CF_HDROP.0.into()))
        .and_then(|_| preferred.publish(format))
        .map_err(|e| e.to_string())?;
    let sequence = unsafe { GetClipboardSequenceNumber() };
    *OWN.lock().map_err(|e| e.to_string())? = Some((sequence, sources));
    Ok(())
}

fn is_cut() -> bool {
    unsafe {
        let format = RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT);
        let Ok(handle) = GetClipboardData(format) else {
            return false;
        };
        read_dword(HGLOBAL(handle.0)) == Some(DROPEFFECT_MOVE.0)
    }
}

pub(super) fn read_dword(mem: HGLOBAL) -> Option<u32> {
    unsafe {
        if GlobalSize(mem) < size_of::<u32>() {
            return None;
        }
        let ptr = GlobalLock(mem);
        if ptr.is_null() {
            return None;
        }
        let effect = ptr.cast::<u32>().read_unaligned();
        let _ = GlobalUnlock(mem);
        Some(effect)
    }
}

pub(super) fn read() -> Result<Selection, String> {
    let _clipboard = Clipboard::open(None)?;
    let handle = unsafe { GetClipboardData(CF_HDROP.0.into()) }.map_err(|_| "剪贴板中没有文件")?;
    let paths = read_drop(HDROP(handle.0))?;
    Ok(Selection {
        paths,
        cut: is_cut(),
        sequence: unsafe { GetClipboardSequenceNumber() },
    })
}

pub(super) fn read_drop(drop: HDROP) -> Result<Vec<PathBuf>, String> {
    let count = unsafe { DragQueryFileW(drop, u32::MAX, None) };
    if count == 0 {
        return Err("未找到文件".into());
    }
    (0..count)
        .map(|i| {
            let len = unsafe { DragQueryFileW(drop, i, None) };
            if !(1..=32767).contains(&len) {
                return Err("文件路径无效".into());
            }
            let mut buf = vec![0u16; len as usize + 1];
            if unsafe { DragQueryFileW(drop, i, Some(&mut buf)) } != len {
                return Err("读取文件路径失败".into());
            }
            Ok(PathBuf::from(OsString::from_wide(&buf[..len as usize])))
        })
        .collect()
}

pub(super) fn paste(
    paths: Vec<PathBuf>,
    action: Action,
) -> Result<(Vec<Source>, Option<u32>), String> {
    let current = read()?;
    if current.paths != paths || (action == Action::Move && !current.cut) {
        return Err("剪贴板内容已经变化，请重新粘贴".into());
    }
    let cut = (action == Action::Move).then_some(current.sequence);
    let own = OWN.lock().map_err(|e| e.to_string())?;
    if let Some((seq, sources)) = own.as_ref() {
        if current.sequence == *seq && sources.iter().map(|s| &s.path).eq(&paths) {
            return Ok((sources.clone(), cut));
        }
    }
    Ok((
        paths
            .into_iter()
            .map(|path| Source { path, image: false })
            .collect(),
        cut,
    ))
}

pub(super) fn clear_if_unchanged(sequence: u32) -> Result<(), String> {
    let _clipboard = Clipboard::open(None)?;
    if sequence != 0 && unsafe { GetClipboardSequenceNumber() } == sequence {
        unsafe { EmptyClipboard() }.map_err(|e| e.to_string())?;
        *OWN.lock().map_err(|e| e.to_string())? = None;
    }
    Ok(())
}

#[test]
fn hdrop_round_trip_without_touching_the_system_clipboard() {
    let paths = [r"C:\相片\星 星.jpg", r"C:\相片\🐕.CR3"];
    let files = paths.map(|p| Source {
        path: PathBuf::from(p),
        image: true,
    });
    let data = Block::new(&hdrop(&files)).unwrap();
    assert_eq!(
        read_drop(HDROP(data.0 .0)).unwrap(),
        paths.map(PathBuf::from)
    );
}
