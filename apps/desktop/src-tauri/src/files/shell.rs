use super::{Report, Source};
use crate::imaging::wide;
use std::{
    ffi::OsString,
    fs,
    os::windows::{ffi::OsStringExt, io::AsRawHandle},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use windows::{
    core::{implement, w, Ref, Result as WinResult, HRESULT, PCWSTR},
    Win32::{
        Foundation::{E_ABORT, HANDLE},
        Storage::FileSystem::{
            GetDriveTypeW, GetFileInformationByHandle, GetVolumePathNameW,
            BY_HANDLE_FILE_INFORMATION,
        },
        System::{
            Com::{
                CoCreateGuid, CoCreateInstance, CoTaskMemFree, IDataObject, CLSCTX_INPROC_SERVER,
                DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL,
            },
            DataExchange::RegisterClipboardFormatW,
            Ole::{
                OleInitialize, OleUninitialize, ReleaseStgMedium, DROPEFFECT_COPY, DROPEFFECT_MOVE,
            },
        },
        UI::{
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON},
            Shell::{
                Common::ITEMIDLIST, FileOperation, IFileOperation, IFileOperationProgressSink,
                IFileOperationProgressSink_Impl, ILFindLastID, IShellItem, SHCreateDataObject,
                SHCreateItemFromParsingName, SHDoDragDrop, SHOpenFolderAndSelectItems,
                SHParseDisplayName, ShellExecuteW, CFSTR_LOGICALPERFORMEDDROPEFFECT,
                FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FOF_ALLOWUNDO, FOF_NO_CONNECTED_ELEMENTS,
                FOF_NO_UI, SIGDN_FILESYSPATH, TSF_DELETE_RECYCLE_IF_POSSIBLE,
            },
            WindowsAndMessaging::SW_SHOWNORMAL,
        },
    },
};

pub(super) struct Ole;
impl Ole {
    pub(super) fn enter() -> Result<Self, String> {
        unsafe { OleInitialize(None) }.map_err(|e| format!("初始化 Windows OLE 失败 · {e}"))?;
        Ok(Self)
    }
}
impl Drop for Ole {
    fn drop(&mut self) {
        unsafe { OleUninitialize() }
    }
}

struct Pidl(*mut ITEMIDLIST);
impl Pidl {
    fn parse(path: &Path) -> WinResult<Self> {
        let mut id = std::ptr::null_mut();
        unsafe {
            SHParseDisplayName(PCWSTR(wide(path).as_ptr()), None, &mut id, 0, None)?;
        }
        Ok(Self(id))
    }
}
impl Drop for Pidl {
    fn drop(&mut self) {
        unsafe { CoTaskMemFree(Some(self.0.cast())) }
    }
}

// All drag and reveal selections come from one album. The child pointers
// borrow the last component of each full PIDL for the duration of the call.
fn with_selection<T>(
    root: &Path,
    sources: &[Source],
    f: impl FnOnce(*const ITEMIDLIST, &[*const ITEMIDLIST]) -> WinResult<T>,
) -> WinResult<T> {
    let folder = Pidl::parse(root)?;
    let files = sources
        .iter()
        .map(|s| Pidl::parse(&s.path))
        .collect::<WinResult<Vec<_>>>()?;
    let children: Vec<_> = files
        .iter()
        .map(|p| unsafe { ILFindLastID(p.0).cast_const() })
        .collect();
    f(folder.0, &children)
}

pub(super) fn reveal(root: &Path, sources: &[Source]) -> Result<(), String> {
    let _ole = Ole::enter()?;
    with_selection(root, sources, |folder, children| unsafe {
        SHOpenFolderAndSelectItems(folder, Some(children), 0)
    })
    .map_err(|e| format!("资源管理器定位失败 · {e}"))
}

// Enter the folder itself. SHOpenFolderAndSelectItems with no children
// would highlight the directory in its parent instead.
pub(super) fn open_folder(path: &Path) -> Result<(), String> {
    let _ole = Ole::enter()?;
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("explore"),
            PCWSTR(wide(path).as_ptr()),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err(format!("无法访问文件夹 {}", path.display()));
    }
    Ok(())
}

pub(super) fn open_map(url: &str) -> Result<(), String> {
    let _ole = Ole::enter()?;
    let url = windows::core::HSTRING::from(url);
    let result = unsafe { ShellExecuteW(None, w!("open"), &url, None, None, SW_SHOWNORMAL) };
    if result.0 as isize <= 32 {
        return Err("map".into());
    }
    Ok(())
}

