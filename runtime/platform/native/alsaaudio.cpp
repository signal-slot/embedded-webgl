#include "platform/native/alsaaudio.h"

#include <dlfcn.h>

#include <atomic>
#include <cstdarg>
#include <cstdint>
#include <cstdlib>
#include <mutex>
#include <thread>
#include <vector>

namespace ewgl {

namespace {

// The part of the ALSA library that is used.  The declarations are written
// out here so that the runtime builds on a machine without ALSA's headers;
// they are those of <alsa/pcm.h>, which is a stable interface.
struct snd_pcm_t;
struct snd_pcm_hw_params_t;
using Frames = unsigned long; // snd_pcm_uframes_t
constexpr int streamPlayback = 0;       // SND_PCM_STREAM_PLAYBACK
constexpr int accessRwInterleaved = 3;  // SND_PCM_ACCESS_RW_INTERLEAVED
constexpr int formatS16 = 2;            // SND_PCM_FORMAT_S16_LE
constexpr int formatFloat = 14;         // SND_PCM_FORMAT_FLOAT_LE

struct Alsa {
    int (*pcm_open)(snd_pcm_t **, const char *, int, int) = nullptr;
    int (*pcm_close)(snd_pcm_t *) = nullptr;
    int (*hw_params_malloc)(snd_pcm_hw_params_t **) = nullptr;
    void (*hw_params_free)(snd_pcm_hw_params_t *) = nullptr;
    int (*hw_params_any)(snd_pcm_t *, snd_pcm_hw_params_t *) = nullptr;
    int (*hw_params_set_access)(snd_pcm_t *, snd_pcm_hw_params_t *, int) = nullptr;
    int (*hw_params_set_format)(snd_pcm_t *, snd_pcm_hw_params_t *, int) = nullptr;
    int (*hw_params_set_channels)(snd_pcm_t *, snd_pcm_hw_params_t *, unsigned) = nullptr;
    int (*hw_params_set_rate_near)(snd_pcm_t *, snd_pcm_hw_params_t *, unsigned *, int *) = nullptr;
    int (*hw_params_set_period_time_near)(snd_pcm_t *, snd_pcm_hw_params_t *, unsigned *, int *) = nullptr;
    int (*hw_params_set_buffer_time_near)(snd_pcm_t *, snd_pcm_hw_params_t *, unsigned *, int *) = nullptr;
    int (*hw_params)(snd_pcm_t *, snd_pcm_hw_params_t *) = nullptr;
    int (*hw_params_get_period_size)(const snd_pcm_hw_params_t *, Frames *, int *) = nullptr;
    int (*hw_params_get_buffer_size)(const snd_pcm_hw_params_t *, Frames *) = nullptr;
    int (*pcm_prepare)(snd_pcm_t *) = nullptr;
    int (*pcm_drop)(snd_pcm_t *) = nullptr;
    long (*pcm_writei)(snd_pcm_t *, const void *, Frames) = nullptr;
    int (*pcm_recover)(snd_pcm_t *, int, int) = nullptr;
    int (*lib_error_set_handler)(void (*)(const char *, int, const char *, int, const char *, ...)) = nullptr;
};

// ALSA writes to stderr when a device cannot be opened.  A system without
// sound is not an error of the page.
void quiet(const char *, int, const char *, int, const char *, ...) {}

// The library, loaded once; null when the system has none.
const Alsa *alsa()
{
    static Alsa functions;
    static bool loaded = false;
    static std::once_flag once;
    std::call_once(once, [] {
        void *library = dlopen("libasound.so.2", RTLD_NOW | RTLD_LOCAL);
        if (!library)
            return;
        bool complete = true;
        const auto load = [&](auto &function, const char *name) {
            function = reinterpret_cast<std::remove_reference_t<decltype(function)>>(dlsym(library, name));
            complete = complete && function;
        };
        load(functions.pcm_open, "snd_pcm_open");
        load(functions.pcm_close, "snd_pcm_close");
        load(functions.hw_params_malloc, "snd_pcm_hw_params_malloc");
        load(functions.hw_params_free, "snd_pcm_hw_params_free");
        load(functions.hw_params_any, "snd_pcm_hw_params_any");
        load(functions.hw_params_set_access, "snd_pcm_hw_params_set_access");
        load(functions.hw_params_set_format, "snd_pcm_hw_params_set_format");
        load(functions.hw_params_set_channels, "snd_pcm_hw_params_set_channels");
        load(functions.hw_params_set_rate_near, "snd_pcm_hw_params_set_rate_near");
        load(functions.hw_params_set_period_time_near, "snd_pcm_hw_params_set_period_time_near");
        load(functions.hw_params_set_buffer_time_near, "snd_pcm_hw_params_set_buffer_time_near");
        load(functions.hw_params, "snd_pcm_hw_params");
        load(functions.hw_params_get_period_size, "snd_pcm_hw_params_get_period_size");
        load(functions.hw_params_get_buffer_size, "snd_pcm_hw_params_get_buffer_size");
        load(functions.pcm_prepare, "snd_pcm_prepare");
        load(functions.pcm_drop, "snd_pcm_drop");
        load(functions.pcm_writei, "snd_pcm_writei");
        load(functions.pcm_recover, "snd_pcm_recover");
        load(functions.lib_error_set_handler, "snd_lib_error_set_handler");
        if (complete) {
            functions.lib_error_set_handler(quiet);
            loaded = true;
        }
    });
    return loaded ? &functions : nullptr;
}

class AlsaAudioSink : public AudioSink {
public:
    AlsaAudioSink(const Alsa &alsa, AudioSource &source) : m_alsa(alsa), m_source(source) {}

