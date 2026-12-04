use napi_derive::napi;
use std::{
    fs,
    io::{self, ErrorKind},
    os::unix::fs::MetadataExt,
    path::Path,
};

#[napi(object)]
pub struct ReviewedCacheFile {
    pub name: String,
    pub identity: String,
    pub bytes: i64,
}

#[napi(object)]
pub struct CacheRemoval {
    pub removed_bytes: i64,
    pub error: Option<String>,
    pub retained_path: Option<String>,
}

fn file_matches(directory: &Path, file: &ReviewedCacheFile) -> io::Result<bool> {
    let info = fs::symlink_metadata(directory.join(&file.name))?;
    let ns =
        |seconds: i64, fraction: i64| i128::from(seconds) * 1_000_000_000 + i128::from(fraction);
    Ok(info.is_file()
        && info.nlink() == 1
        && i64::try_from(info.len()) == Ok(file.bytes)
        && file.identity
            == format!(
                "{}:{}:{}:{}:{}",
                info.dev(),
                info.ino(),
                info.len(),
                ns(info.mtime(), info.mtime_nsec()),
                ns(info.ctime(), info.ctime_nsec()),
            ))
}

fn check_reviewed_entry(path: &Path, files: &[ReviewedCacheFile]) -> io::Result<()> {
    if !fs::symlink_metadata(path)?.is_dir() {
        return Err(io::Error::other("Cache directory changed after review."));
    }
    if fs::read_dir(path)?.count() != files.len() {
        return Err(io::Error::other(
            "Cache directory contents changed after review.",
        ));
    }
    for file in files {
        if !file_matches(path, file)? {
            return Err(io::Error::other("Cache files changed after review."));
        }
    }
    Ok(())
}

fn reviewed_recipe(path: &Path, files: &[ReviewedCacheFile]) -> bool {
    let key = path.file_name().and_then(|name| name.to_str());
    key.is_some_and(|name| name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit()))
        && files.get(1).is_some_and(|file| file.name == "result.json")
        && matches!(
            files[0].name.as_str(),
            "media.mov" | "media.mp4" | "media.png" | "media.wav" | "media.flac"
        )
        && (files.len() == 2
            || (files.len() == 3 && files[2].name == format!("{}.samples", files[0].name)))
}

#[napi]
pub fn trash_reviewed_cache_entry(path: String, files: Vec<ReviewedCacheFile>) -> Option<String> {
    let path = Path::new(&path);
    let result = (|| -> io::Result<()> {
        if !reviewed_recipe(path, &files) {
            return Err(io::Error::other("Invalid reviewed recipe directory."));
        }
        check_reviewed_entry(path, &files)?;
        move_to_trash(path)
    })();
    result.err().map(|error| error.to_string())
}

#[cfg(target_os = "macos")]
fn move_to_trash(path: &Path) -> io::Result<()> {
    use trash::macos::{DeleteMethod, TrashContextExtMacos};
    let mut context = trash::TrashContext::new();
    context.set_delete_method(DeleteMethod::NsFileManager);
    context.delete(path).map_err(io::Error::other)
}

#[cfg(target_os = "linux")]
fn move_to_trash(path: &Path) -> io::Result<()> {
    trash::delete(path).map_err(io::Error::other)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn move_to_trash(_path: &Path) -> io::Result<()> {
    Err(io::Error::new(
        ErrorKind::Unsupported,
        "OS Trash is unavailable on this platform.",
    ))
}

#[napi]
pub fn remove_reviewed_cache_entry(
    path: String,
    stage: String,
    files: Vec<ReviewedCacheFile>,
) -> CacheRemoval {
    let path = Path::new(&path);
    let stage = Path::new(&stage);
    let mut result = CacheRemoval {
        removed_bytes: 0,
        error: None,
        retained_path: None,
    };
    let mut claimed = None;
    let removal = (|| -> io::Result<()> {
        let name = path
            .file_name()
            .ok_or_else(|| io::Error::other("Missing cache entry name."))?;
        if path.parent() != stage.parent() || !reviewed_recipe(path, &files) {
            return Err(io::Error::other("Invalid reviewed recipe directory."));
        }
        if !fs::symlink_metadata(path)?.is_dir() {
            return Err(io::Error::other("Cache directory changed after review."));
        }
        let target = stage.join(name);
        fs::rename(path, &target)?;
        let entry = claimed.insert(target);
        check_reviewed_entry(entry, &files)?;
        for file in files {
            fs::remove_file(entry.join(&file.name))?;
            result.removed_bytes += file.bytes;
        }
        fs::remove_dir(entry)
    })();
    if let Err(error) = removal {
        result.error = Some(error.to_string());
        if let Some(entry) = claimed {
            let missing =
                fs::symlink_metadata(path).is_err_and(|err| err.kind() == ErrorKind::NotFound);
            if !missing || fs::rename(&entry, path).is_err() {
                result.retained_path = Some(entry.to_string_lossy().into_owned());
            }
        }
    }
    result
}
