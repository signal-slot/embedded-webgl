// ewgl::HttpClient on QNetworkAccessManager.  Belongs to the thread that creates it.
//
// Responses are stored on disk as HTTP allows (Cache-Control, ETag), in a
// directory under the user's cache that the clients of all threads and
// processes share; EWGL_HTTP_CACHE names another one, EWGL_HTTP_CACHE=off
// stores nothing, EWGL_HTTP_CACHE_MB is the size it may grow to (200).
// A response is used for 30 days from when its body was fetched and then
// removed, whatever its server says (the limit of Mapbox's terms for map
// data; EWGL_HTTP_CACHE_DAYS makes it shorter).  In the name a response is
// stored under, the access token is replaced by a hash of it, and the `sku`
// of a Mapbox tile URL, which changes with every map, is left out, as Mapbox
// GL JS leaves it out in the cache it keeps in a browser.

#pragma once

#include "platform/httpclient.h"

#include <QHash>
#include <QNetworkAccessManager>
#include <QObject>

class QNetworkReply;

namespace ewgl {

class QtHttpClient : public QObject, public HttpClient {
public:
    explicit QtHttpClient(QObject *parent = nullptr);

    RequestId send(const HttpRequest &request, Callback done) override;
    void abort(RequestId id) override;

    QNetworkAccessManager &manager() { return m_manager; }

private:
    QNetworkAccessManager m_manager;
    QHash<RequestId, QNetworkReply *> m_replies;
    RequestId m_nextId = 0;
};

} // namespace ewgl
