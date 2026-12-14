// What a page learns from the browser about the system, from Qt: the
// languages of the user and the number of processors (Environment in
// runtime/host.h asks the embedder for real values).

#pragma once

#include "host.h"

#include <QLocale>
#include <QStringList>
#include <QThread>

namespace ewgl {

inline void qtSystemEnvironment(Environment &environment)
{
    // navigator.languages, most preferred first: "ja-JP", "ja", "en-US".
    std::vector<std::string> languages;
    for (const QString &language : QLocale::system().uiLanguages(QLocale::TagSeparator::Dash)) {
        // The C locale has no language of a user.
        if (language.isEmpty() || language == QLatin1String("C"))
            continue;
        // Qt also lists the tags with the script ("ja-Jpan-JP"); a browser
        // gives the plain ones, and those are what a server of map data knows.
        bool script = false;
        const QStringList parts = language.split(QLatin1Char('-'));
        for (qsizetype i = 1; i < parts.size(); ++i)
            script = script || (parts[i].size() == 4 && parts[i].at(0).isLetter());
        if (!script)
            languages.push_back(language.toStdString());
    }
    if (!languages.empty())
        environment.languages = std::move(languages);
    environment.hardwareConcurrency = std::max(1, QThread::idealThreadCount());
}

} // namespace ewgl
