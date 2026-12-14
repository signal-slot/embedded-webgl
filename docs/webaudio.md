# Web Audio

The runtime implements the Web Audio API (https://webaudio.github.io/web-audio-api/).
A page that makes sound with an `AudioContext`, or renders it with an `OfflineAudioContext`, runs unmodified.
This document says how it is built, where the sound goes, what is missing, and how exact the results are.

## Parts

| Part | Where | What it does |
| --- | --- | --- |
| JavaScript classes | `runtime/webapi/js/37-webaudio.js` | Every class of the API. Checks arguments and throws the exceptions of the standard. Keeps what a page can read back. |
| Bridge | `runtime/webaudio/webaudio.cpp` | Carries one call from JavaScript to Rust. Owns the sink of each `AudioContext`. Brings events back to the page's thread. |
| Library | `runtime/webaudio/src` (crate `ewgl-webaudio`) | The audio graph and all signal processing. |
| C interface | `runtime/webaudio/ewgl_webaudio.h` | The five functions between the bridge and the library. |
| Sink interface | `runtime/platform/audio.h` | What an adapter implements to play sound. |
| Sinks | `runtime/platform/native/alsaaudio.cpp`, `runtime/platform/qt/qtaudio.cpp`, `runtime/webaudio/nullsink.cpp` | ALSA, Qt Multimedia, and a sink without a device. |

The crate is part of the one Rust library of the runtime (`runtime/rust`).
It uses one crate from outside: `symphonia` 0.5 (licence MPL-2.0) to decode audio files.
The filters, the FFT, the convolver and the resampler are written here.

### The files of the library

| File | What is in it |
| --- | --- |
| `lib.rs` | The C interface and the list of operations. Offline rendering. |
| `control.rs` | The page's side of the graph: which nodes exist, how they are connected, the order to render them in. |
| `graph.rs` | The audio thread's side: renders 128 frames at a time. |
| `nodes.rs` | The processing of every kind of node. |
| `param.rs` | `AudioParam`: the automation timeline. |
| `mix.rs` | Mixing channels up and down. |
| `wave.rs` | `PeriodicWave` and the oscillator types as tables. |
| `convolver.rs`, `fft.rs` | Convolution in blocks with an FFT. |
| `decode.rs` | `decodeAudioData` and the change of sample rate. |

## Threads

| Thread | Who starts it | What it does |
| --- | --- | --- |
| The page's thread | the application | Runs JavaScript. Changes the graph. Never renders. |
| The audio thread | the sink | Calls `render()`. Renders the graph. One for each `AudioContext` that plays. |
| `ewa-offline` | `startRendering()` | Renders an `OfflineAudioContext` as fast as it can. One for each rendering. |
| `ewa-decode` | `decodeAudioData()` | Decodes one file. |
| `ewa-events` | an `AudioContext` | Tells the bridge that the audio thread has an event for the page. |

The rules between the page's thread and the audio thread:

- The page's thread owns the shape of the graph. It works out the order of the nodes and the channels of every connection, and sends the audio thread commands.
- The commands of one task are sent together, in a microtask at the end of the task. So the audio thread never sees half of a change.
- The audio thread takes the commands at the start of a render quantum (128 frames). It uses `try_lock`: when the page's thread holds the queue at that moment, the commands wait one quantum. It never waits for the page's thread.
- The audio thread does not allocate and does not free. Memory comes with the commands. What it no longer needs goes back to the page's thread, which frees it.
- `currentTime` is the count of frames rendered, divided by the sample rate. It moves in steps of 128 frames.
- An event (`ended`, a decoded file, a finished rendering) is put into a list. The page's thread takes the list in a task of its event loop and dispatches the events there.

A cycle in the graph needs a `DelayNode`, as the standard says. Its delay is then at least 128 frames. A cycle without a `DelayNode` is silent.

A node lives while the page holds it, while it is a source that plays, or while something that lives is connected behind it.
A node with a tail (delay, convolver, filters, compressor) goes on until its output has been silent for the length of its tail.

## Where the sound goes

An adapter gives the runtime an `ewgl::AudioOutput` in `Platform::audio` (`runtime/platform/audio.h`).
For each `AudioContext` the runtime opens one sink. The sink pulls float frames from the context on its own thread.

| Adapter | Sink | Notes |
| --- | --- | --- |
| Without Qt (`ewgl-native`, the C interface, Slint, Flutter) | ALSA | Device `default`, or the one named by the environment variable `EWGL_ALSA_DEVICE`. |
| Qt (`ewgl-run`, the Qt Quick item) | `QAudioSink` of Qt Multimedia | Needs Qt 6.11 or newer. Else the build uses the ALSA sink. |
| Any | Null sink | No device. Asks for frames in real time and drops them. |

Why ALSA: every Linux system with sound has it, an embedded board too. A sound server (PipeWire, PulseAudio) is behind the ALSA device `default` where one runs.
The runtime does not link ALSA. It loads `libasound.so.2` when a page first makes an `AudioContext`. The build needs no ALSA headers.

The null sink is used when:

- the library or the device cannot be opened, or the device cannot play the sample rate the page asked for;
- the application turned sound off (`ewgl_view_options.audio_disabled`, `HostOptions::audioOutput`);
- the environment variable `EWGL_AUDIO=null` is set. It wins over everything else.

With the null sink a page behaves the same: the context runs, its time advances, `ended` is sent. Nothing is heard.
The null sink runs in real time: it asks for 10 ms of frames every 10 ms. When it was late it makes up for at most 100 ms.

The output has 2 channels. `destination.maxChannelCount` is 2.
The sample rate is that of the device, 48000 Hz where it can. A page may ask for another one (`new AudioContext({sampleRate})`).
`baseLatency` is 128 frames. `outputLatency` is the buffer of the sink (0 for the null sink).

### Tests make no sound

- `tools/run-headless.sh` sets `EWGL_AUDIO=null`, and CMake sets it for every test of ctest.
- Both runners have `--audio null`, which does the same for one run.
- `--audio-capture SECONDS` keeps the first seconds of what each `AudioContext` gave its sink. `__runner.audioCapture()` returns them to the test script as `{sampleRate, channels, data}`.
- Most tests use an `OfflineAudioContext`, which needs no sink and does not depend on time.

## Differences from the standard

- **No autoplay rule.** A new `AudioContext` starts by itself: it is `suspended` when it is made and `running` one task later. A browser waits for the user to do something first.
- **`PannerNode.panningModel = "HRTF"`** is accepted and played as `"equalpower"`. There is no HRTF data.
- **`WaveShaperNode.oversample`** is kept and has no effect. The curve is always applied at the sample rate of the context.
- **Sample rates** from 3000 to 768000 Hz are accepted.
- **A source starts on a whole frame**: the first frame at or after its start time. The playback algorithm of the standard for `AudioBufferSourceNode` says so; the oscillator and the constant source do the same.
- **AAC in MP4**: the frames an AAC encoder adds at the start (1024 or 2112) stay in the decoded buffer. The file names them in its edit list, which `symphonia` does not read.
- A page that asks an `AudioContext` for a sample rate the device cannot play gets the null sink, not a resampler.

Where the standard leaves the method open, this is what the library does:

- **Oscillator.** A sine is computed for each sample. Other types and `PeriodicWave` are read from tables of 4096 samples with a straight line between samples. There are three tables for an octave, each with fewer partials. No partial is above half the sample rate; at most a third of an octave below it is missing.
- **Between two frames** (a playback rate that is not 1, a delay that is not whole frames): a straight line between the two frames.
- **DynamicsCompressorNode.** Look-ahead of 6 ms and the make-up gain as the standard has them. The knee is a quadratic curve. The gain follows with one time constant for attack and one for release.
- **Changing the sample rate** in `decodeAudioData`: a sinc filter with a Blackman window, 16 zero crossings on each side.
- **ConvolverNode**: blocks of 128 frames with an FFT of 256 points. No extra delay.

## Not implemented

These classes and methods do not exist, so a page that tests for them finds out:

- `AudioWorklet`, `AudioWorkletNode`, `BaseAudioContext.audioWorklet`
- `ScriptProcessorNode`, `createScriptProcessor`
- `MediaElementAudioSourceNode`, `createMediaElementSource`
- `MediaStreamAudioSourceNode`, `MediaStreamAudioDestinationNode`, `MediaStreamTrackAudioSourceNode` and their `create...` methods
- `webkitAudioContext` and the other old names
- `AudioContext.setSinkId`, `sinkId`, `AudioRenderCapacity`

`decodeAudioData` reads WAV (PCM of 8, 16, 24 and 32 bits, float, ADPCM), MP3, Ogg Vorbis, FLAC, and AAC in MP4 or ADTS.
It does not read Opus or WebM. Such a file is refused with `EncodingError`.

## How exact it is

The tests in `tests/runtime/webaudio` compare with the formulas of the standard, computed in double precision. Each file says its tolerances at the top. In short:

| What | Tolerance | Why |
| --- | --- | --- |
| `AudioParam` automation, gain, mixing, panners | 1e-6 | Computed in double precision, stored as float. |
| Sine oscillator | 1e-6 | The same. |
| `PeriodicWave` up to 8 partials | 1e-4 | Table of 4096 samples with a straight line between them. |
| Biquad and IIR filters, impulse response | 1e-5 | Recursion in double precision. |
| `getFrequencyResponse` | 1e-5 relative | Results are floats. |
| Convolver | 1e-5 | Float FFT. |
| Analyser, bins above -60 dB | 0.01 dB | Float FFT. |
| WAV, FLAC | one step of the format | Lossless. |
| MP3, Vorbis, AAC | 10% of the amplitude of a tone | Lossy. ffmpeg decodes the test files with the same errors. |
| A file resampled | 1e-3 away from its two ends | The sinc filter is cut off at 16 zero crossings. |

The test files for `decodeAudioData` are in `tests/runtime/webaudio/data/decode.js`. `make.py` beside it made them and says how.

## The C interface

`ewgl_view_options.audio_disabled` (`runtime/capi/ewgl.h`): not zero means the view opens no audio device.
There is nothing else to set. The view plays through ALSA.
