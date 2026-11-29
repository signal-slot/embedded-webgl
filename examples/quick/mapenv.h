// What the example takes from the environment of the process.
//
//   MAPBOX_GL_JS_DIR      the directory with mapbox-gl.js and mapbox-gl.css
//   MAPBOX_ACCESS_TOKEN   optional; with it the map is Mapbox Streets, and every
//                         start of the example is a map load on its account
//   MAPBOX_STYLE          optional; another style

#pragma once

#include <QDir>
#include <QRegularExpression>
#include <QString>
#include <QUrl>
#include <QVariantMap>

#ifndef MAPBOX_GL_JS_DEFAULT_DIR
#define MAPBOX_GL_JS_DEFAULT_DIR ""
#endif

namespace mapenv {

inline QDir dist()
{
    return QDir(qEnvironmentVariable("MAPBOX_GL_JS_DIR", QStringLiteral(MAPBOX_GL_JS_DEFAULT_DIR)));
}

inline QVariantMap config()
{
    QVariantMap config;
    if (qEnvironmentVariableIsSet("MAPBOX_ACCESS_TOKEN"))
        config.insert(QStringLiteral("accessToken"), qEnvironmentVariable("MAPBOX_ACCESS_TOKEN"));
    if (qEnvironmentVariableIsSet("MAPBOX_STYLE"))
        config.insert(QStringLiteral("style"), qEnvironmentVariable("MAPBOX_STYLE"));
    return config;
}

// Mapbox GL JS puts the access token into URLs, and URLs get into messages.
inline QString redacted(QString text)
{
    static const QRegularExpression token(QStringLiteral("access_token=[^&\\s\"']+"));
    return text.replace(token, QStringLiteral("access_token=..."));
}

} // namespace mapenv
