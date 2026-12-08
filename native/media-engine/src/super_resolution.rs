use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read, Write},
    ops::Range,
    path::PathBuf,
};

use serde::{Deserialize, Serialize};

use crate::{Result, media_tool, process_output};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Audit {
    source: PathBuf,
    candidate: PathBuf,
    cuts: PathBuf,
    graph: PathBuf,
    source_stream: u32,
    source_width: usize,
    source_height: usize,
    width: usize,
    height: usize,
    frames: u64,
    time_scale: u32,
    frame_ticks: u32,
    video_offset_ticks: u64,
    input_args: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    fallback_shots: usize,
}

fn read_shots(cuts: impl BufRead, frames: u64) -> Result<Vec<Range<u64>>> {
    let mut shots = Vec::new();
    let mut start = 0;
    for line in cuts.lines() {
        let end = line?.parse()?;
        if end <= start || end >= frames {
            return Err("Invalid super-resolution shot boundary.".into());
        }
        shots.push(start..end);
        start = end;
    }
    shots.push(start..frames);
    Ok(shots)
}

fn samples(shot: &Range<u64>) -> impl Iterator<Item = u64> {
    let last = shot.end - shot.start - 1;
    let mut frames = [
        shot.start + last / 4,
        shot.start + last / 2,
        shot.start + last * 3 / 4,
    ];
    if last == 1 {
        frames[2] = shot.end - 1;
    }
    frames
        .into_iter()
        .enumerate()
        .filter_map(move |(index, frame)| {
            (index == 0 || frame != frames[index - 1]).then_some(frame)
        })
}

fn select_expression(ranges: &[Range<u64>]) -> String {
    match ranges {
        [] => "0".into(),
        [range] if range.end - range.start == 1 => format!("eq(n,{})", range.start),
        [range] => format!("between(n,{},{})", range.start, range.end - 1),
        _ => {
            let middle = ranges.len() / 2;
            format!(
                "if(lt(n,{}),{},{})",
                ranges[middle].start,
                select_expression(&ranges[..middle]),
                select_expression(&ranges[middle..])
            )
        }
    }
}

fn clearly_softened(frame: &[u8], width: usize, height: usize) -> bool {
    // Each row holds the Lanczos and AI luma side by side at source resolution.
    // Evaluate overlapping regions so an intact edge elsewhere cannot mask loss.
    let stride = width * 2;
    let tile = 24.min(width - 2).min(height - 2);
    let step = (tile / 2).max(1);
    for y in (1..height - 1).step_by(step) {
        for x in (1..width - 1).step_by(step) {
            let mut count = 0;
            let mut baseline_energy = 0i64;
            let mut retained_energy = 0i64;
            for row in y..(y + tile).min(height - 1) {
                for column in x..(x + tile).min(width - 1) {
                    let source = row * stride + column;
                    let candidate = source + width;
                    let gradient = |index: usize| {
                        (
                            i64::from(frame[index + 1]) - i64::from(frame[index - 1]),
                            i64::from(frame[index + stride]) - i64::from(frame[index - stride]),
                        )
                    };
                    let (sx, sy) = gradient(source);
                    let energy = sx * sx + sy * sy;
                    if energy < 12 * 12 {
                        continue;
                    }
                    let (cx, cy) = gradient(candidate);
                    count += 1;
                    baseline_energy += energy;
                    retained_energy += (sx * cx + sy * cy).clamp(0, energy);
                }
            }
            if count >= 28 && retained_energy * 100 < baseline_energy * 70 {
                return true;
            }
        }
    }
    false
}

fn audit_frames(
    mut input: impl Read,
    shots: &[Range<u64>],
    width: usize,
    height: usize,
) -> Result<Vec<Range<u64>>> {
    let mut frame = vec![0; width * height * 2];
    let mut rejected = Vec::new();
    for shot in shots {
        let mut softened = 0;
        let mut examined = 0;
        for _ in samples(shot) {
            input.read_exact(&mut frame)?;
            softened += usize::from(clearly_softened(&frame, width, height));
            examined += 1;
        }
        if softened >= examined.min(2) {
            rejected.push(shot.clone());
        }
    }
    if input.read(&mut [0])? != 0 {
        return Err("Unexpected extra frames in super-resolution audit.".into());
    }
    Ok(rejected)
}

fn output_graph(audit: &Audit, ranges: &[Range<u64>]) -> String {
    let select = select_expression(ranges);
    let scale = format!(
        "scale={}:{}:flags=lanczos+accurate_rnd,format=yuv420p,setsar=1",
        audit.width, audit.height
    );
    let clock = format!(
        "settb=1/{},setpts=N*{}",
        audit.time_scale, audit.frame_ticks
    );
    let offset = audit.video_offset_ticks;
    let stream = audit.source_stream;
    if ranges
        .iter()
        .map(|range| range.end - range.start)
        .sum::<u64>()
        == audit.frames
    {
        return format!("[0:{stream}]{scale},{clock}+{offset}[picture]");
    }
    format!(
        "[0:{stream}]{clock},select='{select}',{scale}[fallback];\
         [1:v:0]{clock},select='not({select})'[ai];\
         [fallback][ai]interleave=duration=longest,{clock}+{offset}[picture]"
    )
}

