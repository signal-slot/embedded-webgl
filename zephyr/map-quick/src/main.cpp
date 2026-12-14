// map-quick: a MapboxGLMap filling a Qt Quick window, from data in the image
// and without a network: the bundle, its style sheet and a style of
// self-drawn shapes are Qt resources (map-quick.qrc).  No QML: the item is
// made here, so the firmware needs no QML import plugins.
//
// The access token comes from the build (MAP_QUICK_ACCESS_TOKEN_FILE, see
// CMakeLists.txt).  Without one Mapbox GL JS draws the map once and then
// clears it, as it does everywhere.

#include "platform/native/localdata.h"
#include "quick/mapboxglmap.h"

#include <QFile>
#include <QGeoCoordinate>
#include <QGuiApplication>
#include <QQmlParserStatus>
#include <QQuickWindow>
#include <QScreen>
#include <QTimer>

#include <cstdio>
#include <cstring>

#include <zephyr/kernel.h>
#include <zephyr/kernel/internal/mm.h>
#include <zephyr/sys/mem_stats.h>

// The two heaps the board's memory goes to (boards/*.conf): the libc malloc
// arena (V8, Qt, the map) and the kernel heap (the QThreads' stacks).
// Both count with CONFIG_SYS_HEAP_RUNTIME_STATS; the malloc one is declared
// in Zephyr's libc-internal sys_malloc.h, which is not on the include path.
extern "C" int malloc_runtime_stats_get(struct sys_memory_stats *stats);
extern "C" struct k_heap _system_heap;

static void printMemory()
{
    sys_memory_stats arena{}, kernel{};
    malloc_runtime_stats_get(&arena);
    sys_heap_runtime_stats_get(&_system_heap.heap, &kernel);
    const auto mib = [](size_t bytes) { return double(bytes) / (1024 * 1024); };
    std::printf("map-quick: memory malloc %.1f MiB used, %.1f peak, %.1f free; kernel heap %.1f used, %.1f peak, %.1f free\n",
                mib(arena.allocated_bytes), mib(arena.max_allocated_bytes), mib(arena.free_bytes),
                mib(kernel.allocated_bytes), mib(kernel.max_allocated_bytes), mib(kernel.free_bytes));
}

// Map data placed in memory when the firmware is started (tools/mkpack.py
// makes the block; kexec_zephyr's file@addr arguments put it here): the DDR
// above the 256 MiB GPU carveout (boards/*.overlay), which nothing else uses
// once Linux has handed the board over.  It reaches to the end of the 2 GiB.
constexpr uintptr_t localDataAddress = 0xb0000000;
constexpr uint64_t localDataRoom = 0x100000000ull - localDataAddress;

// Finds the block and installs it for the map's HTTP clients.  Returns the
// style to show from it, or an empty string when there is no usable block.
static QString installLocalData(ewgl::LocalData &data)
{
    // Mapped where the kernel finds room, not at the block's own address
    // (device_map's K_MEM_DIRECT_MAP): yakogl maps the GPU carveout from the
    // top of the kernel's address space down, over 0xb2000000-0xc2000000.
    uint8_t *header = nullptr;
    k_mem_map_phys_bare(&header, localDataAddress, 4096, K_MEM_CACHE_WB | K_MEM_PERM_RW);
    const auto *bytes = reinterpret_cast<const uint8_t *>(header);
    uint64_t size = 0;
    std::memcpy(&size, bytes + 16, sizeof size);
    const bool found = std::memcmp(bytes, "MBRTDATA", 8) == 0;
    k_mem_unmap_phys_bare(header, 4096);
    if (!found || size < 32 || size > localDataRoom) {
        std::printf("map-quick: no map data at 0x%lx\n", (unsigned long)localDataAddress);
        return {};
    }
    uint8_t *block = nullptr;
    k_mem_map_phys_bare(&block, localDataAddress, (size + 4095) & ~uint64_t(4095), K_MEM_CACHE_WB | K_MEM_PERM_RW);
    const int64_t start = k_uptime_get();
    const std::string problem = data.open(reinterpret_cast<const uint8_t *>(block), size);
    if (!problem.empty()) {
        std::printf("map-quick: map data at 0x%lx: %s\n", (unsigned long)localDataAddress, problem.c_str());
        return {};
    }
    std::printf("map-quick: map data at 0x%lx: %zu files, %.1f MiB, checked in %lld ms\n", (unsigned long)localDataAddress,
                data.fileCount(), double(data.size()) / (1024 * 1024), (long long)(k_uptime_get() - start));
    ewgl::LocalData::installed() = &data;
    const std::string style = std::string(ewgl::LocalData::urlPrefix) + "style.json";
    return data.find(style) ? QString::fromStdString(style) : QString();
}

