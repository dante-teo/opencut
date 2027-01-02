use crate::{
    session::{ClipPreview, ClipPreviewSource},
    thumbnail, waveform,
};
use std::{
    future::Future,
    io,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::{ChildStdout, Command},
    sync::{Notify, OwnedRwLockWriteGuard, RwLock, Semaphore, watch},
    time::{Instant, sleep_until},
};

const THUMBNAILS: usize = 6;
const WAVEFORMS: usize = 2;

#[derive(Default)]
pub struct MediaAdmission {
    background: Arc<RwLock<()>>,
    clip_demand: AtomicUsize,
    changed: Notify,
}

impl MediaAdmission {
    fn request_clip(&self) -> ClipDemand<'_> {
        self.clip_demand.fetch_add(1, Ordering::AcqRel);
        self.changed.notify_one();
        ClipDemand(self)
    }

    pub fn clips_requested(&self) -> bool {
        self.clip_demand.load(Ordering::Acquire) != 0
    }

    pub fn try_full_playback(&self) -> Option<OwnedRwLockWriteGuard<()>> {
        if self.clips_requested() {
            return None;
        }
        self.background.clone().try_write_owned().ok()
    }

    pub async fn clip_activity(&self) {
        self.changed.notified().await;
    }
}

struct ClipDemand<'a>(&'a MediaAdmission);

impl Drop for ClipDemand<'_> {
    fn drop(&mut self) {
        self.0.clip_demand.fetch_sub(1, Ordering::AcqRel);
        self.0.changed.notify_one();
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    Cancelled,
    Deadline,
    Codec,
}

pub type Reply = Result<Option<Vec<u8>>, Failure>;

#[derive(Clone)]
pub struct ClipDecodes {
    thumbnails: Arc<Semaphore>,
    waveforms: Arc<Semaphore>,
    jobs: Arc<RwLock<()>>,
    thumbnail_indexes: Arc<thumbnail::ThumbnailIndexes>,
    stopping: watch::Sender<bool>,
    admission: Arc<MediaAdmission>,
}

impl ClipDecodes {
    pub fn new(admission: Arc<MediaAdmission>) -> Self {
        Self {
            thumbnails: Arc::new(Semaphore::new(THUMBNAILS)),
            waveforms: Arc::new(Semaphore::new(WAVEFORMS)),
            jobs: Arc::default(),
            thumbnail_indexes: Arc::default(),
            stopping: watch::channel(false).0,
            admission,
        }
    }

    pub async fn decode(&self, lease: ClipPreview, cancelled: watch::Receiver<bool>) -> Reply {
        let (slots, queue, decode) = match &lease.source {
            ClipPreviewSource::Thumbnail(..) => (&self.thumbnails, 12, 8),
            ClipPreviewSource::Waveform(..) => (&self.waveforms, 5, 5),
        };
        let admitted = self.jobs.try_read().map_err(|_| Failure::Cancelled)?;
        let shutdown = self.stopping.subscribe();
        if *shutdown.borrow() || *cancelled.borrow() {
            return Err(Failure::Cancelled);
        }
        let mut job = DecodeJob {
            slots,
            admission: &self.admission,
            deadline: Instant::now() + Duration::from_secs(queue),
            decode_timeout: Some(Duration::from_secs(decode)),
            shutdown,
            cancelled,
        };
        let result = match &lease.source {
            ClipPreviewSource::Thumbnail(source, time) => {
                thumbnail::decode(&mut job, &self.thumbnail_indexes, source, *time).await
            }
            ClipPreviewSource::Waveform(source, seek, duration) => {
                waveform::decode(&mut job, source, *seek, *duration).await
            }
        };
        if matches!(result, Err(Failure::Deadline | Failure::Codec))
            && std::env::var_os("OPENCUT_LIVE_TIMINGS").is_some()
        {
            eprintln!("Live Preview clip decode ended with {result:?}");
        }
        drop(lease);
        drop(admitted);
        result
    }

    pub async fn stop(&self) {
        self.stopping.send_replace(true);
        let _drained = self.jobs.write().await;
    }
}

pub struct DecodeJob<'a> {
    slots: &'a Semaphore,
    admission: &'a MediaAdmission,
    deadline: Instant,
    decode_timeout: Option<Duration>,
    shutdown: watch::Receiver<bool>,
    cancelled: watch::Receiver<bool>,
}

