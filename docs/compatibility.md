# 互換性：動くもの、動かないもの

このランタイムで無改造の Mapbox GL JS を動かしたときに、何が動き、何が動かないかをまとめる。
SoW の Phase 1 受入基準「既知の未対応 API と未対応機能を文書化している」に対応する文書である。

- 更新日：2026-11-21（Phase 1 の手順 6 まで）
- 対象：Mapbox GL JS 3.35.0、V8 15.2、Qt 6.11.3、x86_64 Linux（Wayland、Mesa の OpenGL ES 3.2）
- 設計は [architecture.md](architecture.md)、API の使用状況の調査は [research/](research/) にある。

## 1. 要点

- **ベクタータイルの地図は、表示と操作ができる。**
  Mapbox Streets v12 で、初回描画、ドラッグによるパン、ホイールによるズームを確かめた。
- **地図の上に DOM で作られるものは、表示されない。**
  マーカー、ポップアップ、ナビゲーションなどのコントロールである。
  ロゴと帰属表示だけは、ランタイムが DOM の状態を読み、Qt の側で描く。
- **Mapbox GL JS が使わない Web API は、多くを実装していない。**
  アプリケーションのスクリプトが使う API は、4 節の表で確かめる必要がある。
- Streets と Standard（3D）の描画は、Qt WebEngine の描画と画素で比べて一致した（[performance.md](performance.md)）。
- 地形（ラスタ DEM による標高つきの表示）は、開発機の `mbgl-run` で描けることを確かめた（2026-11-30）。
- **MapLibre GL JS 5.24.1 も、無改造で動く**（2026-12-03、6 節）。Mapbox のサービスを使わない地図のためのものである。
  それまでは地面が描かれなかった。ランタイムが、WebGL 2 の認める形式 `DEPTH_STENCIL` のレンダーバッファを OpenGL ES にそのまま渡し、拒否されていたためで、直した。
- 地球表示、衛星画像、ヒートマップ、陰影、立体の建物、空、カスタムレイヤーなど 17 種類の地図を、開発機で Chrome の描画と画素で比べた（2026-12-02、3.1 節）。
  同じ 17 種類を Raspberry Pi 4 でも描き、開発機の Chrome の絵と比べた（[rpi4.md](rpi4.md) 11.1 節）。
  粒子が乱数で動く 3 種類（雨、雪、風）を除いて、差が 32／255 を超える画素は 0.6% 以下だった。ドライバーのエラーは、どの種類でも出なかった。
- **`file:` の URL は読めない。** スタイルやタイルを `file:` で指定すると、Mapbox GL JS は `XMLHttpRequest` を使い、ランタイムはこれを実装していないので、地図が読み込まれない（3.4 節）。

## 2. 確認の水準

この文書では、状態を次の 3 つに分ける。

| 状態 | 意味 |
| --- | --- |
| 確認済み | 自動試験があるか、Mapbox のスタイルで人が結果を見た |
| 未確認 | 実装はあるが、その機能を通す試験をしていない |
| 未対応 | 実装がない。呼ぶと、存在しないか、何も起きない |

自動試験は Mapbox のサーバーを使わない自作のスタイルで行う（`tests/runtime/`）。
Mapbox のスタイルでの確認は、トークンを使って人が実行した結果である（`examples/streets/`）。

## 3. 地図の機能

### 3.1 表示

