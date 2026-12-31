//! Snapshot a selection or directory once, then export one full-resolution image per call.
use crate::{
    catalog, files,
    imaging::{wide, Image},
    metadata::{self, HeifMetadata},
    worker, Shared,
};
use serde::{Deserialize, Serialize};
use std::{
    ffi::c_void,
    fs,
    io::{self, Write},
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
};
use tauri::State;

#[derive(Deserialize, Debug, Copy, Clone)]
#[repr(C)]
pub struct Settings {
    format: u32,
    bits: u32,
    chroma: u32,
    space: u32,
    quality: u32,
}

impl Settings {
    fn extension(self) -> Result<&'static str, String> {
        let yuv = matches!(self.chroma, 420 | 422 | 444);
        match self.format {
            0 if self.bits == 8 && yuv && self.space < 2 && (1..=100).contains(&self.quality) => {
                Ok("jpg")
            }
            1 if matches!(self.bits, 8 | 16) && self.chroma == 0 && self.space < 2 => Ok("png"),
            2 if matches!(self.bits, 8 | 10)
                && yuv
                && self.space <= 2
                && (self.space != 2 || self.bits == 10)
                && self.quality <= 2 =>
            {
                Ok("heic")
            }
            _ => Err("所选格式不适用 · JPEG / PNG / HEIF".into()),
        }
    }
}
// Borrowed only for the synchronous encoder call. These bytes never cross IPC.
#[repr(C)]
struct Packets {
    exif: *const u8,
    exif_len: usize,
    xmp: *const u8,
    xmp_len: usize,
}
impl From<&HeifMetadata> for Packets {
    fn from(data: &HeifMetadata) -> Self {
        Self {
            exif: data.exif.as_ptr(),
            exif_len: data.exif.len(),
            xmp: data.xmp.as_ptr(),
            xmp_len: data.xmp.len(),
        }
    }
}
extern "C" {
    fn fhv_heif_caps() -> u32;
    fn fhv_convert(
        path: *const u16,
        canon: *const Image,
        options: *const Settings,
        packets: *const Packets,
        poll: unsafe extern "C" fn(*const c_void) -> u32,
        context: *mut c_void,
        sink: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> i32,
    ) -> i32;
}

#[tauri::command]
pub async fn heif_caps() -> Result<u32, String> {
    worker(|| Ok(unsafe { fhv_heif_caps() })).await
}

#[derive(Serialize)]
pub struct Source {
    name: String,
    canon: bool,
    #[serde(skip)]
    path: PathBuf,
    #[serde(skip)]
    stamp: (u64, u64, u64),
}

struct Batch {
    ticket: u32,
    album: Option<u64>,
    stop: AtomicBool,
    inputs: OnceLock<Arc<Vec<Source>>>,
}
#[derive(Default)]
pub struct Current(Mutex<Option<Arc<Batch>>>);

#[tauri::command]
pub fn cancel_export(ticket: u32, current: State<'_, Current>) {
    let mut state = current.0.lock().unwrap();
    if state.as_ref().is_some_and(|job| job.ticket == ticket) {
        state.take().unwrap().stop.store(true, Ordering::Release);
    }
}

fn stamp(path: &Path) -> Result<(u64, u64, u64), String> {
    let m = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !m.is_file() || m.file_attributes() & 0x400 != 0 {
        return Err("文件路径无效".into());
    }
    Ok((m.file_size(), m.last_write_time(), m.creation_time()))
}

fn folder(path: &Path) -> Result<Vec<PathBuf>, String> {
    files::directory(path)?;
    let mut paths = vec![];
    for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let meta = entry.metadata().map_err(|e| e.to_string())?;
        if meta.is_file()
            && catalog::visible(&meta)
            && meta.file_attributes() & 0x400 == 0
            && !entry.file_name().to_string_lossy().starts_with(".fhv-")
            && catalog::photo_type(&catalog::ext(&entry.path()))
        {
            paths.push(entry.path());
        }
    }
    catalog::sort_by_name(&mut paths, |p| p);
    Ok(paths)
}

unsafe extern "C" fn cancelled(ctx: *const c_void) -> u32 {
    (*ctx.cast::<AtomicBool>()).load(Ordering::Acquire) as u32
}

