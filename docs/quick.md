# Qt Quick の地図アイテム（MapboxGLMap）

無改造の Mapbox GL JS を、本ランタイム（V8）で動かし、Qt Quick のシーンに地図を表示するアイテムである。
SoW 6 節の Qt Quick 用アイテムの実装で、ソースは `runtime/quick/` にある。

- 記録日：2026-11-29
- 2026-11-28 までは、QtMultiProcessSystem の上で MapLibre と Qt WebEngine の地図と並べて比べる環境が、このリポジトリにあった。
  2026-11-29 に外した。その環境と、そこで測った 3 方式の値は、このリポジトリの履歴にも残していない。
- Qt WebEngine との比較は、`tools/webengine-ref` と `tools/perf/` で行う（[performance.md](performance.md)、[rpi4.md](rpi4.md) 6 節）。

## 1. API

| 種類 | 名前 |
| --- | --- |
| プロパティ | `center`、`zoomLevel`、`bearing`、`tilt`、`styleUrl`、`mapReady` |
| カメラ | `pan`、`scale`、`rotate`、`jumpToWithSource` |
| ソース | `addSource`、`updateSource`、`removeSource`、`sourceExists` |
| レイヤー | `addLayer`、`removeLayer`、`layerExists`、`setLayoutProperty`、`setPaintProperty`、`setFilter` |
| そのほか | `toCoordinate`、`fromCoordinate`、`queryRenderedFeatures`、`addImage`、`removeImage` |
| 設定 | `library`、`styleSheet`、`accessToken`、`interactive`、`overlayArea`、`maximumFrameRate`、`stats` |

- `interactive` を真にすると、Mapbox GL JS 自身が入力（マウス、ホイール、キー、タッチ）を処理する。既定は偽である。
  地図が動いている間にも変えられる。
- `styleUrl` を変えると、スタイルを最初から作り直す。その間 `mapReady` は偽になり、アプリケーションが足したソースとレイヤーは消える。
  Mapbox GL JS には、今のスタイルとの差分だけを当てる方法もあるが、使っていない。
  差分で切り替えた場合、終わったことを知らせるイベントがなく、差分が空ならイベントが 1 つも来ないからである。
  そのため、スタイルを切り替えると、タイルは読み直される。
- `stats` は、フレームの集計である（3 節）。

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
- `mbrt::tuneAllocator()`（`runtime/platform/allocator.h`）が、malloc の領域を 2 つに絞り、64 kB 以上の確保を `mmap` にする。
  アイテムが作られるときに呼ぶ。プロセス全体の設定で、glibc でなければ何もしない。`MBRT_ALLOCATOR=default` で無効にできる。

ページの側（地図の生成と、メソッドの実行）は `runtime/quick/mapdriver.js` である。

点 1 つの GeoJSON ソースには、ドライバが `maxzoom: 15` を付ける（アプリケーションが `maxzoom` を指定したときは、そのまま）。
Mapbox GL JS は、GeoJSON ソースのデータが変わるたびに、そのソースのタイルをすべて Worker で作り直す。
自車のマーカーを 1 秒に 30 回動かすと、既定（ズーム 18 まで）では画面内の十数枚が毎回作り直され、走行中の処理の約半分を占めていた。
`maxzoom: 15` では 1 枚（まれに 4 枚）で済む。
点の位置は、ズーム 18 で 0.5 ピクセル、19 で 1 ピクセルの単位に丸められる。

## 3. デモと計測

`mbgl-quick`（`examples/quick/`）は、`MapboxGLMap` と走行デモ（`NaviDemo.qml`）を 1 つのウィンドウに出す。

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
MAPBOX_ACCESS_TOKEN=... build/runtime/mbgl-quick --drive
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
| `MBGL_LOG` | ランタイムのログを出す。60 フレームごとの時間と、10 秒ごとのヒープ（ページと Worker ごと）。値が `net` なら、通信も 1 行ずつ出す。`stats` に `guiLagMs`、`renderMs`、`swapMs` も入る |
| `MBGL_PROFILE_DIR` | 終了のときに、ページと Worker ごとの V8 の CPU プロファイル（`.cpuprofile`）を、このディレクトリへ書く |
| `MBGL_V8_FLAGS` | V8 へ渡すフラグ。`--perf-basic-prof` で、`perf` が JIT のコードに名前を付けられる |
| `MBRT_FRAME_TRACE` | フレームごとに、各段の時間を 1 行ずつ出す（[rpi4.md](rpi4.md) 7.3 節） |
| `MBRT_GLQUEUE_STATS` | GL のスレッドの待ちと、遅い呼び出しを 1 秒ごとに出す（[glthread.md](glthread.md) 4 節） |

