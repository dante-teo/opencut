use napi_derive::napi;
use std::{
    fs::{self, Metadata},
    io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

struct Entry {
    path: PathBuf,
    metadata: Metadata,
    bytes: u64,
}

fn digest(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn recipe_file(name: &str) -> bool {
    matches!(
        name.strip_suffix(".samples").unwrap_or(name),
        "media.mov" | "media.mp4" | "media.png" | "media.wav" | "media.flac"
    ) || name == "result.json"
        || (name.starts_with("result.json.") && name.ends_with(".tmp"))
}

fn beauty_file(name: &str) -> bool {
    matches!(
        name,
        "frames.sqlite"
            | "frames.sqlite-journal"
            | "frames.sqlite-shm"
            | "frames.sqlite-wal"
            | "result.json"
            | "request.json"
    ) || (name.starts_with("result.json.") && name.ends_with(".tmp"))
}

fn attempt(name: &str) -> bool {
    name.strip_prefix("attempt-").is_some_and(temp_suffix)
}

fn temp_suffix(name: &str) -> bool {
    name.len() == 6 && name.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn recipe_stage(name: &str) -> bool {
    name.strip_prefix('.')
        .and_then(|name| name.strip_suffix(".stage"))
        .is_some_and(digest)
}

fn beauty_attempt(name: &str) -> bool {
    name.strip_prefix(".attempt-")
        .and_then(|name| name.split_once('-'))
        .is_some_and(|(key, suffix)| digest(key) && temp_suffix(suffix))
}

fn contents_match(
    path: &Path,
    device: u64,
    test: impl Fn(&str, &Metadata) -> bool,
) -> io::Result<bool> {
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let metadata = fs::symlink_metadata(entry.path())?;
        if metadata.dev() != device
            || !entry
                .file_name()
                .to_str()
                .is_some_and(|name| test(name, &metadata))
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn managed_files(path: &Path, device: u64, test: fn(&str) -> bool) -> io::Result<bool> {
    contents_match(path, device, |name, info| info.is_file() && test(name))
}

fn allocated_bytes(path: &Path, info: &Metadata, device: u64) -> io::Result<u64> {
    if info.dev() != device {
        return Ok(0);
    }
    let mut bytes = info.blocks().saturating_mul(512);
    if info.is_dir() {
        for entry in fs::read_dir(path)? {
            let path = entry?.path();
            bytes = bytes.saturating_add(allocated_bytes(
                &path,
                &fs::symlink_metadata(&path)?,
                device,
            )?);
        }
    }
    Ok(bytes)
}

fn gather(root: &Path, device: u64, beauty: bool, entries: &mut Vec<Entry>) -> io::Result<u64> {
    let mut bytes = 0_u64;
    for child in fs::read_dir(root)? {
        let child = child?;
        let path = child.path();
        let metadata = fs::symlink_metadata(&path)?;
        let name = child.file_name();
        let name = name.to_str().unwrap_or_default();
        if !metadata.is_dir() || metadata.dev() != device {
            bytes = bytes.saturating_add(allocated_bytes(&path, &metadata, device)?);
            continue;
        }
        if !beauty && name == "beauty-analysis-v1" {
            bytes = bytes.saturating_add(gather(&path, device, true, entries)?);
            continue;
        }
        let size = allocated_bytes(&path, &metadata, device)?;
        bytes = bytes.saturating_add(size);
        let managed = if beauty && (digest(name) || beauty_attempt(name)) {
            managed_files(&path, device, beauty_file)?
        } else if !beauty && digest(name) {
            managed_files(&path, device, recipe_file)?
        } else if !beauty && recipe_stage(name) {
            let mut managed = true;
            for child in fs::read_dir(&path)? {
                let child = child?;
                let info = fs::symlink_metadata(child.path())?;
                if !info.is_dir()
                    || info.dev() != device
                    || !child.file_name().to_str().is_some_and(attempt)
                    || !managed_files(&child.path(), device, recipe_file)?
                {
                    managed = false;
                    break;
                }
            }
            managed
        } else {
            false
        };
        if managed {
            entries.push(Entry {
                path,
                metadata,
                bytes: size,
            });
        }
    }
    Ok(bytes)
}

fn modified(metadata: &Metadata) -> SystemTime {
    metadata.modified().unwrap_or(UNIX_EPOCH)
}

// The caller holds the recipe cache's exclusive SQLite lease throughout this pass.
fn trim(root: &Path, max_bytes: u64) -> io::Result<u64> {
    let root_info = fs::symlink_metadata(root)?;
    if !root_info.is_dir() {
        return Err(io::Error::other("OpenCut cache root must be a directory."));
    }
    let mut entries = Vec::new();
    let mut remaining = gather(root, root_info.dev(), false, &mut entries)?;
    entries.sort_unstable_by(|a, b| {
        modified(&a.metadata)
            .cmp(&modified(&b.metadata))
            .then(a.path.cmp(&b.path))
    });
    for entry in entries {
        if remaining <= max_bytes {
            break;
        }
        let current = fs::symlink_metadata(&entry.path)?;
        if current.dev() != entry.metadata.dev()
            || current.ino() != entry.metadata.ino()
            || current.ctime() != entry.metadata.ctime()
            || current.ctime_nsec() != entry.metadata.ctime_nsec()
        {
            continue;
        }
        fs::remove_dir_all(&entry.path)?;
        remaining = remaining.saturating_sub(entry.bytes);
    }
    Ok(remaining)
}

#[napi]
pub fn trim_recipe_cache(root: String, max_bytes: i64) -> napi::Result<i64> {
    let limit = u64::try_from(max_bytes)
        .map_err(|_| napi::Error::from_reason("Cache size limit must be positive."))?;
    trim(Path::new(&root), limit)
        .map(|remaining| i64::try_from(remaining).unwrap_or(i64::MAX))
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}
