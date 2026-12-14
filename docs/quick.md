# Qt Quick の地図アイテム（MapboxGLMap）

無改造の Mapbox GL JS を、本ランタイム（V8）で動かし、Qt Quick のシーンに地図を表示するアイテムである。
SoW 6 節の Qt Quick 用アイテムの実装で、ソースは `runtime/quick/` にある。

- 記録日：2026-11-29（5 節と 6 節は 2026-11-30 に更新）
- 2026-11-28 までは、QtMultiProcessSystem の上で MapLibre と Qt WebEngine の地図と並べて比べる環境が、このリポジトリにあった。
  2026-11-29 に外した。その環境と、そこで測った 3 方式の値は、このリポジトリの履歴にも残していない。
- MapLibre GL JS も同じアイテムで動く。`library` と `styleSheet` に MapLibre GL JS のファイルを渡す（[compatibility.md](compatibility.md) 6 節）。
- `library` は、1 ファイルのビルド（`mapbox-gl.js`）でも、ES モジュールのビルド（`esm/mapbox-gl.js`、`maplibre-gl.mjs`）でもよい。
  モジュールのときは、それが import するファイルを隣から読むので、`library` はファイルでなければならない（Qt のリソースからは読めない）。
  `.mjs` はモジュールとして読み、そのほかは、通常のスクリプトとして構文が通らないときにモジュールとして読む（[compatibility.md](compatibility.md) 4.4 節）。
- Qt WebEngine との比較は、`tools/webengine-ref` と `tools/perf/` で行う（[performance.md](performance.md)、[rpi4.md](rpi4.md) 6 節）。

## 1. API

| 種類 | 名前 |
| --- | --- |
| プロパティ | `center`、`zoomLevel`、`bearing`、`tilt`、`styleUrl`、`mapReady` |
| カメラ | `pan`、`scale`、`rotate`、`jumpToWithSource` |
| ソース | `addSource`、`updateSource`、`removeSource`、`sourceExists` |
| レイヤー | `addLayer`、`removeLayer`、`layerExists`、`setLayoutProperty`、`setPaintProperty`、`setFilter` |
| そのほか | `toCoordinate`、`fromCoordinate`、`queryRenderedFeatures`、`addImage`、`removeImage` |
| Mapbox GL JS の任意のメソッドとイベント | `call`、`invoke`、`on`、`off`、シグナル `mapEvent` |
| 設定 | `library`、`styleSheet`、`accessToken`、`interactive`、`overlayArea`、`maximumFrameRate`、`stats` |

- `interactive` を真にすると、Mapbox GL JS 自身が入力（マウス、ホイール、キー、タッチ）を処理する。既定は偽である。
  地図が動いている間にも変えられる。
- `styleUrl` を変えると、スタイルを最初から作り直す。その間 `mapReady` は偽になり、アプリケーションが足したソースとレイヤーは消える。
  Mapbox GL JS には、今のスタイルとの差分だけを当てる方法もあるが、使っていない。
  差分で切り替えた場合、終わったことを知らせるイベントがなく、差分が空ならイベントが 1 つも来ないからである。
  そのため、スタイルを切り替えると、タイルは読み直される。
- `stats` は、フレームの集計である（3 節）。

### 1.1 Mapbox GL JS のメソッドとイベントを QML から使う

アイテムに専用のメソッドがない操作は、`call` と `invoke` で、地図（`mapboxgl.Map`）のメソッドを名前で呼ぶ。
地図のイベントは、`on` で指定したものがシグナル `mapEvent` として届く。

```qml
MapboxGLMap {
    id: map
    interactive: true
    onMapReadyChanged: if (mapReady) {
        on("click", "poi")       // レイヤー poi の上でのクリック
        on("moveend")            // 地図のイベント
    }
    onMapEvent: (type, layerId, event) => {
        if (type === "click")
            console.log(event.coordinate, event.features[0].properties.name)
    }
    function showAll() {
        invoke("fitBounds", [[[139.65, 35.68], [139.70, 35.71]], {padding: 40}])
        invoke("setFeatureState", [{source: "route", id: 1}, {selected: true}])
    }
    function visibleArea() { return call("getBounds") }     // [[西, 南], [東, 北]]
}
```

