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
    children: Vec<Child>,
}

static JOB: Mutex<Job> = Mutex::new(Job {
    cancelled: false,
    children: Vec::new(),
});

pub fn start(command: &mut Command) -> io::Result<Option<ChildStdout>> {
    start_child(command, 1)
}

pub fn start_pipeline_child(mut command: Command) -> io::Result<Option<ChildStdout>> {
    start_child(&mut command, 3)
}

fn start_child(command: &mut Command, limit: usize) -> io::Result<Option<ChildStdout>> {
    let mut job = JOB.lock().unwrap();
    if job.cancelled {
        return Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "Media owner closed.",
        ));
    }
    if job.children.len() >= limit {
        return Err(io::Error::other(
            "Media codec capacity is already reserved.",
        ));
    }
    let mut child = command.spawn()?;
    let output = child.stdout.take();
    job.children.push(child);
    Ok(output)
}

pub fn stop() {
    kill_children(&mut JOB.lock().unwrap().children);
}

fn kill_children(children: &mut [Child]) {
    for child in children {
        let _ = child.kill();
    }
}

pub fn stop_and_reap() {
    let mut job = JOB.lock().unwrap();
    reap_stopped(&mut job.children);
}

fn reap_stopped(children: &mut Vec<Child>) {
    kill_children(children);
    for mut child in children.drain(..) {
        let _ = child.wait();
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
        .children
        .first()
        .expect("an admitted media codec")
        .id();
    let ready = wait_for_exit(pid);
    if ready.is_err() {
        stop();
    }
    let mut job = JOB.lock().unwrap();
    let status = job.children[0].wait()?;
    job.children.clear();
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
    let mut failed_exit = None;
    loop {
        {
            let mut job = JOB.lock().unwrap();
            let now = Instant::now();
            let sample = failure.is_none() && failed_exit.is_none() && now >= next_sample;
            let (mut remaining, mut status, mut unsuccessful) = (0, None, None);
            let mut memory = Ok(0u64);
            for child in &mut job.children {
                let exit = match child.try_wait() {
                    Ok(exit) => exit,
                    Err(error) => {
                        reap_stopped(&mut job.children);
                        return Err(error.into());
                    }
                };
                match exit {
                    Some(exit) => {
                        status = Some(exit);
                        if !exit.success() {
                            unsuccessful = Some(exit);
                        }
                    }
                    None => {
                        remaining += 1;
                        if sample {
                            memory = memory.and_then(|sum| {
                                resident_bytes(child.id()).map(|bytes| sum.saturating_add(bytes))
                            });
                        }
                    }
                }
            }
            if remaining == 0 {
                // Match the pipeline's rightmost failure, if any.
                let status = failed_exit
                    .or(unsuccessful)
                    .or(status)
                    .expect("an admitted media codec");
                job.children.clear();
                return failure.map_or(Ok(status), |error: LimitError| Err(error.into()));
            }
            if failed_exit.is_none() && unsuccessful.is_some() && failure.is_none() {
                failed_exit = unsuccessful;
                kill_children(&mut job.children);
            } else if failed_exit.is_none()
                && failure.is_none()
                && now.duration_since(start) >= limits.timeout
            {
                failure = Some(LimitError::Deadline);
                kill_children(&mut job.children);
            } else if sample {
                next_sample = now + Duration::from_millis(50);
                failure = match memory {
                    Ok(bytes) if bytes > limits.resident_bytes => Some(LimitError::Memory),
                    Ok(_) => None,
                    Err(error) => Some(LimitError::Sample(error)),
                };
                if failure.is_some() {
                    kill_children(&mut job.children);
                }
            }
        }
        // Leave the child handle available to the owner-pipe thread while
        // the codecs are running. The thread can stop the admitted children.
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
                kill_children(&mut job.children);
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