fn data_object(root: &Path, sources: &[Source]) -> WinResult<IDataObject> {
    with_selection(root, sources, |folder, children| unsafe {
        SHCreateDataObject(Some(folder), Some(children), None)
    })
}

fn global_format(format: u16) -> FORMATETC {
    FORMATETC {
        cfFormat: format,
        dwAspect: DVASPECT_CONTENT.0,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as _,
        ..Default::default()
    }
}

// Explorer can return COPY or NONE for an optimized move. The logical
// effect lets the viewer refresh its album without deleting anything.
fn logical_effect(data: &IDataObject) -> Option<u32> {
    unsafe {
        let format = RegisterClipboardFormatW(CFSTR_LOGICALPERFORMEDDROPEFFECT);
        let mut medium = data.GetData(&global_format(format as u16)).ok()?;
        let effect = super::clipboard::read_dword(medium.u.hGlobal);
        ReleaseStgMedium(&mut medium);
        effect
    }
}

pub(super) fn drag(root: &Path, sources: &[Source]) -> Result<&'static str, String> {
    let _ole = Ole::enter()?;
    let data = data_object(root, sources).map_err(|e| format!("创建拖放对象失败 · {e}"))?;
    if unsafe { GetAsyncKeyState(VK_LBUTTON.0.into()) } >= 0 {
        return Ok("cancel");
    }
    let effect = unsafe { SHDoDragDrop(None, &data, None, DROPEFFECT_COPY | DROPEFFECT_MOVE) }
        .map_err(|e| format!("拖放失败 · {e}"))?;
    // Shell targets own the file operation. Never delete a source ourselves.
    let result = logical_effect(&data).unwrap_or(effect.0);
    Ok(if result & DROPEFFECT_MOVE.0 != 0 {
        "move"
    } else if result & DROPEFFECT_COPY.0 != 0 {
        "copy"
    } else {
        "cancel"
    })
}

// FOFX_RECYCLEONDELETE alone expresses a preference. Refuse every item the
// Shell is actually going to destroy, e.g. when the bin is disabled or full.
#[implement(IFileOperationProgressSink)]
struct RecycleOnly(Arc<Rescue>);

fn shell_path(item: Item<'_>) -> WinResult<PathBuf> {
    unsafe {
        let name = item.ok()?.GetDisplayName(SIGDN_FILESYSPATH)?;
        let path = PathBuf::from(OsString::from_wide(name.as_wide()));
        CoTaskMemFree(Some(name.0.cast()));
        Ok(path)
    }
}

type Item<'a> = Ref<'a, IShellItem>;
#[allow(non_snake_case)]
impl IFileOperationProgressSink_Impl for RecycleOnly_Impl {
    fn PreDeleteItem(&self, flags: u32, item: Item<'_>) -> WinResult<()> {
        if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0
            || file_id(&shell_path(item)?).ok() != Some(self.0.id)
            || file_id(&self.0.link).ok() != Some(self.0.id)
        {
            return Err(E_ABORT.into());
        }
        Ok(())
    }
    fn PostDeleteItem(&self, _: u32, _: Item<'_>, result: HRESULT, new: Item<'_>) -> WinResult<()> {
        result.ok()?;
        *self.0.recycled.lock().map_err(|_| E_ABORT)? = Some(shell_path(new)?);
        Ok(())
    }
    fn StartOperations(&self) -> WinResult<()> {
        Ok(())
    }
    fn FinishOperations(&self, result: HRESULT) -> WinResult<()> {
        result.ok()
    }
    fn PreRenameItem(&self, _: u32, _: Item<'_>, _: &PCWSTR) -> WinResult<()> {
        Ok(())
    }
    fn PostRenameItem(
        &self,
        _: u32,
        _: Item<'_>,
        _: &PCWSTR,
        _: HRESULT,
        _: Item<'_>,
    ) -> WinResult<()> {
        Ok(())
    }
    fn PreMoveItem(&self, _: u32, _: Item<'_>, _: Item<'_>, _: &PCWSTR) -> WinResult<()> {
        Ok(())
    }
    fn PostMoveItem(
        &self,
        _: u32,
        _: Item<'_>,
        _: Item<'_>,
        _: &PCWSTR,
        _: HRESULT,
        _: Item<'_>,
    ) -> WinResult<()> {
        Ok(())
    }
    fn PreCopyItem(&self, _: u32, _: Item<'_>, _: Item<'_>, _: &PCWSTR) -> WinResult<()> {
        Ok(())
    }
    fn PostCopyItem(
        &self,
        _: u32,
        _: Item<'_>,
        _: Item<'_>,
        _: &PCWSTR,
        _: HRESULT,
        _: Item<'_>,
    ) -> WinResult<()> {
        Ok(())
    }
    fn PreNewItem(&self, _: u32, _: Item<'_>, _: &PCWSTR) -> WinResult<()> {
        Ok(())
    }
    fn PostNewItem(
        &self,
        _: u32,
        _: Item<'_>,
        _: &PCWSTR,
        _: &PCWSTR,
        _: u32,
        _: HRESULT,
        _: Item<'_>,
    ) -> WinResult<()> {
        Ok(())
    }
    fn UpdateProgress(&self, _: u32, _: u32) -> WinResult<()> {
        Ok(())
    }
    fn ResetTimer(&self) -> WinResult<()> {
        Ok(())
    }
    fn PauseTimer(&self) -> WinResult<()> {
        Ok(())
    }
    fn ResumeTimer(&self) -> WinResult<()> {
        Ok(())
    }
}

