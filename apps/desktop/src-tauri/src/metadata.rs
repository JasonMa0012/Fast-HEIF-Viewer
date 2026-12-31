//! Synchronous per-file operations. The caller schedules these off the UI thread.
//! Reading has no file-system writes. Only an explicit edit or import calls write.
#[path = "metadata/advanced.rs"]
pub mod advanced;
#[path = "metadata/container.rs"]
mod container;
#[path = "metadata/exif.rs"]
pub mod exif;
#[path = "metadata/packet.rs"]
mod packet;
#[path = "metadata/shell.rs"]
mod shell;
#[path = "metadata/stage.rs"]
mod stage;
#[cfg(test)]
#[path = "metadata/tests.rs"]
mod tests;

use packet::{Packet, RatingState};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{BufReader, Read, Seek, SeekFrom},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

const MAX_XMP: u64 = 4 * 1024 * 1024;
pub type Region = Option<(u64, u64)>;

// Exported HEIFs have no camera-specific UUID. WIC reports capture details,
// but the editor also needs the actual primary image's XMP byte range.
pub fn heif_xmp(path: &Path) -> Region {
    let region = container::heif(BufReader::new(open(path, false).ok()?))?.xmp?;
    (region.len() as u64 <= MAX_XMP).then_some((region.start as u64, region.len() as u64))
}

#[derive(Default)]
pub struct HeifMetadata {
    pub exif: Vec<u8>,
    pub xmp: Vec<u8>,
}

pub fn export_heif(path: &Path) -> Option<HeifMetadata> {
    let mut file = BufReader::new(open(path, false).ok()?);
    let items = container::heif(&mut file)?;
    let mut read = |region: Option<std::ops::Range<usize>>| {
        let Some(range) = region else {
            return Some(Vec::new());
        };
        if range.len() as u64 > MAX_XMP {
            return None;
        }
        file.seek(SeekFrom::Start(range.start as u64)).ok()?;
        let mut data = vec![0; range.len()];
        file.read_exact(&mut data).ok()?;
        Some(data)
    };
    Some(HeifMetadata {
        exif: read(items.exif)?,
        xmp: read(items.xmp)?,
    })
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WriteMode {
    Original,
    Sidecar,
}

/// Only specified properties are changed. Empty strings clear a text field.
/// The preview transform is measured *after* the decoder's EXIF orientation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Changes {
    pub label: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub transform: Option<u8>,
}

impl Changes {
    fn validate(&self) -> Result<(), String> {
        if self
            .label
            .as_deref()
            .is_some_and(|s| !matches!(s, "" | "Red" | "Yellow" | "Green" | "Blue" | "Purple"))
        {
            return Err("色标无效".into());
        }
        if self.transform.is_some_and(|v| v > 7) {
            return Err("旋转或翻转参数无效".into());
        }
        for s in [self.title.as_deref(), self.description.as_deref()]
            .into_iter()
            .flatten()
        {
            if s.len() > 65536
                || s.chars().any(|c| {
                    (c < ' ' && !matches!(c, '\t' | '\n' | '\r'))
                        || matches!(c, '\u{fffe}' | '\u{ffff}')
                })
            {
                return Err("标题或说明过长或含有无效字符".into());
            }
        }
        Ok(())
    }

