use crate::revision_diff::Diff;
use axum::body::Bytes;
use serde::{Deserialize, Serialize, Serializer};
use std::{
    cmp::Ordering,
    path::PathBuf,
    sync::{Arc, OnceLock},
};

pub const PROTOCOL: u8 = 1;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Rate {
    pub numerator: u64,
    pub denominator: u64,
}

impl Rate {
    fn is_safe_time(&self) -> bool {
        const MAX_SAFE: u64 = (1 << 53) - 1;
        self.numerator <= MAX_SAFE && (1..=MAX_SAFE).contains(&self.denominator)
    }

    pub(crate) fn compare(&self, other: &Self) -> Ordering {
        (u128::from(self.numerator) * u128::from(other.denominator))
            .cmp(&(u128::from(other.numerator) * u128::from(self.denominator)))
    }

    pub(crate) fn same_value(&self, other: &Self) -> bool {
        self.compare(other).is_eq()
    }

    pub(crate) fn duration_since(&self, start: &Self) -> (u128, u128) {
        let numerator = (u128::from(self.numerator) * u128::from(start.denominator))
            .saturating_sub(u128::from(start.numerator) * u128::from(self.denominator));
        let denominator = u128::from(self.denominator) * u128::from(start.denominator);
        let divisor = num_integer::gcd(numerator, denominator).max(1);
        (numerator / divisor, denominator / divisor)
    }

