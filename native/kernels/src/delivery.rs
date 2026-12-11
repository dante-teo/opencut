use napi_derive::napi;

const MAX_CANVAS_PIXELS: u64 = 3840 * 2160;
const MAX_DELIVERY_PIXELS: u64 = 2880 * 3840;

#[napi(object)]
pub struct FrameRate {
    pub numerator: f64,
    pub denominator: f64,
}

#[napi(object)]
pub struct Canvas {
    pub width: f64,
    pub height: f64,
    pub frame_count: f64,
    pub frame_rate: FrameRate,
}

#[napi(object)]
pub struct DeliveryDimensions {
    pub width: f64,
    pub height: f64,
}

#[napi(object)]
pub struct DeliveryRange {
    pub start_frame: f64,
    pub end_frame: f64,
}

#[napi(object)]
pub struct DeliveryOptions {
    pub canvas: Canvas,
    pub resolution: String,
    pub codec: String,
    pub single_frame: bool,
    pub output_size: Option<DeliveryDimensions>,
    pub max_dimension: Option<f64>,
    pub range: Option<DeliveryRange>,
    pub output_frame_rate: Option<FrameRate>,
    pub preview_frame_rate_limit: Option<FrameRate>,
    pub keyframe_interval: Option<f64>,
    pub video_bitrate_kbps: Option<f64>,
    pub audio_bitrate_kbps: f64,
    pub audio_sample_rate: f64,
    pub audio_channels: f64,
}

#[napi(object)]
pub struct DeliveryGeometry {
    pub output_width: u32,
    pub output_height: u32,
    pub start_frame: u32,
    pub end_frame: u32,
    pub output_frame_count: u32,
    pub output_frame_rate: FrameRate,
    pub duration_seconds: f64,
}

fn integer(value: f64, min: u64, max: u64) -> Option<u64> {
    (value >= min as f64 && value <= max as f64 && value.fract() == 0.0).then_some(value as u64)
}

fn dimensions(width: f64, height: f64, max_pixels: u64) -> Option<(u64, u64)> {
    let width = integer(width, 2, 3840)?;
    let height = integer(height, 2, 3840)?;
    (width % 2 == 0 && height % 2 == 0 && width * height <= max_pixels).then_some((width, height))
}

fn rate(rate: &FrameRate) -> Option<(u64, u64)> {
    let n = integer(rate.numerator, 1, i32::MAX as u64)?;
    let d = integer(rate.denominator, 1, i32::MAX as u64)?;
    (n >= d && n <= 120 * d).then_some((n, d))
}

struct Composition {
    width: u64,
    height: u64,
    frames: u64,
    rate: (u64, u64),
}

fn composition(canvas: &Canvas) -> Option<Composition> {
    let (width, height) = dimensions(canvas.width, canvas.height, MAX_CANVAS_PIXELS)?;
    let (n, d) = rate(&canvas.frame_rate)?;
    let frames = integer(canvas.frame_count, 1, 600 * 120)?;
    (frames * d <= 600 * n).then_some(Composition {
        width,
        height,
        frames,
        rate: (n, d),
    })
}

#[napi]
pub fn valid_render_canvas(canvas: Canvas) -> bool {
    composition(&canvas).is_some()
}

#[napi]
pub fn plan_delivery_geometry(options: DeliveryOptions) -> napi::Result<DeliveryGeometry> {
    delivery_geometry(options).map_err(napi::Error::from_reason)
}

