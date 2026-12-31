//! Safe boundary for untrusted XMP spans at save time. Handles *metadata only*.
//! Neither a cached plug-in offset nor a string found in compressed data is
//! sufficient authority to write bytes. Parse and validate the current file.
use std::{
    collections::BTreeSet,
    io::{Cursor, Read, Seek, SeekFrom},
    ops::Range,
};

type Bounds = Range<usize>;
const XML: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
const C2PA: &[u8] = b"\xd8\xfe\xc3\xd6\x1b\x0e\x48\x3c\x92\x97\x58\x28\x87\x7e\xc4\x81";

pub fn ranges(data: &[u8]) -> Result<Option<Bounds>, String> {
    if data.starts_with(&[0xff, 0xd8]) {
        jpeg(data).ok_or_else(|| "无法安全定位 JPEG 元数据，可能含内容凭据或多个 XMP".into())
    } else if data.get(4..8) == Some(b"ftyp") {
        heif(Cursor::new(data))
            .and_then(|items| items.xmp)
            .map(Some)
            .ok_or_else(|| "HEIF 原图没有可安全写入的独立 XMP，或文件受到保护".into())
    } else {
        Err("此格式暂不支持无损写星".into())
    }
}

fn jpeg(data: &[u8]) -> Option<Option<Bounds>> {
    let mut at = 2;
    let mut region = None;
    while data.get(at) == Some(&0xff) {
        let id = *data.get(at + 1)?;
        if id == 0xda {
            return Some(region);
        }
        // Avoid rewriting signed content and invalidating extended XMP references.
        if id == 0xeb {
            return None;
        }
        let len = u16::from_be_bytes(data.get(at + 2..at + 4)?.try_into().ok()?) as usize;
        let end = at + 2 + len;
        let info = data.get(at + 4..end)?;
        if id == 0xe1 && info.starts_with(XML) && region.replace(at + 4 + XML.len()..end).is_some()
        {
            return None;
        }
        at = end;
    }
    None
}

#[derive(Clone, Copy)]
struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let (head, tail) = self.0.split_at_checked(n)?;
        self.0 = tail;
        Some(head)
    }
    fn num(&mut self, n: usize) -> Option<usize> {
        if n > 8 {
            return None;
        }
        Some(
            self.take(n)?
                .iter()
                .fold(0usize, |v, &b| v << 8 | b as usize),
        )
    }
    fn boxes(&mut self) -> Option<Vec<(&'a [u8], Self)>> {
        let mut out = Vec::new();
        while !self.0.is_empty() {
            if out.len() >= 4096 {
                return None;
            }
            let size = self.num(4)?;
            let kind = self.take(4)?;
            let len = match size {
                0 => self.0.len(),
                1 => self.num(8)?.checked_sub(16)?,
                n => n.checked_sub(8)?,
            };
            out.push((kind, Self(self.take(len)?)));
        }
        Some(out)
    }
    fn version(&mut self, max: usize) -> Option<usize> {
        let v = self.num(1)?;
        (v <= max && self.num(3)? == 0).then_some(v)
    }
}

#[derive(Default)]
pub(super) struct Heif {
    pub pixels: Vec<Bounds>,
    pub exif: Option<Bounds>,
    pub xmp: Option<Bounds>,
}

