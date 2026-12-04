// webengine-ref: runs a script written for mbgl-run in Qt WebEngine, as the
// reference to compare the runtime with (SoW 7).
//
//   webengine-ref [--size WIDTHxHEIGHT] [--frame-csv FILE] [--arg VALUE]... [--module] MAPBOX_GL_DIST_DIR SCRIPT.js
//
// The page loads mapbox-gl.css and mapbox-gl.js from the directory and then
// the script.  With --module it imports the ES module build (esm/mapbox-gl.js)
// instead and gives the script the same global through
// tests/runtime/lib/mapbox-module.js, as mbgl-run --import does.  Chromium
// does not import modules from files by default; --module turns that on
// (--allow-file-access-from-files).  tools/webengine-ref/shim.js gives the script `__runner`.
// The environment variables the script may read are MAPBOX_ACCESS_TOKEN,
// MAPBOX_STYLE, TOUR_ZOOM and TOUR_PITCH.  Console output goes to stdout with
// the time since the process started; "memory" lines give the RSS and PSS of
// this process and all its children, and their CPU time.
#include <QApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTimer>
#include <QWebEnginePage>
#include <QWebEngineProfile>
#include <QWebEngineScript>
#include <QWebEngineScriptCollection>
#include <QWebEngineSettings>
#include <QWebEngineView>

#include <unistd.h>

#include <cstdio>
#include <cstring>
#include <functional>

namespace {

QElapsedTimer processClock;

// This process and its descendants.
QList<qint64> processTree()
{
    QHash<qint64, QList<qint64>> children;
    const QStringList entries = QDir(QStringLiteral("/proc")).entryList(QDir::Dirs | QDir::NoDotAndDotDot);
    for (const QString &entry : entries) {
        bool number = false;
        const qint64 pid = entry.toLongLong(&number);
        QFile stat(QStringLiteral("/proc/%1/stat").arg(entry));
        if (!number || !stat.open(QIODevice::ReadOnly))
            continue;
        // pid (comm) state ppid ...; comm may contain spaces and parentheses.
        const QByteArray text = stat.readAll();
        const QList<QByteArray> fields = text.mid(text.lastIndexOf(')') + 2).split(' ');
        if (fields.size() > 1)
            children[fields[1].toLongLong()].append(pid);
    }
    QList<qint64> tree{qint64(getpid())};
    for (int i = 0; i < tree.size(); ++i)
        tree += children.value(tree[i]);
    return tree;
}

void printMemory()
{
    long rss = 0, pss = 0;
    double cpu = 0;
    const QList<qint64> tree = processTree();
    for (const qint64 pid : tree) {
        QFile rollup(QStringLiteral("/proc/%1/smaps_rollup").arg(pid));
        if (rollup.open(QIODevice::ReadOnly)) {
            for (const QByteArray &line : rollup.readAll().split('\n')) {
                if (line.startsWith("Rss:")) rss += line.mid(4).trimmed().split(' ').value(0).toLong();
                if (line.startsWith("Pss:")) pss += line.mid(4).trimmed().split(' ').value(0).toLong();
            }
        }
        QFile stat(QStringLiteral("/proc/%1/stat").arg(pid));
        if (stat.open(QIODevice::ReadOnly)) {
            const QByteArray text = stat.readAll();
            const QList<QByteArray> fields = text.mid(text.lastIndexOf(')') + 2).split(' ');
            if (fields.size() > 12) // utime and stime are fields 14 and 15 of the file
                cpu += (fields[11].toDouble() + fields[12].toDouble()) * 1000 / sysconf(_SC_CLK_TCK);
        }
    }
    printf("[%8.1f ms] memory  {\"processes\":%lld,\"rssKb\":%ld,\"pssKb\":%ld,\"cpuMs\":%.0f}\n", processClock.nsecsElapsed() / 1e6, qlonglong(tree.size()),
           rss, pss, cpu);
    fflush(stdout);
}

class Page : public QWebEnginePage {
public:
    using QWebEnginePage::QWebEnginePage;
    std::function<void(const QString &)> command;

protected:
    void javaScriptConsoleMessage(JavaScriptConsoleMessageLevel level, const QString &message, int, const QString &) override
    {
        if (message.startsWith(QLatin1String("__"))) {
            command(message);
            return;
        }
        static const char *const names[] = {"log", "warn", "error"};
        printf("[%8.1f ms] [%s] %s\n", processClock.nsecsElapsed() / 1e6, names[qBound(0, int(level), 2)], qPrintable(message));
        fflush(stdout);
    }
};

} // namespace

