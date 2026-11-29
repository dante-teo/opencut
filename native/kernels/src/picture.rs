use std::collections::{BTreeMap, BTreeSet, HashSet};

use napi_derive::napi;

#[derive(Clone, Copy)]
#[napi(object)]
pub struct FrameRange {
    pub start_frame: i64,
    pub end_frame: i64,
}

#[napi(object)]
pub struct Partition {
    pub start_frame: i64,
    pub end_frame: i64,
    pub active: Vec<u32>,
}

#[derive(Default)]
struct Edges {
    starts: Vec<usize>,
    ends: Vec<usize>,
}

fn visit_partitions(
    layers: impl IntoIterator<Item = FrameRange>,
    start_frame: i64,
    end_frame: i64,
    cuts: &[i64],
    mut visit: impl FnMut(i64, i64, &BTreeSet<usize>),
) {
    let mut edges = BTreeMap::<i64, Edges>::new();
    for &edge in cuts {
        edges.entry(edge).or_default();
    }
    edges.entry(start_frame).or_default();
    edges.entry(end_frame).or_default();
    for (i, layer) in layers.into_iter().enumerate() {
        let start = layer.start_frame.clamp(start_frame, end_frame);
        let end = layer.end_frame.clamp(start_frame, end_frame);
        // Keep cut points even when the interval has no active frames.
        edges.entry(start).or_default();
        edges.entry(end).or_default();
        if start < end {
            edges.entry(start).or_default().starts.push(i);
            edges.entry(end).or_default().ends.push(i);
        }
    }
    let mut active = BTreeSet::new();
    let mut edges = edges.into_iter().peekable();
    while let Some((start_frame, edge)) = edges.next() {
        for index in edge.ends {
            active.remove(&index);
        }
        active.extend(edge.starts);
        if let Some(&(end_frame, _)) = edges.peek() {
            visit(start_frame, end_frame, &active);
        }
    }
}

#[napi]
pub fn picture_partitions(
    layers: Vec<FrameRange>,
    start: i64,
    end: i64,
    max_frames: Option<i64>,
) -> Vec<Partition> {
    if start >= end {
        return vec![];
    }
    let mut result = Vec::new();
    visit_partitions(layers, start, end, &[], |start_frame, end_frame, active| {
        let max_frames = max_frames
            .filter(|&n| n > 0)
            .unwrap_or(end_frame - start_frame);
        let mut cursor = start_frame;
        while cursor < end_frame {
            let next = (cursor + max_frames).min(end_frame);
            result.push(Partition {
                start_frame: cursor,
                end_frame: next,
                active: active.iter().map(|&index| index as u32).collect(),
            });
            cursor = next;
        }
    });
    result
}

#[napi(object)]
pub struct PictureRangeBudget {
    pub max_frames: i64,
    pub workers: u32,
}

#[napi]
pub fn picture_range_budget(
    width: u32,
    height: u32,
    numerator: u32,
    denominator: u32,
    memory_bytes: i64,
) -> PictureRangeBudget {
    let pixels = (i64::from(width) * i64::from(height)).max(1);
    // Budget in pixels processed, with a two-minute ceiling for small canvases.
    let max_frames = (3840 * 2160 * 600 / pixels)
        .min(120 * i64::from(numerator) / i64::from(denominator.max(1)))
        .max(1);
    // Reserve room per worker for decoder, layer, compositor and encoder buffers.
    let per_worker = (pixels * 256).max(512 * 1024 * 1024);
    PictureRangeBudget {
        max_frames,
        workers: (memory_bytes / per_worker).clamp(1, 4) as u32,
    }
}

#[napi(object)]
pub struct Dependency {
    pub start_frame: i64,
    pub end_frame: i64,
    pub id: String,
    pub key: String,
    pub kind: String,
    pub alignment_key: Option<String>,
}

#[napi(object)]
pub struct RevisionTimeline {
    pub frame_count: i64,
    pub picture_settings_key: String,
    pub audio_settings_key: String,
    pub picture: Vec<Dependency>,
    pub audio: Vec<Dependency>,
}

#[napi(object)]
pub struct ChangedRange {
    pub start_frame: i64,
    pub end_frame: i64,
    pub affects: String,
    pub reasons: Vec<String>,
}

#[napi(object)]
pub struct RevisionChanges {
    pub aligned: bool,
    pub ranges: Vec<ChangedRange>,
}

fn anchors(items: &[Dependency]) -> impl Iterator<Item = (&str, i64, i64)> {
    items.iter().filter_map(|item| {
        let key = item
            .alignment_key
            .as_deref()
            .filter(|key| !key.is_empty())?;
        Some((key, item.start_frame, item.end_frame))
    })
}

