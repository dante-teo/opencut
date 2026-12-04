use std::path::PathBuf;

use serde::Deserialize;

use crate::{Result, owned_codec};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pipeline {
    decoder: Vec<String>,
    worker: Worker,
    encoder: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Worker {
    executable: PathBuf,
    args: Vec<String>,
}

#[cfg(unix)]
mod unix {
    use std::{
        io,
        os::{
            fd::{AsRawFd, FromRawFd, OwnedFd},
            unix::process::CommandExt,
        },
        process::{Command, Stdio},
    };

    use super::{Pipeline, Result, owned_codec};
    use crate::picture_render::ffmpeg;

    fn timing_pipe() -> io::Result<(OwnedFd, OwnedFd)> {
        let mut descriptors = [-1; 2];
        if unsafe { libc::pipe(descriptors.as_mut_ptr()) } == -1 {
            return Err(io::Error::last_os_error());
        }
        let [read, write] = descriptors.map(|fd| unsafe { OwnedFd::from_raw_fd(fd) });
        // Never let stdio remapping or the owner descriptor alias either end.
        // The parent retains these duplicates only until the children start.
        let reserve = |fd: OwnedFd| {
            let reserved = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 4) };
            if reserved == -1 {
                Err(io::Error::last_os_error())
            } else {
                Ok(unsafe { OwnedFd::from_raw_fd(reserved) })
            }
        };
        Ok((reserve(read)?, reserve(write)?))
    }

    fn attach_timing(command: &mut Command, fd: OwnedFd) {
        // FD 3 is the timing stream in these two children. The same number
        // belongs to the owner pipe in the parent and is close-on-exec there.
        unsafe {
            command.pre_exec(move || {
                if libc::dup2(fd.as_raw_fd(), 3) == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    pub fn run(
        pipeline: Pipeline,
        allocation: Option<u32>,
        max_file_bytes: u64,
        limits: owned_codec::Limits,
    ) -> Result<()> {
        let (timing_input, timing_output) = timing_pipe()?;
        let mut decoder = ffmpeg(allocation, Some(max_file_bytes))?;
        decoder
            .args(pipeline.decoder)
            .stdin(Stdio::null())
            .stdout(Stdio::piped());
        attach_timing(&mut decoder, timing_output);

        let mut worker = Command::new(pipeline.worker.executable);
        worker
            .env("OS_ACTIVITY_MODE", "disable")
            .args(pipeline.worker.args)
            .stdout(Stdio::piped());
        attach_timing(&mut worker, timing_input);

        let mut encoder = ffmpeg(allocation, None)?;
        encoder.args(pipeline.encoder).stdout(Stdio::inherit());

        let launch = || -> io::Result<()> {
            let raw = owned_codec::start_pipeline_child(decoder)?.expect("piped decoder output");
            worker.stdin(Stdio::from(raw));
            let frames = owned_codec::start_pipeline_child(worker)?.expect("piped worker output");
            encoder.stdin(Stdio::from(frames));
            owned_codec::start_pipeline_child(encoder)?;
            Ok(())
        };
        if let Err(error) = launch() {
            owned_codec::stop_and_reap();
            return Err(format!("Cannot start native recipe pipeline: {error}").into());
        }
        let status = owned_codec::wait_with_limits(limits)?;
        if !status.success() {
            return Err(format!("Native recipe pipeline failed ({status}).").into());
        }
        Ok(())
    }
}

#[cfg(unix)]
pub use unix::run;

#[cfg(not(unix))]
pub fn run(_: Pipeline, _: Option<u32>, _: u64, _: owned_codec::Limits) -> Result<()> {
    Err("Native recipe pipelines require Unix pipes.".into())
}
