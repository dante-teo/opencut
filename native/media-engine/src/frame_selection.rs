use std::{
    fmt::Write as _,
    io::{BufReader, Read},
    path::PathBuf,
};

use opencut_media_clock::format_micros;
use serde::{Deserialize, Serialize};

use crate::{
    Result, media_tool,
    probe_records::{MAX_RECORD_BYTES, read_record, safe_tick},
    process_output,
};

const TILE_BATCH: usize = 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tiles {
    path: PathBuf,
    stream: u32,
    frames: Vec<u32>,
    directory: PathBuf,
    width: u32,
    height: u32,
    offset: usize,
}

pub fn tiles(request: Tiles, limit: Option<u32>) -> Result<()> {
    let Tiles {
        path,
        stream,
        frames,
        directory,
        width,
        height,
        offset,
    } = request;
    if frames.is_empty()
        || frames.len() > TILE_BATCH
        || offset > i32::MAX as usize - frames.len()
        || frames.windows(2).any(|pair| pair[0] >= pair[1])
        || width == 0
        || height == 0
    {
        return Err("Invalid MP4 tile batch.".into());
    }
    let select = selection(&frames);
    // FFmpeg also expands percent signs in the parent directory as patterns.
    let pattern = directory
        .to_str()
        .ok_or("Tile directory must be UTF-8.")?
        .replace('%', "%%");
    let mut codec = media_tool("ffmpeg", limit);
    codec
        .args([
            "-nostdin",
            "-xerror",
            "-n",
            "-filter_threads",
            "1",
            "-threads",
            "2",
            "-i",
        ])
        .arg(path)
        .args(["-map", &format!("0:{stream}"), "-vf"])
        .arg(format!("select='{select}',scale={width}:{height},setsar=1"))
        .args([
            "-frames:v",
            &frames.len().to_string(),
            "-fps_mode",
            "passthrough",
        ])
        .args([
            "-c:v",
            "png",
            "-threads",
            "1",
            "-start_number",
            &offset.to_string(),
        ])
        .arg(format!("{pattern}/tile-%d.png"));
    process_output(codec, |stdout| {
        std::io::copy(stdout, &mut std::io::sink())?;
        Ok(())
    })?;
    for index in offset..offset + frames.len() {
        if !directory.join(format!("tile-{index}.png")).is_file() {
            return Err(
                format!("FFmpeg omitted selected frame {}.", frames[index - offset]).into(),
            );
        }
    }
    Ok(())
}

fn selection(frames: &[u32]) -> String {
    let mut ranges: Vec<(u32, u32)> = Vec::new();
    for &frame in frames {
        match ranges.last_mut() {
            Some((_, end)) if end.checked_add(1) == Some(frame) => *end = frame,
            _ => ranges.push((frame, frame)),
        }
    }
    fn expression(ranges: &[(u32, u32)], output: &mut String) {
        match ranges {
            [(first, last)] if first == last => write!(output, "eq(n,{first})").unwrap(),
            [(first, last)] => write!(output, "between(n,{first},{last})").unwrap(),
            _ => {
                let (left, right) = ranges.split_at(ranges.len() / 2);
                write!(output, "if(lt(n,{}),", right[0].0).unwrap();
                expression(left, output);
                output.push(',');
                expression(right, output);
                output.push(')');
            }
        }
    }
    // Keep parser depth logarithmic and evaluate only the branch containing n.
    let mut output = String::new();
    expression(&ranges, &mut output);
    output
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Trim {
    path: PathBuf,
    stream: u32,
    covering_tick: i64,
    end_tick: i64,
    seek_from_micros: Option<i64>,
    probe_end_micros: i64,
    input_arguments: Vec<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrimFrames {
    first_observed_tick: Option<i64>,
    covering_tick: Option<i64>,
    last_tick: Option<i64>,
    seek_from_micros: Option<i64>,
}

pub fn trim(request: Trim, limit: Option<u32>, output: impl std::io::Write) -> Result<()> {
    let probe = |from| probe_trim(&request, from, limit);
    let frames = if let Some(seek) = request.seek_from_micros {
        let frames = probe(Some(seek))?;
        if frames.covering_tick.is_some() {
            frames
        } else {
            probe(None)?
        }
    } else {
        probe(None)?
    };
    serde_json::to_writer(output, &frames)?;
    Ok(())
}

fn probe_trim(request: &Trim, from: Option<i64>, limit: Option<u32>) -> Result<TrimFrames> {
    let mut command = media_tool("ffprobe", limit);
    command
        .args([
            "-threads",
            "2",
            "-select_streams",
            &request.stream.to_string(),
            "-read_intervals",
        ])
        .arg(format!(
            "{}%{}",
            from.map(format_micros).unwrap_or_default(),
            format_micros(request.probe_end_micros)
        ))
        .args([
            "-show_frames",
            "-show_entries",
            "frame=best_effort_timestamp",
            "-of",
            "csv=p=0",
        ])
        .args(&request.input_arguments)
        .arg(&request.path);
    process_output(command, |stdout| {
        let mut frames = trim_frames(stdout, request.covering_tick, request.end_tick)?;
        frames.seek_from_micros = from;
        Ok(frames)
    })
}

fn trim_frames(source: impl Read, start: i64, end: i64) -> Result<TrimFrames> {
    let mut reader = BufReader::new(source);
    let mut line = String::new();
    let mut frames = TrimFrames::default();
    loop {
        let bytes = read_record(&mut reader, &mut line)?;
        if bytes == 0 {
            break;
        }
        if bytes > MAX_RECORD_BYTES {
            return Err("FFprobe returned an oversized picture trim record.".into());
        }
        let Some(tick) = line.trim_end().split(',').next().and_then(safe_tick) else {
            continue;
        };
        frames.first_observed_tick.get_or_insert(tick);
        if tick <= start {
            frames.covering_tick = frames.covering_tick.max(Some(tick));
        }
        if tick < end {
            frames.last_tick = frames.last_tick.max(Some(tick));
        }
    }
    Ok(frames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_retains_sparse_indices_and_combines_consecutive_frames() {
        assert_eq!(
            selection(&[0, 1, 4, 8, 9]),
            "if(lt(n,4),between(n,0,1),if(lt(n,8),eq(n,4),between(n,8,9)))"
        );
    }

    #[test]
    fn trim_uses_the_covering_frame_and_excludes_the_out_point() {
        let frames = trim_frames(&b"0,\n10\n20\n30\n"[..], 11, 30).unwrap();
        assert_eq!(frames.first_observed_tick, Some(0));
        assert_eq!(frames.covering_tick, Some(10));
        assert_eq!(frames.last_tick, Some(20));
        let gap = trim_frames(&b"10\n20\n"[..], 0, 30).unwrap();
        assert_eq!(gap.first_observed_tick, Some(10));
        assert_eq!(gap.covering_tick, None);
    }
}