| 機能 | 状態 | 補足 |
| --- | --- | --- |
| 背景、塗り、線、円のレイヤー | 確認済み | 描画バッファの画素で確かめる（`tests/runtime/render/shapes.js`） |
| シンボルのレイヤー（ラベル、アイコン） | 確認済み | 漢字のラベルと `addImage` のアイコンを画素で確かめる（`symbols.js`） |
| Mapbox Streets v12（ベクタータイル、スプライト、グリフ） | 確認済み | Qt WebEngine の描画と画素で比べた（[performance.md](performance.md)） |
| 日本語などのローカルのグリフ | 確認済み | Worker が 2D のキャンバスで作る。書体の選び方は Chrome と違う（[research/canvas2d.md](research/canvas2d.md) の 4.4） |
| GeoJSON のソース | 確認済み | |
| Mapbox Standard（3D の建物、影、モデル、色のテーマ） | 確認済み | 人が画像を見て、Qt WebEngine の描画と比べた（[performance.md](performance.md)） |
| ラスタ DEM、地形 | 確認済み（開発機、`mbgl-run`） | Outdoors v12 に `mapbox-terrain-dem-v1` の地形を足し、富士山を傾き 70 度で描いた。人が画像を見た。標高の問い合わせは、富士山で 3,714 m、御殿場で 457 m を返した。Qt Quick のアイテムでは、別のプロジェクトの機器（Synaptics SL1680、PowerVR）で、ローカルの標高タイルの地形が描けた。Qt WebEngine の描画との比較と、Raspberry Pi 4 では確かめていない |
| 地球表示（`projection: 'globe'`、大気） | 確認済み（開発機） | Streets と Satellite Streets。Chrome と比べて、差が 8／255 を超える画素は 0.01% 以下 |
| ラスタタイル（衛星画像） | 確認済み（開発機） | Satellite、Satellite Streets、Standard Satellite。Chrome との差は 0.06% 以下 |
| 地形と衛星画像、空のレイヤー | 確認済み（開発機） | Chrome との差は、8／255 を超える画素が 0.18%、32／255 を超える画素は 0 |
| 陰影（`hillshade`）、ヒートマップ | 確認済み（開発機） | Chrome と一致 |
| 立体の建物（`fill-extrusion`） | 確認済み（開発機） | Chrome との差は、32／255 を超える画素が 0.18% |
| 線のグラデーション、破線、塗りの模様、クラスター | 確認済み（開発機） | Chrome と一致 |
| カスタムレイヤー（`type: 'custom'`） | 確認済み（開発機） | アプリケーションが WebGL で直接描く三角形。Chrome と一致 |
| キャンバスのソース | 確認済み（開発機） | Chrome との差は 0.75%（キャンバスに描いた文字の書体の違い） |
| メルカトル以外の投影法（`equalEarth`） | 確認済み（開発機） | Chrome と一致。地図のない部分は透明になる |
| Standard の光の設定（夕方）、雨、雪 | 確認済み（開発機） | 夕方は、Chrome との差が 32／255 を超える画素で 0.57%。雨と雪は粒子が乱数で動くので、画像を人が見比べた |
| 粒子の表示（`raster-particle`、風） | 確認済み（開発機） | 粒子が乱数で動くので、画像を人が見比べた |
| 画像のソース | 未確認 | |
| 動画のソース | 未対応 | `HTMLVideoElement` は型だけがある |
| `map.getCanvas().toDataURL()`、`toBlob()` | 未対応 | 画像は表示側から取る（`QtGlSurface::grab()`） |

3.1 節で「開発機」とある行は、`tools/perf/features.js` を `mbgl-run`（画面なし、900×650）と Chrome 158（`tools/perf/chrome-run.mjs`）で動かし、`tools/perf/compare-images.py` で比べた結果である。
ランタイムの側では `MBRT_GLQUEUE_ERRORS` を付けて、ドライバーが拒否した呼び出しがないことも確かめた（[glthread.md](glthread.md) 4 節）。
Qt Quick のアイテムと Raspberry Pi 4 では、これらの種類を確かめていない。

WebGL 2 の定数は、Chrome の 553 個と名前も値も一致する（`tests/runtime/webgl/constants.js`）。
2026-12-02 までは `INVALID_INDEX` と `TIMEOUT_IGNORED` が抜けていた。Mapbox GL JS は、プログラムにユニフォームのブロックがあるかを `INVALID_INDEX` と比べて判定するので、ないブロックをあるものとして扱っていた。描画への影響は見つかっていない。
WebGL 2 の関数は、Chrome の 226 個のうち 145 個を実装している。残りの 81 個は Mapbox GL JS 3.35.0 が呼ばないもので、時間のクエリの 5 個だけは、拡張（`EXT_disjoint_timer_query_webgl2`）があるときに呼ぶ。ランタイムはこの拡張を出していない。

### 3.2 操作

| 機能 | 状態 | 補足 |
| --- | --- | --- |
| マウスのドラッグによるパン | 確認済み | `tests/runtime/render/input.js`。Streets でも確かめた |
| ホイールによるズーム | 確認済み | 1 ノッチを 100 画素として渡す。Streets でも確かめた |
| ダブルクリックによるズーム | 確認済み | |
| キーボード（矢印、`=`、`-`） | 確認済み | キャンバスにフォーカスがあるとき |
| タッチ（1 本指のパン、2 本指のピンチ） | 確認済み | Qt のタッチイベントを合成して確かめた。実機のタッチパネルでは未確認 |
| 右ドラッグによる回転と傾き、2 本指の回転 | 未確認 | イベントは配送する |
| リサイズ | 確認済み | ウィンドウの `resize` を配送し、地図が描画バッファを作り直す |
| 画素比（`devicePixelRatio`）の変更 | 未確認 | `resize` として配送する |
| `cooperativeGestures` | 未対応 | 案内を DOM で表示する機能である |
| 文字の入力（IME を含む） | 未対応 | キーのイベントだけを配送する |

