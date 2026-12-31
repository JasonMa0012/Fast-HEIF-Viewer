use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    ffi::{c_void, OsStr},
    fs,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
};
use windows::{
    core::{s, Owned, PCWSTR},
    Win32::{
        Foundation::HMODULE,
        System::{
            Com::CoTaskMemFree,
            LibraryLoader::{
                GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_APPLICATION_DIR,
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
            },
        },
    },
};

// The fourth frame word is normally 0 (WIC) or a one-based plugin ID.
// These two values distinguish Shell thumbnails and transparent file icons.
pub const SHELL_THUMBNAIL: u32 = u32::MAX - 1;
const SHELL_ICON: u32 = u32::MAX;

#[repr(C)]
pub struct Info {
    pub width: u32,
    pub height: u32,
    xmp_offset: u64,
    xmp_length: u64,
    exif_offset: u64,
    exif_length: u64,
    pub pq: u32,
    camera: [u8; 128],
    lens: [u8; 160],
    exposure: [u8; 48],
    aperture: [u8; 32],
    iso: [u8; 32],
    focal: [u8; 48],
    date: [u8; 48],
}

#[repr(C)]
#[derive(Copy, Clone, Default, Debug, Deserialize, Serialize)]
pub struct Request {
    pub edge: u32,
    pub hdr: u32,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    #[serde(skip)]
    tile: u32,
}
#[repr(C)]
pub(crate) struct Image {
    pixels: *mut u8,
    width: u32,
    height: u32,
    hdr: u32,
}

impl Drop for Image {
    fn drop(&mut self) {
        if !self.pixels.is_null() {
            unsafe { CoTaskMemFree(Some(self.pixels.cast())) }
        }
    }
}

type Decoder = unsafe extern "C" fn(*const u16, *const u8, u32, *const Request, *mut Image) -> i32;
type Preview = unsafe extern "C" fn(*const u16, *const Request, *mut Image, Decoder) -> i32;
type Probe = unsafe extern "C" fn(*const u16, *mut Info) -> i32;
type FieldSink = unsafe extern "C" fn(*mut c_void, *const u16, usize, *const u16, usize);
extern "C" {
    fn fhv_info(path: *const u16, out: *mut Info) -> i32;
    fn fhv_metadata_fields(path: *const u16, context: *mut c_void, emit: FieldSink) -> i32;
    fn fhv_shell_preview(path: *const u16, edge: u32, out: *mut Image, icon: *mut u32) -> i32;
    fn fhv_decode(
        path: *const u16,
        mem: *const u8,
        size: u32,
        req: *const Request,
        out: *mut Image,
    ) -> i32;
    fn fhv_hdr(hwnd: *mut c_void) -> u32;
    fn fhv_white(hwnd: *mut c_void) -> u32;
}