- **`call(method, arguments)`**：地図のスレッドを待ち、メソッドの戻り値を返す。`mapReady` が偽の間は `undefined` を返す。
- **`invoke(method, arguments)`**：待たずに戻る。メソッドは地図のスレッドで動き、失敗は `errorOccurred` で届く。
- **引数**：数、文字列、リスト、オブジェクトのリストで渡す。関数や、Mapbox GL JS のクラスのオブジェクトは渡せない。
- **戻り値**：データに直して返す。位置（`LngLat`）は `[経度, 緯度]`、範囲（`LngLatBounds`）は `[[西, 南], [東, 北]]`、点は `{x, y}`、地物は GeoJSON になる。
  データでないもの（地図自身を返すメソッド、ソース、DOM の要素、Promise）は `undefined` になる。
- **呼べるもの**：地図のメソッドだけである。名前が `_` で始まるものは呼べない。
  ソースのメソッド（`getSource(id).setData` など）や `mapboxgl` の関数は、この経路では呼べない（データの更新は `updateSource` で行う）。
- **`on(type, layerId)`、`off(type, layerId)`**：`layerId` を省くと地図のイベント、指定するとそのレイヤーのイベントになる。
  アイテムは指定を覚えていて、地図が作り直されたときに登録し直す。
- **`mapEvent(type, layerId, event)`**：`event` には、ポインターのイベントなら `point`（アイテムの中の点）と `coordinate`、レイヤーのイベントなら `features`（`queryRenderedFeatures` と同じ形）が入る。
  タッチには `points` と `coordinates` が、そのほかのイベントには、そのイベントが持つ数、文字列、真偽値（`sourceId`、`dataType`、`id` など）が入る。
- ポインターのイベント（`click`、`mousemove`、`touchstart` など）は、`interactive` が真のときだけ起きる。
  偽のときは、アイテムが入力を地図へ渡さないからである。
- `move` や `render` のように毎フレーム起きるイベントを `on` で指定すると、そのたびにスレッドをまたぐ通知が起きる。
  カメラの値は、プロパティ（`center`、`zoomLevel`、`bearing`、`tilt`）が追従するので、そちらを使う。
- `flyTo` や `easeTo` で動かした場合も、プロパティは追従する。

## 2. 作り

- **地図は専用のスレッドで動く。**
  Mapbox GL JS、Worker の管理、WebGL の呼び出しは、GUI スレッドでは行わない。
- 地図を変えるメソッドは、すぐに戻り、地図のスレッドで実行される。
- 地図に問い合わせるメソッド（`toCoordinate`、`fromCoordinate`、`sourceExists`、`layerExists`、`queryRenderedFeatures`）は、地図のスレッドの応答を待つ。
  地図が 1 フレームを描いている間は、その分だけ GUI スレッドが待つ。
- テクスチャは、ふつう 3〜4 枚を使う（上限は 8 枚）。
  WebGL は、これらのテクスチャに順に直接描く。
  シーングラフが表示中の 1 枚、描き終えてシーングラフが拾うのを待っているもの（2 枚まで）、GPU が描いている途中のものには、書き込まない。
  描き終えたフレームは、シーンの 1 フレームに 1 つずつ、順に渡す。
- フレームのコピーはない。
  ロゴと帰属表示は、描いた範囲だけの画像にして、シーングラフが地図の上に重ねる。
  画像を描き直すのは、帰属表示か地図の大きさが変わったときだけである（[rpi4.md](rpi4.md) 5 節）。
- WebGL の呼び出しは、地図のスレッドでは命令の列に書き込むだけで、GL のスレッドが実行する（[glthread.md](glthread.md)）。
- GPU が描き終えるのを、どのスレッドも止まって待たない（GL のスレッドがフェンスを置いて、後で確かめる）。
- GPU で描いている途中のフレームと、シーングラフがまだ受け取っていないフレームが合わせて 3 つあるときは、次のフレームを描き始めない。
  GPU が追いつかない機器で、画面に出ないフレームに GPU を使わないためである（[rpi4.md](rpi4.md) 7.1 節）。