    ~AlsaAudioSink() override
    {
        stop();
        if (m_pcm)
            m_alsa.pcm_close(m_pcm);
    }

    // Opens the device with the wanted rate (0: 48000, or what is nearest to
    // it on the device).  False when the device does not play that.
    bool open(const AudioOutput::Request &request)
    {
        const char *device = getenv("EWGL_ALSA_DEVICE");
        if (m_alsa.pcm_open(&m_pcm, device && *device ? device : "default", streamPlayback, 0) < 0) {
            m_pcm = nullptr;
            return false;
        }
        snd_pcm_hw_params_t *params = nullptr;
        if (m_alsa.hw_params_malloc(&params) < 0)
            return false;
        unsigned rate = request.sampleRate > 0 ? unsigned(request.sampleRate + 0.5) : 48000;
        // Short periods keep the delay small; the buffer holds a few of
        // them, so that a late thread is not heard at once.
        unsigned periodMicroseconds = 10000;
        unsigned bufferMicroseconds = std::max(40000u, unsigned(request.latency * 1e6));
        bool ok = m_alsa.hw_params_any(m_pcm, params) >= 0 && m_alsa.hw_params_set_access(m_pcm, params, accessRwInterleaved) >= 0;
        if (ok) {
            // Floats are what the runtime renders; a device that takes only integers gets them converted.
            m_float = m_alsa.hw_params_set_format(m_pcm, params, formatFloat) >= 0;
            ok = m_float || m_alsa.hw_params_set_format(m_pcm, params, formatS16) >= 0;
        }
        ok = ok && m_alsa.hw_params_set_channels(m_pcm, params, unsigned(request.channels)) >= 0
            && m_alsa.hw_params_set_rate_near(m_pcm, params, &rate, nullptr) >= 0
            && m_alsa.hw_params_set_period_time_near(m_pcm, params, &periodMicroseconds, nullptr) >= 0
            && m_alsa.hw_params_set_buffer_time_near(m_pcm, params, &bufferMicroseconds, nullptr) >= 0
            && m_alsa.hw_params(m_pcm, params) >= 0;
        Frames period = 0, buffer = 0;
        ok = ok && m_alsa.hw_params_get_period_size(params, &period, nullptr) >= 0 && m_alsa.hw_params_get_buffer_size(params, &buffer) >= 0;
        m_alsa.hw_params_free(params);
        // A page that names a sample rate must get exactly that one.
        if (!ok || period == 0 || (request.sampleRate > 0 && rate != unsigned(request.sampleRate + 0.5)))
            return false;
        m_sampleRate = rate;
        m_channels = request.channels;
        m_period = period;
        m_latency = double(buffer) / rate;
        m_block.resize(size_t(period) * size_t(m_channels));
        if (!m_float)
            m_integers.resize(m_block.size());
        return true;
    }

    double sampleRate() const override { return m_sampleRate; }
    int channels() const override { return m_channels; }
    double latency() const override { return m_latency; }

    void start() override
    {
        if (m_thread.joinable())
            return;
        m_stop = false;
        m_alsa.pcm_prepare(m_pcm);
        m_thread = std::thread([this] { run(); });
    }

    void stop() override
    {
        if (!m_thread.joinable())
            return;
        m_stop = true;
        m_thread.join();
        // What is still in the buffer of the device is not played later.
        m_alsa.pcm_drop(m_pcm);
    }

private:
    // The audio thread: renders one period and writes it.  The write waits
    // until the device has room, which sets the pace.
    void run()
    {
        while (!m_stop) {
            m_source.render(m_block.data(), m_period);
            const void *data = m_block.data();
            if (!m_float) {
                for (size_t i = 0; i < m_block.size(); ++i)
                    m_integers[i] = int16_t(std::max(-1.0f, std::min(1.0f, m_block[i])) * 32767.0f);
                data = m_integers.data();
            }
            Frames written = 0;
            while (written < m_period && !m_stop) {
                const size_t sampleSize = m_float ? sizeof(float) : sizeof(int16_t);
                const long result = m_alsa.pcm_writei(m_pcm, static_cast<const char *>(data) + written * size_t(m_channels) * sampleSize, m_period - written);
                if (result >= 0) {
                    written += Frames(result);
                } else if (m_alsa.pcm_recover(m_pcm, int(result), 1) < 0) {
                    // The device is gone (unplugged).  Time goes on without it.
                    std::this_thread::sleep_for(std::chrono::duration<double>(double(m_period) / m_sampleRate));
                    break;
                }
            }
        }
    }

    const Alsa &m_alsa;
    AudioSource &m_source;
    snd_pcm_t *m_pcm = nullptr;
    bool m_float = true;
    double m_sampleRate = 0, m_latency = 0;
    int m_channels = 0;
    Frames m_period = 0;
    std::vector<float> m_block;      // one period, as rendered
    std::vector<int16_t> m_integers; // the same for a device without floats
    std::atomic<bool> m_stop{false};
    std::thread m_thread;
};

} // namespace

std::unique_ptr<AudioSink> AlsaAudioOutput::open(const Request &request, AudioSource &source)
{
    const Alsa *library = alsa();
    if (!library)
        return nullptr;
    auto sink = std::make_unique<AlsaAudioSink>(*library, source);
    if (!sink->open(request))
        return nullptr;
    return sink;
}

} // namespace ewgl