fn run_recycle(links: &[Arc<Rescue>]) -> WinResult<()> {
    unsafe {
        let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
        op.SetOperationFlags(
            FOFX_RECYCLEONDELETE
                | FOF_ALLOWUNDO
                | FOF_NO_CONNECTED_ELEMENTS
                | FOF_NO_UI
                | FOFX_EARLYFAILURE,
        )?;
        for link in links {
            let sink: IFileOperationProgressSink = RecycleOnly(link.clone()).into();
            let item: IShellItem =
                SHCreateItemFromParsingName(PCWSTR(wide(&link.source).as_ptr()), None)?;
            op.DeleteItem(&item, &sink)?;
        }
        op.PerformOperations()?;
        if op.GetAnyOperationsAborted()?.as_bool() {
            return Err(E_ABORT.into());
        }
    }
    Ok(())
}

#[derive(PartialEq, Eq, Copy, Clone)]
struct FileId(u32, u32, u32);

fn file_id(path: &Path) -> Result<FileId, String> {
    super::transfer::regular(path)?;
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(|e| e.to_string())?;
    Ok(FileId(
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}

// Keep the data reachable until the entire batch has finished. This also
// covers a disabled or undersized bin, and an earlier entry purged to make
// room for a later one. The temporary link costs no second copy of a RAW.
struct Rescue {
    source: PathBuf,
    link: PathBuf,
    id: FileId,
    recycled: Mutex<Option<PathBuf>>,
}
impl Rescue {
    fn create(source: &Path) -> Result<Self, String> {
        let id = file_id(source)?;
        let mut root = [0u16; 512];
        const DRIVE_FIXED: u32 = 3;
        unsafe {
            GetVolumePathNameW(PCWSTR(wide(source).as_ptr()), &mut root)
                .map_err(|e| e.to_string())?;
            if GetDriveTypeW(PCWSTR(root.as_ptr())) != DRIVE_FIXED {
                return Err("无法确认网络或可移动磁盘支持回收站，已取消删除".into());
            }
        }
        if in_bin(source)
            || source
                .metadata()
                .map_err(|e| e.to_string())?
                .permissions()
                .readonly()
        {
            return Err("不处理回收站内的文件或只读文件".into());
        }
        let guid = unsafe { CoCreateGuid() }.map_err(|e| e.to_string())?;
        let link = source.with_file_name(format!(".fhv-trash-{guid:?}.rollback"));
        fs::hard_link(source, &link)
            .map_err(|e| format!("无法建立临时保护链接，已取消删除 · {e}"))?;
        Ok(Self {
            source: source.to_owned(),
            link,
            id,
            recycled: Mutex::new(None),
        })
    }

    fn finish(&self) -> Result<bool, String> {
        if file_id(&self.link)? != self.id {
            return Err("保护链接已发生变化".into());
        }
        let verified = self
            .recycled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|path| in_bin(path) && file_id(path).ok() == Some(self.id));
        if verified || file_id(&self.source).ok() == Some(self.id) {
            fs::remove_file(&self.link).map_err(|e| e.to_string())?;
        } else {
            // Never replace a new file that has appeared under the old name.
            super::transfer::apply(&self.link, &self.source, super::Action::Move)?;
        }
        Ok(verified)
    }
}

fn in_bin(path: &Path) -> bool {
    path.components()
        .any(|c| c.as_os_str().eq_ignore_ascii_case("$Recycle.Bin"))
}

pub(super) fn recycle(sources: &[Source]) -> Result<Report, String> {
    let _ole = Ole::enter()?;
    let mut report = Report::default();
    let mut links = Vec::new();
    let result = (|| {
        for src in sources {
            links.push(Arc::new(Rescue::create(&src.path)?));
        }
        run_recycle(&links).map_err(|e| format!("无法移入回收站 · {e}"))
    })();
    for rescue in links {
        match rescue.finish() {
            Ok(true) => report.completed += 1,
            Ok(false) => {}
            Err(e) => report.errors.push(format!(
                "请核对 {} 和保护链接 {} · {e}",
                rescue.source.display(),
                rescue.link.display()
            )),
        }
    }
    if let Err(e) = result {
        report.errors.push(e);
    } else if report.completed != sources.len() {
        report
            .errors
            .push("部分文件未确认进入回收站，已尝试恢复原路径，请核对目录".into());
    }
    Ok(report)
}

#[test]
fn recycle_without_a_verified_entry_restores_the_original() {
    let d = tempfile::tempdir().unwrap();
    let source = d.path().join("photo.HIF");
    fs::write(&source, b"original").unwrap();
    let rescue = Rescue::create(&source).unwrap();
    // Simulate a failed Shell recycle, without changing any system setting.
    fs::rename(&source, d.path().join("elsewhere")).unwrap();
    assert!(!rescue.finish().unwrap());
    assert_eq!(fs::read(&source).unwrap(), b"original");
    assert!(!rescue.link.exists());
}

#[test]
fn recycle_rollback_never_replaces_an_external_edit() {
    let d = tempfile::tempdir().unwrap();
    let source = d.path().join("photo.HIF");
    fs::write(&source, b"original").unwrap();
    let rescue = Rescue::create(&source).unwrap();
    fs::rename(&source, d.path().join("elsewhere")).unwrap();
    fs::write(&source, b"replacement").unwrap();
    assert!(rescue.finish().is_err());
    assert_eq!(fs::read(&source).unwrap(), b"replacement");
    assert_eq!(fs::read(&rescue.link).unwrap(), b"original");
}

#[test]
fn shell_data_contains_the_explicit_files() {
    use windows::Win32::System::Ole::CF_HDROP;
    let _ole = Ole::enter().unwrap();
    let d = tempfile::tempdir().unwrap();
    let sources = ["原片.HIF", "other.jpg"].map(|name| {
        let path = d.path().join(name);
        std::fs::write(&path, b"fixture").unwrap();
        Source { path, image: true }
    });
    let data = data_object(d.path(), &sources).unwrap();
    unsafe {
        let mut medium = data.GetData(&global_format(CF_HDROP.0)).unwrap();
        let actual =
            super::clipboard::read_drop(windows::Win32::UI::Shell::HDROP(medium.u.hGlobal.0));
        ReleaseStgMedium(&mut medium);
        // Shell expands 8.3 aliases (including the hosted runner's TEMP path).
        // Compare the same ordered files even when the path spellings differ.
        let paths = actual
            .unwrap()
            .into_iter()
            .map(|p| fs::canonicalize(p).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(paths, sources.map(|s| fs::canonicalize(s.path).unwrap()));
    }
}

// Exercise Explorer's actual folder drop handler without synthesizing input
// into the user's desktop or replacing their clipboard.
#[test]
fn explorer_folder_accepts_dragged_selection() {
    use windows::Win32::{
        Foundation::POINTL,
        System::{
            Ole::IDropTarget,
            SystemServices::{MK_CONTROL, MK_LBUTTON},
        },
        UI::Shell::BHID_SFUIObject,
    };
    let _ole = Ole::enter().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("目的地");
    fs::create_dir(&dest).unwrap();
    let sources = ["照片 1.HIF", "照片 2.CR3"].map(|name| {
        let path = dir.path().join(name);
        fs::write(&path, name).unwrap();
        Source { path, image: true }
    });
    let data = data_object(dir.path(), &sources).unwrap();
    unsafe {
        let item: IShellItem =
            SHCreateItemFromParsingName(PCWSTR(wide(&dest).as_ptr()), None).unwrap();
        let target: IDropTarget = item.BindToHandler(None, &BHID_SFUIObject).unwrap();
        let point = POINTL::default();
        let mut effect = DROPEFFECT_COPY;
        target
            .DragEnter(&data, MK_CONTROL | MK_LBUTTON, point, &mut effect)
            .unwrap();
        assert_eq!(effect, DROPEFFECT_COPY);
        target.Drop(&data, MK_CONTROL, point, &mut effect).unwrap();
        assert_eq!(effect, DROPEFFECT_COPY);
    }
    for s in sources {
        let name = s.path.file_name().unwrap();
        assert_eq!(
            fs::read(dest.join(name)).unwrap(),
            fs::read(&s.path).unwrap()
        );
    }
}
