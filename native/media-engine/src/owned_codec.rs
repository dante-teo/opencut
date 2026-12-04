use std::{
    fmt,
    io::{self, Read},
    process::{Child, ChildStdout, Command, ExitStatus},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

use crate::Result;
use opencut_process_memory::resident_bytes;

struct Job {
    cancelled: bool,
    child: Option<Child>,
}

static JOB: Mutex<Job> = Mutex::new(Job {
    cancelled: false,
    child: None,
});

pub fn start(command: &mut Command) -> io::Result<Option<ChildStdout>> {
    let mut job = JOB.lock().unwrap();
    if job.cancelled {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Media owner closed.",
        ));
    }
    if job.child.is_some() {
        return Err(io::Error::other("A media codec is already running."));
    }
    let mut child = command.spawn()?;
    let output = child.stdout.take();
    job.child = Some(child);
    Ok(output)
}

pub fn stop() {
    if let Some(child) = &mut JOB.lock().unwrap().child {
        let _ = child.kill();
    }
}

pub struct Limits {
    pub timeout: Duration,
    pub resident_bytes: u64,
}

#[derive(Debug)]
pub enum LimitError {
    Deadline,
    Memory,
    Sample(io::Error),
}

impl LimitError {
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::Deadline => 81,
            Self::Memory => 82,
            Self::Sample(_) => 83,
        }
    }
}

impl fmt::Display for LimitError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Deadline => output.write_str("Recipe step exceeded its time limit."),
            Self::Memory => output.write_str("Recipe step exceeded its native memory limit."),
            Self::Sample(error) => write!(output, "Cannot sample native memory: {error}"),
        }
    }
}

impl std::error::Error for LimitError {}

#[cfg(unix)]
fn wait_for_exit(pid: u32) -> io::Result<()> {
    let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::uninit();
    loop {
        // Leave the PID unreaped until we can take the owner lock. Its
        // cancellation thread can still signal this child while we wait.
        let status = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                info.as_mut_ptr(),
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if status == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

#[cfg(unix)]
pub fn wait() -> Result<ExitStatus> {
    let pid = JOB
        .lock()
        .unwrap()
        .child
        .as_ref()
        .expect("an admitted media codec")
        .id();
    let ready = wait_for_exit(pid);
    if ready.is_err() {
        stop();
    }
    let mut job = JOB.lock().unwrap();
    let status = job
        .child
        .as_mut()
        .expect("an admitted media codec")
        .wait()?;
    job.child = None;
    ready?;
    Ok(status)
}

#[cfg(not(unix))]
pub fn wait() -> Result<ExitStatus> {
    Err("The OpenCut native media engine requires Unix child waits.".into())
}

pub fn wait_with_limits(limits: Limits) -> Result<ExitStatus> {
    let start = Instant::now();
    let mut next_sample = start;
    let mut failure = None;
    loop {
        {
            let mut job = JOB.lock().unwrap();
            let child = job.child.as_mut().expect("an admitted media codec");
            if let Some(status) = child.try_wait()? {
                job.child = None;
                return failure.map_or(Ok(status), |error: LimitError| Err(error.into()));
            }
            let now = Instant::now();
            if failure.is_none() && now.duration_since(start) >= limits.timeout {
                failure = Some(LimitError::Deadline);
                let _ = child.kill();
            } else if failure.is_none() && now >= next_sample {
                next_sample = now + Duration::from_millis(50);
                failure = match resident_bytes(child.id()) {
                    Ok(bytes) if bytes > limits.resident_bytes => Some(LimitError::Memory),
                    Ok(_) => None,
                    Err(error) => Some(LimitError::Sample(error)),
                };
                if failure.is_some() {
                    let _ = child.kill();
                }
            }
        }
        // Leave the child handle available to the owner-pipe thread while
        // the codec is running. The thread can kill only the active child.
        thread::sleep(Duration::from_millis(5));
    }
}

#[cfg(unix)]
fn watch_owner_input(mut owner: impl Read + Send + 'static) -> Result<()> {
    let pid = std::process::id() as libc::pid_t;
    if unsafe { libc::getpgrp() } != pid {
        return Err("OpenCut media jobs require a private process group.".into());
    }
    thread::Builder::new()
        .name("opencut-owner".into())
        .spawn(move || {
            let _ = owner.read(&mut [0]);
            {
                let mut job = JOB.lock().unwrap();
                job.cancelled = true;
                if let Some(child) = &mut job.child {
                    let _ = child.kill();
                }
            }
            // A codec or one of its descendants may keep a pipe open. Give
            // the job time to reap its codec before enforcing group shutdown.
            thread::sleep(Duration::from_millis(750));
            unsafe { libc::killpg(pid, libc::SIGKILL) };
        })?;
    Ok(())
}

#[cfg(unix)]
pub fn watch_owner(raw_codec: bool) -> Result<()> {
    if raw_codec {
        use std::os::fd::FromRawFd;
        const OWNER_FD: libc::c_int = 3;
        if unsafe { libc::fcntl(OWNER_FD, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
            return Err(io::Error::last_os_error().into());
        }
        // Raw codec stdin ends independently when the encoder drains.
        watch_owner_input(unsafe { std::fs::File::from_raw_fd(OWNER_FD) })
    } else {
        watch_owner_input(io::stdin())
    }
}

#[cfg(not(unix))]
pub fn watch_owner(_: bool) -> Result<()> {
    Err("The OpenCut native media engine requires a Unix process group.".into())
}
