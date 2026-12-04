use crate::{
    clip_decode::{DecodeJob, Failure, Reply},
    clip_preview_cache::MAX_BYTES,
    model::{ThumbnailSampling, ThumbnailSource, ThumbnailTime},
};
use opencut_media_clock::{PresentationClock, format_micros, seek_before_tick};
use tokio::process::Command;

fn origin_micros(seconds: f64) -> Option<i64> {
    let micros = (seconds * 1_000_000.0).round();
    (micros.abs() <= ((1u64 << 53) - 1) as f64).then_some(micros as i64)
}

pub async fn decode(job: &mut DecodeJob, source: &ThumbnailSource, time: ThumbnailTime) -> Reply {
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
            let Some(tick) = covering_frame(job, source, clock, container).await? else {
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
    job: &mut DecodeJob,
    source: &ThumbnailSource,
    clock: PresentationClock,
    container: i64,
) -> Result<Option<i64>, Failure> {
    let start = clock.target_micros.saturating_sub(1_000_000);
    let start = (start > container).then_some(start);
    let end = clock.target_micros.saturating_add(1_000_001);
    let frame = probe_covering(job, source, start, end, clock.covering_tick).await?;
    if frame.is_none() && start.is_some() {
        // A seek within a VFR gap can land on the next keyframe. Inspect from
        // the input head when the near probe returned no covering tick.
        probe_covering(job, source, None, end, clock.covering_tick).await
    } else {
        Ok(frame)
    }
}

async fn probe_covering(
    job: &mut DecodeJob,
    source: &ThumbnailSource,
    start: Option<i64>,
    end: i64,
    target: i64,
) -> Result<Option<i64>, Failure> {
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
    Ok(std::str::from_utf8(&output)
        .map_err(|_| Failure::Codec)?
        .lines()
        .filter_map(|line| line.split(',').next()?.parse::<i64>().ok())
        .filter(|&tick| tick <= target && tick.unsigned_abs() < (1u64 << 53))
        .max())
}

async fn decode_jpeg(
    job: &mut DecodeJob,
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
