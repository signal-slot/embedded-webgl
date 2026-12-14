// decodeAudioData: an audio file becomes samples at the sample rate of the
// context.  The containers and codecs are those of the `symphonia` crate
// that Cargo.toml turns on.  This runs on a thread of its own.

use crate::buffer::BufferData;
use symphonia::core::audio::Signal;
use symphonia::core::codecs::{CODEC_TYPE_NULL, DecoderOptions};
use symphonia::core::errors::Error;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

pub fn decode(bytes: Vec<u8>, sample_rate: f64) -> Result<BufferData, String> {
    let stream = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes)), Default::default());
    // Gapless: the padding an MP3 or AAC encoder adds is cut off again.
    let options = FormatOptions { enable_gapless: true, ..Default::default() };
    let probed = symphonia::default::get_probe().format(&Hint::new(), stream, &options, &MetadataOptions::default()).map_err(|error| error.to_string())?;
    let mut format = probed.format;
    let track = format.tracks().iter().find(|track| track.codec_params.codec != CODEC_TYPE_NULL).ok_or("the file has no audio track")?;
    let track_id = track.id;
    let frames_of_track = track.codec_params.n_frames;
    let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default()).map_err(|error| error.to_string())?;

    let mut channels: Vec<Vec<f32>> = Vec::new();
    let mut file_rate = 0.0;
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            // The end of the file arrives as an error of this kind.
            Err(Error::IoError(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(Error::ResetRequired) => break,
            Err(error) => return Err(error.to_string()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            // One broken packet does not end the file.
            Err(Error::DecodeError(_)) => continue,
            Err(error) => return Err(error.to_string()),
        };
        let mut block = decoded.make_equivalent::<f32>();
        decoded.convert(&mut block);
        let spec = *block.spec();
        file_rate = spec.rate as f64;
        if channels.is_empty() {
            channels = vec![Vec::new(); spec.channels.count()];
        }
        for (index, channel) in channels.iter_mut().enumerate() {
            if index < spec.channels.count() {
                channel.extend_from_slice(block.chan(index));
            }
        }
    }
    // A decoder gives whole blocks.  The file says how many frames it
    // holds; what comes after them is the padding of the encoder.  (For most
    // files the library has cut it off already; not for AAC in MP4, nor for
    // an Ogg file of one page.)
    if let Some(frames) = frames_of_track {
        for channel in &mut channels {
            channel.truncate(frames as usize);
        }
    }
    if channels.is_empty() || channels[0].is_empty() || !(file_rate > 0.0) {
        return Err("the file has no audio".into());
    }
    if file_rate != sample_rate {
        channels = channels.iter().map(|channel| resample(channel, file_rate, sample_rate)).collect();
    }
    Ok(BufferData { sample_rate, length: channels[0].len(), channels })
}

/// The zero crossings of the filter on each side, at a rate that is not lowered.
const HALF_WIDTH: f64 = 16.0;
/// The steps of the filter table between two input frames.
const TABLE_STEPS: usize = 512;

/// Changes the sample rate with a sinc filter under a Blackman window.
/// Going down, the filter is widened so that nothing above half the new
/// rate is left to fold back.
pub fn resample(input: &[f32], from: f64, to: f64) -> Vec<f32> {
    let ratio = to / from;
    let cutoff = ratio.min(1.0);
    let half = (HALF_WIDTH / cutoff).ceil();
    let pi = std::f64::consts::PI;
    // The filter at distances of 0 to `half` input frames.
    let table: Vec<f32> = (0..=half as usize * TABLE_STEPS + 1)
        .map(|i| {
            let x = i as f64 / TABLE_STEPS as f64;
            let u = (x / half).min(1.0);
            let window = 0.42 + 0.5 * (pi * u).cos() + 0.08 * (2.0 * pi * u).cos();
            let sinc = if x == 0.0 { 1.0 } else { (pi * cutoff * x).sin() / (pi * cutoff * x) };
            (cutoff * sinc * window) as f32
        })
        .collect();
    let weight = |distance: f64| -> f32 {
        let position = distance.abs() * TABLE_STEPS as f64;
        let index = position as usize;
        let fraction = (position - index as f64) as f32;
        table[index] + (table[index + 1] - table[index]) * fraction
    };
    let length = (input.len() as f64 * ratio).ceil() as usize;
    let half = half as i64;
    (0..length)
        .map(|n| {
            let position = n as f64 / ratio;
            let center = position.floor() as i64;
            let (mut sum, mut total) = (0.0f32, 0.0f32);
            for k in center - half + 1..=center + half {
                let weight = weight(position - k as f64);
                total += weight;
                if k >= 0 && (k as usize) < input.len() {
                    sum += input[k as usize] * weight;
                }
            }
            sum / total
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sine_keeps_its_frequency_and_level() {
        let input: Vec<f32> = (0..4410).map(|n| (2.0 * std::f64::consts::PI * 441.0 * n as f64 / 44100.0).sin() as f32).collect();
        let out = resample(&input, 44100.0, 48000.0);
        assert_eq!(out.len(), 4800);
        for n in 100..4700 {
            let expected = (2.0 * std::f64::consts::PI * 441.0 * n as f64 / 48000.0).sin() as f32;
            assert!((out[n] - expected).abs() < 1e-3, "frame {n}: {} != {expected}", out[n]);
        }
    }
}
