// A Qt Quick item that shows a map drawn by the unmodified Mapbox GL JS in
// the runtime, without a browser engine.
//
// The map runs on a thread of its own; the item's properties and methods
// are what a navigation application needs from a map:
//
//   MapboxGLMap {
//       library: "file:///.../mapbox-gl.js"       // the Mapbox GL JS bundle, as distributed
//       styleSheet: "file:///.../mapbox-gl.css"   // the Mapbox logo is taken from it
//       accessToken: token
//       styleUrl: "mapbox://styles/mapbox/streets-v12"   // or a data: URL with the style's JSON
//       center: QtPositioning.coordinate(35.68, 139.76); zoomLevel: 14
//       onMapReadyChanged: if (mapReady) addSource("route", {type: "geojson", data: ...})
//   }
//
// Mapbox GL JS, its workers and the WebGL calls run on a thread of the item
// (the map's thread), not on the GUI thread.  The methods that change the map
// return at once and take effect there; the ones that ask it something
// (toCoordinate, fromCoordinate, sourceExists, layerExists,
// queryRenderedFeatures, call) wait for the map's thread.
//
// What the item has no method of its own for is reached with call() and
// invoke(), which run any method of the map (mapboxgl.Map) with arguments
// that are data, and with on(), which makes the map's events signals:
//
//   onMapReadyChanged: if (mapReady) on("click", "poi")
//   onMapEvent: (type, layerId, event) => console.log(event.coordinate, event.features[0].properties.name)
//   ... invoke("flyTo", [{center: [139.76, 35.68], zoom: 15}])
//   ... const bounds = call("getBounds")     // [[west, south], [east, north]]

#pragma once

#include <QElapsedTimer>

#include <atomic>
#include <QGeoCoordinate>
#include <QImage>
#include <QQuickItem>
#include <QUrl>
#include <QVariantMap>

#include <memory>

namespace ewgl {
struct SceneClock;
}

class MapboxGLMap : public QQuickItem {
    Q_OBJECT
    Q_PROPERTY(QGeoCoordinate center READ center WRITE setCenter NOTIFY centerChanged)
    Q_PROPERTY(double zoomLevel READ zoomLevel WRITE setZoomLevel NOTIFY zoomLevelChanged)
    Q_PROPERTY(double bearing READ bearing WRITE setBearing NOTIFY bearingChanged)
    Q_PROPERTY(double tilt READ tilt WRITE setTilt NOTIFY tiltChanged)
    Q_PROPERTY(QString styleUrl READ styleUrl WRITE setStyleUrl NOTIFY styleUrlChanged)
    Q_PROPERTY(bool mapReady READ isMapReady NOTIFY mapReadyChanged)

    // What this item needs beyond those.
    Q_PROPERTY(QUrl library READ library WRITE setLibrary NOTIFY libraryChanged)
    Q_PROPERTY(QUrl styleSheet READ styleSheet WRITE setStyleSheet NOTIFY styleSheetChanged)
    Q_PROPERTY(QString accessToken READ accessToken WRITE setAccessToken NOTIFY accessTokenChanged)
    // True lets Mapbox GL JS handle the mouse, wheel, key and touch events of
    // the item itself.  False (the default) leaves them to the application,
    // which moves the map with pan(), scale() and rotate().
    Q_PROPERTY(bool interactive READ isInteractive WRITE setInteractive NOTIFY interactiveChanged)
    // At most this many frames of the map per second; 0 (the default) is the display's rate.
    Q_PROPERTY(int maximumFrameRate READ maximumFrameRate WRITE setMaximumFrameRate NOTIFY maximumFrameRateChanged)
    // The part of the item the Mapbox logo and the attribution are laid out
    // in, as they are in the corners of the whole map by default (an empty
    // rectangle).  For a map that is partly out of sight: a display that is
    // round, or smaller than the map.  Mapbox's terms want both to be seen.
    Q_PROPERTY(QRectF overlayArea READ overlayArea WRITE setOverlayArea NOTIFY overlayAreaChanged)
    // The address the page reports as its own (the referrer of its requests).
    Q_PROPERTY(QUrl pageUrl READ pageUrl WRITE setPageUrl NOTIFY pageUrlChanged)
    // The file with the ICU data of the JavaScript engine (icudtl.dat).
    Q_PROPERTY(QString icuData READ icuData WRITE setIcuData NOTIFY icuDataChanged)
    // The font family the map draws Chinese, Japanese and Korean characters
    // with on its own (Mapbox GL JS's localIdeographFontFamily, "sans-serif"
    // by default).  Empty: those characters come from the style's glyphs like
    // all others, for a system without such a font.  Read when the map starts.
    Q_PROPERTY(QString localIdeographFontFamily READ localIdeographFontFamily WRITE setLocalIdeographFontFamily
                   NOTIFY localIdeographFontFamilyChanged)
    // {fps, frameMs, worstMs} of the last second in which the map drew, and
    // {scriptMs, presentMs} of its last frame.
    Q_PROPERTY(QVariantMap stats READ stats NOTIFY statsChanged)

public:
    explicit MapboxGLMap(QQuickItem *parent = nullptr);
    ~MapboxGLMap() override;

