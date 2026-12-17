mod sections;
use crate::{
    adapter::{self, Adapter, Event, Launch, Op, Output, Reply, Request},
    clip_decode::MediaAdmission,
    model::{self, Failure, Kind, Media, PROTOCOL, PublishedSnapshot, Snapshot, Version},
    revision_diff,
};
use opencut_source_watch::{self as watch, FileWatch, Inputs};
use sections::Preparation;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs, io,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{OwnedRwLockWriteGuard, mpsc, oneshot, watch as channel},
    time::{Instant, MissedTickBehavior},
};

const DEBOUNCE: Duration = Duration::from_millis(180);
const CLIP_BURST_GRACE: Duration = Duration::from_millis(100);
const LEASE: Duration = Duration::from_secs(120);
const VIEWER_TIMEOUT: Duration = Duration::from_secs(15);
const DELIVERY_LEASE: Duration = Duration::from_secs(30);
const FULL_RENDER_GRACE: Duration = Duration::from_millis(2500);
const MIN_WINDOW_LEAD_SECONDS: u64 = 5;
const MAX_CLIENTS: usize = 16;
const MAX_REVISIONS: usize = 6;
const MAX_RESOURCES: usize = 192;
const MEDIA_BYTES: u64 = 768 * 1024 * 1024;
const MAX_REVIEW_SWAP_BYTES: u64 = 2 * MEDIA_BYTES;
const STORAGE_FULL: &str =
    "Live Preview media storage is full. Close unused preview tabs or use a smaller preview size.";

