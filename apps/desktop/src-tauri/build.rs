use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn cpp(dir: &str) -> Vec<PathBuf> {
    println!("cargo:rerun-if-changed={dir}");
    fs::read_dir(dir)
        .unwrap()
        .filter_map(|entry| {
            let p = entry.ok()?.path();
            (p.extension()?.to_str()? == "cpp").then_some(p)
        })
        .collect()
}

fn main() {
    println!("cargo:rerun-if-changed=../scripts/pack-metadata.mjs");
    println!("cargo:rerun-if-changed=../node_modules/exiftool-vendored.exe/bin");
    assert!(std::process::Command::new("node")
        .arg("../scripts/pack-metadata.mjs")
        .arg(env::var_os("OUT_DIR").unwrap())
        .status()
        .expect("pack metadata helper")
        .success());
    println!("cargo:rerun-if-changed=../../../native/api.h");
    let mut build = cc::Build::new();
    build
        .cpp(true)
        .static_crt(true)
        .flag("/std:c++20")
        .flag("/utf-8")
        .flag("/EHsc")
        .opt_level(2);
    let win = cpp("../../../native/windows");
    if !win.is_empty() {
        build.files(win).compile("fhv_win");
    }
    for lib in [
        "windowscodecs",
        "ole32",
        "uuid",
        "user32",
        "dxgi",
        "delayimp",
        "mfplat",
        "mfuuid",
        "oleaut32",
    ] {
        println!("cargo:rustc-link-lib={lib}");
    }
    println!("cargo:rustc-link-arg=/DELAYLOAD:mfplat.dll");
    let files = cpp("../../../native/canon");
    if !files.is_empty() {
        let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
        let plugins = out
            .ancestors()
            .find(|p| p.file_name().is_some_and(|n| n == "build"))
            .and_then(Path::parent)
            .expect("Cargo profile directory")
            .join("plugins");
        fs::create_dir_all(&plugins).unwrap();
        let tables = std::process::Command::new("node")
            .arg("../../../native/canon/tables.cjs")
            .arg(out.join("canon_tables.inc"))
            .status()
            .unwrap();
        println!("cargo:rerun-if-changed=../src/canon-models.json");
        assert!(tables.success(), "Canon table generation failed");
        let compiler = build.static_crt(true).get_compiler();
        let mut cmd = compiler.to_command();
        // Some MSVC environments only put the C WinRT headers on INCLUDE.
        let include = compiler
            .get_envs()
            .rev()
            .find(|(name, _)| name.eq_ignore_ascii_case("INCLUDE"))
            .map(|(_, paths)| paths.to_os_string())
            .or_else(|| env::var_os("INCLUDE"));
        for path in include.iter().flat_map(env::split_paths) {
            let dir = path.with_file_name("cppwinrt");
            if dir.join("winrt/Windows.ApplicationModel.h").exists() {
                cmd.arg(format!("/I{}", dir.display()));
                break;
            }
        }
        cmd.arg(format!("/I{}", out.display()));
        cmd.current_dir(&out)
            .args(["/LD", "/O2", "/DNDEBUG", "/fp:precise", "/Fe:Canon.dll"]);
        for path in files {
            let src = Path::new(&path).canonicalize().unwrap();
            cmd.arg(src.to_string_lossy().trim_start_matches(r"\\?\"));
        }
        let status = cmd
            .args([
                "ole32.lib",
                "/link",
                "/INCREMENTAL:NO",
                "/DELAYLOAD:mfplat.dll",
            ])
            .status()
            .unwrap();
        assert!(status.success(), "Canon DLL failed to build");
        fs::copy(out.join("Canon.dll"), plugins.join("Canon.dll")).unwrap();
        // A portable EXE can be moved into an unrelated folder. Only replace
        // companion files whose bytes match the original distribution.
        let mut fingerprints = Vec::new();
        for path in [
            out.join("Canon.dll"),
            PathBuf::from("../../../LICENSE"),
            PathBuf::from("../../../THIRD_PARTY_NOTICES.txt"),
            PathBuf::from("../../../docs/使用说明.md"),
        ] {
            if path.is_relative() {
                println!("cargo:rerun-if-changed={}", path.display());
            }
            let digest = Sha256::digest(fs::read(path).unwrap());
            fingerprints.push(format!("{digest:x}"));
        }
        println!("cargo:rustc-env=FHV_BUNDLED={}", fingerprints.join(","));
    }
    tauri_build::build()
}
