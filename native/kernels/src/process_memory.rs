#![cfg(target_os = "linux")]

use napi::{Env, Task, bindgen_prelude::AsyncTask};
use napi_derive::napi;

pub struct MemorySample {
    pids: Vec<u32>,
    groups: Vec<u32>,
}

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

#[napi]
pub fn sample_process_memory(pids: Vec<u32>, groups: Vec<u32>) -> AsyncTask<MemorySample> {
    AsyncTask::new(MemorySample { pids, groups })
}
