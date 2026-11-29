use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use std::{
    collections::{HashMap, HashSet},
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};
use tokio::sync::mpsc;

/// Matches the source stamp used by the Node/media adapter.
pub fn identity(path: &Path) -> Option<String> {
    let file = fs::metadata(path).ok()?;
    if !file.is_file() {
        return None;
    }
    let stamp = |seconds: i64, nanos: i64| i128::from(seconds) * 1_000_000_000 + i128::from(nanos);
    Some(format!(
        "{}:{}:{}:{}:{}",
        file.dev(),
        file.ino(),
        file.len(),
        stamp(file.mtime(), file.mtime_nsec()),
        stamp(file.ctime(), file.ctime_nsec()),
    ))
}

pub type Inputs = HashMap<PathBuf, Option<String>>;

pub fn unchanged(inputs: &Inputs) -> bool {
    inputs.iter().all(|(path, stamp)| identity(path) == *stamp)
}

pub struct FileWatch {
    watcher: Option<RecommendedWatcher>,
    watched: HashSet<PathBuf>,
    permanent: HashSet<PathBuf>,
    stamps: Inputs,
}

impl FileWatch {
    pub fn new(files: impl IntoIterator<Item = PathBuf>, events: mpsc::Sender<()>) -> Self {
        let watcher = notify::recommended_watcher(move |_: notify::Result<notify::Event>| {
            let _ = events.try_send(());
        })
        .ok();
        let permanent: HashSet<_> = files.into_iter().collect();
        let mut output = Self {
            watcher,
            watched: HashSet::new(),
            stamps: permanent
                .iter()
                .map(|path| (path.clone(), identity(path)))
                .collect(),
            permanent,
        };
        output.sync_directories();
        output
    }

    pub fn record(&mut self, path: PathBuf) {
        if !self.stamps.contains_key(&path) {
            self.stamps.insert(path.clone(), identity(&path));
            self.sync_directories();
        }
    }

    pub fn retain(&mut self, latest: &Inputs, last_good: &Inputs) {
        self.stamps.retain(|path, _| {
            self.permanent.contains(path)
                || latest.contains_key(path)
                || last_good.contains_key(path)
        });
        self.sync_directories();
    }

    pub fn scan(&mut self) -> bool {
        let mut changed = false;
        for (path, previous) in &mut self.stamps {
            let current = identity(path);
            if current != *previous {
                *previous = current;
                changed = true;
            }
        }
        if changed {
            self.sync_directories();
        }
        changed
    }

    fn sync_directories(&mut self) {
        let Some(watcher) = &mut self.watcher else {
            return;
        };
        let dirs: HashSet<_> = self
            .stamps
            .keys()
            .filter_map(|path| path.ancestors().skip(1).find(|dir| dir.is_dir()))
            .map(Path::to_path_buf)
            .collect();
        self.watched.retain(|path| {
            if dirs.contains(path) {
                true
            } else {
                let _ = watcher.unwatch(path);
                false
            }
        });
        for path in dirs.difference(&self.watched).cloned().collect::<Vec<_>>() {
            if watcher.watch(&path, RecursiveMode::NonRecursive).is_ok() {
                self.watched.insert(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publication_detects_atomic_saves_and_watching_recovers_from_deletion() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("definition.video.ts");
        let saved = root.path().join("atomic-save");
        fs::write(&source, "export default 1").unwrap();
        let (notification, _events) = mpsc::channel(1);
        let mut watcher = FileWatch::new([source.clone()], notification);
        let stamp = HashMap::from([(source.clone(), identity(&source))]);
        assert!(unchanged(&stamp));
        assert!(!watcher.scan());

        // The temporary editor file is irrelevant until it replaces the input.
        fs::write(&saved, "export default 2").unwrap();
        assert!(!watcher.scan());
        fs::rename(&saved, &source).unwrap();
        assert!(!unchanged(&stamp));
        assert!(watcher.scan());

        fs::remove_file(&source).unwrap();
        assert!(watcher.scan());
        fs::write(&source, "export default 3").unwrap();
        assert!(watcher.scan());
        assert!(!watcher.scan());
    }
}
