use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;

use crate::{picture::FrameRange, timeline::Time};

#[napi(object)]
pub struct CachedRange {
    pub start_frame: i64,
    pub end_frame: i64,
    pub status: String,
}

#[napi]
pub struct PictureCacheExecution {
    rate: Time,
    current: usize,
    planned: Vec<FrameRange>,
    playlist: String,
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
            current: 0,
            planned,
            playlist: String::new(),
        }
    }

    #[napi]
    pub fn commit(&mut self, path: String, reused: bool) -> Result<CachedRange> {
        if path.contains(['\r', '\n']) {
            return Err(Error::new(
                Status::InvalidArg,
                "Picture cache paths cannot contain line breaks.",
            ));
        }
        let Some(range) = self.planned.get(self.current) else {
            return Err(Error::new(
                Status::InvalidArg,
                "Picture cache has no pending range.",
            ));
        };
        let count = range.end_frame - range.start_frame;
        let duration = count as f64 * self.rate.denominator as f64 / self.rate.numerator as f64;
        let path = path.replace('\'', "'\\''");
        let duration = duration_text(duration);
        self.playlist
            .push_str(&format!("file '{path}'\nduration {duration}\n"));
        self.current += 1;
        Ok(CachedRange {
            start_frame: range.start_frame,
            end_frame: range.end_frame,
            status: if reused { "reused" } else { "rendered" }.into(),
        })
    }

    #[napi]
    pub fn finish(&mut self) -> Result<String> {
        if self.current != self.planned.len() {
            return Err(Error::new(
                Status::InvalidArg,
                "Picture cache still has pending ranges.",
            ));
        }
        Ok(std::mem::take(&mut self.playlist))
    }
}
