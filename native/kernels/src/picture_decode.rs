use napi_derive::napi;

use crate::compositor::{PictureClock, PixelRect};
use crate::layer_paint::MediaPaint;
use crate::picture::FrameRange;
use crate::timeline::Time;

#[napi(object)]
pub struct Speed {
    pub numerator: i64,
    pub denominator: i64,
    pub source_origin_ns: f64,
    pub local_source_origin_ns: Option<f64>,
}

#[napi(object)]
pub struct DecodeWindow {
    pub clock: PictureClock,
    pub timeline_start: i64,
    pub layer_start: i64,
    pub layer_frames: i64,
    pub source_start: i64,
    pub still: bool,
    pub can_seek: bool,
    pub retiming: Option<Speed>,
}

#[napi(object)]
pub struct DecodeSchedule {
    pub sequential: String,
    pub indexed: Option<String>,
    pub seek_seconds: f64,
    pub source_first: i64,
}

#[napi]
pub fn picture_decode_schedule(window: DecodeWindow) -> DecodeSchedule {
    let DecodeWindow {
        clock,
        timeline_start,
        layer_start,
        layer_frames,
        source_start,
        still,
        can_seek,
        retiming,
    } = window;
    let PictureClock {
        numerator,
        denominator,
        ..
    } = clock;
    let offset = layer_start - timeline_start;
    let source_first = source_start + offset;
    let sample = |indexed: bool, nearest: bool| {
        let origin = if indexed { "" } else { ":start_time=0" };
        let rounding = if nearest { "near" } else { "up" };
        format!(
            "fps={numerator}/{denominator}{origin}:round={rounding}:eof_action=pass,tpad=stop_mode=clone:stop=1"
        )
    };
    let sequential = if still {
        "trim=end_frame=1".to_owned()
    } else if let Some(speed) = &retiming {
        let frame_ns = format!("(1000000000*{denominator}/{numerator})");
        let start = if speed.local_source_origin_ns.is_some() {
            0
        } else {
            timeline_start
        };
        let origin = speed
            .local_source_origin_ns
            .unwrap_or(speed.source_origin_ns);
        let end = offset + layer_frames;
        let (speed_n, speed_d) = (speed.numerator, speed.denominator);
        let sampling = sample(false, true);
        format!(
            "setpts=PTS-STARTPTS,settb=1/1000000000,setpts=(ceil((PTS-({origin})-2)*{speed_d}/{speed_n}/{frame_ns})-{start})*{frame_ns},{sampling},trim=start_frame={offset}:end_frame={end}"
        )
    } else {
        let sampling = sample(false, false);
        let end = source_first + layer_frames;
        format!("setpts=PTS-STARTPTS,{sampling},trim=start_frame={source_first}:end_frame={end}")
    };
    let preroll = (2 * numerator + denominator - 1) / denominator;
    let seek_frame = if can_seek && !still && retiming.is_none() {
        (source_first - preroll).max(0)
    } else {
        0
    };
    let indexed = (seek_frame > 0).then(|| {
        let sampling = sample(true, false);
        let end = source_first + layer_frames;
        format!("{sampling},trim=start_pts={source_first}:end_pts={end}")
    });
    DecodeSchedule {
        sequential,
        indexed,
        seek_seconds: seek_frame as f64 * denominator as f64 / numerator as f64,
        source_first,
    }
}

#[napi(object)]
pub struct PictureSample {
    pub frame: i64,
    pub index: u32,
    pub tick: i64,
    pub held: bool,
}

#[napi(object)]
pub struct PictureSamplePosition {
    pub frame: i64,
    pub previous_frame: Option<i64>,
}

#[napi]
pub fn picture_sample_frames(
    ticks: Vec<i64>,
    time_base: Time,
    window: DecodeWindow,
    frames: Vec<PictureSamplePosition>,
) -> Vec<PictureSample> {
    if ticks.is_empty() || time_base.denominator <= 0 || window.clock.denominator <= 0 {
        return vec![];
    }
    let sample = picture_sampler(&ticks, time_base, &window);
    frames
        .into_iter()
        .map(
            |PictureSamplePosition {
                 frame,
                 previous_frame,
             }| {
                let index = sample(frame);
                PictureSample {
                    frame,
                    index: index as u32,
                    tick: ticks[index],
                    held: previous_frame.is_some_and(|previous| {
                        previous >= window.timeline_start && sample(previous) == index
                    }),
                }
            },
        )
        .collect()
}

