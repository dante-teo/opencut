use crate::{
    session::{ClipPreview, ClipPreviewSource},
    thumbnail, waveform,
};
use std::{future::Future, io, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::AsyncReadExt,
    process::{ChildStdout, Command},
    sync::{Semaphore, oneshot, watch},
    time::{Instant, sleep_until, timeout},
};

const THUMBNAILS: u32 = 6;
const WAVEFORMS: u32 = 2;

#[derive(Debug, PartialEq, Eq)]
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
    thumbnail_indexes: Arc<thumbnail::ThumbnailIndexes>,
    stopping: watch::Sender<bool>,
}

impl Default for ClipDecodes {
    fn default() -> Self {
        Self {
            thumbnails: Arc::new(Semaphore::new(THUMBNAILS as usize)),
            waveforms: Arc::new(Semaphore::new(WAVEFORMS as usize)),
            thumbnail_indexes: Arc::default(),
            stopping: watch::channel(false).0,
        }
    }
}

impl ClipDecodes {
    pub async fn decode(&self, lease: ClipPreview) -> Reply {
        let (slots, queue, deadline) = match &lease.source {
            ClipPreviewSource::Thumbnail(..) => (&self.thumbnails, 12, 8),
            ClipPreviewSource::Waveform(..) => (&self.waveforms, 5, 5),
        };
        let mut shutdown = self.stopping.subscribe();
        let slot = tokio::select! {
            biased;
            _ = shutdown.wait_for(|&stopping| stopping) => return Err(Failure::Cancelled),
            permit = timeout(Duration::from_secs(queue), slots.clone().acquire_owned()) => {
                permit.map_err(|_| Failure::Deadline)?.map_err(|_| Failure::Cancelled)?
            }
        };
        let (reply, result) = oneshot::channel();
        let thumbnail_indexes = self.thumbnail_indexes.clone();
        // The task owns the slot and pinned source until every child has stopped,
        // including if the HTTP future is dropped during a decode.
        tokio::spawn(async move {
            let mut job = DecodeJob {
                deadline: Instant::now() + Duration::from_secs(deadline),
                shutdown,
                reply,
            };
            let result = match &lease.source {
                ClipPreviewSource::Thumbnail(source, time) => {
                    thumbnail::decode(&mut job, &thumbnail_indexes, source, *time).await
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
            drop(slot);
            let _ = job.reply.send(result);
        });
        result.await.unwrap_or(Err(Failure::Codec))
    }

    pub async fn stop(&self) {
        self.stopping.send_replace(true);
        let _drained = tokio::join!(
            self.thumbnails.acquire_many(THUMBNAILS),
            self.waveforms.acquire_many(WAVEFORMS),
        );
    }
}

pub struct DecodeJob {
    deadline: Instant,
    shutdown: watch::Receiver<bool>,
    reply: oneshot::Sender<Reply>,
}

impl DecodeJob {
    pub async fn until<T>(&mut self, work: impl Future<Output = T>) -> Result<T, Failure> {
        tokio::select! {
            biased;
            _ = self.reply.closed() => Err(Failure::Cancelled),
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
        if self.reply.is_closed() || *self.shutdown.borrow() {
            return Err(Failure::Cancelled);
        }
        if Instant::now() >= self.deadline {
            return Err(Failure::Deadline);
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

    #[tokio::test]
    async fn cancellation_reaps_the_active_codec() {
        for disconnect in [true, false] {
            let (stopping, shutdown) = watch::channel(false);
            let (reply, result) = oneshot::channel();
            let (running, started) = oneshot::channel();
            let mut job = DecodeJob {
                deadline: Instant::now() + Duration::from_secs(5),
                shutdown,
                reply,
            };
            let codec = tokio::spawn(async move {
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
                drop(result);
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
