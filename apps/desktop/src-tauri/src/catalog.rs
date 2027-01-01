use crate::{
    imaging::{self, Attributes, Backends, Details, Request},
    metadata,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    fs,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
};
use windows::{
    core::PCWSTR,
    Win32::{
        Storage::FileSystem::{
            GetLogicalDrives, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_HIDDEN,
            FILE_ATTRIBUTE_SYSTEM,
        },
        UI::Shell::StrCmpLogicalW,
    },
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: usize,
    pub width: u32,
    pub height: u32,
    pub backend: String,
    pub details: Option<Details>,
    pub pq: bool,
    pub rating: u8,
    pub original_rating: u8,
    pub sidecar_values: Option<metadata::SidecarValues>,
    pub label: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub transform: u8,
    pub has_sidecar: bool,
    pub source: String,
    pub problem: Option<String>,
    pub error: Option<String>,
    pub revision: Option<String>,
}
#[derive(Deserialize)]
pub struct Edit {
    pub mode: metadata::WriteMode,
    pub revision: String,
    pub rating: Option<u8>,
    pub changes: Option<metadata::Changes>,
    pub tags: Option<metadata::advanced::Tags>,
    pub sequence: u64,
    pub undo: Option<u64>,
}
#[derive(Clone, Serialize, Deserialize, Default)]
struct Scan {
    attr: Option<Attributes>,
    record: Option<metadata::Record>,
    error: Option<String>,
}
impl Scan {
    fn summary(&self, id: usize) -> Summary {
        let attr = self.attr.as_ref();
        let record = self.record.as_ref();
        Summary {
            id,
            width: attr.map_or(0, |a| a.width),
            height: attr.map_or(0, |a| a.height),
            backend: attr.map_or_else(|| "Explorer".to_owned(), |a| a.backend.clone()),
            details: attr.map(|a| a.details.clone()),
            pq: attr.is_some_and(|a| a.pq),
            rating: record.map_or(0, |r| r.rating),
            original_rating: record.map_or(0, |r| r.original),
            sidecar_values: record.and_then(metadata::Record::sidecar_values),
            label: record.and_then(|r| r.label.clone()),
            title: record.and_then(|r| r.title.clone()),
            description: record.and_then(|r| r.description.clone()),
            transform: record.map_or(0, |r| r.transform),
            source: record.map_or("unknown".to_owned(), |r| r.source.clone()),
            has_sidecar: record.is_some_and(|r| r.has_sidecar),
            problem: record.and_then(|r| r.problem.clone()),
            error: self.error.clone(),
            revision: record.map(|r| r.revision().to_owned()),
        }
    }
}

enum Restore {
    Quick(Box<metadata::Record>),
    Tags(metadata::advanced::Backup),
}
#[derive(Serialize)]
pub struct Photo {
    pub name: String,
    pub bytes: u64,
    pub image: bool,
    pub raw: bool,
    pub sidecar: bool,
    #[serde(skip)]
    pub path: PathBuf,
    #[serde(skip)]
    pub(crate) unique: bool,
    #[serde(skip)]
    scan: Mutex<Option<Scan>>,
    #[serde(skip)]
    history: Mutex<VecDeque<(u64, metadata::WriteMode, Restore)>>,
    #[serde(skip)]
    key: String,
    #[serde(skip)]
    initial_stamp: (u64, u64, u64),
    #[serde(skip)]
    changed: std::sync::atomic::AtomicBool,
}
#[derive(Serialize)]
pub struct Album {
    pub id: u64,
    pub medium: &'static str,
    pub root: PathBuf,
    pub parent: Option<PathBuf>,
    pub folders: Vec<String>,
    pub entries: Vec<Photo>,
    pub focus: usize,
    #[serde(skip)]
    pub(crate) plugins: Vec<bool>,
}
pub struct Store {
    pub engines: Backends,
    pub tags: metadata::advanced::Tool,
    pub active: Mutex<Option<Arc<Album>>>,
    pub generation: AtomicU64,
    pub cache: crate::cache::Cache,
}