`perf` は、`perf record -e cpu-clock:u -g --user-callchains -p <pid>` で、`perf_event_paranoid` が 2 のままプロセスに接続できる。
`perf report` には `--no-inline` を付ける（付けないと、V8 のデバッグ情報の展開で止まる）。

## 4. 共有ライブラリ用の V8

アイテムをプラグイン（共有ライブラリ）に入れるときは、`v8_monolithic_for_shared_library = true` でビルドした V8（`third_party/v8-build/v8/out/shared`）をリンクする。
実行ファイル用のビルド（`out/mono`）は、スレッド局所変数の再配置のために、共有ライブラリへリンクできない。
`tools/build-v8.sh` は、既定で両方をビルドする。
CMake のターゲットは `v8-shared` である。

## 5. 確かめたこと

| 確かめたこと | 条件 |
| --- | --- |
| `MapboxGLMap` が、Qt Quick のシーンに地図を表示する。円形の表示、経路、自車、案内中の視点での走行、ロゴと帰属表示 | `mbgl-quick`、開発機（Mesa）と Raspberry Pi 4（eglfs）。シーンを取り込んだ画像 |
| `fromCoordinate` で、地図の中心が (540, 864) に返る。`layerExists` が真を返す | `mbgl-quick`、開発機 |
| 走行中のフレームの値 | Raspberry Pi 4（[rpi4.md](rpi4.md)） |
| 1 つのウィンドウに置いた 2 つの `MapboxGLMap` が、それぞれのスタイルを表示する。片方への操作が、もう片方に影響しない | `mbrt-quick-check`、開発機と Raspberry Pi 4。ウィンドウの画素 |
| `queryRenderedFeatures`（点と矩形）、`setFilter`、`addImage` と `removeImage`、`addSource` と `addLayer` とその削除 | 同上。画素と戻り値 |
| `styleUrl` の切り替え。`mapReady` が偽になってから真に戻り、新しいスタイルが表示される | 同上 |
| アイテムの大きさを実行中に変える。地図の中心がアイテムの中心に移り、図形の大きさは変わらない | 同上 |
| タッチの 1 本指の移動、2 本指のピンチと回転で、地図が動く | 同上。イベントはプログラムが作った。タッチパネルは使っていない |

`mbrt-quick-check`（`tests/quick/main.cpp`）は、上の 5 行を 1 回の実行で確かめる。
スタイルは背景と GeoJSON の図形だけで、タイルを取得しない。
トークンが要り、1 回の実行が地図の読み込み 2 回になるので、`ctest` には入れていない。

```sh
MAPBOX_ACCESS_TOKEN=... build/runtime/mbrt-quick-check
```

この確認で、不具合を 2 つ見つけて直した（2026-11-29）。

- `interactive` を地図ができた後で真にしても、Mapbox GL JS が入力を処理しなかった。
- `styleUrl` を切り替えると `mapReady` が偽のままになり、地図に問い合わせるメソッドがすべて空の値を返した。

## 6. 限界と未確認

- `MapboxGLMap` は、`QOffscreenSurface` を GL のスレッドで使う。
  Raspberry Pi 4 の eglfs では動いた。ほかの機器の eglfs では確かめていない。
- 地図を 3 つ以上置いた場合と、地図を実行中に作ったり消したりした場合は、確かめていない。
- タッチは、プログラムが作ったイベントで確かめた。実機のタッチパネルでは確かめていない。
  2 本指で傾ける操作は確かめていない。
- タイルを使うスタイルどうしの切り替え（昼と夜など）は、確かめていない。
- `setLayoutProperty` と `setPaintProperty` は、デモが使っているだけで、値を確かめるテストはない。
- レイヤーの多い製品のスタイル（100 レイヤー以上）での値は、確かめていない。デモのスタイルは 9 レイヤーである。