int main(int argc, char **argv)
{
    processClock.start();
    const qint64 startEpoch = QDateTime::currentMSecsSinceEpoch();
    bool moduleBuild = false;
    for (int i = 1; i < argc; ++i)
        moduleBuild = moduleBuild || !strcmp(argv[i], "--module");
    if (moduleBuild)
        qputenv("QTWEBENGINE_CHROMIUM_FLAGS", qgetenv("QTWEBENGINE_CHROMIUM_FLAGS") + " --allow-file-access-from-files");
    QApplication app(argc, argv);
    QStringList positional, scriptArgs;
    QString frameCsv;
    QSize size(800, 600);
    const QStringList args = app.arguments();
    for (int i = 1; i < args.size(); ++i) {
        if (args[i] == QLatin1String("--size") && i + 1 < args.size()) {
            const QStringList parts = args[++i].split(QLatin1Char('x'));
            size = QSize(parts.value(0).toInt(), parts.value(1).toInt());
        } else if (args[i] == QLatin1String("--frame-csv") && i + 1 < args.size()) {
            frameCsv = args[++i];
        } else if (args[i] == QLatin1String("--arg") && i + 1 < args.size()) {
            scriptArgs << args[++i];
        } else if (args[i] == QLatin1String("--module")) {
            // seen above
        } else {
            positional << args[i];
        }
    }
    if (positional.size() != 2 || size.isEmpty()) {
        fprintf(stderr, "usage: webengine-ref [--size WIDTHxHEIGHT] [--frame-csv FILE] [--arg VALUE]... [--module] MAPBOX_GL_DIST_DIR SCRIPT.js\n");
        return 2;
    }
    const QDir dist(positional[0]);
    QFile shim(QStringLiteral(WEBENGINE_REF_SHIM));
    if (!shim.open(QIODevice::ReadOnly)) {
        fprintf(stderr, "webengine-ref: cannot read %s\n", WEBENGINE_REF_SHIM);
        return 2;
    }

    QJsonObject env;
    for (const char *name : {"MAPBOX_ACCESS_TOKEN", "MAPBOX_STYLE", "TOUR_ZOOM", "TOUR_PITCH", "DRIVE_SECONDS", "DRIVE_ZOOM"}) {
        if (qEnvironmentVariableIsSet(name))
            env[QLatin1String(name)] = qEnvironmentVariable(name);
    }
    QJsonObject host{{QStringLiteral("env"), env}, {QStringLiteral("args"), QJsonArray::fromStringList(scriptArgs)}, {QStringLiteral("start"), double(startEpoch)}};
    QWebEngineScript script;
    script.setInjectionPoint(QWebEngineScript::DocumentCreation);
    script.setWorldId(QWebEngineScript::MainWorld);
    script.setSourceCode(QStringLiteral("window.__host = %1;\n").arg(QString::fromUtf8(QJsonDocument(host).toJson(QJsonDocument::Compact))) + QString::fromUtf8(shim.readAll()));

    // Nothing is kept between runs: every run starts cold, as mbgl-run does.
    QWebEngineProfile profile;
    Page page(&profile);
    page.scripts().insert(script);
    page.settings()->setAttribute(QWebEngineSettings::LocalContentCanAccessRemoteUrls, true);
    page.settings()->setAttribute(QWebEngineSettings::LocalContentCanAccessFileUrls, true);
    QWebEngineView view;
    view.setPage(&page);
    view.resize(size);

    page.command = [&](const QString &message) {
        const QString name = message.section(QLatin1Char(' '), 0, 0), value = message.section(QLatin1Char(' '), 1);
        if (name == QLatin1String("__memory")) {
            printMemory();
        } else if (name == QLatin1String("__screenshot")) {
            const bool saved = view.grab().save(value);
            printf("[%8.1f ms] %s %s\n", processClock.nsecsElapsed() / 1e6, saved ? "saved" : "could not save", qPrintable(value));
        } else if (name == QLatin1String("__quit")) {
            const int code = value.toInt();
            page.runJavaScript(QStringLiteral("__runner._csv()"), [&, code](const QVariant &csv) {
                if (QFile file(frameCsv); !frameCsv.isEmpty() && file.open(QIODevice::WriteOnly))
                    file.write(csv.toString().toUtf8());
                printMemory();
                QCoreApplication::exit(code);
            });
        }
    };
    const QString scriptUrl = QUrl::fromLocalFile(QFileInfo(positional[1]).absoluteFilePath()).toString();
    // With --module: the module, then the global made of it, then the script, each after the one before.
    const QString scripts = !moduleBuild ? QStringLiteral("<script src=\"mapbox-gl.js\"></script><script src=\"%1\"></script>").arg(scriptUrl)
        : QStringLiteral("<script type=\"module\">import * as library from './esm/mapbox-gl.js';\n"
                         "window.mapboxglModule = library;\n"
                         "for (const src of ['%1', '%2']) {\n"
                         "    await new Promise((resolve, reject) => {\n"
                         "        const script = document.createElement('script');\n"
                         "        script.src = src; script.onload = resolve; script.onerror = () => reject(new Error('cannot load ' + src));\n"
                         "        document.body.appendChild(script);\n"
                         "    });\n"
                         "}</script>").arg(QUrl::fromLocalFile(QStringLiteral(WEBENGINE_REF_MODULE_GLOBAL)).toString(), scriptUrl);
    const QString html = QStringLiteral(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><link rel=\"stylesheet\" href=\"mapbox-gl.css\">"
        "<style>html, body { margin: 0; height: 100%; overflow: hidden; } body > div { width: 100vw; height: 100vh; }</style></head>"
        "<body>%1</body></html>").arg(scripts);
    page.setHtml(html, QUrl::fromLocalFile(dist.absolutePath() + QLatin1Char('/')));
    view.show();
    QTimer::singleShot(180000, &app, [] {
        fprintf(stderr, "webengine-ref: timed out\n");
        QCoreApplication::exit(124);
    });
    return app.exec();
}
