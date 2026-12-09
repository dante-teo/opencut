use napi::bindgen_prelude::{Error, Float32Array, Result, Status};
use napi_derive::napi;
use realfft::RealFftPlanner;

#[napi(object)]
pub struct AudioMatch {
    pub start: Option<u32>,
    pub correlation: Option<f64>,
    pub reference_rms: f64,
    pub max_candidate_rms: f64,
}

fn energy(sum: f64, squares: f64, length: f64) -> f64 {
    (squares - sum * sum / length).max(0.)
}

fn sum_and_squares(samples: &[f32]) -> (f64, f64) {
    samples.iter().fold((0., 0.), |(sum, squares), &sample| {
        let sample = f64::from(sample);
        (sum + sample, squares + sample * sample)
    })
}

/// Cross-correlate every whole-sample alignment. Use fixed-size reference
/// blocks so the FFT working set depends on the search width, not the passage.
fn cross_products(reference: &[f32], delivered: &[f32], shifts: usize) -> Vec<f64> {
    let block = 16_384.min(reference.len());
    let size = (block + shifts - 1).next_power_of_two().max(2);
    let mut planner = RealFftPlanner::<f64>::new();
    let forward = planner.plan_fft_forward(size);
    let inverse = planner.plan_fft_inverse(size);
    let mut samples = forward.make_input_vec();
    let mut reference_bins = forward.make_output_vec();
    let mut delivery_bins = forward.make_output_vec();
    let mut scratch = forward.make_scratch_vec();
    scratch.resize(
        scratch.len().max(inverse.get_scratch_len()),
        Default::default(),
    );
    let mut products = vec![0.; shifts];
    for (chunk, reference) in reference.chunks(block).enumerate() {
        let start = chunk * block;
        let window = &delivered[start..start + reference.len() + shifts - 1];
        samples.fill(0.);
        for (output, &input) in samples.iter_mut().zip(reference) {
            *output = f64::from(input);
        }
        forward
            .process_with_scratch(&mut samples, &mut reference_bins, &mut scratch)
            .expect("fixed-size FFT buffers");
        samples.fill(0.);
        for (output, &input) in samples.iter_mut().zip(window) {
            *output = f64::from(input);
        }
        forward
            .process_with_scratch(&mut samples, &mut delivery_bins, &mut scratch)
            .expect("fixed-size FFT buffers");
        for (actual, expected) in delivery_bins.iter_mut().zip(&reference_bins) {
            *actual *= expected.conj();
        }
        inverse
            .process_with_scratch(&mut delivery_bins, &mut samples, &mut scratch)
            .expect("fixed-size inverse FFT buffers");
        for (sum, &product) in products.iter_mut().zip(&samples) {
            *sum += product / size as f64;
        }
    }
    products
}

#[napi]
pub fn match_audio_samples(
    reference: Float32Array,
    delivered: Float32Array,
    expected_start: u32,
) -> Result<AudioMatch> {
    let (reference, delivered): (&[f32], &[f32]) = (reference.as_ref(), delivered.as_ref());
    let shifts = delivered.len().saturating_sub(reference.len()) + 1;
    let expected_start = expected_start as usize;
    if reference.is_empty()
        || delivered.len() < reference.len()
        || expected_start >= shifts
        || shifts > 262_145
        || reference.iter().chain(delivered).any(|x| !x.is_finite())
    {
        return Err(Error::new(
            Status::InvalidArg,
            "Invalid audio comparison window.",
        ));
    }
    let length = reference.len() as f64;
    let (reference_sum, reference_squares) = sum_and_squares(reference);
    let reference_energy = energy(reference_sum, reference_squares, length);
    let reference_rms = (reference_energy / length).sqrt();
    let mut result = AudioMatch {
        start: None,
        correlation: None,
        reference_rms,
        max_candidate_rms: 0.,
    };
    // Nearly silent audio cannot establish a waveform match.
    const MIN_RMS: f64 = 0.001;
    if reference_rms < MIN_RMS {
        return Ok(result);
    }

    let (mut sum, mut squares) = sum_and_squares(&delivered[..reference.len()]);
    for (start, dot) in cross_products(reference, delivered, shifts)
        .into_iter()
        .enumerate()
    {
        let candidate_energy = energy(sum, squares, length);
        let rms = (candidate_energy / length).sqrt();
        result.max_candidate_rms = result.max_candidate_rms.max(rms);
        if rms >= MIN_RMS {
            let score = ((dot - reference_sum * sum / length)
                / (reference_energy * candidate_energy).sqrt())
            .clamp(-1., 1.);
            let previous = result.start.unwrap_or_default() as usize;
            if result.correlation.is_none_or(|best| {
                score > best + 1e-7
                    || ((score - best).abs() <= 1e-7
                        && start.abs_diff(expected_start) < previous.abs_diff(expected_start))
            }) {
                result.start = Some(start as u32);
                result.correlation = Some(score);
            }
        }
        if let Some(&after) = delivered.get(start + reference.len()) {
            let before = f64::from(delivered[start]);
            let after = f64::from(after);
            sum += after - before;
            squares += after * after - before * before;
        }
    }
    // Normalize roundoff from the FFT and energy sums so an exact match
    // can meet the supported correlation threshold of 1.
    if result.correlation.is_some_and(|score| score >= 1. - 1e-12) {
        result.correlation = Some(1.);
    }
    Ok(result)
}
