use crate::{
    clip_decode::{DecodeJob, Failure, Reply},
    clip_preview_cache::MAX_BYTES,
    model::{ThumbnailSampling, ThumbnailSource, ThumbnailTime},
};
use opencut_media_clock::{PresentationClock, format_micros, seek_before_tick};
use std::{
    collections::VecDeque,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::{process::Command, sync::Mutex as AsyncMutex};

const MAX_SOURCES: usize = 32;
const MAX_WINDOWS: usize = 4;
const MAX_TICKS: usize = 512;

type Windows = Arc<AsyncMutex<VecDeque<Vec<i64>>>>;

struct SourceIndex {
    path: PathBuf,
    stream: u32,
    windows: Windows,
}

#[derive(Default)]
pub struct ThumbnailIndexes(Mutex<VecDeque<SourceIndex>>);

impl ThumbnailIndexes {
    fn windows(&self, source: &ThumbnailSource) -> Windows {
        // This private path names one immutable source for all revisions
        // that still hold a lease on it.
        let mut entries = self.0.lock().unwrap();
        if let Some(index) = entries
            .iter()
            .position(|entry| entry.path == source.path && entry.stream == source.stream)
        {
            let entry = entries.remove(index).unwrap();
            let windows = entry.windows.clone();
            entries.push_back(entry);
            return windows;
        }
        let windows = Arc::default();
        if entries.len() == MAX_SOURCES {
            let Some(index) = entries
                .iter()
                .position(|entry| Arc::strong_count(&entry.windows) == 1)
            else {
                return windows;
            };
            entries.remove(index);
        }
        entries.push_back(SourceIndex {
            path: source.path.clone(),
            stream: source.stream,
            windows: windows.clone(),
        });
        windows
    }
}

fn origin_micros(seconds: f64) -> Option<i64> {
    let micros = (seconds * 1_000_000.0).round();
    (micros.abs() <= ((1u64 << 53) - 1) as f64).then_some(micros as i64)
}

pub async fn decode(
    job: &mut DecodeJob<'_>,
    indexes: &ThumbnailIndexes,
    source: &ThumbnailSource,
    time: ThumbnailTime,
) -> Reply {
    let (seek, tick) = match &source.sampling {
        ThumbnailSampling::Still => (0, None),
        ThumbnailSampling::Video {
            container_start,
            stream_start,
            time_base,
            ..
        } => {
            let Some(container) = origin_micros(*container_start) else {
                return Ok(None);
            };
            let Some(origin) = origin_micros(*stream_start) else {
                return Ok(None);
            };
            let time_base = (time_base.numerator, time_base.denominator);
            let Some(clock) =
                PresentationClock::new(time.numerator, time.denominator, origin, time_base)
            else {
                return Ok(None);
            };
            let Some(tick) = covering_frame(job, indexes, source, clock, container).await? else {
                return Ok(None);
            };
            let Some(seek) = seek_before_tick(tick, time_base, container) else {
                return Ok(None);
            };
            (seek, Some(tick))
        }
    };
    decode_jpeg(job, source, seek, tick).await
}

async fn covering_frame(
    job: &mut DecodeJob<'_>,
    indexes: &ThumbnailIndexes,
    source: &ThumbnailSource,
    clock: PresentationClock,
    container: i64,
) -> Result<Option<i64>, Failure> {
    let windows = indexes.windows(source);
    let mut windows = job.until(windows.lock()).await?;
    let target = clock.covering_tick;
    if let Some(tick) = windows
        .iter()
        .rev()
        .find_map(|ticks| cached_covering(ticks, target))
    {
        return Ok(Some(tick));
    }
    let start = clock.target_micros.saturating_sub(1_000_000);
    let start = (start > container).then_some(start);
    let end = clock.target_micros.saturating_add(1_000_001);
    let mut frames = probe_covering(job, source, start, end, target).await?;
    if frames.covering.is_none() && start.is_some() {
        // A seek within a VFR gap can land on the next keyframe. Inspect from
        // the input head when the near probe returned no covering tick.
        frames = probe_covering(job, source, None, end, target).await?;
    }
    if frames.ordered.len() >= 2 {
        if windows.len() == MAX_WINDOWS {
            windows.pop_front();
        }
        windows.push_back(frames.ordered);
    }
    Ok(frames.covering)
}

fn cached_covering(ticks: &[i64], target: i64) -> Option<i64> {
    // The last observed tick is the exclusive guard. Without another
    // observed timestamp, the probe cannot establish coverage after it.
    if target >= *ticks.last()? {
        return None;
    }
    let index = ticks
        .partition_point(|&tick| tick <= target)
        .checked_sub(1)?;
    Some(ticks[index])
}

struct ObservedFrames {
    covering: Option<i64>,
    ordered: Vec<i64>,
}

fn observed_frames(output: &str, target: i64) -> ObservedFrames {
    let mut covering = None;
    let mut ordered = Vec::new();
    let mut reusable = true;
    for line in output.lines().filter(|line| !line.trim().is_empty()) {
        let tick = line
            .split(',')
            .next()
            .and_then(|value| value.parse::<i64>().ok())
            .filter(|tick| tick.unsigned_abs() < (1u64 << 53));
        if let Some(tick) = tick {
            if tick <= target {
                covering = covering.max(Some(tick));
            }
            if reusable
                && ordered.len() < MAX_TICKS
                && ordered.last().is_none_or(|&last| last < tick)
            {
                ordered.push(tick);
                continue;
            }
        }
        reusable = false;
    }
    if !reusable {
        ordered.clear();
    }
    ObservedFrames { covering, ordered }
}

async fn probe_covering(
    job: &mut DecodeJob<'_>,
    source: &ThumbnailSource,
    start: Option<i64>,
    end: i64,
    target: i64,
) -> Result<ObservedFrames, Failure> {
    let mut command = Command::new("ffprobe");
    command
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-threads",
            "1",
            "-select_streams",
        ])
        .arg(source.stream.to_string())
        .arg("-read_intervals")
        .arg(format!(
            "{}%{}",
            start.map(format_micros).unwrap_or_default(),
            format_micros(end)
        ))
        .args([
            "-show_frames",
            "-show_entries",
            "frame=best_effort_timestamp",
            "-of",
            "csv=p=0",
        ])
        .arg(&source.path);
    let output = job.capture(command, 4 * 1024 * 1024).await?;
    let text = std::str::from_utf8(&output).map_err(|_| Failure::Codec)?;
    Ok(observed_frames(text, target))
}

