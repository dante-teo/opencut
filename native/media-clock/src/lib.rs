use num_bigint::BigInt;

const MICROS: u32 = 1_000_000;

pub struct PresentationClock {
    pub target_micros: i64,
    /// Greatest integer presentation tick at or before the requested time.
    pub covering_tick: i64,
}

impl PresentationClock {
    pub fn new(
        numerator: impl Into<BigInt>,
        denominator: impl Into<BigInt>,
        origin_micros: i64,
        time_base: (u64, u64),
    ) -> Option<Self> {
        let (n, d) = (numerator.into(), denominator.into());
        if n < BigInt::ZERO || d <= BigInt::ZERO || time_base.0 == 0 || time_base.1 == 0 {
            return None;
        }
        let micros = n * MICROS + &d * origin_micros;
        Some(Self {
            target_micros: floor_ratio(micros.clone(), &d)?,
            covering_tick: floor_ratio(micros * time_base.1, &(d * time_base.0 * MICROS))?,
        })
    }
}

fn floor_ratio(mut n: BigInt, d: &BigInt) -> Option<i64> {
    if n < BigInt::ZERO {
        n -= d - 1u32;
    }
    i64::try_from(n / d).ok()
}

pub fn seek_before_tick(tick: i64, time_base: (u64, u64), origin_micros: i64) -> Option<i64> {
    if time_base.0 == 0 || time_base.1 == 0 {
        return None;
    }
    let position = floor_ratio(
        BigInt::from(tick) * time_base.0 * MICROS,
        &BigInt::from(time_base.1),
    )?;
    Some(
        position
            .saturating_sub(origin_micros)
            .saturating_sub(1)
            .max(0),
    )
}

pub fn format_micros(value: i64) -> String {
    let sign = if value < 0 { "-" } else { "" };
    let absolute = value.unsigned_abs();
    format!(
        "{sign}{}.{:06}",
        absolute / u64::from(MICROS),
        absolute % u64::from(MICROS)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_exact_boundaries_and_floors_negative_presentation_ticks() {
        let exact = PresentationClock::new(1, 6, -2_000_000, (1, 90_000)).unwrap();
        let near = PresentationClock::new(149_999, 900_000, -2_000_000, (1, 90_000)).unwrap();
        assert_eq!(exact.target_micros, -1_833_334);
        assert_eq!(exact.covering_tick, -165_000);
        assert_eq!(near.covering_tick, -165_001);
        assert_eq!(
            seek_before_tick(-165_000, (1, 90_000), -2_000_000),
            Some(166_665)
        );
        assert_eq!(format_micros(exact.target_micros), "-1.833334");
        assert!(PresentationClock::new(0, 0, 0, (1, 90_000)).is_none());
        assert!(PresentationClock::new(0, 1, 0, (0, 90_000)).is_none());
    }
}
