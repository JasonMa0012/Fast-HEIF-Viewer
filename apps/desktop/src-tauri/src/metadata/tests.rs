use super::WriteMode::{Original, Sidecar};
use super::*;
use std::fs;
use tempfile::tempdir;

#[test]
fn gps_reads_owned_sidecar_elements_and_attributes_without_editing() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("photo.CR3");
    let side = path.with_extension("xmp");
    let gps = rdf(
        r#"xmlns:g="http://ns.adobe.com/exif/1.0/" g:GPSLatitude="10,15S"><g:GPSLongitude>170,30.0E</g:GPSLongitude></r:Description>"#,
    );
    fs::write(&side, &gps).unwrap();
    assert_eq!(
        sidecar_gps(&path, true),
        Some(["10,15S".into(), "170,30.0E".into()])
    );
    assert!(sidecar_gps(&path, false).is_none());
    assert_eq!(fs::read_to_string(&side).unwrap(), gps);
    let bound = gps.replace("xmlns:g", r#"p:SidecarForExtension="HIF" xmlns:g"#);
    fs::write(&side, bound).unwrap();
    assert!(sidecar_gps(&path, true).is_none());
    fs::write(&side, gps.replace("GPSLongitude", "Other")).unwrap();
    assert!(sidecar_gps(&path, true).is_none());
}

fn rdf(content: &str) -> String {
    format!(
        r##"<r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:z="http://ns.adobe.com/xap/1.0/" xmlns:p="http://ns.adobe.com/photoshop/1.0/"><r:Description {content}</r:RDF>"##
    )
}
fn raw(rating: u8) -> String {
    format!(
        "{}{}<?xpacket end='w'?>",
        rdf(&format!("><z:Rating>{rating}</z:Rating></r:Description>")),
        " ".repeat(150)
    )
}

#[test]
fn element_attribute_escaped_and_unknown_fields_round_trip() {
    let bytes = format!(
        "\u{feff}{}",
        rdf(
            r#"z:Rating="5" z:Label='蓝 &amp; Red' p:SidecarForExtension="HIF" p:Instructions="do not modify"/>"#
        )
    );
    let parsed = Packet::parse(bytes.as_bytes()).unwrap();
    assert_eq!(parsed.rating, Some(5));
    assert_eq!(parsed.label.as_deref(), Some("蓝 & Red"));
    let new = parsed.edit(bytes.as_bytes(), Some(0), None, false).unwrap();
    assert_eq!(
        std::str::from_utf8(&new).unwrap(),
        bytes.replace("\"5\"", "\"0\"")
    );
    let orig = raw(0);
    let mut block = Packet::parse(orig.as_bytes())
        .unwrap()
        .edit(orig.as_bytes(), Some(3), Some("黄&绿"), true)
        .unwrap();
    assert_eq!(block.len(), orig.len());
    assert_eq!(Packet::parse(&block).unwrap().rating, Some(3));
    block = Packet::parse(&block)
        .unwrap()
        .edit(&block, None, Some("Red"), true)
        .unwrap();
    assert_eq!(Packet::parse(&block).unwrap().label.as_deref(), Some("Red"));
}

