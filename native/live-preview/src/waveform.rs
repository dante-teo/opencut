use crate::model::WaveformSource;
use std::{process::Stdio, time::Duration};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    time::{error::Elapsed, timeout},
};

// Preserve audible frequencies before reducing the samples to display peaks.
const SAMPLE_RATE: usize = 48_000;
const BINS: usize = 768;

pub async fn decode(
    source: &WaveformSource,
    seek: f64,
    duration: f64,
) -> Result<Option<Vec<u8>>, Elapsed> {
    timeout(Duration::from_secs(5), decode_peaks(source, seek, duration)).await
}

async fn decode_peaks(source: &WaveformSource, seek: f64, duration: f64) -> Option<Vec<u8>> {
    let mut child = Command::new("ffmpeg")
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
        .arg(format!("{seek:.9}"))
        .arg("-i")
        .arg(&source.path)
        .arg("-map")
        .arg(format!("0:{}", source.stream))
        .arg("-t")
        .arg(format!("{duration:.9}"))
        // Pad a late stream start against the post-seek clock.
        .arg("-af")
        .arg(format!("aresample={SAMPLE_RATE}:async=1:first_pts=0"))
        .args(["-ac", "2", "-f", "s16le", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;

    let mut pcm = child.stdout.take()?;
    let mut buffer = [0; 8192];
    let mut carry = 0;
    let mut sample = 0;
    let total = ((duration * SAMPLE_RATE as f64).round() as usize).max(1);
    let mut peaks = vec![0; BINS.min(total)];
    loop {
        let count = pcm.read(&mut buffer[carry..]).await.ok()?;
        if count == 0 {
            break;
        }
        let len = count + carry;
        let frames = buffer[..len].chunks_exact(4);
        carry = frames.remainder().len();
        for frame in frames.take(total - sample) {
            let bin = sample * peaks.len() / total;
            // Compare channels independently so opposite polarity does not cancel.
            let left = i16::from_le_bytes([frame[0], frame[1]]).unsigned_abs();
            let right = i16::from_le_bytes([frame[2], frame[3]]).unsigned_abs();
            let amplitude = (left.max(right).div_ceil(128)).min(255) as u8;
            peaks[bin] = peaks[bin].max(amplitude);
            sample += 1;
        }
        // Preserve partial stereo samples across reads and drain FFmpeg to EOF.
        buffer.copy_within(len - carry..len, 0);
    }
    child.wait().await.ok()?.success().then_some(peaks)
}
