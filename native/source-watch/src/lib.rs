use notify::{
    EventKind, RecommendedWatcher, RecursiveMode, Watcher,
    event::{AccessKind, AccessMode},
};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering::Relaxed},
        mpsc::{self, RecvTimeoutError, SyncSender},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub type Inputs = HashMap<PathBuf, Option<String>>;

/// The same stamp used to bind sources to a render in the Node adapter.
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

pub fn unchanged(inputs: &Inputs) -> bool {
    inputs.iter().all(|(path, stamp)| identity(path) == *stamp)
}

enum Hint {
    Wake,
    Paths(Vec<PathBuf>),
    Full,
}

#[derive(Default)]
struct Pending {
    additions: Inputs,
    retained: Option<HashSet<PathBuf>>,
    changed: HashSet<PathBuf>,
    stopped: bool,
}

/// A scoped filesystem watcher. Only its worker opens directory subscriptions
/// or probes file metadata. Callers keep authority over revision publication.
pub struct FileWatch {
    pending: Arc<Mutex<Pending>>,
    wake: SyncSender<Hint>,
    worker: Option<JoinHandle<()>>,
}

impl FileWatch {
    pub fn new(initial: Inputs, notify_change: impl Fn() + Send + 'static) -> io::Result<Self> {
        let pending = Arc::new(Mutex::new(Pending::default()));
        let input = pending.clone();
        let (wake, hints) = mpsc::sync_channel(64);
        let events = wake.clone();
        let worker = thread::Builder::new()
            .name("opencut-source-watch".into())
            .spawn(move || {
                let overflow = Arc::new(AtomicBool::new(false));
                let dropped = overflow.clone();
                let watcher =
                    notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                        let hint = match event {
                            Ok(event)
                                if event.need_rescan()
                                    || event.paths.is_empty()
                                    || event.paths.len() > 32 =>
                            {
                                Hint::Full
                            }
                            Ok(event)
                                if matches!(event.kind, EventKind::Access(kind)
                        if kind != AccessKind::Close(AccessMode::Write)) =>
                            {
                                return;
                            }
                            Ok(event) => Hint::Paths(event.paths),
                            Err(_) => Hint::Full,
                        };
                        if events.try_send(hint).is_err() {
                            dropped.store(true, Relaxed);
                        }
                    })
                    .ok();
                let permanent: HashSet<_> = initial.keys().cloned().collect();
                let mut registry = Registry::new(watcher);
                registry.add(initial);
                let mut next_full = Instant::now();
                loop {
                    let initial_hint =
                        hints.recv_timeout(next_full.saturating_duration_since(Instant::now()));
                    let mut full = overflow.swap(false, Relaxed);
                    let mut paths = HashSet::new();
                    match initial_hint {
                        Ok(first) => {
                            for hint in std::iter::once(first).chain(hints.try_iter().take(63)) {
                                match hint {
                                    Hint::Full => full = true,
                                    Hint::Paths(items) if !full => {
                                        paths.extend(items);
                                        if paths.len() > 256 {
                                            full = true;
                                            paths.clear();
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        Err(RecvTimeoutError::Timeout) => full = true,
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                    let (retained, additions) = {
                        let mut pending = input.lock().unwrap();
                        if pending.stopped {
                            break;
                        }
                        (
                            pending.retained.take(),
                            std::mem::take(&mut pending.additions),
                        )
                    };
                    if let Some(mut retained) = retained {
                        retained.extend(permanent.iter().cloned());
                        registry.retain(&retained);
                    }
                    paths.extend(additions.keys().cloned());
                    registry.add(additions);
                    full |= Instant::now() >= next_full;
                    let changes = registry.scan(if full { None } else { Some(&paths) });
                    if full {
                        registry.refresh_subscriptions();
                        next_full = Instant::now() + registry.fallback_interval();
                    }
                    if !changes.is_empty() {
                        input.lock().unwrap().changed.extend(changes);
                        notify_change();
                    }
                }
            })?;
        Ok(Self {
            pending,
            wake,
            worker: Some(worker),
        })
    }

    pub fn record(&self, path: PathBuf, observed: Option<String>) {
        self.pending
            .lock()
            .unwrap()
            .additions
            .entry(path)
            .or_insert(observed);
        let _ = self.wake.try_send(Hint::Wake);
    }

    pub fn retain(&self, paths: HashSet<PathBuf>) {
        let mut pending = self.pending.lock().unwrap();
        pending.additions.retain(|path, _| paths.contains(path));
        pending.retained = Some(paths);
        drop(pending);
        let _ = self.wake.try_send(Hint::Wake);
    }

    pub fn take_changes(&self) -> HashSet<PathBuf> {
        std::mem::take(&mut self.pending.lock().unwrap().changed)
    }

    pub fn close(&mut self) {
        self.stop();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }

    fn stop(&self) {
        self.pending.lock().unwrap().stopped = true;
        let _ = self.wake.try_send(Hint::Wake);
    }
}

impl Drop for FileWatch {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Entry {
    observed: Option<String>,
    directory: Option<PathBuf>,
}

struct Directory {
    count: usize,
    stamp: Option<(u64, u64)>,
    subscribed: bool,
}

struct Registry {
    files: BTreeMap<PathBuf, Entry>,
    directories: HashMap<PathBuf, Directory>,
    watcher: Option<RecommendedWatcher>,
}

impl Registry {
    fn new(watcher: Option<RecommendedWatcher>) -> Self {
        Self {
            files: BTreeMap::new(),
            directories: HashMap::new(),
            watcher,
        }
    }

    fn fallback_interval(&self) -> Duration {
        if self.watcher.is_some() && self.directories.values().all(|dir| dir.subscribed) {
            Duration::from_secs(1)
        } else {
            Duration::from_millis(250)
        }
    }

    fn add(&mut self, paths: Inputs) {
        for (path, observed) in paths {
            if self.files.contains_key(&path) {
                continue;
            }
            let directory = watch_parent(&path);
            if let Some(directory) = &directory {
                self.add_directory(directory);
            }
            self.files.insert(
                path,
                Entry {
                    observed,
                    directory,
                },
            );
        }
    }

    fn retain(&mut self, paths: &HashSet<PathBuf>) {
        let mut removed = Vec::new();
        self.files.retain(|path, entry| {
            if paths.contains(path) {
                true
            } else {
                removed.extend(entry.directory.take());
                false
            }
        });
        for path in removed {
            self.drop_directory(&path);
        }
    }

    fn add_directory(&mut self, path: &Path) {
        if let Some(directory) = self.directories.get_mut(path) {
            directory.count += 1;
            return;
        }
        let subscribed = self
            .watcher
            .as_mut()
            .is_some_and(|watcher| watcher.watch(path, RecursiveMode::NonRecursive).is_ok());
        self.directories.insert(
            path.to_owned(),
            Directory {
                count: 1,
                stamp: directory_identity(path),
                subscribed,
            },
        );
    }

    fn drop_directory(&mut self, path: &Path) {
        let Some(directory) = self.directories.get_mut(path) else {
            return;
        };
        directory.count -= 1;
        if directory.count == 0 {
            if directory.subscribed {
                if let Some(watcher) = self.watcher.as_mut() {
                    let _ = watcher.unwatch(path);
                }
            }
            self.directories.remove(path);
        }
    }

    fn refresh_subscriptions(&mut self) {
        let Some(watcher) = self.watcher.as_mut() else {
            return;
        };
        for (path, directory) in &mut self.directories {
            let stamp = directory_identity(path);
            if !directory.subscribed || stamp != directory.stamp {
                if directory.subscribed {
                    let _ = watcher.unwatch(path);
                }
                directory.stamp = stamp;
                directory.subscribed =
                    stamp.is_some() && watcher.watch(path, RecursiveMode::NonRecursive).is_ok();
            }
        }
    }

    fn scan(&mut self, hints: Option<&HashSet<PathBuf>>) -> Vec<PathBuf> {
        let paths: Vec<_> = if let Some(hints) = hints {
            hints
                .iter()
                .flat_map(|hint| {
                    self.files
                        .range(hint.clone()..)
                        .map(|(file, _)| file)
                        .take_while(move |file| file.starts_with(hint))
                })
                .cloned()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect()
        } else {
            self.files.keys().cloned().collect()
        };
        let mut changed = Vec::new();
        let mut moved = Vec::new();
        for path in paths {
            let entry = self.files.get_mut(&path).unwrap();
            let stamp = identity(&path);
            if stamp != entry.observed {
                entry.observed = stamp;
                changed.push(path.clone());
            }
            if entry.directory.as_deref() != path.parent() || entry.observed.is_none() {
                let parent = watch_parent(&path);
                if parent != entry.directory {
                    moved.push((entry.directory.take(), parent.clone()));
                    entry.directory = parent;
                }
            }
        }
        for (before, after) in moved {
            if let Some(after) = after {
                self.add_directory(&after);
            }
            if let Some(before) = before {
                self.drop_directory(&before);
            }
        }
        changed
    }
}

fn watch_parent(path: &Path) -> Option<PathBuf> {
    path.ancestors()
        .skip(1)
        .find(|dir| dir.is_dir())
        .map(Path::to_owned)
}

fn directory_identity(path: &Path) -> Option<(u64, u64)> {
    let metadata = fs::metadata(path).ok()?;
    metadata
        .is_dir()
        .then_some((metadata.dev(), metadata.ino()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targeted_scans_leave_unrelated_changes_for_the_fallback() {
        let root = tempfile::tempdir().unwrap();
        let parent = root.path().join("edit");
        fs::create_dir(&parent).unwrap();
        let nested = parent.join("source.ts");
        let other = root.path().join("editor.ts");
        for path in [&nested, &other] {
            fs::write(path, "before").unwrap();
        }
        let baseline = [nested.clone(), other.clone()]
            .into_iter()
            .map(|path| (path.clone(), identity(&path)))
            .collect();
        let mut registry = Registry::new(None);
        registry.add(baseline);
        for path in [&nested, &other] {
            fs::write(path, "a newer revision").unwrap();
        }
        assert_eq!(registry.scan(Some(&[parent].into())), [nested]);
        assert_eq!(registry.scan(None), [other]);
        assert!(registry.scan(None).is_empty());
    }

    #[test]
    fn atomic_saves_and_missing_imports_recover_with_bounded_subscriptions() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("edit.video.ts");
        let pending = root.path().join("replacement");
        let parent = root.path().join("new");
        let missing = parent.join("import.ts");
        fs::write(&path, "before").unwrap();
        let inputs = [(path.clone(), identity(&path)), (missing.clone(), None)].into();
        let mut registry = Registry::new(None);
        registry.add(inputs);
        assert_eq!(registry.directories.len(), 1);
        fs::write(&pending, "after the atomic write").unwrap();
        assert!(registry.scan(Some(&[pending.clone()].into())).is_empty());
        fs::rename(pending, &path).unwrap();
        assert_eq!(
            registry.scan(Some(&[path.clone()].into())).as_slice(),
            std::slice::from_ref(&path),
        );
        fs::create_dir(&parent).unwrap();
        fs::write(&missing, "a recovered import").unwrap();
        assert_eq!(registry.scan(Some(&[parent.clone()].into())), [missing]);
        assert_eq!(registry.directories.len(), 2);
        registry.retain(&[path].into());
        assert!(!registry.directories.contains_key(&parent));
    }

    #[test]
    fn scoped_watcher_delivers_changes_and_joins_on_close() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.ts");
        fs::write(&path, "before").unwrap();
        let initial = [(path.clone(), identity(&path))].into();
        let (changed, events) = mpsc::channel();
        let (gate, resume) = mpsc::channel();
        let (finished, completions) = mpsc::channel();
        let guard = Duration::from_secs(10);
        let watch = FileWatch::new(initial, move || {
            if changed.send(()).is_ok() && resume.recv().is_ok() {
                let _ = finished.send(());
            }
        })
        .unwrap();
        // On assertion failure disconnect the gate before joining the worker.
        struct Cleanup(FileWatch);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                self.0.close();
            }
        }
        let mut cleanup = Cleanup(watch);
        let release = gate;
        let watch = &mut cleanup.0;
        // Replace atomically: truncate + write can produce two distinct stamps.
        let save = |text: &str| {
            let pending = root.path().join("pending");
            fs::write(&pending, text).unwrap();
            fs::rename(pending, &path).unwrap();
        };
        save("after a change");
        events
            .recv_timeout(guard)
            .expect("first save not delivered");
        assert_eq!(watch.take_changes(), [path.clone()].into());
        save("saved during the first callback");
        assert!(watch.take_changes().is_empty());
        release.send(()).unwrap();
        events
            .recv_timeout(guard)
            .expect("queued save not delivered");
        assert_eq!(watch.take_changes(), [path].into());
        release.send(()).unwrap();
        drop(release);
        watch.close();
        assert_eq!(completions.try_iter().count(), 2);
        assert!(matches!(
            events.try_recv(),
            Err(mpsc::TryRecvError::Disconnected)
        ));
    }
}
