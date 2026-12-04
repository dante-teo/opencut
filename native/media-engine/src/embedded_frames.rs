use std::{
    io::{BufReader, Read, Write},
    path::PathBuf,
    process::Stdio,
};

use num_bigint::BigInt;
use serde::Deserialize;

use crate::{
    Result, media_tool,
    probe_records::{MAX_RECORD_BYTES, read_record, safe_tick},
    process_output,
};

const MAX_FRAMES: usize = 8;
const MAX_PNG_BYTES: usize = 2 * 1024 * 1024;
const PNG_SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SampleRequest {
    pub path: PathBuf,
    pub stream: u32,
    pub origin_micros: i64,
    pub time_base_numerator: u64,
    pub time_base_denominator: u64,
    pub sample_numerator: String,
    pub sample_denominator: String,
    pub scale_filter: String,
}

struct Window {
    guard: i64,
    frames: Vec<(i64, Vec<u8>)>,
}

fn micros(value: i64) -> String {
    let sign = if value < 0 { "-" } else { "" };
    let absolute = value.unsigned_abs();
    format!("{sign}{}.{:06}", absolute / 1_000_000, absolute % 1_000_000)
}

pub fn sample(request: SampleRequest, limit: Option<u32>, mut output: impl Write) -> Result<()> {
    let Some(Window { guard, frames }) = window(&request, limit) else {
        return Ok(());
    };
    output.write_all(&guard.to_le_bytes())?;
    output.write_all(&(frames.len() as u32).to_le_bytes())?;
    for (tick, png) in frames {
        output.write_all(&tick.to_le_bytes())?;
        output.write_all(&(png.len() as u32).to_le_bytes())?;
        output.write_all(&png)?;
    }
    Ok(())
}

fn window(request: &SampleRequest, limit: Option<u32>) -> Option<Window> {
    if request.time_base_numerator == 0
        || request.time_base_denominator == 0
        || request.sample_numerator.len() > 64
        || request.sample_denominator.len() > 64
    {
        return None;
    }
    let n: BigInt = request.sample_numerator.parse().ok()?;
    let d: BigInt = request.sample_denominator.parse().ok()?;
    if n < BigInt::ZERO || d <= BigInt::ZERO {
        return None;
    }
    let target: BigInt = n * 1_000_000u32 + &d * request.origin_micros;
    let floor = if target < BigInt::ZERO {
        &target - (&d - 1u32)
    } else {
        target.clone()
    };
    let seek = i64::try_from(floor / &d).ok()?;
    let probe_end = seek.checked_add(1_000_001)?;
    let before = seek.saturating_sub(1_000_000);
    let interval_start = if before > request.origin_micros {
        micros(before)
    } else {
        String::new()
    };
    let mut probe = media_tool("ffprobe", limit);
    probe
        .args([
            "-threads",
            "2",
            "-protocol_whitelist",
            "file",
            "-select_streams",
        ])
        .arg(request.stream.to_string())
        .arg("-read_intervals")
        .arg(format!("{interval_start}%{}", micros(probe_end)))
        .args([
            "-show_frames",
            "-show_entries",
            "frame=best_effort_timestamp",
            "-of",
            "csv=p=0",
        ])
        .arg(&request.path)
        .stderr(Stdio::null());
    let left = d * request.time_base_numerator * 1_000_000u32;
    let right = target * request.time_base_denominator;
    let mut ticks = process_output(probe, |frames| covering_window(frames, left, right)).ok()?;
    let guard = ticks.pop()?;
    // The next observed tick is the exclusive end of the cache's coverage.
    if ticks.len() < 2 {
        return None;
    }
    let presentation =
        ticks[0] as f64 * request.time_base_numerator as f64 / request.time_base_denominator as f64;
    let seek = (presentation - request.origin_micros as f64 / 1_000_000.0 - 0.000001).max(0.0);
    let select = ticks
        .iter()
        .map(|tick| format!("eq(pts,{tick})"))
        .collect::<Vec<_>>()
        .join("+");
    let mut codec = media_tool("ffmpeg", limit);
    codec
        .args([
            "-nostdin",
            "-protocol_whitelist",
            "file",
            "-threads",
            "2",
            "-copyts",
            "-ss",
        ])
        .arg(format!("{seek:.6}"))
        .args(["-noaccurate_seek", "-i"])
        .arg(&request.path)
        .arg("-map")
        .arg(format!("0:{}", request.stream))
        .arg("-vf")
        .arg(format!("select='{select}',{}", request.scale_filter))
        .arg("-frames:v")
        .arg(ticks.len().to_string())
        .args([
            "-fps_mode",
            "passthrough",
            "-threads",
            "1",
            "-c:v",
            "png",
            "-f",
            "image2pipe",
            "pipe:1",
        ])
        .stderr(Stdio::null());
    // A speculative window can reach a bad frame beyond the current request.
    // If it cannot be verified, the caller decodes just the requested frame.
    let frames = process_output(codec, |pngs| read_frames(pngs, ticks)).ok()?;
    Some(Window { guard, frames })
}

