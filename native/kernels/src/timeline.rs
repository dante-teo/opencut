use napi::bindgen_prelude::{BigInt as JsBigInt, Error, Result, Status};
use napi_derive::napi;
use num_bigint::{BigInt, Sign};
use std::cmp::Reverse;
use std::collections::BinaryHeap;

const MAX_SAFE: i128 = (1 << 53) - 1;

#[derive(Clone, Copy)]
#[napi(object)]
pub struct Time {
    pub numerator: i64,
    pub denominator: i64,
}

impl Time {
    pub(crate) fn compare(self, other: Self) -> std::cmp::Ordering {
        (i128::from(self.numerator) * i128::from(other.denominator))
            .cmp(&(i128::from(other.numerator) * i128::from(self.denominator)))
    }

    fn is_safe(self) -> bool {
        self.numerator >= 0
            && i128::from(self.numerator) <= MAX_SAFE
            && self.denominator > 0
            && i128::from(self.denominator) <= MAX_SAFE
    }
}

#[napi(object)]
pub struct FramePosition {
    pub floor: f64,
    pub ceil: f64,
    pub aligned: bool,
    pub safe: bool,
}

fn position(time: Time, rate: Time) -> Result<FramePosition> {
    if time.denominator <= 0 || rate.denominator <= 0 {
        return Err(Error::new(
            Status::InvalidArg,
            "Timeline frame denominators must be positive.",
        ));
    }
    if !time.is_safe() || !rate.is_safe() || rate.numerator == 0 {
        return Err(Error::new(
            Status::InvalidArg,
            "Timeline frames require a safe nonnegative time and a positive rate.",
        ));
    }
    let ticks = i128::from(time.numerator) * i128::from(rate.numerator);
    let size = i128::from(time.denominator) * i128::from(rate.denominator);
    let floor = ticks / size;
    let aligned = ticks % size == 0;
    Ok(FramePosition {
        floor: floor as f64,
        ceil: ((ticks + size - 1) / size) as f64,
        aligned,
        safe: floor <= MAX_SAFE,
    })
}

#[napi]
pub fn frame_position(time: Time, rate: Time) -> Result<FramePosition> {
    position(time, rate)
}

#[napi(object)]
pub struct RenderClipFrames {
    pub start: f64,
    pub source_start: f64,
    pub count: f64,
    pub retimed: bool,
    pub unsafe_edge: Option<String>,
}

#[napi]
pub fn plan_clip_frames(
    start: Time,
    end: Time,
    source_in: Time,
    source_out: Time,
    has_speed: bool,
    rate: Time,
) -> Result<RenderClipFrames> {
    let start = position(start, rate)?;
    let source_in = position(source_in, rate)?;
    let source_out = position(source_out, rate)?;
    if has_speed || !start.aligned || !source_in.aligned || !source_out.aligned {
        return Ok(RenderClipFrames {
            start: start.ceil,
            source_start: 0.,
            count: position(end, rate)?.ceil - start.ceil,
            retimed: true,
            unsafe_edge: None,
        });
    }
    let unsafe_edge = [
        (start.safe, "timeline start"),
        (source_in.safe, "source in"),
        (source_out.safe, "source out"),
    ]
    .into_iter()
    .find_map(|(safe, edge)| (!safe).then(|| edge.to_owned()));
    Ok(RenderClipFrames {
        start: start.floor,
        source_start: source_in.floor,
        count: source_out.floor - source_in.floor,
        retimed: false,
        unsafe_edge,
    })
}

#[napi(ts_return_type = "-1 | 0 | 1")]
pub fn compare_timeline_times(left: Time, right: Time) -> i32 {
    match left.compare(right) {
        std::cmp::Ordering::Less => -1,
        std::cmp::Ordering::Equal => 0,
        std::cmp::Ordering::Greater => 1,
    }
}

#[napi(object)]
pub struct SourcePosition {
    pub numerator: JsBigInt,
    pub denominator: JsBigInt,
}

fn js_bigint(value: BigInt) -> JsBigInt {
    let (sign, words) = value.to_u64_digits();
    JsBigInt {
        sign_bit: sign == Sign::Minus,
        words,
    }
}

/// Preserve the unreduced fraction exposed by the TypeScript SDK.
#[napi]
pub fn map_timeline_position(time: Time, from: Time, to: Time, rate: Time) -> SourcePosition {
    let (numerator, denominator) = source_position_parts(time, from, to, rate);
    SourcePosition {
        numerator: js_bigint(numerator),
        denominator: js_bigint(denominator),
    }
}

