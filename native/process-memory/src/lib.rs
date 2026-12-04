use std::io;

#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::collections::HashSet;

mod capacity;
pub use capacity::{RenderResources, host_render_resources};

#[cfg(any(target_os = "linux", target_os = "macos"))]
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

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub fn resident_total(pids: Vec<u32>, groups: Vec<u32>) -> io::Result<u64> {
    if pids
        .iter()
        .chain(&groups)
        .any(|&id| id == 0 || id > i32::MAX as u32)
    {
        return Err(io::Error::other("Invalid process ID in memory sample."));
    }
    let mut selected: HashSet<_> = pids.into_iter().collect();
    if !groups.is_empty() {
        select_group_members(groups.into_iter().collect(), &mut selected)?;
    }
    selected.into_iter().try_fold(0u64, |total, pid| {
        total
            .checked_add(resident_bytes(pid)?)
            .ok_or_else(|| io::Error::other("Invalid RSS total."))
    })
}

#[cfg(target_os = "linux")]
fn select_group_members(groups: HashSet<u32>, selected: &mut HashSet<u32>) -> io::Result<()> {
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
    Ok(())
}

#[cfg(target_os = "macos")]
fn select_group_members(groups: HashSet<u32>, selected: &mut HashSet<u32>) -> io::Result<()> {
    let mut members = [0 as libc::pid_t; 4096];
    for group in groups {
        let (count, errno) = unsafe {
            *libc::__error() = 0;
            let count = libc::proc_listpgrppids(
                group as libc::pid_t,
                members.as_mut_ptr().cast(),
                std::mem::size_of_val(&members) as libc::c_int,
            );
            (count, *libc::__error())
        };
        if count == 0 && errno == libc::ESRCH {
            continue;
        }
        if count < 0 || (count == 0 && errno != 0) {
            return Err(io::Error::other(format!(
                "Cannot list process group {group}: {}",
                io::Error::from_raw_os_error(errno)
            )));
        }
        // The system may truncate a result that fills the entire buffer.
        if count as usize >= members.len() {
            return Err(io::Error::other(
                "Process group exceeded the RSS sampling limit.",
            ));
        }
        selected.extend(members[..count as usize].iter().map(|&pid| pid as u32));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn resident_bytes(pid: u32) -> io::Result<u64> {
    use std::{
        mem::{MaybeUninit, size_of},
        os::raw::c_void,
    };

    let mut task = MaybeUninit::<libc::proc_taskinfo>::uninit();
    let size = size_of::<libc::proc_taskinfo>() as libc::c_int;
    let (received, errno) = unsafe {
        *libc::__error() = 0;
        let received = libc::proc_pidinfo(
            pid as libc::pid_t,
            libc::PROC_PIDTASKINFO,
            0,
            task.as_mut_ptr().cast::<c_void>(),
            size,
        );
        (received, *libc::__error())
    };
    if received == size {
        Ok(unsafe { task.assume_init() }.pti_resident_size)
    } else {
        let error = io::Error::from_raw_os_error(errno);
        if received == 0 && exited_process(&error) {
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
