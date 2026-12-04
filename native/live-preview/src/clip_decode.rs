use crate::{
    session::{ClipPreview, ClipPreviewSource},
    thumbnail, waveform,
};
use std::{future::Future, io, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::AsyncReadExt,
    process::{ChildStdout, Command},
    sync::{RwLock, Semaphore, watch},
    time::{Instant, sleep_until},
};

const THUMBNAILS: usize = 6;
const WAVEFORMS: usize = 2;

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
}

impl Default for ClipDecodes {
    fn default() -> Self {
        Self {
            thumbnails: Arc::new(Semaphore::new(THUMBNAILS)),
            waveforms: Arc::new(Semaphore::new(WAVEFORMS)),
            jobs: Arc::default(),
            thumbnail_indexes: Arc::default(),
            stopping: watch::channel(false).0,
        }
    }
}

impl ClipDecodes {
    pub async fn decode(&self, lease: ClipPreview, cancelled: watch::Receiver<bool>) -> Reply {
        let (slots, queue, decode) = match &lease.source {
            ClipPreviewSource::Thumbnail(..) => (&self.thumbnails, 12, 8),
            ClipPreviewSource::Waveform(..) => (&self.waveforms, 5, 5),
        };
        // Include index waiters in shutdown even when no process is running.
        let admitted = self.jobs.try_read().map_err(|_| Failure::Cancelled)?;
        let shutdown = self.stopping.subscribe();
        if *shutdown.borrow() || *cancelled.borrow() {
            return Err(Failure::Cancelled);
        }
        let mut job = DecodeJob {
            slots,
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
        // Waiters on a shared presentation index are not codec jobs yet.
        let slots = self.slots;
        let _slot = self
            .until(slots.acquire())
            .await?
            .map_err(|_| Failure::Cancelled)?;
        if let Some(timeout) = self.decode_timeout.take() {
            self.deadline = Instant::now() + timeout;
        }
        #[cfg(target_os = "linux")]
        {
            let owner = std::process::id() as libc::pid_t;
            // The runtime drives normal cleanup. The kernel also stops the
            // decoder if the service itself is killed before it can drain.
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
            // The group belongs to this job and the leader has yet to be reaped.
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

    #[tokio::test]
    async fn a_waiting_index_does_not_hold_the_only_codec_slot() {
        let slots = Semaphore::new(1);
        let (_owner, shutdown) = watch::channel(false);
        let (_caller, cancelled) = watch::channel(false);
        let make_job = || DecodeJob {
            slots: &slots,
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

        let mut codec = Command::new("/bin/sh");
        codec.args(["-c", "printf jpeg"]);
        assert_eq!(make_job().capture(codec, 4).await.unwrap(), b"jpeg");
        assert_eq!(slots.available_permits(), 1);
    }

    #[tokio::test]
    async fn cancellation_reaps_the_active_codec() {
        for disconnect in [true, false] {
            let (stopping, shutdown) = watch::channel(false);
            let (cancel, cancelled) = watch::channel(false);
            let (running, started) = oneshot::channel();
            let codec = tokio::spawn(async move {
                let slots = Semaphore::new(1);
                let mut job = DecodeJob {
                    slots: &slots,
                    deadline: Instant::now() + Duration::from_secs(5),
                    decode_timeout: None,
                    shutdown,
                    cancelled,
                };
                let mut command = Command::new("/bin/sh");
                command.args(["-c", "printf '%s\\n' \"$$\"; exec sleep 20"]);
                job.read(command, |stdout| async move {
                    let mut lines = BufReader::new(stdout).lines();
                    let pid: i32 = lines.next_line().await?.unwrap().parse().unwrap();
                    running.send(pid).unwrap();
                    lines.next_line().await
                })
                .await
            });
            let pid = timeout(Duration::from_secs(3), started)
                .await
                .unwrap()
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
        }
    }
}
