use napi_derive::napi;
use num_bigint::BigInt;

use crate::timeline::Time;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.;

#[napi(object)]
pub struct RenderClockTime {
    pub numerator: f64,
    pub denominator: f64,
}

fn natural(value: f64) -> Option<i64> {
    ((0. ..=MAX_SAFE_INTEGER).contains(&value) && value.fract() == 0.).then_some(value as i64)
}

impl RenderClockTime {
    fn checked(&self) -> Option<Time> {
        let denominator = natural(self.denominator)?;
        (denominator > 0).then_some(Time {
            numerator: natural(self.numerator)?,
            denominator,
        })
    }
}

#[napi(object)]
pub struct RenderMotion {
    pub timeline_start: RenderClockTime,
    pub timeline_end: RenderClockTime,
    pub source_in: RenderClockTime,
    pub source_out: RenderClockTime,
    pub speed: RenderClockTime,
}

impl RenderMotion {
    fn checked_range(&self) -> Option<(Time, Time)> {
        let start = self.timeline_start.checked()?;
        let end = self.timeline_end.checked()?;
        let source_in = self.source_in.checked()?;
        let source_out = self.source_out.checked()?;
        let speed = self.speed.checked()?;
        (start.compare(end).is_lt()
            && i128::from(end.numerator) <= 600 * i128::from(end.denominator)
            && source_in.compare(source_out).is_lt()
            && i128::from(speed.numerator) * 4 >= i128::from(speed.denominator)
            && i128::from(speed.numerator) <= i128::from(speed.denominator) * 4)
            .then_some((start, end))
    }
}

#[napi(object)]
pub struct RenderFade {
    pub duration: RenderClockTime,
    pub from: f64,
    pub to: f64,
}

#[napi(object)]
pub struct RenderAudioTiming {
    pub frame_count: f64,
    pub retiming: Option<RenderMotion>,
    pub fade_in: Option<RenderFade>,
    pub fade_out: Option<RenderFade>,
}

fn fade(
    fade: Option<RenderFade>,
    incoming: bool,
    duration: &(BigInt, BigInt),
) -> Option<(BigInt, BigInt)> {
    let Some(fade) = fade else {
        return Some((BigInt::ZERO, 1.into()));
    };
    let time = fade.duration.checked()?;
    let (outer, inner) = if incoming {
        (fade.from, fade.to)
    } else {
        (fade.to, fade.from)
    };
    if time.numerator == 0 || !(0. ..=1.).contains(&outer) || !(outer..=1.).contains(&inner) {
        return None;
    }
    let (num, den) = (BigInt::from(time.numerator), BigInt::from(time.denominator));
    // A fade that occupies just part of the clip meets its ordinary gain
    // at the inner edge. An authored full-length ramp may use another gain.
    (inner == 1. || &num * &duration.1 == &duration.0 * &den).then_some((num, den))
}

fn validate_audio(timing: RenderAudioTiming, rate: Time) -> Option<()> {
    let frame_count = natural(timing.frame_count)?;
    let range = match timing.retiming {
        Some(motion) => Some(motion.checked_range()?),
        None => None,
    };
    if timing.fade_in.is_none() && timing.fade_out.is_none() {
        return Some(());
    }
    let duration = if let Some((start, end)) = range {
        let (a, b) = (i128::from(start.denominator), i128::from(end.denominator));
        (
            (i128::from(end.numerator) * a - i128::from(start.numerator) * b).into(),
            (a * b).into(),
        )
    } else {
        (
            (i128::from(frame_count) * i128::from(rate.denominator)).into(),
            rate.numerator.into(),
        )
    };
    let (a, b) = fade(timing.fade_in, true, &duration)?;
    let (c, d) = fade(timing.fade_out, false, &duration)?;
    ((a * &d + c * &b) * duration.1 <= duration.0 * b * d).then_some(())
}

#[napi]
pub fn valid_render_clocks(
    picture: Vec<RenderMotion>,
    audio: Vec<RenderAudioTiming>,
    rate: RenderClockTime,
) -> bool {
    let Some(rate) = rate.checked().filter(|rate| rate.numerator > 0) else {
        return false;
    };
    picture
        .iter()
        .all(|motion| motion.checked_range().is_some())
        && audio
            .into_iter()
            .all(|timing| validate_audio(timing, rate).is_some())
}

#[napi(object)]
pub struct AudioGainTime {
    pub time: RenderClockTime,
}