    QGeoCoordinate center() const { return m_center; }
    double zoomLevel() const { return m_zoomLevel; }
    double bearing() const { return m_bearing; }
    double tilt() const { return m_tilt; }
    QString styleUrl() const { return m_styleUrl; }
    bool isMapReady() const { return m_mapReady; }
    QUrl library() const { return m_library; }
    void setLibrary(const QUrl &url);
    QUrl styleSheet() const { return m_styleSheet; }
    void setStyleSheet(const QUrl &url);
    QString accessToken() const { return m_accessToken; }
    void setAccessToken(const QString &token);
    bool isInteractive() const { return m_interactive; }
    void setInteractive(bool interactive);
    int maximumFrameRate() const { return m_maximumFrameRate; }
    // What the frames are paced at: the display's rate, or the lower maximum.
    int frameRate() const;
    void setMaximumFrameRate(int framesPerSecond);
    QRectF overlayArea() const { return m_overlayArea; }
    void setOverlayArea(const QRectF &area);
    QUrl pageUrl() const { return m_pageUrl; }
    void setPageUrl(const QUrl &url);
    QString icuData() const { return m_icuData; }
    void setIcuData(const QString &path);
    QString localIdeographFontFamily() const { return m_localIdeographFontFamily; }
    void setLocalIdeographFontFamily(const QString &family);
    QVariantMap stats() const { return m_stats; }

    // The frame shown last with the logo and attribution on it.  For tests.
    Q_INVOKABLE bool saveFrame(const QString &path);

public slots:
    void setCenter(const QGeoCoordinate &center);
    void setZoomLevel(double zoom);
    void setBearing(double bearing);
    void setTilt(double tilt);
    // The centre, the zoom and the bearing at once.
    void jumpTo(const QGeoCoordinate &center, double zoom, double bearing);
    void setStyleUrl(const QString &url);

    QGeoCoordinate toCoordinate(const QPointF &screenPos) const;
    QPointF fromCoordinate(const QGeoCoordinate &coordinate) const;

    // For gestures: the map follows a finger that moved by `offset`; zooms by
    // a factor, or turns to a bearing, around a point of the item.
    void pan(const QPointF &offset);
    void scale(double scaleFactor, const QPointF &center);
    void rotate(double degrees, const QPointF &center);

    // The camera and the data of one source change in the same frame.
    void jumpToWithSource(const QGeoCoordinate &center, double bearing, const QString &sourceId, const QVariantMap &sourceData);

    void addSource(const QString &id, const QVariantMap &params);
    void updateSource(const QString &id, const QVariantMap &params);
    void removeSource(const QString &id);
    bool sourceExists(const QString &id) const;

    void addLayer(const QString &id, const QVariantMap &params, const QString &before = QString());
    void removeLayer(const QString &id);
    bool layerExists(const QString &id) const;
    bool setLayoutProperty(const QString &layerId, const QString &property, const QVariant &value);
    bool setPaintProperty(const QString &layerId, const QString &property, const QVariant &value);
    void setFilter(const QString &layerId, const QVariant &filter);

    QVariantList queryRenderedFeatures(const QPointF &point, const QVariantList &layerIds = {});
    QVariantList queryRenderedFeatures(const QRectF &rect, const QVariantList &layerIds = {});

    void addImage(const QString &id, const QString &imagePath);
    void removeImage(const QString &id);