fn medium(root: &Path) -> &'static str {
    use std::path::{Component, Prefix};
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumePathNameW};
    if matches!(root.components().next(), Some(Component::Prefix(p))
        if matches!(p.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..)))
    {
        return "network";
    }
    let mut volume = [0u16; 1024];
    unsafe {
        if GetVolumePathNameW(PCWSTR(imaging::wide(root).as_ptr()), &mut volume).is_ok() {
            match GetDriveTypeW(PCWSTR(volume.as_ptr())) {
                2 | 5 => return "removable",
                4 => return "network",
                _ => {}
            }
        }
    }
    "fixed"
}

fn lower(p: &Path) -> String {
    p.file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
}
pub(crate) fn ext(p: &Path) -> String {
    p.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
}
pub(crate) fn raw_type(extension: &str) -> bool {
    matches!(
        extension,
        "3fr"
            | "arw"
            | "cr2"
            | "cr3"
            | "crw"
            | "dcr"
            | "dcs"
            | "dng"
            | "drf"
            | "eip"
            | "erf"
            | "fff"
            | "gpr"
            | "iiq"
            | "k25"
            | "kdc"
            | "mef"
            | "mos"
            | "mrw"
            | "nef"
            | "nrw"
            | "orf"
            | "pef"
            | "pxn"
            | "raf"
            | "raw"
            | "rwl"
            | "rw2"
            | "rwz"
            | "sr2"
            | "srf"
            | "srw"
            | "x3f"
    )
}
pub(crate) fn heif_type(extension: &str) -> bool {
    matches!(extension, "hif" | "heif" | "heic")
}
pub(crate) fn photo_type(extension: &str) -> bool {
    heif_type(extension)
        || matches!(
            extension,
            "jpg"
                | "jpeg"
                | "jpe"
                | "jfif"
                | "png"
                | "tiff"
                | "tif"
                | "bmp"
                | "webp"
                | "avif"
                | "jxr"
                | "hdp"
                | "wdp"
                | "gif"
                | "ico"
                | "jxl"
        )
        || raw_type(extension)
}
fn stamp(m: &fs::Metadata) -> (u64, u64, u64) {
    (m.file_size(), m.last_write_time(), m.creation_time())
}

// Compare filename components in Explorer order, e.g. IMG2 before IMG10.
// Prepare the UTF-16 keys once per entry rather than once per comparison.
pub(crate) fn sort_by_name<T>(items: &mut [T], path: impl Fn(&T) -> &Path) {
    struct Name(Vec<u16>);
    impl PartialEq for Name {
        fn eq(&self, other: &Self) -> bool {
            self.cmp(other).is_eq()
        }
    }
    impl Eq for Name {}
    impl Ord for Name {
        fn cmp(&self, other: &Self) -> std::cmp::Ordering {
            let value =
                unsafe { StrCmpLogicalW(PCWSTR(self.0.as_ptr()), PCWSTR(other.0.as_ptr())) };
            value.cmp(&0)
        }
    }
    impl PartialOrd for Name {
        fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
            Some(self.cmp(other))
        }
    }
    items.sort_by_cached_key(|item| {
        let name = path(item).file_name().unwrap_or_default();
        Name(imaging::wide(Path::new(name)))
    });
}

pub(crate) fn visible(meta: &fs::Metadata) -> bool {
    meta.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM).0 == 0
}

fn directory(meta: &fs::Metadata) -> bool {
    // DirEntry::metadata does not follow directory junctions or symlinks.
    // Use the directory attribute so the tree can navigate them on demand.
    meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY.0 != 0
}