#[test]
fn undo_preserves_missing_rejected_and_explicit_zero_ratings() {
    let plain = r##"<r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><r:Description test="unchanged"/></r:RDF>"##;
    for packet in [
        plain.to_owned(),
        rdf(r#"z:Label="Purple"/>"#),
        rdf("z:Rating='-1'/>"),
        raw(0),
    ] {
        let old = Packet::parse(packet.as_bytes()).unwrap().rating_state();
        let modified = Packet::parse(packet.as_bytes())
            .unwrap()
            .edit(packet.as_bytes(), Some(5), None, false)
            .unwrap();
        let restored = Packet::parse(&modified)
            .unwrap()
            .restore(&modified, old, false)
            .unwrap();
        assert_eq!(restored, packet.as_bytes());
    }
}

#[test]
fn replacement_with_identical_times_size_and_xmp_rejects_stale_edit() {
    let dir = tempdir().unwrap();
    let packet = raw(0);
    for (name, prefix, embedded) in [
        ("small.HIF", 14_519, true),
        ("large.HIF", 80_000, true),
        ("raw.CR3", 4096, false),
    ] {
        let path = dir.path().join(name);
        let mut bytes = vec![0; prefix];
        let region = embedded.then_some((prefix as u64, packet.len() as u64));
        if embedded {
            bytes.extend_from_slice(packet.as_bytes());
        }
        fs::write(&path, &bytes).unwrap();
        let stamp = fs::metadata(&path).unwrap().modified().unwrap();
        let before = load(&path, region, true).unwrap();
        bytes[prefix - 26] = 1;
        fs::write(&path, &bytes).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(stamp))
            .unwrap();
        let after = load(&path, region, true).unwrap();
        assert_eq!(before.revision()[..64], after.revision()[..64]);
        assert_ne!(before.revision(), after.revision());
        let mode = if embedded { Original } else { Sidecar };
        let err = write(&path, region, true, &before, Some(2), mode).unwrap_err();
        assert!(err.contains("外部修改"), "{err}");
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(!path.with_extension("xmp").exists());
    }
}

#[test]
fn recheck_shared_sidecar_after_raw_sibling_arrives() {
    let dir = tempdir().unwrap();
    let p = dir.path().join("A.HIF");
    let side = p.with_extension("xmp");
    let original = raw(0);
    let region = Some((0, original.len() as u64));
    fs::write(&p, &original).unwrap();
    fs::write(&side, raw(1)).unwrap();
    let initially_unique = load_indexed(&p, region, true, true).unwrap();
    assert_eq!(associated_sidecar(&p).unwrap().as_ref(), Some(&side));
    fs::write(p.with_extension("CR3"), b"new raw").unwrap();
    assert!(associated_sidecar(&p).is_err());
    assert!(associated_sidecar(&side).unwrap().is_none());
    assert!(update(&p, region, true, &initially_unique, all_fields(), Original).is_err());
    for rating in [Some(3), None] {
        let result = write(&p, region, true, &initially_unique, rating, Original).unwrap_err();
        assert!(result.contains("同名"), "{result}");
    }
    assert_eq!(fs::read(&side).unwrap(), raw(1).as_bytes());
    assert_eq!(fs::read(&p).unwrap(), original.as_bytes());
}

#[test]
fn unsafe_or_ambiguous_packet_fails_closed() {
    let duplicate = rdf("z:Rating='1'><z:Rating>2</z:Rating></r:Description>");
    let complex = rdf("><z:Rating><z:Label>Blue</z:Label></z:Rating></r:Description>");
    for text in [
        duplicate,
        complex,
        "<r:RDF>".into(),
        rdf("z:Rating='19'/>"),
        format!("<!DOCTYPE a>{}", raw(1)),
    ] {
        assert!(Packet::parse(text.as_bytes()).is_err(), "{text}");
    }
    for text in [
        raw(0).replace("end='w'", "end='r'"),
        rdf("xmlns:ms='urn:foo' ms:Rating='75' z:Rating='4'/>"),
    ] {
        assert!(Packet::parse(text.as_bytes())
            .unwrap()
            .edit(text.as_bytes(), Some(2), None, true)
            .is_err());
    }
}

#[test]
fn reject_corrupt_ranges_and_protected_containers() {
    for data in [
        &b"\x00\x00\x00\x22ftyp"[..],
        &b"\x00\x00\x00\x08ftyp\0\0\0\x01meta"[..],
        &b"\xff\xd8\xff\xe1\xff\xff"[..],
        &b"\xff\xd8\xff\xeb\x00\x02\xff\xda"[..],
    ] {
        assert!(container::ranges(data).is_err());
    }
}

