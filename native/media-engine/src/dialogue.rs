use std::io::{BufReader, Read, Write};

use serde::Serialize;

use crate::Result;

const RATE: f64 = 12_000.;
const WINDOW: usize = 1_200;
const MAX_WINDOWS: usize = 360_000;

#[derive(Serialize)]
struct Window {
    from: usize,
    to: usize,
    level: f64,
    tone: f64,
}

#[derive(Default)]
struct StereoEnergy {
    count: usize,
    energy: f64,
    bass: f64,
    high: f64,
}

impl StereoEnergy {
    fn add(&mut self, left: f64, right: f64, low: &[f64; 2]) {
        self.count += 1;
        self.energy += left * left + right * right;
        self.bass += low[0] * low[0] + low[1] * low[1];
        self.high += (left - low[0]).powi(2) + (right - low[1]).powi(2);
    }

    fn window(self, from: usize) -> Window {
        Window {
            from,
            to: from + self.count * 4,
            level: 10. * (self.energy / self.count as f64).max(1e-12).log10() - 0.691,
            tone: 10. * ((self.high + 1e-9) / (self.bass + 1e-9)).log10(),
        }
    }
}

pub fn profile(source: impl Read, output: impl Write) -> Result<()> {
    let mut source = BufReader::new(source);
    let mut bytes = [0; 8];
    let mut low = [0.; 2];
    let coefficient = 1. - (-2. * std::f64::consts::PI * 800. / RATE).exp();
    let mut energy = StereoEnergy::default();
    let mut windows: Vec<Window> = Vec::new();

    while source.read(&mut bytes[..1])? != 0 {
        source.read_exact(&mut bytes[1..])?;
        let left = f64::from(f32::from_le_bytes(bytes[..4].try_into()?));
        let right = f64::from(f32::from_le_bytes(bytes[4..].try_into()?));
        if !left.is_finite() || !right.is_finite() {
            return Err("Dialogue analysis received a non-finite audio sample.".into());
        }
        low[0] += coefficient * (left - low[0]);
        low[1] += coefficient * (right - low[1]);
        energy.add(left, right, &low);
        if energy.count == WINDOW {
            if windows.len() >= MAX_WINDOWS {
                return Err("Dialogue analysis exceeds the supported audio duration.".into());
            }
            windows.push(std::mem::take(&mut energy).window(windows.len() * WINDOW * 4));
        }
    }
    if energy.count != 0 {
        if windows.len() >= MAX_WINDOWS {
            return Err("Dialogue analysis exceeds the supported audio duration.".into());
        }
        windows.push(energy.window(windows.len() * WINDOW * 4));
    }
    let mut levels: Vec<_> = windows.iter().map(|window| window.level).collect();
    levels.sort_unstable_by(f64::total_cmp);
    let floor = if levels.is_empty() {
        -90.
    } else {
        levels[(0.15 * (levels.len() - 1) as f64) as usize]
    };
    #[derive(Serialize)]
    struct Profile {
        windows: Vec<Window>,
        floor: f64,
    }
    serde_json::to_writer(output, &Profile { windows, floor })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_stereo_energy_and_partial_final_window() {
        let sample = [1_f32.to_le_bytes(), 0_f32.to_le_bytes()].concat();
        let input = sample.repeat(WINDOW + 1);
        let mut output = Vec::new();
        profile(&input[..], &mut output).unwrap();
        let profile: serde_json::Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(profile["windows"][0]["to"], 4800);
        assert_eq!(profile["windows"][1]["from"], 4800);
        assert_eq!(profile["windows"][1]["to"], 4804);
        assert_eq!(profile["floor"], -0.691);
        assert!(super::profile(&input[..input.len() - 1], Vec::new()).is_err());
    }
}
