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