pub fn display(hwnd: *mut c_void) -> (bool, u32) {
    unsafe {
        if fhv_hdr(hwnd) != 0 {
            (true, fhv_white(hwnd))
        } else {
            (false, 80)
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct CanonOptions {
    pub camera: u32,
    pub r#type: u32,
    pub peak: u32,
    pub optimized: u32,
    pub lanes: u32,
}

pub(crate) type CanonExport =
    unsafe extern "C" fn(*const u16, Cancel, *const c_void, *mut Image) -> i32;
type Cancel = unsafe extern "C" fn(*const c_void) -> u32;
type CanonRelease = unsafe extern "C" fn();
type CanonPreview = unsafe extern "C" fn(
    *const u16,
    *const Request,
    *const CanonOptions,
    Cancel,
    *const c_void,
    *mut Image,
    *mut [u32; 4],
) -> i32;

pub struct Plugin {
    pub name: String,
    probe: Probe,
    preview: Preview,
    canon: Option<CanonPreview>,
    pub convert: Option<CanonExport>,
    release: Option<CanonRelease>,
    pub fingerprint: Option<String>,
    _lib: Owned<HMODULE>,
}

// A LoadLibraryExW reference belongs to the process. V2 decoders explicitly
// support concurrent calls. The owning Plugin outlives every such call.
unsafe impl Send for Plugin {}
unsafe impl Sync for Plugin {}

impl Drop for Plugin {
    fn drop(&mut self) {
        // Release driver resources before Owned<HMODULE> enters FreeLibrary.
        if let Some(release) = self.release {
            unsafe { release() }
        }
    }
}

impl Plugin {
    unsafe fn load(path: &Path) -> Result<Self, String> {
        if !path.is_absolute() {
            return Err("文件路径无效".into());
        }
        // Resolve imported DLLs only from the plugin directory, the application
        // directory and System32. In particular, exclude the working directory.
        let handle = LoadLibraryExW(
            PCWSTR(wide(path).as_ptr()),
            None,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR
                | LOAD_LIBRARY_SEARCH_APPLICATION_DIR
                | LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
        .map_err(|e| e.to_string())?;
        let lib = Owned::new(handle);
        // All three exports follow native/api.h. Owned frees the library on
        // every error path, including missing exports and version mismatches.
        macro_rules! export {
            ($name:literal, $ty:ty) => {{
                let function = GetProcAddress(*lib, s!($name))
                    .ok_or(concat!("不兼容的插件版本 · ", $name))?;
                std::mem::transmute::<unsafe extern "system" fn() -> isize, $ty>(function)
            }};
        }
        let version = export!("fhv_version", unsafe extern "C" fn() -> u32);
        if version() != 2 {
            return Err("不兼容的插件版本".into());
        }
        let probe = export!("fhv_probe", Probe);
        let preview = export!("fhv_preview", Preview);
        let canon = GetProcAddress(*lib, s!("fhv_canon_assist_v1"))
            .map(|f| std::mem::transmute::<unsafe extern "system" fn() -> isize, CanonPreview>(f));
        let release = GetProcAddress(*lib, s!("fhv_canon_release_v1"))
            .map(|f| std::mem::transmute::<unsafe extern "system" fn() -> isize, CanonRelease>(f));
        // The optional extension is enabled only as a complete pair.
        let canon = release.and(canon);
        let convert = canon
            .and(GetProcAddress(*lib, s!("fhv_canon_export_v1")))
            .map(|f| std::mem::transmute::<unsafe extern "system" fn() -> isize, CanonExport>(f));
        let fingerprint = canon.and_then(|_| {
            use sha2::{Digest, Sha256};
            fs::read(path)
                .ok()
                .map(|bytes| format!("{:x}", Sha256::digest(bytes)))
        });
        Ok(Self {
            name: path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            probe,
            preview,
            canon,
            convert,
            release: canon.and(release),
            fingerprint,
            _lib: lib,
        })
    }
}

#[cfg(test)]
#[test]
fn load_built_plugin_by_absolute_path_only() {
    let profile = Path::new(env!("OUT_DIR"))
        .ancestors()
        .find(|dir| dir.file_name().is_some_and(|name| name == "build"))
        .and_then(Path::parent)
        .expect("Cargo profile directory");
    let path = profile.join("plugins/Canon.dll");
    assert!(unsafe { Plugin::load(Path::new("Canon.dll")) }.is_err());
    // build.rs produced this specific module from the in-tree V2 implementation.
    let plugin = unsafe { Plugin::load(&path) }.unwrap();
    assert_eq!(plugin.name, "Canon");
    assert!(
        plugin.convert.is_some()
            && plugin.canon.is_some()
            && plugin.release.is_some()
            && plugin.fingerprint.is_some()
    );
}

pub struct Backends {
    pub loaded: Vec<Plugin>,
    pub errors: Vec<String>,
}
impl Backends {
    pub fn new() -> Self {
        let mut paths: Vec<PathBuf> = std::env::current_exe()
            .and_then(|exe| fs::read_dir(exe.with_file_name("plugins")))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|x| x.file_type().is_ok_and(|t| t.is_file()))
            .map(|x| x.path())
            .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("dll")))
            .collect();
        paths.sort();
        let mut result = Self {
            loaded: vec![],
            errors: vec![],
        };
        for path in paths {
            // Native code is loaded only from the program's plugin directory, never from an album.
            match unsafe { Plugin::load(&path) } {
                Ok(p) => result.loaded.push(p),
                Err(e) => result.errors.push(format!("{} · {}", path.display(), e)),
            }
        }
        result
    }

    pub fn canon_id(&self) -> Option<u32> {
        self.loaded
            .iter()
            .position(|p| p.canon.is_some())
            .map(|n| n as u32 + 1)
    }

    pub fn assist(
        &self,
        path: &Path,
        req: &Request,
        options: &CanonOptions,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Option<Vec<u8>> {
        unsafe extern "C" fn cancelled(context: *const c_void) -> u32 {
            // The DLL joins all its workers before returning. The Arc held by the
            // calling task keeps this flag alive throughout the synchronous call.
            let flag = &*context.cast::<std::sync::atomic::AtomicBool>();
            flag.load(std::sync::atomic::Ordering::Relaxed) as u32
        }
        let index = self.canon_id()?;
        let process = self.loaded[index as usize - 1].canon?;
        let mut image = Image::empty();
        let mut diagnostic = [0u32; 4];
        let status = unsafe {
            process(
                wide(path).as_ptr(),
                req,
                options,
                cancelled,
                std::ptr::from_ref(cancel).cast(),
                &mut image,
                &mut diagnostic,
            )
        };
        if status != 0 || image.hdr != 0 {
            return None;
        }
        let mut bytes = image.bytes(index).ok()?;
        // Leave the standard header and RGBA pixels untouched. Only this IPC
        // command has an additional type / peak / lanes / device trailer.
        for word in diagnostic {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
        Some(bytes)
    }

    pub fn probe(&self, path: &Path, enabled: &[bool]) -> Result<Attributes, String> {
        let wide = wide(path);
        let mut out = Info::empty();
        for (plugin, active) in self.loaded.iter().zip(enabled) {
            if !active {
                continue;
            }
            if unsafe { (plugin.probe)(wide.as_ptr(), &mut out) } == 0 && out.valid() {
                let mut attrs = out.attrs(&plugin.name);
                // V2 plugins may supply geometry and XMP offsets only. Read
                // EXIF once on the index worker and cache it with the scan.
                if attrs.details == Details::default() {
                    attrs.details = details(path).unwrap_or_default();
                }
                return Ok(attrs);
            }
            out = Info::empty();
        }
        let hr = unsafe { fhv_info(wide.as_ptr(), &mut out) };
        if hr != 0 || !out.valid() {
            return Err(format!("Windows 无法读取文件信息 (0x{hr:08X})"));
        }
        let mut attrs = out.attrs("Windows");
        if crate::catalog::heif_type(&crate::catalog::ext(path)) {
            attrs.xmp = crate::metadata::heif_xmp(path);
        } else if matches!(
            crate::catalog::ext(path).as_str(),
            "jpg" | "jpeg" | "jpe" | "jfif" | "png"
        ) {
            attrs.xmp = crate::metadata::advanced::packet_region(path);
        }
        Ok(attrs)
    }

    pub fn decode(
        &self,
        path: &Path,
        req: &Request,
        enabled: &[bool],
        image_type: bool,
    ) -> Result<Vec<u8>, String> {
        if req.edge > 16384
            || req.hdr > 1
            || ((req.width == 0) != (req.height == 0))
            || (req.width > 0 && req.edge != 0)
            || req.width as u64 * req.height as u64 > 75_000_000
            || req.x.checked_add(req.width).is_none()
            || req.y.checked_add(req.height).is_none()
        {
            return Err("预览请求尺寸无效".into());
        }
        let wide = wide(path);
        if !image_type {
            return shell_preview(&wide, req);
        }
        let mut image = Image::empty();
        for (i, (plugin, active)) in self.loaded.iter().zip(enabled).enumerate() {
            if !active {
                continue;
            }
            let hr = unsafe { (plugin.preview)(wide.as_ptr(), req, &mut image, fhv_decode) };
            if hr == 0 && !image.pixels.is_null() {
                return image.bytes(i as u32 + 1);
            }
            image = Image::empty();
        }
        let hr = unsafe { fhv_decode(wide.as_ptr(), std::ptr::null(), 0, req, &mut image) };
        if hr == 0 {
            if let Ok(bytes) = image.bytes(0) {
                return Ok(bytes);
            }
        }
        // A thumbnail is not a replacement for a requested 1:1 crop.
        if req.width > 0 {
            return Err(format!("Windows 无法解码原图区域 (0x{hr:08X})"));
        }
        shell_preview(&wide, req)
    }
}

fn shell_preview(path: &[u16], req: &Request) -> Result<Vec<u8>, String> {
    if req.width > 0 {
        return Err("资源管理器预览不支持原图裁剪".into());
    }
    let mut image = Image::empty();
    let mut icon = 0;
    let hr = unsafe { fhv_shell_preview(path.as_ptr(), req.edge, &mut image, &mut icon) };
    if hr != 0 {
        return Err(format!("Windows 资源管理器预览不可用 (0x{hr:08X})"));
    }
    image.bytes(if icon == 0 {
        SHELL_THUMBNAIL
    } else {
        SHELL_ICON
    })
}

impl Image {
    pub(crate) fn empty() -> Self {
        Self {
            pixels: std::ptr::null_mut(),
            width: 0,
            height: 0,
            hdr: 0,
        }
    }
    fn bytes(&self, backend: u32) -> Result<Vec<u8>, String> {
        let count = self.width as u64 * self.height as u64;
        if self.pixels.is_null() || count == 0 || count > 75_000_000 || self.hdr > 1 {
            return Err("图像响应无效或过大".into());
        }
        let size = count as usize * if self.hdr == 1 { 8 } else { 4 };
        // Leave space for the optional 16-byte Canon diagnostic trailer, even on full-size frames.
        let mut bytes = Vec::with_capacity(32 + size);
        for n in [self.width, self.height, self.hdr, backend] {
            bytes.extend_from_slice(&n.to_le_bytes())
        }
        let data = unsafe { std::slice::from_raw_parts(self.pixels, size) };
        bytes.extend_from_slice(data);
        if self.hdr == 0 {
            for px in bytes[16..].as_chunks_mut::<4>().0 {
                px.swap(0, 2);
                if backend < SHELL_THUMBNAIL {
                    px[3] = 255;
                }
            }
        }
        Ok(bytes)
    }
}

pub fn wide(path: &Path) -> Vec<u16> {
    OsStr::new(path).encode_wide().chain([0]).collect()
}
#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Attributes {
    pub width: u32,
    pub height: u32,
    pub backend: String,
    pub pq: bool,
    pub xmp: Option<(u64, u64)>,
    pub details: Details,
}
impl Info {
    fn empty() -> Self {
        unsafe { std::mem::zeroed() }
    }
    fn valid(&self) -> bool {
        self.width > 0 && self.height > 0
    }
    fn attrs(&self, backend: &str) -> Attributes {
        Attributes {
            width: self.width,
            height: self.height,
            backend: backend.to_string(),
            pq: self.pq == 1,
            xmp: (self.xmp_length > 0).then_some((self.xmp_offset, self.xmp_length)),
            details: self.details(),
        }
    }
    fn details(&self) -> Details {
        fn string(bytes: &[u8]) -> String {
            String::from_utf8_lossy(bytes.split(|&b| b == 0).next().unwrap_or_default())
                .trim()
                .to_owned()
        }
        Details {
            camera: string(&self.camera),
            lens: string(&self.lens),
            exposure: string(&self.exposure),
            aperture: string(&self.aperture),
            iso: string(&self.iso),
            focal: string(&self.focal),
            date: string(&self.date),
        }
    }
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Details {
    camera: String,
    lens: String,
    exposure: String,
    aperture: String,
    iso: String,
    focal: String,
    date: String,
}
pub fn details(path: &Path) -> Result<Details, String> {
    let mut info = Info::empty();
    let hr = unsafe { fhv_info(wide(path).as_ptr(), &mut info) };
    if hr != 0 {
        return Err(format!("无法读取拍摄信息 (0x{hr:08X})"));
    }
    Ok(info.details())
}

type Fields = BTreeMap<String, String>;

// WIC passes bounded UTF-16 slices synchronously. Own both strings before
// returning to the decoder and never retain pointers to native metadata.
unsafe extern "C" fn collect_field(
    context: *mut c_void,
    key: *const u16,
    key_len: usize,
    value: *const u16,
    value_len: usize,
) {
    let fields = &mut *context.cast::<Fields>();
    let key = String::from_utf16_lossy(std::slice::from_raw_parts(key, key_len));
    let text = String::from_utf16_lossy(std::slice::from_raw_parts(value, value_len));
    if !text.trim().is_empty() {
        fields.insert(key, text.trim().to_owned());
    }
}

#[derive(Serialize)]
pub struct PhotoFields {
    fields: Fields,
    sidecar: Option<[String; 2]>,
}

#[tauri::command]
pub async fn metadata_fields(
    album: u64,
    id: usize,
    sidecar: bool,
    store: crate::Shared<'_>,
) -> Result<PhotoFields, String> {
    let store = store.inner().clone();
    crate::worker(move || {
        let album = store.album(album)?;
        let photo = album.entry(id)?;
        let mut fields = Fields::new();
        if let Ok(meta) = fs::symlink_metadata(&photo.path) {
            for (key, time) in [("created", meta.created()), ("modified", meta.modified())] {
                if let Some(d) = time
                    .ok()
                    .and_then(|v| v.duration_since(std::time::UNIX_EPOCH).ok())
                {
                    fields.insert(key.to_owned(), d.as_millis().to_string());
                }
            }
        }
        if photo.image {
            // A codec may be missing or support pixels only. Keep the file
            // properties and any fields already collected in either case.
            unsafe {
                fhv_metadata_fields(
                    wide(&photo.path).as_ptr(),
                    std::ptr::from_mut(&mut fields).cast(),
                    collect_field,
                );
            }
            if crate::catalog::heif_type(&crate::catalog::ext(&photo.path))
                && !fields.keys().any(|k| k.starts_with("/ifd/"))
            {
                crate::metadata::exif::heif_fields(&photo.path, &mut fields);
            }
        }
        let sidecar = if photo.image && sidecar {
            crate::metadata::sidecar_gps(&photo.path, photo.unique)
        } else {
            None
        };
        Ok(PhotoFields { fields, sidecar })
    })
    .await
}
