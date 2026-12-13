use crate::{
    clip_decode::Failure,
    model::{ThumbnailSampling, ThumbnailTime},
    session::ClipPreviewSource,
};
use axum::body::Bytes;
use std::{
    collections::VecDeque,
    future::Future,
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::watch;

const MAX_ENTRIES: usize = 128;
pub const MAX_BYTES: usize = 256 * 1024;

type Reply = Result<Option<Bytes>, Failure>;

#[derive(Default)]
enum SlotState {
    #[default]
    Idle,
    Decoding(Weak<watch::Sender<Option<Reply>>>),
    Ready(Option<Bytes>),
}

#[derive(Default)]
pub struct Slot(Mutex<SlotState>);

impl Slot {
    pub async fn load<F, D>(self: &Arc<Self>, decode: D) -> Reply
    where
        F: Future<Output = Reply> + Send + 'static,
        D: FnOnce(watch::Receiver<bool>) -> F + Send + 'static,
    {
        let mut client = {
            let mut state = self.0.lock().unwrap();
            let active = match &*state {
                SlotState::Ready(result) => return Ok(result.clone()),
                SlotState::Decoding(active) => active.upgrade(),
                SlotState::Idle => None,
            };
            if let Some(active) = active {
                active.subscribe()
            } else {
                let (notice, client) = watch::channel(None);
                let notice = Arc::new(notice);
                *state = SlotState::Decoding(Arc::downgrade(&notice));
                let slot = self.clone();
                tokio::spawn(async move {
                    let (cancel, cancelled) = watch::channel(false);
                    let job = decode(cancelled);
                    tokio::pin!(job);
                    let result = tokio::select! {
                        result = &mut job => result,
                        _ = notice.closed() => {
                            cancel.send_replace(true);
                            // Keep this entry active until its managed codec is reaped.
                            job.await
                        }
                    };
                    *slot.0.lock().unwrap() = match &result {
                        Ok(bytes) => SlotState::Ready(bytes.clone()),
                        Err(_) => SlotState::Idle,
                    };
                    notice.send_replace(Some(result));
                });
                client
            }
        };
        client
            .wait_for(Option::is_some)
            .await
            .map_err(|_| Failure::Codec)?
            .clone()
            .expect("a completed decode has a reply")
    }
}

#[derive(PartialEq)]
struct Key {
    // The adapter creates a new private path for every source identity and
    // the revision registry admits only requests with a live source lease.
    path: PathBuf,
    stream: u32,
    sample: Sample,
}

#[derive(PartialEq)]
enum Sample {
    Still,
    Thumbnail {
        time: ThumbnailTime,
        origin: u64,
        stream_start: u64,
        time_base: (u64, u64),
    },
    Waveform {
        seek: u64,
        duration: u64,
    },
}

impl From<&ClipPreviewSource> for Key {
    fn from(source: &ClipPreviewSource) -> Self {
        match source {
            ClipPreviewSource::Thumbnail(source, time) => {
                let sample = match &source.sampling {
                    ThumbnailSampling::Still => Sample::Still,
                    ThumbnailSampling::Video {
                        container_start,
                        stream_start,
                        time_base,
                        ..
                    } => Sample::Thumbnail {
                        time: *time,
                        origin: container_start.to_bits(),
                        stream_start: stream_start.to_bits(),
                        time_base: (time_base.numerator, time_base.denominator),
                    },
                };
                Self {
                    path: source.path.clone(),
                    stream: source.stream,
                    sample,
                }
            }
            ClipPreviewSource::Waveform(source, seek, duration) => Self {
                path: source.path.clone(),
                stream: source.stream,
                sample: Sample::Waveform {
                    seek: seek.to_bits(),
                    duration: duration.to_bits(),
                },
            },
        }
    }
}

#[derive(Default)]
pub struct ClipPreviewCache {
    entries: Mutex<VecDeque<(Key, Arc<Slot>)>>,
}

impl ClipPreviewCache {
    pub fn get(&self, source: &ClipPreviewSource) -> Option<Arc<Slot>> {
        let key = Key::from(source);
        let mut entries = self.entries.lock().unwrap();
        // Repeated requests for the newest sample need neither a scan nor a move.
        if let Some((recent, slot)) = entries.back() {
            if *recent == key {
                return Some(slot.clone());
            }
        }
        if let Some(index) = entries.iter().rposition(|(entry, _)| *entry == key) {
            let entry = entries.remove(index).unwrap();
            let slot = entry.1.clone();
            entries.push_back(entry);
            return Some(slot);
        }
        if entries.len() == MAX_ENTRIES {
            let index = entries
                .iter()
                .position(|(_, slot)| Arc::strong_count(slot) == 1)?;
            entries.remove(index);
        }
        let slot = Arc::new(Slot::default());
        entries.push_back((key, slot.clone()));
        Some(slot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::WaveformSource;
    use std::{future::poll_fn, task::Poll};
    use tokio::sync::oneshot;
    use tokio::time::{Duration, timeout};

    fn waveform(path: &str, seek: f64, duration: f64) -> ClipPreviewSource {
        ClipPreviewSource::Waveform(
            WaveformSource {
                path: path.into(),
                stream: 1,
                seek_offset: 0.0,
            },
            seek,
            duration,
        )
    }

    #[tokio::test]
    async fn shares_same_source_range_and_retries_unfinished_results() {
        let cache = ClipPreviewCache::default();
        let source = waveform("pinned-source", 1.0, 2.0);
        let first = cache.get(&source).unwrap();
        let second = cache.get(&source).unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert!(!Arc::ptr_eq(
            &first,
            &cache.get(&waveform("replaced-source", 1.0, 2.0)).unwrap()
        ));
        assert!(!Arc::ptr_eq(
            &first,
            &cache.get(&waveform("pinned-source", 1.0, 1.0)).unwrap()
        ));
        assert_eq!(
            first.load(|_| async { Err(Failure::Deadline) }).await,
            Err(Failure::Deadline)
        );
        let (a, b) = tokio::join!(
            first.load(|_| async { Ok(Some(Bytes::from_static(&[42]))) }),
            second.load(|_| async { unreachable!("the first request started this decode") }),
        );
        assert_eq!(a, b);
        assert_eq!(a.unwrap().unwrap().as_ref(), &[42]);
    }

    #[tokio::test]
    async fn shared_decode_outlives_first_client() {
        let slot = Arc::new(Slot::default());
        let (started, running) = oneshot::channel();
        let (finish, done) = oneshot::channel();
        let first = tokio::spawn({
            let slot = slot.clone();
            async move {
                slot.load(move |mut cancelled| async move {
                    started.send(()).unwrap();
                    tokio::select! {
                        _ = cancelled.wait_for(|&cancelled| cancelled) => Err(Failure::Cancelled),
                        _ = done => Ok(Some(Bytes::from_static(&[42]))),
                    }
                })
                .await
            }
        });
        running.await.unwrap();
        let second =
            slot.load(|_| async { unreachable!("a waiting client must reuse the live decode") });
        tokio::pin!(second);
        assert!(poll_fn(|cx| Poll::Ready(second.as_mut().poll(cx).is_pending())).await);
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        finish.send(()).unwrap();
        assert_eq!(
            timeout(Duration::from_secs(2), second)
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .as_ref(),
            &[42]
        );
    }

    #[tokio::test]
    async fn last_disconnect_cancels_then_drains_before_reuse() {
        let slot = Arc::new(Slot::default());
        let (started, running) = oneshot::channel();
        let (stopped, draining) = oneshot::channel();
        let (release, drained) = oneshot::channel();
        let first = tokio::spawn({
            let slot = slot.clone();
            async move {
                slot.load(move |mut cancelled| async move {
                    started.send(()).unwrap();
                    cancelled.wait_for(|&cancelled| cancelled).await.unwrap();
                    stopped.send(()).unwrap();
                    drained.await.unwrap();
                    Err(Failure::Cancelled)
                })
                .await
            }
        });
        running.await.unwrap();
        first.abort();
        timeout(Duration::from_secs(2), draining)
            .await
            .unwrap()
            .unwrap();
        let waiting = slot.load(|_| async { unreachable!("previous codec is still draining") });
        tokio::pin!(waiting);
        assert!(poll_fn(|cx| Poll::Ready(waiting.as_mut().poll(cx).is_pending())).await);
        release.send(()).unwrap();
        assert_eq!(
            timeout(Duration::from_secs(2), waiting).await.unwrap(),
            Err(Failure::Cancelled)
        );
        assert_eq!(slot.load(|_| async { Ok(None) }).await, Ok(None));
    }

    #[test]
    fn bounds_entries_and_keeps_active_decodes() {
        let cache = ClipPreviewCache::default();
        let active = cache.get(&waveform("active", 0.0, 2.0)).unwrap();
        for i in 0..MAX_ENTRIES * 2 {
            let source = waveform(&i.to_string(), 0.0, 2.0);
            assert!(cache.get(&source).is_some());
        }
        assert_eq!(cache.entries.lock().unwrap().len(), MAX_ENTRIES);
        assert!(Arc::ptr_eq(
            &active,
            &cache.get(&waveform("active", 0.0, 2.0)).unwrap()
        ));
    }

    #[test]
    fn refuses_queue_growth_until_an_entry_is_released() {
        let cache = ClipPreviewCache::default();
        let mut active: Vec<_> = (0..MAX_ENTRIES)
            .map(|i| cache.get(&waveform(&i.to_string(), 0.0, 2.0)).unwrap())
            .collect();
        let queued = waveform("next", 0.0, 2.0);
        assert!(cache.get(&queued).is_none());
        active.pop();
        assert!(cache.get(&queued).is_some());
    }
}
