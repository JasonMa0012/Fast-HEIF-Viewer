//! Files in one selection must not overwrite each other. Plan photo / XMP
//! pairs together and apply the chosen conflict policy to the whole pair.
use super::{Action, Conflict, Report, Source};
use crate::{
    imaging::wide,
    metadata::{associated_sidecar, file_sidecar, FileSidecar},
};
use std::{
    collections::HashSet,
    fs,
    os::windows::{fs::MetadataExt, io::AsRawHandle},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            CopyFileW, GetFileInformationByHandle, MoveFileExW, BY_HANDLE_FILE_INFORMATION,
            FILE_ATTRIBUTE_REPARSE_POINT, MOVEFILE_COPY_ALLOWED, MOVEFILE_WRITE_THROUGH,
        },
    },
};

fn io(e: std::io::Error) -> String {
    e.to_string()
}
fn key(path: &Path) -> String {
    path.to_string_lossy().to_lowercase()
}
fn canonical(path: &Path) -> Result<String, String> {
    fs::canonicalize(path).map(|p| key(&p)).map_err(io)
}

pub(super) fn regular(path: &Path) -> Result<(), String> {
    let m = fs::symlink_metadata(path).map_err(io)?;
    if !path.is_absolute()
        || !m.is_file()
        || m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
    {
        return Err(format!("仅支持普通文件 · {}", path.display()));
    }
    Ok(())
}

fn check_overwrite(path: &Path, protected: &HashSet<String>) -> Result<(), String> {
    regular(path)?;
    let f = fs::File::open(path).map_err(io)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(f.as_raw_handle()), &mut info) }
        .map_err(|e| e.to_string())?;
    if info.nNumberOfLinks > 1
        || f.metadata().map_err(io)?.permissions().readonly()
        || protected.contains(&canonical(path)?)
    {
        return Err(format!(
            "不能覆盖源文件、只读文件或硬链接 · {}",
            path.display()
        ));
    }
    Ok(())
}

fn numbered(path: &Path, n: usize) -> PathBuf {
    let mut name = path.file_stem().unwrap_or_default().to_owned();
    name.push(format!(" ({n})"));
    if let Some(ext) = path.extension() {
        name.push(".");
        name.push(ext);
    }
    path.with_file_name(name)
}

fn qualified(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".xmp");
    name.into()
}

struct Group<'a> {
    src: &'a Source,
    side: Option<FileSidecar>,
    count: usize,
}

