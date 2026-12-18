//! Chunk-safe parser for FFmpeg `-progress pipe:1` output.

use crate::schema::ProgressSample;

fn parse_non_negative(value: &str) -> Option<f64> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "N/A" {
        return None;
    }
    trimmed.parse::<f64>().ok().filter(|v| v.is_finite() && *v >= 0.0)
}

/// Parse an FFmpeg `out_time` clock (`HH:MM:SS.sss`) into seconds.
pub fn parse_clock_to_seconds(value: &str) -> Option<f64> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "N/A" {
        return None;
    }
    let negative = trimmed.starts_with('-');
    let body = if negative { &trimmed[1..] } else { trimmed };
    let total = if let Some((hours, rest)) = body.split_once(':') {
        let (minutes, seconds) = rest.split_once(':')?;
        let h: f64 = hours.trim().parse().ok()?;
        let m: f64 = minutes.trim().parse().ok()?;
        let s: f64 = seconds.trim().parse().ok()?;
        h * 3600.0 + m * 60.0 + s
    } else {
        body.parse::<f64>().ok()?
    };
    if !total.is_finite() {
        return None;
    }
    Some(if negative { -total } else { total })
}

fn parse_speed(value: &str) -> Option<f64> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "N/A" {
        return None;
    }
    let stripped = trimmed.trim_end_matches(['x', 'X']);
    stripped.parse::<f64>().ok().filter(|v| v.is_finite())
}

/// Parse bitrate strings such as `128.0kbits/s` or `2.5Mbits/s` into kbps.
pub fn parse_bitrate_to_kbps(value: &str) -> Option<f64> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "N/A" {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let Some(number_part) = lower.strip_suffix("bits/s") else {
        return None;
    };
    let number_part = number_part.trim();
    let (digits, unit) = match number_part.chars().last() {
        Some('k') => (&number_part[..number_part.len() - 1], 'k'),
        Some('m') => (&number_part[..number_part.len() - 1], 'm'),
        Some('g') => (&number_part[..number_part.len() - 1], 'g'),
        _ => (number_part, ' '),
    };
    let number: f64 = digits.trim().parse().ok()?;
    if !number.is_finite() || number < 0.0 {
        return None;
    }
    let multiplier = match unit {
        'g' => 1_000_000.0,
        'm' => 1_000.0,
        _ => 1.0,
    };
    Some((number * multiplier * 100.0).round() / 100.0)
}

/// Chunk-safe parser for FFmpeg `-progress pipe:1` key=value blocks.
///
/// `indeterminate` is `true` (with `percent: None` and `eta_sec: None`)
/// whenever the input media duration is unknown (`duration_sec <= 0`).
pub struct ProgressParser {
    duration_sec: Option<f64>,
    buffer: String,
    frame: Option<f64>,
    fps: Option<f64>,
    bitrate: Option<String>,
    speed: Option<f64>,
    out_time_sec: Option<f64>,
    done: bool,
}

impl ProgressParser {
    pub fn new(duration_sec: Option<f64>) -> Self {
        Self {
            duration_sec: duration_sec.filter(|value| value.is_finite() && *value > 0.0),
            buffer: String::new(),
            frame: None,
            fps: None,
            bitrate: None,
            speed: None,
            out_time_sec: None,
            done: false,
        }
    }

    pub fn is_indeterminate(&self) -> bool {
        self.duration_sec.is_none()
    }

    /// Feed an arbitrary chunk; handles partial lines split across chunks.
    /// Returns any progress samples completed by this chunk.
    pub fn feed(&mut self, chunk: &str) -> Vec<ProgressSample> {
        let mut samples = Vec::new();
        self.buffer.push_str(chunk);
        while let Some(newline_index) = self.buffer.find('\n') {
            let mut line = self.buffer[..newline_index].to_string();
            self.buffer.drain(..=newline_index);
            if line.ends_with('\r') {
                line.pop();
            }
            if let Some(sample) = self.consume_line(&line) {
                samples.push(sample);
            }
        }
        samples
    }

    /// Flush a trailing partial line without emitting a synthetic progress block.
    pub fn finish(&mut self) {
        self.buffer.clear();
    }

    pub fn last_done(&self) -> bool {
        self.done
    }

    fn consume_line(&mut self, line: &str) -> Option<ProgressSample> {
        let (key, value) = line.split_once('=')?;
        let key = key.trim();
        let value = value.trim();
        match key {
            "frame" => self.frame = parse_non_negative(value),
            "fps" => self.fps = parse_non_negative(value),
            "bitrate" => self.bitrate = Some(value.to_string()),
            "speed" => self.speed = parse_speed(value),
            "out_time_us" => {
                if let Some(micros) = parse_non_negative(value) {
                    self.out_time_sec = Some(micros / 1_000_000.0);
                }
            }
            // Historical FFmpeg quirk: out_time_ms is also expressed in microseconds.
            "out_time_ms" => {
                if self.out_time_sec.is_none() {
                    if let Some(micros) = parse_non_negative(value) {
                        self.out_time_sec = Some(micros / 1_000_000.0);
                    }
                }
            }
            "out_time" => {
                if self.out_time_sec.is_none() {
                    if let Some(seconds) = parse_clock_to_seconds(value) {
                        self.out_time_sec = Some(seconds);
                    }
                }
            }
            "progress" => {
                let done = value == "end";
                self.done = done;
                let sample = self.emit_sample(done);
                self.reset_block();
                return Some(sample);
            }
            _ => {}
        }
        None
    }

