// ewgl-quick-demo: a Qt Quick window with a MapboxGLMap and a driving demo
// (NaviDemo.qml), to try the item.
//
//   ewgl-quick-demo [--grab FILE.png] [--drive]
//
// --grab saves the window as the scene graph rendered it, five seconds after
// the map has loaded, and ends the run (exit code 1 when nothing was saved).
// Without MAPBOX_ACCESS_TOKEN Mapbox GL JS draws nothing and reports an error.
#include "mapenv.h"
#include "quick/mapboxglmap.h"

#include <QDateTime>
#include <QGuiApplication>
#include <QQmlApplicationEngine>
#include <QQmlContext>
#include <QQuickWindow>
#include <QTimer>

int main(int argc, char **argv)
{
    QCoreApplication::setAttribute(Qt::AA_ShareOpenGLContexts);
    QGuiApplication app(argc, argv);
    // With EWGL_LOG set the item says when it reached the steps of its start; these two come before.
    const auto mark = [](const char *what) {
        if (qEnvironmentVariableIsSet("EWGL_LOG"))
            qInfo("ewgl-quick-demo: startup %s at %lld", what, static_cast<long long>(QDateTime::currentMSecsSinceEpoch()));
    };
    mark("application");
    const QStringList args = app.arguments();
    const int grab = args.indexOf(QStringLiteral("--grab"));
    qmlRegisterType<MapboxGLMap>("MapboxGL", 1, 0, "MapboxGLMap");

    QQmlApplicationEngine engine;
    QQmlContext *context = engine.rootContext();
    context->setContextProperty(QStringLiteral("mapLibrary"), QUrl::fromLocalFile(mapenv::dist().absoluteFilePath(QStringLiteral("mapbox-gl.js"))));
    context->setContextProperty(QStringLiteral("mapStyleSheet"), QUrl::fromLocalFile(mapenv::dist().absoluteFilePath(QStringLiteral("mapbox-gl.css"))));
    context->setContextProperty(QStringLiteral("mapAccessToken"), qEnvironmentVariable("MAPBOX_ACCESS_TOKEN"));
    context->setContextProperty(QStringLiteral("grabFile"), grab >= 0 ? args.value(grab + 1) : QString());
    context->setContextProperty(QStringLiteral("driveAtStart"), args.contains(QStringLiteral("--drive")));
    engine.load(QUrl(QStringLiteral("qrc:/quick/main.qml")));
    if (engine.rootObjects().isEmpty())
        return 2;
    mark("scene");
    // A run that saves a picture must end even when the map never loads.
    if (grab >= 0)
        QTimer::singleShot(60000, &app, [] { QCoreApplication::exit(124); });
    return app.exec();
}