- 地図のフレームが、シーングラフの画面の合成を GPU の上で待たせないようにする。
  合成が表示に間に合わなくなる見込みのときは、合成が GPU に入るのを待ってから、地図のフレームを GPU に渡す（[rpi4.md](rpi4.md) 7.4 節）。
  地図が重くても、画面のほかの部分の動きを止めないためである。
- 表示したフレームの深度とステンシルは捨てる。描画バッファは、WebGL の決まりどおり、表示した後にクリアする（[rpi4.md](rpi4.md) 7.3 節）。
- `overlayArea` で、ロゴと帰属表示を配置する範囲を、アイテムの中の矩形で指定できる。
  既定（空の矩形）は、地図の全体である。
  地図の一部しか見えない表示（円形の表示、地図より小さい表示）のためのものである。
- `maximumFrameRate` で、1 秒あたりのフレーム数に上限を付けられる。
  既定の 0 は、表示の周期（60 Hz の表示なら毎秒 60）である。
  上限を付けたとき、フレームはアプリケーションによるカメラの変更（`jumpToWithSource` と、カメラのプロパティ）に続いて描かれる。
  変更が来ない間だけ、タイマーが描く。
- V8 のヒープは、若い世代の上限を 2 MB にしてある（`runtime/engine/v8/engine_v8.cpp`）。
  ページと Worker 2 つで 3 つのヒープがあり、既定のままでは、約 70 MB のオブジェクトに約 190 MB を確保していた。
- `ewgl::tuneAllocator()`（`runtime/platform/allocator.h`）が、malloc の領域を 2 つに絞り、64 kB 以上の確保を `mmap` にする。
  アイテムが作られるときに呼ぶ。プロセス全体の設定で、glibc でなければ何もしない。`EWGL_ALLOCATOR=default` で無効にできる。
- ページに見せるシステムの値のうち、言語（`navigator.language`、`navigator.languages`）とプロセッサの数（`navigator.hardwareConcurrency`）は、Qt から取って渡す（`runtime/platform/qt/qtenvironment.h`）。
  2026-12-02 までは、どちらも渡しておらず、言語は常に `en-US`、プロセッサの数は常に 1 だった。
  Mapbox GL JS は、地図の言語を `auto` にしたとき `navigator.language` を使う。
  Qt が返す言語のうち、文字体系の付いたもの（`ja-Jpan-JP`）は除き、ブラウザーと同じ形（`ja-JP`、`ja`）だけを渡す。
- ランタイム自身のスクリプトのうち、WebGL の定数（629 個）をクラスとプロトタイプに定義する処理に、開発機で 25〜40 ms かかっていた。
  V8 は、プロパティを 1 個足すたびにオブジェクトの形を作り直す。先に辞書の形にしてから足すようにして、4〜9 ms になった。
  プロトタイプを先に辞書の形にすると、コンストラクターへの定義が逆に 50〜90 ms かかるので、コンストラクターを先に定義する。
- Qt は、プロセスの最初の HTTP の要求のときに、TLS の初期化、システムの CA 証明書の読み込み、プロキシの問い合わせを、要求を出したスレッドで行う。
  開発機で合わせて約 0.1 秒かかり、地図のスレッドが最初のフレームの前に止まっていた。
  これを、エンジンの用意と並行して、別のスレッドで先に行う（`runtime/platform/qt/qthttpclient.cpp`）。
  開発機では、地図の生成から最初の描画までが 123〜213 ms から 65〜104 ms になった。Raspberry Pi 4 では、まだ測っていない。
- **コードキャッシュ**：V8 がスクリプトをコンパイルした結果を、利用者のキャッシュのディレクトリ（`ewgl/code`）に保存し、次の起動で読む。
  キーはスクリプトの中身である。V8 の版やフラグが違うデータは V8 が受け付けず、壊れたファイルはランタイムが受け付けない。どちらの場合も、普通にコンパイルして保存し直す。
  ファイルは信頼できるものとして読むので、ディレクトリは利用者だけが書ける場所にする。
