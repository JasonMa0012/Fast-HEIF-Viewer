//! 只在用户打开编辑器或明确导出时启动。工具只能在私有暂存目录内改写副本。
use super::*;
use crate::{catalog, worker, Shared};
use std::{
    collections::BTreeMap,
    fs,
    io::{Cursor, Write},
    os::windows::process::CommandExt,
    process::{Command, Stdio},
    sync::{LazyLock, Mutex},
};
use tempfile::TempDir;

pub type Tags = BTreeMap<String, String>;
static NAMES: LazyLock<Tags> = LazyLock::new(|| {
    serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/tags.json"))).unwrap()
});

#[tauri::command]
pub fn tag_names() -> &'static Tags {
    &NAMES
}

#[derive(Default)]
pub struct Tool(Mutex<Option<TempDir>>);

fn unpack() -> std::io::Result<TempDir> {
    let dir = tempfile::Builder::new().prefix("fhv-metadata-").tempdir()?;
    let bytes = include_bytes!(concat!(env!("OUT_DIR"), "/metadata.deflate"));
    let mut decoder = flate2::read::DeflateDecoder::new(&bytes[..]);
    let mut header = [0; 8];
    while decoder.read(&mut header[..1])? != 0 {
        decoder.read_exact(&mut header[1..])?;
        let mut name = vec![0; u32::from_le_bytes(header[..4].try_into().unwrap()) as usize];
        decoder.read_exact(&mut name)?;
        let p = dir.path().join(std::str::from_utf8(&name).unwrap());
        fs::create_dir_all(p.parent().unwrap())?;
        let size = u32::from_le_bytes(header[4..].try_into().unwrap()) as u64;
        let mut f = File::create(p)?;
        if std::io::copy(&mut decoder.by_ref().take(size), &mut f)? != size {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
    }
    Ok(dir)
}

fn filename(path: &Path) -> Result<String, String> {
    let name = path.to_str().ok_or("文件路径无效")?;
    if !path.is_absolute() || name.contains(['\r', '\n', '\0']) {
        return Err("文件路径无效".into());
    }
    Ok(name.to_owned())
}

fn read_args() -> Vec<String> {
    [
        "-q",
        "-n",
        "-j",
        "-G1",
        "-api",
        "StructFormat=JSONQ",
        "-EXIF:all",
        "-IPTC:all",
        "-XMP:all",
    ]
    .map(String::from)
    .into()
}
fn parse(data: &[u8]) -> Result<Vec<Tags>, String> {
    let rows: Vec<BTreeMap<String, serde_json::Value>> =
        serde_json::from_slice(data).map_err(|e| e.to_string())?;
    Ok(rows
        .into_iter()
        .map(|row| {
            row.into_iter()
                .filter(|(k, _)| NAMES.contains_key(k))
                .filter_map(|(k, v)| {
                    let text = match v {
                        serde_json::Value::String(s) => s,
                        serde_json::Value::Array(a) => a
                            .iter()
                            .filter_map(|v| v.as_str())
                            .collect::<Vec<_>>()
                            .join("\n"),
                        _ => v.to_string(),
                    };
                    (!text.starts_with("(Binary data") && text.len() <= 65536).then_some((k, text))
                })
                .collect()
        })
        .collect())
}

impl Tool {
    pub fn close(&self) {
        if let Ok(mut runtime) = self.0.lock() {
            runtime.take();
        }
    }
    fn run(&self, args: Vec<String>) -> Result<Vec<u8>, String> {
        let mut guard = self.0.lock().unwrap();
        if guard.is_none() {
            *guard = Some(unpack().map_err(io)?)
        }
        let root = guard.as_ref().unwrap().path();
        let mut child = Command::new(root.join("exiftool.exe"))
            .current_dir(root)
            .creation_flags(0x08000000)
            .env_remove("PERL5OPT")
            .env_remove("PERL5LIB")
            .env("LC_ALL", "C")
            .args([
                "-config",
                "",
                "-charset",
                "filename=UTF8",
                "-api",
                "WindowsWideFile=1",
                "-@",
                "-",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(io)?;
        let input = args.join("\n") + "\n";
        let sent = child.stdin.take().unwrap().write_all(input.as_bytes());
        let out = child.wait_with_output().map_err(io)?;
        sent.map_err(io)?;
        let errors = String::from_utf8_lossy(&out.stderr);
        if !out.status.success() || errors.lines().any(|line| line.starts_with("Error")) {
            return Err(format!(
                "ExifTool · {}",
                errors.trim().chars().take(500).collect::<String>()
            ));
        }
        Ok(out.stdout)
    }

    pub fn copy(&self, source: &Path, output: &mut File, ext: &str) -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(io)?;
        let target = dir.path().join(format!("export.{ext}"));
        output.rewind().map_err(io)?;
        std::io::copy(output, &mut File::create(&target).map_err(io)?).map_err(io)?;
        // 复制描述性信息，避免把原片方向、尺寸、缩略图或颜色配置带回已经旋转和映射的图像。
        let mut args = vec![
            "-overwrite_original".into(),
            "-tagsFromFile".into(),
            filename(source)?,
        ];
        args.extend(
            [
                "-EXIF:all",
                "-MakerNotes",
                "-XMP:all",
                "--IFD1:all",
                "--PreviewImage",
                "--ThumbnailImage",
                "--Orientation",
                "--ImageWidth",
                "--ImageHeight",
                "--ExifImageWidth",
                "--ExifImageHeight",
                "--ColorSpace",
                "--InteropIFD:all",
                "--ICC_Profile:all",
                "--XMP-tiff:PhotometricInterpretation",
                "--XMP-tiff:BitsPerSample",
                "--XMP-hdrgm:all",
                "--XMP-crs:all",
            ]
            .map(String::from),
        );
        if ext == "jpg" {
            args.push("-IPTC:all".into())
        }
        args.push(filename(&target)?);
        self.run(args)?;
        let mut edited = File::open(&target).map_err(io)?;
        output.rewind().map_err(io)?;
        output.set_len(0).map_err(io)?;
        std::io::copy(&mut edited, output).map_err(io)?;
        Ok(())
    }

    pub(crate) fn modify(&self, bytes: &[u8], ext: &str, tags: &Tags) -> Result<Vec<u8>, String> {
        if tags.is_empty()
            || tags.len() > NAMES.len()
            || tags.values().map(|v| v.len()).sum::<usize>() > MAX_XMP as usize
        {
            return Err("请求过大".into());
        }
        let dir = tempfile::tempdir().map_err(io)?;
        let work = dir.path().join(format!("photo.{ext}"));
        fs::write(&work, bytes).map_err(io)?;
        let mut args = vec![
            "-q".into(),
            "-overwrite_original".into(),
            "-n".into(),
            "-sep".into(),
            "\u{1f}".into(),
        ];
        for (i, (key, value)) in tags.iter().enumerate() {
            let kind = NAMES.get(key).ok_or_else(|| format!("ExifTool · {key}"))?;
            if ext == "xmp" && !key.starts_with("XMP-")
                || value.len() > 65536
                || value.contains(['\0', '\u{1f}'])
            {
                return Err(format!("ExifTool · {key}"));
            }
            // dc:title 等多语言字段只改默认语言，保留其他本地化版本。
            let key = if kind == "lang-alt" {
                format!("{key}-x-default")
            } else {
                key.clone()
            };
            if value.is_empty() {
                args.push(format!("-{key}="));
                continue;
            }
            // 值经独立数据文件传递，换行、引号等始终是数据。
            let file = dir.path().join(format!("{i}.txt"));
            let content = if kind == "list" {
                value.lines().collect::<Vec<_>>().join("\u{1f}")
            } else {
                value.clone()
            };
            fs::write(&file, content).map_err(io)?;
            args.push(format!("-{key}<={}", filename(&file)?));
        }
        args.extend([
            filename(&work)?,
            "-execute".into(),
            "-charset".into(),
            "filename=UTF8".into(),
        ]);
        args.extend(read_args());
        args.push(filename(&work)?);
        let check = parse(&self.run(args)?)?
            .pop()
            .ok_or("无法读取原元数据，未写入")?;
        for (key, want) in tags {
            let got = check.get(key).map(String::as_str).unwrap_or_default();
            if !equivalent(got, want) {
                return Err(format!("ExifTool · {key}"));
            }
        }
        stage::contents(&mut File::open(work).map_err(io)?)
    }
}

fn equivalent(got: &str, want: &str) -> bool {
    if got.replace("\r\n", "\n") == want.replace("\r\n", "\n") {
        return true;
    }
    let number = |s: &str| -> Option<f64> {
        if let Some((a, b)) = s.split_once('/') {
            Some(a.parse::<f64>().ok()? / b.parse::<f64>().ok()?)
        } else {
            s.parse().ok()
        }
    };
    matches!((number(got),number(want)),(Some(a),Some(b)) if a.is_finite() && b.is_finite() && (a-b).abs()<=1e-7*a.abs().max(1.0))
}

#[tauri::command]
pub async fn tag_values(
    album: u64,
    ids: Vec<usize>,
    mode: WriteMode,
    gps: bool,
    store: Shared<'_>,
) -> Result<Vec<Tags>, String> {
    if ids.is_empty() || ids.len() > 48 {
        return Err("请求过大".into());
    }
    let store = store.inner().clone();
    worker(move || {
        let a = store.album(album)?;
        let mut args = if gps {
            [
                "-q",
                "-n",
                "-j",
                "-G1",
                "-api",
                "StructFormat=JSONQ",
                "-DateTimeOriginal",
                "-SubSecTimeOriginal",
                "-OffsetTimeOriginal",
                "-CreateDate",
                "-OffsetTimeDigitized",
                "-SubSecTimeDigitized",
            ]
            .map(String::from)
            .into()
        } else {
            read_args()
        };
        let mut indices = vec![];
        let mut rows = vec![Tags::new(); ids.len()];
        for (i, id) in ids.into_iter().enumerate() {
            let p = a.entry(id)?;
            if !p.image {
                return Err("请先选择照片".into());
            }
            if gps || mode == WriteMode::Original {
                args.push(filename(&p.path)?);
                indices.push(i)
            }
            if mode == WriteMode::Sidecar {
                if let Some(side) = associated_sidecar(&p.path)? {
                    args.push(filename(&side)?);
                    indices.push(i);
                }
            }
        }
        if !indices.is_empty() {
            let values = parse(&store.tags.run(args)?)?;
            if values.len() != indices.len() {
                return Err("无法读取原元数据，未写入".into());
            }
            for (i, tags) in indices.into_iter().zip(values) {
                // 旁车显式改写的拍摄时间优先于原片的同一字段。
                if gps
                    && mode == WriteMode::Sidecar
                    && tags.contains_key("XMP-exif:DateTimeOriginal")
                    && !tags.contains_key("ExifIFD:DateTimeOriginal")
                {
                    rows[i].remove("ExifIFD:DateTimeOriginal");
                }
                rows[i].extend(tags)
            }
        }
        Ok(rows)
    })
    .await
}

// 仅定位包，JPEG 扫描头与 PNG 数据块均有边界，不为浏览加载整张照片。
pub fn packet_region(path: &Path) -> Region {
    let mut f = BufReader::new(open(path, false).ok()?);
    let mut header = [0u8; 8];
    f.read_exact(&mut header).ok()?;
    let png = header == *b"\x89PNG\r\n\x1a\n";
    let prefix: &[u8] = if png {
        b"XML:com.adobe.xmp\0\0\0\0\0"
    } else {
        if !header.starts_with(&[255, 216]) {
            return None;
        }
        f.seek(SeekFrom::Start(2)).ok()?;
        b"http://ns.adobe.com/xap/1.0/\0"
    };
    let mut result = None;
    for _ in 0..4096 {
        let (size, match_kind, skip) = if png {
            f.read_exact(&mut header).ok()?;
            let kind = &header[4..];
            if kind == b"IEND" {
                return result;
            }
            (
                u32::from_be_bytes(header[..4].try_into().ok()?) as u64,
                kind == b"iTXt",
                4,
            )
        } else {
            f.read_exact(&mut header[..4]).ok()?;
            if header[0] != 255 || header[1] == 0xeb {
                return None;
            }
            if header[1] == 0xda {
                return result;
            }
            (
                u16::from_be_bytes([header[2], header[3]]).checked_sub(2)? as u64,
                header[1] == 0xe1,
                0,
            )
        };
        let mut left = size + skip;
        if match_kind && size > prefix.len() as u64 && size <= MAX_XMP {
            let mut test = [0; 32];
            f.read_exact(&mut test[..prefix.len()]).ok()?;
            left -= prefix.len() as u64;
            if &test[..prefix.len()] == prefix {
                if result.is_some() {
                    return None;
                }
                result = Some((f.stream_position().ok()?, left - skip));
            }
        }
        f.seek_relative(left as i64).ok()?;
    }
    None
}

fn pixels(data: &[u8]) -> Option<Vec<&[u8]>> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        let mut rest = &data[8..];
        let mut blocks = Vec::new();
        while !rest.is_empty() {
            let n = u32::from_be_bytes(rest.get(..4)?.try_into().ok()?) as usize;
            let (block, next) = rest.split_at_checked(n + 12)?;
            match &block[4..8] {
                b"caBX" => return None,
                b"iTXt" | b"eXIf" | b"tEXt" | b"zTXt" => (),
                _ => blocks.push(block),
            }
            rest = next;
        }
        return Some(blocks);
    }
    let items = container::heif(Cursor::new(data))?;
    Some(items.pixels.into_iter().map(|r| &data[r]).collect())
}
pub(crate) fn unchanged(before: &[u8], after: &[u8]) -> Result<(), String> {
    if before.starts_with(&[255, 216]) {
        container::ranges(before)?;
        container::ranges(after)?;
        return stage::validate_native(before, after);
    }
    if !matches!((pixels(before),pixels(after)),(Some(a),Some(b)) if !a.is_empty() && a==b) {
        return Err("无法安全写入源文件的此项元数据，请切换到写入同名 XMP".into());
    }
    Ok(())
}

