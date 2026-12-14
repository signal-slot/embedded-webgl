// The sink without a device (platform/audio.h).

#include "platform/audio.h"

#include <atomic>
#include <chrono>
#include <thread>
#include <vector>

namespace ewgl {

namespace {

class NullAudioSink : public AudioSink {
public:
    NullAudioSink(const AudioOutput::Request &request, AudioSource &source)
        : m_source(source), m_sampleRate(request.sampleRate > 0 ? request.sampleRate : 48000), m_channels(request.channels)
    {
    }
    ~NullAudioSink() override { stop(); }

    double sampleRate() const override { return m_sampleRate; }
    int channels() const override { return m_channels; }
    double latency() const override { return 0; }

    void start() override
    {
        if (m_thread.joinable())
            return;
        m_stop = false;
        m_thread = std::thread([this] { run(); });
    }

    void stop() override
    {
        if (!m_thread.joinable())
            return;
        m_stop = true;
        m_thread.join();
    }

private:
    // Asks for 10 milliseconds of sound every 10 milliseconds, as a device would.
    void run()
    {
        using Clock = std::chrono::steady_clock;
        const size_t frames = size_t(m_sampleRate / 100);
        std::vector<float> block(frames * size_t(m_channels));
        const auto period = std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(double(frames) / m_sampleRate));
        Clock::time_point next = Clock::now();
        while (!m_stop) {
            m_source.render(block.data(), frames);
            next += period;
            // A thread that was held up for a moment catches up, so that the
            // time of the context stays the time of the clock.  After a long
            // stop (the process slept) the lost time stays lost.
            const Clock::time_point now = Clock::now();
            if (next + 10 * period < now)
                next = now;
            std::this_thread::sleep_until(next);
        }
    }

    AudioSource &m_source;
    const double m_sampleRate;
    const int m_channels;
    std::atomic<bool> m_stop{false};
    std::thread m_thread;
};

} // namespace

std::unique_ptr<AudioSink> makeNullAudioSink(const AudioOutput::Request &request, AudioSource &source)
{
    return std::make_unique<NullAudioSink>(request, source);
}

} // namespace ewgl
