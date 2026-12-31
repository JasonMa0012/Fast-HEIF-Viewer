//! 仅在 WIC 无法提供 HEIF 的 IFD 时读取主图的拍摄与定位字段。
//! 不跟随缩略图或厂商私有目录，不解析像素。
use super::{export_heif, Packet};
use std::{collections::BTreeMap, path::Path};

struct Tiff<'a> {
    data: &'a [u8],
    little: bool,
}

impl<'a> Tiff<'a> {
    fn open(item: &'a [u8]) -> Option<Self> {
        let offset = u32::from_be_bytes(item.get(..4)?.try_into().ok()?) as usize;
        let data = item[4..].get(offset..)?;
        let little = match data.get(..4)? {
            b"II\x2a\0" => true,
            b"MM\0\x2a" => false,
            _ => return None,
        };
        Some(Self { data, little })
    }

    fn number(&self, at: usize, size: usize) -> Option<usize> {
        let bytes = self.data.get(at..)?.get(..size)?;
        let add = |n: usize, &b: &u8| (n << 8) | usize::from(b);
        Some(if self.little {
            bytes.iter().rfold(0, add)
        } else {
            bytes.iter().fold(0, add)
        })
    }

    fn field(&self, dir: usize, tag: usize, kind: usize, count: usize) -> Option<usize> {
        let entries = self.number(dir, 2)?;
        if dir < 8 || entries > 4096 || dir + 6 + entries * 12 > self.data.len() {
            return None;
        }
        let mut value = None;
        for i in 0..entries {
            let at = dir + 2 + i * 12;
            if self.number(at, 2)? == tag {
                if value.is_some()
                    || self.number(at + 2, 2)? != kind
                    || self.number(at + 4, 4)? != count
                {
                    return None;
                }
                value = Some(at + 8);
            }
        }
        value
    }

    fn ratios(&self, dir: usize, tag: usize, count: usize) -> Option<String> {
        let at = self.number(self.field(dir, tag, 5, count)?, 4)?;
        let mut values = Vec::new();
        for i in 0..count {
            let a = self.number(at + 8 * i, 4)?;
            let b = self.number(at + 8 * i + 4, 4)?;
            if b == 0 {
                return None;
            }
            values.push((a as f64 / b as f64).to_string());
        }
        Some(values.join(", "))
    }

    fn read(&self, out: &mut BTreeMap<String, String>) -> Option<()> {
        let root = self.number(4, 4)?;
        let child = |tag| self.number(self.field(root, tag, 4, 1)?, 4);
        if let Some(dir) = child(34665) {
            if let Some(date) = self
                .field(dir, 36867, 2, 20)
                .and_then(|p| self.number(p, 4))
                .and_then(|p| self.data.get(p..p + 20))
                .and_then(|s| s.strip_suffix(&[0]))
                .and_then(|s| std::str::from_utf8(s).ok())
            {
                out.insert("EXIF.36867".into(), date.to_owned());
            }
            for tag in [33434, 33437] {
                if let Some(value) = self.ratios(dir, tag, 1) {
                    out.insert(format!("EXIF.{tag}"), value);
                }
            }
            if let Some(iso) = self.field(dir, 34855, 3, 1).and_then(|p| self.number(p, 2)) {
                out.insert("EXIF.34855".into(), iso.to_string());
            }
        }
        let dir = child(34853)?;
        let direction = |tag| {
            let p = self.field(dir, tag, 2, 2)?;
            let [letter, 0] = *self.data.get(p..p + 2)? else {
                return None;
            };
            Some(char::from(letter).to_string())
        };
        let pair = [
            direction(1)?,
            self.ratios(dir, 2, 3)?,
            direction(3)?,
            self.ratios(dir, 4, 3)?,
        ];
        for (i, value) in pair.into_iter().enumerate() {
            out.insert(format!("GPS.{}", i + 1), value);
        }
        Some(())
    }
}

pub fn heif_fields(path: &Path, fields: &mut BTreeMap<String, String>) {
    let Some(items) = export_heif(path) else {
        return;
    };
    if let Some(tiff) = Tiff::open(&items.exif) {
        tiff.read(fields);
    }
    if let Some([lat, lon]) = Packet::parse(&items.xmp)
        .ok()
        .and_then(|p| p.gps(&items.xmp))
    {
        fields.insert("XMP.exif:GPSLatitude".into(), lat);
        fields.insert("XMP.exif:GPSLongitude".into(), lon);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_offsets_truncated_directories_and_zero_denominators_are_ignored() {
        let mut item = vec![0; 50];
        for order in [b"MM\0\x2a", b"II\x2a\0"] {
            item[4..8].copy_from_slice(order);
            item[8..12].fill(255);
            let mut fields = BTreeMap::new();
            for end in 0..=item.len() {
                if let Some(tiff) = Tiff::open(&item[..end]) {
                    tiff.read(&mut fields);
                }
            }
            assert!(fields.is_empty());
        }
        // One little-endian exposure time field pointing just beyond its directory.
        item[12..26].copy_from_slice(&[1, 0, 154, 130, 5, 0, 1, 0, 0, 0, 26, 0, 0, 0]);
        item[30] = 1;
        assert!(Tiff::open(&item).unwrap().ratios(8, 33434, 1).is_none());
        item[34] = 250;
        assert_eq!(
            Tiff::open(&item).unwrap().ratios(8, 33434, 1).as_deref(),
            Some("0.004")
        );
        assert!(Tiff::open(&item[..37])
            .unwrap()
            .ratios(8, 33434, 1)
            .is_none());
        item[..4].fill(255);
        assert!(Tiff::open(&item).is_none());
    }
}