// Indexing and export only need the item directory. Skip compressed image
// data, including when the meta box follows mdat. Reuse this parser on the
// entire staged copy for the independent pre-write XMP check.
pub(super) fn heif(mut file: impl Read + Seek) -> Option<Heif> {
    let length = file.seek(SeekFrom::End(0)).ok()? as usize;
    let mut pos = 0;
    let mut mdats = Vec::new();
    let mut metadata = None;
    for _ in 0..4096 {
        if pos == length {
            break;
        }
        file.seek(SeekFrom::Start(pos as u64)).ok()?;
        let mut header = [0; 8];
        file.read_exact(&mut header).ok()?;
        let kind = &header[4..];
        if pos == 0 && kind != b"ftyp" {
            return None;
        }
        let (size, prefix) = match Reader(&header).num(4)? {
            0 => (length - pos, 8),
            1 => {
                let mut wide = [0; 8];
                file.read_exact(&mut wide).ok()?;
                (Reader(&wide).num(8)?, 16)
            }
            n => (n, 8),
        };
        if size < prefix || size > length - pos {
            return None;
        }
        let body = pos + prefix..pos + size;
        pos += size;
        match kind {
            b"meta" => {
                if metadata.is_some() || body.len() > 4 * 1024 * 1024 {
                    return None;
                }
                let mut data = vec![0; body.len()];
                file.read_exact(&mut data).ok()?;
                metadata = Some(data);
            }
            b"mdat" => mdats.push(body),
            b"uuid" if body.len() >= C2PA.len() => {
                let mut uuid = [0; 16];
                file.read_exact(&mut uuid).ok()?;
                if uuid == C2PA {
                    return None;
                }
            }
            b"jumb" | b"moov" => return None,
            _ => {}
        }
    }
    if pos != length {
        return None;
    }
    let mut directory = Reader(metadata.as_deref()?);
    directory.version(0)?;
    let meta = directory.boxes()?;
    let one = |id: &[u8]| {
        let mut found = meta.iter().filter(|(key, _)| *key == id);
        let value = found.next()?.1;
        found.next().is_none().then_some(value)
    };
    let mut pitm = one(b"pitm")?;
    let n = pitm.version(1)?;
    let main = pitm.num(2 + 2 * n)?;
    let mut info = one(b"iinf")?;
    let n = info.version(1)?;
    let count = info.num(2 + 2 * n)?;
    let mut packets = BTreeSet::new();
    let mut exifs = BTreeSet::new();
    let mut ids = BTreeSet::new();
    for (kind, mut it) in info.boxes()? {
        let ver = it.num(1)?;
        it.take(3)?;
        if kind != b"infe" || !matches!(ver, 2 | 3) {
            return None;
        }
        let id = it.num(if ver == 2 { 2 } else { 4 })?;
        if id == 0 || !ids.insert(id) || it.num(2)? != 0 {
            return None;
        }
        let item_type = it.take(4)?;
        if item_type == b"Exif" {
            exifs.insert(id);
        } else if item_type == b"mime" {
            let mut fields = it.0.split(|&b| b == 0);
            fields.next()?;
            if fields.next()? == b"application/rdf+xml"
                && fields.next().is_none_or(|s| s.is_empty())
            {
                packets.insert(id);
            }
        }
    }
    if ids.len() != count
        || !ids.contains(&main)
        || packets.contains(&main)
        || exifs.contains(&main)
    {
        return None;
    }
    let mut xmp = None;
    let mut exif = None;
    // 空白 HEIF 也要核验图像区段，以便安全地首次添加元数据。
    if !packets.is_empty() || !exifs.is_empty() {
        let mut refs = one(b"iref")?;
        let size = 2 + 2 * refs.version(1)?;
        for (kind, mut r) in refs.boxes()? {
            if kind != b"cdsc" {
                continue;
            }
            let src = r.num(size)?;
            let n = r.num(2)?;
            if n == 1 && r.num(size)? == main {
                if packets.contains(&src) && xmp.replace(src).is_some() {
                    return None;
                }
                if exifs.contains(&src) && exif.replace(src).is_some() {
                    return None;
                }
            }
        }
    }
    let mut loc = one(b"iloc")?;
    let version = loc.version(2)?;
    let size = if version == 2 { 4 } else { 2 };
    let widths = loc.num(2)?;
    let (off, len, base, idx) = (
        widths >> 12,
        (widths >> 8) & 15,
        (widths >> 4) & 15,
        widths & 15,
    );
    if loc.num(size)? != count || (version == 0 && idx != 0) {
        return None;
    }
    let mut regions = Vec::new();
    let mut result = Heif::default();
    for _ in 0..count {
        let id = loc.num(size)?;
        let method = if version == 0 { 0 } else { loc.num(2)? };
        if !ids.remove(&id) || method > 1 || loc.num(2)? != 0 {
            return None;
        }
        let origin = loc.num(base)?;
        let n = loc.num(2)?;
        let target = Some(id) == xmp || Some(id) == exif;
        if n == 0 || n > 256 || (target && (n != 1 || method != 0)) {
            return None;
        }
        for _ in 0..n {
            loc.num(idx)?;
            let from = origin.checked_add(loc.num(off)?)?;
            let to = from.checked_add(loc.num(len)?)?;
            if method == 1 {
                continue;
            }
            if from >= to || to > length {
                return None;
            }
            if Some(id) == xmp {
                result.xmp = Some(from..to);
            } else if Some(id) == exif {
                result.exif = Some(from..to);
            }
            if !target {
                result.pixels.push(from..to);
            }
            regions.push(from..to);
        }
    }
    if !loc.0.is_empty() {
        return None;
    }
    for x in result.xmp.iter().chain(&result.exif) {
        if !mdats.iter().any(|m| m.start <= x.start && x.end <= m.end)
            || regions
                .iter()
                .filter(|r| r.start < x.end && r.end > x.start)
                .count()
                != 1
        {
            return None;
        }
    }
    Some(result)
}