- **HTTP のキャッシュ**：応答を、HTTP の決まり（`Cache-Control`、`ETag`）に従って、利用者のキャッシュのディレクトリ（`ewgl/http`）に保存する。
  応答を使うのは、本体を取得してから 30 日までで、過ぎたものは消す。Mapbox の規約が地図データのキャッシュに付けている上限である（[research/licenses.md](research/licenses.md) 3.6 節）。
  保存するときの名前では、アクセストークンをそのハッシュに置き換える（トークンはディスクに書かない）。
  Mapbox のタイルの URL に付く `sku` は、地図ごとに変わるので、名前から除く。Mapbox GL JS がブラウザーで自分のキャッシュに使う規則と同じである。
  使われないまま上限を過ぎたファイルは、起動の 30 秒後に、専用のスレッドが 1 回だけ探して消す。
  `localStorage` は、まだ保存しない。

ページの側（地図の生成と、メソッドの実行）は `runtime/quick/mapdriver.js` である。

点 1 つの GeoJSON ソースには、ドライバが `maxzoom: 15` を付ける（アプリケーションが `maxzoom` を指定したときは、そのまま）。
Mapbox GL JS は、GeoJSON ソースのデータが変わるたびに、そのソースのタイルをすべて Worker で作り直す。
自車のマーカーを 1 秒に 30 回動かすと、既定（ズーム 18 まで）では画面内の十数枚が毎回作り直され、走行中の処理の約半分を占めていた。
`maxzoom: 15` では 1 枚（まれに 4 枚）で済む。
点の位置は、ズーム 18 で 0.5 ピクセル、19 で 1 ピクセルの単位に丸められる。

## 3. デモと計測

`ewgl-quick-demo`（`examples/quick/`）は、`MapboxGLMap` と走行デモ（`NaviDemo.qml`）を 1 つのウィンドウに出す。

| 項目 | 値 |
| --- | --- |
| 表示 | 直径 1080 の円形。ウィンドウは 1080×1080 |
| 地図アイテム | 1080×1728。上端を表示に合わせるので、地図の中心（自車）は表示の下寄り（縦 864）になる |
| 傾き | なし |
| 案内中の視点 | ズーム 18、進行方向が上 |
| 概観の視点 | ズーム 16、北が上 |
| 走行 | 時速 60 km。表示の 1 フレームごとに、`jumpToWithSource` でカメラと自車を同時に動かす |
| スタイル | `DemoStyle.js`（Mapbox Streets v8 のタイルに、9 レイヤー） |

```sh
cmake -S . -B build/runtime -G Ninja
cmake --build build/runtime
MAPBOX_ACCESS_TOKEN=... build/runtime/ewgl-quick-demo --drive
```

`--grab FILE.png` は、地図を読み込んでから 5 秒後のウィンドウを保存して終わる。
起動 1 回が、地図の読み込み 1 回として課金の対象になる。
スタイルの JSON と URL にはトークンが入っているので、ログに出さない。

`stats` には、次の値が入る。

| 値 | 内容 |
| --- | --- |
| `fps`、`frameMs`、`worstMs`、`medianMs` | ページが `render` イベントの間隔から数えた値 |
| `late`、`stepJitter` | ページの側での遅れの数と、1 フレームごとの移動量のばらつき（標準偏差÷平均） |
| `shownFrames`、`shownLate`、`shownWorstMs` | シーングラフに届いたフレームの数、半フレーム以上遅れた数、最大の間隔 |

計測のための環境変数がある。

| 環境変数 | 内容 |
| --- | --- |
| `EWGL_LOG` | ランタイムのログを出す。起動の各段階の時刻、60 フレームごとの時間と、10 秒ごとのメモリ（ページと Worker ごとのヒープ、WebGL のバッファ、malloc の使用量）。値が `net` なら、通信も 1 行ずつ出す。`stats` に `guiLagMs`、`renderMs`、`swapMs` も入る |
| `EWGL_PROFILE_DIR` | 終了のときに、ページと Worker ごとの V8 の CPU プロファイル（`.cpuprofile`）を、このディレクトリへ書く |
| `EWGL_V8_FLAGS` | V8 へ渡すフラグ。`--perf-basic-prof` で、`perf` が JIT のコードに名前を付けられる |
| `EWGL_CODE_CACHE` | コードキャッシュの場所。`off` で使わない |
| `EWGL_HTTP_CACHE` | HTTP のキャッシュの場所。`off` で使わない |
| `EWGL_HTTP_CACHE_MB` | HTTP のキャッシュの大きさの上限（既定は 200） |
| `EWGL_HTTP_CACHE_DAYS` | 応答を使う日数。30 より短くできる（長くはできない） |
| `EWGL_FRAME_TRACE` | フレームごとに、各段の時間を 1 行ずつ出す（[rpi4.md](rpi4.md) 7.3 節） |
| `EWGL_GLQUEUE_STATS` | GL のスレッドの待ちと、遅い呼び出しを 1 秒ごとに出す（[glthread.md](glthread.md) 4 節） |

