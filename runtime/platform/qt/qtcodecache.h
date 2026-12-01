// Where the engine keeps compiled scripts between runs (EngineOptions::
// codeCacheDirectory): a directory under the user's cache, or what
// MBRT_CODE_CACHE names; MBRT_CODE_CACHE=off keeps nothing.

#pragma once

#include <QDir>
#include <QStandardPaths>
#include <QString>

#include <string>

namespace mbrt {

inline std::string qtCodeCacheDirectory()
{
    const QString choice = qEnvironmentVariable("MBRT_CODE_CACHE");
    if (choice == QLatin1String("off"))
        return {};
    if (!choice.isEmpty())
        return QDir(choice).absolutePath().toStdString();
    const QString cache = QStandardPaths::writableLocation(QStandardPaths::GenericCacheLocation);
    return cache.isEmpty() ? std::string() : QDir(cache).filePath(QStringLiteral("mbrt/code")).toStdString();
}

} // namespace mbrt
