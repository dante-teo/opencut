use std::io::{Read, Write};
use std::process::{Command, Stdio};

use serde::Deserialize;

use crate::Result;

const MAX_PLAN_BYTES: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderPlan {
    args: Vec<String>,
    max_file_bytes: Option<u64>,
}

#[cfg(unix)]
fn limit_file_size(bytes: u64) -> Result<()> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    if unsafe { libc::getrlimit(libc::RLIMIT_FSIZE, &mut limit) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    limit.rlim_cur = limit.rlim_cur.min(bytes as libc::rlim_t);
    if unsafe { libc::setrlimit(libc::RLIMIT_FSIZE, &limit) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(not(unix))]
fn limit_file_size(_: u64) -> Result<()> {
    Err("The native picture engine requires Unix file limits.".into())
}

pub fn codec(
    args: Vec<String>,
    allocation: Option<u32>,
    input: bool,
    max_file_bytes: Option<u64>,
    limits: Option<crate::owned_codec::Limits>,
) -> Result<()> {
    let mut command = ffmpeg(allocation, max_file_bytes)?;
    command
        .args(args)
        .stdin(if input {
            Stdio::inherit()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    crate::owned_codec::start(&mut command)?;
    let kind = if limits.is_some() {
        "recipe step"
    } else {
        "picture codec"
    };
    let status = match limits {
        Some(limits) => crate::owned_codec::wait_with_limits(limits),
        None => crate::owned_codec::wait(),
    }?;
    if !status.success() {
        return Err(format!("FFmpeg {kind} failed ({status}).").into());
    }
    Ok(())
}

pub(crate) fn ffmpeg(allocation: Option<u32>, max_file_bytes: Option<u64>) -> Result<Command> {
    if let Some(bytes) = max_file_bytes {
        limit_file_size(bytes)?;
    }
    let mut command = Command::new("ffmpeg");
    if let Some(allocation) = allocation {
        command.args(["-max_alloc", &allocation.to_string()]);
    }
    Ok(command)
}

pub fn read_plan(mut source: impl Read) -> Result<RenderPlan> {
    let mut header = [0; 4];
    source.read_exact(&mut header)?;
    let length = u32::from_le_bytes(header) as usize;
    if length > MAX_PLAN_BYTES {
        return Err("Picture render plan exceeds 4 MiB.".into());
    }
    let mut bytes = vec![0; length];
    source.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn render(plan: RenderPlan, allocation: Option<u32>, mut output: impl Write) -> Result<()> {
    let RenderPlan {
        args,
        max_file_bytes,
    } = plan;
    let mut command = ffmpeg(allocation, max_file_bytes)?;
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    crate::process_output(command, |progress| {
        let mut chunk = [0; 8192];
        loop {
            let read = progress.read(&mut chunk)?;
            if read == 0 {
                return Ok(());
            }
            output.write_all(&chunk[..read])?;
            output.flush()?;
        }
    })
}

pub fn verify_range(source: impl Read, start: u32, end: u32) -> Result<()> {
    const MAX_COUNT_BYTES: usize = 64;
    let mut count = String::new();
    source
        .take((MAX_COUNT_BYTES + 1) as u64)
        .read_to_string(&mut count)?;
    if let Some(expected) = end.checked_sub(start) {
        if count.len() <= MAX_COUNT_BYTES && count.trim().parse::<u32>() == Ok(expected) {
            return Ok(());
        }
    }
    Err(format!("Picture range [{start}, {end}) has an unexpected frame count.").into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_one_bounded_plan_without_consuming_the_owner_pipe() {
        let payload = br#"{"args":["-version"],"maxFileBytes":1024}"#;
        let mut message = (payload.len() as u32).to_le_bytes().to_vec();
        message.extend(payload);
        let mut truncated = &message[..message.len() - 1];
        assert!(read_plan(&mut truncated).is_err());
        message.push(b'X');
        let mut pipe = message.as_slice();
        let plan = read_plan(&mut pipe).unwrap();
        assert_eq!(plan.args, ["-version"]);
        assert_eq!(plan.max_file_bytes, Some(1024));
        assert_eq!(pipe, b"X");
        assert!(read_plan(&((MAX_PLAN_BYTES + 1) as u32).to_le_bytes()[..]).is_err());
    }

    #[test]
    fn verifies_a_complete_picture_packet_count() {
        assert!(verify_range("3\n".as_bytes(), 12, 15).is_ok());
        assert!(verify_range("2\n".as_bytes(), 12, 15).is_err());
        assert!(verify_range("N/A\n".as_bytes(), 15, 12).is_err());
        let excessive = format!("3{}", " ".repeat(64));
        assert!(verify_range(excessive.as_bytes(), 12, 15).is_err());
    }
}
