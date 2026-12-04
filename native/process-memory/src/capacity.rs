const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;

pub struct RenderResources {
    pub parallelism: u32,
    pub native_budget_bytes: u64,
    pub recipe_workers: u32,
    pub batch_workers: u32,
}

pub fn host_render_resources(
    installed_bytes: u64,
    parallelism: u32,
    apple_silicon: bool,
) -> RenderResources {
    let usable_parallelism = std::thread::available_parallelism()
        .ok()
        .and_then(|count| u32::try_from(count.get()).ok())
        .map_or(parallelism, |limit| parallelism.min(limit));
    #[cfg(target_os = "linux")]
    let memory = linux_memory_limit().map_or(installed_bytes, |limit| installed_bytes.min(limit));
    #[cfg(not(target_os = "linux"))]
    let memory = installed_bytes;
    render_resources(memory, usable_parallelism, apple_silicon)
}

fn render_resources(memory: u64, parallelism: u32, apple_silicon: bool) -> RenderResources {
    let parallelism = parallelism.max(1);
    // A small container must still leave memory for the runtime, other
    // processes and allocations that codec RSS does not include.
    let minimum = (256 * MIB).min(memory / 2);
    let ceiling = if apple_silicon { 8 * GIB } else { 4 * GIB };
    let native_budget_bytes = (memory / 4).max(minimum).clamp(1, ceiling);
    RenderResources {
        parallelism,
        native_budget_bytes,
        recipe_workers: (parallelism / 2)
            .min((native_budget_bytes / GIB) as u32)
            .clamp(1, 4),
        batch_workers: parallelism
            .div_ceil(2)
            .min((native_budget_bytes / (GIB / 2)) as u32)
            .clamp(1, 4),
    }
}

#[cfg(target_os = "linux")]
fn linux_memory_limit() -> Option<u64> {
    use std::fs::read_to_string;
    let groups = read_to_string("/proc/self/cgroup").ok()?;
    let mounts = read_to_string("/proc/self/mountinfo").ok()?;
    memory_limit(&groups, &mounts, |path| {
        read_to_string(path).ok()?.trim().parse().ok()
    })
}

#[cfg(target_os = "linux")]
fn mount_path(value: &str) -> std::path::PathBuf {
    // The kernel escapes these bytes in mountinfo path fields.
    value
        .replace(r"\040", " ")
        .replace(r"\011", "\t")
        .replace(r"\012", "\n")
        .replace(r"\134", "\\")
        .into()
}

#[cfg(target_os = "linux")]
fn memory_limit(
    groups: &str,
    mounts: &str,
    mut read_limit: impl FnMut(&std::path::Path) -> Option<u64>,
) -> Option<u64> {
    use std::path::{Component, Path};

    let group = Path::new(groups.lines().find_map(|line| line.strip_prefix("0::"))?);
    if !group.is_absolute() || group.components().any(|part| part == Component::ParentDir) {
        return None;
    }
    let mut limit = None;
    for line in mounts.lines() {
        let Some((fields, kind)) = line.split_once(" - ") else {
            continue;
        };
        if kind.split_whitespace().next() != Some("cgroup2") {
            continue;
        }
        let mut fields = fields.split_whitespace().skip(3);
        let (Some(root), Some(mount)) = (fields.next(), fields.next()) else {
            continue;
        };
        let root = mount_path(root);
        let mount = mount_path(mount);
        let relative = match group.strip_prefix(&root) {
            Ok(relative) => relative,
            Err(_) if group == Path::new("/") => Path::new(""),
            Err(_) => continue,
        };
        for directory in mount
            .join(relative)
            .ancestors()
            .take_while(|p| p.starts_with(&mount))
        {
            if let Some(bytes) = read_limit(&directory.join("memory.max")) {
                limit = Some(limit.map_or(bytes, |previous: u64| previous.min(bytes)));
            }
        }
    }
    limit
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserves_capacity_for_the_runtime_on_small_hosts() {
        for (cores, memory, batch, recipe) in [(3, 7, 2, 1), (3, 2, 1, 1), (1, 7, 1, 1)] {
            let budget = render_resources(memory * GIB, cores, false);
            assert_eq!(
                (budget.batch_workers, budget.recipe_workers),
                (batch, recipe)
            );
        }
        let limited = render_resources(192 * MIB, 2, false);
        assert_eq!(limited.native_budget_bytes, 96 * MIB);
        assert_eq!(limited.batch_workers, 1);
        assert_eq!(
            render_resources(64 * GIB, 16, true).native_budget_bytes,
            8 * GIB
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn honors_the_smallest_limit_visible_in_the_cgroup_hierarchy() {
        let mounts = r"29 15 0:26 /parent /sys/fs/cgroup\040delegated rw - cgroup2 none rw";
        let limit = memory_limit("0::/parent/project/worker\n", mounts, |path| {
            match path.to_str() {
                Some("/sys/fs/cgroup delegated/memory.max") => Some(8 * GIB),
                Some("/sys/fs/cgroup delegated/project/memory.max") => Some(2 * GIB),
                Some("/sys/fs/cgroup delegated/project/worker/memory.max") => Some(3 * GIB),
                _ => None,
            }
        });
        assert_eq!(limit, Some(2 * GIB));
        assert_eq!(memory_limit("0::/\n", mounts, |_| Some(GIB)), Some(GIB));
        assert_eq!(memory_limit("0::/unrelated\n", mounts, |_| Some(GIB)), None);
        assert_eq!(
            memory_limit("0::/parent/../elsewhere\n", mounts, |_| Some(GIB)),
            None
        );
    }
}
