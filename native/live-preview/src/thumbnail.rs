use crate::{
    clip_decode::{DecodeJob, Failure, Reply},
    clip_preview_cache::MAX_BYTES,
    model::{Rate, ThumbnailSampling, ThumbnailSource},
};
use tokio::process::Command;

pub async fn decode(job: &mut DecodeJob, source: &ThumbnailSource, time: f64) -> Reply {
    let seek = match &source.sampling {
        ThumbnailSampling::Still => 0.0,
        ThumbnailSampling::Video {
            container_start,
            stream_start,
            time_base,
            ..
        } => {
            let Some(presentation) = covering_frame(
                job,
                source,
                stream_start + time,
                *container_start,
                time_base,
            )
            .await?
            else {
                return Ok(None);
            };
            // Seek slightly before the selected PTS so rounding does not skip it.
            (presentation - container_start - 0.000001).max(0.0)
        }
    };
    decode_jpeg(job, source, seek).await
}

async fn covering_frame(
    job: &mut DecodeJob,
    source: &ThumbnailSource,
    target: f64,
    container_start: f64,
    time_base: &Rate,
) -> Result<Option<f64>, Failure> {
    if !target.is_finite() || time_base.numerator == 0 || time_base.denominator == 0 {
        return Ok(None);
    }
    // ffprobe seeks to a keyframe and reports presentation ticks on the
    // container clock. Include preroll so the covering frame precedes the sample.
    let start = (target - 1.0).max(container_start);
    let end = target + 1.0;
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
        .arg(format!("{start:.6}%{end:.6}"))
        .args([
            "-show_frames",
            "-show_entries",
            "frame=best_effort_timestamp",
            "-of",
            "csv=p=0",
        ])
        .arg(&source.path);
    let output = job.capture(command, 4 * 1024 * 1024).await?;
    let at =
        |ticks: i64| (ticks as f64 * time_base.numerator as f64) / time_base.denominator as f64;
    Ok(std::str::from_utf8(&output)
        .map_err(|_| Failure::Codec)?
        .lines()
        .filter_map(|line| line.split(',').next()?.parse::<i64>().ok())
        .filter(|&ticks| at(ticks) <= target)
        .max()
        .map(at))
}

async fn decode_jpeg(job: &mut DecodeJob, source: &ThumbnailSource, seek: f64) -> Reply {
    // Accept only the pinned path and stream supplied by the compiler.
    let mut command = Command::new("ffmpeg");
    command
        .args([
            "-v",
            "error",
            "-nostdin",
            "-protocol_whitelist",
            "file",
            "-threads",
            "1",
            "-filter_threads",
            "1",
            "-ss",
        ])
        .arg(format!("{seek:.6}"))
        .arg("-i")
        .arg(&source.path)
        .arg("-map")
        .arg(format!("0:{}", source.stream))
        .args([
            "-frames:v",
            "1",
            "-vf",
            "scale=120:68:force_original_aspect_ratio=decrease",
            "-c:v",
            "mjpeg",
            "-threads",
            "1",
            "-f",
            "image2pipe",
            "pipe:1",
        ]);
    let output = job.capture(command, MAX_BYTES).await?;
    if output.is_empty() {
        return Ok(None);
    }
    if !output.starts_with(&[0xff, 0xd8]) {
        return Err(Failure::Codec);
    }
    Ok(Some(output))
}
