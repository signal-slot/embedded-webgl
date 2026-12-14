// ewgl::AudioOutput on QAudioSink of Qt Multimedia (docs/webaudio.md).
//
// Built only with Qt Multimedia 6.11 or newer: from that version on a
// QAudioSink asks a function for the frames, on its audio thread.  Without
// it the Qt adapter uses the ALSA output of the adapter without Qt.

#pragma once

#include "platform/audio.h"

namespace ewgl {

class QtAudioOutput : public AudioOutput {
public:
    // Plays on the default output device of the system.  Call it on a
    // thread with a Qt event loop: the sink is a QObject of that thread.
    std::unique_ptr<AudioSink> open(const Request &request, AudioSource &source) override;
};

} // namespace ewgl
