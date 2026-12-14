// ConvolverNode (https://webaudio.github.io/web-audio-api/#ConvolverNode):
// convolution with an impulse response, in blocks of one render quantum.
//
// The method is the uniformly partitioned convolution in the frequency
// domain.  The response is cut into parts of 128 frames; each part is kept
// as its spectrum.  For every quantum the spectrum of the newest 256 input
// frames is put into a ring; the output is the sum over the parts of
// (spectrum of the input k quanta ago) x (spectrum of part k), brought back
// with one inverse FFT.  The result is exact and has no latency.  The work
// per quantum grows with the length of the response.

use crate::QUANTUM;
use crate::fft::Fft;
use crate::mix::Bus;
use std::sync::Arc;

const FFT_SIZE: usize = 2 * QUANTUM;
/// A real signal has a mirrored spectrum: only these bins are kept.
const BINS: usize = QUANTUM + 1;

/// One channel of an impulse response, as the spectra of its parts.
pub struct Kernel {
    parts: usize,
    re: Vec<f32>,
    im: Vec<f32>,
}

impl Kernel {
    pub fn new(fft: &Fft, response: &[f32], scale: f32) -> Kernel {
        let parts = response.len().div_ceil(QUANTUM).max(1);
        let mut kernel = Kernel { parts, re: vec![0.0; parts * BINS], im: vec![0.0; parts * BINS] };
        let mut re = [0.0f32; FFT_SIZE];
        let mut im = [0.0f32; FFT_SIZE];
        for (part, chunk) in response.chunks(QUANTUM).enumerate() {
            re.fill(0.0);
            im.fill(0.0);
            for (to, from) in re.iter_mut().zip(chunk) {
                *to = from * scale;
            }
            fft.forward(&mut re, &mut im);
            kernel.re[part * BINS..(part + 1) * BINS].copy_from_slice(&re[..BINS]);
            kernel.im[part * BINS..(part + 1) * BINS].copy_from_slice(&im[..BINS]);
        }
        kernel
    }
}

/// One input channel convolved with one channel of the response.
struct Engine {
    kernel: Arc<Kernel>,
    /// The spectra of the input of the last `parts` quanta, as a ring.
    re: Vec<f32>,
    im: Vec<f32>,
    at: usize,
    /// The quantum before.
    previous: [f32; QUANTUM],
    /// The quanta of silence since the last sound.
    quiet: usize,
}

impl Engine {
    fn new(kernel: &Arc<Kernel>) -> Engine {
        let size = kernel.parts * BINS;
        Engine { kernel: kernel.clone(), re: vec![0.0; size], im: vec![0.0; size], at: 0, previous: [0.0; QUANTUM], quiet: usize::MAX / 2 }
    }

    /// Adds the convolution of `input` (None: silence) to `out`.  False when the result is silence.
    fn process(&mut self, fft: &Fft, input: Option<&[f32]>, out: &mut [f32]) -> bool {
        let parts = self.kernel.parts;
        self.quiet = if input.is_some() { 0 } else { self.quiet.saturating_add(1) };
        // The response has rung out.
        if self.quiet > parts + 1 {
            return false;
        }
        let mut re = [0.0f32; FFT_SIZE];
        let mut im = [0.0f32; FFT_SIZE];
        re[..QUANTUM].copy_from_slice(&self.previous);
        match input {
            Some(input) => {
                re[QUANTUM..].copy_from_slice(input);
                self.previous.copy_from_slice(input);
            }
            None => self.previous.fill(0.0),
        }
        fft.forward(&mut re, &mut im);
        let slot = self.at * BINS;
        self.re[slot..slot + BINS].copy_from_slice(&re[..BINS]);
        self.im[slot..slot + BINS].copy_from_slice(&im[..BINS]);

        let mut sum_re = [0.0f32; BINS];
        let mut sum_im = [0.0f32; BINS];
        for part in 0..parts {
            // The input of `part` quanta ago meets part `part` of the response.
            let x = ((self.at + parts - part) % parts) * BINS;
            let h = part * BINS;
            let (xr, xi) = (&self.re[x..x + BINS], &self.im[x..x + BINS]);
            let (hr, hi) = (&self.kernel.re[h..h + BINS], &self.kernel.im[h..h + BINS]);
            for k in 0..BINS {
                sum_re[k] += xr[k] * hr[k] - xi[k] * hi[k];
                sum_im[k] += xr[k] * hi[k] + xi[k] * hr[k];
            }
        }
        self.at = (self.at + 1) % parts;
        re[..BINS].copy_from_slice(&sum_re);
        im[..BINS].copy_from_slice(&sum_im);
        for k in 1..QUANTUM {
            re[FFT_SIZE - k] = sum_re[k];
            im[FFT_SIZE - k] = -sum_im[k];
        }
        fft.inverse(&mut re, &mut im);
        // The first half of the block is wrapped around; the second half is the result.
        let scale = 1.0 / FFT_SIZE as f32;
        for (to, from) in out.iter_mut().zip(&re[QUANTUM..]) {
            *to += from * scale;
        }
        true
    }
}