fn picture_sampler<'a>(
    ticks: &'a [i64],
    time_base: Time,
    window: &'a DecodeWindow,
) -> impl Fn(i64) -> usize + 'a {
    let frame_step = 1e9 * window.clock.denominator as f64 / window.clock.numerator as f64;
    let source_frame = move |tick: i64| {
        let time = i128::from(tick) * i128::from(time_base.numerator);
        if let Some(speed) = &window.retiming {
            let ns = (time as f64 * 1e9 / time_base.denominator as f64).round();
            let origin = speed
                .local_source_origin_ns
                .unwrap_or(speed.source_origin_ns);
            let start = if speed.local_source_origin_ns.is_some() {
                0
            } else {
                window.timeline_start
            };
            ((ns - origin - 2.) * speed.denominator as f64 / speed.numerator as f64 / frame_step)
                .ceil() as i128
                - i128::from(start)
        } else {
            let n = time * i128::from(window.clock.numerator);
            let d = i128::from(time_base.denominator) * i128::from(window.clock.denominator);
            (n + d - 1) / d
        }
    };
    move |frame: i64| {
        let offset = frame - window.timeline_start;
        let sample = offset
            + if window.retiming.is_none() {
                window.source_start
            } else {
                0
            };
        ticks
            .partition_point(|tick| source_frame(*tick) <= i128::from(sample))
            .saturating_sub(1)
    }
}

#[napi(object)]
pub struct PictureCoveragePlacement {
    pub window: DecodeWindow,
    pub excluded: Vec<FrameRange>,
}

#[napi(object)]
pub struct MissingPictureRange {
    pub start_frame: u32,
    pub end_frame: u32,
    pub start_tick: i64,
    pub end_tick: i64,
}

#[napi]
pub fn missing_picture_ranges(
    ticks: Vec<i64>,
    time_base: Time,
    source_end: i64,
    composition: PictureClock,
    delivery_rate: Time,
    placements: Vec<PictureCoveragePlacement>,
) -> Vec<MissingPictureRange> {
    let mut covered = vec![false; ticks.len()];
    if ticks.is_empty() {
        return vec![];
    }
    let n = i128::from(delivery_rate.numerator) * i128::from(composition.denominator);
    let d = i128::from(delivery_rate.denominator) * i128::from(composition.numerator);
    let delivery_boundary = |frame: i64| (i128::from(frame - composition.start) * n + d - 1) / d;
    for PictureCoveragePlacement { window, excluded } in placements {
        let sample = picture_sampler(&ticks, time_base, &window);
        let start = window.clock.start.max(composition.start);
        let end = window.clock.end.min(composition.end);
        for frame in start..end {
            if delivery_boundary(frame) < delivery_boundary(frame + 1)
                && !excluded
                    .iter()
                    .any(|range| frame >= range.start_frame && frame < range.end_frame)
            {
                covered[sample(frame)] = true;
            }
        }
    }
    let mut missing = Vec::new();
    let mut start = 0;
    for run in covered.chunk_by(|a, b| a == b) {
        let end = start + run.len();
        if !run[0] {
            missing.push(MissingPictureRange {
                start_frame: start as u32,
                end_frame: end as u32,
                start_tick: ticks[start],
                end_tick: ticks.get(end).copied().unwrap_or(source_end),
            });
        }
        start = end;
    }
    missing
}

#[napi(object)]
pub struct DecodeInput {
    pub path: String,
    pub stream: u32,
    pub width: u32,
    pub height: u32,
    pub matrix: String,
    pub window: Option<PixelRect>,
    pub window_before_rgb: Option<bool>,
    pub filter: Option<String>,
    pub seek: Vec<String>,
    pub frames: u32,
}

#[napi(object)]
pub struct RawDecoder {
    pub args: Vec<String>,
    pub width: u32,
    pub height: u32,
}

