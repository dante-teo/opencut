use crate::model::{Item, Timeline, Track};
use serde::Serialize;
use std::{
    cmp::{Ordering, Reverse},
    collections::{HashMap, HashSet},
};

#[derive(Clone, Debug, Default, Serialize)]
pub struct Diff {
    pub items: Vec<Change>,
    pub tracks: Vec<Change>,
    pub splits: Vec<CutPair>,
    pub joins: Vec<CutPair>,
    pub ripples: Vec<Ripple>,
    pub markers: bool,
    pub settings: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CutPair {
    pub original: String,
    pub left: String,
    pub right: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Ripple {
    pub at: u64,
    pub items: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Change {
    pub id: String,
    pub kind: ChangeKind,
    pub before: Option<Bounds>,
    pub after: Option<Bounds>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<i8>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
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
    Replaced,
    Slipped,
}

impl Change {
    fn track(id: &str, kind: ChangeKind) -> Self {
        Self {
            id: id.into(),
            kind,
            before: None,
            after: None,
            direction: None,
        }
    }

    fn item(
        kind: ChangeKind,
        before: Option<Placement<'_>>,
        after: Option<Placement<'_>>,
        direction: Option<i8>,
    ) -> Self {
        Self {
            id: after
                .or(before)
                .expect("an item change has a placement")
                .item
                .id
                .clone(),
            kind,
            before: before.map(Placement::bounds),
            after: after.map(Placement::bounds),
            direction,
        }
    }
}

#[derive(Clone, Copy)]
struct Placement<'a> {
    track: &'a str,
    item: &'a Item,
}

impl Placement<'_> {
    fn bounds(self) -> Bounds {
        Bounds {
            track: self.track.into(),
            start: self.item.start,
            end: self.item.end,
        }
    }

    fn same_bounds(self, other: Self) -> bool {
        self.track == other.track
            && self.item.start == other.item.start
            && self.item.end == other.item.end
    }
}

struct TimelineIndex<'a> {
    tracks: HashMap<&'a str, (usize, &'a Track)>,
    items: HashMap<&'a str, Placement<'a>>,
}

impl<'a> TimelineIndex<'a> {
    fn new(timeline: &'a Timeline) -> Self {
        let mut items = HashMap::with_capacity(timeline.tracks.iter().map(|t| t.items.len()).sum());
        items.extend(placements(timeline).map(|p| (p.item.id.as_str(), p)));
        Self {
            tracks: timeline
                .tracks
                .iter()
                .enumerate()
                .map(|(row, track)| (track.id.as_str(), (row, track)))
                .collect(),
            items,
        }
    }
}

fn placements(timeline: &Timeline) -> impl Iterator<Item = Placement<'_>> {
    timeline.tracks.iter().flat_map(|track| {
        track.items.iter().map(move |item| Placement {
            track: &track.id,
            item,
        })
    })
}

pub fn diff(before: Option<&Timeline>, after: &Timeline) -> Diff {
    let Some(before) = before else {
        return Diff::default();
    };
    let previous = TimelineIndex::new(before);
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

    for (index, track) in after.tracks.iter().enumerate() {
        let kind = match previous.tracks.get(track.id.as_str()) {
            None => Some(ChangeKind::Added),
            Some(&(old_index, old)) if old.stable && track.stable && old_index != index => {
                Some(ChangeKind::Moved)
            }
            Some(&(old_index, old)) if old.signature != track.signature || old_index != index => {
                Some(ChangeKind::Changed)
            }
            _ => None,
        };
        if let Some(kind) = kind {
            changes.tracks.push(Change::track(&track.id, kind));
        }
    }
    for new in placements(after) {
        let old = previous.items.get(new.item.id.as_str()).copied();
        let (kind, direction) = match old {
            Some(old) => match compare_placement(old, new) {
                Some(change) => change,
                None => continue,
            },
            None => (ChangeKind::Added, None),
        };
        changes
            .items
            .push(Change::item(kind, old, Some(new), direction));
    }
    // Matching ID sequences prove there are no removals, including when
    // the revision changes only markers, settings or track metadata.
    fn track_shape(track: &Track) -> (&str, usize) {
        (track.id.as_str(), track.items.len())
    }
    if changes.items.is_empty()
        && before
            .tracks
            .iter()
            .map(track_shape)
            .eq(after.tracks.iter().map(track_shape))
        && placements(before)
            .map(|p| &p.item.id)
            .eq(placements(after).map(|p| &p.item.id))
    {
        return changes;
    }
    let current = TimelineIndex::new(after);
    for track in &before.tracks {
        if !current.tracks.contains_key(track.id.as_str()) {
            changes
                .tracks
                .push(Change::track(&track.id, ChangeKind::Removed));
        }
    }
    for old in placements(before) {
        if !current.items.contains_key(old.item.id.as_str()) {
            changes
                .items
                .push(Change::item(ChangeKind::Removed, Some(old), None, None));
        }
    }

    if !changes.items.is_empty() && before.frame_rate.same_value(&after.frame_rate) {
        changes.splits = find_cuts(before, &previous, &current);
        changes.joins = find_cuts(after, &current, &previous);
        changes.ripples = find_ripples(before, &current, &changes);
    }
    changes
}

