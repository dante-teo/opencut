use napi::bindgen_prelude::{Buffer, Error, Result, Status};
use napi_derive::napi;

#[napi(object)]
pub struct Regions {
    pub expected: Vec<f64>,
    pub actual: Vec<f64>,
}

#[napi(object)]
pub struct LumaComparison {
    pub error: f64,
    pub expected_mean: f64,
    pub actual_mean: f64,
    pub regions: Regions,
}

fn luma(rgb: &[u8]) -> f64 {
    f64::from(rgb[0]) * 0.2126 + f64::from(rgb[1]) * 0.7152 + f64::from(rgb[2]) * 0.0722
}

#[napi]
pub fn compare_luma(
    expected: Buffer,
    actual: Buffer,
    width: u32,
    height: u32,
) -> Result<LumaComparison> {
    let (width, height) = (width as usize, height as usize);
    let pixels = width.checked_mul(height).filter(|&pixels| pixels > 0);
    let bytes = pixels.and_then(|pixels| pixels.checked_mul(3));
    if bytes != Some(expected.len()) || expected.len() != actual.len() {
        return Err(Error::new(
            Status::InvalidArg,
            "Luma comparison needs two complete RGB frames.",
        ));
    }
    let (columns, rows) = (width.min(8), height.min(8));
    let (mut left, mut right, mut counts) = ([0.; 64], [0.; 64], [0; 64]);
    let (mut error, mut expected_total, mut actual_total) = (0., 0., 0.);
    let stride = width * 3;
    for (y, (expected_row, actual_row)) in expected
        .chunks_exact(stride)
        .zip(actual.chunks_exact(stride))
        .enumerate()
    {
        let row = y * rows / height * columns;
        for (x, (expected, actual)) in expected_row
            .chunks_exact(3)
            .zip(actual_row.chunks_exact(3))
            .enumerate()
        {
            let (expected, actual) = (luma(expected), luma(actual));
            let region = row + x * columns / width;
            left[region] += expected;
            right[region] += actual;
            counts[region] += 1;
            error += (expected - actual).abs();
            expected_total += expected;
            actual_total += actual;
        }
    }
    let mean = |values: &[f64]| {
        values[..columns * rows]
            .iter()
            .zip(counts)
            .map(|(value, count)| value / f64::from(count))
            .collect()
    };
    let pixels = (width * height) as f64;
    Ok(LumaComparison {
        error: error / pixels,
        expected_mean: expected_total / pixels,
        actual_mean: actual_total / pixels,
        regions: Regions {
            expected: mean(&left),
            actual: mean(&right),
        },
    })
}
