use super::{
    file_name,
    transfer::{batch, rename},
    Action::*,
    Conflict::*,
    Source,
};
use std::{fs, path::Path};

#[test]
fn map_links_use_wgs84_and_provider_axis_order() {
    use super::map_url;
    let link = |service| map_url(service, 34.125, -120.5).unwrap();
    assert_eq!(
        link("google"),
        "https://www.google.com/maps/search/?api=1&query=34.125000%2C-120.500000"
    );
    assert!(link("amap").starts_with(
        "https://uri.amap.com/marker?position=-120.500000,34.125000&coordinate=wgs84&"
    ));
    assert!(link("baidu").starts_with(
        "https://api.map.baidu.com/marker?location=34.125000,-120.500000&coord_type=wgs84&"
    ));
    assert_eq!(link("osm"), "https://www.openstreetmap.org/?mlat=34.125000&mlon=-120.500000#map=16/34.125000/-120.500000");
    assert!(map_url("google", -90.0, 180.0).is_some());
    assert!(map_url("https://example.org", 0.0, 0.0).is_none());
    for (lat, lon) in [
        (90.001, 0.0),
        (0.0, -181.0),
        (f64::NAN, 1.0),
        (0.0, f64::INFINITY),
    ] {
        assert!(map_url("amap", lat, lon).is_none());
    }
}

fn file(root: &Path, name: &str, bytes: &[u8]) -> Source {
    let path = root.join(name);
    fs::write(&path, bytes).unwrap();
    Source {
        path,
        image: name.ends_with(".HIF") || name.ends_with(".CR3"),
    }
}
const XMP: &[u8] = br#"<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="2"/></rdf:RDF></x:xmpmeta>"#;

#[test]
fn reject_unsafe_names() {
    for name in [
        "",
        "foo.",
        "foo ",
        "..",
        "../dir",
        r"D:\foo",
        "a:b",
        "con.txt",
        "lpt3",
        ".fhv-x",
        "test\0file",
    ] {
        assert!(file_name(name).is_err(), "{name}");
    }
    assert!(file_name("2026 旅行.HIF").is_ok());
}

#[test]
fn conflicts_copy_move_self_and_cross_selection() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let src = file(a.path(), "abc.txt", b"new");
    let dst = file(b.path(), "abc.txt", b"old");
    let selection = std::slice::from_ref(&src);
    assert_eq!(batch(selection, b.path(), Move, Skip).unwrap().skipped, 1);
    assert!(src.path.exists());
    let report = batch(selection, b.path(), Copy, Rename).unwrap();
    assert_eq!(report.paths, [b.path().join("abc (2).txt")]);
    assert_eq!(fs::read(&report.paths[0]).unwrap(), b"new");
    assert_eq!(fs::read(&dst.path).unwrap(), b"old");
    assert_eq!(
        batch(selection, a.path(), Move, Overwrite)
            .unwrap()
            .errors
            .len(),
        1
    );
    assert_eq!(
        batch(&[src.clone(), dst.clone()], b.path(), Copy, Overwrite)
            .unwrap()
            .completed,
        0
    );
    assert_eq!(fs::read(&dst.path).unwrap(), b"old");
    assert_eq!(
        batch(selection, b.path(), Move, Overwrite)
            .unwrap()
            .completed,
        1
    );
    assert!(!src.path.exists());
    assert_eq!(fs::read(&dst.path).unwrap(), b"new");
}

#[test]
fn sidecar_renames_as_a_pair_even_when_also_selected() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let src = file(a.path(), "猫.HIF", b"test");
    let side = file(a.path(), "猫.xmp", XMP);
    let existing = file(b.path(), "猫.xmp", b"other");
    let report = batch(&[side, src], b.path(), Move, Rename).unwrap();
    assert_eq!(report.completed, 2, "{report:?}");
    assert_eq!(fs::read(existing.path).unwrap(), b"other");
    let photo = b.path().join("猫 (2).HIF");
    assert_eq!(fs::read(&photo).unwrap(), b"test");
    assert_eq!(fs::read(photo.with_extension("xmp")).unwrap(), XMP);
    let renamed = rename(&photo, true, "新.HIF").unwrap();
    assert_eq!(fs::read(renamed.with_extension("xmp")).unwrap(), XMP);
    assert!(!photo.exists());
    assert!(!photo.with_extension("xmp").exists());
}

