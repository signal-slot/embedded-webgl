// PeriodicWave: the waveform of an OscillatorNode as tables
// (https://webaudio.github.io/web-audio-api/#PeriodicWave).
//
// The standard leaves the method to the implementation and asks only that
// aliasing is kept down.  This is the method of Chromium: one period of the
// wave is kept as several tables, each with fewer partials than the one
// before, three tables for an octave.  The oscillator reads the first table
// whose highest partial is not above half the sample rate at the frequency
// it plays.  So no partial aliases, and at most a third of an octave below
// half the sample rate is missing.

use crate::fft::Fft;

/// The samples of one period in a table.
pub const TABLE_SIZE: usize = 4096;
const TABLES_PER_OCTAVE: f64 = 3.0;

pub struct Wave {
    /// tables[r] holds the partials 1 ..= partials[r].
    tables: Vec<Vec<f32>>,
    partials: Vec<usize>,
}

impl Wave {
    /// `real` and `imag`: the cosine and sine terms; index 0 is not used.
    pub fn new(real: &[f32], imag: &[f32], normalize: bool) -> Wave {
        let fft = Fft::new(TABLE_SIZE);
        let most = (real.len().min(imag.len()).saturating_sub(1)).min(TABLE_SIZE / 2 - 1).max(1);
        // Three tables for an octave: most, most / 2^(1/3), most / 2^(2/3), most / 2, ...
        let mut partials = vec![most];
        for range in 1.. {
            let count = (most as f64 / 2f64.powf(range as f64 / TABLES_PER_OCTAVE)).floor() as usize;
            if count < 1 {
                break;
            }
            if count < *partials.last().unwrap() {
                partials.push(count);
            }
        }
        let mut tables = Vec::with_capacity(partials.len());
        let mut scale = 1.0;
        for (range, &count) in partials.iter().enumerate() {
            // x(t) = sum of real[k] cos(2 pi k t) + imag[k] sin(2 pi k t), as an inverse FFT.
            let mut re = vec![0.0f32; TABLE_SIZE];
            let mut im = vec![0.0f32; TABLE_SIZE];
            for k in 1..=count.min(real.len().min(imag.len()).saturating_sub(1)) {
                re[k] = real[k] / 2.0;
                im[k] = -imag[k] / 2.0;
                re[TABLE_SIZE - k] = re[k];
                im[TABLE_SIZE - k] = -im[k];
            }
            fft.inverse(&mut re, &mut im);
            // The table with all partials decides the scale of them all.
            if range == 0 && normalize {
                let peak = re.iter().fold(0.0f32, |peak, sample| peak.max(sample.abs()));
                if peak > 0.0 {
                    scale = 1.0 / peak;
                }
            }
            for sample in &mut re {
                *sample *= scale;
            }
            tables.push(re);
        }
        Wave { tables, partials }
    }

    /// The oscillator types of the standard, as the Fourier series it gives.
    pub fn basic(kind: u32) -> Wave {
        let count = TABLE_SIZE / 2;
        let real = vec![0.0f32; count];
        let mut imag = vec![0.0f32; count];
        let pi = std::f64::consts::PI;
        for (n, term) in imag.iter_mut().enumerate().skip(1) {
            let k = n as f64;
            let sign = if n % 2 == 1 { 1.0 } else { -1.0 };
            *term = match kind {
                crate::nodes::OSC_SQUARE => 2.0 / (k * pi) * (1.0 + sign),
                crate::nodes::OSC_SAWTOOTH => sign * 2.0 / (k * pi),
                crate::nodes::OSC_TRIANGLE => 8.0 * (k * pi / 2.0).sin() / (pi * k).powi(2),
                _ => {
                    if n == 1 {
                        1.0
                    } else {
                        0.0
                    }
                }
            } as f32;
        }
        Wave::new(&real, &imag, true)
    }

    /// The value at `phase` (0 to 1) for a tone of `frequency` Hz.
    pub fn sample(&self, phase: f64, frequency: f64, nyquist: f64) -> f32 {
        let frequency = frequency.abs();
        let mut range = 0;
        while range + 1 < self.tables.len() && self.partials[range] as f64 * frequency > nyquist {
            range += 1;
        }
        let table = &self.tables[range];
        let position = phase * TABLE_SIZE as f64;
        let index = position as usize;
        let fraction = (position - index as f64) as f32;
        let a = table[index & (TABLE_SIZE - 1)];
        let b = table[(index + 1) & (TABLE_SIZE - 1)];
        a + (b - a) * fraction
    }
}
