use serde::Deserialize;
use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::RwLock,
    time::{Duration, SystemTime},
};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_DELETE_ON_CLOSE,
};

const CACHE_FOLDER: &str = "FastHeifViewer";

pub fn default_root(data_dir: Option<std::ffi::OsString>) -> PathBuf {
    data_dir
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join(CACHE_FOLDER))
}

// Redirect only HTTP and code caches. WebView2's profile also holds localStorage
// (preferences and pending edits) and must stay in its original location.
pub fn set_webview_cache(args: &mut Option<String>, root: &Path, external: &str) {
    if external.contains("--disk-cache-dir")
        || args
            .as_deref()
            .unwrap_or_default()
            .contains("--disk-cache-dir")
    {
        return;
    }
    let dir = root.join("WebView2");
    let Some(path) = dir.to_str() else { return };
    if !dir.is_absolute() || path.contains('"') {
        return;
    }
    // Setting additional_browser_args replaces Wry's defaults, including autoplay.
    let args = args.get_or_insert_with(|| {
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
         --autoplay-policy=no-user-gesture-required"
            .into()
    });
    args.push_str(&format!(r#" --disk-cache-dir="{path}""#));
}

#[derive(Deserialize)]
pub struct Settings {
    location: PathBuf,
    disk: u64,
    days: u64,
}

pub struct Cache {
    default: PathBuf,
    index: RwLock<Option<Index>>,
}

struct Index {
    dir: PathBuf,
    limit: u64,
    lifetime: Option<Duration>,
    size: u64,
    files: VecDeque<(SystemTime, u64, String)>,
}

fn owned(name: &str) -> bool {
    let Some((key, suffix)) = name.split_at_checked(64) else {
        return false;
    };
    key.bytes().all(|b| b.is_ascii_hexdigit())
        && matches!(
            suffix,
            ".json"
                | "-320-0.raw"
                | "-320-1.raw"
                | "-800-0.raw"
                | "-800-1.raw"
                | "-1620-0.raw"
                | "-1620-1.raw"
        )
}

fn regular(m: &fs::Metadata) -> bool {
    m.is_file() && m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0
}

impl Index {
    fn expired(&self, date: SystemTime) -> bool {
        self.lifetime
            .is_some_and(|ttl| date.elapsed().is_ok_and(|age| age >= ttl))
    }

    // Ordered by creation of each cached result. Reading does not extend its life.
    fn trim(&mut self, reserve: u64) -> io::Result<()> {
        let mut blocked = VecDeque::new();
        let mut error = None;
        while let Some((date, size, name)) = self.files.front() {
            if self.limit != 0
                && self.size.saturating_add(reserve) <= self.limit
                && !self.expired(*date)
            {
                break;
            }
            match fs::remove_file(self.dir.join(name)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => {
                    error = Some(e);
                    blocked.push_back(self.files.pop_front().unwrap());
                }
                _ => {
                    self.size -= size;
                    self.files.pop_front();
                }
            }
        }
        for item in blocked.into_iter().rev() {
            self.files.push_front(item);
        }
        error.map_or(Ok(()), Err)
    }
}

impl Cache {
    pub fn new(default: PathBuf) -> Self {
        Self {
            default,
            index: RwLock::default(),
        }
    }

    pub fn configure(&self, settings: Settings) -> io::Result<PathBuf> {
        if !(16..=1_048_576).contains(&settings.disk) || settings.days > 3650 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let dir = if settings.location.as_os_str().is_empty() {
            self.default.join("previews-v1")
        } else {
            // A custom location is always a parent, never a directory to empty.
            if !settings.location.is_absolute() || !settings.location.is_dir() {
                return Err(io::ErrorKind::NotFound.into());
            }
            settings.location.join(CACHE_FOLDER).join("previews-v1")
        };
        fs::create_dir_all(&dir)?;
        if dir.symlink_metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        // Fail the setting change here if the destination is read-only.
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .custom_flags(FILE_FLAG_DELETE_ON_CLOSE.0)
            .open(dir.join(format!(".fhv-probe-{}", std::process::id())))?;
        let mut guard = self.index.write().unwrap();
        let mut index = Index {
            dir: dir.clone(),
            limit: settings.disk * 1024 * 1024,
            lifetime: (settings.days > 0).then(|| Duration::from_secs(settings.days * 86400)),
            size: 0,
            files: VecDeque::new(),
        };
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if !owned(&name) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if !regular(&meta) {
                continue;
            }
            index.size += meta.len();
            index.files.push_back((meta.modified()?, meta.len(), name));
        }
        index.files.make_contiguous().sort_unstable();
        index.trim(0)?;
        *guard = Some(index);
        Ok(dir)
    }

    pub fn get(&self, name: &str, max: u64) -> Option<Vec<u8>> {
        let guard = self.index.read().unwrap();
        let index = guard.as_ref()?;
        let path = index.dir.join(name);
        let meta = path.symlink_metadata().ok()?;
        if !regular(&meta) || meta.len() > max || index.expired(meta.modified().ok()?) {
            return None;
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        File::open(path)
            .ok()?
            .take(max)
            .read_to_end(&mut bytes)
            .ok()?;
        Some(bytes)
    }

    pub fn put(&self, name: String, data: &[u8]) {
        let mut guard = self.index.write().unwrap();
        let Some(index) = guard.as_mut() else { return };
        let size = data.len() as u64;
        if size > index.limit || index.trim(size).is_err() {
            return;
        }
        let path = index.dir.join(&name);
        // Never truncate an existing file or follow a link on a cache miss.
        let Ok(mut file) = File::create_new(&path) else {
            return;
        };
        let ok = file.write_all(data).is_ok();
        drop(file);
        if !ok {
            let _ = fs::remove_file(path);
            return;
        }
        index.size += size;
        index.files.push_back((SystemTime::now(), size, name));
    }

    pub fn clear(&self) -> io::Result<()> {
        if let Some(index) = self.index.write().unwrap().as_mut() {
            let limit = index.limit;
            index.limit = 0;
            let result = index.trim(0);
            index.limit = limit;
            return result;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::FileTimes;

    #[test]
    fn webview_disk_cache_keeps_profile_and_existing_args() {
        let mut args = Some("--disable-gpu".to_string());
        set_webview_cache(
            &mut args,
            Path::new(r"C:\Temp files\照片"),
            "--remote-debugging-port=23456",
        );
        set_webview_cache(&mut args, Path::new(r"C:\other"), "");
        assert_eq!(
            args.unwrap(),
            r#"--disable-gpu --disk-cache-dir="C:\Temp files\照片\WebView2""#
        );
        let mut args = None;
        set_webview_cache(&mut args, Path::new(r#"C:\bad" --flag"#), "");
        assert!(args.is_none());
        set_webview_cache(
            &mut args,
            Path::new(r"C:\Temp"),
            r"--disk-cache-dir=C:\other",
        );
        assert!(args.is_none());
        set_webview_cache(&mut args, Path::new(r"C:\Temp"), "");
        let args = args.unwrap();
        assert!(args.contains(r#"--disk-cache-dir="C:\Temp\WebView2""#));
        assert!(!args.contains("--user-data-dir"));
    }

    #[test]
    fn temp_default_preserves_data_dir_and_explicit_location() {
        let default = std::env::temp_dir().join("FastHeifViewer");
        assert_eq!(default_root(None), default);
        assert_eq!(default_root(Some("".into())), default);

        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("data");
        let cache = Cache::new(default_root(Some(data_dir.clone().into_os_string())));
        let config = |location| Settings {
            location,
            disk: 16,
            days: 0,
        };
        let dir = cache.configure(config(PathBuf::new())).unwrap();
        assert_eq!(dir, data_dir.join("previews-v1"));
        let name = "b".repeat(64) + ".json";
        cache.put(name.clone(), b"index");
        let custom = cache.configure(config(root.path().into())).unwrap();
        assert_eq!(custom, root.path().join("FastHeifViewer/previews-v1"));
        cache.clear().unwrap();
        assert_eq!(fs::read(dir.join(name)).unwrap(), b"index");
    }

    #[test]
    fn cache_location_budget_expiry_and_safe_clear() {
        let root = tempfile::tempdir().unwrap();
        let cache = Cache::new(root.path().into());
        let config = |days| Settings {
            location: root.path().into(),
            disk: 16,
            days,
        };
        let dir = cache.configure(config(0)).unwrap();
        assert_eq!(dir, root.path().join("FastHeifViewer/previews-v1"));
        let name = |suffix: &str| "a".repeat(64) + suffix;
        let old = name(".json");
        let new = name("-320-1.raw");
        let other = dir.join(name("-personal.raw"));
        fs::write(&other, b"keep").unwrap();
        cache.put(old.clone(), b"index");
        File::options()
            .write(true)
            .open(dir.join(&old))
            .unwrap()
            .set_times(
                FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(172800)),
            )
            .unwrap();
        assert_eq!(cache.get(&old, 5).unwrap(), b"index");
        cache.configure(config(1)).unwrap();
        assert!(!dir.join(&old).exists());
        cache.put(old.clone(), b"index");
        cache.put(new.clone(), &vec![1; 16 * 1024 * 1024]);
        assert!(cache.get(&old, 5).is_none());
        assert!(dir.join(&new).exists());
        assert!(cache
            .configure(Settings {
                location: other.clone(),
                ..config(1)
            })
            .is_err());
        cache.clear().unwrap();
        assert!(!dir.join(&new).exists());
        assert_eq!(fs::read(&other).unwrap(), b"keep");
    }
}