fn changes(left: &[&Dependency], right: &[&Dependency]) -> Vec<String> {
    if left
        .iter()
        .map(|item| &item.key)
        .eq(right.iter().map(|item| &item.key))
    {
        return vec![];
    }
    fn identifiers<'a>(items: &[&'a Dependency]) -> HashSet<(&'a str, &'a str)> {
        items
            .iter()
            .map(|item| (item.id.as_str(), item.key.as_str()))
            .collect()
    }
    let left_ids = identifiers(left);
    let right_ids = identifiers(right);
    let mut reasons: Vec<_> = left
        .iter()
        .filter(|item| !right_ids.contains(&(item.id.as_str(), item.key.as_str())))
        .chain(
            right
                .iter()
                .filter(|item| !left_ids.contains(&(item.id.as_str(), item.key.as_str()))),
        )
        .copied()
        .collect();
    if reasons.is_empty() {
        reasons.extend(left.iter().chain(right.iter()).copied());
    }
    let mut seen = HashSet::new();
    reasons
        .into_iter()
        .map(|item| format!("{} {}", item.kind, item.id))
        .filter(|reason| seen.insert(reason.clone()))
        .collect()
}

#[napi]
pub fn compare_revision_ranges(
    before: RevisionTimeline,
    after: RevisionTimeline,
) -> RevisionChanges {
    let aligned = before.frame_count == after.frame_count
        && anchors(&before.picture).eq(anchors(&after.picture));
    let mut layers = Vec::new();
    for (group, items) in [&before.picture, &after.picture, &before.audio, &after.audio]
        .into_iter()
        .enumerate()
    {
        layers.extend(items.iter().map(|item| (group, item)));
    }
    let last = layers
        .iter()
        .map(|(_, item)| item.end_frame.max(item.start_frame))
        .max()
        .unwrap_or(0)
        .max(before.frame_count)
        .max(after.frame_count);
    let mut ranges: Vec<ChangedRange> = Vec::new();
    visit_partitions(
        layers.iter().map(|(_, item)| FrameRange {
            start_frame: item.start_frame,
            end_frame: item.end_frame,
        }),
        0,
        last,
        &[before.frame_count, after.frame_count],
        |start_frame, end_frame, indices| {
            let mut active: [Vec<&Dependency>; 4] = Default::default();
            for &index in indices {
                let (group, layer) = layers[index];
                active[group].push(layer);
            }
            let mut picture = changes(&active[0], &active[1]);
            let mut audio = changes(&active[2], &active[3]);
            if before.picture_settings_key != after.picture_settings_key {
                picture.push("picture render settings".to_owned());
            }
            if before.audio_settings_key != after.audio_settings_key {
                audio.push("mix or audio output settings".to_owned());
            }
            if start_frame >= before.frame_count.min(after.frame_count) {
                picture.push("timeline duration".to_owned());
                audio.push("timeline duration".to_owned());
            }
            let affects = match (picture.is_empty(), audio.is_empty()) {
                (true, true) => return,
                (true, false) => "audio",
                (false, true) => "picture",
                (false, false) => "both",
            };
            picture.extend(audio);
            picture.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            if let Some(previous) = ranges.last_mut().filter(|previous| {
                previous.end_frame == start_frame
                    && previous.affects == affects
                    && previous.reasons == picture
            }) {
                previous.end_frame = end_frame;
            } else {
                ranges.push(ChangedRange {
                    start_frame,
                    end_frame,
                    affects: affects.to_owned(),
                    reasons: picture,
                });
            }
        },
    );
    RevisionChanges { aligned, ranges }
}

#[napi(object)]
pub struct SpliceSegment {
    pub start_frame: i64,
    pub end_frame: i64,
    pub action: String,
    pub source_start_frame: Option<i64>,
}

#[napi]
pub fn plan_picture_splice(
    mut access: Vec<i64>,
    changed: Vec<FrameRange>,
    end: i64,
) -> Vec<SpliceSegment> {
    access.push(end);
    let mut segments: Vec<SpliceSegment> = Vec::new();
    for edge in access.windows(2) {
        let (start_frame, end_frame) = (edge[0], edge[1]);
        let action = if changed
            .iter()
            .any(|range| range.start_frame < end_frame && start_frame < range.end_frame)
        {
            "encode"
        } else {
            "copy"
        };
        if let Some(previous) = segments
            .last_mut()
            .filter(|previous| previous.action == action)
        {
            previous.end_frame = end_frame;
        } else {
            segments.push(SpliceSegment {
                start_frame,
                end_frame,
                action: action.to_owned(),
                source_start_frame: None,
            });
        }
    }
    segments
}

#[napi(object)]
pub struct PicturePartitionKey {
    pub start_frame: i64,
    pub end_frame: i64,
    pub key: String,
}