    fn seconds(&self) -> f64 {
        self.numerator as f64 / self.denominator as f64
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timeline {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scrub_key: Option<String>,
    pub name: String,
    pub frame_rate: Rate,
    pub frame_count: u64,
    pub width: u32,
    pub height: u32,
    pub tracks: Vec<Track>,
    pub markers: Vec<Marker>,
}

impl Timeline {
    pub fn item(&self, id: &str) -> Option<&Item> {
        self.tracks
            .iter()
            .flat_map(|track| &track.items)
            .find(|item| item.id == id)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Track {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub stable: bool,
    #[serde(skip_serializing)]
    pub signature: String,
    pub items: Vec<Item>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Item {
    pub id: String,
    pub label: String,
    pub kind: String,
    pub stable: bool,
    pub start: u64,
    pub end: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor: Option<u64>,
    #[serde(skip_serializing)]
    pub signature: String,
    #[serde(default, skip_serializing)]
    pub source: Option<ClipSource>,
    #[serde(
        default,
        rename(serialize = "hasThumbnails", deserialize = "thumbnail"),
        serialize_with = "serialize_source_availability",
        skip_serializing_if = "Option::is_none"
    )]
    pub thumbnail: Option<ThumbnailSource>,
    #[serde(
        default,
        rename(serialize = "hasWaveform", deserialize = "waveform"),
        serialize_with = "serialize_source_availability",
        skip_serializing_if = "Option::is_none"
    )]
    pub waveform: Option<WaveformSource>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ClipSource {
    pub(crate) asset: String,
    #[serde(default)]
    pub(crate) identity: Option<String>,
    pub(crate) start: Rate,
    pub(crate) end: Rate,
    pub(crate) speed: Rate,
}

impl ClipSource {
    pub(crate) fn same_media(&self, other: &Self) -> bool {
        self.asset == other.asset && self.identity == other.identity
    }

    fn range_seconds(&self) -> Option<(f64, f64)> {
        let start = self.start.seconds();
        let end = self.end.seconds();
        (start.is_finite() && start >= 0.0 && end.is_finite() && end > start)
            .then_some((start, end))
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct ThumbnailSource {
    pub path: PathBuf,
    pub stream: u32,
    pub sampling: ThumbnailSampling,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ThumbnailSampling {
    Still,
    Video {
        container_start: f64,
        stream_start: f64,
        time_base: Rate,
        freeze: Option<Rate>,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveformSource {
    pub path: PathBuf,
    pub stream: u32,
    pub seek_offset: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ThumbnailTime {
    pub numerator: u128,
    pub denominator: u128,
}

impl ThumbnailTime {
    fn reduced(numerator: u128, denominator: u128) -> Self {
        let divisor = num_integer::gcd(numerator, denominator);
        Self {
            numerator: numerator / divisor,
            denominator: denominator / divisor,
        }
    }
}

fn serialize_source_availability<T, S: Serializer>(
    source: &Option<T>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_bool(source.is_some())
}

impl Item {
    pub fn thumbnail_at(&self, slot: u8) -> Option<(&ThumbnailSource, ThumbnailTime)> {
        let percent = *[12u128, 50, 88].get(usize::from(slot))?;
        let thumbnail = self.thumbnail.as_ref()?;
        let timestamp = match &thumbnail.sampling {
            ThumbnailSampling::Still => ThumbnailTime {
                numerator: 0,
                denominator: 1,
            },
            ThumbnailSampling::Video {
                freeze: Some(at), ..
            } => {
                if !at.is_safe_time() {
                    return None;
                }
                ThumbnailTime::reduced(at.numerator.into(), at.denominator.into())
            }
            ThumbnailSampling::Video { freeze: None, .. } => {
                let ClipSource { start, end, .. } = self.source.as_ref()?;
                if !start.is_safe_time() || !end.is_safe_time() || !start.compare(end).is_lt() {
                    return None;
                }
                let n = u128::from(start.numerator) * u128::from(end.denominator) * (100 - percent)
                    + u128::from(end.numerator) * u128::from(start.denominator) * percent;
                let d = u128::from(start.denominator) * u128::from(end.denominator) * 100;
                ThumbnailTime::reduced(n, d)
            }
        };
        Some((thumbnail, timestamp))
    }

    pub fn waveform_range(&self) -> Option<(&WaveformSource, f64, f64)> {
        let waveform = self.waveform.as_ref()?;
        let (start, end) = self.source.as_ref()?.range_seconds()?;
        let seek = start + waveform.seek_offset;
        (seek.is_finite() && seek >= 0.0).then_some((waveform, seek, end - start))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Marker {
    pub id: String,
    pub label: String,
    pub frame: u64,
}

#[derive(Clone, Copy, Debug, Hash, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Frame,
    Window,
    Full,
}

impl Kind {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Frame => "png",
            _ => "mp4",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    pub protocol: u8,
    pub session_id: String,
    pub generation: u64,
    pub request_id: u64,
    pub revision: String,
    pub resource: String,
    pub kind: Kind,
    pub start: u64,
    pub end: u64,
    #[serde(flatten)]
    pub settings: Settings,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReviewAssembly {
    Full,
    Previous,
    Sections,
    Fallback,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewReuse {
    pub assembly: ReviewAssembly,
    pub audio_reused: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Settings {
    #[serde(default, skip_serializing)]
    pub restored: bool,
    #[serde(
        default,
        rename = "reviewReuse",
        skip_serializing_if = "Option::is_none"
    )]
    pub review_reuse: Option<ReviewReuse>,
    pub width: u32,
    pub height: u32,
    pub quality: String,
    pub composition: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub generation: u64,
    pub timeline: Arc<Timeline>,
    pub revision: Option<String>,
    pub base_generation: Option<u64>,
    pub diff: Arc<Diff>,
    pub full: Option<Media>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub review: bool,
    pub protocol: u8,
    pub session_id: String,
    pub generation: u64,
    pub candidate: Option<Version>,
    pub last_good: Option<Version>,
    pub error: Option<Failure>,
}

pub struct PublishedSnapshot {
    snapshot: Snapshot,
    json: OnceLock<serde_json::Result<Bytes>>,
}

impl Snapshot {
    pub fn publication(&self) -> Arc<PublishedSnapshot> {
        Arc::new(PublishedSnapshot {
            snapshot: self.clone(),
            json: OnceLock::new(),
        })
    }
}

impl PublishedSnapshot {
    pub fn json(&self) -> Result<&Bytes, &serde_json::Error> {
        self.json
            .get_or_init(|| serde_json::to_vec(&self.snapshot).map(Bytes::from))
            .as_ref()
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Failure {
    pub generation: u64,
    pub message: String,
    pub retryable: bool,
}

pub fn opening_frames(timeline: &Timeline) -> u64 {
    let rate = &timeline.frame_rate;
    rate.numerator.div_ceil(3 * rate.denominator)
}

pub fn window(frame: u64, timeline: &Timeline, lead_frames: Option<u64>) -> (u64, u64) {
    let Rate {
        numerator,
        denominator,
    } = timeline.frame_rate;
    let normal = (7 * numerator / denominator).max(1);
    let short = lead_frames
        .map(|lead| lead.saturating_mul(2).max(opening_frames(timeline)))
        .filter(|&ahead| ahead < normal);
    let (back, ahead) = short.map_or((numerator / denominator, normal), |ahead| (0, ahead));
    (
        frame.saturating_sub(back),
        frame.saturating_add(ahead).min(timeline.frame_count),
    )
}

#[cfg(test)]
pub(crate) fn rate(numerator: u64, denominator: u64) -> Rate {
    Rate {
        numerator,
        denominator,
    }
}

#[cfg(test)]
pub(crate) fn example_timeline(start: u64, end: u64, stable: bool) -> Timeline {
    Timeline {
        scrub_key: None,
        name: "Preview".into(),
        frame_rate: rate(30_000, 1001),
        frame_count: 3000,
        width: 640,
        height: 360,
        tracks: vec![Track {
            id: "video".into(),
            name: "Video".into(),
            kind: "video".into(),
            stable: true,
            signature: "track".into(),
            items: vec![Item {
                id: "clip:a".into(),
                label: "A".into(),
                kind: "clip".into(),
                stable,
                start,
                end,
                anchor: None,
                signature: "clip".into(),
                source: None,
                thumbnail: None,
                waveform: None,
            }],
        }],
        markers: vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fractional_windows_use_absolute_half_open_frame_ranges() {
        let timeline = example_timeline(20, 60, true);
        assert_eq!(window(0, &timeline, None), (0, 209));
        assert_eq!(window(230, &timeline, None), (201, 439));
        assert_eq!(window(2999, &timeline, None), (2970, 3000));
        assert_eq!(window(230, &timeline, Some(0)), (230, 240));
        assert_eq!(window(240, &timeline, Some(10)), (240, 260));
        assert_eq!(window(230, &timeline, Some(200)), (201, 439));
        assert_eq!(window(2999, &timeline, Some(10)), (2999, 3000));
    }

    #[test]
    fn clip_preview_ranges_keep_sources_private() {
        let mut last_good = Version {
            generation: 3,
            timeline: Arc::new(example_timeline(20, 60, true)),
            revision: Some("resolved".into()),
            base_generation: Some(2),
            diff: Arc::default(),
            full: None,
        };
        let timeline = Arc::make_mut(&mut last_good.timeline);
        let item = &mut timeline.tracks[0].items[0];
        item.source = Some(ClipSource {
            asset: "media".into(),
            identity: None,
            start: rate(1, 1),
            end: rate(3, 1),
            speed: rate(1, 1),
        });
        item.thumbnail = Some(ThumbnailSource {
            path: "private-source".into(),
            stream: 1,
            sampling: ThumbnailSampling::Video {
                container_start: 0.0,
                stream_start: 0.0,
                freeze: None,
                time_base: rate(1, 30),
            },
        });
        let mut sound = item.clone();
        sound.id = "clip:sound".into();
        sound.thumbnail = None;
        sound.waveform = Some(WaveformSource {
            path: "private-sound".into(),
            stream: 2,
            seek_offset: 0.5,
        });
        timeline.tracks.push(Track {
            id: "audio".into(),
            name: "Sound".into(),
            kind: "audio".into(),
            stable: true,
            signature: "sound".into(),
            items: vec![sound],
        });
        let picture = last_good.timeline.item("clip:a").unwrap();
        let sound = last_good.timeline.item("clip:sound").unwrap();
        let (source, time) = picture.thumbnail_at(1).unwrap();
        assert_eq!(
            (source.stream, time),
            (
                1,
                ThumbnailTime {
                    numerator: 2,
                    denominator: 1
                }
            )
        );
        assert!(picture.thumbnail_at(3).is_none());
        assert!(picture.waveform_range().is_none());
        let (source, seek, duration) = sound.waveform_range().unwrap();
        assert_eq!((source.stream, seek, duration), (2, 1.5, 2.0));
        assert!(sound.thumbnail_at(0).is_none());
        let public = serde_json::to_value(&last_good).unwrap();
        assert!(!public.to_string().contains("private-source"));
        assert!(!public.to_string().contains("private-sound"));
        assert_eq!(
            public["timeline"]["tracks"][0]["items"][0]["hasThumbnails"],
            true
        );
        assert_eq!(
            public["timeline"]["tracks"][1]["items"][0]["hasWaveform"],
            true
        );
    }

    #[test]
    fn frozen_video_uses_the_authored_time_for_every_thumbnail() {
        let mut timeline = example_timeline(20, 60, true);
        let item = &mut timeline.tracks[0].items[0];
        item.thumbnail = Some(ThumbnailSource {
            path: "pinned-video".into(),
            stream: 0,
            sampling: ThumbnailSampling::Video {
                container_start: 0.0,
                stream_start: 0.0,
                time_base: rate(1, 30),
                freeze: Some(rate(7, 4)),
            },
        });
        for slot in 0..3 {
            assert_eq!(
                item.thumbnail_at(slot).unwrap().1,
                ThumbnailTime {
                    numerator: 7,
                    denominator: 4
                }
            );
        }
        assert!(item.thumbnail_at(3).is_none());
    }
}
