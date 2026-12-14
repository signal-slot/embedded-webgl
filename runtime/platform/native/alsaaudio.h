// ewgl::AudioOutput on ALSA, for the adapter without Qt (docs/webaudio.md).
//
// ALSA is what every Linux system with sound has, an embedded one too; a
// sound server (PipeWire, PulseAudio), where one runs, is behind the ALSA
// device "default".  The library libasound.so.2 is loaded when the first
// AudioContext is made.  A system without it, or without a device, still
// runs: open() returns null and the context is not heard.

#pragma once

#include "platform/audio.h"

namespace ewgl {

class AlsaAudioOutput : public AudioOutput {
public:
    // Plays on the device that the environment variable EWGL_ALSA_DEVICE
    // names, or on "default".
    std::unique_ptr<AudioSink> open(const Request &request, AudioSource &source) override;
};

} // namespace ewgl
