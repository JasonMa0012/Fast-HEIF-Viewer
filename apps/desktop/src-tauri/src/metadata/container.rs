//! Safe boundary for untrusted XMP spans at save time. Handles *metadata only*.
//! Neither a cached plug-in offset nor a string found in compressed data is
//! sufficient authority to write bytes. Parse and validate the current file.
use std::{collections::BTreeSet, ops::Range};

type Bounds = Range<usize>;
const XML: &[u8] = b"http://ns.adobe.com/xap/1.0/\0";
const C2PA: &[u8] = b"\xd8\xfe\xc3\xd6\x1b\x0e\x48\x3c\x92\x97\x58\x28\x87\x7e\xc4\x81";

pub fn ranges(data: &[u8]) -> Result<Option<Bounds>, String> {
    if data.starts_with(&[0xff, 0xd8]) {
        jpeg(data).ok_or_else(|| "无法安全定位 JPEG 元数据，可能含内容凭据或多个 XMP".into())
    } else if data.get(4..8) == Some(b"ftyp") {
        heif(data)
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

fn heif(data: &[u8]) -> Option<Bounds> {
    let boxes = Reader(data).boxes()?;
    let mut mdats = Vec::new();
    let mut metadata = None;
    for (kind, mut r) in boxes {
        match kind {
            b"meta" => {
                r.version(0)?;
                if metadata.replace(r.boxes()?).is_some() {
                    return None;
                }
            }
            b"mdat" => {
                let offset = r.0.as_ptr() as usize - data.as_ptr() as usize;
                mdats.push(offset..offset + r.0.len());
            }
            b"uuid" if r.0.starts_with(C2PA) => return None,
            b"jumb" | b"moov" => return None,
            _ => {}
        }
    }
    let meta = metadata?;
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
        if it.take(4)? == b"mime" {
            let mut fields = it.0.split(|&b| b == 0);
            fields.next()?;
            if fields.next()? == b"application/rdf+xml"
                && fields.next().is_none_or(|s| s.is_empty())
            {
                packets.insert(id);
            }
        }
    }
    if ids.len() != count || !ids.contains(&main) || packets.contains(&main) {
        return None;
    }
    let mut refs = one(b"iref")?;
    let size = 2 + 2 * refs.version(1)?;
    let mut linked = None;
    for (kind, mut r) in refs.boxes()? {
        if kind != b"cdsc" {
            continue;
        }
        let src = r.num(size)?;
        let n = r.num(2)?;
        if packets.contains(&src) && n == 1 && r.num(size)? == main && linked.replace(src).is_some()
        {
            return None;
        }
    }
    let target = linked?;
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
    let mut result = None;
    for _ in 0..count {
        let id = loc.num(size)?;
        let method = if version == 0 { 0 } else { loc.num(2)? };
        if !ids.remove(&id) || method > 1 || loc.num(2)? != 0 {
            return None;
        }
        let origin = loc.num(base)?;
        let n = loc.num(2)?;
        if n == 0 || n > 256 || (id == target && (n != 1 || method != 0)) {
            return None;
        }
        for _ in 0..n {
            loc.num(idx)?;
            let from = origin.checked_add(loc.num(off)?)?;
            let to = from.checked_add(loc.num(len)?)?;
            if method == 1 {
                continue;
            }
            if from >= to || to > data.len() {
                return None;
            }
            if id == target {
                result = Some(from..to);
            }
            regions.push(from..to);
        }
    }
    let x = result?;
    if !mdats.iter().any(|m| m.start <= x.start && x.end <= m.end) || !loc.0.is_empty() {
        return None;
    }
    if regions
        .iter()
        .filter(|r| r.start < x.end && r.end > x.start)
        .count()
        != 1
    {
        return None;
    }
    Some(x)
}