    fn overlay(&self, base: &Self) -> Self {
        Self {
            label: self.label.clone().or_else(|| base.label.clone()),
            title: self.title.clone().or_else(|| base.title.clone()),
            description: self
                .description
                .clone()
                .or_else(|| base.description.clone()),
            transform: self.transform.or(base.transform),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub rating: u8,
    pub label: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub transform: u8,
    pub source: String,
    pub has_sidecar: bool,
    pub problem: Option<String>,
    // String so a JS round-trip cannot lose FILETIME precision.
    revision: String,
    // Undo needs both sources, not their reconciled display value.
    pub original: u8,
    embedded_rating: Option<RatingState>,
    sidecar_rating: Option<RatingState>,
    embedded_fields: Changes,
    sidecar_fields: Changes,
    padding: Vec<(usize, u8)>,
}

// Preserve the difference between an absent field (inherit from the photo)
// and an explicit clear, including an XMP rating of zero.
#[derive(Clone, Serialize, Deserialize)]
pub struct SidecarValues {
    pub rating: Option<u8>,
    #[serde(flatten)]
    pub fields: Changes,
}

impl Record {
    pub fn revision(&self) -> &str {
        &self.revision
    }

    pub fn sidecar_values(&self) -> Option<SidecarValues> {
        self.has_sidecar.then(|| SidecarValues {
            rating: match self.sidecar_rating {
                Some(RatingState::Rated(n)) => Some(n),
                Some(RatingState::Rejected) => Some(0),
                _ => None,
            },
            fields: self.sidecar_fields.clone(),
        })
    }
}

struct Xmp {
    data: Vec<u8>,
    packet: Packet,
}
impl Xmp {
    fn new(data: Vec<u8>) -> Result<Self, String> {
        let packet = Packet::parse(&data)?;
        Ok(Self { data, packet })
    }
}
struct Sidecar {
    path: PathBuf,
    xmp: Xmp,
    file: File,
}
struct Snapshot {
    record: Record,
    original: File,
    embedded: Option<Xmp>,
    sidecar: Option<Sidecar>,
}

fn io(err: std::io::Error) -> String {
    err.to_string()
}

fn open(path: &Path, edit: bool) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    if edit {
        // Keep other writers out through staging and verification, but let
        // ReplaceFileW rename the original to its rollback path.
        options.share_mode(1 | 4);
    }
    options.open(path)
}

fn digest(f: &File, hash: &mut Sha256) -> Result<u64, String> {
    let m = f.metadata().map_err(io)?;
    hash.update(m.creation_time().to_le_bytes());
    hash.update(m.last_write_time().to_le_bytes());
    hash.update(m.file_size().to_le_bytes());
    Ok(m.file_size())
}

// Unqualified A.xmp may have become shared since the folder was first opened.
// This extra enumeration only runs when actually editing an unqualified pair.
fn still_unique(path: &Path) -> Result<bool, String> {
    let folder = path.parent().ok_or("无法确定原片目录")?;
    let stem = path
        .file_stem()
        .ok_or("无效文件名")?
        .to_string_lossy()
        .to_lowercase();
    for item in std::fs::read_dir(folder).map_err(io)? {
        let other = item.map_err(io)?.path();
        if other == path
            || other
                .file_stem()
                .is_none_or(|s| s.to_string_lossy().to_lowercase() != stem)
        {
            continue;
        }
        if other
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("xmp"))
        {
            continue;
        }
        // Include unknown camera and video extensions as well as hidden files.
        if !other.is_dir() {
            return Ok(false);
        }
    }
    Ok(true)
}

fn find_sidecar(
    path: &Path,
    unique: bool,
    editing: bool,
    hash: &mut Sha256,
) -> Result<Option<Sidecar>, String> {
    let mut append = path.as_os_str().to_owned();
    append.push(".xmp");
    let mut matched = None;
    for (candidate, exact) in [
        (path.with_extension("xmp"), false),
        (PathBuf::from(append), true),
    ] {
        let mut file = match open(&candidate, editing) {
            Ok(file) => file,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(format!("读取 {} 失败：{err}", candidate.display())),
        };
        let len = file.metadata().map_err(io)?.len();
        if len > MAX_XMP {
            return Err("旁车超过 4 MiB，无法安全处理".into());
        }
        let mut data = Vec::with_capacity(len as usize);
        file.by_ref()
            .take(MAX_XMP + 1)
            .read_to_end(&mut data)
            .map_err(io)?;
        if data.len() as u64 != len {
            return Err("读取时旁车发生变化".into());
        }
        let xmp = Xmp::new(data)?;
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        match &xmp.packet.extension {
            Some(found) if !found.trim_start_matches('.').eq_ignore_ascii_case(ext) => continue,
            None if !exact && (!unique || (editing && !still_unique(path)?)) => {
                return Err("同名文件共用旁车，缺少 SidecarForExtension 关联".into())
            }
            _ => {}
        }
        if matched.is_some() {
            return Err("同一张照片存在多个有效 XMP 旁车".into());
        }
        hash.update([exact as u8]);
        digest(&file, hash)?;
        hash.update(&xmp.data);
        matched = Some(Sidecar {
            path: candidate,
            xmp,
            file,
        });
    }
    Ok(matched)
}