#[tauri::command]
pub async fn prepare_export(
    ticket: u32,
    album: Option<u64>,
    ids: Vec<usize>,
    dir: Option<PathBuf>,
    enabled: bool,
    current: State<'_, Current>,
    store: Shared<'_>,
) -> Result<(Arc<Vec<Source>>, bool), String> {
    let job = Arc::new(Batch {
        ticket,
        album,
        stop: AtomicBool::new(false),
        inputs: OnceLock::new(),
    });
    if let Some(old) = current.0.lock().unwrap().replace(job.clone()) {
        old.stop.store(true, Ordering::Release);
    }
    let store = store.inner().clone();
    worker(move || {
        let a = album.map(|id| store.album(id)).transpose()?;
        let paths = if let Some(dir) = dir {
            folder(&dir)?
        } else {
            let a = a.as_ref().ok_or("请先选择照片")?;
            let mut paths = vec![];
            let mut seen = std::collections::HashSet::new();
            for id in ids {
                let p = a.entry(id)?;
                if p.image && seen.insert(id) {
                    paths.push(p.path.clone());
                }
            }
            paths
        };
        let plugin = store.engines.canon_id().and_then(|id| {
            let slot = id as usize - 1;
            if !enabled || a.as_ref().is_some_and(|a| !a.plugins[slot]) {
                return None;
            }
            store.engines.loaded[slot].convert
        });
        let mut inputs = Vec::with_capacity(paths.len());
        for path in paths {
            if job.stop.load(Ordering::Acquire) {
                return Err("取消".into());
            }
            let stamp = stamp(&path)?;
            let canon = plugin.is_some_and(|probe| unsafe {
                probe(
                    wide(&path).as_ptr(),
                    cancelled,
                    std::ptr::from_ref(&job.stop).cast(),
                    std::ptr::null_mut(),
                ) == 0
            });
            let name = path
                .file_name()
                .ok_or("无效文件名")?
                .to_string_lossy()
                .into_owned();
            inputs.push(Source {
                name,
                canon,
                path,
                stamp,
            });
        }
        let inputs = Arc::new(inputs);
        job.inputs.set(inputs.clone()).ok();
        Ok((inputs, plugin.is_some()))
    })
    .await
}

fn stem(template: &str, path: &Path, index: usize) -> Result<String, String> {
    let mut rest = template;
    let mut out = String::new();
    while let Some(pos) = rest.find(['{', '}']) {
        out.push_str(&rest[..pos]);
        rest = &rest[pos..];
        if let Some(t) = rest.strip_prefix("{name}") {
            out.push_str(&path.file_stem().ok_or("无效文件名")?.to_string_lossy());
            rest = t;
        } else if let Some(t) = rest.strip_prefix("{n}") {
            out.push_str(&format!("{:04}", index + 1));
            rest = t;
        } else if let Some(t) = rest.strip_prefix("{ext}") {
            out.push_str(&path.extension().unwrap_or_default().to_string_lossy());
            rest = t;
        } else {
            return Err("无效文件名".into());
        }
    }
    out.push_str(rest);
    files::file_name(&out)?;
    Ok(out)
}

fn publish(
    mut temp: tempfile::NamedTempFile,
    root: &Path,
    name: &str,
    ext: &str,
    stop: &AtomicBool,
) -> Result<PathBuf, String> {
    temp.as_file_mut().sync_all().map_err(|e| e.to_string())?;
    for n in 0..100_000 {
        if stop.load(Ordering::Acquire) {
            return Err("取消".into());
        }
        let file = if n == 0 {
            format!("{name}.{ext}")
        } else {
            format!("{name} ({n}).{ext}")
        };
        files::file_name(&file)?;
        let target = root.join(file);
        match temp.persist_noclobber(&target) {
            Ok(_) => return Ok(target),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => temp = e.file,
            Err(e) => return Err(e.error.to_string()),
        }
    }
    Err("无效文件名".into())
}

struct Output<'a> {
    stop: &'a AtomicBool,
    file: &'a mut fs::File,
    error: Option<io::Error>,
}
unsafe extern "C" fn stopped(ctx: *const c_void) -> u32 {
    (*ctx.cast::<Output>()).stop.load(Ordering::Acquire) as u32
}
unsafe extern "C" fn write_image(ctx: *mut c_void, data: *const u8, len: usize) -> i32 {
    let out = &mut *ctx.cast::<Output>();
    if data.is_null() || len == 0 {
        return 0;
    }
    out.error = out
        .file
        .write_all(std::slice::from_raw_parts(data, len))
        .err();
    i32::from(out.error.is_none())
}

#[derive(Deserialize)]
pub struct Request {
    ticket: u32,
    index: usize,
    settings: Settings,
    template: String,
    destination: Option<PathBuf>,
    assist: bool,
    keep_metadata: bool,
}
#[derive(Serialize)]
pub struct Outcome {
    path: PathBuf,
    fallback: bool,
}

