use crate::revision_diff::Diff;
use serde::{Deserialize, Serialize, Serializer};
use std::{cmp::Ordering, path::PathBuf};

pub const PROTOCOL: u8 = 1;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Rate {
    pub numerator: u64,
    pub denominator: u64,
}

impl Rate {
    pub(crate) fn compare(&self, other: &Self) -> Ordering {
        (u128::from(self.numerator) * u128::from(other.denominator))
            .cmp(&(u128::from(other.numerator) * u128::from(self.denominator)))
    }

    pub(crate) fn same_value(&self, other: &Self) -> bool {
        self.compare(other).is_eq()
    }

    pub(crate) fn duration_since(&self, start: &Self) -> (u128, u128) {
        let (mut n, mut d) = (
            (u128::from(self.numerator) * u128::from(start.denominator))
                .saturating_sub(u128::from(start.numerator) * u128::from(self.denominator)),
            u128::from(self.denominator) * u128::from(start.denominator),
        );
        let (numerator, denominator) = (n, d);
        while d != 0 {
            (n, d) = (d, n % d);
        }
        (numerator / n.max(1), denominator / n.max(1))
    }

    fn seconds(&self) -> f64 {
        self.numerator as f64 / self.denominator as f64
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timeline {
    pub name: String,
    pub frame_rate: Rate,
    pub frame_count: u64,
    pub width: u32,
    pub height: u32,
    pub tracks: Vec<Track>,
    pub markers: Vec<Marker>,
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
        serialize_with = "serialize_thumbnail_availability",
        skip_serializing_if = "Option::is_none"
    )]
    pub thumbnail: Option<ThumbnailSource>,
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
    },
}

fn serialize_thumbnail_availability<S: Serializer>(
    source: &Option<ThumbnailSource>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_bool(source.is_some())
}

impl Item {
    pub fn thumbnail_at(&self, slot: u8) -> Option<(&ThumbnailSource, f64)> {
        let fraction = [0.12, 0.5, 0.88].get(usize::from(slot))?;
        let thumbnail = self.thumbnail.as_ref()?;
        if matches!(thumbnail.sampling, ThumbnailSampling::Still) {
            return Some((thumbnail, 0.0));
        }
        let source = self.source.as_ref()?;
        let start = source.start.seconds();
        let timestamp = start + (source.end.seconds() - start) * fraction;
        (timestamp.is_finite() && timestamp >= 0.0).then_some((thumbnail, timestamp))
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
pub struct Settings {
    pub width: u32,
    pub height: u32,
    pub quality: String,
    pub composition: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub generation: u64,
    pub timeline: Timeline,
    pub revision: Option<String>,
    pub base_generation: Option<u64>,
    pub diff: Diff,
    pub full: Option<Media>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub protocol: u8,
    pub session_id: String,
    pub generation: u64,
    pub candidate: Option<Version>,
    pub last_good: Option<Version>,
    pub error: Option<Failure>,
}

impl Snapshot {
    pub fn thumbnail(
        &self,
        generation: u64,
        id: &str,
        slot: u8,
    ) -> Option<(&ThumbnailSource, f64)> {
        [self.candidate.as_ref(), self.last_good.as_ref()]
            .into_iter()
            .flatten()
            .filter(|version| {
                version.generation == generation
                    && version.revision.is_some()
                    && version
                        .diff
                        .items
                        .iter()
                        .any(|change| change.id == id && change.kind.uses_thumbnails())
            })
            .find_map(|version| {
                version
                    .timeline
                    .tracks
                    .iter()
                    .flat_map(|track| &track.items)
                    .find(|item| item.id == id)
                    .and_then(|item| item.thumbnail_at(slot))
            })
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Failure {
    pub generation: u64,
    pub message: String,
    pub retryable: bool,
}

pub fn window(frame: u64, timeline: &Timeline) -> (u64, u64) {
    let Rate {
        numerator,
        denominator,
    } = timeline.frame_rate;
    let back = numerator / denominator;
    let ahead = (7 * numerator / denominator).max(1);
    (
        frame.saturating_sub(back),
        frame.saturating_add(ahead).min(timeline.frame_count),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::revision_diff::{Change, ChangeKind};

    fn timeline() -> Timeline {
        Timeline {
            name: "Preview".into(),
            frame_rate: Rate {
                numerator: 30_000,
                denominator: 1001,
            },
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
                    stable: true,
                    start: 20,
                    end: 60,
                    anchor: None,
                    signature: "clip".into(),
                    source: None,
                    thumbnail: None,
                }],
            }],
            markers: vec![],
        }
    }

    #[test]
    fn fractional_windows_use_absolute_half_open_frame_ranges() {
        let timeline = timeline();
        assert_eq!(window(0, &timeline), (0, 209));
        assert_eq!(window(230, &timeline), (201, 439));
        assert_eq!(window(2999, &timeline), (2970, 3000));
    }

    #[test]
    fn thumbnail_uses_the_resolved_version_with_a_private_source() {
        let mut last_good = Version {
            generation: 3,
            timeline: timeline(),
            revision: Some("resolved".into()),
            base_generation: Some(2),
            diff: Diff {
                items: vec![Change {
                    id: "clip:a".into(),
                    kind: ChangeKind::Slipped,
                    before: None,
                    after: None,
                    direction: Some(1),
                }],
                ..Diff::default()
            },
            full: None,
        };
        let candidate = last_good.clone();
        let item = &mut last_good.timeline.tracks[0].items[0];
        item.source = Some(ClipSource {
            asset: "media".into(),
            identity: None,
            start: Rate {
                numerator: 1,
                denominator: 1,
            },
            end: Rate {
                numerator: 3,
                denominator: 1,
            },
            speed: Rate {
                numerator: 1,
                denominator: 1,
            },
        });
        item.thumbnail = Some(ThumbnailSource {
            path: "private-source".into(),
            stream: 1,
            sampling: ThumbnailSampling::Video {
                container_start: 0.0,
                stream_start: 0.0,
                time_base: Rate {
                    numerator: 1,
                    denominator: 30,
                },
            },
        });
        let snapshot = Snapshot {
            protocol: PROTOCOL,
            session_id: "session".into(),
            generation: 3,
            candidate: Some(candidate),
            last_good: Some(last_good),
            error: None,
        };
        let (source, time) = snapshot.thumbnail(3, "clip:a", 1).unwrap();
        assert_eq!((source.stream, time), (1, 2.0));
        assert!(snapshot.thumbnail(2, "clip:a", 1).is_none());
        assert!(snapshot.thumbnail(3, "clip:a", 3).is_none());
        let public = serde_json::to_value(&snapshot).unwrap();
        assert!(!public.to_string().contains("private-source"));
        assert_eq!(
            public["lastGood"]["timeline"]["tracks"][0]["items"][0]["hasThumbnails"],
            true
        );
    }
}
