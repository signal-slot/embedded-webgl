// Up-mixing and down-mixing of channels
// (https://webaudio.github.io/web-audio-api/#channel-up-mixing-and-down-mixing).

use crate::QUANTUM;

/// One block of audio: `channels` channels of 128 frames, one after the other in `data`.
#[derive(Default)]
pub struct Bus {
    pub channels: usize,
    /// All samples are zero.  A node whose input is silent can often skip its work.
    pub silent: bool,
    pub data: Vec<f32>,
}

impl Bus {
    pub fn new(channels: usize) -> Bus {
        Bus { channels, silent: true, data: vec![0.0; channels * QUANTUM] }
    }

    pub fn channel(&self, index: usize) -> &[f32] {
        &self.data[index * QUANTUM..(index + 1) * QUANTUM]
    }

    pub fn channel_mut(&mut self, index: usize) -> &mut [f32] {
        &mut self.data[index * QUANTUM..(index + 1) * QUANTUM]
    }

    pub fn clear(&mut self) {
        if !self.silent {
            self.data.fill(0.0);
            self.silent = true;
        }
    }

    pub fn peak(&self) -> f32 {
        if self.silent {
            return 0.0;
        }
        self.data.iter().fold(0.0, |peak, sample| peak.max(sample.abs()))
    }
}

fn add(to: &mut [f32], from: &[f32], gain: f32) {
    for (to, from) in to.iter_mut().zip(from) {
        *to += from * gain;
    }
}

const HALF_POWER: f32 = std::f32::consts::FRAC_1_SQRT_2;

/// (channel of the result, channel of the source, gain).
type Route = (usize, usize, f32);

/// The rule of "speakers" for a pair of layouts that has one: mono, stereo,
/// quad and 5.1 (L, R, C, LFE, SL, SR).
fn speaker_routes(from: usize, to: usize) -> Option<&'static [Route]> {
    Some(match (from, to) {
        (1, 2) | (1, 4) => &[(0, 0, 1.0), (1, 0, 1.0)],
        (1, 6) => &[(2, 0, 1.0)],
        (2, 4) | (2, 6) => &[(0, 0, 1.0), (1, 1, 1.0)],
        (4, 6) => &[(0, 0, 1.0), (1, 1, 1.0), (4, 2, 1.0), (5, 3, 1.0)],
        (2, 1) => &[(0, 0, 0.5), (0, 1, 0.5)],
        (4, 1) => &[(0, 0, 0.25), (0, 1, 0.25), (0, 2, 0.25), (0, 3, 0.25)],
        (6, 1) => &[(0, 0, HALF_POWER), (0, 1, HALF_POWER), (0, 2, 1.0), (0, 4, 0.5), (0, 5, 0.5)],
        (4, 2) => &[(0, 0, 0.5), (0, 2, 0.5), (1, 1, 0.5), (1, 3, 0.5)],
        (6, 2) => &[(0, 0, 1.0), (0, 2, HALF_POWER), (0, 4, HALF_POWER), (1, 1, 1.0), (1, 2, HALF_POWER), (1, 5, HALF_POWER)],
        (6, 4) => &[(0, 0, 1.0), (0, 2, HALF_POWER), (1, 1, 1.0), (1, 2, HALF_POWER), (2, 4, 1.0), (3, 5, 1.0)],
        _ => return None,
    })
}

/// Adds `from` to `to`, mixed to the channels of `to`.  `speakers`:
/// channelInterpretation is "speakers", not "discrete".
pub fn mix_add(to: &mut Bus, from: &Bus, speakers: bool) {
    if from.silent || from.channels == 0 || to.channels == 0 {
        return;
    }
    to.silent = false;
    if speakers && to.channels != from.channels {
        if let Some(routes) = speaker_routes(from.channels, to.channels) {
            for &(target, source, gain) in routes {
                add(to.channel_mut(target), from.channel(source), gain);
            }
            return;
        }
    }
    // Discrete: channel for channel; what has no partner is dropped or stays silent.
    for c in 0..to.channels.min(from.channels) {
        add(to.channel_mut(c), from.channel(c), 1.0);
    }
}

/// Adds `from`, mixed down to one channel as "speakers" does, to `to`:
/// what an AudioParam and an AnalyserNode take from their input.
pub fn mix_add_mono(to: &mut [f32], from: &Bus) {
    if from.silent {
        return;
    }
    match from.channels {
        0 => {}
        2 => {
            add(to, from.channel(0), 0.5);
            add(to, from.channel(1), 0.5);
        }
        4 => {
            for c in 0..4 {
                add(to, from.channel(c), 0.25);
            }
        }
        6 => {
            add(to, from.channel(0), HALF_POWER);
            add(to, from.channel(1), HALF_POWER);
            add(to, from.channel(2), 1.0);
            add(to, from.channel(4), 0.5);
            add(to, from.channel(5), 0.5);
        }
        _ => add(to, from.channel(0), 1.0),
    }
}