pub struct Backup {
    original: File,
    written: [u8; 32],
}
pub enum Operation<'a> {
    Set(Tags),
    Undo(&'a Backup),
}

impl Tool {
    pub fn apply(
        &self,
        p: &catalog::Photo,
        xmp: Region,
        expected: &Record,
        mode: WriteMode,
        operation: Operation<'_>,
        probe: impl FnOnce() -> Result<Region, String>,
    ) -> Result<(Record, Option<Backup>), String> {
        let path = &p.path;
        let source = mode == WriteMode::Original;
        if source && !native_rating(path) && catalog::ext(path) != "png" {
            return Err("无法安全写入源文件的此项元数据，请切换到写入同名 XMP".into());
        }
        let mut state = snapshot(path, xmp, p.unique, Some(mode), true)?;
        if state.record != *expected {
            return Err("照片或旁车已在外部修改，请刷新后重试".into());
        }
        let (target, old, handle) = if source {
            (
                path.clone(),
                stage::contents(&mut state.original)?,
                Some(&state.original),
            )
        } else if let Some(s) = &state.sidecar {
            (s.path.clone(), s.xmp.data.clone(), Some(&s.file))
        } else {
            let (target, bytes) = empty_sidecar(path, p.unique)?;
            (target, bytes, None)
        };
        let (bytes, backup) = match operation {
            Operation::Set(tags) => {
                let bytes = self.modify(&old, &catalog::ext(&target), &tags)?;
                if source {
                    unchanged(&old, &bytes)?
                }
                let mut original = tempfile::tempfile().map_err(io)?;
                original.write_all(&old).map_err(io)?;
                let written = Sha256::digest(&bytes).into();
                (bytes, Some(Backup { original, written }))
            }
            Operation::Undo(saved) => {
                if saved.written != <[u8; 32]>::from(Sha256::digest(&old)) {
                    return Err("照片或旁车已在外部修改，请刷新后重试".into());
                }
                (
                    stage::contents(&mut saved.original.try_clone().map_err(io)?)?,
                    None,
                )
            }
        };
        drop(old);
        if !source {
            if bytes.len() as u64 > MAX_XMP {
                return Err("修改后旁车超过 4 MiB".into());
            }
            Packet::parse(&bytes)?;
        }
        let change = match handle {
            Some(f) => stage::Change::bytes(&target, f, &bytes)?,
            None => stage::Change::create(&target, bytes)?,
        };
        let (image, side) = if source {
            (Some(change), None)
        } else {
            (None, Some(change))
        };
        let record = stage::commit(image, side, || {
            let current = snapshot(
                path,
                if source { probe()? } else { xmp },
                p.unique,
                None,
                true,
            )?;
            if !source && current.sidecar.is_none_or(|s| s.path != target) {
                return Err("准备保存时照片或旁车已改变".into());
            }
            Ok(current.record)
        })?;
        Ok((record, backup))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sidecar_text_list_and_signed_gps() {
        let tool = Tool::default();
        let d = tempfile::tempdir().unwrap();
        let (_, empty) = empty_sidecar(&d.path().join("frame.jpg"), true).unwrap();
        let tags = Tags::from([
            ("XMP-dc:Title".into(), "测试 & <title>".into()),
            (
                "XMP-dc:Description".into(),
                "Line one\n-overwrite_original".into(),
            ),
            ("XMP-dc:Subject".into(), "晴天\n旅行".into()),
            ("XMP-exif:GPSLatitude".into(), "-21.1234567".into()),
            ("XMP-exif:GPSLongitude".into(), "101.1234567".into()),
            ("XMP-exif:GPSAltitudeRef".into(), "1".into()),
            ("XMP-exif:GPSAltitude".into(), "3.4".into()),
        ]);
        let bytes = tool.modify(&empty, "xmp", &tags).unwrap();
        let packet = Packet::parse(&bytes).unwrap();
        assert_eq!(packet.fields().title.as_deref(), Some("测试 & <title>"));
        assert_eq!(packet.extension.as_deref(), Some("jpg"));
        for bad in [
            "File:FileName",
            "XMP-dc:Title\n-execute",
            "IFD0:Model",
            "XMP:All",
        ] {
            assert!(tool
                .modify(&bytes, "xmp", &Tags::from([(bad.into(), "test".into())]))
                .is_err());
        }
    }
    #[test]
    #[ignore = "FHV_TEST_HIF synthetic grid"]
    fn gps_and_camera_on_grid() {
        let before = fs::read(std::env::var_os("FHV_TEST_HIF").unwrap()).unwrap();
        let tool = Tool::default();
        let after = tool
            .modify(
                &before,
                "hif",
                &Tags::from([
                    ("IFD0:Model".into(), "Test model".into()),
                    ("ExifIFD:ISO".into(), "800".into()),
                    ("XMP-dc:Title".into(), "标题".into()),
                    ("GPS:GPSLatitude".into(), "21.1234567".into()),
                    ("GPS:GPSLatitudeRef".into(), "S".into()),
                    ("GPS:GPSLongitude".into(), "101.1234567".into()),
                    ("GPS:GPSLongitudeRef".into(), "W".into()),
                    ("XMP-exif:GPSLatitude".into(), "-21.1234567".into()),
                    ("XMP-exif:GPSLongitude".into(), "-101.1234567".into()),
                ]),
            )
            .unwrap();
        unchanged(&before, &after).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let sample = dir.path().join("gps.hif");
        fs::write(&sample, &after).unwrap();
        let mut fields = Tags::new();
        super::super::exif::heif_fields(&sample, &mut fields);
        assert_eq!(fields["GPS.1"], "S");
        assert_eq!(fields["GPS.3"], "W");
        assert!(fields["GPS.2"].starts_with("21, 7, "));
        assert!(fields["GPS.4"].starts_with("101, 7, "));
        assert!(fields["XMP.exif:GPSLatitude"].ends_with('S'));
        assert!(fields["XMP.exif:GPSLongitude"].ends_with('W'));
        assert_eq!(fields["EXIF.33434"], "0.004");
        assert_eq!(fields["EXIF.33437"], "2.8");
        assert_eq!(fields["EXIF.34855"], "800");
        assert!(fields["EXIF.36867"].starts_with("2024:01:02"));
    }
}