#[napi(object)]
pub struct AudioWindowRequest {
    pub timeline_start_frame: f64,
    pub source_start_frame: f64,
    pub frame_count: f64,
    pub retiming: Option<RenderMotion>,
    pub fade_in: Option<RenderFade>,
    pub fade_out: Option<RenderFade>,
    pub gain_keys: Option<Vec<AudioGainTime>>,
}

#[napi(object)]
pub struct AudioSampleWindow {
    pub timeline_start: f64,
    pub timeline_end: f64,
    pub source_start: f64,
    pub source_end: f64,
    pub attack: f64,
    pub release: f64,
    pub gain_samples: Vec<f64>,
}

type SampleTime = (i128, i128);

fn time_parts(time: &RenderClockTime) -> Option<SampleTime> {
    let time = time.checked()?;
    Some((time.numerator.into(), time.denominator.into()))
}

fn safe_sample(sample: i128) -> Option<i64> {
    (sample.unsigned_abs() <= MAX_SAFE_INTEGER as u128).then_some(sample as i64)
}

fn sample_at(
    (mut numerator, mut denominator): SampleTime,
    offset: Option<(SampleTime, bool)>,
) -> Option<i64> {
    if let Some(((delta, scale), subtract)) = offset {
        let delta = delta.checked_mul(denominator)?;
        let shifted = numerator.checked_mul(scale)?;
        numerator = if subtract {
            shifted.checked_sub(delta)?
        } else {
            shifted.checked_add(delta)?
        };
        denominator = denominator.checked_mul(scale)?;
    }
    // Round the sum once on the absolute 48 kHz grid. Rounding the
    // requested duration separately would move some fades by one sample.
    let twice = numerator.checked_mul(96_000)?.checked_add(denominator)?;
    safe_sample(twice / (2 * denominator))
}

fn audio_window(request: AudioWindowRequest, rate: Time) -> Option<AudioSampleWindow> {
    let frame_time = |frame: i64| {
        (
            i128::from(frame) * i128::from(rate.denominator),
            rate.numerator.into(),
        )
    };
    let (start, end, source_start, source_end) = match request.retiming {
        Some(motion) => (
            time_parts(&motion.timeline_start)?,
            time_parts(&motion.timeline_end)?,
            sample_at(time_parts(&motion.source_in)?, None)?,
            Some(sample_at(time_parts(&motion.source_out)?, None)?),
        ),
        None => {
            let start = natural(request.timeline_start_frame)?;
            let frames = natural(request.frame_count)?;
            let source = natural(request.source_start_frame)?;
            (
                frame_time(start),
                frame_time(start + frames),
                sample_at(frame_time(source), None)?,
                None,
            )
        }
    };
    let timeline_start = sample_at(start, None)?;
    let timeline_end = sample_at(end, None)?;
    let source_end = source_end.unwrap_or(source_start + (timeline_end - timeline_start));
    let attack = match request.fade_in {
        Some(fade) => {
            sample_at(start, Some((time_parts(&fade.duration)?, false)))? - timeline_start
        }
        None => 0,
    };
    let release = match request.fade_out {
        Some(fade) => sample_at(end, Some((time_parts(&fade.duration)?, true)))?,
        None => timeline_end,
    } - timeline_start;
    let gain_samples = request
        .gain_keys
        .unwrap_or_default()
        .iter()
        .map(|key| {
            let sample = sample_at(start, Some((time_parts(&key.time)?, false)))? - timeline_start;
            Some(sample as f64)
        })
        .collect::<Option<Vec<_>>>()?;
    Some(AudioSampleWindow {
        timeline_start: timeline_start as f64,
        timeline_end: timeline_end as f64,
        source_start: source_start as f64,
        source_end: safe_sample(source_end.into())? as f64,
        attack: attack as f64,
        release: release as f64,
        gain_samples,
    })
}

#[napi]
pub fn plan_audio_sample_windows(
    clips: Vec<AudioWindowRequest>,
    rate: RenderClockTime,
) -> napi::Result<Vec<AudioSampleWindow>> {
    let invalid = || napi::Error::from_reason("Audio timing exceeds the exact 48 kHz sample grid.");
    let rate = rate
        .checked()
        .filter(|rate| rate.numerator > 0)
        .ok_or_else(invalid)?;
    clips
        .into_iter()
        .map(|request| audio_window(request, rate).ok_or_else(invalid))
        .collect()
}