fn covering_window(source: impl Read, left: BigInt, right: BigInt) -> Result<Vec<i64>> {
    let mut reader = BufReader::new(source);
    let mut line = String::new();
    let mut covering = None;
    let mut previous = None;
    let mut next = Vec::with_capacity(MAX_FRAMES);
    loop {
        let length = read_record(&mut reader, &mut line)?;
        if length == 0 {
            break;
        }
        if length > MAX_RECORD_BYTES {
            return Err("Oversized picture frame record.".into());
        }
        let Some(tick) = line.trim_end().split(',').next().and_then(safe_tick) else {
            continue;
        };
        if previous.is_some_and(|previous| tick <= previous) {
            return Err("Picture frame presentation ticks are not strictly ordered.".into());
        }
        previous = Some(tick);
        if &left * tick <= right {
            covering = Some(tick);
        } else if next.len() < MAX_FRAMES {
            next.push(tick);
        }
    }
    let first = covering.ok_or("No frame covers the requested source time.")?;
    let mut ticks = Vec::with_capacity(next.len() + 1);
    ticks.push(first);
    ticks.append(&mut next);
    Ok(ticks)
}

fn read_frames(source: impl Read, ticks: Vec<i64>) -> Result<Vec<(i64, Vec<u8>)>> {
    let mut reader = BufReader::new(source);
    let mut frames = Vec::with_capacity(ticks.len());
    for tick in ticks {
        let mut signature = [0; 8];
        reader.read_exact(&mut signature)?;
        if signature != PNG_SIGNATURE {
            return Err("Missing PNG signature in picture sample window.".into());
        }
        let mut png = signature.to_vec();
        loop {
            let mut header = [0; 8];
            reader.read_exact(&mut header)?;
            let length = u32::from_be_bytes(header[..4].try_into()?) as usize;
            if png.len() + header.len() + length + 4 > MAX_PNG_BYTES {
                return Err("Picture sample exceeds 2 MiB.".into());
            }
            png.extend(header);
            let payload = png.len();
            png.resize(payload + length + 4, 0);
            reader.read_exact(&mut png[payload..])?;
            if &header[4..] == b"IEND" {
                if length != 0 {
                    return Err("Invalid PNG end chunk in picture sample window.".into());
                }
                break;
            }
        }
        frames.push((tick, png));
    }
    if reader.read(&mut [0])? != 0 {
        return Err("Unexpected extra frames in picture sample window.".into());
    }
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_covering_tick_and_uses_the_next_tick_as_a_guard() {
        let ticks = b"-90\n-87\n-75\n-72\n0\n3\n7\n12\n15\n16\n20\n21\n";
        assert_eq!(
            covering_window(&ticks[..], 3.into(), (-225).into()).unwrap(),
            [-75, -72, 0, 3, 7, 12, 15, 16, 20],
        );
        assert_eq!(
            covering_window(&ticks[..], 3.into(), (-226).into()).unwrap()[0],
            -87,
        );
        assert!(covering_window(&ticks[..], 3.into(), (-271).into()).is_err());
        assert!(covering_window(&b"0\n2\n2\n"[..], 1.into(), 0.into()).is_err());
    }

    #[test]
    fn rejects_truncated_pngs_and_oversized_chunks() {
        let mut png = PNG_SIGNATURE.to_vec();
        png.extend((MAX_PNG_BYTES as u32).to_be_bytes());
        png.extend(b"IDAT");
        assert!(read_frames(&png[..], vec![0]).is_err());
        assert!(read_frames(&PNG_SIGNATURE[..], vec![0]).is_err());
    }
}