#[test]
fn reads_sidecars_without_writing_and_rejects_ambiguous_or_stale_edits() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("相机 1.HIF");
    let side = path.with_extension("xmp");
    let bytes = raw(0);
    let region = Some((0, bytes.len() as u64));
    fs::write(&path, &bytes).unwrap();
    let original = load(&path, region, true).unwrap();
    assert_eq!(original.rating, 0);
    let indexed = load_indexed(&path, region, true, false).unwrap();
    assert_eq!(indexed, original);
    assert!(!side.exists());
    fs::write(&side, raw(2)).unwrap();
    // A sidecar created after enumeration must not be silently overwritten.
    assert_eq!(load_indexed(&path, region, true, false).unwrap(), indexed);
    assert!(write(&path, region, true, &indexed, Some(4), Original)
        .unwrap_err()
        .contains("外部修改"));
    assert_eq!(fs::read_to_string(&side).unwrap(), raw(2));
    let record = load(&path, region, true).unwrap();
    assert_eq!(load_indexed(&path, region, true, true).unwrap(), record);
    assert_eq!(record.rating, 2);
    assert!(record.has_sidecar);
    assert_eq!(record.source, "sidecar");
    assert!(write(&path, region, true, &original, Some(4), Original).is_err());
    let ambiguous = load(&path, region, false).unwrap();
    assert_eq!(ambiguous.source, "conflict");
    assert!(write(&path, region, false, &ambiguous, Some(1), Original).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), bytes);
    assert_eq!(fs::read_to_string(&side).unwrap(), raw(2));
    fs::write(&side, rdf("p:SidecarForExtension='CR3' z:Rating='3'/>")).unwrap();
    assert!(!load(&path, region, false).unwrap().has_sidecar);
    assert!(associated_sidecar(&path).unwrap().is_none());
    fs::write(&side, rdf("p:SidecarForExtension='HIF' z:Rating='4'/>")).unwrap();
    assert_eq!(load(&path, region, false).unwrap().rating, 4);
    fs::write(&path, raw(3)).unwrap();
    assert_eq!(load(&path, region, false).unwrap().source, "conflict");
    assert!(load(&path, Some((u64::MAX, 10)), true).is_err());
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
}

#[test]
fn transaction_rollback_covers_both_files_and_preserves_external_edits() {
    let d = tempdir().unwrap();
    let a = d.path().join("a.XMP");
    let b = d.path().join("b.XMP");
    for path in [&a, &b] {
        fs::write(path, b"old").unwrap();
    }
    let stage_one =
        |p: &Path| stage::Change::bytes(p, &open(p, true).unwrap(), b"new".to_vec()).unwrap();
    let r = stage::commit(Some(stage_one(&a)), Some(stage_one(&b)), || {
        assert_eq!(fs::read(&a).unwrap(), b"new");
        assert_eq!(fs::read(&b).unwrap(), b"new");
        Err::<(), String>("断线".into())
    });
    assert_eq!(r.unwrap_err(), "断线");
    for p in [&a, &b] {
        assert_eq!(fs::read(p).unwrap(), b"old");
    }
    assert_eq!(fs::read_dir(d.path()).unwrap().count(), 2);
    let photo = stage_one(&a);
    let sidecar = stage_one(&b);
    fs::rename(&b, d.path().join("moved.xmp")).unwrap();
    fs::write(&b, b"external").unwrap();
    assert!(stage::commit(Some(photo), Some(sidecar), || Ok(())).is_err());
    assert_eq!(fs::read(&a).unwrap(), b"old");
    assert_eq!(fs::read(&b).unwrap(), b"external");
    let r = stage::commit(Some(stage_one(&a)), None, || {
        fs::write(&a, b"changed externally").unwrap();
        Err::<(), String>("保存冲突".into())
    });
    assert!(r.unwrap_err().contains("恢复失败"));
    assert_eq!(fs::read(a).unwrap(), b"changed externally");
    let backup = fs::read_dir(d.path())
        .unwrap()
        .flatten()
        .find(|x| x.path().extension().unwrap() == "rollback")
        .unwrap();
    assert_eq!(fs::read(backup.path()).unwrap(), b"old");
}