impl DecodeJob<'_> {
    pub async fn until<T>(&mut self, work: impl Future<Output = T>) -> Result<T, Failure> {
        tokio::select! {
            biased;
            _ = self.cancelled.wait_for(|&cancelled| cancelled) => Err(Failure::Cancelled),
            _ = self.shutdown.wait_for(|&stopping| stopping) => Err(Failure::Cancelled),
            _ = sleep_until(self.deadline) => Err(Failure::Deadline),
            result = work => Ok(result),
        }
    }

    pub async fn capture(&mut self, command: Command, max: usize) -> Result<Vec<u8>, Failure> {
        self.read(command, |stdout| async move {
            let mut output = Vec::new();
            stdout.take(max as u64 + 1).read_to_end(&mut output).await?;
            if output.len() > max {
                return Err(io::Error::other("Clip decode output exceeded its limit"));
            }
            Ok(output)
        })
        .await
    }

    pub async fn read<T, Read>(
        &mut self,
        mut command: Command,
        read: impl FnOnce(ChildStdout) -> Read,
    ) -> Result<T, Failure>
    where
        Read: Future<Output = io::Result<T>>,
    {
        let slots = self.slots;
        let _slot = self
            .until(slots.acquire())
            .await?
            .map_err(|_| Failure::Cancelled)?;
        let admission = self.admission;
        let _demand = admission.request_clip();
        let _clip = self.until(admission.background.read()).await?;
        if let Some(timeout) = self.decode_timeout.take() {
            self.deadline = Instant::now() + timeout;
        }
        #[cfg(target_os = "linux")]
        {
            let owner = std::process::id() as libc::pid_t;
            unsafe {
                command.pre_exec(move || {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    if libc::getppid() != owner {
                        return Err(io::Error::from_raw_os_error(libc::ESRCH));
                    }
                    Ok(())
                });
            }
        }
        let mut child = command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| Failure::Codec)?;
        let group = child.id().expect("a newly spawned child has a process id") as i32;
        let stdout = child.stdout.take().expect("the codec stdout is piped");
        let result = self
            .until(async {
                let output = read(stdout).await.map_err(|_| Failure::Codec)?;
                if child.wait().await.map_err(|_| Failure::Codec)?.success() {
                    Ok(output)
                } else {
                    Err(Failure::Codec)
                }
            })
            .await
            .and_then(|result| result);
        if result.is_err() && child.id().is_some() {
            unsafe { libc::kill(-group, libc::SIGKILL) };
            let _ = child.wait().await;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::sync::oneshot;
    use tokio::time::timeout;

    fn codec() -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args([
            "--exact",
            "clip_decode::tests::codec_fixture",
            "--nocapture",
        ]);
        command
    }

    #[test]
    fn codec_fixture() {
        if std::env::var_os("OPENCUT_TEST_BLOCK_CODEC").is_some() {
            println!("\npid={}", std::process::id());
            std::thread::park();
        } else {
            println!("jpeg");
        }
    }

    #[tokio::test]
    async fn clip_demand_waits_for_an_active_full_playback_to_stop() {
        let slots = Semaphore::new(1);
        let admission = MediaAdmission::default();
        let full = admission.try_full_playback().unwrap();
        let (_owner, shutdown) = watch::channel(false);
        let (_caller, cancelled) = watch::channel(false);
        let mut job = DecodeJob {
            slots: &slots,
            admission: &admission,
            deadline: Instant::now() + Duration::from_secs(2),
            decode_timeout: Some(Duration::from_secs(2)),
            shutdown,
            cancelled,
        };
        let decode = job.capture(codec(), 4096);
        tokio::pin!(decode);
        tokio::select! {
            biased;
            _ = &mut decode => panic!("full playback still owns the overlapping codec work"),
            _ = admission.clip_activity() => {}
        }
        assert!(admission.clips_requested());
        drop(full);
        assert!(
            decode
                .await
                .unwrap()
                .windows(4)
                .any(|bytes| bytes == b"jpeg")
        );
        assert!(!admission.clips_requested());
    }

    #[tokio::test]
    async fn a_waiting_index_does_not_hold_the_only_codec_slot() {
        let slots = Semaphore::new(1);
        let admission = MediaAdmission::default();
        let (_owner, shutdown) = watch::channel(false);
        let (_caller, cancelled) = watch::channel(false);
        let make_job = || DecodeJob {
            slots: &slots,
            admission: &admission,
            deadline: Instant::now() + Duration::from_secs(2),
            decode_timeout: Some(Duration::from_secs(2)),
            shutdown: shutdown.clone(),
            cancelled: cancelled.clone(),
        };
        let index = tokio::sync::Mutex::new(());
        let _busy = index.lock().await;
        let mut waiting = make_job();
        let waiting = waiting.until(index.lock());
        tokio::pin!(waiting);
        tokio::select! {
            biased;
            _ = &mut waiting => panic!("the index is still held"),
            _ = std::future::ready(()) => {}
        }

        assert!(
            make_job()
                .capture(codec(), 4096)
                .await
                .unwrap()
                .windows(4)
                .any(|bytes| bytes == b"jpeg")
        );
        assert_eq!(slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn cancellation_reaps_the_active_codec() {
        for disconnect in [true, false] {
            let (stopping, shutdown) = watch::channel(false);
            let (cancel, cancelled) = watch::channel(false);
            let (running, started) = oneshot::channel();
            let admission = Arc::new(MediaAdmission::default());
            let codec_admission = admission.clone();
            let codec = tokio::spawn(async move {
                let slots = Semaphore::new(1);
                let mut job = DecodeJob {
                    slots: &slots,
                    admission: &codec_admission,
                    deadline: Instant::now() + Duration::from_secs(5),
                    decode_timeout: None,
                    shutdown,
                    cancelled,
                };
                let mut command = codec();
                command.env("OPENCUT_TEST_BLOCK_CODEC", "1");
                job.read(command, |stdout| async move {
                    let mut lines = BufReader::new(stdout).lines();
                    while let Some(line) = lines.next_line().await? {
                        if let Some(pid) = line.strip_prefix("pid=") {
                            running.send(pid.parse::<i32>().unwrap()).unwrap();
                            break;
                        }
                    }
                    lines.next_line().await
                })
                .await
            });
            let pid = timeout(Duration::from_secs(3), started)
                .await
                .unwrap()
                .unwrap();
            assert!(admission.try_full_playback().is_none());
            timeout(Duration::from_secs(1), admission.clip_activity())
                .await
                .unwrap();
            if disconnect {
                cancel.send_replace(true);
            } else {
                stopping.send_replace(true);
            }
            assert_eq!(
                timeout(Duration::from_secs(3), codec)
                    .await
                    .unwrap()
                    .unwrap(),
                Err(Failure::Cancelled)
            );
            assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
            assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
            timeout(Duration::from_secs(1), admission.clip_activity())
                .await
                .unwrap();
            assert!(admission.try_full_playback().is_some());
        }
    }
}
