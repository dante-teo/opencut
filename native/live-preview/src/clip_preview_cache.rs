use crate::{
    model::{ThumbnailSampling, ThumbnailTime},
    session::ClipPreviewSource,
};
use axum::body::Bytes;
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::OnceCell;

const MAX_ENTRIES: usize = 128;
pub const MAX_BYTES: usize = 256 * 1024;

type Slot = Arc<OnceCell<Option<Bytes>>>;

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
    entries: Mutex<VecDeque<(Key, Slot)>>,
}

impl ClipPreviewCache {
    pub fn get(&self, source: &ClipPreviewSource) -> Slot {
        let key = Key::from(source);
        let mut entries = self.entries.lock().unwrap();
        if let Some(index) = entries.iter().position(|(entry, _)| *entry == key) {
            let entry = entries.remove(index).unwrap();
            let slot = entry.1.clone();
            entries.push_back(entry);
            return slot;
        }
        let slot = Arc::new(OnceCell::new());
        if entries.len() == MAX_ENTRIES {
            let Some(index) = entries
                .iter()
                .position(|(_, slot)| Arc::strong_count(slot) == 1)
            else {
                return slot;
            };
            entries.remove(index);
        }
        entries.push_back((key, slot.clone()));
        slot
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::WaveformSource;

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
        let first = cache.get(&source);
        let second = cache.get(&source);
        assert!(Arc::ptr_eq(&first, &second));
        assert!(!Arc::ptr_eq(
            &first,
            &cache.get(&waveform("replaced-source", 1.0, 2.0))
        ));
        assert!(!Arc::ptr_eq(
            &first,
            &cache.get(&waveform("pinned-source", 1.0, 1.0))
        ));
        assert!(
            first
                .get_or_try_init(|| async { Err::<Option<Bytes>, _>(()) })
                .await
                .is_err()
        );
        let (a, b) = tokio::join!(
            first.get_or_init(|| async { Some(Bytes::from_static(&[42])) }),
            second.get_or_init(|| async { unreachable!("the first request owns this decode") }),
        );
        assert_eq!(a, b);
        assert_eq!(a.as_ref().unwrap().as_ref(), &[42]);
    }

    #[test]
    fn bounds_entries_and_keeps_active_decodes() {
        let cache = ClipPreviewCache::default();
        let active = cache.get(&waveform("active", 0.0, 2.0));
        for i in 0..MAX_ENTRIES * 2 {
            let source = waveform(&i.to_string(), 0.0, 2.0);
            cache.get(&source);
        }
        assert_eq!(cache.entries.lock().unwrap().len(), MAX_ENTRIES);
        assert!(Arc::ptr_eq(
            &active,
            &cache.get(&waveform("active", 0.0, 2.0))
        ));
    }
}
