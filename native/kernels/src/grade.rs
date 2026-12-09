use napi::bindgen_prelude::{Buffer, Error, Result, Status};
use napi_derive::napi;

#[napi(ts_return_type = "'hdr' | 'wide-gamut' | null")]
pub fn picture_color_issue(
    has_hdr_metadata: bool,
    transfer: Option<String>,
    primaries: Option<String>,
    matrix: Option<String>,
) -> Option<String> {
    if has_hdr_metadata
        || matches!(transfer.as_deref(), Some("smpte2084" | "arib-std-b67"))
        || matrix.as_deref() == Some("ictcp")
    {
        return Some("hdr".into());
    }
    if matches!(
        primaries.as_deref(),
        Some("bt2020" | "smpte431" | "smpte432")
    ) || matches!(matrix.as_deref(), Some("bt2020c" | "bt2020nc"))
    {
        return Some("wide-gamut".into());
    }
    None
}

#[napi(object)]
pub struct CurvePoint {
    pub input: f64,
    pub output: f64,
}

#[napi(object)]
pub struct ColorGrade {
    pub exposure: f64,
    pub temperature: f64,
    pub tint: f64,
    pub contrast: f64,
    pub saturation: f64,
    pub curve: Vec<CurvePoint>,
}

#[napi]
pub fn grade_rgba(mut pixels: Buffer, grade: ColorGrade) -> Result<()> {
    if pixels.len() % 4 != 0 {
        return Err(Error::new(
            Status::InvalidArg,
            "Expected complete RGBA pixels.",
        ));
    }
    grade_pixels(&mut pixels, grade);
    Ok(())
}

fn grade_pixels(pixels: &mut [u8], grade: ColorGrade) {
    let mut curve = grade.curve;
    curve.insert(
        0,
        CurvePoint {
            input: 0.,
            output: 0.,
        },
    );
    curve.push(CurvePoint {
        input: 1.,
        output: 1.,
    });
    let mut lut = [0; 1024];
    let mut stop = 1;
    for (i, sample) in lut.iter_mut().enumerate() {
        let value = i as f64 / 1023.;
        while value > curve[stop].input {
            stop += 1;
        }
        let (before, after) = (&curve[stop - 1], &curve[stop]);
        let t = (value - before.input) / (after.input - before.input);
        // Uint8ClampedArray rounds a half to the nearest even byte.
        *sample =
            ((before.output + (after.output - before.output) * t) * 255.).round_ties_even() as u8;
    }
    let red = 2_f64.powf(grade.exposure + grade.temperature * 0.5);
    let green = 2_f64.powf(grade.exposure - grade.tint * 0.5);
    let blue = 2_f64.powf(grade.exposure - grade.temperature * 0.5);
    let adjust = |value, luma| {
        let saturated = luma + (value - luma) * grade.saturation;
        let contrasted: f64 = (saturated - 0.5) * grade.contrast + 0.5;
        // JavaScript Math.round rounds a positive half upward.
        lut[(contrasted.clamp(0., 1.) * 1023.).round() as usize]
    };
    for pixel in pixels.chunks_exact_mut(4) {
        if pixel[3] == 0 {
            continue;
        }
        let r = f64::from(pixel[0]) * red / 255.;
        let g = f64::from(pixel[1]) * green / 255.;
        let b = f64::from(pixel[2]) * blue / 255.;
        let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        pixel[0] = adjust(r, luma);
        pixel[1] = adjust(g, luma);
        pixel[2] = adjust(b, luma);
    }
}
