use napi::{Env, Task, bindgen_prelude::AsyncTask};
use napi_derive::napi;
use serde_json::Value;
use std::{
    collections::BTreeSet,
    fs::{File, canonicalize, read_dir},
    io::Read,
    path::Path,
};

const MAX_REPORT_BYTES: u64 = 32 * 1024 * 1024;

#[napi(object)]
pub struct DeliveryReportCandidates {
    pub examined: u32,
    pub matches: Vec<String>,
}

pub struct FindDeliveryReports {
    directories: Vec<String>,
    bytes: u64,
    sha256: String,
}

impl FindDeliveryReports {
    fn matches(&self, path: &Path) -> Option<()> {
        let file = File::open(path).ok()?;
        if file.metadata().ok()?.len() > MAX_REPORT_BYTES {
            return None;
        }
        let report: Value = serde_json::from_reader(file.take(MAX_REPORT_BYTES + 1)).ok()?;
        let fingerprint = report.get("outputFingerprint")?;
        (fingerprint.get("bytes")?.as_u64()? == self.bytes
            && fingerprint.get("sha256")?.as_str()? == self.sha256)
            .then_some(())
    }
}

impl Task for FindDeliveryReports {
    type Output = DeliveryReportCandidates;
    type JsValue = DeliveryReportCandidates;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        let mut examined = 0u32;
        let mut matches = BTreeSet::new();
        let mut visited = BTreeSet::new();
        for directory in &self.directories {
            let Ok(directory) = canonicalize(directory) else {
                continue;
            };
            if !visited.insert(directory.clone()) {
                continue;
            }
            let Ok(entries) = read_dir(directory) else {
                continue;
            };
            for entry in entries.flatten() {
                if !entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".render.json")
                    || !entry.file_type().is_ok_and(|kind| kind.is_file())
                {
                    continue;
                }
                examined = examined.saturating_add(1);
                let path = entry.path();
                if self.matches(&path).is_some() {
                    if let Ok(path) = path.into_os_string().into_string() {
                        matches.insert(path);
                    }
                }
            }
        }
        Ok(DeliveryReportCandidates {
            examined,
            matches: matches.into_iter().collect(),
        })
    }

    fn resolve(&mut self, _: Env, result: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(result)
    }
}

#[napi(ts_return_type = "Promise<DeliveryReportCandidates>")]
pub fn find_delivery_reports(
    directories: Vec<String>,
    bytes: f64,
    sha256: String,
) -> AsyncTask<FindDeliveryReports> {
    AsyncTask::new(FindDeliveryReports {
        directories,
        bytes: bytes as u64,
        sha256,
    })
}
