#include "platform/qt/qthttpclient.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDateTime>
#include <QDir>
#include <QDirIterator>
#include <QFile>
#include <QNetworkDiskCache>
#include <QNetworkProxy>
#include <QNetworkProxyFactory>
#include <QNetworkProxyQuery>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QSslConfiguration>
#include <QSslSocket>
#include <QStandardPaths>
#include <QThread>
#include <QTimeZone>
#include <QUrl>
#include <QUrlQuery>

#include <atomic>
#include <mutex>

namespace ewgl {

namespace {

// How long a response may be kept, in seconds: thirty days, the limit of the
// terms for map data (docs/research/licenses.md, 3.6).  EWGL_HTTP_CACHE_DAYS
// makes it shorter, never longer.
qint64 keptSeconds()
{
    static const qint64 seconds = [] {
        const double limit = 30.0 * 86400;
        bool given = false;
        const double days = qEnvironmentVariable("EWGL_HTTP_CACHE_DAYS").toDouble(&given);
        return qint64(given && days > 0 && days * 86400 < limit ? days * 86400 : limit);
    }();
    return seconds;
}

// When the body of an entry came from its server, kept with the entry.
constexpr auto fetchedAttribute = QNetworkRequest::Attribute(QNetworkRequest::User + 1);

bool tooOld(const QNetworkCacheMetaData &metaData)
{
    bool known = false;
    const qint64 fetched = metaData.attributes().value(fetchedAttribute).toLongLong(&known);
    return !known || QDateTime::currentSecsSinceEpoch() - fetched > keptSeconds();
}

class DiskCache : public QNetworkDiskCache {
public:
    using QNetworkDiskCache::QNetworkDiskCache;

    QNetworkCacheMetaData metaData(const QUrl &url) override
    {
        const QUrl name = stored(url);
        QNetworkCacheMetaData found = QNetworkDiskCache::metaData(name);
        if (!found.isValid())
            return found;
        // Not asked about again, not even whether it changed: fetched anew.
        if (tooOld(found)) {
            QNetworkDiskCache::remove(name);
            return {};
        }
        // Under the URL that was asked for: Qt hands what it makes of this
        // back to updateMetaData(), which takes the stored name itself.
        found.setUrl(url);
        return found;
    }
    QIODevice *data(const QUrl &url) override
    {
        const QUrl name = stored(url);
        if (const QNetworkCacheMetaData found = QNetworkDiskCache::metaData(name); found.isValid() && tooOld(found)) {
            QNetworkDiskCache::remove(name);
            return nullptr;
        }
        return QNetworkDiskCache::data(name);
    }
    bool remove(const QUrl &url) override { return QNetworkDiskCache::remove(stored(url)); }
    // The server said that the body it sent before is still good: the entry
    // keeps the time at which that body was fetched.
    void updateMetaData(const QNetworkCacheMetaData &metaData) override
    {
        // Under the URL of the request: QNetworkDiskCache reads the entry and
        // writes it anew through data() and prepare(), which take the stored
        // name themselves.
        QNetworkCacheMetaData changed = metaData;
        const QNetworkCacheMetaData before = QNetworkDiskCache::metaData(stored(metaData.url()));
        QNetworkCacheMetaData::AttributesMap attributes = changed.attributes();
        attributes.insert(fetchedAttribute, before.attributes().value(fetchedAttribute, QDateTime::currentSecsSinceEpoch()));
        changed.setAttributes(attributes);
        const qint64 fetched = attributes.value(fetchedAttribute).toLongLong();
        const QDateTime latest = QDateTime::fromSecsSinceEpoch(fetched + keptSeconds(), QTimeZone::UTC);
        if (changed.expirationDate() > latest)
            changed.setExpirationDate(latest);
        // prepare() must leave the time set here as it is, or every such
        // answer would start the thirty days again.
        m_updating = true;
        QNetworkDiskCache::updateMetaData(changed);
        m_updating = false;
    }
    QIODevice *prepare(const QNetworkCacheMetaData &metaData) override
    {
        return QNetworkDiskCache::prepare(limited(metaData, m_updating ? 0 : QDateTime::currentSecsSinceEpoch()));
    }

private:
    bool m_updating = false; // inside updateMetaData()