impl Group<'_> {
    fn side_target(&self, target: &Path) -> Option<PathBuf> {
        self.side.as_ref().map(|s| {
            if key(&s.path) == key(&qualified(&self.src.path)) {
                qualified(target)
            } else {
                target.with_extension("xmp")
            }
        })
    }

    fn targets(&self, target: &Path) -> Vec<(PathBuf, PathBuf)> {
        let mut entries = Vec::new();
        if let (Some(side), Some(new_side)) = (&self.side, self.side_target(target)) {
            // Perform the smaller change first, so a failure requires at most
            // one sidecar rollback, even for a very large RAW file.
            if side.path != new_side {
                entries.push((side.path.clone(), new_side));
            }
        }
        entries.push((self.src.path.clone(), target.to_owned()));
        entries
    }

    fn side_conflict(&self, target: &Path, overwrite: bool) -> Result<bool, String> {
        if !self.src.image {
            return Ok(false);
        }
        let paired = self.side_target(target);
        let bare = target.with_extension("xmp");
        for file in [&bare, &qualified(target)] {
            if !file.try_exists().map_err(io)? {
                continue;
            }
            // A.xmp declaring HIF can coexist with A.CR3 and A.CR3.xmp.
            // A bare sidecar without a clear owner is always a conflict.
            let Ok(existing) = associated_sidecar(target) else {
                return Ok(true);
            };
            if paired.as_ref() == Some(file) {
                if !overwrite || !target.is_file() || existing.as_ref() != Some(file) {
                    return Ok(true);
                }
            } else if file != &bare || existing.as_ref() == Some(file) {
                return Ok(true);
            }
        }
        if paired.as_ref() == Some(&bare) && self.side.as_ref().is_some_and(|s| !s.extension_bound)
        {
            let stem = target
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .to_lowercase();
            for item in fs::read_dir(target.parent().ok_or("无效目标")?).map_err(io)? {
                let p = item.map_err(io)?.path();
                if p.file_stem()
                    .is_some_and(|s| s.to_string_lossy().to_lowercase() == stem)
                    && key(&p) != key(target)
                    && key(&p) != key(&bare)
                    && !p.is_dir()
                {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    fn collision(&self, target: &Path) -> Result<bool, String> {
        Ok(target.try_exists().map_err(io)? || self.side_conflict(target, false)?)
    }
}

// Both APIs below fail on an existing destination. This prevents a later
// arrival from being replaced between the collision check and the actual I/O.
pub(super) fn apply(from: &Path, to: &Path, action: Action) -> Result<(), String> {
    let (input, output) = (wide(from), wide(to));
    let (src, dst) = (PCWSTR(input.as_ptr()), PCWSTR(output.as_ptr()));
    unsafe {
        match action {
            Action::Copy => CopyFileW(src, dst, true),
            Action::Move => MoveFileExW(src, dst, MOVEFILE_COPY_ALLOWED | MOVEFILE_WRITE_THROUGH),
        }
    }
    .map_err(|e| format!("{} → {} · {e}", from.display(), to.display()))?;
    // A cross-volume MoveFileEx can succeed as a copy if source deletion
    // failed. Never retry a deletion against a potentially changed source.
    if action == Action::Move && from.try_exists().map_err(io)? {
        return Err(format!(
            "已复制到 {}，源文件仍存在，请检查权限",
            to.display()
        ));
    }
    Ok(())
}

fn commit(
    files: &[(PathBuf, PathBuf)],
    action: Action,
    backups: &[(PathBuf, PathBuf)],
) -> Result<(), String> {
    let mut moved = Vec::new();
    let mut done = Vec::new();
    let result = (|| {
        for (dst, backup) in backups {
            apply(dst, backup, Action::Move)?;
            moved.push((dst, backup));
        }
        for (from, to) in files {
            apply(from, to, action)?;
            done.push((from, to));
        }
        Ok::<_, String>(())
    })();
    if let Err(mut error) = result {
        for (from, to) in done.into_iter().rev() {
            let undo = match action {
                Action::Move => apply(to, from, Action::Move),
                Action::Copy => fs::remove_file(to).map_err(io),
            };
            if let Err(e) = undo {
                error.push_str(&format!(" · 回滚 {} 失败 · {e}", to.display()));
            }
        }
        for (dst, backup) in moved.into_iter().rev() {
            if let Err(e) = apply(backup, dst, Action::Move) {
                error.push_str(&format!(" · 请检查备份 {} · {e}", backup.display()));
            }
        }
        return Err(error);
    }
    for (_, backup) in moved {
        fs::remove_file(backup)
            .map_err(|e| format!("已完成，旧文件保留在 {} · {e}", backup.display()))?;
    }
    Ok(())
}

fn perform(
    group: &Group<'_>,
    folder: &Path,
    action: Action,
    conflict: Conflict,
    protected: &mut HashSet<String>,
) -> Result<Option<PathBuf>, String> {
    let first = folder.join(group.src.path.file_name().ok_or("无效文件名")?);
    let mut target = first.clone();
    let mut n = 2;
    if conflict != Conflict::Overwrite {
        while group.collision(&target)? {
            if conflict == Conflict::Skip {
                return Ok(None);
            }
            target = numbered(&first, n);
            n += 1;
        }
    }
    let files = group.targets(&target);
    let mut backups = Vec::new();
    if conflict == Conflict::Overwrite {
        if group.side_conflict(&target, true)? {
            return Err("目标 XMP 旁车归属冲突，请使用重命名".into());
        }
        for (_, dst) in &files {
            if dst.try_exists().map_err(io)? {
                check_overwrite(dst, protected)?;
                static NEXT: AtomicU64 = AtomicU64::new(0);
                let backup = folder.join(format!(
                    ".fhv-{}-{}.rollback",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                backups.push((dst.clone(), backup));
            }
        }
    }
    commit(&files, action, &backups)?;
    if conflict == Conflict::Overwrite {
        for (_, dst) in files {
            protected.insert(canonical(&dst)?);
        }
    }
    Ok(Some(target))
}

pub(super) fn batch(
    sources: &[Source],
    destination: &Path,
    action: Action,
    conflict: Conflict,
) -> Result<Report, String> {
    let mut protected = HashSet::new();
    let mut report = Report::default();
    let mut groups = Vec::new();
    let mut paired = HashSet::new();
    let explicit: HashSet<_> = sources.iter().map(|s| key(&s.path)).collect();
    if explicit.len() != sources.len() || sources.is_empty() {
        return Err("文件列表为空或包含重复项".into());
    }
    // Resolve all ownership and self-overwrite checks before moving anything.
    for src in sources {
        regular(&src.path)?;
        let side = if src.image {
            file_sidecar(&src.path)?
        } else {
            None
        };
        if let Some(s) = &side {
            regular(&s.path)?;
            if !paired.insert(key(&s.path)) {
                return Err("多张照片匹配同一 XMP 旁车，请检查原文件".into());
            }
        }
        if conflict == Conflict::Overwrite {
            protected.insert(canonical(&src.path)?);
            if let Some(s) = &side {
                protected.insert(canonical(&s.path)?);
            }
        }
        let count = 1 + usize::from(
            side.as_ref()
                .is_some_and(|s| explicit.contains(&key(&s.path))),
        );
        groups.push(Group { src, side, count });
    }
    for group in groups {
        if paired.contains(&key(&group.src.path)) {
            continue;
        }
        match perform(&group, destination, action, conflict, &mut protected) {
            Ok(Some(path)) => {
                report.completed += group.count;
                report.paths.push(path);
            }
            Ok(None) => report.skipped += group.count,
            Err(e) => report
                .errors
                .push(format!("{} · {e}", group.src.path.display())),
        }
    }
    Ok(report)
}

pub(super) fn rename(path: &Path, image: bool, name: &str) -> Result<PathBuf, String> {
    regular(path)?;
    let target = path.with_file_name(name);
    if target == path {
        return Ok(target);
    }
    if key(path) == key(&target) {
        unsafe {
            MoveFileExW(
                PCWSTR(wide(path).as_ptr()),
                PCWSTR(wide(&target).as_ptr()),
                MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|e| e.to_string())?;
        return Ok(target);
    }
    let src = Source {
        path: path.to_owned(),
        image,
    };
    let side = if image { file_sidecar(path)? } else { None };
    if let Some(file) = &side {
        regular(&file.path)?;
        if !path
            .extension()
            .unwrap_or_default()
            .eq_ignore_ascii_case(target.extension().unwrap_or_default())
        {
            return Err("有配对 XMP 时请保留原扩展名".into());
        }
    }
    let group = Group {
        src: &src,
        side,
        count: 1,
    };
    if group.collision(&target)? {
        return Err("目标文件或同名旁车已经存在，请更换名称".into());
    }
    commit(&group.targets(&target), Action::Move, &[])?;
    Ok(target)
}