#[test]
#[ignore = "synthetic HEIF from tests/images.ps1; no system codec required"]
fn fixture_heif_primary_packet_round_trip() {
    let path = PathBuf::from(std::env::var_os("FHV_TEST_HIF").expect("FHV_TEST_HIF"));
    let bytes = fs::read(&path).unwrap();
    let range = container::ranges(&bytes).unwrap().unwrap();
    let data = &bytes[range.clone()];
    let packets = export_heif(&path).unwrap();
    assert_eq!(packets.xmp, data);
    assert!(packets.exif.starts_with(b"\0\0\0\x06Exif\0\0"));
    assert_eq!(
        heif_xmp(&path),
        Some((range.start as u64, range.len() as u64))
    );
    let packet = Packet::parse(data).unwrap();
    assert_eq!(packet.rating, Some(0));
    let edited = packet.edit(data, Some(4), Some("Purple"), true).unwrap();
    let mut copy = bytes.clone();
    copy[range.clone()].copy_from_slice(&edited);
    assert_eq!(container::ranges(&copy).unwrap().unwrap(), range);
    let updated = Packet::parse(&copy[range.clone()]).unwrap();
    assert_eq!(updated.rating, Some(4));
    assert_eq!(updated.label.as_deref(), Some("Purple"));

    // The last cdsc of this generated grid links XMP to the primary image.
    // A stray packet with the same bytes must not be treated as writable.
    let at = bytes.windows(4).rposition(|v| v == b"cdsc").unwrap();
    copy[at..at + 4].copy_from_slice(b"junk");
    assert!(container::ranges(&copy).is_err());
    // Both metadata items must be isolated from other extents, even on export.
    let iloc = bytes.windows(4).position(|s| s == b"iloc").unwrap();
    let exif_offset = iloc + 12 + 27 * 16 + 8;
    let mut overlap = bytes.clone();
    overlap[exif_offset..exif_offset + 4].copy_from_slice(&(range.start as u32).to_be_bytes());
    assert!(container::heif(std::io::Cursor::new(&overlap)).is_none());
}

// This fixture only discovers the unique factory XMP packet to isolate the
// metadata tests. Production uses the primary-image region from the plug-in.
#[test]
#[ignore = "FHV_TEST_HIF must point to a Canon-style HIF with an unrated packet"]
fn canon_copy_round_trip() {
    let src = PathBuf::from(std::env::var_os("FHV_TEST_HIF").expect("FHV_TEST_HIF"));
    let base = std::env::var_os("FHV_TEST_PARENT")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let d = tempfile::Builder::new()
        .prefix("FHV-Metadata-")
        .tempdir_in(&base)
        .unwrap();
    println!("Isolated test folder: {}", d.path().display());
    let path = d.path().join("拍摄 复制.HIF");
    fs::copy(&src, &path).unwrap();
    let raw = fs::read(&path).unwrap();
    let start = b"<?xpacket begin=";
    let end = b"<?xpacket end='w'?>";
    let begin = raw.windows(start.len()).position(|s| s == start).unwrap();
    let finish = raw[begin..]
        .windows(end.len())
        .position(|s| s == end)
        .unwrap()
        + begin
        + end.len();
    let region = Some((begin as u64, (finish - begin) as u64));
    let side = path.with_extension("xmp");
    let mut record = load_indexed(&path, region, true, false).unwrap();
    assert_eq!(record.rating, 0);
    let permits = fs::metadata(&path).unwrap().permissions();
    let mut ro = permits.clone();
    ro.set_readonly(true);
    fs::set_permissions(&path, ro).unwrap();
    let denied = write(&path, region, true, &record, Some(4), Original);
    fs::set_permissions(&path, permits).unwrap();
    assert!(denied.is_err());
    assert_eq!(fs::read(&path).unwrap(), raw);
    record = write(&path, region, true, &record, Some(5), Original).unwrap();
    assert_eq!(record.rating, 5);
    assert_eq!(load_indexed(&path, region, true, false).unwrap(), record);
    assert!(!side.exists());
    let changed = fs::read(&path).unwrap();
    assert_eq!(changed.len(), raw.len());
    assert_eq!(changed.iter().zip(&raw).filter(|(a, b)| a != b).count(), 1);
    assert_eq!(container::ranges(&changed).unwrap(), Some(begin..finish));
    let outside = load_indexed(&path, None, true, false).unwrap();
    assert_eq!(outside.rating, 5);
    let outside = write(&path, None, true, &outside, Some(0), Original).unwrap();
    assert_eq!(outside.rating, 0);
    assert_eq!(fs::read(&path).unwrap(), raw);
    record = write(
        &path,
        region,
        true,
        &load_indexed(&path, region, true, false).unwrap(),
        Some(5),
        Original,
    )
    .unwrap();
    assert_eq!(record.rating, 5);
    let legacy = rdf(
        r#"z:Rating="1" z:Label="Purple" p:SidecarForExtension="HIF" p:Instructions="unchanged"/>"#,
    );
    fs::write(&side, &legacy).unwrap();
    assert!(write(&path, region, true, &record, Some(1), Original)
        .unwrap_err()
        .contains("外部修改"));
    assert_eq!(fs::read(&path).unwrap(), changed);
    record = load(&path, region, true).unwrap();
    assert_eq!(record.source, "conflict");
    record = write(&path, region, true, &record, None, Original).unwrap();
    assert_eq!(record.rating, 1);
    assert_eq!(fs::read_to_string(&side).unwrap(), legacy);
    for r in [2, 3, 4, 5, 0, 1] {
        record = write(&path, region, true, &record, Some(r), Original).unwrap();
        assert_eq!(record.original, r);
        assert_eq!(shell::read(&path).unwrap(), r);
        assert_eq!(record.label.as_deref(), Some("Purple"));
        assert_eq!(fs::read_to_string(&side).unwrap(), legacy);
        assert_eq!(record, load(&path, region, true).unwrap());
        assert_eq!(record, load_indexed(&path, region, true, true).unwrap());
    }
    let final_copy = fs::read(&path).unwrap();
    assert_eq!(&raw[..begin], &final_copy[..begin]);
    assert_eq!(&raw[finish..], &final_copy[finish..]);
    let p = Packet::parse(&final_copy[begin..finish]).unwrap();
    assert_eq!(p.label.as_deref(), Some("Purple"));
    assert_eq!(fs::read_dir(d.path()).unwrap().count(), 2);
}