### 3.3 地図の上の部品

| 部品 | 状態 | 補足 |
| --- | --- | --- |
| Mapbox のロゴ | 確認済み | `mapbox-gl.css` から取り出して Qt の側で描く。クリックでリンク先を開ける |
| 帰属表示（通常の形と、幅 640 画素以下の折りたたみ） | 確認済み | 同上。リンクと、折りたたみのボタンが押せる |
| `Marker`、`Popup` | 未対応 | DOM と CSS で描かれる。位置を Qt に知らせて QML で描く方法を Phase 2 で用意する |
| `NavigationControl`、`ScaleControl`、`FullscreenControl` | 未対応 | 同上。要素は作られるが、表示も当たり判定もない |
| `GeolocateControl` | 未対応 | `navigator.geolocation` がない |

- **当たり判定はない。**
  ポインタは、つねに地図のキャンバスの上にあるものとして扱う。
  地図の上の DOM 要素を押すことはできない。
- ロゴと帰属表示が同じ隅に置かれた場合、重なって描かれる。
  既定の配置（左下と右下）では重ならない。

### 3.4 Mapbox との通信

- 認証、課金、テレメトリのリクエストは、Mapbox GL JS が送るものをそのまま送る。
- **アクセストークンがないと、Mapbox GL JS は読み込みの直後に地図を消す。**
  ランタイムはこれを妨げない。
- HTTP の応答は、HTTP の決まりに従ってディスクに保存する。使うのは取得から 30 日までである（[quick.md](quick.md) 2 節）。`Cache` API（`caches`）は実装していない。
- `localStorage` はメモリ上にあり、プロセスが終わると消える。
- **`file:` の URL は読めない。** `fetch` は `http:`、`https:`、`blob:`、`data:` だけを受け付ける。
  Mapbox GL JS は、`file:` の URL（と、ページの URL が `file:` のときの相対 URL）を `XMLHttpRequest` で読もうとする。
  ランタイムにはこれがないので、`XMLHttpRequest is not defined` のエラーになり、地図は読み込まれない（2026-12-02 に確かめた）。
  機器に置いたスタイルは、今は `data:` の URL で渡す。機器に置いたタイルは、同じ機器の HTTP のサーバーから配る必要がある。
  `file:` を読めるようにするには、どのディレクトリを読んでよいかをアプリケーションが指定する仕組みが要る（[architecture.md](architecture.md) 4.5 節）。

## 4. Web API

### 4.1 実装していないグローバル

次の名前は、ウィンドウにも Worker にも存在しない。
Mapbox GL JS 3.35.0 は、これらがなくても動く。

| 分類 | 名前 |
| --- | --- |
| 通信 | `XMLHttpRequest`、`WebSocket`、`EventSource`、`BroadcastChannel`、`navigator.sendBeacon` |
| 保存 | `indexedDB`、`caches`、`document.cookie` |
| 監視 | `MutationObserver`、`IntersectionObserver`、`PerformanceObserver` |
| 文字と符号化 | `CompressionStream`、`DecompressionStream`、`TextEncoderStream`、`TextDecoderStream` |
| ストリームとファイル | `ReadableStream`、`FormData`、`File`、`FileReader` |
| 暗号 | `crypto`（`getRandomValues`、`randomUUID`、`subtle`） |
| スケジュール | `requestIdleCallback` |
| Worker | `SharedWorker`、Worker の中の `Worker`、`importScripts` |
| DOM | `XMLSerializer`、`CSS`、`customElements`、`ShadowRoot`、`visualViewport` |
| メディア | `Audio`、`VideoFrame`、`Notification` |
| 描画 | `WebGLRenderingContext`（WebGL 1）、WebGPU |
| その他 | `alert`、`open`、`navigator.geolocation`、`navigator.clipboard` |

`fetch` はあるが、応答の本体をストリームとして読むことはできない（`Response.body` はつねに `null` である）。