fn compare_placement(old: Placement<'_>, new: Placement<'_>) -> Option<(ChangeKind, Option<i8>)> {
    use ChangeKind::{Changed, Moved, Replaced, Resized, Slipped};
    let (a, b) = (old.item, new.item);
    let same_bounds = old.same_bounds(new);
    if a.stable && b.stable {
        if let (Some(old_source), Some(new_source)) = (&a.source, &b.source) {
            if !old_source.same_media(new_source) {
                return Some((Replaced, None));
            }
            let start = new_source.start.compare(&old_source.start);
            if same_bounds
                && start != Ordering::Equal
                && old_source.speed.same_value(&new_source.speed)
                && old_source.end.duration_since(&old_source.start)
                    == new_source.end.duration_since(&new_source.start)
            {
                return Some((Slipped, Some(if start == Ordering::Less { -1 } else { 1 })));
            }
        }
        if !same_bounds {
            let moved = old.track != new.track
                || (a.start != b.start && a.end - a.start == b.end - b.start);
            return Some((if moved { Moved } else { Resized }, None));
        }
    }
    (!same_bounds || a.signature != b.signature).then_some((Changed, None))
}

/// Find a whole clip and its two pieces. Swapping the inputs detects joins.
fn find_cuts(
    before: &Timeline,
    previous: &TimelineIndex<'_>,
    current: &TimelineIndex<'_>,
) -> Vec<CutPair> {
    let mut cuts = Vec::new();
    for track in &before.tracks {
        let Some((_, next)) = current.tracks.get(track.id.as_str()) else {
            continue;
        };
        let mut starts: HashMap<_, Vec<_>> = HashMap::new();
        let mut ends: HashMap<_, Vec<_>> = HashMap::new();
        for item in next.items.iter().filter(|item| item.source.is_some()) {
            starts.entry(item.start).or_default().push(item);
            ends.entry(item.end).or_default().push(item);
        }
        for whole in &track.items {
            let Some(source) = &whole.source else {
                continue;
            };
            let retained = current.items.get(whole.id.as_str());
            if retained.is_some_and(|retained| {
                retained.track != track.id
                    || (retained.item.start == whole.start && retained.item.end == whole.end)
            }) {
                continue;
            }
            let (Some(lefts), Some(rights)) = (starts.get(&whole.start), ends.get(&whole.end))
            else {
                continue;
            };
            let is_piece = |item: &Item| {
                (item.id == whole.id || !previous.items.contains_key(item.id.as_str()))
                    && item.source.as_ref().is_some_and(|piece| {
                        piece.same_media(source) && piece.speed.same_value(&source.speed)
                    })
            };
            let mut pairs = lefts.iter().flat_map(|&left| {
                rights.iter().filter_map(move |&right| {
                    let a = left.source.as_ref()?;
                    let b = right.source.as_ref()?;
                    (whole.start < left.end
                        && left.end == right.start
                        && right.start < whole.end
                        && is_piece(left)
                        && is_piece(right)
                        && a.start.same_value(&source.start)
                        && a.end.same_value(&b.start)
                        && b.end.same_value(&source.end)
                        && (retained.is_none() || left.id == whole.id || right.id == whole.id))
                        .then_some((left, right))
                })
            });
            if let (Some((left, right)), None) = (pairs.next(), pairs.next()) {
                cuts.push(CutPair {
                    original: whole.id.clone(),
                    left: left.id.clone(),
                    right: right.id.clone(),
                });
            }
        }
    }
    // Ambiguous matches should fall back to ordinary item changes.
    let mut uses = HashMap::new();
    for cut in &cuts {
        for id in [&cut.left, &cut.right] {
            *uses.entry(id.clone()).or_insert(0) += 1;
        }
    }
    cuts.retain(|cut| uses[&cut.left] == 1 && uses[&cut.right] == 1);
    cuts
}