`perf` は、`perf record -e cpu-clock:u -g --user-callchains -p <pid>` で、`perf_event_paranoid` が 2 のままプロセスに接続できる。
`perf report` には `--no-inline` を付ける（付けないと、V8 のデバッグ情報の展開で止まる）。

## 4. 共有ライブラリ用の V8

アイテムをプラグイン（共有ライブラリ）に入れるときは、`v8_monolithic_for_shared_library = true` でビルドした V8（`third_party/v8-build/v8/out/shared`）をリンクする。
実行ファイル用のビルド（`out/mono`）は、スレッド局所変数の再配置のために、共有ライブラリへリンクできない。
`tools/build-v8.sh` は、既定で両方を、ポインターの圧縮を使う設定でビルドする（`out/mono-pc` と `out/shared-pc`。[rpi4.md](rpi4.md) 11.3 節）。
圧縮を使うかどうかは、V8 とランタイムで揃える。CMake が V8 の `args.gn` を読んで揃えるので、手で指定するものはない。
共有ライブラリ用の圧縮ありのビルド（`out/shared-pc`）は、ビルドしただけで、プラグインにリンクして動かしてはいない。
CMake のターゲットは `v8-shared` である。

## 5. 確かめたこと

| 確かめたこと | 条件 |
| --- | --- |
| `MapboxGLMap` が、Qt Quick のシーンに地図を表示する。円形の表示、経路、自車、案内中の視点での走行、ロゴと帰属表示 | `ewgl-quick-demo`、開発機（Mesa）と Raspberry Pi 4（eglfs）。シーンを取り込んだ画像 |
| `fromCoordinate` で、地図の中心が (540, 864) に返る。`layerExists` が真を返す | `ewgl-quick-demo`、開発機 |
| 走行中のフレームの値 | Raspberry Pi 4（[rpi4.md](rpi4.md)） |
| 1 つのウィンドウに置いた 2 つの `MapboxGLMap` が、それぞれのスタイルを表示する。片方への操作が、もう片方に影響しない | `ewgl-quick-check`、開発機と Raspberry Pi 4。ウィンドウの画素 |
| `queryRenderedFeatures`（点と矩形）、`setFilter`、`addImage` と `removeImage`、`addSource` と `addLayer` とその削除 | 同上。画素と戻り値 |
| `call`：数（`getZoom`）、範囲（`getBounds`）、点（`project`）、オブジェクト（`getStyle`）が戻る。地図を返すメソッドと、`_` で始まる名前は `undefined` になる | 同上。QML の式から呼んだ |
| `invoke`：`setPaintProperty` で色が変わり、`getPaintProperty` で読める。ない名前のメソッドと、Mapbox GL JS が断った呼び出しは `errorOccurred` になる | 同上。画素と戻り値 |
| `on`、`off`：`easeTo` のあとに `moveend` が届き、`center` が動いた先になる。レイヤーの上のクリックが、地物、点、座標とともに届く。レイヤーの外のクリックと、`off` のあとは届かない | 同上。クリックはプログラムが作った |
| `styleUrl` の切り替え。`mapReady` が偽になってから真に戻り、新しいスタイルが表示される | 同上 |
| アイテムの大きさを実行中に変える。地図の中心がアイテムの中心に移り、図形の大きさは変わらない | 同上 |
| タッチの 1 本指の移動、2 本指のピンチと回転で、地図が動く | 同上。イベントはプログラムが作った。タッチパネルは使っていない |
| 1 つのウィンドウに置いた 3 つの `MapboxGLMap` が、それぞれのスタイルを表示する | `ewgl-quick-check life`、開発機と Raspberry Pi 4。ウィンドウの画素 |
| アイテムを非表示にしてから表示に戻す。非表示の間に変えたフィルターが、表示に戻ったときに反映されている。10 回続けて切り替えた後も表示される | 同上 |
| ウィンドウを隠してから表示に戻す（3 回）。隠している間に変えたフィルターが反映されている | 同上 |
| 動いている 2 つの地図の間で、地図を消す。作って消すことを繰り返す。読み込みの途中で消す。残りの地図は変わらない | 同上。繰り返しは、開発機で 24 回、Raspberry Pi 4 で 4 回 |
| 作って消すことを繰り返しても、malloc が渡しているメモリ、スレッドの数、開いているファイルの数が増えない | 同上。開発機では 24 回で 67.4 MB から 67.9 MB、スレッドは 66 のまま |
| Streets（タイル、グリフ、画像をネットワークから取るスタイル）の地図を、作って消すことを繰り返す。読み込みが続いているうちに消す回と、ほぼ読み終えてから消す回を交互に行う。メモリ、スレッド、ファイルが増えず、エラーも出ない | 同上。開発機で 12 回（malloc が渡しているメモリは 68.7 MB から 68.9 MB）、Raspberry Pi 4 で 8 回（54.6 MB から 54.7 MB） |
| 地図が動いているまま、また読み込みの途中のまま、プロセスが終わる | 同上。終了コードで確かめた |