fn source_position_parts(time: Time, from: Time, to: Time, rate: Time) -> (BigInt, BigInt) {
    let (elapsed, span) = difference(time, from);
    let offset_denominator = span * rate.denominator;
    (
        elapsed * rate.numerator * to.denominator + to.numerator * &offset_denominator,
        offset_denominator * to.denominator,
    )
}

/// Quantize an exact source origin once for the FFmpeg nanosecond clock.
#[napi]
pub fn source_origin_nanoseconds(time: Time, from: Time, to: Time, rate: Time) -> Result<i64> {
    if ![time, from, to, rate].into_iter().all(Time::is_safe) || rate.numerator == 0 {
        return Err(Error::from_reason("Invalid source clock position."));
    }
    let (numerator, denominator) = source_position_parts(time, from, to, rate);
    let nanoseconds: BigInt = numerator * 1_000_000_000 / denominator;
    i64::try_from(nanoseconds)
        .ok()
        .filter(|&value| (-MAX_SAFE..=MAX_SAFE).contains(&i128::from(value)))
        .ok_or_else(|| Error::from_reason("Source origin exceeds the exact nanosecond range."))
}

#[napi(object)]
pub struct ClipInterval {
    pub start: Time,
    pub end: Time,
}

#[napi(object)]
pub struct SubtitleTimingCheck {
    pub cue: u32,
    pub after_canvas: bool,
    #[napi(ts_type = "'invalid_range' | 'time_overflow'")]
    pub problem: Option<String>,
    pub duration: Option<Time>,
}

#[napi(
    ts_args_type = "cues: readonly ClipInterval[], declaredEnd: Time | undefined, wordCues: readonly number[]"
)]
pub fn check_subtitle_timing(
    cues: Vec<ClipInterval>,
    declared_end: Option<Time>,
    word_cues: Vec<u32>,
) -> Result<Vec<SubtitleTimingCheck>> {
    if declared_end.is_some_and(|end| !end.is_safe())
        || cues.len() > 20_000
        || word_cues
            .last()
            .is_some_and(|&last| last as usize >= cues.len())
        || word_cues.windows(2).any(|pair| pair[0] >= pair[1])
    {
        return Err(Error::from_reason("Invalid subtitle timing input."));
    }
    let mut words = word_cues.into_iter().peekable();
    let mut checks = Vec::new();
    for (cue, ClipInterval { start, end }) in (0u32..).zip(cues) {
        if !start.is_safe() || !end.is_safe() {
            return Err(Error::from_reason("Invalid subtitle time."));
        }
        let has_words = words.next_if_eq(&cue).is_some();
        let after_canvas = declared_end.is_some_and(|limit| end.compare(limit).is_gt());
        let (problem, duration) = if !start.compare(end).is_lt() {
            (Some("invalid_range".to_owned()), None)
        } else {
            match subtitle_duration(start, end) {
                Some(duration) => (None, has_words.then_some(duration)),
                None => (Some("time_overflow".to_owned()), None),
            }
        };
        if after_canvas || problem.is_some() || duration.is_some() {
            checks.push(SubtitleTimingCheck {
                cue,
                after_canvas,
                problem,
                duration,
            });
        }
    }
    Ok(checks)
}

fn subtitle_duration(start: Time, end: Time) -> Option<Time> {
    let n = i128::from(end.numerator) * i128::from(start.denominator)
        - i128::from(start.numerator) * i128::from(end.denominator);
    let d = i128::from(start.denominator) * i128::from(end.denominator);
    let divisor = num_integer::gcd(n, d);
    let (n, d) = (n / divisor, d / divisor);
    (n <= MAX_SAFE && d <= MAX_SAFE).then_some(Time {
        numerator: n as i64,
        denominator: d as i64,
    })
}

#[napi(object)]
pub struct SubtitlePlacement {
    pub cue: u32,
    pub group: u32,
    pub lane: u32,
}

#[napi(ts_args_type = "cues: readonly ClipInterval[]")]
pub fn place_subtitle_cues(cues: Vec<ClipInterval>) -> Result<Vec<SubtitlePlacement>> {
    subtitle_placements(&cues)
}

