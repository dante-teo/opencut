use std::collections::HashMap;
use std::io::{BufReader, Read, Write};

use num_bigint::BigInt;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::Result;
use crate::probe_records::{MAX_RECORD_BYTES, read_record, safe_tick};

const MAX_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
struct TimeBase {
    numerator: i64,
    denominator: i64,
}

impl TimeBase {
    fn parse(text: &str) -> Option<Self> {
        let (numerator, denominator) = text.split_once('/')?;
        Some(Self {
            numerator: safe_tick(numerator).filter(|tick| *tick > 0)?,
            denominator: safe_tick(denominator).filter(|tick| *tick > 0)?,
        })
    }

    fn seconds(self, pts: i64) -> f64 {
        pts as f64 * self.numerator as f64 / self.denominator as f64
    }
}

struct Packet {
    hash: String,
    timing: Option<Timing>,
}

#[derive(Clone, Copy)]
struct Timing {
    clock: [i64; 3],
    skip_samples: u32,
    discard_padding: u32,
}

pub struct Track {
    codec: Option<String>,
    time_base: Option<TimeBase>,
    packets: Vec<Packet>,
}

impl Track {
    fn digest(&self) -> String {
        let mut hash = Sha256::new();
        for (i, packet) in self.packets.iter().enumerate() {
            if i != 0 {
                hash.update(b"\n");
            }
            hash.update(packet.hash.as_bytes());
        }
        format!("{:x}", hash.finalize())
    }

    fn timecode(&self, packet: usize) -> Option<f64> {
        Some(
            self.time_base?
                .seconds(self.packets.get(packet)?.timing?.clock[0]),
        )
    }
}