pub struct Convolver {
    fft: Fft,
    /// (input channel, output channel) of each engine; an input channel that
    /// a mono input lacks is its only channel.
    engines: Vec<(usize, usize, Engine)>,
}

impl Convolver {
    /// `response`: the channels of the impulse response; `scale`: the
    /// factor of `normalize`.
    pub fn new(response: &[Vec<f32>], scale: f32) -> Convolver {
        let fft = Fft::new(FFT_SIZE);
        let kernels: Vec<Arc<Kernel>> = response.iter().map(|channel| Arc::new(Kernel::new(&fft, channel, scale))).collect();
        // Which input goes through which channel of the response to which output.
        let routes: &[(usize, usize, usize)] = match kernels.len() {
            1 => &[(0, 0, 0), (1, 0, 1)],
            2 => &[(0, 0, 0), (1, 1, 1)],
            // "True" stereo: left to both through channels 0 and 1, right through 2 and 3.
            _ => &[(0, 0, 0), (0, 1, 1), (1, 2, 0), (1, 3, 1)],
        };
        let engines = routes.iter().map(|&(input, kernel, output)| (input, output, Engine::new(&kernels[kernel]))).collect();
        Convolver { fft, engines }
    }

    pub fn process(&mut self, input: &Bus, out: &mut Bus) {
        out.clear();
        let mut sound = false;
        let stereo_in = input.channels >= 2;
        for (source, target, engine) in &mut self.engines {
            // A mono input and a mono response give one channel: the second engine rests.
            if *target >= out.channels {
                continue;
            }
            // A mono input is heard as the same sound on both sides.
            let channel = if stereo_in { *source } else { 0 };
            let signal = if input.silent { None } else { Some(input.channel(channel)) };
            sound |= engine.process(&self.fft, signal, out.channel_mut(*target));
        }
        out.silent = !sound;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_sum_of_the_definition() {
        let response: Vec<f32> = (0..300).map(|n| ((n * 7 % 13) as f32 - 6.0) / 10.0).collect();
        let signal: Vec<f32> = (0..512).map(|n| ((n * 5 % 17) as f32 - 8.0) / 8.0).collect();
        let mut convolver = Convolver::new(&[response.clone()], 1.0);
        let mut result = Vec::new();
        for block in signal.chunks(QUANTUM) {
            let mut input = Bus::new(1);
            input.silent = false;
            input.channel_mut(0).copy_from_slice(block);
            let mut out = Bus::new(1);
            convolver.process(&input, &mut out);
            result.extend_from_slice(out.channel(0));
        }
        for n in 0..signal.len() {
            let expected: f32 = (0..=n.min(response.len() - 1)).map(|k| response[k] * signal[n - k]).sum();
            assert!((result[n] - expected).abs() < 1e-3, "frame {n}: {} != {expected}", result[n]);
        }
    }
}
