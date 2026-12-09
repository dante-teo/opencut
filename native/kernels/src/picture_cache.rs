use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;

use crate::{picture::FrameRange, timeline::Time};

#[napi(object)]
pub struct CachedRange {
    pub start_frame: i64,
    pub end_frame: i64,
    #[napi(ts_type = "'reused' | 'rendered'")]
    pub status: String,
}

#[napi]
pub struct PictureCacheExecution {
    rate: Time,
    admitted: usize,
    planned: Vec<FrameRange>,
    completed: Vec<Option<CompletedRange>>,
}

struct CompletedRange {
    path: String,
    reused: bool,
}

#[napi(object)]
pub struct PictureCachePlaylist {
    pub concat: String,
    pub ranges: Vec<CachedRange>,
}

// Match the existing six-decimal playlist representation, including its
// rule for exact half ties in the underlying binary floating point value.
fn duration_text(duration: f64) -> String {
    let bits = duration.to_bits();
    let exponent = ((bits >> 52) & 0x7ff) as i32 - 1023 - 52;
    let mantissa = u128::from((bits & ((1 << 52) - 1)) | (1 << 52));
    let scaled = mantissa * 1_000_000;
    let microseconds = if exponent >= 0 {
        scaled.checked_shl(exponent as u32).unwrap_or(0)
    } else {
        let shift = (-exponent) as u32;
        if shift >= 128 {
            0
        } else {
            (scaled + (1_u128 << (shift - 1))) >> shift
        }
    };
    format!(
        "{}.{:06}",
        microseconds / 1_000_000,
        microseconds % 1_000_000
    )
}

#[napi]
impl PictureCacheExecution {
    #[napi(constructor)]
    pub fn new(planned: Vec<FrameRange>, rate: Time) -> Self {
        Self {
            rate,
            admitted: 0,
            completed: (0..planned.len()).map(|_| None).collect(),
            planned,
        }
    }

    #[napi]
    pub fn next_range(&mut self) -> Option<u32> {
        if self.admitted == self.planned.len() {
            return None;
        }
        let index = self.admitted;
        self.admitted += 1;
        Some(index as u32)
    }

    #[napi]
    pub fn complete(&mut self, index: u32, path: String, reused: bool) -> Result<()> {
        let index = index as usize;
        if index >= self.admitted || self.completed[index].is_some() {
            return Err(Error::new(
                Status::InvalidArg,
                "Picture cache range was not pending.",
            ));
        }
        if path.contains(['\r', '\n']) {
            return Err(Error::new(
                Status::InvalidArg,
                "Picture cache paths cannot contain line breaks.",
            ));
        }
        self.completed[index] = Some(CompletedRange { path, reused });
        Ok(())
    }

    #[napi]
    pub fn finish(&self) -> Result<PictureCachePlaylist> {
        let mut concat = String::new();
        let mut ranges = Vec::with_capacity(self.planned.len());
        for (range, completed) in self.planned.iter().zip(&self.completed) {
            let Some(completed) = completed else {
                return Err(Error::new(
                    Status::InvalidArg,
                    "Picture cache still has pending ranges.",
                ));
            };
            let count = range.end_frame - range.start_frame;
            let duration = count as f64 * self.rate.denominator as f64 / self.rate.numerator as f64;
            let path = completed.path.replace('\'', "'\\''");
            let duration = duration_text(duration);
            concat.push_str(&format!("file '{path}'\nduration {duration}\n"));
            ranges.push(CachedRange {
                start_frame: range.start_frame,
                end_frame: range.end_frame,
                status: if completed.reused {
                    "reused"
                } else {
                    "rendered"
                }
                .into(),
            });
        }
        Ok(PictureCachePlaylist { concat, ranges })
    }
}
