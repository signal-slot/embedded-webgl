// Where the sound of a page goes: the audio device of the platform
// (docs/webaudio.md).
//
// The runtime renders the audio graph of an AudioContext itself.  A sink
// only asks for the next frames, on a thread of its own, and plays them.

#pragma once

#include <cstddef>
#include <memory>

namespace ewgl {

// What a sink plays: one AudioContext of a page.
class AudioSource {
public:
    virtual ~AudioSource() = default;

    // Fills `out` with the next `frames` frames: frame after frame, the
    // channels of the sink side by side, floats from -1 to 1.  The sink
    // calls it on its audio thread, and never twice at the same time.  It
    // does not block and does not allocate.
    virtual void render(float *out, size_t frames) = 0;
};

// One stream to the device.  Made stopped.  Everything but the calls of
// AudioSource::render() happens on the thread that opened the sink.
class AudioSink {
public:
    // Stops first.
    virtual ~AudioSink() = default;

    // What the sink plays; neither changes.
    virtual double sampleRate() const = 0;
    virtual int channels() const = 0;
    // Seconds between render() and the sound: AudioContext.outputLatency.
    virtual double latency() const = 0;

    // Begins to call render().
    virtual void start() = 0;
    // Returns when no call of render() runs and none will follow until
    // start().  The time of the AudioContext stands still meanwhile.
    virtual void stop() = 0;
};

class AudioOutput {
public:
    virtual ~AudioOutput() = default;

    struct Request {
        double sampleRate = 0; // frames per second; 0: what the device likes best
        int channels = 2;
        double latency = 0;    // seconds the page can live with; 0: as little as the device does well
    };

    // Opens a stream that plays `source`, which outlives the sink.  Null
    // when the device cannot be opened, or not with this sample rate and
    // these channels: the context then plays into a sink without a device.
    virtual std::unique_ptr<AudioSink> open(const Request &request, AudioSource &source) = 0;
};

// A sink without a device (runtime/webaudio/nullsink.cpp): it asks for
// frames in real time and drops them.  For a system without sound and for
// tests.  It plays 48000 frames per second when the request names no rate.
std::unique_ptr<AudioSink> makeNullAudioSink(const AudioOutput::Request &request, AudioSource &source);

} // namespace ewgl