#[tauri::command]
pub async fn export_photo(
    request: Request,
    current: State<'_, Current>,
    store: Shared<'_>,
) -> Result<Outcome, String> {
    let job = current
        .0
        .lock()
        .unwrap()
        .clone()
        .filter(|j| j.ticket == request.ticket)
        .ok_or("取消")?;
    let store = store.inner().clone();
    worker(move || {
        let Request {
            index,
            settings,
            template,
            destination,
            assist,
            keep_metadata,
            ..
        } = request;
        let ext = settings.extension()?;
        let source = job
            .inputs
            .get()
            .and_then(|list| list.get(index))
            .ok_or("未找到文件")?;
        let path = &source.path;
        let verify = || -> Result<(), String> {
            if job.stop.load(Ordering::Acquire) {
                return Err("取消".into());
            }
            if let Some(id) = job.album {
                store.album(id)?;
            }
            if stamp(path)? != source.stamp {
                return Err("准备保存时照片或旁车已改变".into());
            }
            Ok(())
        };
        verify()?;
        let name = stem(&template, path, index)?;
        let native = settings.format == 2 && catalog::heif_type(&catalog::ext(path));
        let data = if keep_metadata && native {
            metadata::export_heif(path)
                .ok_or("无法安全保留 HEIF 元数据，请检查原片或关闭保留选项")?
        } else {
            HeifMetadata::default()
        };
        let root = destination
            .as_deref()
            .unwrap_or(path.parent().ok_or("文件路径无效")?);
        files::directory(root)?;
        let mut temp = tempfile::Builder::new()
            .prefix(".fhv-")
            .tempfile_in(root)
            .map_err(|e| e.to_string())?;
        let input = wide(path);
        let mut image = Image::empty();
        let wanted = source.canon && assist && settings.space != 2;
        let mapped = wanted
            && store
                .engines
                .canon_id()
                .and_then(|id| store.engines.loaded[id as usize - 1].convert)
                .is_some_and(|render| unsafe {
                    render(
                        input.as_ptr(),
                        cancelled,
                        std::ptr::from_ref(&job.stop).cast(),
                        &mut image,
                    ) == 0
                });
        let mut output = Output {
            stop: &job.stop,
            file: temp.as_file_mut(),
            error: None,
        };
        let result = unsafe {
            fhv_convert(
                input.as_ptr(),
                if mapped { &image } else { std::ptr::null() },
                &settings,
                &Packets::from(&data),
                stopped,
                std::ptr::from_mut(&mut output).cast(),
                write_image,
            )
        };
        if let Some(error) = output.error {
            return Err(error.to_string());
        }
        verify()?;
        if result != 0 {
            return Err(format!("所选格式不适用 · 0x{result:08X}"));
        }
        if keep_metadata && !native {
            store.tags.copy(path, temp.as_file_mut(), ext)?;
            verify()?;
        }
        Ok(Outcome {
            path: publish(temp, root, &name, ext, &job.stop)?,
            fallback: wanted && !mapped,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imaging::{Backends, Request as Preview};

    #[test]
    fn template_is_one_windows_name_and_never_overwrites() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let source = root.join("原{n}.HIF");
        assert_eq!(
            stem("{name}_{ext}_{n}", &source, 2).unwrap(),
            "原{n}_HIF_0003"
        );
        for bad in [
            "../{name}",
            "{path}",
            "COM1",
            "{",
            "x}",
            "a:b",
            "",
            ".fhv-tmp",
        ] {
            assert!(stem(bad, &source, 0).is_err());
        }
        fs::write(&source, b"original").unwrap();
        let stop = AtomicBool::new(false);
        let saved = publish(
            tempfile::NamedTempFile::new_in(root).unwrap(),
            root,
            "原{n}",
            "hif",
            &stop,
        )
        .unwrap();
        assert_eq!(saved.file_name().unwrap(), "原{n} (1).hif");
        assert_eq!(fs::read(&source).unwrap(), b"original");
        stop.store(true, Ordering::Release);
        assert!(publish(
            tempfile::NamedTempFile::new_in(root).unwrap(),
            root,
            "cancel",
            "jpg",
            &stop
        )
        .is_err());
        assert!(!root.join("cancel.jpg").exists());
        fs::write(root.join("original.xmp"), b"sidecar").unwrap();
        fs::create_dir(root.join("folder")).unwrap();
        fs::write(root.join("folder/other.bmp"), b"other").unwrap();
        assert_eq!(folder(root).unwrap().len(), 2);
    }

    fn bitmap(path: &Path) {
        let mut b = vec![0u8; 54 + 600 * 32 * 3];
        b[0..2].copy_from_slice(b"BM");
        for (pos, value) in [
            (2, b.len() as u32),
            (10, 54),
            (14, 40),
            (18, 600),
            (22, 32),
            (26, 0x180001),
        ] {
            b[pos..pos + 4].copy_from_slice(&value.to_le_bytes());
        }
        for p in b[54..].as_chunks_mut::<3>().0 {
            p.copy_from_slice(&[32, 90, 164]);
        }
        fs::write(path, b).unwrap();
    }
    fn encode(source: &Path, s: Settings) -> PathBuf {
        let stop = AtomicBool::new(false);
        let root = source.parent().unwrap();
        let mut temp = tempfile::NamedTempFile::new_in(root).unwrap();
        let mut out = Output {
            stop: &stop,
            file: temp.as_file_mut(),
            error: None,
        };
        let hr = unsafe {
            fhv_convert(
                wide(source).as_ptr(),
                std::ptr::null(),
                &s,
                &Packets::from(&HeifMetadata::default()),
                stopped,
                std::ptr::from_mut(&mut out).cast(),
                write_image,
            )
        };
        assert_eq!(hr, 0, "{s:?} 0x{hr:08X}");
        publish(temp, root, "out", s.extension().unwrap(), &stop).unwrap()
    }
    #[test]
    fn metadata_across_jpeg_png_preserves_pixels_and_profile() {
        use metadata::advanced::{packet_region, unchanged, Tags, Tool};
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("原始.bmp");
        bitmap(&src);
        let tool = Tool::default();
        let mut source: Option<PathBuf> = None;
        for format in [0, 1, 0] {
            let settings = Settings {
                format,
                bits: 8,
                chroma: if format == 1 { 0 } else { 420 },
                space: 0,
                quality: 94,
            };
            let path = encode(&src, settings);
            let ext = settings.extension().unwrap();
            let before = fs::read(&path).unwrap();
            if let Some(ref previous) = source {
                let mut file = fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&path)
                    .unwrap();
                tool.copy(previous, &mut file, ext).unwrap();
                let after = fs::read(&path).unwrap();
                unchanged(&before, &after).unwrap();
                assert!(after.windows(9).any(|s| s == b"TestModel"));
                let record = metadata::load(&path, packet_region(&path), false).unwrap();
                assert_eq!(record.title.as_deref(), Some("跨格式"));
            }
            let tags = Tags::from([
                ("XMP-dc:Title".into(), "跨格式".into()),
                ("IFD0:Model".into(), "TestModel".into()),
                ("ExifIFD:ISO".into(), "500".into()),
                ("GPS:GPSLatitude".into(), "30.1234567".into()),
                ("GPS:GPSLatitudeRef".into(), "N".into()),
            ]);
            let data = tool.modify(&before, ext, &tags).unwrap();
            unchanged(&before, &data).unwrap();
            fs::write(&path, &data).unwrap();
            assert!(packet_region(&path).is_some());
            source = Some(path);
        }
    }
    #[test]
    fn wic_exports_reopen_and_signal_depth_sampling_and_icc() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("test.bmp");
        bitmap(&src);
        let engines = Backends::new();
        for (format, bits, chroma, space) in [
            (0, 8, 420, 0),
            (0, 8, 422, 1),
            (0, 8, 444, 0),
            (1, 8, 0, 0),
            (1, 16, 0, 1),
        ] {
            let s = Settings {
                format,
                bits,
                chroma,
                space,
                quality: 94,
            };
            let path = encode(&src, s);
            let bytes = fs::read(&path).unwrap();
            if format == 0 {
                let sof = bytes.windows(2).position(|p| p == [255, 192]).unwrap();
                assert_eq!(
                    bytes[sof + 11],
                    match chroma {
                        420 => 0x22,
                        422 => 0x21,
                        _ => 0x11,
                    }
                );
                assert!(bytes.windows(11).any(|p| p == b"ICC_PROFILE"));
            } else {
                assert_eq!(bytes[24], bits as u8);
                assert!(bytes.windows(4).any(|p| p == b"iCCP"));
            }
            let info = engines.probe(&path, &[]).unwrap();
            assert_eq!((info.width, info.height), (600, 32));
            let round = encode(
                &path,
                Settings {
                    format: 1,
                    bits: 16,
                    chroma: 0,
                    space: 0,
                    quality: 0,
                },
            );
            let pixels = engines
                .decode(&round, &Preview::default(), &[], true)
                .unwrap();
            assert_eq!(&pixels[12..16], &[0; 4]);
            for (v, target) in pixels[16..19].iter().zip([164, 90, 32]) {
                assert!(v.abs_diff(target) <= 4, "{s:?} {:?}", &pixels[16..19]);
            }
        }
    }
    fn hdr_preview(engines: &Backends, file: &Path) -> Vec<u8> {
        let mut r = Preview::default();
        r.hdr = 1;
        let pixels = engines.decode(file, &r, &[], true).unwrap();
        assert_eq!(&pixels[12..16], &[0; 4]);
        pixels
    }

    #[test]
    #[ignore = "requires installed HEVC encoder and HEIF decoder"]
    fn heif_export_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("test.bmp");
        bitmap(&src);
        let engines = Backends::new();
        let caps = unsafe { fhv_heif_caps() };
        println!("HEVC mask {caps:09b}");
        assert_ne!(caps, 0);
        for i in 0..9 {
            if caps & (1 << i) == 0 {
                continue;
            }
            let s = Settings {
                format: 2,
                bits: if i < 3 { 8 } else { 10 },
                chroma: [420, 422, 444][i % 3],
                space: if i >= 6 { 2 } else { 0 },
                quality: 1,
            };
            let file = encode(&src, s);
            let info = engines.probe(&file, &[]).unwrap();
            assert_eq!((info.width, info.height), (600, 32));
            let pixels = hdr_preview(&engines, &file);
            let data = fs::read(&file).unwrap();
            if i == caps.trailing_zeros() as usize {
                let tool = metadata::advanced::Tool::default();
                let tags = metadata::advanced::Tags::from([
                    ("IFD0:Model".into(), "Added camera".into()),
                    ("XMP-dc:Title".into(), "首次写入".into()),
                    ("GPS:GPSLongitude".into(), "122.3".into()),
                    ("GPS:GPSLongitudeRef".into(), "E".into()),
                ]);
                let after = tool.modify(&data, "heic", &tags).unwrap();
                metadata::advanced::unchanged(&data, &after).unwrap();
                let tagged = dir.path().join("带信息.heic");
                fs::write(&tagged, after).unwrap();
                let attr = engines.probe(&tagged, &[]).unwrap();
                assert_eq!(
                    metadata::load(&tagged, attr.xmp, true)
                        .unwrap()
                        .title
                        .as_deref(),
                    Some("首次写入")
                );
                assert_eq!(hdr_preview(&engines, &tagged), pixels);
                let jpeg = encode(
                    &src,
                    Settings {
                        format: 0,
                        bits: 8,
                        chroma: 420,
                        space: 0,
                        quality: 94,
                    },
                );
                let mut previous = tagged;
                for (target, ext) in [(&jpeg, "jpg"), (&file, "heic")] {
                    let mut out = fs::OpenOptions::new()
                        .read(true)
                        .write(true)
                        .open(target)
                        .unwrap();
                    tool.copy(&previous, &mut out, ext).unwrap();
                    drop(out);
                    let attr = engines.probe(target, &[]).unwrap();
                    assert_eq!(
                        metadata::load(target, attr.xmp, true)
                            .unwrap()
                            .title
                            .as_deref(),
                        Some("首次写入")
                    );
                    assert!(fs::read(target)
                        .unwrap()
                        .windows(12)
                        .any(|w| w == b"Added camera"));
                    previous = target.clone();
                }
                assert_eq!(hdr_preview(&engines, &file), pixels);
            }
            let color = data.windows(4).position(|p| p == b"nclx").unwrap() + 4;
            let expected = if i >= 6 {
                [0, 9, 0, 16, 0, 9, 128]
            } else {
                [0, 1, 0, 13, 0, 1, 128]
            };
            assert_eq!(data[color..color + 7], expected);
            assert_eq!(pixels[8], u8::from(i >= 6));
            if i >= 6 {
                let second = encode(&file, s);
                let next = hdr_preview(&engines, &second);
                assert_eq!(next[8], 1);
                for offset in [16, 18, 20] {
                    let channel = |p: &[u8]| u16::from_le_bytes([p[offset], p[offset + 1]]);
                    assert!(
                        channel(&pixels).abs_diff(channel(&next)) <= 128,
                        "PQ roundtrip {:?} vs {:?}",
                        &pixels[16..22],
                        &next[16..22]
                    );
                }
            } else {
                for (v, target) in pixels[16..19].iter().zip([164, 90, 32]) {
                    assert!(v.abs_diff(target) < 10, "{s:?} {:?}", &pixels[16..19]);
                }
            }
        }
    }
}
