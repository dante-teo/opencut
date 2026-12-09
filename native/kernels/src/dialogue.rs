use napi::{Env, JsFunction, Result};
use napi_derive::napi;

#[derive(Clone, Copy)]
#[napi(object)]
pub struct DialogueWindow {
    pub from: f64,
    pub to: f64,
    pub level: f64,
    pub tone: f64,
}

#[derive(Clone, Copy)]
#[napi(object)]
pub struct Interval {
    pub from: f64,
    pub to: f64,
}

#[napi(object)]
pub struct Activity {
    pub phrases: Vec<Interval>,
    pub level: f64,
    pub tone: f64,
}

#[napi(object)]
pub struct Point {
    pub sample: f64,
    pub db: f64,
}

fn percentile(mut values: Vec<f64>, rank: f64, fallback: f64) -> f64 {
    if values.is_empty() {
        return fallback;
    }
    let index = (values.len().saturating_sub(1) as f64 * rank) as usize;
    *values.select_nth_unstable_by(index, f64::total_cmp).1
}

fn gain(env: Env, gain_at: &JsFunction, sample: f64) -> Result<f64> {
    gain_at
        .call(None, &[env.create_double(sample)?])?
        .coerce_to_number()?
        .get_double()
}

#[napi]
pub fn detect_dialogue(
    env: Env,
    windows: Vec<DialogueWindow>,
    pre: f64,
    length: f64,
    #[napi(ts_arg_type = "(sample: number) => number")] gain_at: JsFunction,
) -> Result<Activity> {
    let mut audible = Vec::new();
    let mut windows_in_range = 0;
    for window in windows
        .into_iter()
        .filter(|window| window.to > pre && window.from < pre + length)
    {
        windows_in_range += 1;
        let from = (window.from - pre).max(0.);
        let to = (window.to - pre).min(length);
        let multiplier = gain(env, &gain_at, (from + to) / 2.)?;
        if multiplier > 0.015 {
            audible.push(DialogueWindow {
                from,
                to,
                level: window.level + 20. * multiplier.log10(),
                ..window
            });
        }
    }
    let levels: Vec<_> = audible.iter().map(|window| window.level).collect();
    let upper = percentile(levels.clone(), 0.85, -90.);
    let floor = percentile(levels, 0.15, -90.);
    let stationary = windows_in_range >= 12 && upper - floor < 2.5 && upper < -27.;
    let floor_threshold = if stationary {
        floor + 7.
    } else {
        (floor + 7.).min(upper - 3.)
    };
    let threshold = (-64_f64).max(upper - 27.).max(floor_threshold);
    audible.retain(|window| window.level >= threshold);

    let mut phrases = Vec::new();
    let mut levels = Vec::new();
    let mut tones = Vec::new();
    for phrase in audible.chunk_by(|left, right| right.from - left.to <= 9600.) {
        let from = phrase[0].from;
        let to = phrase[phrase.len() - 1].to;
        // Drop isolated quiet impacts and retain strong single-window utterances.
        if to - from >= 7200. || phrase[0].level >= (-42_f64).max(upper - 5.) {
            phrases.push(Interval { from, to });
            levels.extend(phrase.iter().map(|window| window.level));
            tones.extend(phrase.iter().map(|window| window.tone));
        }
    }
    Ok(Activity {
        phrases,
        level: percentile(levels, 0.65, f64::NEG_INFINITY),
        tone: percentile(tones, 0.5, 0.),
    })
}

fn point(keys: &mut Vec<Point>, sample: f64, db: f64) {
    let db = if db == 0. { 0. } else { db };
    if let Some(previous) = keys.last_mut().filter(|previous| previous.sample == sample) {
        previous.db = db;
    } else {
        keys.push(Point { sample, db });
    }
}

fn js_round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor < 0.5 {
        floor
    } else {
        floor + 1.
    }
}

#[napi(object)]
pub struct DialogueCurveSettings {
    pub target: f64,
    pub intensity: f64,
    pub pre: f64,
    pub length: f64,
}

#[napi]
pub fn dialogue_curve(
    env: Env,
    windows: Vec<DialogueWindow>,
    activity: Activity,
    settings: DialogueCurveSettings,
    #[napi(ts_arg_type = "(sample: number) => number")] gain_at: JsFunction,
) -> Result<Vec<Point>> {
    let DialogueCurveSettings {
        target,
        intensity,
        pre,
        length,
    } = settings;
    if !activity.level.is_finite() || intensity == 0. {
        return Ok(vec![]);
    }
    let mut keys = Vec::new();
    let clip_gain = (target - activity.level).clamp(-15., 15.) * intensity;
    let mut first = 0;
    for Interval { from, to } in activity.phrases {
        while windows
            .get(first)
            .is_some_and(|window| window.to - pre <= from)
        {
            first += 1;
        }
        let mut levels = Vec::new();
        for window in windows[first..]
            .iter()
            .take_while(|window| window.from - pre < to)
        {
            let sample = ((window.from + window.to) / 2. - pre).max(from).min(to);
            levels.push(window.level + 20. * gain(env, &gain_at, sample)?.log10());
        }
        let difference = activity.level - percentile(levels, 0.65, activity.level);
        // Preserve the contrast between quiet and loud phrases.
        let correction = if difference.abs() <= 9. {
            (difference * 0.45).clamp(-3., 3.)
        } else {
            0.
        };
        let value = js_round((clip_gain + correction * intensity) * 100.) / 100.;
        if value == 0. || value.is_nan() {
            continue;
        }
        let attack = keys
            .last()
            .map_or(0., |key: &Point| key.sample)
            .max(from - 2400.);
        let release = length.min(to + 3600.);
        if attack < from {
            point(&mut keys, attack, 0.);
        }
        point(&mut keys, from, value);
        point(&mut keys, to, value);
        if release > to {
            point(&mut keys, release, 0.);
        }
    }
    Ok(keys)
}

#[napi(object)]
pub struct Ducking {
    pub depth_db: f64,
    pub attack_ms: f64,
    pub hold_ms: f64,
    pub release_ms: f64,
}

#[napi]
pub fn music_curve(mut activity: Vec<Interval>, settings: Ducking, length: f64) -> Vec<Point> {
    let Ducking {
        depth_db,
        attack_ms,
        hold_ms,
        release_ms,
    } = settings;
    if depth_db == 0. {
        return vec![];
    }
    let [attack, hold, release] = [attack_ms, hold_ms, release_ms].map(|ms| js_round(ms * 48.));
    activity.sort_by(|a, b| a.from.total_cmp(&b.from).then(a.to.total_cmp(&b.to)));
    let mut regions: Vec<Interval> = Vec::new();
    for span in activity {
        if let Some(preceding) = regions
            .last_mut()
            .filter(|preceding| span.from - attack <= preceding.to + hold + release)
        {
            preceding.to = preceding.to.max(span.to);
        } else {
            regions.push(span);
        }
    }
    let mut keys = Vec::new();
    for Interval { from, to } in regions.into_iter().take_while(|span| span.from < length) {
        if from > 0. {
            let begin = (from - attack).max(0.);
            point(&mut keys, begin, -depth_db * (1. - (from - begin) / attack));
        }
        point(&mut keys, from, -depth_db);
        let held = length.min(to + hold);
        point(&mut keys, held, -depth_db);
        if held < length {
            let end = length.min(held + release);
            point(&mut keys, end, -depth_db * (1. - (end - held) / release));
        }
    }
    keys
}
