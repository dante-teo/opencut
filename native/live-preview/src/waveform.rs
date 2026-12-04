use crate::{
    clip_decode::{DecodeJob, Reply},
    model::WaveformSource,
};
use tokio::{io::AsyncReadExt, process::Command};

// Preserve audible frequencies before reducing the samples to display peaks.
const SAMPLE_RATE: usize = 48_000;
const BINS: usize = 768;

pub async fn decode(
    job: &mut DecodeJob<'_>,
    source: &WaveformSource,
    seek: f64,
    duration: f64,
) -> Reply {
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
        .args(["-ac", "2", "-f", "s16le", "pipe:1"]);
    job.read(command, |mut pcm| async move {
        let mut buffer = [0; 8192];
        let mut carry = 0;
        let mut sample = 0;
        let total = ((duration * SAMPLE_RATE as f64).round() as usize).max(1);
        let mut peaks = vec![0; BINS.min(total)];
        loop {
            let count = pcm.read(&mut buffer[carry..]).await?;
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
        Ok(peaks)
    })
    .await
    .map(Some)
}