pub fn sidecar_gps(path: &Path, unique: bool) -> Option<[String; 2]> {
    let xmp = find_sidecar(path, unique, false, &mut Sha256::new())
        .ok()??
        .xmp;
    xmp.packet.gps(&xmp.data)
}

pub struct FileSidecar {
    pub path: PathBuf,
    pub extension_bound: bool,
}

/// File operations use the same ownership checks as metadata writes. This
/// performs no writes, even when rechecking ambiguous unqualified names.
pub fn file_sidecar(path: &Path) -> Result<Option<FileSidecar>, String> {
    if path
        .extension()
        .is_none_or(|s| s.eq_ignore_ascii_case("xmp"))
    {
        return Ok(None);
    }
    Ok(
        find_sidecar(path, true, true, &mut Sha256::new())?.map(|s| FileSidecar {
            path: s.path,
            extension_bound: s.xmp.packet.extension.is_some(),
        }),
    )
}

pub fn associated_sidecar(path: &Path) -> Result<Option<PathBuf>, String> {
    Ok(file_sidecar(path)?.map(|s| s.path))
}

fn native_rating(path: &Path) -> bool {
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "hif" | "heif" | "heic" | "jpg" | "jpeg" | "jpe" | "jfif"
    )
}

fn snapshot(
    path: &Path,
    xmp: Region,
    unique: bool,
    mode: Option<WriteMode>,
    check_sidecar: bool,
) -> Result<Snapshot, String> {
    let editing = mode.is_some();
    let mut original = open(path, editing).map_err(io)?;
    let mut hash = Sha256::new();
    let size = digest(&original, &mut hash)?;
    let (offset, len) = xmp.unwrap_or_default();
    if xmp.is_some() && (len == 0 || len > MAX_XMP || offset > size || size - offset < len) {
        return Err("无效的内嵌 XMP 范围".into());
    }
    // Copies can share size, timestamps and even the entire XMP packet. Read
    // adjacent bytes (often EXIF) in the same I/O, or the header without XMP.
    const SAMPLE: u64 = 16 * 1024;
    let (start, end) = if size <= 2 * SAMPLE {
        (0, size)
    } else {
        (
            offset.saturating_sub(SAMPLE),
            (offset + len).saturating_add(SAMPLE).min(size),
        )
    };
    let mut data = vec![0; (end - start) as usize];
    original.seek(SeekFrom::Start(start)).map_err(io)?;
    original.read_exact(&mut data).map_err(io)?;
    let first = (offset - start) as usize;
    let last = first + len as usize;
    let mut sample = Sha256::new();
    sample.update(&data[..first]);
    sample.update(&data[last..]);
    let embedded = if xmp.is_some() {
        hash.update(offset.to_le_bytes());
        hash.update(len.to_le_bytes());
        data.copy_within(first..last, 0);
        data.truncate(len as usize);
        hash.update(&data);
        Some(Xmp::new(data)?)
    } else {
        None
    };
    let embedded_star = embedded.as_ref().and_then(|x| x.packet.rating);
    let embedded_label = embedded.as_ref().and_then(|x| x.packet.label.clone());
    let mut problem = None;
    let native = native_rating(path);
    let original_star = match embedded_star {
        Some(r) => r,
        // A RAW or TIFF codec can expose an existing camera rating, even
        // when the file cannot be edited by our lossless writer.
        None if !native => shell::read(path).unwrap_or(0),
        None => match shell::read(path) {
            Ok(r) => r,
            Err(e) if mode == Some(WriteMode::Original) => return Err(e),
            Err(e) => {
                problem = Some(e);
                0
            }
        },
    };
    let sidecar = if !check_sidecar && !editing {
        None
    } else {
        match find_sidecar(path, unique, editing, &mut hash) {
            Ok(v) => v,
            Err(e) if editing => return Err(e),
            Err(e) => {
                problem = Some(e);
                None
            }
        }
    };
    let side = sidecar.as_ref().map(|s| &s.xmp.packet);
    let legacy = side.and_then(|s| s.rating);
    let legacy_label = side.and_then(|s| s.label.clone());
    let mismatch =
        native && original_star != 0 && legacy.is_some_and(|r| r != 0 && r != original_star);
    if mismatch
        || (legacy_label.is_some() && embedded_label.is_some() && legacy_label != embedded_label)
    {
        problem = Some("原图和旁车的星级或色标不同。可手动打星，或明确导入旁车。".into());
    }
    // For sidecar-only formats an explicit zero in XMP clears an older
    // camera rating without ever changing the source photo.
    let use_sidecar = legacy.is_some() && (original_star == 0 || !native);
    let embedded_fields = embedded
        .as_ref()
        .map(|x| x.packet.fields())
        .unwrap_or_default();
    let sidecar_fields = side.map(Packet::fields).unwrap_or_default();
    let fields = embedded_fields.overlay(&sidecar_fields);
    let source = if problem.is_some() {
        "conflict"
    } else if use_sidecar
        || (side.is_some() && embedded.is_none() && original_star == 0)
        || (embedded_label.is_none() && legacy_label.is_some() && original_star == 0)
    {
        "sidecar"
    } else if embedded_star.is_some() {
        "embedded"
    } else if original_star > 0 {
        "windows"
    } else {
        "none"
    };
    let record = Record {
        rating: if use_sidecar {
            legacy.unwrap_or(0)
        } else {
            original_star
        },
        label: fields.label.filter(|s| !s.is_empty()),
        title: fields.title.filter(|s| !s.is_empty()),
        description: fields.description.filter(|s| !s.is_empty()),
        transform: fields.transform.unwrap_or(0),
        source: source.into(),
        has_sidecar: side.is_some(),
        problem,
        revision: format!("{:x}.{:x}", hash.finalize(), sample.finalize()),
        original: original_star,
        embedded_rating: embedded.as_ref().map(|e| e.packet.rating_state()),
        sidecar_rating: side.map(Packet::rating_state),
        embedded_fields,
        sidecar_fields,
        padding: embedded
            .as_ref()
            .map(|x| x.packet.padding(&x.data))
            .unwrap_or_default(),
    };
    Ok(Snapshot {
        record,
        original,
        embedded,
        sidecar,
    })
}

