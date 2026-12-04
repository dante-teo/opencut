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
        if path.parent() != stage.parent()
            || !(2..=3).contains(&files.len())
            || files[1].name != "result.json"
            || files
                .get(2)
                .is_some_and(|samples| samples.name != format!("{}.samples", files[0].name))
            || !matches!(
                files[0].name.as_str(),
                "media.mov" | "media.mp4" | "media.png" | "media.wav" | "media.flac"
            )
            || !name.to_str().is_some_and(|name| {
                name.len() == 64 && name.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        {
            return Err(io::Error::other("Invalid reviewed recipe directory."));
        }
        if !fs::symlink_metadata(path)?.is_dir() {
            return Err(io::Error::other("Cache directory changed after review."));
        }
        let target = stage.join(name);
        fs::rename(path, &target)?;
        let entry = claimed.insert(target);
        if !fs::symlink_metadata(&*entry)?.is_dir() {
            return Err(io::Error::other("Cache directory changed after review."));
        }
        let names = fs::read_dir(&*entry)?.collect::<io::Result<Vec<_>>>()?;
        if names.len() != files.len() {
            return Err(io::Error::other("Cache files changed after review."));
        }
        for file in &files {
            if !file_matches(entry, file)? {
                return Err(io::Error::other("Cache files changed after review."));
            }
        }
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
