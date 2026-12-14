// A complex FFT for sizes that are powers of two.  The sizes Web Audio
// needs are all of that kind (AnalyserNode.fftSize, the tables of a
// PeriodicWave, the blocks of the convolver), so this small one is enough
// and no FFT library is linked.

pub struct Fft {
    size: usize,
    /// cos and sin of 2 pi k / size, for k < size / 2.
    cos: Vec<f32>,
    sin: Vec<f32>,
    /// Where each element goes in the bit-reversed order.
    reversed: Vec<u32>,
}

impl Fft {
    pub fn new(size: usize) -> Fft {
        assert!(size.is_power_of_two() && size >= 2);
        let bits = size.trailing_zeros();
        let half = size / 2;
        let angle = |k: usize| 2.0 * std::f64::consts::PI * k as f64 / size as f64;
        Fft {
            size,
            cos: (0..half).map(|k| angle(k).cos() as f32).collect(),
            sin: (0..half).map(|k| angle(k).sin() as f32).collect(),
            reversed: (0..size as u32).map(|i| i.reverse_bits() >> (32 - bits)).collect(),
        }
    }

    pub fn size(&self) -> usize {
        self.size
    }

    /// X[k] = sum of x[n] e^(-2 pi i k n / size), in place.
    pub fn forward(&self, re: &mut [f32], im: &mut [f32]) {
        self.transform(re, im, -1.0);
    }

    /// x[n] = sum of X[k] e^(+2 pi i k n / size), in place.  Not divided by the size.
    pub fn inverse(&self, re: &mut [f32], im: &mut [f32]) {
        self.transform(re, im, 1.0);
    }

    fn transform(&self, re: &mut [f32], im: &mut [f32], sign: f32) {
        let n = self.size;
        let (re, im) = (&mut re[..n], &mut im[..n]);
        for i in 0..n {
            let j = self.reversed[i] as usize;
            if i < j {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut length = 2;
        while length <= n {
            let half = length / 2;
            let step = n / length;
            for start in (0..n).step_by(length) {
                for k in 0..half {
                    let (wr, wi) = (self.cos[k * step], sign * self.sin[k * step]);
                    let (a, b) = (start + k, start + k + half);
                    let tr = re[b] * wr - im[b] * wi;
                    let ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
            }
            length *= 2;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cosine_is_one_bin() {
        let fft = Fft::new(64);
        let mut re: Vec<f32> = (0..64).map(|n| (2.0 * std::f32::consts::PI * 5.0 * n as f32 / 64.0).cos()).collect();
        let mut im = vec![0.0; 64];
        fft.forward(&mut re, &mut im);
        for k in 0..64 {
            let expected = if k == 5 || k == 59 { 32.0 } else { 0.0 };
            assert!((re[k] - expected).abs() < 1e-3 && im[k].abs() < 1e-3, "bin {k}: {} {}", re[k], im[k]);
        }
        fft.inverse(&mut re, &mut im);
        assert!((re[0] / 64.0 - 1.0).abs() < 1e-5);
    }
}