`ewgl-quick-check`（`tests/quick/main.cpp`）は、2 つの地図からタッチまでの 5 行を 1 回の実行で確かめる。
スタイルは背景と GeoJSON の図形だけで、タイルを取得しない。
トークンが要り、1 回の実行が地図の読み込み 2 回になるので、`ctest` には入れていない。

```sh
MAPBOX_ACCESS_TOKEN=... build/runtime/ewgl-quick-check
```

`ewgl-quick-check life` は、3 つの地図から後ろの 7 行を確かめる。
作って消す回数は、引数で変えられる（既定は 8 回）。背景と図形だけのスタイルと Streets で、その回数ずつ繰り返す。
1 回の実行が、回数の 2 倍に 7 を足した数の地図の読み込みになる。
`--own-context` を付けると、アプリケーションが `Qt::AA_ShareOpenGLContexts` を設定しない場合（地図がウィンドウのシーングラフのコンテキストとテクスチャを共有する場合）を確かめる。開発機では、この場合も通った。

```sh
MAPBOX_ACCESS_TOKEN=... build/runtime/ewgl-quick-check life 8
```

この確認で、不具合を 3 つ見つけて直した。

- `interactive` を地図ができた後で真にしても、Mapbox GL JS が入力を処理しなかった（2026-11-29）。
- `styleUrl` を切り替えると `mapReady` が偽のままになり、地図に問い合わせるメソッドがすべて空の値を返した（2026-11-29）。
- 地図を消しても、その地図が OpenGL ES に作ったバッファ、テクスチャ、プログラムが消えなかった（2026-11-30）。
  背景と図形だけの地図でも、作って消すたびに、malloc が渡しているメモリが約 2.5 MB 増えていた。GPU の側のメモリも残っていたと考えられるが、測っていない。
  地図のコンテキストは、シーンのコンテキストとテクスチャを共有している。共有していると、地図のコンテキストを破棄しても、中のオブジェクトは残る。
  コンテキストを終えるときに、名前を指定して消すようにした（[glthread.md](glthread.md) 2.8 節）。
  WebGL のコンテキストが失われて作り直されるときにも、同じことが起きていた。

プロセス全体のメモリ（PSS）は、作って消すたびに数 MB ずつ動く。
開発機の 24 回では、410 MB から 458 MB まで増えた後、22 回目に 349 MB まで下がった。
この間、malloc が渡しているメモリは変わらず、malloc がシステムから取って持っているメモリは 102 MB から 150 MB に増えた。
22 回目に下がった理由は調べていない。
そのため、増え続けるかどうかは、PSS ではなく、malloc が渡しているメモリで判定している。

## 6. 限界と未確認

- `MapboxGLMap` は、`QOffscreenSurface` を GL のスレッドで使う。
  Raspberry Pi 4 の eglfs では動いた。ほかの機器の eglfs では確かめていない。
