// mbrt::HttpClient on QNetworkAccessManager.  Belongs to the thread that creates it.

#pragma once

#include "platform/httpclient.h"

#include <QHash>
#include <QNetworkAccessManager>
#include <QObject>

class QNetworkReply;

namespace mbrt {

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

} // namespace mbrt
