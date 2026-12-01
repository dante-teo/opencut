use crate::model::{Rate, ThumbnailSampling, ThumbnailSource};
use std::{process::Stdio, time::Duration};
use tokio::{
    process::Command,
    time::{error::Elapsed, timeout},
};

pub async fn decode(source: &ThumbnailSource, time: f64) -> Result<Option<Vec<u8>>, Elapsed> {
    // Long GOPs can require decoding several seconds of preroll twice.
    let result = timeout(Duration::from_secs(8), async {
        let seek = match &source.sampling {
            ThumbnailSampling::Still => 0.0,
            ThumbnailSampling::Video {
                container_start,
                stream_start,
                time_base,
                ..
            } => {
                let presentation =
                    covering_frame(source, stream_start + time, *container_start, time_base)
                        .await?;
                // Seek slightly before the selected PTS so rounding does not skip it.
                (presentation - container_start - 0.000001).max(0.0)
            }
        };
        decode_jpeg(source, seek).await
    })
    .await;
    if result.is_err() && std::env::var_os("OPENCUT_LIVE_TIMINGS").is_some() {
        eprintln!("Live Preview thumbnail decode timed out");
    }
    result
}

async fn covering_frame(
    source: &ThumbnailSource,
    target: f64,
    container_start: f64,
    time_base: &Rate,
) -> Option<f64> {
    if !target.is_finite() || time_base.numerator == 0 || time_base.denominator == 0 {
        return None;
    }
    // ffprobe seeks to a keyframe and reports presentation ticks on the
    // container clock. Include preroll so the covering frame precedes the sample.
    let start = (target - 1.0).max(container_start);
    let end = target + 1.0;
    let output = Command::new("ffprobe")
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
        .arg(&source.path)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let at =
        |ticks: i64| (ticks as f64 * time_base.numerator as f64) / time_base.denominator as f64;
    std::str::from_utf8(&output.stdout)
        .ok()?
        .lines()
        .filter_map(|line| line.split(',').next()?.parse::<i64>().ok())
        .filter(|&ticks| at(ticks) <= target)
        .max()
        .map(at)
}

async fn decode_jpeg(source: &ThumbnailSource, seek: f64) -> Option<Vec<u8>> {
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
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = command.output().await.ok()?;
    (output.status.success() && output.stdout.starts_with(&[0xff, 0xd8])).then_some(output.stdout)
}