#[napi]
pub fn raw_picture_decoder(input: DecodeInput) -> RawDecoder {
    let DecodeInput {
        path,
        stream,
        width,
        height,
        matrix,
        window,
        window_before_rgb,
        filter,
        seek,
        frames,
    } = input;
    let (w, h) = (f64::from(width), f64::from(height));
    let ratio = 1_f64
        .min(8192. / w)
        .min(8192. / h)
        .min((3840. * 2160. / (w * h)).sqrt());
    let (width, height) = (
        (w * ratio).floor().max(1.) as u32,
        (h * ratio).floor().max(1.) as u32,
    );
    let is_still = filter.is_none();
    let mut filters = Vec::new();
    filters.extend(filter);
    if !seek.is_empty() {
        filters.push("setpts=PTS-STARTPTS".into());
    }
    if let Some(PixelRect {
        x,
        y,
        width,
        height,
    }) = window
    {
        let crop = format!("crop={width}:{height}:{x}:{y}:exact=1");
        if window_before_rgb == Some(true) {
            filters.push(crop);
        } else {
            filters.push(format!("scale=in_color_matrix={matrix},format=rgba,{crop}"));
        }
    }
    filters.extend([
        format!("scale={width}:{height}:in_color_matrix={matrix}"),
        "format=rgba".into(),
    ]);
    let mut args = vec!["-threads".into(), "1".into()];
    if !seek.is_empty() {
        args.push("-copyts".into());
        args.extend(seek);
    }
    args.extend([
        "-i".into(),
        path,
        "-map".into(),
        format!("0:{stream}"),
        "-vf".into(),
        filters.join(","),
        "-frames:v".into(),
        if is_still { 1 } else { frames }.to_string(),
        "-an".into(),
        "-fps_mode".into(),
        "passthrough".into(),
        "-threads".into(),
        "1".into(),
        "-f".into(),
        "rawvideo".into(),
        "pipe:1".into(),
    ]);
    RawDecoder {
        width,
        height,
        args,
    }
}

#[napi(object)]
pub struct SourceRegionInput {
    pub source_width: u32,
    pub source_height: u32,
    pub canvas_width: u32,
    pub canvas_height: u32,
    pub pixel_format: String,
    pub source_rotation: f64,
    pub sample_aspect_ratio: f64,
    pub placement: MediaPaint,
}

#[napi]
pub fn visible_source_region(input: SourceRegionInput) -> Option<PixelRect> {
    let SourceRegionInput {
        source_width,
        source_height,
        canvas_width,
        canvas_height,
        pixel_format,
        source_rotation,
        sample_aspect_ratio,
        placement,
    } = input;
    let MediaPaint {
        x,
        y,
        crop,
        crop_x,
        crop_y,
        scaled_width,
        scaled_height,
        layer_width,
        layer_height,
        angle,
        visible,
        ..
    } = placement;
    let pixels = u64::from(source_width) * u64::from(source_height);
    // Qualify the one-to-one path first. Even source coordinates and a guard
    // keep 4:2:0 chroma placement and the visible RGB boundary intact.
    if pixels <= 3840 * 2160
        || pixels > 8192 * 4320
        || source_width % 2 != 0
        || source_height % 2 != 0
        || pixel_format != "yuv420p"
        || source_rotation != 0.0
        || sample_aspect_ratio != 1.0
        || angle != 0.0
        || !visible
        || scaled_width != f64::from(source_width)
        || scaled_height != f64::from(source_height)
    {
        return None;
    }
    let crop = crop?;
    let axis =
        |position: f64, trim: f64, layer: f64, near: f64, far: f64, extent: u32, canvas: u32| {
            let origin = position - trim;
            let start = (trim + near * layer).max(-origin).max(0.0);
            let end = (trim + (1.0 - far) * layer)
                .min(f64::from(canvas) - origin)
                .min(f64::from(extent));
            if !start.is_finite() || !end.is_finite() || start >= end {
                return None;
            }
            let start = (start.floor() as u32).saturating_sub(4) & !1;
            let end = ((end.ceil() as u32 + 5) & !1).min(extent);
            Some((start, end - start))
        };
    let (x, width) = axis(
        x,
        crop_x,
        layer_width,
        crop.left,
        crop.right,
        source_width,
        canvas_width,
    )?;
    let (y, height) = axis(
        y,
        crop_y,
        layer_height,
        crop.top,
        crop.bottom,
        source_height,
        canvas_height,
    )?;
    (u64::from(width) * u64::from(height) <= 3840 * 2160 && width <= 8192 && height <= 8192)
        .then_some(PixelRect {
            x: i64::from(x),
            y: i64::from(y),
            width: i64::from(width),
            height: i64::from(height),
        })
}
