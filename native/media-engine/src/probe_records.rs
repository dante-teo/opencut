use std::io::{self, BufRead, Read};

pub const MAX_RECORD_BYTES: usize = 64 * 1024;
pub const MAX_SAFE_TICK: i64 = (1 << 53) - 1;

/// Read one extra byte so the caller can distinguish a full line from an oversized one.
pub fn read_record(reader: &mut impl BufRead, line: &mut String) -> io::Result<usize> {
    line.clear();
    reader.take((MAX_RECORD_BYTES + 1) as u64).read_line(line)
}

pub fn safe_tick(value: &str) -> Option<i64> {
    value
        .parse::<i64>()
        .ok()
        .filter(|tick| (-MAX_SAFE_TICK..=MAX_SAFE_TICK).contains(tick))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuses_the_line_buffer_and_bounds_oversized_reads() {
        let mut data = b"frame\n".to_vec();
        data.extend(vec![b'x'; MAX_RECORD_BYTES + 2]);
        let mut reader = data.as_slice();
        let mut line = String::new();

        assert_eq!(read_record(&mut reader, &mut line).unwrap(), 6);
        assert_eq!(line, "frame\n");
        assert_eq!(
            read_record(&mut reader, &mut line).unwrap(),
            MAX_RECORD_BYTES + 1
        );
        assert_eq!(line.len(), MAX_RECORD_BYTES + 1);
        assert_eq!(reader, b"x");
    }
}
