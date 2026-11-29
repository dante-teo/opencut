use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::Result;
use crate::probe_records::{MAX_RECORD_BYTES, MAX_SAFE_TICK, read_record, safe_tick};

const MAX_BYTES: usize = 64 * 1024 * 1024;

#[derive(Serialize)]
struct Packet {
    pts: i64,
    dts: i64,
    duration: i64,
    size: String,
    data_hash: String,
    pos: String,
    flags: String,
}

#[derive(Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Inspection {
    Ready {
        extradata_hash: String,
        step: i64,
        packet_hash: String,
        timing_hash: String,
        frame_count: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        packets: Option<Vec<Packet>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        random_access: Option<Vec<i64>>,
    },
    Timing {
        field: &'static str,
        expected: f64,
        actual: i64,
        frame: i64,
    },
    Missing,
    Limit,
}

#[derive(Debug)]
enum EarlyStop {
    Missing,
    Limit,
}

impl std::fmt::Display for EarlyStop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for EarlyStop {}

pub fn report_early_stop(error: Box<dyn std::error::Error>, output: impl Write) -> Result<()> {
    let response = match error.downcast_ref::<EarlyStop>() {
        Some(EarlyStop::Missing) => Inspection::Missing,
        Some(EarlyStop::Limit) => Inspection::Limit,
        None => return Err(error),
    };
    serde_json::to_writer(output, &response)?;
    Ok(())
}

/// Writes the same compact JSON leaves that older delivery reports hashed.
struct Hash(Sha256);

impl Hash {
    fn row(&mut self, value: impl Serialize) -> Result<()> {
        serde_json::to_writer(&mut *self, &value)?;
        Ok(())
    }

    fn end(mut self) -> String {
        self.0.update(b"]]");
        format!("{:x}", self.0.finalize())
    }
}