#[test]
#[ignore = "uses a private copy of FHV_TEST_HIF"]
fn canon_undo_each_rating_source() {
    let src = PathBuf::from(std::env::var_os("FHV_TEST_HIF").unwrap());
    let d = tempdir().unwrap();
    let path = d.path().join("A.HIF");
    fs::copy(&src, &path).unwrap();
    let side = path.with_extension("xmp");
    let original = fs::read(&path).unwrap();
    let bounds = container::ranges(&original).unwrap().unwrap();
    let xmp = Some((bounds.start as u64, bounds.len() as u64));
    for legacy in [
        raw(1),
        rdf("z:Label='Purple'/>"),
        rdf("z:Rating='-1'/>"),
        raw(0),
    ] {
        fs::write(&side, &legacy).unwrap();
        let before = load(&path, xmp, true).unwrap();
        let after = write(&path, xmp, true, &before, Some(5), Original).unwrap();
        assert_ne!(before.revision(), after.revision());
        assert!(undo(&path, xmp, true, &before, &before, Original).is_err());
        let restored = undo(&path, xmp, true, &after, &before, Original).unwrap();
        assert_eq!(restored.rating, before.rating);
        assert_eq!(restored.embedded_rating, before.embedded_rating);
        assert_eq!(restored.sidecar_rating, before.sidecar_rating);
        assert_eq!(shell::read(&path).unwrap(), 0);
        assert!(fs::read(&path).unwrap() == original);
        assert_eq!(fs::read_to_string(&side).unwrap(), legacy);
    }
    let before = load(&path, xmp, true).unwrap();
    let after = write(&path, xmp, true, &before, Some(5), Original).unwrap();
    fs::write(&side, raw(2)).unwrap();
    assert!(undo(&path, xmp, true, &after, &before, Original).is_err());
    assert_eq!(fs::read_to_string(&side).unwrap(), raw(2));
    assert_eq!(shell::read(&path).unwrap(), 5);
}