pub fn opaque_id() -> io::Result<String> {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub struct Resource {
    pub path: PathBuf,
    pub kind: Kind,
    pub length: u64,
    settings: model::Settings,
    touched: Mutex<Instant>,
    modified: std::time::SystemTime,
}

impl Resource {
    pub fn intact(&self) -> bool {
        fs::metadata(&self.path).is_ok_and(|stat| {
            stat.len() == self.length && stat.modified().ok() == Some(self.modified)
        })
    }
    pub fn touch(&self) {
        *self.touched.lock().unwrap() = Instant::now();
    }
}

impl Drop for Resource {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub type Resources = Arc<Mutex<HashMap<String, Arc<Resource>>>>;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct Key {
    revision: String,
    kind: Kind,
    start: u64,
    end: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviewRequest {
    pub protocol: u8,
    pub client_id: String,
    pub request_id: u64,
    pub generation: u64,
    pub kind: Kind,
    pub frame: u64,
    // Frames the player can show while this window renders. Zero starts playback.
    pub lead_frames: Option<u64>,
    pub wait_for_full_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseRequest {
    pub protocol: u8,
    pub client_id: String,
    pub generation: Option<u64>,
    #[serde(default)]
    pub hold: Vec<String>,
    #[serde(default)]
    pub release: Vec<String>,
    #[serde(default)]
    pub close: bool,
    #[serde(default)]
    pub presence: Option<ViewerPresence>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ViewerPresence {
    displayed: Option<DisplayedFrame>,
    #[serde(default)]
    empty: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DisplayedFrame {
    selection: Option<String>,
    frame: u64,
    resource: String,
}

pub type Rejection = (u16, String);
type Answer<T> = oneshot::Sender<Result<T, Rejection>>;

pub enum Control {
    Preview(PreviewRequest, Answer<Media>),
    Lease(LeaseRequest, Answer<()>),
    Status(oneshot::Sender<Value>),
    ClipPreview {
        generation: u64,
        id: String,
        kind: ClipPreviewKind,
        answer: oneshot::Sender<Option<ClipPreview>>,
    },
    Retry,
}

#[derive(Clone, Copy)]
pub enum ClipPreviewKind {
    Thumbnail(u8),
    Waveform,
}

pub enum ClipPreviewSource {
    Thumbnail(model::ThumbnailSource, model::ThumbnailTime),
    Waveform(model::WaveformSource, f64, f64),
}

pub struct ClipPreview {
    pub source: ClipPreviewSource,
    // The adapter may release the pinned sources only after admitted decodes finish.
    _lease: Arc<()>,
}

struct Pending {
    client: String,
    id: u64,
    generation: u64,
    key: Key,
    full_deadline: Option<Instant>,
    answer: Answer<Media>,
}

impl Pending {
    fn full_deadline(&self, generation: u64, full: &Key) -> Option<Instant> {
        // Segmented requests carry a picture or window hash instead of the
        // full revision hash. Their playback grace still belongs to this build.
        self.full_deadline
            .filter(|_| self.generation == generation || self.key.revision == full.revision)
    }
}

struct Client {
    seen: Instant,
    latest: u64,
    generation: Option<u64>,
    resources: HashMap<String, Instant>,
    presence: Option<(Instant, Option<u64>, Option<Value>)>,
}

struct Active {
    id: u64,
    generation: u64,
    started: Instant,
    cancelled: Option<Instant>,
    job: Job,
    phase: ActivePhase,
    full_slot: Option<OwnedRwLockWriteGuard<()>>,
    sources: Vec<(Arc<Resource>, u64)>,
}

impl Active {
    fn protected_full(&self, review: bool) -> bool {
        matches!(self.job, Job::Render(RenderJob::Full(_))) && (review || !self.sources.is_empty())
    }

    async fn cancel(&mut self, adapter: &mut AdapterState) -> io::Result<()> {
        if self.cancelled.is_some() {
            return Ok(());
        }
        self.cancelled = Some(Instant::now());
        if !matches!(self.phase, ActivePhase::Adapter) {
            return Ok(());
        }
        let AdapterState::Running(adapter) = adapter else {
            return Err(io::Error::other("Active preview has no adapter."));
        };
        adapter
            .send(&Request {
                protocol: PROTOCOL,
                request_id: self.id,
                generation: self.generation,
                op: Op::Cancel,
                pictures: vec![],
                start: 0,
                end: 0,
            })
            .await
    }
}

enum ActivePhase {
    Adapter,
    Verifying {
        event: Box<Event>,
        inputs: tokio::task::JoinHandle<bool>,
    },
}

enum Job {
    Evaluate,
    Resolve,
    Render(RenderJob),
    Release,
}

enum RenderJob {
    Interactive(Pending),
    Warm(Key),
    Full(Key),
}

impl Job {
    fn op(&self) -> Op {
        match self {
            Self::Evaluate => Op::Evaluate,
            Self::Resolve => Op::Resolve,
            Self::Render(render) => match render.key().kind {
                Kind::Frame => Op::Frame,
                Kind::Window => Op::Window,
                Kind::Full => Op::Full,
            },
            Self::Release => Op::Release,
        }
    }

    fn range(&self) -> (u64, u64) {
        match self {
            Self::Render(render) => (render.key().start, render.key().end),
            _ => (0, 0),
        }
    }
}

impl RenderJob {
    fn key(&self) -> &Key {
        match self {
            Self::Interactive(Pending { key, .. }) | Self::Warm(key) | Self::Full(key) => key,
        }
    }
}

struct Resolved {
    plan: Preparation,
    version: Version,
    inputs: Inputs,
    handle: bool,
    full: FullPlayback,
    clip_leases: Arc<()>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FullPlayback {
    Pending,
    WaitingForStorage(u64),
    Attempted,
}

enum Registration {
    Stored,
    NoSpace(u64),
}

enum AdapterState {
    Running(Box<Adapter>),
    Stopping {
        restart: bool,
        task: tokio::task::JoinHandle<Option<Active>>,
    },
    Draining {
        restart: bool,
    },
    Cleaning {
        restart: bool,
        task: tokio::task::JoinHandle<io::Result<()>>,
    },
    CleanupFailed,
    Offline,
}

#[derive(Serialize)]
pub struct EditRevision {
    before: Arc<model::Timeline>,
    version: Version,
}

type EditReceiver = mpsc::UnboundedReceiver<Arc<EditRevision>>;

#[derive(Clone, Default)]
pub struct EditStreams(Arc<Mutex<Vec<mpsc::UnboundedSender<Arc<EditRevision>>>>>);

impl EditStreams {
    pub fn subscribe(&self) -> EditReceiver {
        let (sender, receiver) = mpsc::unbounded_channel();
        let mut streams = self.0.lock().unwrap();
        streams.retain(|stream| !stream.is_closed());
        streams.push(sender);
        receiver
    }

    fn send(&self, edit: EditRevision) {
        let edit = Arc::new(edit);
        self.0
            .lock()
            .unwrap()
            .retain(|stream| stream.send(edit.clone()).is_ok());
    }
}

pub struct Session {
    launch: Launch,
    snapshot: Snapshot,
    updates: channel::Sender<Arc<PublishedSnapshot>>,
    edits: EditStreams,
    edit_base: Option<Version>,
    resources: Resources,
    admission: Arc<MediaAdmission>,
    background_after: Instant,
    cache: HashMap<Key, String>,
    pictures: HashMap<String, Key>,
    clients: HashMap<String, Client>,
    queue: Vec<Pending>,
    warm: Option<(u64, Key)>,
    revisions: BTreeMap<u64, Resolved>,
    release: Vec<u64>,
    active: Option<Active>,
    background: Option<Active>,
    adapter: AdapterState,
    watcher: FileWatch,
    inputs: Inputs,
    last_inputs: Inputs,
    dirty: Option<Instant>,
    resolving: bool,
    next_id: u64,
    adapter_error: Option<Failure>,
    timings: bool,
    source_revision: u64,
    build_source_revision: u64,
    successful_build: Option<u64>,
    recording: bool,
}

pub struct Service {
    pub updates: channel::Receiver<Arc<PublishedSnapshot>>,
    pub edits: EditStreams,
    pub resources: Resources,
    pub admission: Arc<MediaAdmission>,
    pub controls: mpsc::Sender<Control>,
    pub shutdown: oneshot::Sender<()>,
    pub task: tokio::task::JoinHandle<()>,
}

impl Session {
    pub fn start(
        launch: Launch,
        paths: Vec<PathBuf>,
        session_id: String,
        recording: bool,
        review: bool,
    ) -> io::Result<Service> {
        let (mut session, changes) = Self::new(launch, paths, session_id)?;
        session.recording = recording;
        session.snapshot.review = review;
        session.publish();
        session.adapter = AdapterState::Running(Box::new(Adapter::start(&session.launch)?));
        let updates = session.updates.subscribe();
        let edits = session.edits.clone();
        let resources = session.resources.clone();
        let admission = session.admission.clone();
        let (controls, control_rx) = mpsc::channel(64);
        let (shutdown, stop) = oneshot::channel();
        let task = tokio::spawn(session.run(control_rx, changes, stop));
        Ok(Service {
            updates,
            edits,
            resources,
            admission,
            controls,
            shutdown,
            task,
        })
    }

    fn new(
        launch: Launch,
        paths: Vec<PathBuf>,
        session_id: String,
    ) -> io::Result<(Self, mpsc::Receiver<()>)> {
        let snapshot = Snapshot {
            review: false,
            protocol: PROTOCOL,
            session_id,
            generation: 0,
            candidate: None,
            last_good: None,
            error: None,
        };
        let (updates, _) = channel::channel(snapshot.publication());
        let (notify, changes) = mpsc::channel(1);
        let stamps = paths
            .into_iter()
            .map(|path| {
                let stamp = watch::identity(&path);
                (path, stamp)
            })
            .collect();
        let session = Self {
            adapter: AdapterState::Offline,
            launch,
            snapshot,
            updates,
            edits: EditStreams::default(),
            edit_base: None,
            resources: Resources::default(),
            admission: Arc::default(),
            background_after: Instant::now(),
            cache: HashMap::new(),
            pictures: HashMap::new(),
            clients: HashMap::new(),
            queue: Vec::new(),
            warm: None,
            revisions: BTreeMap::new(),
            release: Vec::new(),
            active: None,
            background: None,
            source_revision: 1,
            build_source_revision: 0,
            successful_build: None,
            recording: false,
            watcher: FileWatch::new(stamps, move || {
                let _ = notify.try_send(());
            })?,
            inputs: Inputs::new(),
            last_inputs: Inputs::new(),
            dirty: Some(Instant::now()),
            resolving: false,
            next_id: 0,
            adapter_error: None,
            timings: std::env::var_os("OPENCUT_LIVE_TIMINGS").is_some(),
        };
        Ok((session, changes))
    }

    async fn run(
        mut self,
        mut controls: mpsc::Receiver<Control>,
        mut changes: mpsc::Receiver<()>,
        mut shutdown: oneshot::Receiver<()>,
    ) {
        let mut tick = tokio::time::interval(Duration::from_millis(400));
        tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let admission = self.admission.clone();
        loop {
            if let Err(error) = self.dispatch().await {
                self.adapter_failed(error);
            }
            let now = Instant::now();
            let deadline = self
                .dirty
                .into_iter()
                .chain([self.background_after])
                .chain(
                    self.queue
                        .iter()
                        .filter_map(|request| request.full_deadline),
                )
                .filter(|deadline| *deadline > now)
                .min();
            let outcome = tokio::select! {
                biased;
                _ = &mut shutdown => break,
                event = receive(&mut self.adapter) => event.and_then(|reply| self.reply(reply)),
                value = controls.recv() => match value {
                    Some(control) => self.control(control).await,
                    None => break,
                },
                Some(()) = changes.recv() => self.notice_source_changes().await,
                (job, result) = verify_inputs(&mut self.background) => self.complete_verification(job, result).await,
                (job, result) = verify_inputs(&mut self.active) => self.complete_verification(job, result).await,
                _ = admission.clip_activity() => {
                    self.background_after = self.background_after.max(Instant::now() + CLIP_BURST_GRACE);
                    Ok(())
                },
                _ = tick.tick() => self.maintain().await,
                _ = wait_deadline(deadline) => Ok(()),
            };
            if let Err(error) = outcome {
                self.adapter_failed(error);
            }
        }
        match std::mem::replace(&mut self.adapter, AdapterState::Offline) {
            AdapterState::Running(adapter) => adapter.stop().await,
            AdapterState::Stopping { task, .. } => {
                let _ = task.await;
            }
            AdapterState::Cleaning { task, .. } => {
                let _ = task.await;
            }
            _ => {}
        }
        self.resources.lock().unwrap().clear();
        let mut watcher = self.watcher;
        let _ = tokio::task::spawn_blocking(move || watcher.close()).await;
    }

    fn publish(&self) {
        self.updates.send_replace(self.snapshot.publication());
    }

    fn report(&mut self, generation: u64, message: String, retryable: bool) {
        let message = message.chars().take(12_000).collect();
        self.snapshot.error = Some(Failure {
            generation,
            message,
            retryable,
        });
        self.publish();
    }

    async fn notice_source_changes(&mut self) -> io::Result<()> {
        if !self.watcher.take_changes().is_empty() {
            // A queued recovery build may still target the last observed source revision.
            if self.dirty.is_some()
                && self.active.is_none()
                && self.source_revision > self.build_source_revision
            {
                self.dirty = Some(Instant::now() + DEBOUNCE);
            } else {
                self.source_changed().await?;
            }
        }
        Ok(())
    }

    fn retain_source_watches(&self) {
        self.watcher.retain(
            self.inputs
                .keys()
                .chain(self.last_inputs.keys())
                .cloned()
                .collect(),
        );
    }

    async fn source_changed(&mut self) -> io::Result<()> {
        self.source_revision += 1;
        self.invalidate().await
    }

    async fn invalidate(&mut self) -> io::Result<()> {
        self.dirty = Some(Instant::now() + DEBOUNCE);
        self.resolving = false;
        self.warm = None;
        if let Some(candidate) = self.snapshot.candidate.take() {
            if candidate.revision.is_none() {
                self.release.push(candidate.generation);
            }
            self.publish();
        }
        for active in [&mut self.active, &mut self.background]
            .into_iter()
            .flatten()
        {
            if active.generation == self.snapshot.generation && !matches!(active.job, Job::Release)
            {
                active.cancel(&mut self.adapter).await?;
            }
        }
        Ok(())
    }

    async fn cancel_foreground(&mut self) -> io::Result<()> {
        if let Some(active) = &mut self.active {
            active.cancel(&mut self.adapter).await?;
        }
        Ok(())
    }

    // A damaged file must not suppress a retry or leave stale readiness.
    fn prune_media(&mut self) {
        let mut files = self.resources.lock().unwrap();
        let broken: HashSet<_> = files
            .iter()
            .filter(|(_, f)| !f.intact())
            .map(|(id, _)| id.clone())
            .collect();
        if !broken.is_empty() {
            for rev in self.revisions.values_mut() {
                for section in &rev.plan.sections {
                    if self
                        .cache
                        .get(&section.window())
                        .is_some_and(|id| broken.contains(id))
                    {
                        rev.plan.attempted.remove(&section.start);
                    }
                }
            }
            files.retain(|id, _| !broken.contains(id));
        }
        self.cache.retain(|_, id| files.contains_key(id));
        self.pictures.retain(|_, key| self.cache.contains_key(key));
        for revision in self.revisions.values_mut() {
            if revision
                .version
                .full
                .as_ref()
                .is_some_and(|m| !files.contains_key(&m.resource))
            {
                revision.version.full = None;
                revision.full = FullPlayback::Pending;
            }
        }
        let mut changed = false;
        for v in [&mut self.snapshot.candidate, &mut self.snapshot.last_good]
            .into_iter()
            .flatten()
        {
            if v.full
                .as_ref()
                .is_some_and(|m| !files.contains_key(&m.resource))
            {
                v.full = None;
                changed = true;
            }
        }
        drop(files);
        if changed {
            self.publish()
        }
    }

    async fn maintain(&mut self) -> io::Result<()> {
        self.clients
            .retain(|_, client| client.seen.elapsed() < LEASE);
        let now = Instant::now();
        for client in self.clients.values_mut() {
            client.resources.retain(|_, expires| *expires > now);
        }
        if self.snapshot.review {
            let mut resources = self.resources.lock().unwrap();
            if resources.values().map(|file| file.length).sum::<u64>() > MEDIA_BYTES
                && reserve(&mut resources, &self.protected_resources(), 0, MEDIA_BYTES)
            {
                self.cache.retain(|_, id| resources.contains_key(id));
            }
        }
        self.prune_media();
        self.trim_revisions();
        self.finish_adapter_cleanup().await;
        if [&self.active, &self.background]
            .into_iter()
            .flatten()
            .any(|active| {
                matches!(active.phase, ActivePhase::Adapter)
                    && active
                        .cancelled
                        .is_some_and(|since| since.elapsed() > Duration::from_secs(6))
            })
        {
            return Err(io::Error::other("Preview adapter did not cancel its task."));
        }
        if self
            .active
            .as_ref()
            .is_some_and(|active| match &active.job {
                Job::Render(RenderJob::Interactive(request)) => {
                    request.answer.is_closed()
                        && (request.key.kind != Kind::Window
                            || self.revisions[&request.generation].plan.sections.is_empty())
                }
                _ => false,
            })
        {
            self.cancel_foreground().await?;
        }
        Ok(())
    }

    fn trim_revisions(&mut self) {
        // Always retain the latest presentable and candidate handles. A browser
        // can pin a previous revision for additional requests while paused there.
        let background = self.background.as_ref().map(|job| job.generation);
        let active = self.active.as_ref().map(|job| job.generation);
        let good = self
            .snapshot
            .last_good
            .as_ref()
            .map(|version| version.generation);
        let candidate = self
            .snapshot
            .candidate
            .as_ref()
            .map(|version| version.generation);
        let clients = &self.clients;
        let queue = &self.queue;
        self.revisions.retain(|generation, revision| {
            let keep = Some(*generation) == good
                || Some(*generation) == candidate
                || Some(*generation) == background
                || Some(*generation) == active
                || Arc::strong_count(&revision.clip_leases) > 1
                || clients
                    .values()
                    .any(|client| client.generation == Some(*generation))
                || queue
                    .iter()
                    .any(|request| request.generation == *generation);
            if !keep && revision.handle {
                self.release.push(*generation);
            }
            keep
        });
    }

    async fn dispatch(&mut self) -> io::Result<()> {
        if !matches!(self.adapter, AdapterState::Running(_)) {
            return Ok(());
        }
        self.queue.retain(|request| !request.answer.is_closed());
        let mut index = 0;
        while index < self.queue.len() {
            let request = &self.queue[index];
            let full = self.ready_full_key(request);
            if full.is_some() || self.lookup(&request.key).is_some() {
                let request = self.queue.remove(index);
                let generation = request.generation;
                self.deliver(request, full);
                self.presentable(generation);
            } else {
                index += 1;
            }
        }
        // Only speculative sections can share the adapter. Move the first
        // to the background slot and use the same policy to refill the other.
        self.dispatch_one().await?;
        if self.background.is_none()
            && self.active.as_ref().is_some_and(|a| {
                matches!(a.job, Job::Render(RenderJob::Warm(_)))
                    && self.revisions[&a.generation].plan.parallel
                    && a.cancelled.is_none()
            })
        {
            self.background = self.active.take();
            self.dispatch_one().await?;
        }
        Ok(())
    }

    async fn dispatch_one(&mut self) -> io::Result<()> {
        if self.background.is_some()
            && (self.dirty.is_some() || !self.release.is_empty() || self.resolving)
        {
            return Ok(());
        }
        if let Some(active) = &self.active {
            // A packet join is short. A fallback re-render must yield to
            // uncached interactive work even on a segmented timeline.
            if active.protected_full(self.snapshot.review) {
                return Ok(());
            }
            if active.full_slot.is_some() && self.admission.clips_requested() {
                return self.cancel_foreground().await;
            }
            if let Job::Render(RenderJob::Full(full)) = &active.job {
                let now = Instant::now();
                if active.cancelled.is_none()
                    && self.queue.iter().any(|request| {
                        !request.answer.is_closed()
                            && request
                                .full_deadline(active.generation, full)
                                .is_some_and(|deadline| deadline <= now)
                            && self.lookup(&request.key).is_none()
                    })
                {
                    return self.cancel_foreground().await;
                }
            }
            return Ok(());
        }
        self.warm =
            self.warm.take().filter(|(generation, key)| {
                self.snapshot.candidate.as_ref().is_some_and(|version| {
                    version.generation == *generation && version.full.is_none()
                }) && self.lookup(key).is_none()
            });
        let (job, generation, full_slot) = if let Some(generation) = self.release.pop() {
            (Job::Release, generation, None)
        } else if let Some(deadline) = self.dirty {
            if deadline > Instant::now() {
                return Ok(());
            }
            self.dirty = None;
            self.trim_revisions();
            self.snapshot.generation += 1;
            self.build_source_revision = self.source_revision;
            self.snapshot.error = None;
            self.inputs.clear();
            self.publish();
            (Job::Evaluate, self.snapshot.generation, None)
        } else if self.resolving {
            self.resolving = false;
            (Job::Resolve, self.snapshot.generation, None)
        } else if let Some(index) = self
            .queue
            .iter()
            .position(|entry| entry.key.kind == Kind::Frame)
            .or_else(|| self.queue.iter().position(|e| !self.preparing(&e.key)))
        {
            let request = self.queue.remove(index);
            let generation = request.generation;
            if !self
                .revisions
                .get(&generation)
                .is_some_and(|revision| revision.handle)
            {
                reject(
                    request.answer,
                    409,
                    "That preview revision is no longer available.",
                );
                return Ok(());
            }
            (
                Job::Render(RenderJob::Interactive(request)),
                generation,
                None,
            )
        } else if self.recording {
            return Ok(());
        } else if let Some((generation, key)) = self.warm.take() {
            (Job::Render(RenderJob::Warm(key)), generation, None)
        } else if let Some((generation, key)) = self.next_section() {
            // Let the initial still take the foreground slot before filling
            // both lanes. Background work is independent of any viewer.
            if self.revisions[&generation].plan.attempted.is_empty()
                && self.revisions[&generation].plan.focus == 0
                && Instant::now() < self.background_after
            {
                return Ok(());
            }
            (Job::Render(RenderJob::Warm(key)), generation, None)
        } else if self.background.is_some() {
            return Ok(());
        } else if let Some((full, generation, permit)) = self.next_full_render() {
            (full, generation, Some(permit))
        } else {
            return Ok(());
        };
        let id = self.next_id + 1;
        self.next_id = id;
        let (start, end) = job.range();
        let sources = self.picture_sources(generation, &job);
        let request = Request {
            protocol: PROTOCOL,
            request_id: id,
            generation,
            op: job.op(),
            pictures: sources
                .iter()
                .map(|(file, frames)| adapter::Picture {
                    path: file.path.clone(),
                    frames: *frames,
                })
                .collect(),
            start,
            end,
        };
        if let Job::Render(render) = &job {
            if render.key().kind == Kind::Window {
                let plan = &mut self.revisions.get_mut(&generation).unwrap().plan;
                if !plan.sections.is_empty() {
                    plan.attempted.insert(start);
                }
            }
        }
        self.active = Some(Active {
            sources,
            id,
            generation,
            started: Instant::now(),
            cancelled: None,
            job,
            phase: ActivePhase::Adapter,
            full_slot,
        });
        let AdapterState::Running(adapter) = &mut self.adapter else {
            unreachable!("only a running adapter can receive work");
        };
        adapter.send(&request).await
    }

    fn next_full_render(&mut self) -> Option<(Job, u64, OwnedRwLockWriteGuard<()>)> {
        let version = self
            .snapshot
            .candidate
            .as_ref()
            .or(self.snapshot.last_good.as_ref())?;
        let generation = version.generation;
        let resolved = self.revisions.get(&generation)?;
        if !resolved.handle || resolved.full == FullPlayback::Attempted {
            return None;
        }
        let key = make_key(version, Kind::Full, 0, None)?;
        if let [section] = resolved.plan.sections.as_slice() {
            let window = section.window();
            if let Some((id, _)) = self.lookup(&window) {
                self.cache.insert(key.clone(), id);
            }
        }
        let cached = self.lookup(&key).is_some();
        if !cached {
            if Instant::now() < self.background_after {
                return None;
            }
            if let FullPlayback::WaitingForStorage(bytes) = resolved.full {
                let resources = self.resources.lock().unwrap();
                let limit = self.storage_limit(&resources, Kind::Full);
                if !can_reserve(&resources, &self.protected_resources(), bytes, limit) {
                    return None;
                }
            }
        }
        if cached {
            self.revisions.get_mut(&generation)?.full = FullPlayback::Attempted;
            self.finish_full(generation, &key);
            return None;
        }
        let permit = self.admission.try_full_playback()?;
        self.revisions.get_mut(&generation)?.full = FullPlayback::Attempted;
        Some((Job::Render(RenderJob::Full(key)), generation, permit))
    }

    fn reply(&mut self, reply: Reply) -> io::Result<()> {
        let background = self
            .background
            .as_ref()
            .is_some_and(|a| a.id == reply.request_id);
        let slot = if background {
            &mut self.background
        } else {
            &mut self.active
        };
        let Some(active) = slot else {
            return Ok(());
        };
        if reply.generation != active.generation
            || reply.request_id != active.id
            || !matches!(active.phase, ActivePhase::Adapter)
        {
            return Err(io::Error::other(
                "Preview adapter answered an unexpected request.",
            ));
        }
        if let Event::Input { path, identity } = reply.event {
            if active.cancelled.is_none() && active.generation == self.snapshot.generation {
                self.watcher.record(path.clone(), identity.clone());
                self.inputs.entry(path).or_insert(identity);
            }
            return Ok(());
        }
        // The adapter replies only after its job has stopped. Publication
        // checks can continue while the slot serves another clip codec.
        drop(active.full_slot.take());
        if active.cancelled.is_none()
            && active.generation == self.snapshot.generation
            && !matches!(active.job, Job::Release)
            && self.dirty.is_none()
        {
            let inputs = self.inputs.clone();
            active.phase = ActivePhase::Verifying {
                event: Box::new(reply.event),
                inputs: tokio::task::spawn_blocking(move || watch::unchanged(&inputs)),
            };
            return Ok(());
        }
        let active = slot.take().unwrap();
        self.complete_reply(active, reply.event)
    }

    async fn complete_verification(
        &mut self,
        mut active: Active,
        result: io::Result<bool>,
    ) -> io::Result<()> {
        let ActivePhase::Verifying { event, .. } =
            std::mem::replace(&mut active.phase, ActivePhase::Adapter)
        else {
            unreachable!("verification completion belongs to the verifying phase");
        };
        match result {
            Ok(false) if active.cancelled.is_none() => {
                self.discard(&active);
                self.watcher.take_changes();
                self.source_changed().await
            }
            Ok(_) => self.complete_reply(active, *event),
            Err(error) => {
                self.discard(&active);
                Err(error)
            }
        }
    }

    fn complete_reply(&mut self, active: Active, event: Event) -> io::Result<()> {
        if self.timings && !matches!(active.job, Job::Release) {
            eprintln!(
                "Live Preview {} {:?} {}ms{}",
                active.generation,
                active.job.op(),
                active.started.elapsed().as_millis(),
                if active.cancelled.is_some() {
                    " cancelled"
                } else {
                    ""
                },
            );
        }
        if active.cancelled.is_some() {
            self.discard(&active);
            if let Job::Render(RenderJob::Interactive(request)) = active.job {
                let still_current = self
                    .clients
                    .get(&request.client)
                    .is_some_and(|client| client.latest == request.id);
                if self.dirty.is_none() && still_current && !request.answer.is_closed() {
                    self.queue.push(request);
                }
            }
            return Ok(());
        }
        // FFmpeg has closed its inputs. Admission may reclaim them for the
        // joined video now, while respecting leases held by other readers.
        drop(active.sources);
        let generation = active.generation;
        match (active.job, event) {
            (
                Job::Evaluate,
                Event::Done {
                    result: Some(Output::Declared { timeline, empty }),
                },
            ) => {
                debug_assert!(!empty || timeline.frame_count == 0);
                let version = self.version(generation, timeline, None);
                self.snapshot.candidate = Some(version);
                self.resolving = true;
                self.publish();
            }
            (
                Job::Resolve,
                Event::Done {
                    result:
                        Some(Output::Resolved {
                            timeline,
                            revision,
                            sections,
                            parallel,
                            can_join,
                        }),
                },
            ) => {
                self.trim_revisions();
                if self.revisions.len() >= MAX_REVISIONS {
                    self.release.push(generation);
                    self.snapshot.candidate = None;
                    self.report(
                        generation,
                        "Too many earlier revisions are open in this session.".into(),
                        true,
                    );
                    return Ok(());
                }
                let version = self.version(generation, timeline, Some(revision));
                let plan = self.plan_sections(sections, parallel, can_join);
                self.revisions.insert(
                    generation,
                    Resolved {
                        plan,
                        version: version.clone(),
                        inputs: self.inputs.clone(),
                        handle: true,
                        full: FullPlayback::Pending,
                        clip_leases: Arc::new(()),
                    },
                );
                self.reuse_sections(generation);
                self.snapshot.candidate = Some(version.clone());
                self.publish_edit(&version);
                // Give the browser a chance to request the new revision's
                // visible clip media before starting speculative playback.
                self.background_after = Instant::now() + CLIP_BURST_GRACE;
                self.successful_build = Some(generation);
                self.retain_source_watches();
                if !self.recording && version.timeline.frame_count == 0 {
                    self.presentable(generation);
                }
                self.publish();
            }
            (
                Job::Render(render),
                Event::Done {
                    result: Some(Output::Media(settings)),
                },
            ) => self.finish_render(active.id, generation, render, settings),
            (Job::Release, Event::Done { .. }) => {}
            (job, Event::Error { cancelled, message }) => {
                if self.timings {
                    eprintln!("Preview task failed: {message}");
                }
                match job {
                    Job::Evaluate | Job::Resolve => {
                        self.release.push(generation);
                        self.snapshot.candidate = None;
                        self.retain_source_watches();
                    }
                    Job::Render(render) => {
                        self.remove_output(active.id, render.key().kind);
                        match render {
                            RenderJob::Interactive(request) => {
                                reject(request.answer, 422, &message)
                            }
                            RenderJob::Full(_) => {}
                            _ => return Ok(()),
                        }
                    }
                    Job::Release => {}
                }
                if !cancelled {
                    if generation == self.snapshot.generation {
                        self.adapter_error = None;
                    }
                    self.report(generation, message, true);
                }
            }
            _ => {
                return Err(io::Error::other(
                    "Unexpected response from the preview adapter.",
                ));
            }
        }
        Ok(())
    }

    fn version(
        &self,
        generation: u64,
        timeline: model::Timeline,
        revision: Option<String>,
    ) -> Version {
        let old = self.snapshot.last_good.as_ref();
        Version {
            generation,
            diff: Arc::new(revision_diff::diff(
                old.map(|version| version.timeline.as_ref()),
                &timeline,
            )),
            base_generation: old.map(|version| version.generation),
            revision,
            timeline: Arc::new(timeline),
            full: None,
        }
    }

    fn publish_edit(&mut self, version: &Version) {
        let Some(base) = self.edit_base.replace(version.clone()) else {
            return;
        };
        let mut edit = version.clone();
        if edit.base_generation != Some(base.generation) {
            edit.base_generation = Some(base.generation);
            edit.diff = Arc::new(revision_diff::diff(
                Some(base.timeline.as_ref()),
                &edit.timeline,
            ));
        }
        let diff = &edit.diff;
        if !diff.items.is_empty() || !diff.tracks.is_empty() || diff.markers || diff.settings {
            self.edits.send(EditRevision {
                before: base.timeline,
                version: edit,
            });
        }
    }

    fn presentable(&mut self, generation: u64) {
        if self
            .snapshot
            .candidate
            .as_ref()
            .is_some_and(|version| version.generation == generation)
        {
            let resolved = &self.revisions[&generation];
            self.adapter_error = None;
            if self.snapshot.last_good.as_ref().is_some_and(|version| {
                version.generation == generation
                    && version.full.is_some() == resolved.version.full.is_some()
            }) && self.snapshot.error.is_none()
            {
                return;
            }
            self.snapshot.last_good = Some(resolved.version.clone());
            self.last_inputs = resolved.inputs.clone();
            self.retain_source_watches();
            if self
                .snapshot
                .error
                .as_ref()
                .is_some_and(|error| error.generation == generation)
            {
                self.snapshot.error = None;
            }
            self.publish();
        }
    }

    fn finish_render(
        &mut self,
        id: u64,
        generation: u64,
        render: RenderJob,
        settings: model::Settings,
    ) {
        let restored = settings.restored;
        let message = match self.register(id, generation, render.key(), settings) {
            Ok(Registration::Stored) => {
                if render.key().kind == Kind::Window {
                    if restored {
                        self.revisions.get_mut(&generation).unwrap().plan.disk_hits += 1;
                    }
                    self.reuse_sections(generation);
                }
                match render {
                    RenderJob::Interactive(request) => {
                        self.deliver(request, None);
                        self.presentable(generation);
                    }
                    RenderJob::Warm(_) => self.presentable(generation),
                    RenderJob::Full(key) => self.finish_full(generation, &key),
                }
                return;
            }
            Ok(Registration::NoSpace(bytes)) => {
                if matches!(render, RenderJob::Full(_)) && bytes <= MEDIA_BYTES {
                    if let Some(revision) = self.revisions.get_mut(&generation) {
                        revision.full = FullPlayback::WaitingForStorage(bytes);
                    }
                }
                STORAGE_FULL.to_owned()
            }
            Err(error) => error.to_string(),
        };
        if let RenderJob::Interactive(request) = render {
            reject(request.answer, 507, &message);
            self.report(generation, message, true);
        } else if self.snapshot.review && matches!(render, RenderJob::Full(_)) {
            self.report(generation, message, true);
        }
    }

    fn discard(&mut self, active: &Active) {
        match &active.job {
            Job::Evaluate | Job::Resolve => self.release.push(active.generation),
            Job::Render(render) => {
                self.remove_output(active.id, render.key().kind);
                if render.key().kind == Kind::Window {
                    if let Some(revision) = self.revisions.get_mut(&active.generation) {
                        revision.plan.attempted.remove(&render.key().start);
                    }
                }
                if matches!(render, RenderJob::Full(_)) {
                    if let Some(revision) = self.revisions.get_mut(&active.generation) {
                        revision.full = FullPlayback::Pending;
                    }
                }
            }
            Job::Release => {}
        }
    }

    fn remove_output(&self, id: u64, kind: Kind) {
        let _ = fs::remove_file(adapter::output_path(
            &self.launch.directory,
            id,
            kind.extension(),
        ));
    }

    fn adapter_failed(&mut self, error: io::Error) {
        let previous = std::mem::replace(&mut self.adapter, AdapterState::Offline);
        let AdapterState::Running(adapter) = previous else {
            self.adapter = previous;
            return;
        };
        let active = self.active.take();
        if let Some(background) = self.background.take() {
            self.discard(&background)
        }
        let restart = self.adapter_error.is_none();
        self.adapter = AdapterState::Stopping {
            restart,
            task: tokio::spawn(async move {
                adapter.stop().await;
                active
            }),
        };
        for revision in self.revisions.values_mut() {
            revision.handle = false;
        }
        for request in self.queue.drain(..) {
            reject(request.answer, 503, "The preview adapter disconnected.");
        }
        self.release.clear();
        self.warm = None;
        self.resolving = false;
        self.snapshot.candidate = None;
        self.report_adapter(if restart {
            format!("Restarting the preview adapter after a disconnect ({error}).")
        } else {
            format!("Live Preview could not recover the preview adapter: {error}")
        });
    }

    fn report_adapter(&mut self, message: String) {
        self.report(self.snapshot.generation, message, true);
        self.adapter_error = self.snapshot.error.clone();
    }

    async fn finish_adapter_cleanup(&mut self) {
        if matches!(&self.adapter, AdapterState::Stopping { task, .. } if task.is_finished()) {
            let AdapterState::Stopping { restart, task } =
                std::mem::replace(&mut self.adapter, AdapterState::Offline)
            else {
                unreachable!("only a stopped adapter can be collected");
            };
            match task.await {
                Ok(Some(active)) => self.discard(&active),
                Ok(None) => {}
                Err(error) => {
                    self.report_adapter(format!("Cannot stop the preview adapter: {error}"));
                    return;
                }
            }
            self.release.clear();
            self.adapter = AdapterState::Draining { restart };
        }
        if let AdapterState::Draining { restart } = self.adapter {
            if self
                .revisions
                .values()
                .any(|revision| Arc::strong_count(&revision.clip_leases) > 1)
            {
                return;
            }
            // Admitted decodes can open their source again after probing it.
            // Keep those paths intact until their last lease has been released.
            let directory = self.launch.directory.join("adapter");
            self.adapter = AdapterState::Cleaning {
                restart,
                task: tokio::task::spawn_blocking(move || match fs::remove_dir_all(directory) {
                    Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                    result => result,
                }),
            };
        }
        if !matches!(&self.adapter, AdapterState::Cleaning { task, .. } if task.is_finished()) {
            return;
        }
        let AdapterState::Cleaning { restart, task } =
            std::mem::replace(&mut self.adapter, AdapterState::Offline)
        else {
            unreachable!("only a completed cleanup can be collected");
        };
        if let Err(error) = task
            .await
            .map_err(io::Error::other)
            .and_then(|result| result)
        {
            self.adapter = AdapterState::CleanupFailed;
            self.report_adapter(format!(
                "Cannot clear the preview adapter workspace: {error}"
            ));
        } else if restart {
            self.restart();
        }
    }

    fn restart(&mut self) {
        match &mut self.adapter {
            AdapterState::Stopping { restart, .. }
            | AdapterState::Draining { restart }
            | AdapterState::Cleaning { restart, .. } => {
                *restart = true;
                return;
            }
            AdapterState::CleanupFailed => {
                self.adapter = AdapterState::Draining { restart: true };
                return;
            }
            AdapterState::Offline => match Adapter::start(&self.launch) {
                Ok(adapter) => self.adapter = AdapterState::Running(Box::new(adapter)),
                Err(error) => {
                    self.report_adapter(format!("Cannot restart the preview adapter: {error}"));
                    return;
                }
            },
            AdapterState::Running(_) => {}
        }
        self.dirty = Some(Instant::now() + DEBOUNCE);
    }

    async fn control(&mut self, control: Control) -> io::Result<()> {
        match control {
            Control::Preview(request, answer) => self.enqueue(request, answer).await?,
            Control::Lease(request, answer) => {
                let result = self.lease(request);
                let _ = answer.send(result);
            }
            Control::Status(answer) => {
                let _ = answer.send(self.status());
            }
            Control::ClipPreview {
                generation,
                id,
                kind,
                answer,
            } => {
                let _ = answer.send(self.clip_preview(generation, &id, kind));
            }
            Control::Retry => {
                self.invalidate().await?;
                self.restart();
            }
        }
        Ok(())
    }

    fn clip_preview(
        &self,
        generation: u64,
        id: &str,
        kind: ClipPreviewKind,
    ) -> Option<ClipPreview> {
        let revision = self
            .revisions
            .get(&generation)
            .filter(|revision| revision.handle)?;
        let item = revision.version.timeline.item(id)?;
        let source = match kind {
            ClipPreviewKind::Thumbnail(slot) => {
                let (source, time) = item.thumbnail_at(slot)?;
                ClipPreviewSource::Thumbnail(source.clone(), time)
            }
            ClipPreviewKind::Waveform => {
                let (source, seek, duration) = item.waveform_range()?;
                ClipPreviewSource::Waveform(source.clone(), seek, duration)
            }
        };
        Some(ClipPreview {
            source,
            _lease: revision.clip_leases.clone(),
        })
    }

    fn client(&mut self, id: &str) -> Result<&mut Client, Rejection> {
        if id.len() < 16
            || id.len() > 64
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
        {
            return Err((400, "Invalid preview client.".into()));
        }
        if self.clients.len() >= MAX_CLIENTS && !self.clients.contains_key(id) {
            return Err((429, "Too many Live Preview tabs.".into()));
        }
        let client = self.clients.entry(id.into()).or_insert_with(|| Client {
            seen: Instant::now(),
            latest: 0,
            generation: None,
            resources: HashMap::new(),
            presence: None,
        });
        client.seen = Instant::now();
        Ok(client)
    }

    fn lease(&mut self, request: LeaseRequest) -> Result<(), Rejection> {
        if request.protocol != PROTOCOL || request.hold.len() > 8 || request.release.len() > 16 {
            return Err((400, "Invalid preview lease.".into()));
        }
        if request.close {
            self.clients.remove(&request.client_id);
            return Ok(());
        }
        let presence = request.presence.map(|presence| {
            let empty_generation = request.generation.filter(|generation| {
                presence.empty
                    && self.revisions.get(generation).is_some_and(|revision| {
                        revision.version.timeline.frame_count == 0
                    })
            });
            let displayed = presence.displayed.and_then(|frame| {
                let generation = request.generation?;
                let revision=self.revisions.get(&generation)?;
                let version=&revision.version;
                let key=self.cache.iter().find_map(|(key,id)|{
                    (id==&frame.resource && key.start<=frame.frame && frame.frame<key.end &&
                    (Some(&key.revision)==version.revision.as_ref() || revision.plan.owns(key))).then_some(key)
                })?;
                if !request.hold.contains(&frame.resource) {
                    return None;
                }
                let rate = &version.timeline.frame_rate;
                Some(json!({
                    "generation": generation,
                    "selection": frame.selection.filter(|id| id.len() <= 512 && version.timeline.item(id).is_some_and(|item| item.stable)),
                    "frame": frame.frame,
                    "timeSeconds": frame.frame as f64 * rate.denominator as f64 / rate.numerator as f64,
                    "frameRate": rate,
                    "evidence": {
                        "mediaUrl": format!("media/{}", frame.resource),
                        "kind": key.kind,
                        "mediaStartFrame": key.start,
                        "mediaEndFrame": key.end,
                        "frameOffset": frame.frame - key.start,
                    },
                }))
            });
            let generation = if displayed.is_some() {
                request.generation
            } else {
                empty_generation
            };
            (Instant::now(), generation, displayed)
        });
        let displayed_generation = presence.as_ref().and_then(|(_, generation, _)| *generation);
        let resources = self.resources.clone();
        let client = self.client(&request.client_id)?;
        let registry = resources.lock().unwrap();
        if request.hold.iter().any(|id| !registry.contains_key(id)) {
            return Err((410, "Preview file expired.".into()));
        }
        client.generation = request.generation;
        if let Some(presence) = presence {
            client.presence = Some(presence);
        }
        client
            .resources
            .retain(|id, _| !request.release.contains(id));
        let expires = Instant::now() + LEASE;
        client
            .resources
            .extend(request.hold.into_iter().map(|id| (id, expires)));
        drop(registry);
        // A browser can display a candidate by reusing a frame without a render request.
        if let Some(generation) = displayed_generation {
            self.presentable(generation);
        }
        Ok(())
    }

    fn status(&self) -> Value {
        let latest = self.snapshot.generation;
        let build_error = self.snapshot.error.as_ref().filter(|failure| {
            Some(failure.generation) != self.successful_build && self.adapter_error.is_none()
        });
        let adapter_status = match &self.adapter {
            AdapterState::Running(_) if self.adapter_error.is_none() => "ready",
            AdapterState::Running(_)
            | AdapterState::Stopping { restart: true, .. }
            | AdapterState::Draining { restart: true }
            | AdapterState::Cleaning { restart: true, .. } => "recovering",
            _ => "failed",
        };
        let waiting_for_adapter =
            adapter_status == "recovering" && !matches!(self.adapter, AdapterState::Running(_));
        let build_status = if adapter_status == "failed" && self.adapter_error.is_some() {
            "failed"
        } else if self.dirty.is_some() || waiting_for_adapter {
            "queued"
        } else if build_error.is_some() {
            "failed"
        } else if self.successful_build == Some(latest) {
            "succeeded"
        } else {
            "building"
        };
        let viewers = self
            .clients
            .iter()
            .filter_map(|(id, client)| {
                let (seen, generation, displayed) = client.presence.as_ref()?;
                let age = seen.elapsed();
                (age < VIEWER_TIMEOUT).then(|| {
                    json!({
                        "id": id,
                        "lastAcknowledgmentAgeMs": age.as_millis() as u64,
                        "displayedGeneration": generation,
                        "displayedFrame": displayed,
                    })
                })
            })
            .collect::<Vec<_>>();
        json!({
            "statusVersion": 1,
            "cache":self.cache_status(),
            "sessionId": self.snapshot.session_id,
            "sourceRevision": self.source_revision,
            "latestBuildSourceRevision": (latest != 0).then_some(self.build_source_revision),
            "latestBuildGeneration": (latest != 0).then_some(latest),
            "latestSuccessfulBuildGeneration": self.successful_build,
            "buildStatus": build_status,
            "review": self.snapshot.review,
            "playbackReady": self.dirty.is_none() && self.snapshot.candidate.as_ref().is_some_and(|v| v.generation == latest && v.full.is_some()),
            "buildError": build_error,
            "adapterStatus": adapter_status,
            "adapterError": self.adapter_error,
            "previewError": self.snapshot.error,
            "viewerConnected": !viewers.is_empty(),
            "viewers": viewers,
        })
    }

    async fn enqueue(&mut self, request: PreviewRequest, answer: Answer<Media>) -> io::Result<()> {
        if request.protocol != PROTOCOL
            || request.kind == Kind::Full
            || (request.kind != Kind::Window
                && (request.wait_for_full_ms.is_some() || request.lead_frames.is_some()))
        {
            reject(answer, 400, "Invalid preview request.");
            return Ok(());
        }
        let client = match self.client(&request.client_id) {
            Ok(client) => client,
            Err(error) => {
                let _ = answer.send(Err(error));
                return Ok(());
            }
        };
        if request.request_id <= client.latest {
            reject(
                answer,
                409,
                "A newer preview request replaced this request.",
            );
            return Ok(());
        }
        client.latest = request.request_id;
        let Some(revision) = self.revisions.get_mut(&request.generation) else {
            reject(answer, 409, "That preview revision is no longer available.");
            return Ok(());
        };
        let Some(mut key) = make_key(
            &revision.version,
            request.kind,
            request.frame,
            request.lead_frames,
        ) else {
            reject(answer, 422, "Select a frame within the project.");
            return Ok(());
        };
        revision.plan.focus = request.frame;
        let revision = &self.revisions[&request.generation];
        let version = &revision.version;
        let segmented = !revision.plan.sections.is_empty();
        if let Some(section) = revision.plan.at(request.frame) {
            match request.kind {
                Kind::Frame => key.revision = section.picture.clone(),
                Kind::Window => key = section.window(),
                Kind::Full => unreachable!(),
            }
        } else if request.kind == Kind::Window {
            key = self
                .reusable_window(version, request.frame, &key, request.lead_frames.is_some())
                .cloned()
                .unwrap_or(key);
        }
        let window_to_warm = match request.kind {
            Kind::Frame => Some((request.frame, 0)),
            // Render the first continuation while the browser loads the opener.
            Kind::Window
                if request.lead_frames == Some(0)
                    && key.start == request.frame
                    && key.end - key.start <= model::opening_frames(&version.timeline) =>
            {
                Some((key.end, key.end - key.start))
            }
            _ => None,
        };
        let current_revision = self.snapshot.candidate.as_ref().is_some_and(|candidate| {
            candidate.generation == request.generation && candidate.full.is_none()
        });
        let warming = if let Some((frame, lead)) = window_to_warm
            .filter(|_| current_revision && !segmented && !self.recording && !self.snapshot.review)
        {
            self.warm = make_key(version, Kind::Window, frame, Some(lead))
                .filter(|next| self.reusable_window(version, frame, next, true).is_none())
                .map(|next| (request.generation, next));
            self.warm.is_some()
        } else {
            false
        };
        let now = Instant::now();
        let pending = Pending {
            client: request.client_id,
            id: request.request_id,
            generation: request.generation,
            key,
            full_deadline: request
                .wait_for_full_ms
                .map(|ms| now + Duration::from_millis(ms).min(FULL_RENDER_GRACE)),
            answer,
        };
        self.queue.retain(|queued| queued.client != pending.client);
        let checking_candidate = self.active.as_ref().is_some_and(|active| {
            active.generation == pending.generation
                && matches!(active.phase, ActivePhase::Verifying { .. })
                && self
                    .snapshot
                    .last_good
                    .as_ref()
                    .map(|version| version.generation)
                    != Some(pending.generation)
        });
        let full = self.ready_full_key(&pending);
        let cached = full.is_some() || self.lookup(&pending.key).is_some();
        if let Some(lead) = request
            .lead_frames
            .filter(|lead| !segmented && !cached && *lead != 0)
        {
            // Avoid starting a speculative full render only to cancel it at
            // the next short join. Cached windows still give it time to run.
            let rate = &version.timeline.frame_rate;
            let lead_seconds = lead as f64 * rate.denominator as f64 / rate.numerator as f64;
            if lead_seconds < MIN_WINDOW_LEAD_SECONDS as f64 {
                self.background_after = self
                    .background_after
                    .max(now + Duration::from_secs_f64(lead_seconds) + CLIP_BURST_GRACE);
            }
        }
        let preempt = self
            .active
            .as_ref()
            .is_some_and(|active| match &active.job {
                Job::Render(RenderJob::Full(_)) if active.protected_full(self.snapshot.review) => {
                    false
                }
                Job::Render(RenderJob::Full(full)) => {
                    warming
                        || (!cached
                            && pending
                                .full_deadline(active.generation, full)
                                .is_none_or(|deadline| deadline <= now))
                }
                Job::Render(RenderJob::Warm(key)) => !segmented && !cached && key != &pending.key,
                Job::Render(RenderJob::Interactive(current))
                    if segmented && current.key.kind == Kind::Window =>
                {
                    false
                }
                Job::Render(RenderJob::Interactive(current)) => {
                    current.client == pending.client
                        || (current.key.kind == Kind::Window && pending.key.kind == Kind::Frame)
                }
                _ => false,
            });
        if cached && !checking_candidate {
            self.deliver(pending, full);
            self.presentable(request.generation);
        } else if !revision.handle {
            reject(
                pending.answer,
                409,
                "That preview revision is no longer available.",
            );
        } else {
            self.queue.push(pending);
        }
        if preempt {
            self.cancel_foreground().await?;
        }
        Ok(())
    }

    fn reusable_window(
        &self,
        version: &Version,
        frame: u64,
        requested: &Key,
        adaptive: bool,
    ) -> Option<&Key> {
        // Adaptive players request the next window at the exclusive end, so
        // even one cached frame advances playback. Other clients need lead.
        let lead = if adaptive {
            1
        } else {
            let rate = &version.timeline.frame_rate;
            (MIN_WINDOW_LEAD_SECONDS * rate.numerator).div_ceil(rate.denominator)
        };
        let min_end = frame.saturating_add(lead).min(version.timeline.frame_count);
        let matches = |key: &Key| key.revision == requested.revision && key.kind == Kind::Window;
        let cached = self
            .cache
            .keys()
            .filter(|key| matches(key) && key.start <= frame && key.end >= min_end)
            .max_by_key(|key| (key.end, key.start));
        cached.or_else(|| match &self.active {
            Some(Active {
                job: Job::Render(RenderJob::Warm(key)),
                cancelled: None,
                ..
            }) if adaptive
                && matches(key)
                && key.start == requested.start
                && key.end >= requested.end =>
            {
                Some(key)
            }
            _ => None,
        })
    }

    fn ready_full_key(&self, request: &Pending) -> Option<Key> {
        request.full_deadline?;
        let version = &self.revisions.get(&request.generation)?.version;
        let key = make_key(version, Kind::Full, 0, None)?;
        self.lookup(&key).map(|_| key)
    }

    fn deliver(&mut self, request: Pending, full: Option<Key>) {
        let key = full.as_ref().unwrap_or(&request.key);
        let Some(media) = self.media(request.generation, request.id, key) else {
            reject(request.answer, 410, "Preview file expired.");
            return;
        };
        if let Some(client) = self.clients.get_mut(&request.client) {
            if client.latest == request.id && !request.answer.is_closed() {
                let resource = media.resource.clone();
                if request.answer.send(Ok(media)).is_ok() {
                    // Unacknowledged deliveries expire even when the tab stays
                    // connected and continues sending requests after a scrub.
                    let expires = Instant::now() + DELIVERY_LEASE;
                    client
                        .resources
                        .entry(resource)
                        .and_modify(|deadline| *deadline = (*deadline).max(expires))
                        .or_insert(expires);
                }
            }
        }
    }

    fn lookup(&self, key: &Key) -> Option<(String, Arc<Resource>)> {
        let id = self.cache.get(key)?;
        self.resources
            .lock()
            .unwrap()
            .get(id)
            .filter(|f| f.intact())
            .cloned()
            .map(|file| (id.clone(), file))
    }

    fn media(&self, generation: u64, id: u64, key: &Key) -> Option<Media> {
        let (resource, file) = self.lookup(key)?;
        file.touch();
        Some(Media {
            protocol: PROTOCOL,
            session_id: self.snapshot.session_id.clone(),
            generation,
            request_id: id,
            revision: self.revisions.get(&generation)?.version.revision.clone()?,
            resource,
            kind: key.kind,
            start: key.start,
            end: key.end,
            settings: file.settings.clone(),
        })
    }

    fn protected_resources(&self) -> HashSet<&str> {
        self.clients
            .values()
            .flat_map(|client| client.resources.keys().map(String::as_str))
            .chain(
                [&self.snapshot.candidate, &self.snapshot.last_good]
                    .into_iter()
                    .filter_map(|version| Some(version.as_ref()?.full.as_ref()?.resource.as_str())),
            )
            .collect()
    }

    // Only the outgoing review gets a separate allowance. Count every byte,
    // including files still leased by readers of even older revisions.
    fn storage_limit(&self, resources: &HashMap<String, Arc<Resource>>, kind: Kind) -> u64 {
        if !self.snapshot.review {
            return std::env::var("OPENCUT_LIVE_CACHE_BYTES")
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|n| *n > 0)
                .unwrap_or(MEDIA_BYTES);
        }
        if kind != Kind::Full {
            return MEDIA_BYTES;
        }
        let outgoing = self
            .snapshot
            .last_good
            .as_ref()
            .and_then(|version| version.full.as_ref())
            .and_then(|media| resources.get(&media.resource))
            .map_or(0, |file| file.length);
        MEDIA_BYTES
            .saturating_add(outgoing)
            .min(MAX_REVIEW_SWAP_BYTES)
    }

    fn register(
        &mut self,
        id: u64,
        generation: u64,
        key: &Key,
        settings: model::Settings,
    ) -> io::Result<Registration> {
        let path = adapter::output_path(&self.launch.directory, id, key.kind.extension());
        let file = fs::metadata(&path)?;
        if file.len() == 0 {
            return Err(io::Error::other("Empty preview media"));
        }
        let resource = Arc::new(Resource {
            path,
            kind: key.kind,
            length: file.len(),
            settings,
            modified: file.modified()?,
            touched: Mutex::new(Instant::now()),
        });
        let id = opaque_id()?;
        {
            let mut resources = self.resources.lock().unwrap();
            let limit = self.storage_limit(&resources, key.kind);
            if !reserve(
                &mut resources,
                &self.protected_resources(),
                file.len(),
                limit,
            ) {
                return Ok(Registration::NoSpace(file.len()));
            }
            resources.insert(id.clone(), resource);
        }
        if let Some(section) = self
            .revisions
            .get(&generation)
            .and_then(|r| r.plan.window_for(key))
        {
            self.pictures.insert(section.picture.clone(), key.clone());
        }
        self.cache.insert(key.clone(), id);
        let registry = self.resources.lock().unwrap();
        self.cache.retain(|_, id| registry.contains_key(id));
        self.pictures.retain(|_, key| self.cache.contains_key(key));
        Ok(Registration::Stored)
    }

    fn finish_full(&mut self, generation: u64, key: &Key) {
        let media = self.media(generation, 0, key);
        let Some(resolved) = self.revisions.get_mut(&generation) else {
            return;
        };
        resolved.version.full = media;
        if self
            .snapshot
            .candidate
            .as_ref()
            .is_some_and(|version| version.generation == generation)
        {
            self.snapshot.candidate = Some(resolved.version.clone());
            self.presentable(generation);
        } else if let Some(good) = self.snapshot.last_good.as_mut() {
            if good.generation == generation {
                good.full = resolved.version.full.clone();
                self.publish();
            }
        }
    }
}

fn fits(bytes: u64, count: usize, additional: u64, limit: u64) -> bool {
    additional <= MEDIA_BYTES && bytes.saturating_add(additional) <= limit && count < MAX_RESOURCES
}

fn evictable(id: &str, file: &Arc<Resource>, protected: &HashSet<&str>) -> bool {
    !protected.contains(id) && Arc::strong_count(file) == 1
}

fn can_reserve(
    resources: &HashMap<String, Arc<Resource>>,
    protected: &HashSet<&str>,
    additional: u64,
    limit: u64,
) -> bool {
    let (bytes, count) = resources
        .iter()
        .filter(|(id, file)| !evictable(id, file, protected))
        .fold((0, 0), |(bytes, count), (_, file)| {
            (bytes + file.length, count + 1)
        });
    fits(bytes, count, additional, limit)
}

// Compute the whole eviction plan first. Dropping a Resource removes its file.
fn eviction_plan(
    resources: &HashMap<String, Arc<Resource>>,
    protected: &HashSet<&str>,
    additional: u64,
    limit: u64,
) -> Option<Vec<String>> {
    let mut bytes: u64 = resources.values().map(|file| file.length).sum();
    if fits(bytes, resources.len(), additional, limit) {
        return Some(Vec::new());
    }
    let mut free: Vec<_> = resources
        .iter()
        .filter(|(id, file)| evictable(id, file, protected))
        .map(|(id, file)| (*file.touched.lock().unwrap(), id, file.length))
        .collect();
    free.sort_unstable();
    let mut victims = Vec::new();
    for (_, id, length) in free {
        bytes -= length;
        victims.push(id.clone());
        if fits(bytes, resources.len() - victims.len(), additional, limit) {
            return Some(victims);
        }
    }
    None
}

fn reserve(
    resources: &mut HashMap<String, Arc<Resource>>,
    protected: &HashSet<&str>,
    additional: u64,
    limit: u64,
) -> bool {
    let Some(victims) = eviction_plan(resources, protected, additional, limit) else {
        return false;
    };
    for id in victims {
        resources.remove(&id);
    }
    true
}

fn make_key(version: &Version, kind: Kind, frame: u64, lead_frames: Option<u64>) -> Option<Key> {
    let revision = version.revision.clone()?;
    if frame >= version.timeline.frame_count {
        return None;
    }
    let (start, end) = match kind {
        Kind::Frame => (frame, frame + 1),
        Kind::Window => model::window(frame, &version.timeline, lead_frames),
        Kind::Full => (0, version.timeline.frame_count),
    };
    Some(Key {
        revision,
        kind,
        start,
        end,
    })
}

fn reject<T>(answer: Answer<T>, status: u16, message: &str) {
    let _ = answer.send(Err((status, message.to_string())));
}

async fn receive(adapter: &mut AdapterState) -> io::Result<Reply> {
    match adapter {
        AdapterState::Running(adapter) => adapter.receive().await,
        _ => std::future::pending().await,
    }
}

async fn verify_inputs(slot: &mut Option<Active>) -> (Active, io::Result<bool>) {
    let Some(Active {
        phase: ActivePhase::Verifying { inputs, .. },
        ..
    }) = slot
    else {
        return std::future::pending().await;
    };
    // Leave the job in its lane if another select branch wins.
    let result = inputs.await.map_err(io::Error::other);
    (slot.take().expect("a verifying preview job"), result)
}

async fn wait_deadline(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> model::Settings {
        model::Settings {
            restored: false,
            width: 640,
            height: 360,
            quality: "fast".into(),
            composition: "preview-size".into(),
        }
    }

    fn resolve_revision(session: &mut Session, generation: u64) {
        let timeline = model::Timeline {
            scrub_key: None,
            name: "Preview".into(),
            frame_rate: model::Rate {
                numerator: 30,
                denominator: 1,
            },
            frame_count: 400,
            width: 640,
            height: 360,
            tracks: vec![],
            markers: vec![],
        };
        let version = session.version(generation, timeline, Some(generation.to_string()));
        session.snapshot.generation = generation;
        session.snapshot.candidate = Some(version.clone());
        session.revisions.insert(
            generation,
            Resolved {
                plan: Preparation::default(),
                version,
                inputs: Inputs::new(),
                handle: true,
                full: FullPlayback::Pending,
                clip_leases: Arc::new(()),
            },
        );
    }

    fn finish_output(
        session: &mut Session,
        id: u64,
        generation: u64,
        render: RenderJob,
        bytes: u64,
    ) {
        let path =
            adapter::output_path(&session.launch.directory, id, render.key().kind.extension());
        fs::File::create(path).unwrap().set_len(bytes).unwrap();
        session.finish_render(id, generation, render, settings());
    }

    #[tokio::test]
    async fn adapter_recovery_waits_for_admitted_clip_decodes_before_cleanup() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("reader.sh");
        fs::write(&script, "exec /bin/cat >/dev/null\n").unwrap();
        let launch = Launch {
            node: "/bin/sh".into(),
            script,
            settings: String::new(),
            directory: temp.path().into(),
        };
        let (mut session, _) = Session::new(launch, vec![], "test".into()).unwrap();
        session.adapter = AdapterState::Running(Box::new(Adapter::start(&session.launch).unwrap()));
        resolve_revision(&mut session, 1);
        let lease = session.revisions[&1].clip_leases.clone();
        let source = temp.path().join("adapter/source.mp4");
        fs::write(&source, "leased decode input").unwrap();

        session.adapter_failed(io::Error::other("disconnected"));
        assert_eq!(session.status()["adapterStatus"], "recovering");
        tokio::time::timeout(Duration::from_secs(2), async {
            while matches!(session.adapter, AdapterState::Stopping { .. }) {
                session.maintain().await.unwrap();
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(matches!(session.adapter, AdapterState::Draining { .. }));
        assert!(!session.revisions[&1].handle);
        assert_eq!(fs::read_to_string(&source).unwrap(), "leased decode input");

        drop(lease);
        tokio::time::timeout(Duration::from_secs(2), async {
            while !matches!(session.adapter, AdapterState::Running(_)) {
                session.maintain().await.unwrap();
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(!source.exists());
        assert!(session.dirty.is_some());
        let AdapterState::Running(adapter) = session.adapter else {
            unreachable!();
        };
        adapter.stop().await;
    }

    #[tokio::test]
    async fn save_queued_during_adapter_restart_advances_the_build_source_revision() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("reader.sh");
        fs::write(&script, "exec /bin/cat >/dev/null\n").unwrap();
        let source = temp.path().join("edit.video.ts");
        fs::write(&source, "before").unwrap();
        let launch = Launch {
            node: "/bin/sh".into(),
            script,
            settings: String::new(),
            directory: temp.path().into(),
        };
        let (mut session, mut changes) =
            Session::new(launch, vec![source.clone()], "test".into()).unwrap();
        resolve_revision(&mut session, 1);
        session.successful_build = Some(1);
        session.build_source_revision = session.source_revision;
        session.presentable(1);
        session.dirty = None;
        session.report_adapter("Disconnected".into());
        session.restart();
        assert_eq!(session.status()["buildStatus"], "queued");
        assert_eq!(session.status()["sourceRevision"], 1);

        let pending = temp.path().join("pending");
        fs::write(&pending, "saved during recovery").unwrap();
        fs::rename(pending, &source).unwrap();
        tokio::time::timeout(Duration::from_secs(3), changes.recv())
            .await
            .unwrap()
            .unwrap();
        session.notice_source_changes().await.unwrap();
        assert_eq!(session.status()["sourceRevision"], 2);

        session.dirty = Some(Instant::now());
        session.dispatch().await.unwrap();
        assert_eq!(session.status()["latestBuildSourceRevision"], 2);
        let AdapterState::Running(adapter) = session.adapter else {
            unreachable!();
        };
        adapter.stop().await;
    }

    #[tokio::test]
    async fn detecting_a_source_edit_on_adapter_reply_advances_the_source_revision() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("edit.video.ts");
        fs::write(&source, "before").unwrap();
        let launch = Launch {
            node: PathBuf::new(),
            script: PathBuf::new(),
            settings: String::new(),
            directory: temp.path().into(),
        };
        let (mut session, _) = Session::new(launch, vec![source.clone()], "test".into()).unwrap();
        session.snapshot.generation = 1;
        session.dirty = None;
        session
            .inputs
            .insert(source.clone(), watch::identity(&source));
        session.active = Some(Active {
            id: 1,
            generation: 1,
            started: Instant::now(),
            cancelled: None,
            job: Job::Evaluate,
            phase: ActivePhase::Adapter,
            sources: vec![],
            full_slot: None,
        });
        fs::write(source, "after the edit").unwrap();

        session
            .reply(Reply {
                protocol: PROTOCOL,
                request_id: 1,
                generation: 1,
                event: Event::Done { result: None },
            })
            .unwrap();
        assert_eq!(session.status()["sourceRevision"], 1);
        let (job, verification) = verify_inputs(&mut session.active).await;
        session
            .complete_verification(job, verification)
            .await
            .unwrap();
        assert_eq!(session.status()["sourceRevision"], 2);
        assert_eq!(session.status()["buildStatus"], "queued");
        session.notice_source_changes().await.unwrap();
        assert_eq!(session.status()["sourceRevision"], 2);
    }

    #[tokio::test]
    async fn status_remains_responsive_during_publication_checks() {
        let temp = tempfile::tempdir().unwrap();
        let launch = Launch {
            node: PathBuf::new(),
            script: PathBuf::new(),
            settings: String::new(),
            directory: temp.path().into(),
        };
        let (mut session, changes) = Session::new(launch, vec![], "test".into()).unwrap();
        session.snapshot.generation = 1;
        session.dirty = None;
        let (release, waiting) = oneshot::channel::<()>();
        session.active = Some(Active {
            id: 1,
            generation: 1,
            started: Instant::now(),
            cancelled: None,
            job: Job::Evaluate,
            phase: ActivePhase::Verifying {
                event: Box::new(Event::Done { result: None }),
                inputs: tokio::spawn(async { waiting.await.is_ok() }),
            },
            sources: vec![],
            full_slot: None,
        });
        let (control, controls) = mpsc::channel(1);
        let (stop, shutdown) = oneshot::channel();
        let run = tokio::spawn(session.run(controls, changes, shutdown));
        let (answer, status) = oneshot::channel();
        control.send(Control::Status(answer)).await.unwrap();
        let status = tokio::time::timeout(Duration::from_secs(1), status)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(status["sourceRevision"], 1);
        assert!(status["latestSuccessfulBuildGeneration"].is_null());
        assert_eq!(status["buildStatus"], "building");
        stop.send(()).unwrap();
        run.await.unwrap();
        drop(release);
    }

    #[test]
    fn clip_preview_keeps_an_earlier_revision_pinned_until_decode_finishes() {
        let temp = tempfile::tempdir().unwrap();
        let launch = Launch {
            node: PathBuf::new(),
            script: PathBuf::new(),
            settings: String::new(),
            directory: temp.path().into(),
        };
        let (mut session, _) = Session::new(launch, vec![], "test".into()).unwrap();
        resolve_revision(&mut session, 1);
        let old = session.revisions.get_mut(&1).unwrap();
        let timeline = Arc::make_mut(&mut old.version.timeline);
        timeline.tracks.push(model::Track {
            id: "picture".into(),
            name: "Picture".into(),
            kind: "video".into(),
            stable: true,
            signature: "track".into(),
            items: vec![model::Item {
                id: "clip:still".into(),
                label: "Still".into(),
                kind: "image".into(),
                stable: true,
                start: 0,
                end: 60,
                anchor: None,
                signature: "clip".into(),
                source: None,
                thumbnail: Some(model::ThumbnailSource {
                    path: temp.path().join("pinned.png"),
                    stream: 0,
                    sampling: model::ThumbnailSampling::Still,
                }),
                waveform: None,
            }],
        });
        session.presentable(1);
        let client = "1111111111111111";
        session.client(client).unwrap().generation = Some(1);
        resolve_revision(&mut session, 2);
        session.presentable(2);
        session.trim_revisions();

        let kind = ClipPreviewKind::Thumbnail(1);
        let request = session.clip_preview(1, "clip:still", kind).unwrap();
        assert_eq!(session.snapshot.last_good.as_ref().unwrap().generation, 2);
        assert!(session.clip_preview(2, "clip:still", kind).is_none());

        session.clients.remove(client);
        session.trim_revisions();
        assert!(session.revisions.contains_key(&1));
        assert!(!session.release.contains(&1));

        drop(request);
        session.trim_revisions();
        assert!(!session.revisions.contains_key(&1));
        assert!(session.release.contains(&1));
        assert!(session.clip_preview(1, "clip:still", kind).is_none());
    }

    fn playback_session(temp: &tempfile::TempDir) -> Session {
        let launch = Launch {
            node: PathBuf::new(),
            script: PathBuf::new(),
            settings: String::new(),
            directory: temp.path().into(),
        };
        let (mut session, _) = Session::new(launch, vec![], "test".into()).unwrap();
        resolve_revision(&mut session, 1);
        session
    }

    fn test_sections(session: &mut Session, count: u64, parallel: bool) -> Vec<adapter::Section> {
        let frames = session.revisions[&1].version.timeline.frame_count;
        let parts = (0..count)
            .map(|i| adapter::Section {
                start: i * frames / count,
                end: (i + 1) * frames / count,
                key: format!("mix{i}"),
                picture: format!("picture{i}"),
            })
            .collect::<Vec<_>>();
        session.revisions.get_mut(&1).unwrap().plan =
            session.plan_sections(parts.clone(), parallel, true);
        parts
    }

    fn cache_sections(session: &mut Session, parts: &[adapter::Section], bytes: u64) {
        for (i, part) in parts.iter().enumerate() {
            finish_output(
                session,
                i as u64 + 1,
                1,
                RenderJob::Warm(part.window()),
                bytes,
            );
        }
    }

    #[test]
    fn repeated_picture_keys_still_require_exact_window_bounds() {
        let mut plan = Preparation::default();
        for start in [0, 100] {
            plan.sections.push(adapter::Section {
                start,
                end: start + 100,
                key: "hold".into(),
                picture: "title".into(),
            });
        }
        let window = plan.sections[1].window();
        assert!(plan.owns(&window));
        assert!(!plan.owns(&Key {
            start: 50,
            ..window.clone()
        }));
        assert!(!plan.owns(&Key {
            end: 199,
            ..window.clone()
        }));
        assert!(!plan.owns(&Key {
            revision: "changed".into(),
            ..window.clone()
        }));
        assert!(!plan.owns(&Key {
            kind: Kind::Full,
            ..window
        }));
    }

    #[tokio::test]
    async fn prioritize_seek_then_lead_then_changed_and_retry_broken_sections() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        let mut parts = test_sections(&mut session, 10, false);
        parts[2].key = "edit".into();
        let mut plan = session.plan_sections(parts.clone(), false, true);
        plan.focus = 211;
        resolve_revision(&mut session, 2);
        session.revisions.get_mut(&2).unwrap().plan = plan;
        for i in [5, 6, 2, 0, 1, 3] {
            let (generation, key) = session.next_section().unwrap();
            assert_eq!(key, parts[i].window());
            session
                .revisions
                .get_mut(&generation)
                .unwrap()
                .plan
                .attempted
                .insert(key.start);
            finish_output(
                &mut session,
                i as u64 + 1,
                generation,
                RenderJob::Warm(key),
                10,
            );
        }
        let key = parts[5].window();
        let (_, resource) = session.lookup(&key).unwrap();
        fs::write(&resource.path, b"short").unwrap();
        assert!(session.lookup(&key).is_none());
        session.maintain().await.unwrap();
        assert_eq!(session.next_section(), Some((2, key)));
    }

    #[tokio::test]
    async fn sections_survive_revisions_and_cancelled_work_is_rescheduled() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        let mut parts = test_sections(&mut session, 4, true);
        cache_sections(&mut session, &parts, 10);
        assert!(session.next_section().is_none());
        parts[1].key = "new audio".to_owned();
        let mut plan = session.plan_sections(parts.clone(), true, true);
        plan.focus = 350;
        resolve_revision(&mut session, 2);
        session.revisions.get_mut(&2).unwrap().plan = plan;
        let key = parts[1].window();
        assert_eq!(session.next_section(), Some((2, key.clone())));
        assert_eq!(
            session.media(2, 1, &parts[0].window()).unwrap().revision,
            "2"
        );
        let status = session.cache_status().unwrap();
        assert_eq!(status["hits"], 3);
        assert_eq!(status["percent"], 75);
        assert_eq!(status["ranges"][1]["reason"], "audio");
        let job = Job::Render(RenderJob::Warm(key.clone()));
        assert_eq!(session.picture_sources(2, &job).len(), 1);
        session
            .revisions
            .get_mut(&2)
            .unwrap()
            .plan
            .attempted
            .insert(100);
        session.background = Some(Active {
            id: 8,
            generation: 2,
            job,
            started: Instant::now(),
            cancelled: None,
            phase: ActivePhase::Adapter,
            sources: vec![],
            full_slot: None,
        });
        assert!(session.next_section().is_none());
        assert_eq!(session.cache_status().unwrap()["activeWorkers"], 1);
        let active = session.background.take().unwrap();
        session.discard(&active);
        assert_eq!(session.next_section(), Some((2, key)));
    }

    #[tokio::test]
    async fn remix_reuses_full_then_joins_unchanged_picture_packets_on_the_next_edit() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        let mut parts = test_sections(&mut session, 2, false);
        cache_sections(&mut session, &parts, 10);
        let full = make_key(&session.revisions[&1].version, Kind::Full, 0, None).unwrap();
        finish_output(&mut session, 3, 1, RenderJob::Full(full), 10);
        for s in &mut parts {
            s.key.push_str("-mix");
        }
        let plan = session.plan_sections(parts.clone(), false, true);
        resolve_revision(&mut session, 2);
        session.revisions.get_mut(&2).unwrap().plan = plan;
        assert!(session.next_section().is_none());
        let full = make_key(&session.revisions[&2].version, Kind::Full, 0, None).unwrap();
        assert_eq!(
            session
                .picture_sources(2, &Job::Render(RenderJob::Full(full.clone())))
                .len(),
            1
        );
        finish_output(&mut session, 4, 2, RenderJob::Full(full), 10);
        parts[0].picture = "new".into();
        parts[0].key = "replacement".into();
        let plan = session.plan_sections(parts.clone(), false, true);
        resolve_revision(&mut session, 3);
        session.revisions.get_mut(&3).unwrap().plan = plan;
        assert_eq!(session.next_section(), Some((3, parts[0].window())));
        finish_output(&mut session, 5, 3, RenderJob::Warm(parts[0].window()), 10);
        assert!(session.next_section().is_none());
        let full = make_key(&session.revisions[&3].version, Kind::Full, 0, None).unwrap();
        assert_eq!(
            session
                .picture_sources(3, &Job::Render(RenderJob::Full(full)))
                .len(),
            2
        );
        assert!(session.lookup(&parts[1].window()).is_none());
    }

    #[tokio::test]
    async fn completed_join_releases_its_inputs_before_reserving_storage() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        let parts = test_sections(&mut session, 2, false);
        cache_sections(&mut session, &parts, 100);
        let key = make_key(&session.revisions[&1].version, Kind::Full, 0, None).unwrap();
        let job = Job::Render(RenderJob::Full(key));
        let sources = session.picture_sources(1, &job);
        assert_eq!(sources.len(), 2);
        let protected = HashSet::new();
        assert!(!can_reserve(
            &session.resources.lock().unwrap(),
            &protected,
            MEDIA_BYTES,
            MEDIA_BYTES
        ));
        let path = adapter::output_path(&session.launch.directory, 3, Kind::Full.extension());
        fs::File::create(path)
            .unwrap()
            .set_len(MEDIA_BYTES)
            .unwrap();
        let active = Active {
            id: 3,
            generation: 1,
            job,
            sources,
            started: Instant::now(),
            cancelled: None,
            phase: ActivePhase::Adapter,
            full_slot: None,
        };
        session
            .complete_reply(
                active,
                Event::Done {
                    result: Some(Output::Media(settings())),
                },
            )
            .unwrap();
        assert!(session.revisions[&1].version.full.is_some());
        assert_eq!(session.resources.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn nearby_seeks_reuse_playback_with_enough_remaining_frames() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        let original = make_key(&session.revisions[&1].version, Kind::Window, 0, None).unwrap();
        finish_output(&mut session, 1, 1, RenderJob::Warm(original.clone()), 128);
        let resource = session.lookup(&original).unwrap().0;
        let client_id = "1111111111111111";

        for (id, generation, kind, frame, reused) in [
            (1, 1, Kind::Window, 60, true),
            (2, 1, Kind::Window, 61, false),
            (3, 1, Kind::Window, 120, false),
            (4, 1, Kind::Frame, 40, false),
            (5, 2, Kind::Window, 40, false),
        ] {
            if generation == 2 {
                resolve_revision(&mut session, 2);
            }
            let (answer, mut received) = oneshot::channel();
            session
                .enqueue(
                    PreviewRequest {
                        protocol: PROTOCOL,
                        client_id: client_id.into(),
                        request_id: id,
                        generation,
                        kind,
                        frame,
                        lead_frames: None,
                        wait_for_full_ms: None,
                    },
                    answer,
                )
                .await
                .unwrap();
            if reused {
                let media = received.try_recv().unwrap().unwrap();
                assert_eq!((media.start, media.end), (0, 210));
                assert_eq!(media.resource, resource);
                assert!(session.queue.is_empty());
            } else {
                let pending = session.queue.pop().unwrap();
                assert_eq!(
                    pending.key,
                    make_key(&session.revisions[&generation].version, kind, frame, None).unwrap()
                );
            }
            assert!(session.warm.is_none());
        }
    }

    #[tokio::test]
    async fn adaptive_playback_reuses_short_tails_and_contiguous_windows() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        for (id, start, lead) in [(1, 0, 0), (2, 10, 10)] {
            let key = make_key(
                &session.revisions[&1].version,
                Kind::Window,
                start,
                Some(lead),
            )
            .unwrap();
            finish_output(&mut session, id, 1, RenderJob::Warm(key), 128);
        }
        let version = &session.revisions[&1].version;
        for (frame, lead, expected) in [
            (9, 0, Some((0, 10))),
            (10, 20, Some((10, 30))),
            (30, 0, None),
        ] {
            let requested = make_key(version, Kind::Window, frame, Some(lead)).unwrap();
            assert_eq!(
                session
                    .reusable_window(version, frame, &requested, true)
                    .map(|k| (k.start, k.end)),
                expected
            );
        }
    }

    #[tokio::test]
    async fn an_opening_window_uses_ready_media_before_a_longer_warm_render() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        let version = &session.revisions[&1].version;
        let opening = make_key(version, Kind::Window, 60, Some(0)).unwrap();
        let longer = make_key(version, Kind::Window, 60, Some(10)).unwrap();
        finish_output(&mut session, 1, 1, RenderJob::Warm(opening.clone()), 128);
        session.active = Some(Active {
            id: 2,
            generation: 1,
            started: Instant::now(),
            cancelled: None,
            job: Job::Render(RenderJob::Warm(longer)),
            phase: ActivePhase::Adapter,
            sources: vec![],
            full_slot: None,
        });
        let (answer, mut received) = oneshot::channel();
        session
            .enqueue(
                PreviewRequest {
                    protocol: PROTOCOL,
                    client_id: "1111111111111111".into(),
                    request_id: 1,
                    generation: 1,
                    kind: Kind::Window,
                    frame: 60,
                    lead_frames: Some(0),
                    wait_for_full_ms: None,
                },
                answer,
            )
            .await
            .unwrap();
        let media = received.try_recv().unwrap().unwrap();
        assert_eq!(media.resource, session.lookup(&opening).unwrap().0);
        assert!(session.queue.is_empty());
        assert!(session.active.as_ref().unwrap().cancelled.is_none());
    }

    fn running_session(temp: &tempfile::TempDir) -> Session {
        let script = temp.path().join("reader.sh");
        fs::write(&script, "exec /bin/cat >/dev/null\n").unwrap();
        let launch = Launch {
            node: "/bin/sh".into(),
            script,
            settings: String::new(),
            directory: temp.path().into(),
        };
        let (mut session, _) = Session::new(launch, vec![], "test".into()).unwrap();
        session.adapter = AdapterState::Running(Box::new(Adapter::start(&session.launch).unwrap()));
        session.dirty = None;

        session
    }

    #[tokio::test]
    async fn invalidation_cancels_both_lanes_and_detects_a_stuck_background_job() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = running_session(&temp);
        resolve_revision(&mut session, 1);
        test_sections(&mut session, 4, true);
        session.dispatch().await.unwrap();
        assert!(session.active.is_some() && session.background.is_some());
        session.source_changed().await.unwrap();
        let foreground = session.active.take().unwrap();
        assert!(foreground.cancelled.is_some());
        session.discard(&foreground);
        let background = session.background.as_mut().unwrap();
        assert!(background.cancelled.is_some());
        background.cancelled = Some(Instant::now() - Duration::from_secs(7));
        assert!(
            session
                .maintain()
                .await
                .unwrap_err()
                .to_string()
                .contains("did not cancel")
        );
        let AdapterState::Running(adapter) = session.adapter else {
            unreachable!()
        };
        adapter.stop().await;
    }

    #[tokio::test]
    async fn seeks_preempt_only_fallback_full_renders() {
        for (can_join, missing, preempt) in [
            (true, false, false),
            (false, false, true),
            (true, true, true),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let mut session = running_session(&temp);
            resolve_revision(&mut session, 1);
            let parts = test_sections(&mut session, 2, false);
            let plan = &mut session.revisions.get_mut(&1).unwrap().plan;
            plan.can_join = can_join;
            plan.attempted.extend(parts.iter().map(|s| s.start));
            cache_sections(&mut session, &parts[..if missing { 1 } else { 2 }], 10);
            session.next_id = 2;
            session.dispatch().await.unwrap();
            let full = session.active.as_ref().unwrap();
            assert_eq!(full.job.op(), Op::Full);
            assert_eq!(full.sources.is_empty(), preempt);
            let (answer, _response) = oneshot::channel();
            session
                .enqueue(
                    PreviewRequest {
                        protocol: PROTOCOL,
                        client_id: "1111111111111111".into(),
                        request_id: 1,
                        generation: 1,
                        kind: Kind::Frame,
                        lead_frames: None,
                        frame: 210,
                        wait_for_full_ms: None,
                    },
                    answer,
                )
                .await
                .unwrap();
            assert_eq!(
                session.active.as_ref().unwrap().cancelled.is_some(),
                preempt
            );
            if preempt {
                let active = session.active.take().unwrap();
                session.discard(&active);
                drop(active);
                session.dispatch().await.unwrap();
                assert_eq!(session.active.as_ref().unwrap().job.op(), Op::Frame);
            }
            let AdapterState::Running(adapter) = session.adapter else {
                unreachable!()
            };
            adapter.stop().await;
        }
    }

    #[tokio::test]
    async fn playback_continuations_give_full_renders_bounded_time() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = running_session(&temp);
        for (generation, full_finishes) in [(1, true), (2, false)] {
            resolve_revision(&mut session, generation);
            session.dispatch().await.unwrap();
            assert_eq!(session.active.as_ref().unwrap().job.op(), Op::Full);
            let (answer, mut response) = oneshot::channel();
            session
                .enqueue(
                    PreviewRequest {
                        protocol: PROTOCOL,
                        client_id: "1111111111111111".into(),
                        request_id: generation,
                        generation,
                        kind: Kind::Window,
                        lead_frames: None,
                        frame: 210,
                        wait_for_full_ms: Some(2500),
                    },
                    answer,
                )
                .await
                .unwrap();
            session.dispatch().await.unwrap();
            assert!(session.active.as_ref().unwrap().cancelled.is_none());
            assert!(matches!(
                response.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));

            if full_finishes {
                let active = session.active.take().unwrap();
                let Job::Render(render) = active.job else {
                    unreachable!();
                };
                finish_output(&mut session, active.id, generation, render, 128);
                drop(active.full_slot);
                session.dispatch().await.unwrap();
                let playback = response.try_recv().unwrap().unwrap();
                assert_eq!(
                    (playback.kind, playback.start, playback.end),
                    (Kind::Full, 0, 400)
                );
                assert_eq!(playback.request_id, generation);
                assert!(session.active.is_none());
            } else {
                session.queue[0].full_deadline = Some(Instant::now());
                session.dispatch().await.unwrap();
                let active = session.active.take().unwrap();
                assert!(active.cancelled.is_some());
                session.discard(&active);
                drop(active);
                session.dispatch().await.unwrap();
                assert_eq!(session.active.as_ref().unwrap().job.op(), Op::Window);
            }
        }
        let AdapterState::Running(adapter) = session.adapter else {
            unreachable!();
        };
        adapter.stop().await;
    }

    #[tokio::test]
    async fn review_swaps_large_videos_with_bounded_storage() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        session.snapshot.review = true;
        let bytes = 400 * 1024 * 1024;
        let render = |session: &mut Session, generation, size| {
            let (Job::Render(job), actual, _) = session.next_full_render().unwrap() else {
                panic!("Expected full playback");
            };
            assert_eq!(actual, generation);
            finish_output(session, generation, generation, job, size);
            let used: u64 = session
                .resources
                .lock()
                .unwrap()
                .values()
                .map(|file| file.length)
                .sum();
            assert!(used <= MAX_REVIEW_SWAP_BYTES);
            used
        };
        assert_eq!(render(&mut session, 1, bytes), bytes);
        let first = session
            .snapshot
            .last_good
            .as_ref()
            .unwrap()
            .full
            .as_ref()
            .unwrap()
            .resource
            .clone();
        let stream = session.resources.lock().unwrap()[&first].clone();
        resolve_revision(&mut session, 2);
        assert_eq!(render(&mut session, 2, bytes), 2 * bytes);
        assert_eq!(session.snapshot.last_good.as_ref().unwrap().generation, 2);
        session.maintain().await.unwrap();
        assert!(stream.path.exists());
        assert!(session.snapshot.error.is_none());

        // The third video must wait for the oldest reader.
        resolve_revision(&mut session, 3);
        assert_eq!(render(&mut session, 3, bytes), 2 * bytes);
        assert!(session.next_full_render().is_none());
        drop(stream);
        assert_eq!(render(&mut session, 3, bytes), 2 * bytes);
        assert_eq!(session.snapshot.last_good.as_ref().unwrap().generation, 3);
        session.maintain().await.unwrap();
        assert_eq!(session.resources.lock().unwrap().len(), 1);
        assert!(session.snapshot.error.is_none());

        resolve_revision(&mut session, 4);
        assert_eq!(render(&mut session, 4, MEDIA_BYTES + 1), bytes);
        assert!(session.snapshot.error.is_some());
        assert_eq!(session.snapshot.last_good.as_ref().unwrap().generation, 3);
    }

    #[tokio::test]
    async fn full_playback_retries_after_release_without_interrupting_short_previews() {
        let temp = tempfile::tempdir().unwrap();
        let mut session = playback_session(&temp);
        let busy = session.admission.try_full_playback().unwrap();
        assert!(session.next_full_render().is_none());
        assert_eq!(session.revisions[&1].full, FullPlayback::Pending);
        drop(busy);
        let (Job::Render(first), 1, _) = session.next_full_render().unwrap() else {
            panic!("Expected the first full playback job");
        };
        let full_bytes = MEDIA_BYTES * 2 / 3;
        finish_output(&mut session, 1, 1, first, full_bytes);
        let old = session
            .snapshot
            .last_good
            .as_ref()
            .unwrap()
            .full
            .as_ref()
            .unwrap()
            .resource
            .clone();
        let stream = session.resources.lock().unwrap()[&old].clone();
        let reader = "1111111111111111";
        session
            .lease(LeaseRequest {
                protocol: PROTOCOL,
                client_id: reader.into(),
                generation: Some(1),
                hold: vec![old],
                release: vec![],
                close: false,
                presence: None,
            })
            .unwrap();

        resolve_revision(&mut session, 2);
        let (Job::Render(blocked), 2, _) = session.next_full_render().unwrap() else {
            panic!("Expected an initial attempt for the new full preview");
        };
        finish_output(&mut session, 2, 2, blocked, full_bytes);
        assert_eq!(
            session.revisions[&2].full,
            FullPlayback::WaitingForStorage(full_bytes)
        );
        assert!(session.next_full_render().is_none());
        assert!(session.snapshot.error.is_none());
        assert!(!adapter::output_path(temp.path(), 2, "mp4").exists());

        let mut shorts = Vec::new();
        for (id, kind) in [(3, Kind::Frame), (4, Kind::Window)] {
            let (answer, received) = oneshot::channel();
            session
                .enqueue(
                    PreviewRequest {
                        protocol: PROTOCOL,
                        client_id: "2222222222222222".into(),
                        request_id: id,
                        generation: 2,
                        kind,
                        frame: 20,
                        lead_frames: None,
                        wait_for_full_ms: None,
                    },
                    answer,
                )
                .await
                .unwrap();
            let request = session.queue.pop().unwrap();
            finish_output(&mut session, id, 2, RenderJob::Interactive(request), 128);
            let media = received.await.unwrap().unwrap();
            assert_eq!(media.kind, kind);
            shorts.push(media.resource);
        }
        assert_eq!(session.snapshot.last_good.as_ref().unwrap().generation, 2);
        assert!(session.snapshot.error.is_none());
        assert!(session.next_full_render().is_none());

        session
            .lease(LeaseRequest {
                protocol: PROTOCOL,
                client_id: reader.into(),
                generation: None,
                hold: vec![],
                release: vec![],
                close: true,
                presence: None,
            })
            .unwrap();
        assert!(session.next_full_render().is_none());
        drop(stream);

        let (Job::Render(retry), 2, _) = session.next_full_render().unwrap() else {
            panic!("Expected the same generation to retry once storage frees up");
        };
        finish_output(&mut session, 5, 2, retry, full_bytes);
        assert!(session.snapshot.candidate.as_ref().unwrap().full.is_some());
        assert!(session.snapshot.error.is_none());
        assert!(session.next_full_render().is_none());
        let resources = session.resources.lock().unwrap();
        assert!(shorts.iter().all(|id| resources.contains_key(id)));
    }
    #[test]
    fn storage_preserves_explicit_leases_and_streams() {
        let temp = tempfile::tempdir().unwrap();
        let mut resources = HashMap::new();
        for (idx, name) in ["leased", "streamed", "free"].into_iter().enumerate() {
            let path = temp.path().join(name);
            fs::write(&path, b"fixture").unwrap();
            resources.insert(
                name.into(),
                Arc::new(Resource {
                    path,
                    length: MEDIA_BYTES / 3,
                    kind: Kind::Window,
                    settings: settings(),
                    modified: std::time::SystemTime::now(),
                    touched: Mutex::new(Instant::now() + Duration::from_millis(idx as u64)),
                }),
            );
        }
        let in_flight = resources["streamed"].clone();
        let protected = HashSet::from(["leased"]);
        assert_eq!(
            eviction_plan(&resources, &protected, 0, MEDIA_BYTES),
            Some(vec![])
        );
        assert_eq!(
            eviction_plan(&resources, &protected, MEDIA_BYTES / 3, MEDIA_BYTES),
            Some(vec!["free".to_owned()])
        );
        assert!(!reserve(
            &mut resources,
            &protected,
            MEDIA_BYTES,
            MEDIA_BYTES
        ));
        assert_eq!(resources.len(), 3);
        assert!(temp.path().join("free").exists());
        assert!(reserve(
            &mut resources,
            &protected,
            MEDIA_BYTES / 3,
            MEDIA_BYTES
        ));
        assert!(!temp.path().join("free").exists());
        assert!(!reserve(
            &mut resources,
            &protected,
            MEDIA_BYTES,
            MEDIA_BYTES
        ));
        assert!(temp.path().join("leased").exists());
        assert!(in_flight.path.exists());
    }
}
