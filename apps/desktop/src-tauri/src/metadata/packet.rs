//! Locate individual RDF properties. Edits splice just their bytes, not a serialization
//! of the entire XMP packet (which would discard fields from other applications).
use super::Changes;
use quick_xml::{
    escape::{escape, unescape},
    events::Event,
    name::{PrefixDeclaration, ResolveResult},
    reader::NsReader,
};
use serde::{Deserialize, Serialize};
use std::ops::Range;

const RDF: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const XMP: &str = "http://ns.adobe.com/xap/1.0/";
const PS: &str = "http://ns.adobe.com/photoshop/1.0/";
const DC: &str = "http://purl.org/dc/elements/1.1/";
const EXIF: &str = "http://ns.adobe.com/exif/1.0/";
const FHV: &str = "urn:fastheifviewer:1.0/";
const BIND_XMP: &str = " xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\"";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum RatingState {
    Rated(u8),
    Rejected,
    Missing { bound: bool },
}

#[derive(Clone, Copy)]
enum Key {
    Rating,
    Label,
    Title,
    Description,
    Transform,
    Extension,
    Gps(usize),
    Other,
}
fn key(namespace: ResolveResult<'_>, local: &str) -> Key {
    match namespace {
        ResolveResult::Bound(ns) if ns.as_ref() == XMP && local == "Rating" => Key::Rating,
        ResolveResult::Bound(ns) if ns.as_ref() == XMP && local == "Label" => Key::Label,
        ResolveResult::Bound(ns) if ns.as_ref() == EXIF && local == "GPSLatitude" => Key::Gps(0),
        ResolveResult::Bound(ns) if ns.as_ref() == EXIF && local == "GPSLongitude" => Key::Gps(1),
        ResolveResult::Bound(ns) if ns.as_ref() == DC && local == "title" => Key::Title,
        ResolveResult::Bound(ns) if ns.as_ref() == DC && local == "description" => Key::Description,
        ResolveResult::Bound(ns) if ns.as_ref() == FHV && local == "Transform" => Key::Transform,
        ResolveResult::Bound(ns) if ns.as_ref() == PS && local == "SidecarForExtension" => {
            Key::Extension
        }
        _ => Key::Other,
    }
}

#[derive(Default)]
pub(super) struct Packet {
    pub rating: Option<u8>,
    rejected: bool,
    pub label: Option<String>,
    title: Option<String>,
    description: Option<String>,
    transform: Option<u8>,
    pub extension: Option<String>,
    gps: [Option<Range<usize>>; 2],
    rating_range: Option<Range<usize>>,
    label_range: Option<Range<usize>>,
    title_range: Option<Range<usize>>,
    description_range: Option<Range<usize>>,
    transform_range: Option<Range<usize>>,
    rdf_end: Option<usize>,
    insert: Option<usize>,
    prefix: Option<String>,
    writable: bool,
    pub other_rating: bool,
    pad_end: Option<usize>,
}

fn scalar(s: &str) -> Result<String, String> {
    unescape(s)
        .map(|v| v.trim().to_string())
        .map_err(|e| e.to_string())
}

/// Consume one dc:title or dc:description element. A missing default
/// translation or non-text content is read-only; replacing the entire
/// element would silently discard localized or structured metadata.
fn localized_text(
    reader: &mut NsReader<&[u8]>,
    bom: usize,
) -> Result<Option<Range<usize>>, String> {
    let begin = bom + reader.buffer_position() as usize;
    let mut depth = 0;
    let mut alt = false;
    let mut supported = true;
    let mut from = None;
    let mut found = None;
    loop {
        let start = bom + reader.buffer_position() as usize;
        let event = reader.read_event().map_err(|e| e.to_string())?;
        match event {
            Event::Start(ref tag) => {
                let (ns, local) = reader.resolver().resolve_element(tag.name());
                let rdf = matches!(ns, ResolveResult::Bound(n) if n.as_ref() == RDF);
                match (depth, local.as_ref()) {
                    (0, "Alt") if rdf && !alt => alt = true,
                    (1, "li") if rdf && alt => {
                        for a in tag.attributes() {
                            let a = a.map_err(|e| e.to_string())?;
                            if a.key.as_ref() == "xml:lang"
                                && a.value.as_ref().eq_ignore_ascii_case("x-default")
                            {
                                if found.is_some() {
                                    supported = false;
                                }
                                from = Some(bom + reader.buffer_position() as usize);
                            }
                        }
                    }
                    _ => supported = false,
                }
                depth += 1;
                if depth > 128 {
                    return Err("XMP 嵌套过深".into());
                }
            }
            Event::End(_) if depth == 0 => {
                return Ok(if !supported {
                    None
                } else if alt {
                    found
                } else {
                    Some(begin..start)
                });
            }
            Event::End(_) => {
                if depth == 2 {
                    if let Some(at) = from.take() {
                        found = Some(at..start);
                    }
                }
                depth -= 1;
            }
            Event::Text(_) | Event::GeneralRef(_) => {}
            Event::DocType(_) | Event::Eof => return Err("XMP 标题或说明不是有效 XML".into()),
            _ => supported = false,
        }
    }
}