pub fn load(path: &Path, xmp: Region, unique_stem: bool) -> Result<Record, String> {
    load_indexed(path, xmp, unique_stem, true)
}

/// Skip negative network lookups when directory enumeration already found
/// neither possible sidecar name. Edits always recheck both names.
pub fn load_indexed(
    path: &Path,
    xmp: Region,
    unique_stem: bool,
    sidecar_exists: bool,
) -> Result<Record, String> {
    snapshot(path, xmp, unique_stem, None, sidecar_exists).map(|s| s.record)
}

enum Edit<'a> {
    Stars(u8),
    Import,
    Fields(Changes),
    Undo(&'a Record),
}

pub fn write(
    path: &Path,
    xmp: Region,
    unique_stem: bool,
    expected: &Record,
    rating: Option<u8>,
    mode: WriteMode,
) -> Result<Record, String> {
    if rating.is_some_and(|n| n > 5) {
        return Err("星级仅允许 0 至 5".into());
    }
    save(
        path,
        xmp,
        unique_stem,
        expected,
        rating.map_or(Edit::Import, Edit::Stars),
        mode,
    )
}

pub fn update(
    path: &Path,
    xmp: Region,
    unique_stem: bool,
    expected: &Record,
    changes: Changes,
    mode: WriteMode,
) -> Result<Record, String> {
    changes.validate()?;
    save(
        path,
        xmp,
        unique_stem,
        expected,
        Edit::Fields(changes),
        mode,
    )
}