pub fn run(audit: Audit, allocation: Option<u32>, mut output: impl Write) -> Result<()> {
    let (width, height) = (audit.source_width, audit.source_height);
    if !(3..=4096).contains(&width)
        || !(3..=4096).contains(&height)
        || audit.frames == 0
        || audit.frames > (i64::MAX as u64) / 1_000_000
        || audit.time_scale == 0
        || audit.frame_ticks == 0
    {
        return Err("Invalid super-resolution audit geometry or clock.".into());
    }
    let shots = read_shots(BufReader::new(File::open(&audit.cuts)?), audit.frames)?;
    let selected: Vec<_> = shots
        .iter()
        .flat_map(samples)
        .map(|frame| frame..frame + 1)
        .collect();
    let select = select_expression(&selected);
    let align = format!(
        "scale={width}:{height}:flags=area,format=yuv420p,extractplanes=y,settb=1/1000,setpts=N"
    );
    let graph = format!(
        "[0:{}]select='{}',scale={}:{}:flags=lanczos+accurate_rnd,{}[baseline];\
         [1:v:0]select='{}',{}[ai];[baseline][ai]hstack=shortest=1[pair]",
        audit.source_stream, select, audit.width, audit.height, align, select, align
    );
    fs::write(&audit.graph, graph)?;
    let mut command = media_tool("ffmpeg", allocation);
    command
        .args([
            "-nostdin",
            "-xerror",
            "-filter_complex_threads",
            "1",
            "-threads",
            "1",
        ])
        .args(&audit.input_args)
        .arg("-i")
        .arg(&audit.source)
        .args(["-threads", "1"])
        .args(&audit.input_args)
        .arg("-i")
        .arg(&audit.candidate)
        .arg("-/filter_complex")
        .arg(&audit.graph)
        .args([
            "-map",
            "[pair]",
            "-fps_mode",
            "passthrough",
            "-c:v",
            "rawvideo",
            "-threads:v",
            "1",
            "-pix_fmt",
            "gray",
            "-f",
            "rawvideo",
            "pipe:1",
        ]);
    let ranges = process_output(command, |input| audit_frames(input, &shots, width, height))?;
    if !ranges.is_empty() {
        fs::write(&audit.graph, output_graph(&audit, &ranges))?;
    }
    serde_json::to_writer(
        &mut output,
        &Report {
            fallback_shots: ranges.len(),
        },
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const WIDTH: usize = 96;
    const HEIGHT: usize = 64;

    // Fine dark eyebrow strokes. Stronger nearby hair edges are intentionally
    // unchanged, so a whole-frame score could hide the local loss.
    fn eyebrow_frame(softened: bool) -> Vec<u8> {
        let mut frame = Vec::new();
        for y in 0..HEIGHT {
            for candidate in [false, true] {
                for x in 0..WIDTH {
                    let luma = if (8..32).contains(&x) && (25..43).contains(&y) {
                        if softened && candidate {
                            117
                        } else if (x + y / 3) % 4 < 2 {
                            149
                        } else {
                            85
                        }
                    } else if x >= 46 && (6..48).contains(&y) && (x + y / 3) % 6 < 3 {
                        37
                    } else {
                        161
                    };
                    frame.push(luma);
                }
            }
        }
        frame
    }

    #[test]
    fn loss_of_eyebrow_texture_rejects_the_whole_affected_shot() {
        let good = eyebrow_frame(false);
        let soft = eyebrow_frame(true);
        let shots = read_shots("12\n24\n".as_bytes(), 25).unwrap();
        let frames = [&good, &good, &good, &good, &soft, &soft, &good];
        let stream: Vec<u8> = frames.into_iter().flatten().copied().collect();
        let rejected = audit_frames(&stream[..], &shots, WIDTH, HEIGHT).unwrap();
        assert_eq!(rejected.as_slice(), std::slice::from_ref(&(12..24)));
    }

    #[test]
    fn an_isolated_soft_frame_does_not_replace_a_longer_shot() {
        let good = eyebrow_frame(false);
        let soft = eyebrow_frame(true);
        let stream: Vec<u8> = [&good, &soft, &good]
            .into_iter()
            .flatten()
            .copied()
            .collect();
        assert!(
            audit_frames(&stream[..], std::slice::from_ref(&(0..8)), WIDTH, HEIGHT)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn samples_short_shots_and_rejects_out_of_order_cuts() {
        assert_eq!(samples(&(5..6)).collect::<Vec<_>>(), [5]);
        assert_eq!(samples(&(5..7)).collect::<Vec<_>>(), [5, 6]);
        assert!(read_shots("10\n9\n".as_bytes(), 15).is_err());
    }
}