impl Write for Hash {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.update(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub fn inspect(
    source: impl Read,
    output: impl Write,
    path: &Path,
    time_base: &str,
    details: bool,
    access_codec: Option<&str>,
) -> Result<()> {
    let inspection = scan(source, path, time_base, details, access_codec)?;
    serde_json::to_writer(output, &inspection)?;
    Ok(())
}

fn scan(
    source: impl Read,
    path: &Path,
    time_base: &str,
    details: bool,
    access_codec: Option<&str>,
) -> Result<Inspection> {
    let mut reader = BufReader::with_capacity(64 * 1024, source);
    let mut line = String::new();
    let mut packets = Vec::new();
    let mut extradata_hash = None;
    let mut total_bytes = 0;
    loop {
        let read = read_record(&mut reader, &mut line)?;
        if read == 0 {
            break;
        }
        total_bytes += read;
        if read > MAX_RECORD_BYTES || total_bytes > MAX_BYTES {
            return Err(EarlyStop::Limit.into());
        }
        let mut fields = line.trim_end().split('|');
        match fields.next() {
            Some("stream") if extradata_hash.is_none() => {
                extradata_hash = fields
                    .find_map(|field| field.strip_prefix("extradata_hash="))
                    .filter(|value| !value.is_empty() && *value != "N/A")
                    .map(str::to_owned);
            }
            Some("packet") => {
                let (mut pts, mut dts, mut duration) = (None, None, None);
                let (mut size, mut data_hash, mut pos, mut flags) = ("", "", "", "");
                for field in fields {
                    match field.split_once('=') {
                        Some(("pts", value)) => pts = safe_tick(value),
                        Some(("dts", value)) => dts = safe_tick(value),
                        Some(("duration", value)) => duration = safe_tick(value).filter(|v| *v > 0),
                        Some(("size", value)) => size = value,
                        Some(("data_hash", value)) => data_hash = value,
                        Some(("pos", value)) => pos = value,
                        Some(("flags", value)) => flags = value,
                        _ => {}
                    }
                }
                let (Some(pts), Some(dts), Some(duration)) = (pts, dts, duration) else {
                    return Err(EarlyStop::Missing.into());
                };
                if data_hash.is_empty() || data_hash == "N/A" {
                    return Err(EarlyStop::Missing.into());
                }
                packets.push(Packet {
                    pts,
                    dts,
                    duration,
                    size: size.to_owned(),
                    data_hash: data_hash.to_owned(),
                    pos: pos.to_owned(),
                    flags: flags.to_owned(),
                });
            }
            _ => {}
        }
    }
    let (Some(extra), Some(first)) = (extradata_hash, packets.first()) else {
        return Ok(Inspection::Missing);
    };
    let step = first.duration;
    let first_dts = first.dts;
    let timing_error = |field, expected: f64, actual, frame| Inspection::Timing {
        field,
        expected,
        actual,
        frame,
    };
    let mut presentation: Vec<_> = packets.iter().map(|packet| packet.pts).collect();
    presentation.sort_unstable();
    for (index, pts) in presentation.into_iter().enumerate() {
        let expected = index as f64 * step as f64;
        if pts as f64 != expected {
            return Ok(timing_error("pts", expected, pts, index as i64));
        }
    }
    let mut packet_hash = Hash(Sha256::new());
    let mut timing_hash = Hash(Sha256::new());
    for (hash, header) in [
        (&mut packet_hash, extra.as_str()),
        (&mut timing_hash, time_base),
    ] {
        hash.write_all(b"[")?;
        hash.row(header)?;
        hash.write_all(b",[")?;
    }
    for (index, packet) in packets.iter().enumerate() {
        let frame = packet.pts / step;
        let dts = first_dts as f64 + index as f64 * step as f64;
        if packet.dts as f64 != dts {
            return Ok(timing_error("dts", dts, packet.dts, frame));
        }
        if packet.duration != step {
            return Ok(timing_error(
                "duration",
                step as f64,
                packet.duration,
                frame,
            ));
        }
        if index > 0 {
            packet_hash.write_all(b",")?;
            timing_hash.write_all(b",")?;
        }
        packet_hash.row((&packet.size, &packet.data_hash))?;
        timing_hash.row((packet.pts, packet.dts, packet.duration))?;
    }
    let random_access = access_codec
        .map(|codec| access_frames(path, &packets, step, codec))
        .transpose()?;
    Ok(Inspection::Ready {
        extradata_hash: extra,
        step,
        packet_hash: packet_hash.end(),
        timing_hash: timing_hash.end(),
        frame_count: packets.len(),
        packets: details.then_some(packets),
        random_access,
    })
}

fn access_frames(path: &Path, packets: &[Packet], step: i64, codec: &str) -> Result<Vec<i64>> {
    let mut suffix_min = vec![i64::MAX; packets.len() + 1];
    for (i, packet) in packets.iter().enumerate().rev() {
        suffix_min[i] = packet.pts.min(suffix_min[i + 1]);
    }
    let mut prefix_max = i64::MIN;
    let mut starts = Vec::new();
    let mut file = File::open(path)?;
    for (i, packet) in packets.iter().enumerate() {
        let boundary = packet.pts > prefix_max && packet.pts == suffix_min[i];
        prefix_max = prefix_max.max(packet.pts);
        if !boundary || !packet.flags.contains('K') {
            continue;
        }
        let (Ok(offset), Ok(size)) = (packet.pos.parse::<u64>(), packet.size.parse::<u64>()) else {
            continue;
        };
        let max_offset = MAX_SAFE_TICK as u64;
        if offset > max_offset || !(6..=max_offset).contains(&size) {
            continue;
        }
        file.seek(SeekFrom::Start(offset))?;
        let mut nal = 0;
        while nal + 6 <= size {
            let mut header = [0; 6];
            match file.read_exact(&mut header) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => return Err(error.into()),
            }
            // OpenCut MP4s use four-byte lengths. Unknown packet layouts cannot
            // prove independent decoding and must go through the full render.
            let length = u64::from(u32::from_be_bytes(header[..4].try_into()?));
            if length < 2 || nal + 4 + length > size {
                break;
            }
            let kind = if codec == "h264" {
                header[4] & 31
            } else {
                (header[4] >> 1) & 63
            };
            let (slice, independent) = if codec == "h264" {
                ((1..=5).contains(&kind), kind == 5)
            } else {
                (kind < 32, (16..=21).contains(&kind))
            };
            if slice {
                if independent {
                    starts.push(packet.pts / step);
                }
                break;
            }
            nal += 4 + length;
            file.seek(SeekFrom::Start(offset + nal))?;
        }
    }
    Ok(starts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifies_the_first_incorrect_presentation_tick() {
        let packets = b"packet|pts=2|dts=-1|duration=1|size=7|data_hash=a\npacket|pts=0|dts=0|duration=1|size=9|data_hash=b\nstream|extradata_hash=c\n";
        let result = scan(&packets[..], Path::new("unused"), "1/30", false, None).unwrap();
        assert!(matches!(
            result,
            Inspection::Timing {
                field: "pts",
                expected: 1.0,
                actual: 2,
                frame: 1
            }
        ));
    }

    #[test]
    fn reports_unavailable_packet_fields_before_the_probe_finishes() {
        let packets = b"packet|pts=N/A|dts=0|duration=1|size=9|data_hash=a\n";
        let error = scan(&packets[..], Path::new("unused"), "1/30", false, None)
            .err()
            .unwrap();
        let mut response = Vec::new();
        report_early_stop(error, &mut response).unwrap();
        assert_eq!(response, br#"{"status":"missing"}"#);
    }
}