fn folders_in(path: Option<PathBuf>) -> Result<Vec<String>, String> {
    let Some(root) = path else {
        let mask = unsafe { GetLogicalDrives() };
        if mask == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        // No per-drive stat: disconnected shares and sleeping drives must not block startup.
        return Ok((0..26)
            .filter(|i| mask & (1 << i) != 0)
            .map(|i| format!("{}:\\", (b'A' + i) as char))
            .collect());
    };
    let root = std::path::absolute(root).map_err(|e| e.to_string())?;
    let mut folders = Vec::new();
    for item in fs::read_dir(&root).map_err(|e| format!("无法读取 {} · {e}", root.display()))?
    {
        let item = item.map_err(|e| e.to_string())?;
        if item.metadata().is_ok_and(|m| directory(&m) && visible(&m)) {
            folders.push(item.path());
        }
    }
    sort_by_name(&mut folders, |p| p);
    Ok(folders
        .into_iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

#[tauri::command]
pub async fn list_folders(path: Option<PathBuf>) -> Result<Vec<String>, String> {
    crate::worker(move || folders_in(path)).await
}

impl Store {
    pub fn new(cache: PathBuf) -> Self {
        let engines = Backends::new();
        let cache = crate::cache::Cache::new(cache);
        Self {
            engines,
            tags: Default::default(),
            active: Mutex::default(),
            generation: AtomicU64::new(0),
            cache,
        }
    }
    pub fn album(&self, id: u64) -> Result<Arc<Album>, String> {
        self.active
            .lock()
            .unwrap()
            .clone()
            .filter(|a| a.id == id)
            .ok_or_else(|| "相册已切换".into())
    }
    pub fn open(
        &self,
        path: PathBuf,
        default_enabled: bool,
        exceptions: &[String],
        generation: u64,
    ) -> Result<Arc<Album>, String> {
        let target = std::path::absolute(path).map_err(|e| e.to_string())?;
        let root = if target.is_file() {
            target.parent().ok_or("无效目录")?.to_owned()
        } else {
            target.clone()
        };
        let mut folders = Vec::new();
        let mut files = Vec::new();
        let mut stems = HashMap::<String, usize>::new();
        let mut xmps = HashMap::new();
        for item in fs::read_dir(&root).map_err(|e| format!("无法读取 {} · {e}", root.display()))?
        {
            let item = item.map_err(|e| e.to_string())?;
            let path = item.path();
            let meta = item.metadata().map_err(|e| e.to_string())?;
            let visible = visible(&meta);
            if directory(&meta) {
                if visible {
                    folders.push(item.file_name().to_string_lossy().into_owned());
                }
                continue;
            }
            if item.file_name().to_string_lossy().starts_with(".fhv-") {
                continue;
            }
            let e = ext(&path);
            if e == "xmp" {
                xmps.insert(lower(&path), stamp(&meta));
                continue;
            }
            // Include hidden files and unfamiliar camera formats, just as
            // metadata::still_unique does when revalidating on an edit.
            *stems.entry(lower(&path)).or_default() += 1;
            if visible {
                files.push((path, stamp(&meta), meta.is_file()))
            }
        }
        sort_by_name(&mut files, |(p, _, _)| p);
        sort_by_name(&mut folders, |s| Path::new(s));
        let names: Vec<_> = self.engines.loaded.iter().map(|p| &p.name).collect();
        // Keep backend indices stable even if earlier DLLs are disabled.
        let plugins: Vec<bool> = names
            .iter()
            .map(|name| default_enabled ^ exceptions.contains(&name.to_lowercase()))
            .collect();
        // Reuse pre-existing all-on/all-off cache entries.
        let selection = match plugins.first() {
            Some(first) if plugins.iter().any(|p| p != first) => format!("{plugins:?}"),
            first => first.unwrap_or(&default_enabled).to_string(),
        };
        let entries = files
            .into_iter()
            .map(|(path, (bytes, time, created), regular)| {
                let s = lower(&path);
                let extension = ext(&path);
                // File links get the Shell's preview without editing their targets.
                let image = regular && photo_type(&extension);
                let unique = stems.get(&s) == Some(&1);
                let sidecar = (
                    xmps.get(&s),
                    xmps.get(&path.file_name().unwrap().to_string_lossy().to_lowercase()),
                );
                // Old HEIF previews may contain a retained PQ thumbnail from an SDR export.
                let version = if heif_type(&extension) { "v5" } else { "v4" };
                let key = format!(
                    "{:x}",
                    Sha256::digest(format!(
                        "{version}|{path:?}|{bytes}|{time}|{created}|{sidecar:?}|{selection}|{names:?}|{unique}"
                    ))
                );
                Photo {
                    name: path.file_name().unwrap().to_string_lossy().into_owned(),
                    bytes,
                    sidecar: image && (sidecar.0.is_some() || sidecar.1.is_some()),
                    image,
                    raw: image && raw_type(&extension),
                    path,
                    unique,
                    key,
                    initial_stamp: (bytes,time,created),
                    scan: Mutex::default(),
                    history: Mutex::default(),
                    changed: false.into(),
                }
            })
            .collect::<Vec<_>>();
        let focus = entries
            .iter()
            .position(|p| p.path.as_os_str().eq_ignore_ascii_case(target.as_os_str()))
            .unwrap_or_default();
        let result = Arc::new(Album {
            id: generation,
            medium: medium(&root),
            parent: root.parent().map(Path::to_path_buf),
            root,
            folders,
            entries,
            focus,
            plugins,
        });
        let mut current = self.active.lock().unwrap();
        if generation != self.generation.load(Ordering::Acquire) {
            return Err("已取消打开目录".into());
        }
        *current = Some(result.clone());
        Ok(result)
    }

    pub fn scan(&self, a: &Album, id: usize) -> Result<Summary, String> {
        let p = a.entry(id)?;
        if !p.image {
            return Ok(Scan::default().summary(id));
        }
        let mut guard = p.scan.lock().unwrap();
        let entry = guard.get_or_insert_with(|| {
            // Retire metadata records without content samples, keeping pixel previews.
            let file = format!("{:x}.json", Sha256::digest(format!("scan-v6|{}", p.key)));
            if let Some(cached) = self
                .cache
                .get(&file, 4 * 1024 * 1024)
                .and_then(|b| serde_json::from_slice(&b).ok())
            {
                return cached;
            }
            let scan = self.read(a, p);
            if scan.error.is_none() && scan.attr.is_some() && scan.record.is_some() {
                if let Ok(data) = serde_json::to_vec(&scan) {
                    self.cache.put(file, &data);
                }
            }
            scan
        });
        Ok(entry.summary(id))
    }
    fn read(&self, a: &Album, p: &Photo) -> Scan {
        let attr = self.engines.probe(&p.path, &a.plugins);
        let xmp = attr.as_ref().ok().and_then(|i| i.xmp);
        let record = metadata::load_indexed(&p.path, xmp, p.unique, p.sidecar);
        // A missing codec is normal. The preview path falls back to Explorer.
        let error = record.as_ref().err().cloned();
        Scan {
            attr: attr.ok(),
            record: record.ok(),
            error,
        }
    }
    pub fn write(&self, a: &Album, id: usize, edit: Edit) -> Result<Summary, String> {
        let p = a.entry(id)?;
        if !p.image {
            return Err("此文件仅支持预览，不能写入照片元数据".into());
        }
        let rating = edit.rating;
        if rating.is_some_and(|n| n > 5) {
            return Err("不支持的星级".into());
        }
        let mut guard = p.scan.lock().unwrap();
        let scan = guard.get_or_insert_with(|| self.read(a, p));
        let expected = scan.record.as_ref().ok_or("无法读取原元数据，未写入")?;
        if expected.revision() != edit.revision {
            return Err("原片或旁车版本已改变，请重新选择照片".into());
        }
        let editing = rating.is_some() || edit.changes.is_some() || edit.tags.is_some();
        if edit.undo.is_none() && !editing && !expected.has_sidecar {
            return Ok(scan.summary(id));
        }
        let xmp = scan.attr.as_ref().and_then(|i| i.xmp);
        // Advanced edits already probe the replaced file during verification.
        // Publish those attributes only if the entire commit succeeds.
        let mut verified = None;
        let probe = || {
            let attr = self.engines.probe(&p.path, &a.plugins)?;
            let region = attr.xmp;
            verified = Some(attr);
            Ok(region)
        };
        // Keep independent embedded and sidecar states on the native side.
        // A webview only names the operation and may not supply new byte ranges.
        let mut history = p.history.lock().unwrap();
        let record = if let Some(undo) = edit.undo {
            let (_, mode, restore) = history
                .back()
                .filter(|(seq, mode, _)| *seq == undo && *mode == edit.mode)
                .ok_or("此项已无法撤销，请核对文件")?;
            let result = match restore {
                Restore::Quick(record) => {
                    metadata::undo(&p.path, xmp, p.unique, expected, record, *mode)?
                }
                Restore::Tags(backup) => {
                    self.tags
                        .apply(
                            p,
                            xmp,
                            expected,
                            *mode,
                            metadata::advanced::Operation::Undo(backup),
                            probe,
                        )?
                        .0
                }
            };
            history.pop_back();
            result
        } else {
            let (result, restore) = if let Some(tags) = edit.tags {
                let (record, backup) = self.tags.apply(
                    p,
                    xmp,
                    expected,
                    edit.mode,
                    metadata::advanced::Operation::Set(tags),
                    probe,
                )?;
                (record, Restore::Tags(backup.expect("new edit")))
            } else {
                let record = if let Some(changes) = edit.changes {
                    metadata::update(&p.path, xmp, p.unique, expected, changes, edit.mode)?
                } else {
                    metadata::write(&p.path, xmp, p.unique, expected, rating, edit.mode)?
                };
                (record, Restore::Quick(Box::new(expected.clone())))
            };
            if editing {
                history.push_back((edit.sequence, edit.mode, restore));
                if history.len() > 40 {
                    history.pop_front();
                }
            } else {
                history.clear();
            }
            result
        };
        if edit.mode == metadata::WriteMode::Original && expected.revision() != record.revision() {
            p.changed.store(true, Ordering::Release);
            // Generic property handlers can reorganize the file even when pixels stay untouched.
            scan.attr = verified.or_else(|| self.engines.probe(&p.path, &a.plugins).ok());
        }
        scan.record = Some(record);
        scan.error = None;
        Ok(scan.summary(id))
    }
    pub fn canon_preview(
        &self,
        a: &Album,
        id: usize,
        req: Request,
        options: imaging::CanonOptions,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Option<Vec<u8>> {
        let p = a.entries.get(id)?;
        let backend = self.engines.canon_id()?;
        if !a.plugins[backend as usize - 1]
            || !p.image
            || p.raw
            || req.hdr != 0
            || req.edge > 16384
            || (req.width == 0) != (req.height == 0)
            || (req.width != 0 && req.edge != 0)
            || u64::from(req.width) * u64::from(req.height) > 64_000_000
            || cancel.load(Ordering::Relaxed)
        {
            return None;
        }
        // A secondary decode can run long after the first frame. Do not apply
        // it to a different file that replaced this path while browsing.
        let source = stamp(&fs::metadata(&p.path).ok()?);
        let edited = p.changed.load(Ordering::Acquire);
        if !edited && source != p.initial_stamp {
            return None;
        }
        let disk = self.engines.loaded[backend as usize - 1]
            .fingerprint
            .as_ref()
            .filter(|_| matches!(req.edge, 320 | 800 | 1620) && !edited)
            .map(|plugin| {
                // Isolate both the curve settings and the DLL actually loaded.
                let hash = Sha256::digest(format!("canon-v1|{plugin}|{options:?}|{}", p.key));
                format!("{hash:x}-{}-0.raw", req.edge)
            });
        if let Some(data) = disk
            .as_ref()
            .and_then(|name| self.cache.get(name, 32 + u64::from(req.edge).pow(2) * 4))
        {
            if data.len() >= 32
                && data[12..16] == backend.to_le_bytes()
                && valid_cache(&data[..data.len() - 16], &req)
            {
                return Some(data);
            }
        }
        let bytes = self.engines.assist(&p.path, &req, &options, cancel)?;
        if cancel.load(Ordering::Relaxed) || stamp(&fs::metadata(&p.path).ok()?) != source {
            return None;
        }
        if let Some(name) = disk {
            if valid_cache(&bytes[..bytes.len() - 16], &req) && !p.changed.load(Ordering::Acquire) {
                self.cache.put(name, &bytes);
            }
        }
        Some(bytes)
    }

    pub fn preview(&self, a: &Album, id: usize, req: Request) -> Result<Vec<u8>, String> {
        let p = a.entry(id)?;
        let disk = (p.image
            && matches!(req.edge, 320 | 800 | 1620)
            && req.hdr <= 1
            && req.width == 0
            && req.height == 0
            && !p.changed.load(Ordering::Acquire))
        .then(|| format!("{}-{}-{}.raw", p.key, req.edge, req.hdr));
        if let Some(data) = disk
            .as_ref()
            .and_then(|name| self.cache.get(name, 16 + u64::from(req.edge).pow(2) * 8))
            .filter(|b| valid_cache(b, &req))
        {
            return Ok(data);
        }
        let bytes = self.engines.decode(&p.path, &req, &a.plugins, p.image)?;
        if let Some(path) = disk {
            if valid_cache(&bytes, &req) {
                self.cache.put(path, &bytes);
            }
        }
        Ok(bytes)
    }
}
impl Album {
    pub fn entry(&self, id: usize) -> Result<&Photo, String> {
        self.entries.get(id).ok_or_else(|| "未找到照片".into())
    }
}
fn valid_cache(bytes: &[u8], req: &Request) -> bool {
    if bytes.len() < 16 {
        return false;
    }
    let u = |i| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
    let (w, h, hdr) = (u(0), u(4), u(8));
    w > 0
        && h > 0
        // Let the Shell own its thumbnail cache. Installing a missing codec
        // or changing a file association should replace stale icons at once.
        && u(12) < imaging::SHELL_THUMBNAIL
        && w.max(h) <= req.edge
        && hdr <= req.hdr
        && hdr <= 1
        && bytes.len() == 16 + (w * h * (4 + hdr * 4)) as usize
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn album_scope_and_versions() {
        let d = tempfile::tempdir().unwrap();
        for name in ["b.HIF", "a.jpg", "b.xmp", "b.CR3", "b_ACR.jxl", "z.tmp"] {
            fs::write(d.path().join(name), b"unread").unwrap()
        }
        // Hidden sidecars still apply, and hidden RAW siblings also affect ownership.
        for name in ["b.xmp", "b.CR3"] {
            assert!(std::process::Command::new("attrib.exe")
                .arg("+H")
                .arg(d.path().join(name))
                .status()
                .unwrap()
                .success());
        }
        let store = Store::new(d.path().join("app"));
        let a = store.open(d.path().join("b.HIF"), true, &[], 0).unwrap();
        assert_eq!(a.entries.len(), 4);
        assert_eq!(a.entries[a.focus].name, "b.HIF");
        assert!(a.entries[a.focus].sidecar && !a.entries[a.focus].unique);
        assert!(a.entries[0].unique);
        assert!(store.open(d.path().into(), true, &[], 1).is_err());
        assert!(store.album(2).is_err());
        assert_eq!(fs::read(d.path().join("b.HIF")).unwrap(), b"unread");
    }

    #[test]
    fn explorer_lists_files_and_children_in_logical_order() {
        let d = tempfile::tempdir().unwrap();
        let album = d.path().join("照片");
        for name in ["卷10", "卷2", "隐藏"] {
            fs::create_dir_all(album.join(name)).unwrap();
        }
        assert!(std::process::Command::new("attrib.exe")
            .arg("+H")
            .arg(album.join("隐藏"))
            .status()
            .unwrap()
            .success());
        for name in [
            "a10.NEF",
            "a2.CR3",
            "a2.xmp",
            "a10.NEF.XMP",
            "unrelated.xMp",
            "a2.mov",
            "b.txt",
            "无扩展",
            ".fhv-1-2-3.tmp",
        ] {
            fs::write(album.join(name), b"unread").unwrap();
        }
        let store = Store::new(d.path().join("app"));
        let a = store.open(album.join("a2.CR3"), false, &[], 0).unwrap();
        assert_eq!(a.entries.len(), 5);
        let pos = |name| a.entries.iter().position(|p| p.name == name).unwrap();
        assert!(pos("a2.CR3") < pos("a10.NEF"));
        assert_eq!(a.focus, pos("a2.CR3"));
        let raw = &a.entries[a.focus];
        assert!(raw.raw && raw.image && raw.sidecar && !raw.unique);
        assert!(a.entries[pos("a10.NEF")].raw);
        assert!(a.entries[pos("a10.NEF")].sidecar);
        assert!(a.entries.iter().all(|p| ext(&p.path) != "xmp"));
        assert!(!a.entries[pos("无扩展")].image);
        let txt = pos("b.txt");
        let summary = store.scan(&a, txt).unwrap();
        assert_eq!(summary.backend, "Explorer");
        assert!(summary.error.is_none() && summary.revision.is_none() && summary.details.is_none());
        let edit = Edit {
            tags: None,
            mode: metadata::WriteMode::Original,
            revision: String::new(),
            rating: Some(3),
            changes: None,
            sequence: 1,
            undo: None,
        };
        assert!(store.write(&a, txt, edit).is_err());
        assert_eq!(fs::read(album.join("b.txt")).unwrap(), b"unread");
        assert_eq!(a.folders, ["卷2", "卷10"]);
        assert_eq!(
            folders_in(Some(album.clone())).unwrap(),
            ["卷2", "卷10"].map(|s| album.join(s).to_string_lossy().into_owned())
        );
        assert!(!folders_in(None).unwrap().is_empty());
    }

    #[test]
    fn advanced_sidecar_delete_undo_and_external_conflict() {
        let d = tempfile::tempdir().unwrap();
        let raw = d.path().join("frame.CR3");
        let xmp = raw.with_extension("xmp");
        fs::write(&raw, b"synthetic").unwrap();
        let store = Store::new(d.path().join("app"));
        let album = store.open(d.path().to_owned(), false, &[], 0).unwrap();
        let write = |summary: &Summary, sequence, tags, undo| {
            store.write(
                &album,
                album.focus,
                Edit {
                    mode: metadata::WriteMode::Sidecar,
                    revision: summary.revision.clone().unwrap(),
                    rating: None,
                    changes: None,
                    tags,
                    sequence,
                    undo,
                },
            )
        };
        let initial = store.scan(&album, album.focus).unwrap();
        let title = "XMP-dc:Title".to_string();
        let set = metadata::advanced::Tags::from([
            (title.clone(), "合成测试".into()),
            ("XMP-exif:GPSLatitude".into(), "-21.5".into()),
            ("XMP-exif:GPSLongitude".into(), "101.25".into()),
        ]);
        let first = write(&initial, 1, Some(set), None).unwrap();
        let original = fs::read(&xmp).unwrap();
        assert!(String::from_utf8_lossy(&original).contains("合成测试"));
        let clear = metadata::advanced::Tags::from([(title, String::new())]);
        let second = write(&first, 2, Some(clear), None).unwrap();
        let deleted = fs::read_to_string(&xmp).unwrap();
        assert!(!deleted.contains("合成测试"));
        assert!(deleted.contains("GPSLatitude") && deleted.contains("GPSLongitude"));
        let restored = write(&second, 3, None, Some(2)).unwrap();
        assert_eq!(fs::read(&xmp).unwrap(), original);
        let outside = deleted;
        fs::write(&xmp, &outside).unwrap();
        assert!(write(&restored, 4, None, Some(1)).is_err());
        assert_eq!(fs::read_to_string(&xmp).unwrap(), outside);
        assert_eq!(fs::read(&raw).unwrap(), b"synthetic");
    }

    #[test]
    fn unknown_file_and_missing_camera_codec_get_shell_previews() {
        let d = tempfile::tempdir().unwrap();
        for name in ["文档.fhv_unknown", "no-decoder.CR3"] {
            fs::write(d.path().join(name), b"unsupported").unwrap();
        }
        let store = Store::new(d.path().join("app"));
        let a = store.open(d.path().to_owned(), false, &[], 0).unwrap();
        let mut req = Request::default();
        req.edge = 320;
        req.hdr = 1;
        for id in 0..a.entries.len() {
            let data = store.preview(&a, id, req).unwrap();
            let word = |i| u32::from_le_bytes(data[i..i + 4].try_into().unwrap());
            assert!(word(0) > 0 && word(4) > 0);
            assert_eq!(word(8), 0);
            assert!(word(12) >= imaging::SHELL_THUMBNAIL);
            assert!(data[16..].as_chunks::<4>().0.iter().any(|p| p[3] != 0));
            assert!(!valid_cache(&data, &req));
        }
    }
}