fn all_fields() -> Changes {
    Changes {
        label: Some("Blue".into()),
        title: Some("上海 & 杭州 <Album> 🖼".into()),
        description: Some("A's \"test\"\n 中文说明  ".into()),
        transform: Some(5),
    }
}

#[test]
fn xmp_fields_are_independent_and_round_trip() {
    let text = format!(
        "{}{}<?xpacket end='w'?>",
        rdf("z:Rating='-1' p:Instructions='keep'/>"),
        " ".repeat(1300)
    );
    let packet = Packet::parse(text.as_bytes()).unwrap();
    let next = packet
        .edit_fields(text.as_bytes(), &all_fields(), true)
        .unwrap();
    let parsed = Packet::parse(&next).unwrap();
    assert_eq!(next.len(), text.len());
    assert_eq!(parsed.rating_state(), RatingState::Rejected);
    assert_eq!(parsed.fields(), all_fields());
    let restored = parsed.edit_fields(&next, &packet.fields(), true).unwrap();
    assert_eq!(restored, text.as_bytes());
    assert!(Packet::parse(raw(0).as_bytes())
        .unwrap()
        .edit_fields(raw(0).as_bytes(), &all_fields(), true)
        .is_err());
    let mut changes = all_fields();
    changes.validate().unwrap();
    changes.transform = Some(8);
    assert!(changes.validate().is_err());
    changes.transform = Some(2);
    changes.label = Some("Orange".into());
    assert!(changes.validate().is_err());
    changes.label = None;
    changes.description = Some("bad\0text".into());
    assert!(changes.validate().is_err());
}

#[test]
fn only_default_translation_is_replaced() {
    let xml = rdf(
        r#"xmlns:d="http://purl.org/dc/elements/1.1/" z:Label="Red" d:description="Original"><d:title><r:Alt><r:li xml:lang="fr">Le titre</r:li><r:li xml:lang="x-default">A &amp; B</r:li></r:Alt></d:title></r:Description>"#,
    );
    let p = Packet::parse(xml.as_bytes()).unwrap();
    assert_eq!(p.fields().title.as_deref(), Some("A & B"));
    let out = p.edit_fields(xml.as_bytes(), &all_fields(), false).unwrap();
    let updated = Packet::parse(&out).unwrap();
    assert_eq!(updated.fields(), all_fields());
    assert!(std::str::from_utf8(&out).unwrap().contains("Le titre"));
    assert_eq!(
        updated.edit_fields(&out, &p.fields(), false).unwrap(),
        xml.as_bytes()
    );

    let xml = xml.replace("x-default", "en");
    let p = Packet::parse(xml.as_bytes()).unwrap();
    assert!(p.edit_fields(xml.as_bytes(), &all_fields(), false).is_err());
    let edited = p.edit(xml.as_bytes(), Some(3), None, false).unwrap();
    assert!(std::str::from_utf8(&edited).unwrap().contains("Le titre"));
}

#[test]
fn sidecar_mode_keeps_the_original_and_restores_a_conflicting_packet() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("sample.HIF");
    let side = path.with_extension("xmp");
    let original = rdf("z:Rating='4' z:Label='Red'/>");
    let region = Some((0, original.len() as u64));
    let legacy = rdf("z:Rating='2' z:Label='Blue' p:Instructions='untouched'/>");
    fs::write(&path, &original).unwrap();
    fs::write(&side, &legacy).unwrap();
    let before = load(&path, region, true).unwrap();
    assert_eq!(before.source, "conflict");
    assert!(write(&path, region, true, &before, None, Sidecar).is_err());
    let clear = write(&path, region, true, &before, Some(0), Sidecar).unwrap();
    assert_eq!(clear.sidecar_values().unwrap().rating, Some(0));
    assert_eq!(clear.original, 4);
    assert_eq!(clear, load(&path, region, true).unwrap());
    let edited = update(&path, region, true, &clear, all_fields(), Sidecar).unwrap();
    assert_eq!(edited.sidecar_values().unwrap().fields, all_fields());
    assert_eq!(edited.embedded_fields, before.embedded_fields);
    assert!(fs::read_to_string(&side).unwrap().contains("untouched"));
    let restore = undo(&path, region, true, &edited, &clear, Sidecar).unwrap();
    undo(&path, region, true, &restore, &before, Sidecar).unwrap();
    assert_eq!(fs::read_to_string(&side).unwrap(), legacy);
    assert_eq!(fs::read_to_string(&path).unwrap(), original);
    fs::write(&side, raw(3)).unwrap();
    assert!(write(&path, region, true, &before, Some(5), Sidecar).is_err());
    assert_eq!(fs::read_to_string(&side).unwrap(), raw(3));
}