    // Any method of the map of Mapbox GL JS (mapboxgl.Map): flyTo, fitBounds,
    // setFeatureState, setConfigProperty, setTerrain, getStyle, ...  The
    // arguments are data (numbers, texts, lists, objects), in a list.
    // call() waits for the map and returns what the method returned, as data:
    // a position is [lng, lat], bounds are [[west, south], [east, north]], a
    // point is {x, y}; what is not data (the map itself, a source) is
    // undefined.  It returns undefined until the map is ready.
    // invoke() returns at once and the method runs on the map's thread; what
    // goes wrong there is reported with errorOccurred.
    QVariant call(const QString &method, const QVariantList &arguments = {});
    void invoke(const QString &method, const QVariantList &arguments = {});

    // The events of the map of this type (map.on(type) of Mapbox GL JS), or
    // those of one of its layers, arrive as mapEvent from now on, until
    // off().  The item keeps them when the map starts again.  The events of
    // the pointer (click, mousemove, touchstart, ...) need `interactive`.
    void on(const QString &type, const QString &layerId = QString());
    void off(const QString &type, const QString &layerId = QString());

signals:
    void centerChanged(const QGeoCoordinate &center);
    void zoomLevelChanged(double zoomLevel);
    void bearingChanged(double bearing);
    void tiltChanged(double tilt);
    void styleUrlChanged(const QString &styleUrl);
    void mapReadyChanged(bool mapReady);
    void libraryChanged();
    void styleSheetChanged();
    void accessTokenChanged();
    void interactiveChanged();
    void maximumFrameRateChanged();
    void overlayAreaChanged();
    void pageUrlChanged();
    void icuDataChanged();
    void localIdeographFontFamilyChanged();
    void statsChanged();
    // An error of the map or of its page, or a failure to start.
    void errorOccurred(const QString &message);
    // The user followed a link of the attribution or pressed the logo.
    void linkActivated(const QUrl &url);
    // An event asked for with on().  `event` has what the event of Mapbox GL
    // JS has as data: `point` (a point of the item) and `coordinate` for an
    // event of the pointer, `features` for one of a layer (as
    // queryRenderedFeatures returns them), `points` and `coordinates` for a
    // touch, and its plain values (`sourceId`, `dataType`, `id`, ...).
    void mapEvent(const QString &type, const QString &layerId, const QVariantMap &event);

protected:
    void componentComplete() override;
    void itemChange(ItemChange change, const ItemChangeData &value) override;
    void geometryChange(const QRectF &newGeometry, const QRectF &oldGeometry) override;
    QSGNode *updatePaintNode(QSGNode *node, UpdatePaintNodeData *) override;
    bool event(QEvent *event) override;

private:
    class Thread;
    void scheduleStart();
    void start();
    void stop();
    void watchWindow(QQuickWindow *window);
    void scheduleCameraSync();
    void handleMessage(const QVariantMap &data);
    void send(const char *method, const QVariantList &arguments);
    QVariant ask(const char *method, const QVariantList &arguments) const;
    void updateSceneVisible();

    QGeoCoordinate m_center{35.6812, 139.7671};
    double m_zoomLevel = 14, m_bearing = 0, m_tilt = 0;
    QString m_styleUrl, m_accessToken, m_icuData;
    QString m_localIdeographFontFamily{QStringLiteral("sans-serif")};
    QUrl m_library, m_styleSheet;
    QUrl m_pageUrl{QStringLiteral("http://localhost/")};
    QVariantMap m_stats;
    // What the scene graph showed, counted on its thread: frames of the map
    // that reached the scene, the longest time between two, and how many came
    // more than half a frame late.  Read and reset with every `stats`.
    QElapsedTimer m_shownTimer;
    std::shared_ptr<ewgl::SceneClock> m_sceneClock;
    unsigned m_shownTexture = 0;
    std::atomic<int> m_shownFrames{0}, m_shownLate{0}, m_shownWorstUs{0};
    // With EWGL_LOG, where a frame that did not reach the scene was held up:
    // the longest the GUI thread did not return to its loop, the longest
    // rendering of the scene, and the longest time between two swaps.
    QElapsedTimer m_guiTimer, m_renderTimer, m_swapTimer;
    std::atomic<int> m_guiLagUs{0}, m_renderUs{0}, m_swapUs{0};
    bool m_mapReady = false, m_interactive = false;
    int m_maximumFrameRate = 0;
    QRectF m_overlayArea;
    QList<std::pair<QString, QString>> m_listened; // what on() asked for: type, layer
    bool m_complete = false, m_startScheduled = false, m_failed = false, m_cameraSyncScheduled = false;
    QList<QMetaObject::Connection> m_windowConnections;
    std::unique_ptr<Thread> d;
};