#[napi]
pub fn plan_shifted_picture_splice(
    mut access: Vec<i64>,
    baseline_end: i64,
    revised_end: i64,
    before: Vec<PicturePartitionKey>,
    after: Vec<PicturePartitionKey>,
    changed: Vec<FrameRange>,
    excluded: Vec<FrameRange>,
) -> Vec<SpliceSegment> {
    let complete = |ranges: &[PicturePartitionKey], end| {
        let mut cursor = 0;
        for range in ranges {
            if range.start_frame != cursor || range.end_frame <= cursor {
                return false;
            }
            cursor = range.end_frame;
        }
        cursor == end
    };
    let can_shift = complete(&before, baseline_end) && complete(&after, revised_end);
    let mut destinations = BTreeMap::<&str, Vec<usize>>::new();
    for (index, range) in after.iter().enumerate() {
        destinations.entry(&range.key).or_default().push(index);
    }
    let overlaps = |ranges: &[FrameRange], start, end| {
        ranges
            .iter()
            .any(|r| r.start_frame < end && start < r.end_frame)
    };
    let mut copies = BTreeMap::<i64, (i64, i64)>::new();
    access.push(baseline_end);
    for gop in access.windows(2) {
        let (start, end) = (gop[0], gop[1]);
        if end <= revised_end && !overlaps(&changed, start, end) {
            copies.insert(start, (end, start));
        }
        if !can_shift {
            continue;
        }
        let first = before.partition_point(|r| r.end_frame <= start);
        let last = before.partition_point(|r| r.start_frame < end);
        if first >= last || before[first].start_frame > start || before[last - 1].end_frame < end {
            continue;
        }
        let covered = &before[first..last];
        for &index in destinations
            .get(covered[0].key.as_str())
            .into_iter()
            .flatten()
        {
            let delta = after[index].start_frame - covered[0].start_frame;
            let target = start + delta;
            let target_end = end + delta;
            if target < 0 || target_end > revised_end || overlaps(&excluded, target, target_end) {
                continue;
            }
            let Some(candidate) = after.get(index..index + covered.len()) else {
                continue;
            };
            if covered.iter().zip(candidate).all(|(old, new)| {
                old.key == new.key
                    && old.start_frame + delta == new.start_frame
                    && old.end_frame + delta == new.end_frame
            }) {
                copies.entry(target).or_insert((target_end, start));
            }
        }
    }
    let mut segments: Vec<SpliceSegment> = Vec::new();
    let mut cursor = 0;
    let encode = |start_frame, end_frame| SpliceSegment {
        start_frame,
        end_frame,
        action: "encode".to_owned(),
        source_start_frame: None,
    };
    for (start, (end, source)) in copies {
        if start < cursor {
            continue;
        }
        if start > cursor {
            segments.push(encode(cursor, start));
        }
        if let Some(previous) = segments.last_mut().filter(|previous| {
            previous.action == "copy"
                && previous.end_frame == start
                && previous.source_start_frame.unwrap_or(previous.start_frame)
                    + (start - previous.start_frame)
                    == source
        }) {
            previous.end_frame = end;
        } else {
            segments.push(SpliceSegment {
                start_frame: start,
                end_frame: end,
                action: "copy".to_owned(),
                source_start_frame: (source != start).then_some(source),
            });
        }
        cursor = end;
    }
    if cursor < revised_end {
        segments.push(encode(cursor, revised_end));
    }
    segments
}

#[napi(object)]
pub struct PictureInput {
    pub start_frame: i64,
    pub end_frame: i64,
    pub id: String,
}

#[napi(object)]
pub struct PictureTransitionInput {
    pub start_frame: i64,
    pub end_frame: i64,
    pub members: Vec<String>,
}

#[napi(object)]
pub struct SelectedInputs {
    pub clips: Vec<u32>,
    pub transitions: Vec<u32>,
}

#[napi]
pub fn select_picture_inputs(
    clips: Vec<PictureInput>,
    transitions: Vec<PictureTransitionInput>,
    range: FrameRange,
) -> SelectedInputs {
    let overlaps = |start, end| start < range.end_frame && range.start_frame < end;
    let mut members = HashSet::new();
    let mut selected_transitions = Vec::new();
    for (i, t) in transitions.iter().enumerate() {
        if overlaps(t.start_frame, t.end_frame) {
            selected_transitions.push(i as u32);
            members.extend(t.members.iter().map(String::as_str));
        }
    }
    SelectedInputs {
        clips: clips
            .iter()
            .enumerate()
            .filter(|(_, clip)| {
                members.contains(clip.id.as_str()) || overlaps(clip.start_frame, clip.end_frame)
            })
            .map(|(i, _)| i as u32)
            .collect(),
        transitions: selected_transitions,
    }
}

#[napi]
pub fn bound_picture_inputs(
    layers: Vec<FrameRange>,
    range: FrameRange,
    max_inputs: u32,
) -> Vec<FrameRange> {
    let FrameRange {
        start_frame,
        end_frame,
    } = range;
    if start_frame >= end_frame {
        return vec![];
    }
    let layers: Vec<_> = layers
        .into_iter()
        .filter(|clip| clip.start_frame.max(start_frame) < clip.end_frame.min(end_frame))
        .collect();
    if layers.len() <= max_inputs as usize {
        return vec![];
    }
    let mut boundary = start_frame;
    let mut window = BTreeSet::new();
    let mut ranges = Vec::new();
    visit_partitions(layers, start_frame, end_frame, &[], |start, _, active| {
        window.extend(active);
        if start > boundary && window.len() > max_inputs as usize {
            ranges.push(FrameRange {
                start_frame: boundary,
                end_frame: start,
            });
            boundary = start;
            window.clone_from(active);
        }
    });
    ranges.push(FrameRange {
        start_frame: boundary,
        end_frame,
    });
    ranges
}
