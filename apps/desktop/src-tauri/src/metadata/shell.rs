use std::{os::windows::ffi::OsStrExt, path::Path};
use windows::{
    core::{GUID, PCWSTR},
    Win32::{
        Foundation::{PROPERTYKEY, RPC_E_CHANGED_MODE},
        System::Com::{
            CoInitializeEx, CoUninitialize, StructuredStorage::PROPVARIANT, COINIT_MULTITHREADED,
        },
        UI::Shell::{
            PropertiesSystem::{
                IPropertyStore, SHGetPropertyStoreFromParsingName, GPS_HANDLERPROPERTIESONLY,
                GPS_READWRITE,
            },
            SHChangeNotify, SHCNE_UPDATEITEM, SHCNF_FLUSHNOWAIT, SHCNF_PATHW,
        },
    },
};

const RATING: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x64440492_4c8b_11d1_8b70_080036b11a03),
    pid: 9,
};
const ORIENTATION: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x14b81da1_0135_4d31_96d9_6cbfc9671a99),
    pid: 274,
};
const STARS: [u32; 6] = [0, 1, 25, 50, 75, 99];

struct Apartment(bool);
impl Drop for Apartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() }
        }
    }
}
impl Apartment {
    fn enter() -> Result<Self, String> {
        let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == RPC_E_CHANGED_MODE {
            return Ok(Self(false));
        }
        hr.ok().map_err(|e| e.to_string())?;
        Ok(Self(true))
    }
}

pub fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

fn shell_path(path: &Path) -> Vec<u16> {
    // Rust canonicalize() often returns a verbatim path. The Shell parser
    // expects ordinary drive/UNC syntax, unlike the Win32 file APIs.
    use std::path::{Component, Prefix};
    let p = wide(path);
    if let Some(Component::Prefix(prefix)) = path.components().next() {
        match prefix.kind() {
            Prefix::VerbatimDisk(_) => return p[4..].to_vec(),
            Prefix::VerbatimUNC(_, _) => {
                return [b'\\' as u16; 2]
                    .into_iter()
                    .chain(p[8..].iter().copied())
                    .collect()
            }
            _ => {}
        }
    }
    p
}

fn with_store<T>(
    path: &Path,
    writable: bool,
    f: impl FnOnce(&IPropertyStore) -> windows::core::Result<T>,
) -> Result<T, String> {
    let _com = Apartment::enter()?;
    let name = shell_path(path);
    let flags = if writable {
        GPS_READWRITE
    } else {
        GPS_HANDLERPROPERTIESONLY
    };
    let store: IPropertyStore =
        unsafe { SHGetPropertyStoreFromParsingName(PCWSTR(name.as_ptr()), None, flags) }
            .map_err(|e| format!("{} 的 Windows 属性不可用：{e}", path.display()))?;
    f(&store).map_err(|e| format!("{} 的 Windows 元数据操作失败：{e}", path.display()))
}

fn stars(raw: u32) -> Result<u8, String> {
    match raw {
        0 => Ok(0),
        1..=12 => Ok(1),
        13..=37 => Ok(2),
        38..=62 => Ok(3),
        63..=87 => Ok(4),
        88..=99 => Ok(5),
        _ => Err(format!("Windows 星级无效：{raw}")),
    }
}
pub fn read(path: &Path) -> Result<u8, String> {
    let value = with_store(path, false, |store| unsafe {
        let prop = store.GetValue(&RATING)?;
        if prop.is_empty() {
            Ok(0)
        } else {
            u32::try_from(&prop)
        }
    })?;
    stars(value)
}

fn orientation(path: &Path) -> Result<Option<u16>, String> {
    with_store(path, false, |store| unsafe {
        let prop = store.GetValue(&ORIENTATION)?;
        if prop.is_empty() {
            Ok(None)
        } else {
            Ok(Some(u16::try_from(&prop)?))
        }
    })
}

// Invoked on a staged copy only. Windows can rewrite EXIF, even on a rating edit.
pub fn write_copy(path: &Path, rating: u8) -> Result<(), String> {
    let before = orientation(path)?;
    let value = if rating == 0 {
        PROPVARIANT::default()
    } else {
        PROPVARIANT::from(STARS[rating as usize])
    };
    with_store(path, true, |store| unsafe {
        store.SetValue(&RATING, &value)?;
        store.Commit()
    })?;
    let after = orientation(path)?;
    if before != after {
        return Err("Windows 会更改照片方向字段，已取消保存".into());
    }
    Ok(())
}

pub fn notify(path: &Path) {
    let name = shell_path(path);
    unsafe {
        SHChangeNotify(
            SHCNE_UPDATEITEM,
            SHCNF_PATHW | SHCNF_FLUSHNOWAIT,
            Some(name.as_ptr().cast()),
            None,
        )
    };
}

#[cfg(test)]
#[test]
fn shell_rating_ranges() {
    for (star, raw) in STARS.into_iter().enumerate() {
        assert_eq!(stars(raw).unwrap(), star as u8);
    }
    for (v, s) in [
        (12, 1),
        (13, 2),
        (37, 2),
        (38, 3),
        (62, 3),
        (63, 4),
        (87, 4),
        (88, 5),
    ] {
        assert_eq!(stars(v).unwrap(), s);
    }
    assert!(stars(100).is_err());
}