pub fn scan(source: impl Read, path: &str, include_timing: bool) -> Result<Vec<Track>> {
    let mut reader = BufReader::with_capacity(64 * 1024, source);
    let mut line = String::new();
    let mut total = 0;
    let mut streams = Vec::new();
    let mut indices = HashMap::<u32, Vec<Packet>>::new();
    loop {
        let bytes = read_record(&mut reader, &mut line)?;
        if bytes == 0 {
            break;
        }
        total += bytes;
        if total > MAX_BYTES || bytes > MAX_RECORD_BYTES {
            return Err(format!("Audio packet data exceeds 32 MiB in '{path}'.").into());
        }
        let mut fields = line.trim_end().split('|');
        match fields.next() {
            Some("stream") => {
                let (mut index, mut codec, mut time_base) = (None, None, None);
                for field in fields {
                    match field.split_once('=') {
                        Some(("index", value)) => index = value.parse::<u32>().ok(),
                        Some(("codec_name", value)) if value != "N/A" => {
                            codec = Some(value.to_owned())
                        }
                        Some(("time_base", value)) => time_base = TimeBase::parse(value),
                        _ => {}
                    }
                }
                if let Some(index) = index {
                    streams.push((index, codec, time_base));
                }
            }
            Some("packet") => {
                let (mut index, mut pts, mut dts, mut duration) = (None, None, None, None);
                let (mut size, mut digest) = ("undefined", "");
                let (mut skip_samples, mut discard_padding) = (0, 0);
                for field in fields {
                    match field.split_once('=') {
                        Some(("stream_index", value)) => index = value.parse::<u32>().ok(),
                        Some(("size", value)) if value != "N/A" => size = value,
                        Some(("data_hash", value)) => digest = value,
                        Some(("pts", value)) => pts = safe_tick(value),
                        Some(("dts", value)) => dts = safe_tick(value),
                        Some(("duration", value)) => duration = safe_tick(value),
                        Some((key, value)) if include_timing => {
                            // FFprobe can namespace compact side-data keys.
                            match key.rsplit(':').next() {
                                Some("skip_samples") => skip_samples = value.parse()?,
                                Some("discard_padding") => discard_padding = value.parse()?,
                                _ => {}
                            }
                        }
                        _ => {}
                    }
                }
                let valid_hash = digest.as_bytes().get(7..).is_some_and(|bits| {
                    digest.as_bytes()[..7].eq_ignore_ascii_case(b"SHA256:")
                        && bits.len() == 64
                        && bits.iter().all(u8::is_ascii_hexdigit)
                });
                let Some(index) = index.filter(|_| valid_hash) else {
                    return Err(format!("Unable to hash an audio packet in '{path}'.").into());
                };
                let timing = if let (true, Some(pts), Some(dts), Some(duration)) =
                    (include_timing, pts, dts, duration)
                {
                    Some(Timing {
                        clock: [pts, dts, duration],
                        skip_samples,
                        discard_padding,
                    })
                } else {
                    None
                };
                indices.entry(index).or_default().push(Packet {
                    hash: format!("{size}:{digest}"),
                    timing,
                });
            }
            _ => {}
        }
    }
    let mut tracks = Vec::new();
    for (index, codec, time_base) in streams {
        let packets = indices.remove(&index).unwrap_or_default();
        tracks.push(Track {
            codec,
            time_base,
            packets,
        });
    }
    if !indices.is_empty() {
        return Err(format!("Unable to hash an audio packet in '{path}'.").into());
    }
    Ok(tracks)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Mismatch {
    packet: usize,
    expected_time_seconds: Option<f64>,
    actual_time_seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    field: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Check {
    passed: bool,
    first_mismatch: Option<Mismatch>,
}

#[derive(Serialize)]
struct Status {
    passed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TrackComparison<'a> {
    track: usize,
    expected_packets: usize,
    actual_packets: usize,
    first_mismatch: Option<usize>,
    expected_codec: Option<&'a str>,
    actual_codec: Option<&'a str>,
    expected_sha256: Option<String>,
    actual_sha256: Option<String>,
    content: Check,
    #[serde(skip_serializing_if = "Option::is_none")]
    timing: Option<Check>,
    passed: bool,
}

type PacketTiming = Option<(Timing, TimeBase)>;

fn timing_difference(left: PacketTiming, right: PacketTiming) -> Option<&'static str> {
    let (Some((left, a)), Some((right, b))) = (left, right) else {
        return Some("unavailable");
    };
    for (index, field) in ["pts", "dts", "duration"].into_iter().enumerate() {
        let (left, right) = (left.clock[index], right.clock[index]);
        let matches = if a == b {
            left == right
        } else {
            BigInt::from(left) * a.numerator * b.denominator
                == BigInt::from(right) * b.numerator * a.denominator
        };
        if !matches {
            return Some(field);
        }
    }
    if left.skip_samples != right.skip_samples {
        Some("skipSamples")
    } else if left.discard_padding != right.discard_padding {
        Some("discardPadding")
    } else {
        None
    }
}

pub fn compare(
    expected: &[Track],
    actual: &[Track],
    include_timing: bool,
    output: impl Write,
) -> Result<()> {
    let mut tracks = Vec::new();
    for track in 0..expected.len().max(actual.len()) {
        let reference = expected.get(track);
        let candidate = actual.get(track);
        let expected_packets = reference.map_or(0, |track| track.packets.len());
        let actual_packets = candidate.map_or(0, |track| track.packets.len());
        let packet_count = expected_packets.max(actual_packets);
        let content_index = (0..packet_count).find(|&i| {
            reference
                .and_then(|track| track.packets.get(i))
                .map(|packet| &packet.hash)
                != candidate
                    .and_then(|track| track.packets.get(i))
                    .map(|packet| &packet.hash)
        });
        let timing_at = |value: Option<&Track>, i: usize| -> PacketTiming {
            let track = value?;
            Some((track.packets.get(i)?.timing?, track.time_base?))
        };
        let timing_mismatch = if include_timing {
            (0..packet_count).find_map(|i| {
                timing_difference(timing_at(reference, i), timing_at(candidate, i))
                    .map(|field| (i, field))
            })
        } else {
            None
        };
        let mismatch = |packet, field| Mismatch {
            packet,
            expected_time_seconds: reference.and_then(|track| track.timecode(packet)),
            actual_time_seconds: candidate.and_then(|track| track.timecode(packet)),
            field,
        };
        let expected_codec = reference.and_then(|track| track.codec.as_deref());
        let actual_codec = candidate.and_then(|track| track.codec.as_deref());
        let content = Check {
            passed: expected_packets > 0
                && content_index.is_none()
                && expected_codec == actual_codec,
            first_mismatch: content_index.map(|packet| mismatch(packet, None)),
        };
        let timing = include_timing.then(|| Check {
            passed: expected_packets > 0 && timing_mismatch.is_none(),
            first_mismatch: timing_mismatch.map(|(packet, field)| mismatch(packet, Some(field))),
        });
        let passed = content.passed && timing.as_ref().is_none_or(|check| check.passed);
        tracks.push(TrackComparison {
            track,
            expected_packets,
            actual_packets,
            first_mismatch: content_index
                .into_iter()
                .chain(timing_mismatch.map(|(packet, _)| packet))
                .min(),
            expected_codec,
            actual_codec,
            expected_sha256: reference.map(Track::digest),
            actual_sha256: candidate.map(Track::digest),
            content,
            timing,
            passed,
        });
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Comparison<'a> {
        track_count: usize,
        expected_track_count: usize,
        tracks: Vec<TrackComparison<'a>>,
        content: Status,
        #[serde(skip_serializing_if = "Option::is_none")]
        timing: Option<Status>,
        passed: bool,
    }
    serde_json::to_writer(
        output,
        &Comparison {
            track_count: actual.len(),
            expected_track_count: expected.len(),
            content: Status {
                passed: !tracks.is_empty() && tracks.iter().all(|track| track.content.passed),
            },
            timing: include_timing.then(|| Status {
                passed: !tracks.is_empty()
                    && tracks
                        .iter()
                        .all(|track| track.timing.as_ref().is_some_and(|check| check.passed)),
            }),
            passed: !tracks.is_empty() && tracks.iter().all(|track| track.passed),
            tracks,
        },
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(expected: &str, actual: &str) -> serde_json::Value {
        let expected = scan(expected.as_bytes(), "before.mp4", true).unwrap();
        let actual = scan(actual.as_bytes(), "after.mp4", true).unwrap();
        let mut json = Vec::new();
        compare(&expected, &actual, true, &mut json).unwrap();
        serde_json::from_slice(&json).unwrap()
    }

    #[test]
    fn keeps_payload_hashes_and_compares_stream_clocks_exactly() {
        let hash = "d".repeat(64);
        let before = format!(
            "packet|stream_index=2|pts=-1024|dts=-1024|duration=1024|size=9|data_hash=SHA256:{hash}\nstream|index=2|codec_name=aac|time_base=1/48000\n"
        );
        let after = format!(
            "packet|stream_index=1|pts=-512|dts=-512|duration=512|size=9|data_hash=SHA256:{hash}\nstream|index=1|codec_name=aac|time_base=1/24000\n"
        );
        let matching = result(&before, &after);
        assert_eq!(matching["passed"], true);
        let digest = format!("{:x}", Sha256::digest(format!("9:SHA256:{hash}")));
        assert_eq!(matching["tracks"][0]["expectedSha256"], digest);
        assert_eq!(matching["tracks"][0]["actualSha256"], digest);

        let shifted = result(&before, &after.replace("pts=-512", "pts=-511"));
        assert_eq!(shifted["content"]["passed"], true);
        assert_eq!(shifted["timing"]["passed"], false);
        assert_eq!(shifted["tracks"][0]["firstMismatch"], 0);
        assert_eq!(
            shifted["tracks"][0]["timing"]["firstMismatch"]["expectedTimeSeconds"],
            -1024. / 48000.
        );

        let changed = result(&before, &after.replace("size=9", "size=10"));
        assert_eq!(changed["content"]["passed"], false);
        assert_eq!(changed["timing"]["passed"], true);
        assert_eq!(
            changed["tracks"][0]["content"]["firstMismatch"]["packet"],
            0
        );
    }

    #[test]
    fn treats_priming_and_discard_padding_as_timing_even_with_identical_packets() {
        let hash = "c".repeat(64);
        let expected = format!(
            "packet|stream_index=0|pts=-1024|dts=-1024|duration=1024|size=9|data_hash=SHA256:{hash}|side_datum/skip_samples:skip_samples=1024|side_datum/skip_samples:discard_padding=0\nstream|index=0|codec_name=aac|time_base=1/48000\n"
        );
        assert_eq!(result(&expected, &expected)["passed"], true);
        for (actual, field) in [
            (
                expected.replace("skip_samples=1024", "skip_samples=0"),
                "skipSamples",
            ),
            (
                expected.replace("discard_padding=0", "discard_padding=7"),
                "discardPadding",
            ),
        ] {
            let checked = result(&expected, &actual);
            assert_eq!(checked["content"]["passed"], true);
            assert_eq!(checked["timing"]["passed"], false);
            assert_eq!(
                checked["tracks"][0]["timing"]["firstMismatch"]["field"],
                field
            );
        }
    }
}