    fn reset_block(&mut self) {
        self.frame = None;
        self.fps = None;
        self.bitrate = None;
        self.speed = None;
        self.out_time_sec = None;
    }

    fn emit_sample(&self, done: bool) -> ProgressSample {
        let duration = self.duration_sec;
        let indeterminate = duration.is_none();
        let mut percent: Option<f64> = None;
        let mut eta_sec: Option<f64> = None;

        if let Some(duration) = duration {
            let out_time = self.out_time_sec;
            if let Some(out_time) = out_time.filter(|v| *v >= 0.0) {
                percent = Some(((out_time / duration) * 100.0 * 100.0).round() / 100.0);
                percent = percent.map(|p| p.clamp(0.0, 100.0));
            }
            if done {
                percent = Some(100.0);
                eta_sec = Some(0.0);
            } else if percent.is_some() {
                let remaining = (duration - self.out_time_sec.unwrap_or(0.0)).max(0.0);
                if remaining <= 0.0 {
                    eta_sec = Some(0.0);
                } else if let Some(speed) = self.speed.filter(|s| *s > 0.0) {
                    eta_sec = Some((remaining / speed).round());
                }
            }
        }

        ProgressSample {
            percent,
            fps: self.fps,
            speed: self.speed,
            bitrate_kbps: self.bitrate.as_deref().and_then(parse_bitrate_to_kbps),
            eta_sec,
            out_time_sec: self.out_time_sec,
            indeterminate,
            done,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(out_time_us: &str, speed: &str, progress: &str) -> String {
        format!(
            "frame=120\nfps=60.0\nbitrate=1048.6kbits/s\nspeed={speed}\nout_time_us={out_time_us}\nprogress={progress}\n"
        )
    }

    #[test]
    fn parses_clock_and_bitrate() {
        assert_eq!(parse_clock_to_seconds("00:01:02.500"), Some(62.5));
        assert_eq!(parse_clock_to_seconds("01:00:00"), Some(3600.0));
        assert_eq!(parse_clock_to_seconds("-00:00:01.5"), Some(-1.5));
        assert_eq!(parse_clock_to_seconds("N/A"), None);
        assert_eq!(parse_bitrate_to_kbps("1048.6kbits/s"), Some(1048.6));
        assert_eq!(parse_bitrate_to_kbps("2.5Mbits/s"), Some(2500.0));
        assert_eq!(parse_bitrate_to_kbps("N/A"), None);
    }

    #[test]
    fn parses_chunk_split_progress_blocks() {
        let mut parser = ProgressParser::new(Some(10.0));
        let text = format!(
            "{}{}",
            block("4000000", "2.0x", "continue"),
            block("10000000", "2.0x", "end")
        );
        // Feed in tiny chunks that split lines and tokens in the middle.
        let mut samples = Vec::new();
        for chunk in text.as_bytes().chunks(7) {
            samples.extend(parser.feed(&String::from_utf8_lossy(chunk)));
        }
        parser.finish();
        assert_eq!(samples.len(), 2);
        let first = &samples[0];
        assert_eq!(first.percent, Some(40.0));
        assert_eq!(first.eta_sec, Some(3.0));
        assert_eq!(first.fps, Some(60.0));
        assert_eq!(first.speed, Some(2.0));
        assert_eq!(first.bitrate_kbps, Some(1048.6));
        assert_eq!(first.out_time_sec, Some(4.0));
        assert!(!first.indeterminate);
        assert!(!first.done);
        let second = &samples[1];
        assert_eq!(second.percent, Some(100.0));
        assert_eq!(second.eta_sec, Some(0.0));
        assert!(second.done);
    }

    #[test]
    fn unknown_duration_reports_indeterminate() {
        let mut parser = ProgressParser::new(None);
        assert!(parser.is_indeterminate());
        let samples = parser.feed(&block("4000000", "2.0x", "continue"));
        assert_eq!(samples.len(), 1);
        let sample = &samples[0];
        assert!(sample.indeterminate);
        assert_eq!(sample.percent, None);
        assert_eq!(sample.eta_sec, None);
        assert_eq!(sample.out_time_sec, Some(4.0));
    }

    #[test]
    fn zero_duration_is_treated_as_indeterminate() {
        let parser = ProgressParser::new(Some(0.0));
        assert!(parser.is_indeterminate());
    }

    #[test]
    fn accepts_out_time_clock_fallback() {
        let mut parser = ProgressParser::new(Some(20.0));
        let samples = parser.feed("out_time=00:00:10.000\nspeed=1.5x\nprogress=continue\n");
        assert_eq!(samples.len(), 1);
        assert_eq!(samples[0].percent, Some(50.0));
        assert_eq!(samples[0].eta_sec, Some(7.0));
    }
}