#[test]
fn jpeg_without_an_indexed_packet_does_not_silently_redirect_a_label() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("camera.jpg");
    let side = path.with_extension("xmp");
    // A single gray pixel. Both Huffman tables contain just one zero code.
    let mut original = vec![0xff, 0xd8, 0xff, 0xdb, 0, 67, 0];
    original.extend([1; 64]);
    original.extend([0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0]);
    original.extend([0xff, 0xc4, 0, 38]);
    for class in [0, 0x10] {
        original.extend([class, 1]);
        original.extend([0; 16]);
    }
    original.extend([0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 0x3f, 0xff, 0xd9]);
    fs::write(&path, &original).unwrap();
    assert_eq!(container::ranges(&original).unwrap(), None);
    let before = load(&path, None, true).unwrap();
    let change = Changes {
        label: Some("Green".into()),
        ..Default::default()
    };
    let error = update(&path, None, true, &before, change.clone(), Original).unwrap_err();
    assert!(error.contains("切换到写入同名 XMP"));
    assert_eq!(fs::read(&path).unwrap(), original);
    assert!(!side.exists());
    let edited = update(&path, None, true, &before, change.clone(), Sidecar).unwrap();
    assert_eq!(edited.sidecar_fields, change);
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(associated_sidecar(&path).unwrap(), Some(side));
}

#[test]
fn new_sidecars_disambiguate_same_stem_and_respect_existing_bindings() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("a.CR3");
    let side = path.with_extension("xmp");
    fs::write(&path, b"original").unwrap();
    let before = load(&path, None, true).unwrap();
    // The sibling arrived after directory enumeration.
    fs::write(path.with_extension("jpg"), b"sibling").unwrap();
    write(&path, None, true, &before, Some(3), Sidecar).unwrap();
    assert!(!side.exists());
    let qualified = dir.path().join("a.CR3.xmp");
    assert_eq!(associated_sidecar(&path).unwrap(), Some(qualified.clone()));
    let reserved = rdf("p:SidecarForExtension='JPG' z:Rating='2'/>");
    fs::write(&side, &reserved).unwrap();
    let loaded = load(&path, None, false).unwrap();
    assert_eq!(loaded.rating, 3);
    write(&path, None, false, &loaded, Some(5), Sidecar).unwrap();
    assert_eq!(fs::read_to_string(&side).unwrap(), reserved);
    assert_eq!(
        Packet::parse(&fs::read(&qualified).unwrap())
            .unwrap()
            .rating,
        Some(5)
    );
    assert_eq!(fs::read(&path).unwrap(), b"original");
}

