use std::{
    io::{self, Read},
    process::{Child, ChildStdout, Command, ExitStatus},
    sync::Mutex,
    thread,
    time::Duration,
};

use crate::Result;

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

pub fn wait() -> io::Result<ExitStatus> {
    loop {
        {
            let mut job = JOB.lock().unwrap();
            let child = job.child.as_mut().expect("an admitted media codec");
            if let Some(status) = child.try_wait()? {
                job.child = None;
                return Ok(status);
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