#if __has_include("map_quick_token.h")
#include "map_quick_token.h" // MAP_QUICK_ACCESS_TOKEN, generated from MAP_QUICK_ACCESS_TOKEN_FILE
#else
#define MAP_QUICK_ACCESS_TOKEN ""
#endif

#ifdef MAP_QUICK_GL_TRACE
#include <cstdint>
// yakogl's call tracer: a console line for each of the first N GL/EGL entry points.
extern "C" uint32_t yakogl_trace_log_first;
#endif

int main(int argc, char **argv)
{
#ifdef MAP_QUICK_GL_TRACE
    yakogl_trace_log_first = MAP_QUICK_GL_TRACE;
#endif
    // No Qt::AA_ShareOpenGLContexts: it makes a global share context next to
    // the scene graph's, and yakogl builds hold two GL contexts by default
    // (YAKOGL_MAX_CONTEXTS). The map shares with the scene graph's context.
    QQuickWindow::setGraphicsApi(QSGRendererInterface::OpenGL);
    QGuiApplication app(argc, argv);
    std::printf("map-quick: start\n");

    QFile styleFile(QStringLiteral(":/map/style.json"));
    if (!styleFile.open(QIODevice::ReadOnly)) {
        std::printf("map-quick: no style in the resources\n");
        return 1;
    }
    // The map data placed in memory if there is any, else the shapes in the resources.
    ewgl::LocalData localData;
    QString style = installLocalData(localData);
    if (style.isEmpty())
        style = QStringLiteral("data:application/json;base64,") + QString::fromLatin1(styleFile.readAll().toBase64());

    QQuickWindow window;
    window.setColor(Qt::black);
    if (const QScreen *screen = window.screen())
        window.resize(screen->size());
    else
        window.resize(1024, 600);

    // The item starts the map once its properties are set, at
    // componentComplete(); made without QML, it is told so here, the way
    // the QML engine does it.
    auto *map = new MapboxGLMap(window.contentItem());
    QQmlParserStatus *status = map; // the interface QML calls (public there)
    status->classBegin();
    map->setSize(window.size());
    QObject::connect(&window, &QWindow::widthChanged, map, [map](int width) { map->setWidth(width); });
    QObject::connect(&window, &QWindow::heightChanged, map, [map](int height) { map->setHeight(height); });
    map->setLibrary(QUrl(QStringLiteral("qrc:/map/mapbox-gl.js")));
    map->setStyleSheet(QUrl(QStringLiteral("qrc:/map/mapbox-gl.css")));
    map->setAccessToken(QString::fromLatin1(MAP_QUICK_ACCESS_TOKEN));
    map->setStyleUrl(style);
    // Qt on Zephyr has no font with Chinese, Japanese or Korean characters:
    // they come from the style's glyphs, as the Latin ones do.
    map->setLocalIdeographFontFamily(QString());
    map->setCenter(QGeoCoordinate(35.685, 139.74));
    map->setZoomLevel(11.6);
    status->componentComplete();

    QObject::connect(map, &MapboxGLMap::mapReadyChanged, [](bool ready) { std::printf("map-quick: map ready %d\n", int(ready)); });
    QObject::connect(map, &MapboxGLMap::errorOccurred, [](const QString &message) { std::printf("map-quick: error: %s\n", qPrintable(message)); });
    QObject::connect(map, &MapboxGLMap::statsChanged, [map] {
        const QVariantMap stats = map->stats();
        std::printf("map-quick: stats");
        for (auto it = stats.cbegin(); it != stats.cend(); ++it)
            std::printf(" %s=%s", qPrintable(it.key()), qPrintable(it.value().toString()));
        std::printf("\n");
    });

    QTimer memoryTimer;
    QObject::connect(&memoryTimer, &QTimer::timeout, &printMemory);
    memoryTimer.start(10000);
    printMemory();

    window.showFullScreen();
    return app.exec();
}