### 4.2 部分的に実装したもの

| API | 実装した範囲 | 実装していないもの |
| --- | --- | --- |
| DOM | 要素の木、属性、クラス、インラインのスタイルの保持、イベントの配送、`querySelector`（単純なセレクタ） | レイアウト、CSS の解釈、当たり判定。要素の大きさは、インラインの `px` 指定か、表示先の大きさになる |
| HTML の解析 | 帰属表示に現れる断片 | 文書全体、スクリプト、エンティティの一部 |
| WebGL 2 | Mapbox GL JS が使うメソッドと拡張。データの外を読み書きさせない検証 | タイマーの問い合わせ、transform feedback、サンプラーオブジェクト、圧縮テクスチャ、ピクセルアンパックバッファ、`restoreContext`、GPU のリセットの検出。1 つの Host に同時に 1 コンテキスト |
| Canvas 2D | パス、塗り、線、グラデーション、クリップ、合成、テキスト、画素の読み書き、`drawImage` | 影、`filter`、パターン、`arcTo`、`roundRect`、当たり判定、SVG パス文字列からの `Path2D`、`convertToBlob`、`OffscreenCanvas` の WebGL |
| 画像 | PNG、JPEG、WebP、GIF のデコード。`createImageBitmap`、`<img>` | ほかの形式（SVG を含む）。`createImageBitmap` のオプションは `imageOrientation` だけ |
| Worker | `Worker`、`postMessage`、structured clone、`ArrayBuffer` と `ImageBitmap` の移転 | `MessagePort` の移転、`SharedArrayBuffer` の共有。モジュールの Worker は通常のスクリプトとして評価する |
| `MessageChannel` | 同じスコープの中での通信 | 別のスレッドへのポートの受け渡し |
| エラー | `error`、`unhandledrejection` のイベント | `unhandledrejection` の `promise`（つねに `null`）、`rejectionhandled` |
| `matchMedia` | `resolution` の問い合わせ | ほかのメディア特性（つねに不一致）。変化の通知 |
| `performance` | `now`、`mark`、`measure` など Mapbox GL JS が使うもの | `PerformanceObserver`、リソースのタイミング |

### 4.3 ブラウザと動作が違うもの

- **`ImageBitmap` のテクスチャへの取り込みは、`UNPACK_PREMULTIPLY_ALPHA_WEBGL` と `UNPACK_FLIP_Y_WEBGL` に従う。**
  ブラウザはこの 2 つを無視する。
  Mapbox GL JS は取り込みのたびに 2 つを設定するので、結果は同じになる。
- **`source-in` などの合成は、描いた図形の内側にだけ効く。**
  ブラウザでは、キャンバス全体に効く。
- フォントの大きさは、整数の画素に丸める。
- 総称ファミリ（`sans-serif`）で選ばれる書体は、Chrome と違うことがある。
- グリフと輪郭のアンチエイリアスは、Chrome と 1 段階ほど違う。
- 構造化複製で、JS で書かれたクラスのオブジェクト（`OffscreenCanvas` など）は、エラーにならず空のオブジェクトになる。
- ドラッグのあとの `click` を含め、イベントの順序はブラウザに合わせてあるが、`pointer` 系のイベントは配送しない。

## 5. 環境

| 項目 | 状態 |
| --- | --- |
| x86_64 Linux、Wayland、Mesa（Intel） | 確認済み |
| Qt 6.11.3 | 確認済み |
| Qt 6.12（基準の版） | 未確認。システムの Qt が 6.12 になってから確かめる |
| aarch64、Raspberry Pi 4（V3D 4.2、Mesa、Qt 6.8.2、eglfs） | 確認済み（2026-12-02）。試験は 32 本すべてが通り、地形を含む 17 種類の地図がエラーなしで描ける（[rpi4.md](rpi4.md) 11.1 節）。走行デモは、地図を画面と同じ 1080×1080 で描くと毎秒 60 フレーム |
| ARM（Jetson Orin Nano） | 未確認 |
| X11（`xcb`） | 未確認。Phase 0 で OpenGL ES のコンテキストを作れることだけ確かめた |
| ウィンドウなし（`offscreen`） | 確認済み。自動試験はこの形で動く |

## 6. MapLibre GL JS