#[test]
fn raw_sidecar_creation_no_overwrite_and_undo() {
    let d = tempdir().unwrap();
    let path = d.path().join("旅行.CR3");
    fs::write(&path, b"RAW payload").unwrap();
    let side = d.path().join("旅行.xmp");
    let before = load(&path, None, true).unwrap();
    assert!(!before.has_sidecar);
    assert!(associated_sidecar(&path).unwrap().is_none());
    assert!(write(&path, None, true, &before, Some(3), Original).is_err());
    assert!(update(&path, None, true, &before, all_fields(), Original).is_err());
    assert!(update(&path, None, true, &before, Changes::default(), Sidecar).is_ok());
    assert_eq!(fs::read_dir(d.path()).unwrap().count(), 1);
    let fields = update(&path, None, true, &before, all_fields(), Sidecar).unwrap();
    assert_eq!(associated_sidecar(&path).unwrap().as_ref(), Some(&side));
    assert_eq!(fields.sidecar_fields, all_fields());
    assert_eq!(fields.transform, 5);
    assert_eq!(fields.title, all_fields().title);
    assert_eq!(fields.source, "sidecar");
    let rated = write(&path, None, true, &fields, Some(4), Sidecar).unwrap();
    assert_eq!(rated.rating, 4);
    let undone = undo(&path, None, true, &rated, &fields, Sidecar).unwrap();
    assert_eq!(undone.rating, 0);
    let clear = undo(&path, None, true, &undone, &before, Sidecar).unwrap();
    assert_eq!(clear.sidecar_fields, Changes::default());
    assert_eq!(clear.transform, 0);
    assert_eq!(clear.label, None);
    assert_eq!(fs::read(&path).unwrap(), b"RAW payload");
    let original = fs::read(&side).unwrap();
    let staged = stage::Change::create(&side, b"don't overwrite".to_vec()).unwrap();
    assert!(stage::commit(None, Some(staged), || Ok(())).is_err());
    assert_eq!(fs::read(&side).unwrap(), original);
    let other = d.path().join("other.xmp");
    let staged = stage::Change::create(&other, b"new".to_vec()).unwrap();
    assert!(stage::commit(None, Some(staged), || Err::<(), String>(
        "verification failed".into()
    ))
    .is_err());
    assert!(!other.exists());
    assert_eq!(fs::read_dir(d.path()).unwrap().count(), 2);
}

#[test]
#[ignore = "uses a private copy of FHV_TEST_HIF"]
fn canon_edit_fields_conflicting_sidecar_and_undo() {
    let src = PathBuf::from(std::env::var_os("FHV_TEST_HIF").unwrap());
    let d = tempdir().unwrap();
    let path = d.path().join("A.HIF");
    fs::copy(&src, &path).unwrap();
    let side = path.with_extension("xmp");
    let original = fs::read(&path).unwrap();
    let bounds = container::ranges(&original).unwrap().unwrap();
    let xmp = Some((bounds.start as u64, bounds.len() as u64));
    let legacy = rdf("z:Rating='1' z:Label='Purple' p:Instructions='untouched'/>");
    fs::write(&side, &legacy).unwrap();
    let initial = load(&path, xmp, true).unwrap();
    let too_long = Changes {
        description: Some("相机".repeat(1000)),
        ..Default::default()
    };
    assert!(update(&path, xmp, true, &initial, too_long, Original).is_err());
    assert_eq!(fs::read_to_string(&side).unwrap(), legacy);
    assert!(fs::read(&path).unwrap() == original);
    let edited = update(&path, xmp, true, &initial, all_fields(), Original).unwrap();
    assert_eq!(edited.rating, 1);
    assert_eq!(edited.original, 0);
    assert_eq!(edited.embedded_fields, all_fields());
    assert_eq!(edited.sidecar_fields, initial.sidecar_fields);
    assert_eq!(fs::read_to_string(&side).unwrap(), legacy);
    let data = fs::read(&path).unwrap();
    assert_eq!(&original[..bounds.start], &data[..bounds.start]);
    assert_eq!(&original[bounds.end..], &data[bounds.end..]);
    let clear = update(
        &path,
        xmp,
        true,
        &edited,
        Changes {
            label: Some(String::new()),
            ..Default::default()
        },
        Original,
    )
    .unwrap();
    assert_eq!(clear.label, None);
    assert_eq!(clear.title, all_fields().title);
    let revert = undo(&path, xmp, true, &clear, &edited, Original).unwrap();
    let restored = undo(&path, xmp, true, &revert, &initial, Original).unwrap();
    assert_eq!(restored.label.as_deref(), Some("Purple"));
    assert_eq!(restored.rating, 1);
    assert_eq!(restored.transform, 0);
    assert_eq!(fs::read_to_string(&side).unwrap(), legacy);
    assert!(fs::read(&path).unwrap() == original);
}
