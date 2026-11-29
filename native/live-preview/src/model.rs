use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const PROTOCOL: u8 = 1;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Rate {
    pub numerator: u64,
    pub denominator: u64,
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
    #[serde(skip_serializing)]
    pub signature: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Marker {
    pub id: String,
    pub label: String,
    pub frame: u64,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Diff {
    pub items: Vec<Change>,
    pub tracks: Vec<Change>,
    pub markers: bool,
    pub settings: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub id: String,
    pub kind: ChangeKind,
    pub before: Option<Bounds>,
    pub after: Option<Bounds>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bounds {
    pub track: String,
    pub start: u64,
    pub end: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Added,
    Removed,
    Changed,
    Moved,
    Resized,
}

pub fn diff(before: Option<&Timeline>, after: &Timeline) -> Diff {
    let Some(before) = before else {
        return Diff::default();
    };
    let mut changes = Diff {
        markers: before.markers != after.markers,
        settings: before.name != after.name
            || before.frame_rate.numerator != after.frame_rate.numerator
            || before.frame_rate.denominator != after.frame_rate.denominator
            || before.frame_count != after.frame_count
            || before.width != after.width
            || before.height != after.height,
        ..Diff::default()
    };
    let mut old_tracks: HashMap<_, _> = before
        .tracks
        .iter()
        .enumerate()
        .map(|(index, track)| (&track.id, (index, track)))
        .collect();
    let mut old_items: HashMap<_, _> = before
        .tracks
        .iter()
        .flat_map(|track| {
            track
                .items
                .iter()
                .map(move |item| (&item.id, (track, item)))
        })
        .collect();
    for (index, track) in after.tracks.iter().enumerate() {
        let kind = match old_tracks.remove(&track.id) {
            None => Some(ChangeKind::Added),
            Some((old_index, old)) if track.stable && old.stable && old_index != index => {
                Some(ChangeKind::Moved)
            }
            Some((old_index, old)) if old.signature != track.signature || old_index != index => {
                Some(ChangeKind::Changed)
            }
            _ => None,
        };
        if let Some(kind) = kind {
            changes.tracks.push(Change {
                id: track.id.clone(),
                kind,
                before: None,
                after: None,
            });
        }
        for item in &track.items {
            let old = old_items.remove(&item.id);
            let kind = match old {
                None => Some(ChangeKind::Added),
                Some((old_track, old))
                    if old.signature == item.signature
                        && old_track.id == track.id
                        && old.start == item.start
                        && old.end == item.end =>
                {
                    None
                }
                Some((old_track, old)) if item.stable && old.stable => {
                    if old_track.id != track.id
                        || (old.start != item.start && old.end - old.start == item.end - item.start)
                    {
                        Some(ChangeKind::Moved)
                    } else if old.start != item.start || old.end != item.end {
                        Some(ChangeKind::Resized)
                    } else {
                        Some(ChangeKind::Changed)
                    }
                }
                _ => Some(ChangeKind::Changed),
            };
            if let Some(kind) = kind {
                changes.items.push(Change {
                    id: item.id.clone(),
                    kind,
                    before: old.map(|(track, clip)| bounds(track, clip)),
                    after: Some(bounds(track, item)),
                });
            }
        }
    }
    for track in &before.tracks {
        if old_tracks.contains_key(&track.id) {
            changes.tracks.push(Change {
                id: track.id.clone(),
                kind: ChangeKind::Removed,
                before: None,
                after: None,
            });
        }
        for item in &track.items {
            if old_items.contains_key(&item.id) {
                changes.items.push(Change {
                    id: item.id.clone(),
                    kind: ChangeKind::Removed,
                    before: Some(bounds(track, item)),
                    after: None,
                });
            }
        }
    }
    changes
}

fn bounds(track: &Track, item: &Item) -> Bounds {
    Bounds {
        track: track.id.clone(),
        start: item.start,
        end: item.end,
    }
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

    fn example(start: u64, end: u64, stable: bool) -> Timeline {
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
                    stable,
                    start,
                    end,
                    signature: "clip".into(),
                }],
            }],
            markers: vec![],
        }
    }

    #[test]
    fn diff_classifies_only_explicit_movement_and_keeps_noop_quiet() {
        let before = example(20, 60, true);
        assert!(diff(Some(&before), &before).items.is_empty());
        let moved = example(40, 80, true);
        assert_eq!(diff(Some(&before), &moved).items[0].kind, ChangeKind::Moved);
        let resized = example(20, 65, true);
        assert_eq!(
            diff(Some(&before), &resized).items[0].kind,
            ChangeKind::Resized
        );
        let guessed = example(40, 80, false);
        assert_eq!(
            diff(Some(&before), &guessed).items[0].kind,
            ChangeKind::Changed
        );
    }

    #[test]
    fn fractional_windows_use_absolute_half_open_frame_ranges() {
        let timeline = example(20, 60, true);
        assert_eq!(window(0, &timeline), (0, 209));
        assert_eq!(window(230, &timeline), (201, 439));
        assert_eq!(window(2999, &timeline), (2970, 3000));
    }
}