fn subtitle_placements(cues: &[ClipInterval]) -> Result<Vec<SubtitlePlacement>> {
    let mut events = Vec::with_capacity(cues.len() * 2);
    for (cue, interval) in cues.iter().enumerate() {
        if !interval.start.is_safe()
            || !interval.end.is_safe()
            || !interval.start.compare(interval.end).is_lt()
        {
            return Err(Error::new(
                Status::InvalidArg,
                "Subtitle intervals require nonnegative, increasing rational times.",
            ));
        }
        events.push((interval.start, true, cue));
        events.push((interval.end, false, cue));
    }
    // Release an ending cue before placing a touching one. Stable authored
    // order decides how simultaneous starts stack.
    events.sort_unstable_by(|(time, start, cue), (other, other_start, other_cue)| {
        time.compare(*other)
            .then(start.cmp(other_start))
            .then(cue.cmp(other_cue))
    });
    let count = events.len() / 2;
    let mut placements = Vec::with_capacity(count);
    let mut lanes = vec![0; count];
    let mut free = BinaryHeap::new();
    let mut next_lane = 0;
    let mut active = 0;
    let mut group = 0;
    for (_, start, cue) in events {
        if start {
            if active == 0 && !placements.is_empty() {
                group += 1;
                free.clear();
                next_lane = 0;
            }
            let lane = free.pop().map(|Reverse(lane)| lane).unwrap_or_else(|| {
                let lane = next_lane;
                next_lane += 1;
                lane
            });
            lanes[cue] = lane;
            placements.push(SubtitlePlacement {
                cue: cue as u32,
                group,
                lane,
            });
            active += 1;
        } else {
            free.push(Reverse(lanes[cue]));
            active -= 1;
        }
    }
    Ok(placements)
}

#[napi(object)]
pub struct SubtitleDisplayFrames {
    pub cue: u32,
    pub lane: u32,
    pub start_frame: f64,
    pub end_frame: f64,
}

/// Assign display lanes on exact times before projecting to half-open frames.
#[napi]
pub fn plan_subtitle_display_frames(
    cues: Vec<ClipInterval>,
    rate: Time,
) -> Result<Vec<SubtitleDisplayFrames>> {
    if !rate.is_safe() || rate.numerator == 0 || cues.len() > 20_000 {
        return Err(Error::new(
            Status::InvalidArg,
            "Invalid subtitle display clock.",
        ));
    }
    subtitle_placements(&cues)?
        .into_iter()
        .map(|SubtitlePlacement { cue, lane, .. }| {
            let interval = &cues[cue as usize];
            Ok(SubtitleDisplayFrames {
                cue,
                lane,
                start_frame: position(interval.start, rate)?.ceil,
                end_frame: position(interval.end, rate)?.ceil,
            })
        })
        .collect()
}

#[napi(object)]
pub struct TransitionInterval {
    pub start: i64,
    pub end: i64,
}

#[napi(object)]
pub struct TrackSample {
    pub clip: Option<u32>,
    pub transition: Option<u32>,
}

#[napi]
pub struct TimelineTrack {
    clips: Vec<ClipInterval>,
    transitions: Vec<TransitionInterval>,
}

#[napi]
impl TimelineTrack {
    #[napi(constructor)]
    pub fn new(clips: Vec<ClipInterval>, transitions: Vec<TransitionInterval>) -> Self {
        Self { clips, transitions }
    }

    #[napi]
    pub fn sample(&self, time: Time, frame: Option<i64>) -> TrackSample {
        let index = self
            .clips
            .partition_point(|entry| entry.end.compare(time).is_le());
        TrackSample {
            clip: self
                .clips
                .get(index)
                .filter(|entry| entry.start.compare(time).is_le())
                .map(|_| index as u32),
            transition: frame
                .and_then(|frame| {
                    self.transitions
                        .iter()
                        .position(|entry| entry.start <= frame && frame < entry.end)
                })
                .map(|index| index as u32),
        }
    }
}

#[napi(object)]
pub struct KeyframeSegment {
    pub right: u32,
    pub progress: Option<SourcePosition>,
}

#[napi]
pub struct KeyframeChannel {
    times: Vec<Time>,
}

#[napi]
impl KeyframeChannel {
    #[napi(constructor)]
    pub fn new(times: Vec<Time>) -> Self {
        Self { times }
    }

    #[napi]
    pub fn locate(&self, time: Time, start: Time) -> KeyframeSegment {
        let (elapsed, size) = difference(time, start);
        let relative = |key: Time| &elapsed * key.denominator - &size * key.numerator;
        let right = self
            .times
            .partition_point(|key| relative(*key).sign() != Sign::Minus);
        let progress = if right > 0 && right < self.times.len() {
            let (left, next) = (self.times[right - 1], self.times[right]);
            let (span, _) = difference(next, left);
            Some(SourcePosition {
                numerator: js_bigint(relative(left) * next.denominator),
                denominator: js_bigint(size * span),
            })
        } else {
            None
        };
        KeyframeSegment {
            right: right as u32,
            progress,
        }
    }
}

fn difference(time: Time, from: Time) -> (BigInt, BigInt) {
    let numerator = i128::from(time.numerator) * i128::from(from.denominator)
        - i128::from(from.numerator) * i128::from(time.denominator);
    let denominator = i128::from(time.denominator) * i128::from(from.denominator);
    (BigInt::from(numerator), BigInt::from(denominator))
}