fn xml_text(v: &str) -> String {
    escape(v)
        .replace('\r', "&#xD;")
        .replace('\n', "&#xA;")
        .replace('\t', "&#x9;")
}

/// Each added property has a self-contained namespace scope. This neither
/// changes existing prefix bindings nor needs to expand a self-closing tag.
fn property(k: Key, value: &str) -> String {
    let start = format!(r#"<rdf:Description xmlns:rdf="{RDF}" rdf:about="""#);
    match k {
        Key::Label => format!(r#"{start} xmlns:xmp="{XMP}" xmp:Label="{value}"/>"#),
        Key::Transform => format!(r#"{start} xmlns:fhv="{FHV}" fhv:Transform="{value}"/>"#),
        Key::Title | Key::Description => {
            let name = if matches!(k, Key::Title) {
                "title"
            } else {
                "description"
            };
            format!(
                r#"{start} xmlns:dc="{DC}"><dc:{name}><rdf:Alt><rdf:li xml:lang="x-default">{value}</rdf:li></rdf:Alt></dc:{name}></rdf:Description>"#
            )
        }
        _ => unreachable!(),
    }
}

impl Packet {
    pub fn gps(&self, data: &[u8]) -> Option<[String; 2]> {
        let coordinate = |range: &Option<Range<usize>>| {
            let bytes = data.get(range.clone()?)?;
            if bytes.len() > 100 {
                return None;
            }
            scalar(std::str::from_utf8(bytes).ok()?).ok()
        };
        Some([coordinate(&self.gps[0])?, coordinate(&self.gps[1])?])
    }

    /// Canon's padding has periodic line breaks. Keep only their positions
    /// so undo can put them back without storing an entire XMP per entry.
    pub fn padding(&self, data: &[u8]) -> Vec<(usize, u8)> {
        let Some(end) = self.pad_end else {
            return Vec::new();
        };
        data[..end]
            .iter()
            .enumerate()
            .rev()
            .take_while(|(_, b)| b.is_ascii_whitespace())
            .filter(|(_, b)| **b != b' ')
            .take(512)
            .map(|(pos, b)| (pos, *b))
            .collect()
    }

    pub fn restore_padding(data: &mut [u8], padding: &[(usize, u8)]) -> Result<(), String> {
        if !padding.is_empty() {
            if let Some(end) = Self::parse(data)?.pad_end {
                let start = data[..end]
                    .iter()
                    .rposition(|b| !b.is_ascii_whitespace())
                    .map_or(0, |n| n + 1);
                for &(pos, ch) in padding {
                    if (start..end).contains(&pos) && ch.is_ascii_whitespace() {
                        data[pos] = ch;
                    }
                }
            }
        }
        Ok(())
    }

    pub fn fields(&self) -> Changes {
        Changes {
            label: self.label.clone(),
            title: self.title.clone(),
            description: self.description.clone(),
            transform: self.transform,
        }
    }

    pub fn rating_state(&self) -> RatingState {
        match self.rating {
            None => RatingState::Missing {
                bound: self.prefix.is_some(),
            },
            Some(_) if self.rejected => RatingState::Rejected,
            Some(v) => RatingState::Rated(v),
        }
    }
    fn capture(&mut self, text: &str, k: Key, range: Range<usize>) -> Result<(), String> {
        let raw = text.get(range.clone()).ok_or("无效的 XMP 属性范围")?;
        let duplicate = match k {
            Key::Rating => {
                let value = scalar(raw)?;
                self.rating = Some(match value.as_str() {
                    "-1" => {
                        self.rejected = true;
                        0
                    }
                    "0" | "1" | "2" | "3" | "4" | "5" => value.as_bytes()[0] - b'0',
                    _ => return Err("XMP 星级超出范围".into()),
                });
                self.rating_range.replace(range).is_some()
            }
            Key::Label => {
                self.label = Some(scalar(raw)?);
                self.label_range.replace(range).is_some()
            }
            Key::Title | Key::Description => {
                let value = unescape(raw).map_err(|e| e.to_string())?.into_owned();
                let (text, location) = if matches!(k, Key::Title) {
                    (&mut self.title, &mut self.title_range)
                } else {
                    (&mut self.description, &mut self.description_range)
                };
                *location = Some(range);
                text.replace(value).is_some()
            }
            Key::Transform => {
                self.transform = Some(
                    scalar(raw)?
                        .parse::<u8>()
                        .ok()
                        .filter(|&v| v < 8)
                        .ok_or("预览方向无效")?,
                );
                self.transform_range.replace(range).is_some()
            }
            Key::Extension => self.extension.replace(scalar(raw)?).is_some(),
            Key::Gps(axis) => {
                // Read only. Ambiguous GPS must never prevent unrelated edits.
                if self.gps[axis].replace(range).is_some() {
                    self.gps[axis] = Some(0..0);
                }
                false
            }
            Key::Other => false,
        };
        if duplicate {
            return Err("XMP 中存在重复的元数据字段或文件关联".into());
        }
        Ok(())
    }

    pub fn parse(data: &[u8]) -> Result<Self, String> {
        let text = std::str::from_utf8(data)
            .map_err(|_| "仅支持 UTF-8 XMP")?
            .trim_end_matches('\0');
        let xml = text.trim_start_matches('\u{feff}');
        let bom = text.len() - xml.len();
        let mut reader = NsReader::from_str(xml);
        reader.config_mut().check_comments = true;
        let mut packet = Self {
            writable: true,
            ..Self::default()
        };
        let mut depth = 0u32;
        let mut roots = 0;
        let mut rdf = None;
        let mut desc = None;
        let mut current = None;
        let mut gps_element = None;
        loop {
            let start = bom + reader.buffer_position() as usize;
            let event = reader
                .read_event()
                .map_err(|e| format!("XMP XML 错误：{e}"))?;
            let end = bom + reader.buffer_position() as usize;
            match event {
                Event::Start(ref tag) | Event::Empty(ref tag) => {
                    gps_element = None;
                    if depth == 0 {
                        roots += 1;
                    }
                    if depth > 128 || current.is_some() {
                        return Err("不支持嵌套 XMP 评级或色标".into());
                    }
                    let empty = matches!(event, Event::Empty(_));
                    let (ns, name) = reader.resolver().resolve_element(tag.name());
                    let is_rdf = matches!(&ns,ResolveResult::Bound(n) if n.as_ref()==RDF);
                    let local = name.as_ref();
                    if is_rdf && local == "RDF" && rdf.is_none() && !empty {
                        rdf = Some(depth + 1);
                    }
                    if is_rdf && local == "Description" && rdf == Some(depth) {
                        if !empty {
                            desc = Some(depth + 1);
                        }
                        if packet.insert.is_none() {
                            packet.insert = Some(end - if empty { 2 } else { 1 });
                            packet.prefix =
                                reader.resolver().bindings().find_map(|(p, n)| match p {
                                    PrefixDeclaration::Named(prefix) if n.as_ref() == XMP => {
                                        Some(prefix.to_owned())
                                    }
                                    _ => None,
                                });
                        }
                        for attr in tag.attributes() {
                            let attr = attr.map_err(|e| e.to_string())?;
                            let (attr_ns, attr_name) =
                                reader.resolver().resolve_attribute(attr.key);
                            let attr_local = attr_name.as_ref();
                            let k = key(attr_ns, attr_local);
                            if matches!(k, Key::Other) {
                                if attr_local == "Rating" || attr_local == "RatingPercent" {
                                    packet.other_rating = true;
                                }
                                continue;
                            }
                            // Slice-based NsReader borrows attribute values from the input.
                            let from = (attr.value.as_ptr() as usize)
                                .checked_sub(text.as_ptr() as usize)
                                .filter(|&n| n >= start && n <= end)
                                .ok_or("XMP 属性定位失败")?;
                            packet.capture(text, k, from..from + attr.value.len())?;
                        }
                    } else if desc == Some(depth) {
                        let k = key(ns, local);
                        if matches!(k, Key::Title | Key::Description) {
                            // Dublin Core usually stores localized text in rdf:Alt.
                            // Touch only the default translation. Leave other languages
                            // and unsupported forms intact, even on unrelated edits.
                            let range = if empty {
                                None
                            } else {
                                localized_text(&mut reader, bom)?
                            };
                            if let Some(range) = range {
                                packet.capture(text, k, range)?;
                            } else {
                                let slot = if matches!(k, Key::Title) {
                                    &mut packet.title
                                } else {
                                    &mut packet.description
                                };
                                if slot.replace(String::new()).is_some() {
                                    return Err("存在多个同名标题或说明".into());
                                }
                            }
                            continue;
                        }
                        if matches!(k, Key::Gps(_)) {
                            if !empty {
                                gps_element = Some((k, end));
                            }
                        } else if !matches!(k, Key::Other) {
                            if empty {
                                return Err("空 XMP 字段无法安全修改".into());
                            }
                            current = Some((k, end));
                        } else if local == "Rating" || local == "RatingPercent" {
                            packet.other_rating = true;
                        }
                    }
                    if !empty {
                        depth += 1;
                    }
                }
                Event::End(_) => {
                    if let Some((k, from)) = gps_element.take() {
                        packet.capture(text, k, from..start)?;
                    }
                    if let Some((k, from)) = current.take() {
                        packet.capture(text, k, from..start)?;
                    }
                    if desc == Some(depth) {
                        desc = None;
                    }
                    if rdf == Some(depth) {
                        packet.rdf_end = Some(start);
                        rdf = None;
                    }
                    depth = depth.checked_sub(1).ok_or("XMP XML 标签未配对")?;
                }
                Event::PI(pi) if pi.target() == "xpacket" => {
                    let tag = text[start..end]
                        .replace([' ', '\r', '\n', '\t', '"'], "")
                        .replace('\'', "");
                    if tag.contains("end=r") {
                        packet.writable = false;
                    }
                    if tag.contains("end=w") {
                        packet.pad_end = Some(start);
                    }
                }
                Event::DocType(_) => return Err("不支持带 DTD 的 XMP".into()),
                Event::Eof => break,
                Event::Text(_) | Event::GeneralRef(_) => {}
                _ if current.is_some() => return Err("复杂 XMP 属性需要手动处理".into()),
                _ => {}
            }
        }
        if depth != 0 || roots != 1 || packet.insert.is_none() {
            return Err("未找到有效 XMP 描述".into());
        }
        Ok(packet)
    }

    /// Apply an exact non-rating state, including the distinction between
    /// absent and explicitly empty fields. An undo only removes our own
    /// precisely located markup, never a third party's XML structures.
    pub fn edit_fields(
        &self,
        original: &[u8],
        fields: &Changes,
        fixed: bool,
    ) -> Result<Vec<u8>, String> {
        if !self.writable {
            return Err("XMP 已标为只读".into());
        }
        let mut edits = Vec::new();
        let mut added = String::new();
        let transform = self.transform.map(|n| n.to_string());
        let desired = fields.transform.map(|n| n.to_string());
        for (k, old, new, span) in [
            (Key::Label, &self.label, &fields.label, &self.label_range),
            (Key::Title, &self.title, &fields.title, &self.title_range),
            (
                Key::Description,
                &self.description,
                &fields.description,
                &self.description_range,
            ),
            (Key::Transform, &transform, &desired, &self.transform_range),
        ] {
            if old == new {
                continue;
            }
            match (old, new, span) {
                (None, Some(value), None) => added.push_str(&property(k, &xml_text(value))),
                (Some(_), Some(value), Some(range)) => edits.push((range.clone(), xml_text(value))),
                (Some(value), None, Some(range)) => {
                    let markup = property(k, &xml_text(value));
                    let text = std::str::from_utf8(original).map_err(|e| e.to_string())?;
                    let (at, _) = text
                        .match_indices(&markup)
                        .find(|(at, _)| *at <= range.start && range.end <= at + markup.len())
                        .ok_or("新增的 XMP 字段已变更，无法撤销")?;
                    edits.push((at..at + markup.len(), String::new()));
                }
                _ => return Err("无法安全编辑多语言标题或说明，未保存".into()),
            }
        }
        if !added.is_empty() {
            let at = self.rdf_end.ok_or("找不到 XMP 根节点")?;
            edits.push((at..at, added));
        }
        edits.sort_by_key(|(r, _)| r.start);
        let mut out = original.to_vec();
        for (range, value) in edits.into_iter().rev() {
            out.splice(range, value.bytes());
        }
        let out = self.padded(original, out, fixed)?;
        let checked = Self::parse(&out)?;
        if checked.fields() != *fields
            || checked.rating_state() != self.rating_state()
            || checked.extension != self.extension
        {
            return Err("XMP 字段预写校验失败".into());
        }
        Ok(out)
    }

    pub fn edit(
        &self,
        original: &[u8],
        rating: Option<u8>,
        label: Option<&str>,
        fixed: bool,
    ) -> Result<Vec<u8>, String> {
        if !self.writable {
            return Err("XMP 已标为只读".into());
        }
        if self.other_rating && rating.is_some() {
            return Err("存在其他命名空间的评级，禁止产生冲突".into());
        }
        let mut edits = Vec::new();
        let mut added = String::new();
        let prefix = self.prefix.as_deref().unwrap_or("xmp");
        for (field, value, range) in [
            (
                "Rating",
                rating.map(|n| n.to_string()),
                self.rating_range.clone(),
            ),
            (
                "Label",
                label.map(|s| escape(s).into_owned()),
                self.label_range.clone(),
            ),
        ] {
            if let Some(v) = value {
                if let Some(r) = range {
                    edits.push((r, v));
                } else {
                    added.push_str(&format!(" {prefix}:{field}=\"{v}\""));
                }
            }
        }
        if !added.is_empty() {
            let pos = self.insert.ok_or("缺少 XMP 插入点")?;
            if self.prefix.is_none() {
                added.insert_str(0, BIND_XMP);
            }
            edits.push((pos..pos, added));
        }
        edits.sort_by_key(|(r, _)| r.start);
        let mut out = original.to_vec();
        for (r, v) in edits.into_iter().rev() {
            out.splice(r, v.bytes());
        }
        let out = self.padded(original, out, fixed)?;
        let checked = Self::parse(&out)?;
        if checked.rating != rating.or(self.rating)
            || checked.label.as_deref() != label.or(self.label.as_deref())
            || checked.extension != self.extension
        {
            return Err("XMP 预写验证失败".into());
        }
        Ok(out)
    }

    pub fn restore(
        &self,
        original: &[u8],
        old: RatingState,
        fixed: bool,
    ) -> Result<Vec<u8>, String> {
        if self.rating_state() == old {
            return Ok(original.to_vec());
        }
        if !self.writable || self.other_rating {
            return Err("XMP 评级不可安全撤销".into());
        }
        let mut out = original.to_vec();
        let pos = self.rating_range.clone().ok_or("缺少待撤销评级")?;
        match old {
            RatingState::Rated(n) if n <= 5 => return self.edit(original, Some(n), None, fixed),
            RatingState::Rated(_) => return Err("撤销星级无效".into()),
            RatingState::Rejected => {
                out.splice(pos, b"-1".iter().copied());
            }
            RatingState::Missing { bound } => {
                // Only remove an attribute inserted in our exact format. A
                // matching digit somewhere else is not proof of ownership.
                let prefix = self.prefix.as_deref().ok_or("未找到新增评级的命名空间")?;
                let start = format!("{} {prefix}:Rating=\"", if bound { "" } else { BIND_XMP });
                let at = pos
                    .start
                    .checked_sub(start.len())
                    .ok_or("无法定位新增评级")?;
                if original.get(at..pos.start) != Some(start.as_bytes())
                    || original.get(pos.end) != Some(&b'"')
                    || self.insert != Some(pos.end + 1)
                {
                    return Err("新增评级格式已改变，未删除原有属性".into());
                }
                out.drain(at..=pos.end);
            }
        }
        let out = self.padded(original, out, fixed)?;
        let checked = Self::parse(&out)?;
        if checked.rating_state() != old
            || checked.label != self.label
            || checked.extension != self.extension
        {
            return Err("撤销 XMP 校验失败".into());
        }
        Ok(out)
    }

    fn padded(&self, original: &[u8], mut out: Vec<u8>, fixed: bool) -> Result<Vec<u8>, String> {
        if fixed && out.len() != original.len() {
            let end = self.pad_end.ok_or("原图 XMP 没有可用填充空间")?;
            let at = out
                .len()
                .checked_sub(original.len() - end)
                .ok_or("XMP 长度不符")?;
            if out.len() > original.len() {
                let start = at
                    .checked_sub(out.len() - original.len())
                    .ok_or("XMP 填充空间不足")?;
                if !out[start..at].iter().all(u8::is_ascii_whitespace) {
                    return Err("XMP 填充空间不足".into());
                }
                out.drain(start..at);
            } else {
                out.splice(
                    at..at,
                    std::iter::repeat_n(b' ', original.len() - out.len()),
                );
            }
        }
        Ok(out)
    }
}
