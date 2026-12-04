use std::io;

mod capacity;
pub use capacity::{RenderResources, host_render_resources};

#[cfg(target_os = "linux")]
fn exited_process(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::NotFound || error.raw_os_error() == Some(libc::ESRCH)
}

#[cfg(target_os = "linux")]
pub fn resident_bytes(pid: u32) -> io::Result<u64> {
    let sample = match std::fs::read_to_string(format!("/proc/{pid}/statm")) {
        Ok(sample) => sample,
        // The process can exit between opening and reading its procfs entry.
        Err(error) if exited_process(&error) => return Ok(0),
        Err(error) => return Err(error),
    };
    let pages: u64 = sample
        .split_ascii_whitespace()
        .nth(1)
        .and_then(|value| value.parse().ok())
        .ok_or_else(|| io::Error::other("Invalid process resident size."))?;
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    u64::try_from(page_size)
        .ok()
        .and_then(|size| pages.checked_mul(size))
        .ok_or_else(|| io::Error::other("Invalid process page size."))
}

#[cfg(target_os = "linux")]
pub fn resident_total(pids: Vec<u32>, groups: Vec<u32>) -> io::Result<u64> {
    use std::collections::HashSet;

    if pids
        .iter()
        .chain(&groups)
        .any(|&id| id == 0 || id > i32::MAX as u32)
    {
        return Err(io::Error::other("Invalid process ID in memory sample."));
    }
    let mut selected: HashSet<_> = pids.into_iter().collect();
    if !groups.is_empty() {
        let groups: HashSet<_> = groups.into_iter().collect();
        for entry in std::fs::read_dir("/proc")? {
            let Some(pid) = entry?
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u32>().ok())
            else {
                continue;
            };
            if selected.contains(&pid) {
                continue;
            }
            // Process exit between directory iteration and getpgid is normal.
            let group = unsafe { libc::getpgid(pid as libc::pid_t) };
            if group < 0 {
                let error = io::Error::last_os_error();
                if exited_process(&error) {
                    continue;
                }
                return Err(error);
            }
            if groups.contains(&(group as u32)) {
                selected.insert(pid);
            }
        }
    }
    selected.into_iter().try_fold(0u64, |total, pid| {
        total
            .checked_add(resident_bytes(pid)?)
            .ok_or_else(|| io::Error::other("Invalid RSS total."))
    })
}

#[cfg(target_os = "macos")]
pub fn resident_bytes(pid: u32) -> io::Result<u64> {
    use std::{
        mem::{MaybeUninit, size_of},
        os::raw::c_void,
    };

    let mut task = MaybeUninit::<libc::proc_taskinfo>::uninit();
    let size = size_of::<libc::proc_taskinfo>() as libc::c_int;
    let received = unsafe {
        libc::proc_pidinfo(
            pid as libc::pid_t,
            libc::PROC_PIDTASKINFO,
            0,
            task.as_mut_ptr().cast::<c_void>(),
            size,
        )
    };
    if received == size {
        Ok(unsafe { task.assume_init() }.pti_resident_size)
    } else {
        let error = io::Error::last_os_error();
        if received == 0 && error.raw_os_error() == Some(libc::ESRCH) {
            return Ok(0);
        }
        Err(io::Error::other(format!(
            "Cannot read RSS for process {pid}: {error}"
        )))
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub fn resident_bytes(_: u32) -> io::Result<u64> {
    Err(io::Error::other(
        "Recipe memory sampling requires Linux or macOS.",
    ))
}