Mapbox のサービスを使わない地図（自前のタイルだけを使い、ネットワークにつながない機器など）のために、MapLibre GL JS も動かせるようにした（2026-12-03）。
ランタイムは、読み込まれたライブラリが Mapbox GL JS か MapLibre GL JS かを区別しない。違いが出るのは、次の 2 か所だけである。

- **Qt Quick のアイテム**：`library` に `maplibre-gl.js`、`styleSheet` に `maplibre-gl.css` を渡す。
  アイテムのページ（`mapdriver.js`）は、`mapboxgl` があればそれを、なければ `maplibregl` を使う。`accessToken` は要らない。
- **ロゴと帰属表示**：両方のライブラリのクラス名（`mapboxgl-…` と `maplibregl-…`）を読む。
  MapLibre GL JS は、既定ではロゴを出さず、ソースの `attribution` を帰属表示に出す。

MapLibre GL JS は `tools/fetch-maplibre.sh` で取る（リポジトリには入れていない）。対象は 5.24.1 である。

| 確かめたこと | 条件 |
| --- | --- |
| 4 つのバンドル（`maplibre-gl.js`、`-csp`、`-dev`、`-csp-worker`）を読み込める | `ctest` の `bundle.maplibre-*`、`worker.maplibre-bundle` |
| raster ソース（256 px の JPEG）、raster-dem ソース（Terrain-RGB、512 px の PNG）と terrain、傾き 60 度、回転 | `ctest` の `maplibre.terrain`。開発機（Mesa）の OpenGL ES で描き、画素、標高（`queryTerrainElevation`）、WebGL のエラーがないことを見る。タイルは試験用のローカルのサーバーが出す |
| GeoJSON の fill と line、`setFilter`、`setLayoutProperty`、`setData` の繰り返し | 同上。画素 |
| `queryRenderedFeatures`、画面の四隅の `unproject`（地形あり）、`easeTo`、`flyTo` | 同上。戻り値と、動いた先 |
| 帰属表示が DOM に作られる | 同上 |
| Qt Quick のアイテム（`MapboxGLMap`）での表示、クエリ、`call`、`invoke`、`on`、画像、スタイルの切り替え、大きさの変更、タッチ | `mbrt-quick-check --maplibre DIR`、開発機。Mapbox GL JS と同じ 72 項目がすべて通る。トークンも通信も要らない |
| 地図を作って消すことの繰り返し、非表示、読み込みの途中での破棄 | `mbrt-quick-check --maplibre DIR life 6`、開発機 |

そのために足した Web API は、`ResizeObserver`、`DocumentFragment`（`document.createDocumentFragment`）、要素の `namespaceURI` の 3 つである。
WebGL 2 の関数は、足していない。上の試験の範囲では、MapLibre GL JS は、実装済みの関数だけを呼んだ。

確かめていないこと、できないことは次のとおりである。

- **6.0 以降は動かせない。** 6.0 からは ES モジュール（`.mjs`）だけが配られていて、ランタイムはモジュールを読み込めない。
- ベクタータイルのスタイル、文字（グリフ）、シンボル、地球表示、`hillshade`、`color-relief`、立体の建物は、MapLibre GL JS では確かめていない。
- Chrome の描画との画素の比較は、MapLibre GL JS ではしていない。
- 性能（毎秒のフレーム数、メモリ）は、MapLibre GL JS では測っていない。
  地形のときにラスターのフェードを切る指定（[quick.md](quick.md) 6 節）が MapLibre GL JS でも効くかどうかも、確かめていない。
- Raspberry Pi 4 や、ほかの GPU（PowerVR など）では動かしていない。
  Mapbox GL JS では、WebGL 2 が受け付けて OpenGL ES 3 が断る引数が地形で見つかった（`renderbufferStorage` の `DEPTH_STENCIL`）。同じ種類の差が MapLibre GL JS の別の呼び出しで出るかどうかは、その機器で `MBRT_GLQUEUE_ERRORS=1` を付けて動かせば分かる。
- ライセンスは、Mapbox GL JS とは別である（MapLibre GL JS は BSD-3-Clause）。

## 7. 限界

- 「確認済み」は、挙げた試験と目視の範囲である。
  WebGL の適合性試験や、Mapbox GL JS のレンダリング試験の全件は通していない。
- 4.1 の表は、名前があるかどうかを調べた結果である。
  名前があっても、4.2 のとおり一部だけを実装したものがある。
- アプリケーションが Mapbox GL JS のプラグインやほかのライブラリを読み込む場合、それらが使う API は調べていない。
