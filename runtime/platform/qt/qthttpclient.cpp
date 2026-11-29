#include "platform/qt/qthttpclient.h"

#include <QNetworkReply>
#include <QNetworkRequest>
#include <QUrl>

namespace mbrt {

QtHttpClient::QtHttpClient(QObject *parent) : QObject(parent)
{
    // Follow redirects, but never from https to http.
    m_manager.setRedirectPolicy(QNetworkRequest::NoLessSafeRedirectPolicy);
}

HttpClient::RequestId QtHttpClient::send(const HttpRequest &request, Callback done)
{
    const RequestId id = ++m_nextId;
    const QUrl url(QString::fromStdString(request.url), QUrl::StrictMode);
    QNetworkRequest qrequest(url);
    for (const auto &[name, value] : request.headers)
        qrequest.setRawHeader(QByteArray::fromStdString(name), QByteArray::fromStdString(value));
    // Nothing is stored between requests yet: no cookies and no disk cache.
    qrequest.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);
    qrequest.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);

    const QByteArray body = request.hasBody ? QByteArray::fromStdString(request.body) : QByteArray();
    QNetworkReply *reply = m_manager.sendCustomRequest(qrequest, QByteArray::fromStdString(request.method), body);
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

} // namespace mbrt