/// Restore only the previously edited target. Only the prior successful save's
/// revision is accepted; intervening edits must never be silently undone.
pub fn undo(
    path: &Path,
    xmp: Region,
    unique_stem: bool,
    expected: &Record,
    restore: &Record,
    mode: WriteMode,
) -> Result<Record, String> {
    if (!expected.has_sidecar && restore.has_sidecar)
        || expected.embedded_rating.is_some() != restore.embedded_rating.is_some()
    {
        return Err("元数据来源已变化，无法撤销".into());
    }
    save(path, xmp, unique_stem, expected, Edit::Undo(restore), mode)
}

fn change_packet(
    before: &Xmp,
    edit: &Edit<'_>,
    side: Option<&Packet>,
    embedded: bool,
) -> Result<Vec<u8>, String> {
    let p = &before.packet;
    let data = &before.data;
    match edit {
        Edit::Stars(n) => p.edit(data, Some(*n), None, embedded),
        Edit::Fields(changes) => p.edit_fields(data, &changes.overlay(&p.fields()), embedded),
        Edit::Import if embedded => p.edit(
            data,
            side.and_then(|s| s.rating),
            side.and_then(|s| s.label.as_deref()),
            true,
        ),
        Edit::Import => Ok(data.clone()),
        Edit::Undo(old) => {
            let (stars, fields) = if embedded {
                (
                    old.embedded_rating.ok_or("缺失原始内嵌评级")?,
                    &old.embedded_fields,
                )
            } else {
                // Undoing the first edit on a RAW photo keeps the empty sidecar.
                (
                    old.sidecar_rating
                        .unwrap_or(RatingState::Missing { bound: true }),
                    &old.sidecar_fields,
                )
            };
            if fields != &p.fields() {
                p.edit_fields(data, fields, embedded)
            } else {
                p.restore(data, stars, embedded)
            }
        }
    }
}

fn empty_sidecar(path: &Path, unique: bool) -> Result<(PathBuf, Vec<u8>), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .ok_or("无法确定旁车扩展名")?;
    let mut destination = path.with_extension("xmp");
    // Only use the conventional basename when it cannot shadow a sibling or
    // an existing sidecar explicitly reserved for another extension.
    if !unique || destination.try_exists().map_err(io)? || !still_unique(path)? {
        destination = path.to_path_buf();
        destination.as_mut_os_string().push(".xmp");
    }
    let empty = format!(
        r##"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" photoshop:SidecarForExtension="{}"/></rdf:RDF></x:xmpmeta>"##,
        quick_xml::escape::escape(ext)
    );
    Ok((destination, empty.into_bytes()))
}
fn new_sidecar(path: &Path, unique: bool, edit: &Edit<'_>) -> Result<stage::Change, String> {
    let (destination, empty) = empty_sidecar(path, unique)?;
    let bytes = change_packet(&Xmp::new(empty)?, edit, None, false)?;
    stage::Change::create(&destination, bytes)
}