fn delivery_geometry(options: DeliveryOptions) -> Result<DeliveryGeometry, &'static str> {
    let Some(Composition {
        width,
        height,
        frames,
        rate: (n, d),
    }) = composition(&options.canvas)
    else {
        return Err("Invalid composition canvas or frame rate.");
    };
    let custom_size = options.output_size.as_ref().map(|size| {
        dimensions(size.width, size.height, MAX_DELIVERY_PIXELS)
            .filter(|_| options.max_dimension.is_none() && options.resolution == "project")
            .ok_or("Custom dimensions must be even, 2–3840 per side, within 2880×3840 total pixels, and use project resolution mode.")
    }).transpose()?;
    if options
        .keyframe_interval
        .is_some_and(|value| integer(value, 1, 10_000).is_none())
    {
        return Err("Keyframe interval must be 1–10000 frames.");
    }
    if options
        .video_bitrate_kbps
        .is_some_and(|value| integer(value, 100, 100_000).is_none())
    {
        return Err("Video bitrate must be 100–100000 kb/s.");
    }
    if integer(options.audio_bitrate_kbps, 32, 320).is_none()
        || ![44_100.0, 48_000.0].contains(&options.audio_sample_rate)
        || ![1.0, 2.0].contains(&options.audio_channels)
    {
        return Err("AAC requires 32–320 kb/s, 44.1 or 48 kHz, and mono or stereo.");
    }
    let (output_width, output_height) = if let Some(size) = custom_size {
        size
    } else {
        let (scale_n, scale_d) = if let Some(max) = options.max_dimension {
            let size = integer(max, 64, 1920)
                .ok_or("Preview size must be an integer between 64 and 1920.")?;
            let longest = width.max(height);
            (size.min(longest), longest)
        } else {
            match options.resolution.as_str() {
                "project" => (1, 1),
                "720p" | "1080p" => {
                    let (long, short) = if options.resolution == "720p" {
                        (1280, 720)
                    } else {
                        (1920, 1080)
                    };
                    let (max_width, max_height) = if width < height {
                        (short, long)
                    } else {
                        (long, short)
                    };
                    if max_width * height <= max_height * width {
                        (max_width, width)
                    } else {
                        (max_height, height)
                    }
                }
                _ => return Err("Unknown render codec, quality or resolution preset."),
            }
        };
        // Round down to even dimensions without moving through floating point.
        let scaled = |side: u64| ((side * scale_n) / (2 * scale_d) * 2).max(2);
        (scaled(width), scaled(height))
    };
    let invalid_range = "Preview range must satisfy 0 <= start < end <= timeline frame count; range and outputFrameRate cannot be combined.";
    let (start, end) = if let Some(range) = options.range {
        let start = integer(range.start_frame, 0, frames).ok_or(invalid_range)?;
        let end = integer(range.end_frame, 0, frames).ok_or(invalid_range)?;
        if end <= start || options.output_frame_rate.is_some() {
            return Err(invalid_range);
        }
        (start, end)
    } else {
        (0, frames)
    };
    if options.single_frame && end - start != 1 {
        return Err("PNG rendering requires exactly one project frame.");
    }
    if options.codec == "hevc" && (output_width < 16 || output_height < 16) {
        return Err("HEVC requires output dimensions of at least 16 × 16 pixels.");
    }
    let (out_n, out_d) = match (
        &options.output_frame_rate,
        &options.preview_frame_rate_limit,
    ) {
        (None, None) => (n, d),
        (Some(requested), None) => {
            rate(requested).ok_or("Output frame rate must be between 1 and 120 fps.")?
        }
        (None, Some(limit)) if !options.single_frame => playback_rate((n, d), end - start, limit)?,
        _ => return Err("Set a preview frame rate limit for playback only."),
    };

    let ticks = u128::from(end - start) * u128::from(d) * u128::from(out_n);
    let divisor = u128::from(n) * u128::from(out_d);
    let output_frame_count = ticks.div_ceil(divisor) as u32;
    Ok(DeliveryGeometry {
        output_width: output_width as u32,
        output_height: output_height as u32,
        start_frame: start as u32,
        end_frame: end as u32,
        output_frame_count,
        output_frame_rate: FrameRate {
            numerator: out_n as f64,
            denominator: out_d as f64,
        },
        duration_seconds: f64::from(output_frame_count) * out_d as f64 / out_n as f64,
    })
}

fn playback_rate(
    (n, d): (u64, u64),
    project_frames: u64,
    limit: &FrameRate,
) -> Result<(u64, u64), &'static str> {
    let (limit_n, limit_d) =
        rate(limit).ok_or("Preview frame rate must be between 1 and 120 fps.")?;
    if n * limit_d <= limit_n * d {
        return Ok((n, d));
    }

    // Fit whole output frames into the exact authored window duration so audio
    // and the next window still meet on the project clock.
    let duration_ticks = project_frames * d;
    let count = (u128::from(duration_ticks) * u128::from(limit_n)
        / (u128::from(n) * u128::from(limit_d)))
    .max(1) as u64;
    let divisor = num_integer::gcd(count * n, duration_ticks);
    let (numerator, denominator) = (count * n / divisor, duration_ticks / divisor);
    // FFmpeg's time bases use signed 32-bit components.
    if numerator <= i32::MAX as u64 && denominator <= i32::MAX as u64 {
        return Ok((numerator, denominator));
    }

    // Round down so the cap still holds. At the supported timeline lengths
    // this clock changes the window duration by less than an audio millisecond.
    let scale = 10_000_000;
    let scaled = (u128::from(count * n) * u128::from(scale) / u128::from(duration_ticks)) as u64;
    let divisor = num_integer::gcd(scaled, scale);
    Ok((scaled / divisor, scale / divisor))
}
