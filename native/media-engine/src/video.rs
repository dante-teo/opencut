use std::io::{BufReader, Read, Write};

use serde::Deserialize;

use crate::Result;
use crate::probe_records::{MAX_RECORD_BYTES, MAX_SAFE_TICK, read_record};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Picture {
    path: std::path::PathBuf,
    stream: u32,
    frames: usize,
}

fn hashes(
    source: impl Read,
    expected: usize,
    mut consume: impl FnMut(usize, [u8; 32]),
) -> Result<()> {
    let mut reader = BufReader::new(source);
    let mut line = String::new();
    let mut count = 0;
    while read_record(&mut reader, &mut line)? > 0 {
        if line.len() > MAX_RECORD_BYTES {
            return Err("Oversized frame checksum record.".into());
        }
        if line.starts_with('#') || line.trim().is_empty() {
            continue;
        }
        let mut fields = line.split(',').map(str::trim);
        let digest = fields.nth(5).ok_or("Missing frame checksum.")?;
        if digest.len() != 64 || !digest.is_ascii() || count >= expected {
            return Err("Unexpected frame checksum or decoded frame count.".into());
        }
        let mut hash = [0; 32];
        for (i, byte) in hash.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&digest[2 * i..2 * i + 2], 16)?;
        }
        consume(count, hash);
        count += 1;
    }
    if count != expected {
        return Err("Decoded picture count differs from the frame clock.".into());
    }
    Ok(())
}

impl Picture {
    fn scan(&self, limit: Option<u32>, consume: impl FnMut(usize, [u8; 32])) -> Result<()> {
        let mut command = crate::media_tool("ffmpeg", limit);
        command
            .args([
                "-nostdin",
                "-xerror",
                "-threads",
                "2",
                "-noautorotate",
                "-protocol_whitelist",
                "file",
                "-format_whitelist",
                "mov",
                "-i",
            ])
            .arg(&self.path)
            .args([
                "-map",
                &format!("0:{}", self.stream),
                "-fps_mode",
                "passthrough",
                "-c:v",
                "rawvideo",
                "-threads:v",
                "1",
                "-pix_fmt",
                "+",
                "-noautoscale",
                "-f",
                "framehash",
                "-hash",
                "sha256",
                "pipe:1",
            ]);
        crate::process_output(command, |source| hashes(source, self.frames, consume))
    }
}

pub fn compare(
    approved: Picture,
    delivered: Picture,
    limit: Option<u32>,
    output: impl Write,
) -> Result<()> {
    for picture in [&approved, &delivered] {
        if !(1..=MAX_RECORDS).contains(&picture.frames) {
            return Err("Invalid decoded picture count.".into());
        }
    }
    let mut reference = Vec::with_capacity(approved.frames);
    approved.scan(limit, |_, hash| reference.push(hash))?;
    let mut mismatch = None;
    delivered.scan(limit, |frame, hash| {
        if reference.get(frame) != Some(&hash) {
            mismatch.get_or_insert(frame);
        }
    })?;
    if delivered.frames < approved.frames {
        mismatch.get_or_insert(delivered.frames);
    }
    serde_json::to_writer(output, &mismatch)?;
    Ok(())
}

const MAX_RECORDS: usize = (32 * 1024 * 1024 - 8) / 24;
const MAX_COUNT_BYTES: usize = 64 * 1024;
const UNAVAILABLE: i64 = i64::MIN;