    // The name a response is stored under.
    static QUrl stored(const QUrl &url)
    {
        if (!url.hasQuery())
            return url;
        QUrlQuery query(url);
        const QString token = query.queryItemValue(QStringLiteral("access_token"), QUrl::FullyEncoded);
        // Mapbox GL JS's own rule for the `sku` (hasCacheDefeatingSku): only in the URLs of Mapbox.
        const QString host = url.host().toLower();
        const bool sku = query.hasQueryItem(QStringLiteral("sku"))
            && (host == QLatin1String("mapbox.com") || host.endsWith(QLatin1String(".mapbox.com")) || host == QLatin1String("mapbox.cn")
                || host.endsWith(QLatin1String(".mapbox.cn")));
        if (token.isEmpty() && !sku)
            return url;
        if (!token.isEmpty()) {
            query.removeAllQueryItems(QStringLiteral("access_token"));
            query.addQueryItem(QStringLiteral("access_token"),
                               QString::fromLatin1(QCryptographicHash::hash(token.toUtf8(), QCryptographicHash::Sha256).toHex().left(32)));
        }
        if (sku)
            query.removeAllQueryItems(QStringLiteral("sku"));
        QUrl result = url;
        result.setQuery(query);
        return result;
    }
    // The entry under its stored name, fresh for no longer than it may be
    // kept; `fetched`, when not 0, is when its body came from the server.
    static QNetworkCacheMetaData limited(const QNetworkCacheMetaData &metaData, qint64 fetched)
    {
        QNetworkCacheMetaData result = metaData;
        result.setUrl(stored(metaData.url()));
        if (fetched) {
            QNetworkCacheMetaData::AttributesMap attributes = result.attributes();
            attributes.insert(fetchedAttribute, fetched);
            result.setAttributes(attributes);
        }
        const QDateTime latest = QDateTime::currentDateTimeUtc().addSecs(keptSeconds());
        if (!result.expirationDate().isValid() || result.expirationDate() > latest)
            result.setExpirationDate(latest);
        return result;
    }
};

// Removes the entries that were kept for too long and never asked for again.
// Once per process, on a thread of its own, a while after the first client
// was made: reading every entry takes time that a starting map does not have.
void sweepLater(const QString &directory)
{
    static std::atomic<bool> started{false};
    if (started.exchange(true))
        return;
    QThread *thread = QThread::create([directory] {
        QThread::sleep(30);
        DiskCache cache;
        cache.setCacheDirectory(directory);
        QDirIterator files(directory, QDir::Files, QDirIterator::Subdirectories);
        while (files.hasNext()) {
            const QString file = files.next();
            const QNetworkCacheMetaData metaData = cache.fileMetaData(file);
            if (metaData.isValid() && tooOld(metaData))
                QFile::remove(file);
        }
    });
    thread->setObjectName(QStringLiteral("http cache"));
    QObject::connect(thread, &QThread::finished, thread, &QObject::deleteLater);
    thread->start(QThread::LowPriority);
}

// What Qt does once, in the first request of a process: it loads its TLS
// backend and the certificate authorities of the system and asks the system
// for its proxy.  Together a tenth of a second on a desktop, during which the
// thread that sent the request stands still: the map's thread, before its
// first frame.  Here another thread does it, while the engine starts and the
// map's script is compiled; a request that comes before it is through waits
// for it as it would have waited by itself.
//
// The thread must be through before the process takes Qt and OpenSSL down: a
// run that ends at once would otherwise crash or hang in its exit.  The
// application's end waits for it, and so does the end of the process when
// there is no application object left to say so.
struct NetworkStart {
    std::mutex mutex;
    QThread *thread = nullptr;
    void finish()
    {
        std::lock_guard lock(mutex);
        if (!thread)
            return;
        thread->wait();
        delete thread;
        thread = nullptr;
    }
    ~NetworkStart() { finish(); }
};
NetworkStart networkStart;

void prepareNetworkOnce()
{
    static std::atomic<bool> started{false};
    if (started.exchange(true))
        return;
    std::lock_guard lock(networkStart.mutex);
    networkStart.thread = QThread::create([] {
        if (QSslSocket::supportsSsl())
            (void)QSslConfiguration::defaultConfiguration().caCertificates();
        (void)QNetworkProxyFactory::systemProxyForQuery(QNetworkProxyQuery(QUrl(QStringLiteral("https://api.mapbox.com/"))));
    });
    networkStart.thread->setObjectName(QStringLiteral("network start"));
    networkStart.thread->start();
    qAddPostRoutine([] { networkStart.finish(); });
}

QString cacheDirectory()
{
    const QString choice = qEnvironmentVariable("EWGL_HTTP_CACHE");
    if (choice == QLatin1String("off"))
        return {};
    if (!choice.isEmpty())
        return QDir(choice).absolutePath();
    const QString cache = QStandardPaths::writableLocation(QStandardPaths::GenericCacheLocation);
    return cache.isEmpty() ? QString() : QDir(cache).filePath(QStringLiteral("ewgl/http"));
}

} // namespace

QtHttpClient::QtHttpClient(QObject *parent) : QObject(parent)
{
    prepareNetworkOnce();
    // Follow redirects, but never from https to http.
    m_manager.setRedirectPolicy(QNetworkRequest::NoLessSafeRedirectPolicy);
    if (const QString directory = cacheDirectory(); !directory.isEmpty()) {
        auto *cache = new DiskCache(&m_manager);
        cache->setCacheDirectory(directory);
        bool given = false;
        const qint64 megabytes = qEnvironmentVariable("EWGL_HTTP_CACHE_MB").toLongLong(&given);
        cache->setMaximumCacheSize((given && megabytes > 0 ? megabytes : 200) * 1024 * 1024);
        m_manager.setCache(cache);
        sweepLater(directory);
    }
}

HttpClient::RequestId QtHttpClient::send(const HttpRequest &request, Callback done)
{
    const RequestId id = ++m_nextId;
    const QUrl url(QString::fromStdString(request.url), QUrl::StrictMode);
    QNetworkRequest qrequest(url);
    for (const auto &[name, value] : request.headers)
        qrequest.setRawHeader(QByteArray::fromStdString(name), QByteArray::fromStdString(value));
    // No cookies are kept.  Responses are stored as HTTP allows (see the header).
    qrequest.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);
    qrequest.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);

    const QByteArray body = request.hasBody ? QByteArray::fromStdString(request.body) : QByteArray();
    // A GET goes out as Qt's own.  Before Qt 6.12 a request sent under a
    // name that Qt is given is never stored and removes what was stored for
    // its URL, also when the name is GET (6.12 reads the name: remapCustom
    // in qnetworkreplyhttpimpl.cpp).
    QNetworkReply *reply = request.method == "GET" && !request.hasBody ? m_manager.get(qrequest)
                                                                       : m_manager.sendCustomRequest(qrequest, QByteArray::fromStdString(request.method), body);
    m_replies.insert(id, reply);
    connect(reply, &QNetworkReply::finished, this, [this, id, reply, requested = url, done = std::move(done)] {
        m_replies.remove(id);
        reply->deleteLater();
        HttpResponse response;
        const QVariant status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute);
        if (reply->error() == QNetworkReply::OperationCanceledError) {
            response.aborted = true;
            response.error = "aborted";
        } else if (!status.isValid()) {
            // No HTTP response at all: DNS, connection, TLS.  HTTP error statuses are responses.
            response.error = reply->errorString().toStdString();
        } else {
            response.status = status.toInt();
            response.statusText = reply->attribute(QNetworkRequest::HttpReasonPhraseAttribute).toString().toStdString();
            response.url = reply->url().toString(QUrl::FullyEncoded).toStdString();
            response.redirected = reply->url() != requested;
            response.cached = reply->attribute(QNetworkRequest::SourceIsFromCacheAttribute).toBool();
            for (const QNetworkReply::RawHeaderPair &header : reply->rawHeaderPairs())
                response.headers.emplace_back(header.first.toStdString(), header.second.toStdString());
            const QByteArray bytes = reply->readAll();
            response.body = std::make_shared<std::string>(bytes.constData(), size_t(bytes.size()));
        }
        done(std::move(response));
    });
    return id;
}

void QtHttpClient::abort(RequestId id)
{
    if (QNetworkReply *reply = m_replies.value(id))
        reply->abort(); // emits finished(), which reports the abort
}

} // namespace ewgl
