#[cfg(any(target_os = "linux", target_os = "macos"))]
use napi::{Env, Task, bindgen_prelude::AsyncTask};
use napi_derive::napi;

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub struct MemorySample {
    pids: Vec<u32>,
    groups: Vec<u32>,
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
impl Task for MemorySample {
    type Output = u64;
    type JsValue = f64;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        opencut_process_memory::resident_total(
            std::mem::take(&mut self.pids),
            std::mem::take(&mut self.groups),
        )
        .map_err(napi::Error::from)
    }

    fn resolve(&mut self, _: Env, output: u64) -> napi::Result<Self::JsValue> {
        if output > (1u64 << 53) - 1 {
            return Err(napi::Error::from_reason("Invalid RSS total."));
        }
        Ok(output as f64)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[napi(
    ts_args_type = "pids: readonly number[], groups: readonly number[]",
    ts_return_type = "Promise<number>"
)]
pub fn sample_process_memory(pids: Vec<u32>, groups: Vec<u32>) -> AsyncTask<MemorySample> {
    AsyncTask::new(MemorySample { pids, groups })
}

#[napi(object)]
pub struct HostRenderResources {
    pub installed_bytes: f64,
    pub parallelism: u32,
    pub native_budget_bytes: f64,
    pub recipe_workers: u32,
    pub batch_workers: u32,
}

#[napi]
pub fn host_render_resources(
    installed_bytes: f64,
    parallelism: u32,
    apple_silicon: bool,
) -> napi::Result<HostRenderResources> {
    if !((1. ..=9_007_199_254_740_991.).contains(&installed_bytes) && installed_bytes.fract() == 0.)
    {
        return Err(napi::Error::from_reason("Invalid host memory size."));
    }
    let budget = opencut_process_memory::host_render_resources(
        installed_bytes as u64,
        parallelism,
        apple_silicon,
    );
    Ok(HostRenderResources {
        installed_bytes,
        parallelism: budget.parallelism,
        native_budget_bytes: budget.native_budget_bytes as f64,
        recipe_workers: budget.recipe_workers,
        batch_workers: budget.batch_workers,
    })
}