async fn decode_jpeg(
    job: &mut DecodeJob<'_>,
    source: &ThumbnailSource,
    seek: i64,
    tick: Option<i64>,
) -> Reply {
    // Accept only the pinned path and stream supplied by the compiler.
    let mut command = Command::new("ffmpeg");
    command.args([
        "-v",
        "error",
        "-nostdin",
        "-protocol_whitelist",
        "file",
        "-threads",
        "1",
        "-filter_threads",
        "1",
    ]);
    if tick.is_some() {
        command.args(["-copyts", "-noaccurate_seek"]);
    }
    let scale = "scale=120:68:force_original_aspect_ratio=decrease";
    let filter = tick.map_or_else(
        || scale.to_owned(),
        |tick| format!("select='eq(pts,{tick})',{scale}"),
    );
    command
        .arg("-ss")
        .arg(format_micros(seek))
        .arg("-i")
        .arg(&source.path)
        .arg("-map")
        .arg(format!("0:{}", source.stream))
        .args(["-frames:v", "1", "-vf"])
        .arg(filter);
    if tick.is_some() {
        command.args(["-fps_mode", "passthrough"]);
    }
    command.args([
        "-c:v",
        "mjpeg",
        "-threads",
        "1",
        "-f",
        "image2pipe",
        "pipe:1",
    ]);
    let output = job.capture(command, MAX_BYTES).await?;
    if output.is_empty() && tick.is_none() {
        return Ok(None);
    }
    if !output.starts_with(&[0xff, 0xd8]) {
        return Err(Failure::Codec);
    }
    Ok(Some(output))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_reuses_ordered_ticks_inside_the_verified_window() {
        let frames = observed_frames("-30,\n\n-25\n0\n7\n", -1);
        assert_eq!(frames.covering, Some(-25));
        assert_eq!(cached_covering(&frames.ordered, -31), None);
        assert_eq!(cached_covering(&frames.ordered, -25), Some(-25));
        assert_eq!(cached_covering(&frames.ordered, 6), Some(0));
        assert_eq!(cached_covering(&frames.ordered, 7), None);

        for probe in ["-30\n-25\n-25\n7", "-30\nN/A\n-25\n7"] {
            let frames = observed_frames(probe, 0);
            assert_eq!(frames.covering, Some(-25));
            assert!(frames.ordered.is_empty());
        }
    }
}