fn ripple_anchor(change: &Change) -> Option<(&str, u64, i128)> {
    let (track, at, from, to) = match (&change.before, &change.after) {
        (None, Some(b)) => (&b.track, b.start, b.start, b.end),
        (Some(a), None) => (&a.track, a.end, a.end, a.start),
        (Some(a), Some(b)) if a.track == b.track && a.start == b.start => {
            (&a.track, a.end, a.end, b.end)
        }
        _ => return None,
    };
    (from != to).then_some((track, at, i128::from(to) - i128::from(from)))
}

// Only the trailing run of equally shifted items can follow a ripple edit.
#[derive(Default)]
struct RippleTail<'a> {
    delta: Option<i128>,
    last_conflict: Option<u64>,
    items: Vec<&'a Item>,
}

impl<'a> RippleTail<'a> {
    fn push(&mut self, item: &'a Item, delta: Option<i128>) {
        if self.delta != delta {
            self.last_conflict = self.items.last().map(|last| last.start);
            self.items.clear();
            self.delta = delta;
        }
        self.items.push(item);
    }

    fn matches(&self, at: u64, delta: i128) -> bool {
        self.delta == Some(delta) && self.last_conflict.is_none_or(|start| start < at)
    }
}

fn find_ripples(before: &Timeline, current: &TimelineIndex<'_>, diff: &Diff) -> Vec<Ripple> {
    let cuts: HashSet<_> = diff
        .splits
        .iter()
        .chain(&diff.joins)
        .flat_map(|cut| [cut.original.as_str(), cut.left.as_str(), cut.right.as_str()])
        .collect();
    let mut anchors: Vec<_> = diff
        .items
        .iter()
        .filter(|change| change.id.starts_with("clip:") && !cuts.contains(change.id.as_str()))
        .filter_map(ripple_anchor)
        .collect();
    if anchors.is_empty() {
        return Vec::new();
    }
    // A later edit owns its followers when multiple anchors share a delta.
    anchors.sort_by_key(|(_, at, _)| Reverse(*at));
    let mut followers: Vec<_> = placements(before)
        .filter_map(|old| {
            let new = *current.items.get(old.item.id.as_str())?;
            (old.track == new.track
                && old.item.stable
                && new.item.stable
                && old.item.kind != "transition"
                && !cuts.contains(old.item.id.as_str()))
            .then_some((old, new))
        })
        .collect();
    followers.sort_by_key(|(old, _)| old.item.start);
    let mut global = RippleTail::default();
    let mut rows = HashMap::<_, RippleTail>::new();
    for (old, new) in followers {
        let shift = i128::from(new.item.start) - i128::from(old.item.start);
        let delta = (shift == i128::from(new.item.end) - i128::from(old.item.end)
            && old.item.signature == new.item.signature)
            .then_some(shift);
        global.push(old.item, delta);
        rows.entry(old.track).or_default().push(old.item, delta);
    }

    let mut claimed = HashSet::new();
    let mut ripples = Vec::new();
    for (track, at, delta) in anchors {
        let tail = if global.matches(at, delta) {
            &mut global
        } else if let Some(row) = rows.get_mut(track).filter(|row| row.matches(at, delta)) {
            row
        } else {
            continue;
        };
        // Anchors run latest first. Each scope visits a qualifying item once.
        let start = tail.items.partition_point(|item| item.start < at);
        let items: Vec<_> = tail
            .items
            .drain(start..)
            .filter(|item| claimed.insert(item.id.as_str()))
            .map(|item| item.id.clone())
            .collect();
        if !items.is_empty() {
            ripples.push(Ripple { at, items });
        }
    }
    ripples
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{ClipSource, Rate};

    fn example(start: u64, end: u64, stable: bool) -> Timeline {
        Timeline {
            scrub_key: None,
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

    fn source(start: u64, end: u64) -> ClipSource {
        let time = |numerator| Rate {
            numerator,
            denominator: 30,
        };
        ClipSource {
            asset: "footage".into(),
            identity: None,
            start: time(start),
            end: time(end),
            speed: Rate {
                numerator: 1,
                denominator: 1,
            },
        }
    }

    #[test]
    fn detects_a_continuous_split_with_retained_or_replaced_ids() {
        let mut before = example(20, 60, true);
        before.tracks[0].items[0].source = Some(source(100, 140));
        let mut after = example(20, 35, true);
        let left = &mut after.tracks[0].items[0];
        left.source = Some(source(100, 115));
        let mut right = left.clone();
        right.id = "clip:b".into();
        right.start = 35;
        right.end = 60;
        let mut right_source = source(115, 140);
        right_source.start = Rate {
            numerator: 23,
            denominator: 6,
        };
        right.source = Some(right_source);
        after.tracks[0].items.push(right);
        let mut expected = CutPair {
            original: "clip:a".into(),
            left: "clip:a".into(),
            right: "clip:b".into(),
        };
        assert_eq!(diff(Some(&before), &after).splits, vec![expected.clone()]);
        assert_eq!(diff(Some(&after), &before).joins, vec![expected.clone()]);
        after.tracks[0].items[0].id = "clip:new-left".into();
        expected.left = "clip:new-left".into();
        assert_eq!(diff(Some(&before), &after).splits, vec![expected]);

        after.tracks[0].items[1].source = Some(source(160, 185));
        assert!(diff(Some(&before), &after).splits.is_empty());
        after.tracks[0].items.pop();
        assert!(diff(Some(&before), &after).splits.is_empty());
    }

    #[test]
    fn distinguishes_a_slip_from_a_source_swap_and_trim() {
        let mut before = example(20, 60, true);
        before.tracks[0].items[0].source = Some(source(100, 140));
        let mut after = before.clone();
        after.tracks[0].items[0].source = Some(source(105, 145));
        let slip = diff(Some(&before), &after);
        assert_eq!(slip.items[0].kind, ChangeKind::Slipped);
        assert_eq!(slip.items[0].direction, Some(1));
        assert_eq!(diff(Some(&after), &before).items[0].direction, Some(-1));
        after.tracks[0].items[0].end = 62;
        after.tracks[0].items[0].source = Some(source(100, 142));
        assert_eq!(
            diff(Some(&before), &after).items[0].kind,
            ChangeKind::Resized
        );
        after.tracks[0].items[0].source.as_mut().unwrap().identity = Some("new path".into());
        assert_eq!(
            diff(Some(&before), &after).items[0].kind,
            ChangeKind::Replaced
        );
    }

    #[test]
    fn groups_a_ripple_with_an_edit_edge_and_unchanged_following_sources() {
        let mut before = example(0, 20, true);
        let mut follower = before.tracks[0].items[0].clone();
        follower.id = "clip:b".into();
        follower.start = 25;
        follower.end = 40;
        before.tracks[0].items.push(follower.clone());
        follower.id = "clip:c".into();
        follower.start = 45;
        follower.end = 58;
        before.tracks[0].items.push(follower);
        let mut after = before.clone();
        for item in &mut after.tracks[0].items[1..] {
            item.start += 7;
            item.end += 7;
        }
        assert!(diff(Some(&before), &after).ripples.is_empty());
        after.tracks[0].items[0].end += 7;
        assert_eq!(
            diff(Some(&before), &after).ripples,
            vec![Ripple {
                at: 20,
                items: vec!["clip:b".into(), "clip:c".into()],
            }]
        );
        after.tracks[0].items[2].signature = "independent change".into();
        assert!(diff(Some(&before), &after).ripples.is_empty());

        // A later global edit claims C; the earlier edit can still claim B
        // on its own track despite the unchanged item on the second track.
        after.tracks[0].items[2].signature = before.tracks[0].items[2].signature.clone();
        let mut other = example(25, 40, true).tracks.remove(0);
        other.id = "other".into();
        other.items[0].id = "clip:stationary".into();
        before.tracks.push(other.clone());
        after.tracks.push(other);
        let mut insert = example(40, 47, true).tracks.remove(0).items.remove(0);
        insert.id = "clip:insert".into();
        after.tracks[0].items.push(insert);
        assert_eq!(
            diff(Some(&before), &after).ripples,
            vec![
                Ripple {
                    at: 40,
                    items: vec!["clip:c".into()]
                },
                Ripple {
                    at: 20,
                    items: vec!["clip:b".into()]
                },
            ]
        );
    }
}