fn optional_tick(value: &str) -> Result<Option<i64>> {
    if value == "N/A" {
        return Ok(None);
    }
    let tick: i64 = value.parse()?;
    if !(-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(&tick) {
        return Err("MP4 frame timestamp exceeds the supported integer range.".into());
    }
    Ok(Some(tick))
}

pub fn index(source: impl Read, mut output: impl Write) -> Result<()> {
    let mut reader = BufReader::with_capacity(64 * 1024, source);
    let mut line = String::new();
    let mut first = None;
    let mut previous = 0;
    let mut count = 0;
    loop {
        let bytes = read_record(&mut reader, &mut line)?;
        if bytes == 0 {
            break;
        }
        if bytes > MAX_RECORD_BYTES {
            return Err("FFprobe returned an oversized MP4 frame record.".into());
        }
        let mut fields = line.trim_end().split('|');
        if fields.next() != Some("frame") {
            continue;
        }
        let mut best_effort = None;
        let mut pts = None;
        let mut duration = None;
        let mut packet_duration = None;
        for field in fields {
            match field.split_once('=') {
                Some(("best_effort_timestamp", value)) => best_effort = optional_tick(value)?,
                Some(("pts", value)) => pts = optional_tick(value)?,
                Some(("duration", value)) => duration = optional_tick(value)?,
                Some(("pkt_duration", value)) => packet_duration = optional_tick(value)?,
                _ => {}
            }
        }
        let tick = best_effort.ok_or("MP4 frames do not have ordered presentation timestamps.")?;
        if first.is_none() {
            output.write_all(&tick.to_le_bytes())?;
        }
        let delta = tick - *first.get_or_insert(tick);
        if delta < previous || delta > MAX_SAFE_TICK {
            return Err("MP4 frames do not have ordered presentation timestamps.".into());
        }
        previous = delta;
        count += 1;
        if count > MAX_RECORDS {
            return Err("MP4 frame index exceeds 32 MiB.".into());
        }
        for word in [
            pts.unwrap_or(UNAVAILABLE),
            duration.or(packet_duration).unwrap_or(UNAVAILABLE),
            delta,
        ] {
            output.write_all(&word.to_le_bytes())?;
        }
    }
    if first.is_none() {
        return Err("MP4 has no decoded video frames.".into());
    }
    Ok(())
}

pub fn count(source: impl Read, mut output: impl Write) -> Result<()> {
    #[derive(Deserialize)]
    struct Stream {
        nb_read_frames: Option<String>,
    }

    #[derive(Deserialize)]
    struct Counts {
        #[serde(default)]
        streams: Vec<Stream>,
    }

    let mut data = Vec::new();
    source
        .take((MAX_COUNT_BYTES + 1) as u64)
        .read_to_end(&mut data)?;
    if data.len() > MAX_COUNT_BYTES {
        return Err("FFprobe returned an oversized decoded frame count.".into());
    }
    let response: Counts = serde_json::from_slice(&data)?;
    let count = response
        .streams
        .first()
        .and_then(|stream| stream.nb_read_frames.as_deref());
    if let Some(value) = count.filter(|value| *value != "N/A") {
        let count: u64 = value.parse()?;
        if count > MAX_SAFE_TICK as u64 {
            return Err("Decoded video frame count exceeds the supported integer range.".into());
        }
        output.write_all(&count.to_le_bytes())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_picture_hashes_and_rejects_partial_decodes() {
        let line = format!(
            "#format: frame checksums\n0, 0, 0, 1, 1536, {}, S=1, 5, ignored\n",
            "af".repeat(32)
        );
        hashes(line.as_bytes(), 1, |i, hash| {
            assert_eq!(i, 0);
            assert_eq!(hash, [0xaf; 32]);
        })
        .unwrap();
        assert!(hashes(line.as_bytes(), 2, |_, _| {}).is_err());
        assert!(hashes(line.as_bytes(), 0, |_, _| {}).is_err());
        assert!(hashes("0,0,0,1,5,truncated".as_bytes(), 1, |_, _| {}).is_err());
    }

    #[test]
    fn indexes_negative_origin_and_vfr_gap_without_confusing_pts_and_presentation_order() {
        let text = b"frame|pts=-900|best_effort_timestamp=-900|duration=3|side_datum:ignored=1\nframe|pts=N/A|best_effort_timestamp=-897|pkt_duration=3\nframe|pts=-200|best_effort_timestamp=-200\n";
        let mut result = Vec::new();
        index(&text[..], &mut result).unwrap();
        let words: Vec<_> = result
            .chunks_exact(8)
            .map(|word| i64::from_le_bytes(word.try_into().unwrap()))
            .collect();
        assert_eq!(
            words,
            [-900, -900, 3, 0, UNAVAILABLE, 3, 3, -200, UNAVAILABLE, 700]
        );
    }

    #[test]
    fn rejects_backward_missing_and_unsafe_ticks() {
        for source in [
            "frame|best_effort_timestamp=4\nframe|best_effort_timestamp=3\n",
            "frame|best_effort_timestamp=N/A\n",
            "frame|best_effort_timestamp=9007199254740992\n",
        ] {
            assert!(index(source.as_bytes(), Vec::new()).is_err());
        }
        assert!(index(&[][..], Vec::new()).is_err());
    }

    #[test]
    fn converts_only_decoded_frame_counts() {
        let mut result = Vec::new();
        count(
            &br#"{"streams":[{"nb_frames":"13","nb_read_frames":"12"}]}"#[..],
            &mut result,
        )
        .unwrap();
        assert_eq!(result, 12_u64.to_le_bytes());
        result.clear();
        count(&br#"{"streams":[{"nb_frames":"13"}]}"#[..], &mut result).unwrap();
        assert!(result.is_empty());
    }
}
