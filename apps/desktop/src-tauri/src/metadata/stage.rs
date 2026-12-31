//! Same-directory staging. Keep each original's rollback file until the whole
//! per-photo operation has passed a fresh read. Never overwrite an external edit.
use super::{container, io, shell, Packet};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Seek, Write},
    os::windows::{fs::MetadataExt, io::AsRawHandle},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            GetFileInformationByHandle, MoveFileW, ReplaceFileW, BY_HANDLE_FILE_INFORMATION,
            FILE_ATTRIBUTE_REPARSE_POINT, REPLACE_FILE_FLAGS,
        },
    },
};

const MAX_FILE: u64 = 256 * 1024 * 1024;
static NEXT: AtomicU64 = AtomicU64::new(0);

#[derive(PartialEq)]
struct Identity(u32, u32, u32);
fn identity(file: &File) -> Result<Identity, String> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(|e| e.to_string())?;
    if info.nNumberOfLinks > 1 {
        return Err("目标有多个硬链接，已停止保存".into());
    }
    Ok(Identity(
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}

fn can_edit(path: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(io)?;
    if !meta.is_file()
        || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
        || meta.permissions().readonly()
    {
        return Err(format!("{} 为只读、重解析点或非常规文件", path.display()));
    }
    Ok(())
}

pub(super) fn contents(file: &mut File) -> Result<Vec<u8>, String> {
    file.rewind().map_err(io)?;
    let n = file.metadata().map_err(io)?.len();
    if n > MAX_FILE {
        return Err("单张文件超出 256 MiB 暂存上限".into());
    }
    let mut b = Vec::with_capacity(n as usize);
    file.take(n + 1).read_to_end(&mut b).map_err(io)?;
    if b.len() as u64 != n {
        return Err("读取时原文件大小已改变".into());
    }
    Ok(b)
}

fn equals(path: &Path, expected: &[u8]) -> Result<bool, String> {
    let mut f = File::open(path).map_err(io)?;
    if f.metadata().map_err(io)?.len() != expected.len() as u64 {
        return Ok(false);
    }
    let mut buf = vec![0; 128 * 1024];
    for chunk in expected.chunks(buf.len()) {
        f.read_exact(&mut buf[..chunk.len()]).map_err(io)?;
        if chunk != &buf[..chunk.len()] {
            return Ok(false);
        }
    }
    Ok(true)
}

fn replace(dest: &Path, from: &Path, backup: Option<&Path>) -> Result<(), String> {
    let (d, s, b) = (
        shell::wide(dest),
        shell::wide(from),
        backup.map(shell::wide),
    );
    unsafe {
        ReplaceFileW(
            PCWSTR(d.as_ptr()),
            PCWSTR(s.as_ptr()),
            b.as_ref().map_or(PCWSTR::null(), |p| PCWSTR(p.as_ptr())),
            REPLACE_FILE_FLAGS(0),
            None,
            None,
        )
    }
    .map_err(|e| format!("无法替换 {}：{e}", dest.display()))
}

pub(super) struct Change {
    path: PathBuf,
    tmp: PathBuf,
    backup: PathBuf,
    id: Identity,
    created: bool,
    expected: Vec<u8>,
    applied: bool,
    delete_tmp: bool,
}
impl Drop for Change {
    fn drop(&mut self) {
        if self.delete_tmp {
            let _ = fs::remove_file(&self.tmp);
        }
    }
}
impl Change {
    fn prepare(path: &Path, input: Option<&File>, bytes: Vec<u8>) -> Result<Self, String> {
        if input.is_some() {
            can_edit(path)?;
        }
        let before = input.map(identity).transpose()?;
        let name = format!(
            ".fhv-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let backup = path.with_file_name(format!("{name}.rollback"));
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .ok_or("文件没有扩展名")?;
        let tmp = path.with_file_name(format!("{name}.{ext}"));
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(io)?;
        let id = match before {
            Some(current) => current,
            None => identity(&f)?,
        };
        let staged = Self {
            path: path.to_path_buf(),
            tmp,
            backup,
            id,
            created: input.is_none(),
            expected: bytes,
            applied: false,
            delete_tmp: true,
        };
        let saved = f.write_all(&staged.expected).and_then(|()| f.sync_all());
        drop(f);
        saved.map_err(io)?;
        Ok(staged)
    }
    pub fn bytes(path: &Path, input: &File, bytes: &[u8]) -> Result<Self, String> {
        let staged = Self::prepare(path, Some(input), bytes.to_vec())?;
        staged.verify(&staged.tmp, None)?;
        Ok(staged)
    }
    pub fn create(path: &Path, bytes: Vec<u8>) -> Result<Self, String> {
        let staged = Self::prepare(path, None, bytes)?;
        staged.verify(&staged.tmp, None)?;
        Ok(staged)
    }
    pub fn patch(
        path: &Path,
        input: &mut File,
        offset: u64,
        before: &[u8],
        after: &[u8],
        stars: u8,
    ) -> Result<Self, String> {
        let mut b = contents(input)?;
        if before.len() != after.len() {
            return Err("内嵌 XMP 长度发生变化".into());
        }
        let range = container::ranges(&b)?.ok_or("未找到主图关联的 XMP")?;
        if range.start != offset as usize || range.len() != before.len() {
            return Err("原图 XMP 索引已改变".into());
        }
        let dest = &mut b[range];
        if dest != before {
            return Err("内嵌 XMP 已外部修改".into());
        }
        dest.copy_from_slice(after);
        let staged = Self::prepare(path, Some(input), b)?;
        staged.verify(&staged.tmp, Some(stars))?;
        Ok(staged)
    }
    pub fn native(
        path: &Path,
        input: &mut File,
        stars: u8,
        label: Option<&str>,
    ) -> Result<Self, String> {
        let mut bytes = contents(input)?;
        if let Some(range) = container::ranges(&bytes)? {
            let p = Packet::parse(&bytes[range.clone()])?;
            // A JPEG previously rated with Shell can have linked XMP, EXIF and
            // MicrosoftPhoto ratings. In that case let its property handler
            // change them together and still require a lossless image check.
            if !bytes.starts_with(&[0xff, 0xd8]) || !p.other_rating {
                let patch = p.edit(&bytes[range.clone()], Some(stars), label, true)?;
                bytes[range].copy_from_slice(&patch);
                let staged = Self::prepare(path, Some(input), bytes)?;
                staged.verify(&staged.tmp, Some(stars))?;
                return Ok(staged);
            }
        }
        if label.is_some() {
            return Err("此文件没有可写入色标的 XMP 空间".into());
        }
        let mut staged = Self::prepare(path, Some(input), bytes)?;
        shell::write_copy(&staged.tmp, stars)?;
        let mut f = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&staged.tmp)
            .map_err(io)?;
        f.sync_all().map_err(io)?;
        let updated = contents(&mut f)?;
        drop(f);
        validate_native(&staged.expected, &updated)?;
        staged.expected = updated;
        staged.verify(&staged.tmp, Some(stars))?;
        Ok(staged)
    }
    fn verify(&self, path: &Path, stars: Option<u8>) -> Result<(), String> {
        if !equals(path, &self.expected)? {
            return Err(format!("{} 内容核验失败", path.display()));
        }
        if let Some(s) = stars {
            if shell::read(path)? != s {
                return Err("Windows 回读的星级与写入不同".into());
            }
        }
        Ok(())
    }
    fn apply(&mut self) -> Result<(), String> {
        if self.created {
            // MoveFileW refuses an existing destination, including a sidecar
            // created by a different program after our last directory check.
            let (source, target) = (shell::wide(&self.tmp), shell::wide(&self.path));
            unsafe { MoveFileW(PCWSTR(source.as_ptr()), PCWSTR(target.as_ptr())) }
                .map_err(|e| format!("无法新建 {}：{e}", self.path.display()))?;
            self.delete_tmp = false;
            self.applied = true;
            return self.verify(&self.path, None);
        }
        can_edit(&self.path)?;
        if identity(&File::open(&self.path).map_err(io)?)? != self.id
            || self.backup.try_exists().map_err(io)?
        {
            return Err("目标文件状态变化，未覆盖".into());
        }
        if let Err(e) = replace(&self.path, &self.tmp, Some(&self.backup)) {
            if !matches!(self.backup.try_exists(), Ok(false))
                || !matches!(self.path.try_exists(), Ok(true))
            {
                self.delete_tmp = false;
                return Err(format!(
                    "{e}。请核对备份 {} 和暂存 {}",
                    self.backup.display(),
                    self.tmp.display()
                ));
            }
            return Err(e);
        }
        self.delete_tmp = false;
        self.applied = true;
        self.verify(&self.path, None)?;
        if identity(&File::open(&self.backup).map_err(io)?)? != self.id {
            return Err("替换期间目标文件被移动".into());
        }
        Ok(())
    }
    fn rollback(&mut self) -> Result<(), String> {
        if !self.applied {
            return Ok(());
        }
        self.verify(&self.path, None)?;
        if self.created {
            if identity(&File::open(&self.path).map_err(io)?)? != self.id {
                return Err("新增旁车已被替换，未移除".into());
            }
            let (source, target) = (shell::wide(&self.path), shell::wide(&self.tmp));
            unsafe { MoveFileW(PCWSTR(source.as_ptr()), PCWSTR(target.as_ptr())) }
                .map_err(|e| e.to_string())?;
            self.delete_tmp = true;
        } else {
            replace(&self.path, &self.backup, None)?;
        }
        self.applied = false;
        Ok(())
    }
}

pub(super) fn commit<T>(
    image: Option<Change>,
    sidecar: Option<Change>,
    verify: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let mut changes: Vec<_> = [image, sidecar].into_iter().flatten().collect();
    let r = changes
        .iter_mut()
        .try_for_each(Change::apply)
        .and_then(|_| verify());
    match r {
        Ok(record) => {
            for c in &changes {
                if c.created {
                    continue;
                }
                if let Err(e) = fs::remove_file(&c.backup) {
                    return Err(format!(
                        "已写入并核验，备份 {} 未清理：{e}",
                        c.backup.display()
                    ));
                }
            }
            Ok(record)
        }
        Err(mut e) => {
            for c in changes.iter_mut().rev() {
                if let Err(restore) = c.rollback() {
                    e.push_str(&format!(
                        "。{} 恢复失败：{restore}，请检查 {}",
                        c.path.display(),
                        if c.created { &c.path } else { &c.backup }.display()
                    ));
                }
            }
            Err(e)
        }
    }
}

// For JPEGs without a packet Windows owns serialization.
// For a JPEG, reject changes to the entropy-coded stream and ICC data.
pub(super) fn validate_native(before: &[u8], after: &[u8]) -> Result<(), String> {
    fn jpeg(mut b: &[u8]) -> Result<(Vec<&[u8]>, &[u8]), String> {
        if !b.starts_with(&[0xff, 0xd8]) {
            return Err("JPEG 标头损坏".into());
        }
        b = &b[2..];
        let mut preserve = Vec::new();
        while b.len() >= 4 && b[0] == 0xff {
            let tag = b[1];
            if tag == 0xda {
                return Ok((preserve, b));
            }
            let len = 2 + u16::from_be_bytes([b[2], b[3]]) as usize;
            if len < 4 || len > b.len() {
                break;
            }
            if !(0xe0..=0xef).contains(&tag) || tag == 0xe2 {
                preserve.push(&b[..len]);
            }
            b = &b[len..];
        }
        Err("JPEG 扫描段无效".into())
    }
    if jpeg(before)? != jpeg(after)? {
        return Err("Windows 写入会更改 JPEG 图像或颜色配置".into());
    }
    Ok(())
}
