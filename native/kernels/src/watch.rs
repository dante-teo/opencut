use std::path::PathBuf;

use napi::{
    JsFunction, JsUnknown,
    threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use opencut_source_watch::FileWatch;

#[napi]
pub struct SourceFileWatch {
    watch: FileWatch,
}

#[napi]
impl SourceFileWatch {
    #[napi(constructor)]
    pub fn new(
        path: String,
        #[napi(ts_arg_type = "() => void")] changed: JsFunction,
        observed: Option<String>,
    ) -> napi::Result<Self> {
        let notify: ThreadsafeFunction<(), ErrorStrategy::Fatal> =
            changed.create_threadsafe_function(1, |_| Ok(Vec::<JsUnknown>::new()))?;
        let watch = FileWatch::new([(PathBuf::from(path), observed)].into(), move || {
            // Changes accumulate in the watcher while a notification is queued.
            notify.call((), ThreadsafeFunctionCallMode::NonBlocking);
        })?;
        Ok(Self { watch })
    }

    #[napi]
    pub fn record(&self, path: String, observed: Option<String>) {
        self.watch.record(PathBuf::from(path), observed);
    }

    #[napi]
    pub fn retain(&self, paths: Vec<String>) {
        self.watch
            .retain(paths.into_iter().map(PathBuf::from).collect());
    }

    #[napi]
    pub fn take_changes(&self) -> Vec<String> {
        self.watch
            .take_changes()
            .into_iter()
            .filter_map(|path| path.into_os_string().into_string().ok())
            .collect()
    }

    #[napi]
    pub fn close(&mut self) {
        self.watch.close();
    }
}