#[test]
fn ambiguous_sidecars_are_not_moved_or_overwritten() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let src = file(a.path(), "a.HIF", b"test");
    let existing = file(b.path(), "a.xmp", XMP);
    let selection = std::slice::from_ref(&src);
    assert_eq!(
        batch(selection, b.path(), Move, Overwrite)
            .unwrap()
            .completed,
        0
    );
    assert_eq!(fs::read(existing.path).unwrap(), XMP);
    let side = file(a.path(), "a.xmp", XMP);
    file(a.path(), "a.cr3", b"raw");
    assert!(batch(selection, b.path(), Move, Rename).is_err());
    assert!(src.path.exists() && side.path.exists());
}

#[test]
fn matching_raw_and_hif_keep_their_own_sidecars_in_either_selection_order() {
    let tagged = std::str::from_utf8(XMP).unwrap().replace(
        "xmp:Rating=",
        r#"xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" photoshop:SidecarForExtension="HIF" xmp:Rating="#,
    );
    for reversed in [false, true] {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let mut sources = [
            file(a.path(), "a.HIF", b"hif"),
            file(a.path(), "a.CR3", b"raw"),
            file(a.path(), "a.xmp", tagged.as_bytes()),
            file(a.path(), "a.CR3.xmp", XMP),
        ];
        if reversed {
            sources.reverse();
        }
        let report = batch(&sources, b.path(), Copy, Rename).unwrap();
        assert_eq!(report.completed, 4, "{report:?}");
        assert_eq!(fs::read(b.path().join("a.xmp")).unwrap(), tagged.as_bytes());
        assert_eq!(fs::read(b.path().join("a.CR3.xmp")).unwrap(), XMP);
        assert_eq!(fs::read(b.path().join("a.HIF")).unwrap(), b"hif");
        assert_eq!(fs::read(b.path().join("a.CR3")).unwrap(), b"raw");
        let report = batch(&sources, b.path(), Move, Overwrite).unwrap();
        assert_eq!(report.completed, 4, "{report:?}");
        assert_eq!(fs::read_dir(a.path()).unwrap().count(), 0);
        assert_eq!(fs::read_dir(b.path()).unwrap().count(), 4);
    }
}

#[test]
fn unqualified_sidecar_renames_if_new_directory_has_a_matching_raw() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let src = file(a.path(), "a.HIF", b"hif");
    file(a.path(), "a.xmp", XMP);
    file(b.path(), "a.CR3", b"unrelated");
    let report = batch(&[src], b.path(), Move, Rename).unwrap();
    assert_eq!(report.completed, 1, "{report:?}");
    assert_eq!(fs::read(b.path().join("a (2).xmp")).unwrap(), XMP);
    assert!(!b.path().join("a.xmp").exists());
}

#[test]
fn failed_pair_restores_both_original_destinations() {
    use std::os::windows::fs::OpenOptionsExt;
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let src = file(a.path(), "a.HIF", b"test");
    let side = file(a.path(), "a.xmp", XMP);
    let dst = file(b.path(), "a.HIF", b"old");
    let other = file(b.path(), "a.xmp", XMP);
    let _lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&src.path)
        .unwrap();
    let report = batch(std::slice::from_ref(&src), b.path(), Move, Overwrite).unwrap();
    assert_eq!(report.completed, 0);
    assert_eq!(fs::read(dst.path).unwrap(), b"old");
    assert_eq!(fs::read(other.path).unwrap(), XMP);
    assert!(src.path.exists() && side.path.exists());
}

#[test]
#[ignore = "places a dedicated local fixture in the Windows Recycle Bin"]
fn recycle_explicit_files_only() {
    let d = tempfile::tempdir().unwrap();
    let sample = file(d.path(), "FastHeifViewer-recycle-test.txt", b"fixture");
    let side = file(d.path(), "FastHeifViewer-recycle-test.xmp", XMP);
    let report = super::shell::recycle(std::slice::from_ref(&sample)).unwrap();
    assert_eq!(report.completed, 1, "{report:?}");
    assert!(!sample.path.exists());
    assert!(side.path.exists());
}