fn save(
    path: &Path,
    xmp: Region,
    unique_stem: bool,
    expected: &Record,
    edit: Edit<'_>,
    mode: WriteMode,
) -> Result<Record, String> {
    let original = mode == WriteMode::Original;
    if original && (!native_rating(path) || (xmp.is_none() && matches!(edit, Edit::Fields(_)))) {
        return Err("无法安全写入源文件的此项元数据，请切换到写入同名 XMP".into());
    }
    let mut state = snapshot(path, xmp, unique_stem, Some(mode), true)?;
    if state.record != *expected {
        return Err("照片或旁车已在外部修改，请刷新后重试".into());
    }
    let side = state.sidecar.as_ref().map(|s| &s.xmp.packet);
    if matches!(edit, Edit::Import) {
        if !original {
            return Err("此格式的元数据仅保存在 XMP 旁车，不能导入原图".into());
        }
        if side.is_none_or(|s| s.rating.is_none() && s.label.is_none()) {
            return Ok(state.record);
        }
    }
    if matches!(&edit, Edit::Fields(fields) if *fields == Changes::default()) {
        return Ok(state.record);
    }
    // Always verify against the chosen file's own values. The reconciled
    // rating can legitimately be different when a second source exists.
    let target = match &edit {
        Edit::Stars(n) if original => *n,
        Edit::Import => side.and_then(|s| s.rating).unwrap_or(expected.original),
        Edit::Undo(old) => old.original,
        _ => expected.original,
    };
    let embedded = state.embedded.as_ref();
    let side_patch = match (mode, &state.sidecar) {
        (WriteMode::Original, _) => None,
        (WriteMode::Sidecar, Some(s)) => {
            let updated = change_packet(&s.xmp, &edit, None, false)?;
            if updated.len() as u64 > MAX_XMP {
                return Err("修改后旁车超过 4 MiB".into());
            }
            if updated != s.xmp.data {
                Some(stage::Change::bytes(&s.path, &s.file, &updated)?)
            } else {
                None
            }
        }
        (WriteMode::Sidecar, None) => Some(new_sidecar(path, unique_stem, &edit)?),
    };
    let original_patch = if !original {
        None
    } else if let (Some(before), Some((offset, _))) = (embedded, xmp) {
        let mut updated = change_packet(before, &edit, side, true)?;
        if let Edit::Undo(old) = edit {
            Packet::restore_padding(&mut updated, &old.padding)?;
        }
        if updated != before.data {
            Some(stage::Change::patch(
                path,
                &mut state.original,
                offset,
                &before.data,
                &updated,
                target,
            )?)
        } else {
            None
        }
    } else {
        let label = if matches!(edit, Edit::Import) {
            side.and_then(|x| x.label.as_deref())
        } else {
            None
        };
        if label.is_some() || target != expected.original {
            Some(stage::Change::native(
                path,
                &mut state.original,
                target,
                label,
            )?)
        } else {
            None
        }
    };
    if original_patch.is_none() && side_patch.is_none() {
        return Ok(state.record);
    }
    let check = snapshot(path, xmp, unique_stem, Some(mode), true)?;
    if check.record != state.record {
        return Err("准备保存时照片或旁车已改变".into());
    }
    drop(check);
    stage::commit(original_patch, side_patch, || {
        let now = load(path, xmp, unique_stem)?;
        let valid = match &edit {
            Edit::Stars(_) if original => now.embedded_fields == expected.embedded_fields,
            Edit::Stars(n) => {
                now.sidecar_rating == Some(RatingState::Rated(*n))
                    && now.sidecar_fields == expected.sidecar_fields
            }
            Edit::Import => side.is_some_and(|s| {
                s.rating.is_none_or(|n| now.original == n)
                    && s.label
                        .as_deref()
                        .is_none_or(|v| now.label.as_deref().unwrap_or_default() == v)
            }),
            Edit::Fields(fields) if original => {
                now.embedded_rating == expected.embedded_rating
                    && now.embedded_fields == fields.overlay(&expected.embedded_fields)
            }
            Edit::Fields(fields) => {
                (now.sidecar_rating == expected.sidecar_rating || !expected.has_sidecar)
                    && now.sidecar_fields == fields.overlay(&expected.sidecar_fields)
            }
            Edit::Undo(old) => {
                now.rating == old.rating
                    && now.embedded_rating == old.embedded_rating
                    && now.embedded_fields == old.embedded_fields
                    && now.sidecar_fields == old.sidecar_fields
                    && (old.sidecar_rating == now.sidecar_rating
                        || (!old.has_sidecar
                            && matches!(now.sidecar_rating, Some(RatingState::Missing { .. }))))
            }
        };
        let intact = if original {
            now.sidecar_fields == expected.sidecar_fields
                && now.sidecar_rating == expected.sidecar_rating
                && shell::read(path)? == target
        } else {
            now.embedded_fields == expected.embedded_fields
                && now.embedded_rating == expected.embedded_rating
        };
        if !valid || !intact || now.original != target {
            return Err("保存后读回的元数据不一致".into());
        }
        Ok(now)
    })
    .inspect(|_| {
        if original {
            shell::notify(path);
        }
    })
}
