#include "platform/qt/qtaudio.h"

#include <QAudioDevice>
#include <QAudioFormat>
#include <QAudioSink>
#include <QMediaDevices>
#include <QSpan>

namespace ewgl {

namespace {

class QtAudioSink : public AudioSink {
public:
    QtAudioSink(const QAudioDevice &device, const QAudioFormat &format, double latency, AudioSource &source)
        : m_sink(device, format), m_format(format), m_source(source)
    {
        // As little delay as the page asked for; Qt keeps to what the device can do.
        const double seconds = std::max(0.02, latency);
        m_sink.setBufferSize(qsizetype(format.bytesForDuration(qint64(seconds * 1e6))));
    }
    ~QtAudioSink() override { stop(); }

    double sampleRate() const override { return m_format.sampleRate(); }
    int channels() const override { return m_format.channelCount(); }
    double latency() const override { return m_format.durationForBytes(qint32(m_sink.bufferSize())) / 1e6; }

    void start() override
    {
        if (m_running)
            return;
        m_running = true;
        // Qt calls the function on its audio thread whenever the device wants frames.
        const int channels = m_format.channelCount();
        AudioSource *source = &m_source;
        m_sink.start([source, channels](QSpan<float> samples) { source->render(samples.data(), size_t(samples.size()) / size_t(channels)); });
    }

    void stop() override
    {
        if (!m_running)
            return;
        m_running = false;
        m_sink.stop();
    }

private:
    QAudioSink m_sink;
    const QAudioFormat m_format;
    AudioSource &m_source;
    bool m_running = false;
};

} // namespace

std::unique_ptr<AudioSink> QtAudioOutput::open(const Request &request, AudioSource &source)
{
    const QAudioDevice device = QMediaDevices::defaultAudioOutput();
    if (device.isNull())
        return nullptr;
    QAudioFormat format;
    format.setSampleFormat(QAudioFormat::Float);
    format.setChannelCount(request.channels);
    format.setSampleRate(request.sampleRate > 0 ? int(request.sampleRate + 0.5) : device.preferredFormat().sampleRate());
    if (!device.isFormatSupported(format))
        return nullptr;
    return std::make_unique<QtAudioSink>(device, format, request.latency, source);
}

} // namespace ewgl