- 地図の生成と破棄の確認（5 節）で見ているのは、malloc が渡しているメモリ、スレッド、ファイルである。
  GPU の側のメモリが増えないことは、測っていない。
- Raspberry Pi 4 では、`ewgl-quick-check life` の終了時に Qt が `QThreadStorage: Thread ... exited after QThreadStorage 1 destroyed` と 1 行出す。
  試験は通る。どのスレッドが出しているかは調べていない。
- 読み込みの途中で地図を消すと、Qt が `qt.network.http2: ... Upload device destroyed while uploading` と出すことがある。
  Mapbox GL JS が送る POST の途中で接続を閉じたときの表示で、試験は通る。
- **地形（terrain）を使う地図では、ラスターのレイヤーに `"raster-fade-duration": 0` を指定するとよい。**
  Mapbox GL JS は、地形のとき、地図をテクスチャに描いてから地面に貼り、普段はそのテクスチャを使い回す。
  ラスターのタイルがフェード表示の途中だと使い回しをやめるので、動かしている間は、新しいタイルが届くたびに全部のテクスチャを描き直す。
  別のプロジェクトの機器（Synaptics SL1680、PowerVR、1920×1080、ラスター 3 層）では、毎秒 30.6 フレームだった地図が、この指定で 51.8 フレームになった（地形なしでは 56.1）。
  開発機での再現では、テクスチャを描き直すフレームが 64% から 0% になった。
- `ewgl-quick-check life` が、開発機（Wayland）で「ウィンドウを隠して戻す」の 3 回目のあとに止まることがあった（2026-12-03 の深夜、4 回中 4 回）。
  メインのスレッドは `QQuickWindow::grabWindow()` の中で、シーンを描くスレッドを待っていた。
  V8 が圧縮ありでも圧縮なしでも同じで、同じコードは 1 時間ほど前には通っていた。
  描くスレッドが何を待っていたか（コンポジターからのフレームの通知など）は、確かめていない。
  止まった 4 回は、どれも同じ機械で V8 をビルドしている最中だった。
  ビルドが終わったあとの 1 回は、最後まで通った（失敗 0）。
  ビルドの負荷が関わっているかどうかは、確かめていない。
- アイテムを別のウィンドウへ移した場合は、確かめていない。
- タッチは、プログラムが作ったイベントで確かめた。実機のタッチパネルでは確かめていない。
  アイテムがウィンドウの隅にないとき、タッチの位置がアイテムの置き場所のぶんずれていた（2026-12-03 に直した）。
  入力の層が、アイテムの中の位置ではなくウィンドウの中の位置を読んでいたためである。ピンチと回転の中心がずれ、タップが外れた。1 本指の移動は、動いた量だけを使うので動いていた。
  採用先の機器（Qt 6.8、eglfs、仮のマルチタッチの機器）で見つかり、そこでは直したあとにピンチ、回転、タップ、2 本指での傾きが動いたと報告を受けた。
  `ewgl-quick-check` は、ピンチのあとに地図の中心が動かないことを確かめるようにした（直す前は、x が 400 のアイテムで 200 画素動いた）。
  2 本指で傾ける操作は確かめていない。
- タイルを使うスタイルどうしの切り替え（昼と夜など）は、確かめていない。
- アイテムの `setLayoutProperty` と `setPaintProperty` は、デモが使っているだけで、値を確かめるテストはない（`invoke` を通した `setPaintProperty` は確かめた）。
- `call` と `invoke` で確かめたメソッドは、5 節に挙げたものだけである。
  Mapbox GL JS の地図のメソッドを 1 つずつ確かめてはいない。
- マーカーとポップアップ（`mapboxgl.Marker`、`mapboxgl.Popup`）は、`call` では作れない。DOM の部品で、今は表示もされない（[compatibility.md](compatibility.md) 3.3 節）。
- `call`、`invoke`、`on`、`mapEvent` は、Raspberry Pi 4 では確かめていない。
- レイヤーの多いスタイルでの値は、Streets v12（137 レイヤー）の走行を `ewgl-run` で測った（[rpi4.md](rpi4.md) 9 節）。
  `MapboxGLMap` を通る経路では、Streets の走行を測っていない。
