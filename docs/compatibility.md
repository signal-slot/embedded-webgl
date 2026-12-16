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
- 地形（ラスタ DEM による標高つきの表示）は、開発機の `ewgl-run` で描けることを確かめた（2026-11-30）。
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
| ラスタ DEM、地形 | 確認済み（開発機、`ewgl-run`） | Outdoors v12 に `mapbox-terrain-dem-v1` の地形を足し、富士山を傾き 70 度で描いた。人が画像を見た。標高の問い合わせは、富士山で 3,714 m、御殿場で 457 m を返した。Qt Quick のアイテムでは、別のプロジェクトの機器（Synaptics SL1680、PowerVR）で、ローカルの標高タイルの地形が描けた。Qt WebEngine の描画との比較と、Raspberry Pi 4 では確かめていない |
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

3.1 節で「開発機」とある行は、`tools/perf/features.js` を `ewgl-run`（画面なし、900×650）と Chrome 158（`tools/perf/chrome-run.mjs`）で動かし、`tools/perf/compare-images.py` で比べた結果である。
ランタイムの側では `EWGL_GLQUEUE_ERRORS` を付けて、ドライバーが拒否した呼び出しがないことも確かめた（[glthread.md](glthread.md) 4 節）。
Qt Quick のアイテムと Raspberry Pi 4 では、これらの種類を確かめていない。

WebGL 2 の定数は、Chrome の 553 個と名前も値も一致する（`tests/runtime/webgl/constants.js`）。
2026-12-02 までは `INVALID_INDEX` と `TIMEOUT_IGNORED` が抜けていた。Mapbox GL JS は、プログラムにユニフォームのブロックがあるかを `INVALID_INDEX` と比べて判定するので、ないブロックをあるものとして扱っていた。描画への影響は見つかっていない。
WebGL 2 の関数は、Chrome 158 の 227 個のうち 224 個を実装している（2026-12-17、`WebGL2RenderingContext.prototype` の関数の名前を比べた）。
ないのは、描画バッファーの形式を選ぶ `drawingBufferStorage`、WebXR の `makeXRCompatible`、試験中の `texElementSubImage2D` の 3 個である。
2026-12-02 の時点では 226 個のうち 145 個で、Mapbox GL JS 3.35.0 が呼ぶものに限っていた。
時間のクエリの拡張（`EXT_disjoint_timer_query_webgl2`）は出していない。Mapbox GL JS はこの拡張があるときだけ時間を測る。

コンテキストを失ったときと取り戻すときは、WebGL の仕様のとおりに動く（2026-12-17）。
ページが `webglcontextlost` を取り消す（`preventDefault()`）と、コンテキストは後のタスクで新しい状態で戻り、`webglcontextrestored` が届く。
`WEBGL_lose_context.loseContext()` で失ったときは `restoreContext()` を待ち、GL のスレッドが呼び出しを拒否して失ったとき（[glthread.md](glthread.md) 2.4 節）はすぐに戻す。
WebGPU が画面を取ったときは戻さない。戻すと、画面を WebGPU から取り返すことになるからである。
失う前に作ったオブジェクトは、戻った後のコンテキストでは使えず、拡張も有効にし直す必要がある。
この扱いは、Chrome 158 で同じ手順を実行して比べた。
three.js（`forceContextLoss()` と `forceContextRestore()`）と Mapbox GL JS（トークンあり、ネットワークなし）は、どちらも戻った後に失う前と同じ色で描き直した（開発機、一時的な確認のページ）。
Mapbox GL JS は戻った後に失う前のオブジェクトを削除しようとして `INVALID_OPERATION` を受けるが、Chrome でも同じである。
2026-12-17 までは、GL のスレッドが呼び出しを拒否してコンテキストを失っても、ページに `webglcontextlost` が届かなかった。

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
| メディア | `Audio`（`<audio>` 要素。Web Audio はある）、`VideoFrame`、`Notification` |
| 描画 | `WebGLRenderingContext`（WebGL 1）、WebGPU |
| その他 | `alert`、`open`、`navigator.geolocation`、`navigator.clipboard` |

`fetch` はあるが、応答の本体をストリームとして読むことはできない（`Response.body` はつねに `null` である）。

### 4.2 部分的に実装したもの

| API | 実装した範囲 | 実装していないもの |
| --- | --- | --- |
| DOM | 要素の木、属性、クラス、インラインのスタイルの保持、イベントの配送、`querySelector`（単純なセレクタ） | レイアウト、CSS の解釈、当たり判定。要素の大きさは、インラインの `px` 指定か、表示先の大きさになる |
| HTML の解析 | 文書全体と断片（`innerHTML`、`DOMParser`）。範囲は 4.5 節 | 書式要素の入れ子の修復、表の中の誤った内容の移動など（4.5 節） |
| WebGL 2 | 3 個を除くメソッド（3.1 節）と拡張の一部。データの外を読み書きさせない検証 | `drawingBufferStorage`、時間のクエリ（`EXT_disjoint_timer_query_webgl2`）、GPU のリセットの検出。1 つの Host に同時に 1 コンテキスト |
| Canvas 2D | パス、塗り、線、グラデーション、クリップ、合成、テキスト、画素の読み書き、`drawImage` | 影、`filter`、パターン、`arcTo`、`roundRect`、当たり判定、SVG パス文字列からの `Path2D`、`convertToBlob`、`OffscreenCanvas` の WebGL |
| 画像 | PNG、JPEG、WebP、GIF のデコード。`createImageBitmap`、`<img>` | ほかの形式（SVG を含む）。`createImageBitmap` のオプションは `imageOrientation` と `premultiplyAlpha` だけ |
| Worker | `Worker`、`postMessage`、structured clone、`ArrayBuffer` と `ImageBitmap` の移転。ウィンドウとワーカーの一方が作った `blob:` の URL を、もう一方で読むこと（2026-12-05 から。ページが `blob:` の URL で渡した GeoJSON ソースを、Mapbox GL JS はワーカーで読む。x86-64 と Raspberry Pi 4 で確認） | `MessagePort` の移転、`SharedArrayBuffer` の共有。モジュールの Worker（`{type: 'module'}`）は、ES モジュールとして評価する（4.4 節） |
| `MessageChannel` | 同じスコープの中での通信 | 別のスレッドへのポートの受け渡し |
| エラー | `error`、`unhandledrejection` のイベント | `unhandledrejection` の `promise`（つねに `null`）、`rejectionhandled` |
| `matchMedia` | `resolution` の問い合わせ | ほかのメディア特性（つねに不一致）。変化の通知 |
| `performance` | `now`、`mark`、`measure` など Mapbox GL JS が使うもの | `PerformanceObserver`、リソースのタイミング |

### 4.3 ブラウザと動作が違うもの

- **`source-in` などの合成は、描いた図形の内側にだけ効く。**
  ブラウザでは、キャンバス全体に効く。
- フォントの大きさは、整数の画素に丸める。
- 総称ファミリ（`sans-serif`）で選ばれる書体は、Chrome と違うことがある。
- グリフと輪郭のアンチエイリアスは、Chrome と 1 段階ほど違う。
- 構造化複製で、JS で書かれたクラスのオブジェクト（`OffscreenCanvas` など）は、エラーにならず空のオブジェクトになる。
- ドラッグのあとの `click` を含め、イベントの順序はブラウザに合わせてある。
  マウスとタッチは、ポインターイベント（`pointerdown` など）としても配送する。ポインターのキャプチャ（`setPointerCapture`）もある。
  レイアウトがないので当たり判定はなく、ポインターの下にあるのは、ページが描画しているキャンバスか `body` である。
- `error` イベント（`window.onerror`）の `filename`、`lineno`、`colno` は、つねに空と 0 である。場所は `event.error.stack` にある。
- `URL.createObjectURL` で作った URL は、1 つのウィンドウとそのワーカーの間で読める。別の `MapboxGLMap`（別のウィンドウ）が作った URL は、オリジンが同じでも読めない。ブラウザでは、同じオリジンの別の文書からも読める。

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

### 4.4 ES モジュール

ライブラリが ES モジュールとして配られている場合も、そのまま読み込める（2026-12-04）。
Mapbox GL JS の `dist/esm/`（17 ファイルに分かれ、Standard スタイル用などの部分は使うときに読む）と、MapLibre GL JS の 6.0 以降（`.mjs` だけを配る）がこれに当たる。

| 動くもの | 確かめ方 |
| --- | --- |
| `import` 文と `export` 文、互いに import し合うモジュール、トップレベルの `await` | `ctest` の `runtime.modules` |
| `import()`（モジュールの中と、通常のスクリプトの中）、`import.meta.url` | 同上 |
| モジュールの Worker（ファイル、HTTP、blob）。スクリプトが動く前に送ったメッセージは、動いたあとに順に届く | 同上と `http.modules` |
| HTTP から取るモジュール | `ctest` の `http.modules` |
| Mapbox GL JS 3.35.0 のモジュール版 | `ctest` の `module.version`、`module.render.*`（1 ファイル版と同じ描画の試験）。`ewgl-quick-check --module`（74 項目） |
| MapLibre GL JS 6.20.0 | `ctest` の `module.maplibre-version`、`module.maplibre.terrain`。`ewgl-quick-check --maplibre DIR`（75 項目） |

決まりと、できないことは次のとおりである。

- **モジュールの場所**は、`http:`、`https:`、`file:` のアドレスで決まる。
  `file:` のモジュールを読めるのは、組み込む側（`Host::importModule`）、組み込む側が渡したスクリプト、それ自身が `file:` のモジュール、そのページが作った blob だけである。
  ネットワークから来たモジュールは、この機械のファイルを import できない。
  `fetch` は、今までどおり `file:` を読まない。
- `import x from 'パッケージ名'` の形（相対でも絶対でもない指定）は、インポートマップが名前を与えていなければエラーになる。
  インポートマップは、組み込む側が渡すもの（`--import-map`、`ewgl_view_options.import_map`）と、文書の `<script type="importmap">`（4.5 節）である。
- JSON や CSS のモジュール（`with {type: 'json'}`）は、読めない。
- 応答の `Content-Type` は見ない。ブラウザは、JavaScript の型でない応答をモジュールとして実行しない。
- モジュールの名前空間には代入できない（言語の決まり）。
  `mapboxgl.accessToken = …` の代わりに、モジュール版は `setAccessToken(…)` を持つ。`MapboxGLMap` はどちらにも対応している。
  `ewgl-run` の試験では、`tests/runtime/lib/mapbox-module.js` が 1 ファイル版と同じ形のグローバルを作る。
- 1 ファイル版の Worker（blob）も、ライブラリが求めるとおりモジュールとして評価するようになった。

1 ファイル版とモジュール版を、開発機で交互に 7 回ずつ起動して比べた（2026-12-04。Mapbox GL JS 3.35.0、Streets、1080×1080、`tools/perf/module-start.js`）。
ランタイム（`ewgl-run`）と、比較用の Qt WebEngine（`tools/webengine-ref`、`--module` でモジュール版）の両方で測った。
時間はプロセスの開始からで、メモリは読み込みの 3 秒後の値である。負荷平均は 3 から 4 だった。

| | ランタイム、1 ファイル版 | ランタイム、モジュール版 | WebEngine、1 ファイル版 | WebEngine、モジュール版 |
| --- | --- | --- | --- | --- |
| スクリプトが動くまで | 111〜144 ms | 107〜127 ms | 394〜446 ms | 346〜372 ms |
| 最初の描画まで | 196〜241 ms | 211〜245 ms | 462〜503 ms | 401〜445 ms |
| 読み込みの完了まで | 833〜987 ms | 833〜1,095 ms | 1,458〜1,657 ms | 1,370〜1,570 ms |
| メモリ（PSS。WebEngine は全プロセスの合計） | 286〜293 MB | 270〜274 MB | 540〜556 MB | 526〜538 MB |
| メインのヒープ（使用中） | 27.1〜28.1 MB | 23.5〜25.2 MB | 測っていない | 測っていない |

- **メモリ**は、どちらでも 16 MB ほど減った。理由は下の「差の原因」に書いた。
- **ランタイムの起動時間**には、ばらつきを超える差がなかった。開発機では、コンパイルの差が数十 ms しかない（下の「差の原因」）。
- **WebEngine の起動時間**は、モジュール版が 50 ms ほど短かった。この参照プログラムは、実行のたびにキャッシュのない状態から始める。
- ランタイムは HTTP の応答を保存していて、WebEngine の参照プログラムは保存していない。読み込みの完了までの時間は、2 つの間では比べられない。

Raspberry Pi 4 でも、同じ 4 通りを交互に 5 回ずつ測った（2026-12-04、圧縮ありの V8、eglfs）。
試験の 46 本は、ボードの上で 2 つのビルド（圧縮あり、圧縮なし）とも通り、`ewgl-quick-check` は `--module` と MapLibre GL JS 6.20.0 で 75 項目とも通った。

| | ランタイム、1 ファイル版 | ランタイム、モジュール版 | WebEngine、1 ファイル版 | WebEngine、モジュール版 |
| --- | --- | --- | --- | --- |
| スクリプトが動くまで | 667〜747 ms | 722〜763 ms | 1,263〜1,377 ms | 1,146〜1,175 ms |
| 最初の描画まで | 824〜904 ms | 906〜944 ms | 1,464〜1,569 ms | 1,338〜1,376 ms |
| 読み込みの完了まで | 5.36〜5.48 秒 | 5.50〜5.74 秒 | 7.12〜7.45 秒 | 7.15〜7.38 秒 |
| メモリ（PSS。WebEngine は全プロセスの合計） | 324〜332 MB | 304〜330 MB | 498〜509 MB | 483〜500 MB |
| メインのヒープ（使用中） | 28.4〜28.9 MB | 24.1〜25.6 MB | 測っていない | 測っていない |

- ランタイムでは、モジュール版のほうが最初の描画までが 70 ms ほど遅かった。
  **これは、2 つの版でコードキャッシュの状態が違ったためで、版の差ではない。** 条件をそろえると、モジュール版のほうが早い（下の「差の原因」）。
- WebEngine では、開発機と同じく、モジュール版のほうが 110 ms ほど早かった。
- メモリは、ランタイムでは 5 回のうち 4 回で 8〜25 MB 少なく、1 回は差がなかった。WebEngine では 10 MB ほど少なかった。
- どちらの版でも、最初の描画まではランタイムのほうが WebEngine より 400 ms 以上早い。

### 差の原因

2026-12-05 に、モジュールごとの読み込み、コンパイル、実行の時間をログに出せるようにして（`--log module`）、差の出どころを調べた。
ワーカーのログには、メインのスレッドが受け取るまでの遅れも出る（「… ms before this line」）。

**メモリの差は、単一ファイル版の作りから来る。**
単一ファイル版（`mapbox-gl.js`）は 3 つの部分からなり、共有部分（108 万文字）をメインと各ワーカーの両方で実行する。
モジュール版で同じ役目の `shared.js` は 61 万文字で、47 万文字少ない。
単一ファイル版の共有部分には、描画用のシェーダー（`gl_Position` を含むもの 130 本のうち 99 本）と、3D の建物やモデルの処理が入っている。
モジュール版では、シェーダーはメインだけが読む `core.js` にあり、3D の処理は必要になったときだけ読む別のファイル（`standard.*`、`hd.*`）にある。Streets では、この別のファイルは読まれなかった。
そのため単一ファイル版では、ワーカーが使わないシェーダーと、Streets が使わない 3D の処理を、ワーカーごとに持つ。

地図を作らずにライブラリだけを読み、ごみを集めたあとのヒープを比べた（開発機、2 回とも同じ値）。

| | 何も読まない | 1 ファイル版 | モジュール版 |
| --- | --- | --- | --- |
| メインのヒープ | 0.7 MB | 7.2 MB | 5.4 MB |
| メインのヒープの外 | 0 MB | 1.2 MB | 0 MB |
| ワーカー 1 つのヒープ | 0.4 MB | 7.0 MB | 2.7 MB |

- ワーカーの差（4.3 MB）のうち、ソースの文字列が 0.9 MB（文字数からの計算）、コンパイルしたコードが 0.5 MB（V8 の統計）である。残りの 2.9 MB は、共有部分の実行で作られるオブジェクトと考えているが、内訳は見ていない。
  ソースの文字列が大きいのは、ライブラリのどのファイルにも Latin-1 にない文字があり、V8 がソース全体を 1 文字 2 バイトで持つためである。
- メインのヒープの外の 1.2 MB は、単一ファイル版がワーカーのために作る Blob（共有部分とワーカー部分のテキスト）で、地図が動いている間ずっと残る。
- ワーカーは 2 つなので、合わせて 10 MB ほどになる。起動直後の PSS の差（16 MB）の大半はこれで説明できるが、残りは確かめていない。
  走っている間に差が 0〜10 MB に縮む理由も確かめていない。

**起動時間の差は、コンパイルとワーカーでの実行の量から来る。** コードキャッシュがあるときの Raspberry Pi 4 の値（3 回）を示す。

| | 1 ファイル版 | モジュール版 |
| --- | --- | --- |
| メインでのライブラリの読み込み | 155〜225 ms | 120 ms |
| ワーカーでのコンパイル | 38〜52 ms | 4 ms（`worker.js`）と 24〜38 ms（`shared.js`） |
| ワーカーでの実行 | 72〜138 ms | 19〜29 ms |
| 最初の描画まで | 856〜922 ms | 792〜825 ms |

コードキャッシュがないときも、モジュール版の最初の描画のほうが早かった（1 ファイル版 1,065〜1,076 ms、モジュール版 913〜998 ms。1 ファイル版の起動直後の 1 回 2,067 ms は除いた）。

**2026-12-04 の Raspberry Pi 4 の計測で、モジュール版が遅く見えた理由は、キャッシュの状態の違いである。**
そのときのキャッシュのファイルの日時を見ると、1 ファイル版のメイン部分は 12 月 3 日から有効で、モジュール版の 3 つのファイルは、起動の計測のあとの走行の計測（12 月 4 日 23:54）で初めて書かれていた。
つまり起動の計測では、1 ファイル版だけがメインでキャッシュを使っていた。
キャッシュは実行の 10 秒後に書くので、10 秒より短い起動の計測を何回繰り返しても書かれなかった。

この調べで分かった、計測のための注意を 2 つ記しておく。

- 起動時間を比べるときは、版ごとに別のキャッシュ（`EWGL_CODE_CACHE`）を用意し、10 秒を超えて一度動かしてから測る。
- 同じ機械で、V8 の設定の違うビルド（圧縮ありと圧縮なし）を動かすと、互いのキャッシュを V8 が拒み、書き直し合う。比べるときはキャッシュを分ける。

走っている間の値も比べた（2026-12-04。Streets の走行 60 秒、1080×1080、[rpi4.md](rpi4.md) 9.1 節と同じ計測）。
起動は 1 回で、そのあとは何時間も走るので、選ぶときの基準はこちらである。

| | 1 ファイル版 | モジュール版 |
| --- | --- | --- |
| Raspberry Pi 4、ランタイム、毎秒のフレーム数（3 回） | 43.0、43.4、43.5 | 43.3、43.3、43.3 |
| 同、CPU | 147〜149% | 147〜149% |
| 同、メモリ（PSS） | 299、309、309 MB | 298、304、307 MB |
| 同、スクリプトの時間（1 フレーム、中央値） | 12.6〜13.0 ms | 12.6〜12.8 ms |
| Raspberry Pi 4、WebEngine、毎秒のフレーム数（2 回） | 33.8、33.9 | 33.6、33.8 |
| 同、メモリ（PSS、全プロセス） | 558、577 MB | 546、548 MB |
| 開発機、ランタイム、毎秒のフレーム数（3 回。画面の周期の 60 で頭打ち） | 59.6〜59.9 | 59.5〜59.8 |
| 同、メモリ（PSS） | 281、281、284 MB | 269、272、281 MB |
| 同、CPU 時間（50 秒間） | 19.7〜20.2 秒 | 19.9〜21.1 秒 |

走っている間は、速さにもメモリにも、ばらつきを超える差がなかった。
1 時間を超える走行では、モジュール版を確かめていない。

### 4.5 ページを HTML 文書から読み込む

ページを、その HTML 文書のアドレスから読み込める（2026-12-14）。
ブラウザがそのアドレスへ移動したときと同じように、文書がウィンドウの `document` になり、`location` がそのアドレスになり、文書のスクリプトが HTML の標準の順に動く。

| 入口 | 書き方 |
| --- | --- |
| `ewgl-run`、`ewgl-run-native` | `--page ADDRESS`（アドレスか、ファイルのパス） |
| C | `ewgl_view_load_page(view, address)` |
| Rust | `View::load_page`、Slint では `WebGlView::load_page` |
| Flutter | `WebGLController.loadPage` |
| C++ | `Host::loadPage` |

Qt Quick の `MapboxGLMap` は地図のための部品で、ページを読み込む入口はない。

**ほかの指定との関係**は次のとおりである。

- `--page` は、ファイルや `--import` と同じ並びの中の 1 つの段である。
  `--page` より前のファイルは、文書を読む前に、起動時の空の文書の中で動く。
  `--page` より後のファイルは、ウィンドウの `load` イベントのあとに動く。
  C、Rust、Flutter でも同じで、`load_page` の前に渡したスクリプトとモジュールが先に動き、後に渡したものは `load` のあとに動く。
- `--url`（`ewgl_view_options.url`）は、ページを読み込むまでの `location` である。読み込んだあとは、文書のアドレスになる。
- `--import-map`（`ewgl_view_options.import_map`）は、ページが最初に持つインポートマップである。
  文書の `<script type="importmap">` は、標準の規則でこれに足される。すでにある規則と、すでに解決に使われた名前は変わらない。
- `--worker` とは一緒に使えない。Worker には文書がない。
- 1 つのウィンドウ（1 つの view）が読み込めるページは 1 つである。2 度目の読み込みはエラーになる。別のページには、別の view を作る。

**動くもの**は次のとおりである。括弧の中は、確かめている `ctest` の試験である（`tests/page`）。
試験はどれも、ファイルから読む場合（`page.*`）と、試験用の HTTP サーバーから読む場合（`http.page.*`）を、2 つのランナーの両方で確かめる。

- アドレスは `http:`、`https:`、`file:`、`data:`。リダイレクトのあとのアドレスが `location` になる（`http.page.redirect`）。
- 文字の符号化は、BOM、応答の `Content-Type`、文書の先頭 1024 バイトの `<meta charset>`（`http-equiv` の形を含む）の順で決まり、どれもなければ UTF-8 である（`page.charset-*`、`http.page.charset`）。
  復号できるのは、UTF-8、UTF-16LE、UTF-16BE、windows-1252（`ISO-8859-1` などの別名を含む）である。
- 文書の木。DOCTYPE、コメント、省略された `<html>`、`<head>`、`<body>`、省略できる終了タグ（`<p>`、`<li>`、`<dd>`、`<dt>`、`<option>`、`<tr>`、`<td>` など）、`<tbody>` の補い、内容を持たない要素（`<br>`、`<img>` など）、`<script>`、`<style>`、`<title>`、`<textarea>` の中の文字、文字参照（名前つきの 2231 個と数値）、SVG と MathML（属性と要素の名前の大文字小文字、`/>`、`<foreignObject>`）（`page.parsing`、`page.implied`、`page.implied-head`）。
- スクリプトの順序（`page.order`、`page.slow`）。
  インラインの通常のスクリプトはその場で動き、`src` のある通常のスクリプトは、届いて動くまで解析を止める。
  `defer` のスクリプトと `type="module"` のスクリプト（インラインも外部も）は、解析のあとに文書の順で動く。
  `async` のスクリプトは、届いたときに動く。
  `nomodule` のスクリプト、JavaScript でない `type` のスクリプト、`for`/`event` が `window`/`onload` でないスクリプトは動かない（`page.errors`）。
- `document.currentScript`、`document.readyState`（`loading`、`interactive`、`complete`）、`readystatechange`、`DOMContentLoaded`、`load`、`pageshow` の順序（`page.events`）。
  `load` は、`async` のスクリプトと、文書の `<img>` の読み込みを待つ。
- `<script type="importmap">`（複数あれば足し合わせる）と、インラインのモジュールの `import.meta.url`（`page.importmap`）。
- `<base href>`。スクリプト、モジュール、`import()`、`<img>`、`fetch`、`Worker` の相対アドレスの基準になる。`location` は変わらない（`page.base`）。
- スクリプトが文書に足した `<script>` 要素。インラインは挿入のときに動き、`src` つきは届いたときに動く。`async = false` にしたものは、挿入の順に動く（`page.dynamic`）。これは、ページを読み込まない場合にも働く。
- イベントハンドラの属性（`onclick="…"`、`<body onload="…">`）と、要素、文書、ウィンドウの `onclick` などのプロパティ（`page.handlers`）。
- `<canvas>` の `width` と `height` の属性。
- エラー（`page.errors`、`page.missing`、`page.no-document`、`http.page.status`）。
  例外と構文エラーは、ウィンドウの `error` イベントになり、後ろのスクリプトは動く。
  届かなかったスクリプトは、その要素の `error` イベントになる。ウィンドウの `error` イベントにはならない。
  どちらも、組み込む側にエラーとして伝わる（ランナーは終了コード 1、C では `on_error`）。
  文書そのものが読めなかったときは、何も読み込まず、同じ経路でエラーを伝える。

**ブラウザと違うところ、実装していないもの**は次のとおりである。

- **`document.write()`、`document.writeln()`、`document.open()` は、`NotSupportedError` を投げる。**
  解析は、文書の全体を受け取ってから始まる。解析の途中に文字を差し込む仕組みはない。
- **新しいページは、新しいグローバルオブジェクトを作らない。**
  `--page` の前に動かしたスクリプトが作ったグローバル変数は、ページから見える。履歴（`history`）、`location` への代入による移動、`<iframe>`、フォームの送信はない。
- **サーバーがエラーの状態（404 など）で返した文書は、読み込まない。** ブラウザは、その応答の本体を表示する。
- **届かなかったスクリプトを、組み込む側にエラーとして伝える。** ブラウザは、コンソールに書くだけである。
- `<link rel="stylesheet">` と `<style>` は、木に残るだけで、何も読み込まず、何にも効かない（CSS の解釈がない）。`load` を待たせることもない。
- `<link rel="modulepreload">`、`<link rel="preload">` は無視する。先読みをしないだけで、結果は変わらない。
- スクリプトの `integrity`、`crossorigin`、`referrerpolicy`、`fetchpriority`、`blocking` の属性は見ない。
- 外部のスクリプトの `Content-Type` は見ない。
- Shift_JIS、EUC-JP など、上に挙げた以外の符号化の文書は、警告を出して UTF-8 として読む。
- HTML の解析のうち、次のものはない。
  書式要素（`<b>`、`<i>`、`<a>` など）の入れ子が崩れているときの修復（adoption agency algorithm と、書式要素の開き直し）。
  表の中に置かれた誤った内容を表の前へ移すこと（foster parenting）。
  `<template>` の内容を別の断片に入れること（子として木に入る）。
  `<select>`、`<form>`、`<frameset>` に固有の規則。
  解析エラーの報告。
  正しく入れ子になった文書は、ブラウザと同じ木になる。
- `window.onerror` を含む `error` イベントの `filename` と `lineno` は空である（4.3 節）。スタックトレースの行は、文書の中の行である。
- `load` イベントは、`document` には届かない（標準どおり）。`load` のあとの `pageshow` の `persisted` は、つねに `false` である。

**実際のページ**として、three.js の WebGPU レンダラを使う 1 つの公開ページ（`index.html` に、インラインの通常のスクリプト、`<style>`、`<script type="module" crossorigin src>`、`modulepreload` がある）を、手を加えずに `--page` で読み込んだ（2026-12-14、開発機、`ewgl-run-native --gl 1280x720`）。
ページは、読み込みの終わりに自分で `body` に付けるクラスを付けるところまで進んだ（`load` イベントから約 38 秒後。`ewgl-run --gl 1280x720` でも同じで、約 41 秒後）。
そこまでにログに出たエラーは、WebGPU の検証エラーだけだった（OpenGL の上の WebGPU の制限。[webgpu.md](webgpu.md)）。文書の読み込みとスクリプトの実行からのエラーはなかった。
このページはクリックのあとに Web Audio を使う。Web Audio がなかったときは、クリックのあとに `AudioContext is not defined` で止まった。
Web Audio（[webaudio.md](webaudio.md)）を入れたあと、同じページを `--page` と `--audio null --audio-capture 30` で読み込み、クリックして W キーを 12 秒押した（2026-12-14、開発機、`ewgl-run-native --gl 1280x720`）。
クリックのあとにエラーは出なかった。ページは `AudioContext` を 1 つ作り、その出力先に届いた信号は無音ではなかった（最大値は約 0.34）。
実際に音を鳴らしての確認はしていない。

### 4.6 Pointer Lock

[Pointer Lock](https://w3c.github.io/pointerlock/) を実装した（2026-12-14）。
確かめているのは、`ctest` の `runtime.pointerlock`、`native.runtime.pointerlock`、`capi.view`、`slint.three`、`flutter.three` である。

- `Element.requestPointerLock()` は Promise を返す。
  利用者の操作（ボタンかキーを押すこと）から 5 秒以内でなければ、`NotAllowedError` で失敗する。直前のロックを `document.exitPointerLock()` で自分から解いたページは、操作なしでもう一度ロックできる。
  文書の中にない要素と、フォーカスのないウィンドウでは、`WrongDocumentError` で失敗する。
  失敗のときは、`document` に `pointerlockerror` が届く。
- `{unadjustedMovement: true}` は `NotSupportedError` で失敗する。組み込む側が送る移動量が、OS の加速を受けているかどうかを、ランタイムは知らない。`false` は受け付ける。
- `document.pointerLockElement`、`document.exitPointerLock()`、`pointerlockchange`。`pointerlockchange` は、Promise が解決する前に届く。
- ロックの間、マウスのイベント（`mousemove`、`mousedown`、`wheel` など）とポインターイベントは、ロックした要素に届く。
  `clientX`、`clientY`、`screenX`、`screenY` は、ロックが始まったときの位置のままである。動いた量は `movementX`、`movementY` に入る。
  動いた量が 0 の移動は、イベントにならない。
  `mouseover` などの出入りのイベントは起きない。ポインターのキャプチャは解かれ、ロックの間の `setPointerCapture` は `InvalidStateError` を投げる。
- `movementX`、`movementY` は、ロックしていないときも、前の位置からの差として入る。
- ロックは、要素が文書から外れたとき、Escape キーが押されたとき、ウィンドウがフォーカスを失ったとき、表示されなくなったとき、組み込む側がポインターを取り戻したと伝えたときに終わる。
  ロックを終わらせた Escape の `keydown` と `keyup` は、ページに届かない。

**組み込む側の役割**は、ロックの間、カーソルを隠し、できればポインターを表示先の中に留め、マウスの移動量を位置なしで送ることである。
ランタイムは、組み込む側の返事を待たずにロックを与える。
移動量を送れない組み込み側が位置を送り続けても、ランタイムは位置の差を `movementX`、`movementY` にする。その場合は、隠れたポインターが表示先の端に着いたところで動きが止まる。

| 組み込み | ロックの通知 | カーソル | 移動量 |
| --- | --- | --- | --- |
| C++（`Host`） | `Host::onPointerLock` | 組み込む側が隠す | `input::Mouse` の `relative`、`movementX`、`movementY`。終了の通知は `input::pointerLockLost` |
| C | `on_pointer_lock` | 組み込む側が隠す | `ewgl_view_mouse_motion`。終了の通知は `ewgl_view_pointer_lock_lost` |
| Qt（`QtInput`、`ewgl-run` のウィンドウ） | 自動 | ウィンドウのカーソルを隠す | X11、Windows、macOS では、ポインターをウィンドウの中央へ戻し続けるので、端で止まらない。Wayland では、Qt にポインターを動かす手段がないので、位置の差になり、端で止まる |
| Qt Quick（`MapboxGLMap`） | 自動 | アイテムのカーソルを隠す | 位置の差。中央へは戻さない |
| Slint（`WebGLView`） | `WebGlView::on_pointer_lock` | 隠す（`mouse-cursor: none`） | 位置の差。Slint には、ポインターを留める手段も、位置なしの移動量を得る手段もない |
| Flutter（`WebGLView`） | `WebGLController.pointerLocked` | 隠す（`SystemMouseCursors.none`） | 位置の差。Flutter にも、同じ手段がない |

`movementX`、`movementY` に OS の加速がかかるかどうかは、組み込む側が送る値で決まる。

## 6. MapLibre GL JS

Mapbox のサービスを使わない地図（自前のタイルだけを使い、ネットワークにつながない機器など）のために、MapLibre GL JS も動かせるようにした（2026-12-03）。
ランタイムは、読み込まれたライブラリが Mapbox GL JS か MapLibre GL JS かを区別しない。違いが出るのは、次の 2 か所だけである。

- **Qt Quick のアイテム**：`library` に `maplibre-gl.js`（6.0 以降は `maplibre-gl.mjs`）、`styleSheet` に `maplibre-gl.css` を渡す。
  アイテムのページ（`mapdriver.js`）は、`mapboxgl` があればそれを、なければ `maplibregl` を使う。`accessToken` は要らない。
- **ロゴと帰属表示**：両方のライブラリのクラス名（`mapboxgl-…` と `maplibregl-…`）を読む。
  MapLibre GL JS は、既定ではロゴを出さず、ソースの `attribution` を帰属表示に出す。

MapLibre GL JS は `tools/fetch-maplibre.sh` で取る（リポジトリには入れていない）。対象は 5.24.1（1 ファイル）と 6.20.0（ES モジュール、4.4 節）である。
6.0 以降は、ファイルから読まれたときに Worker の場所を自分では決めない（HTTP から読まれたときだけ、自分の隣を探す）。
`MapboxGLMap` は、ライブラリの隣の `maplibre-gl-worker.mjs` を `setWorkerUrl` で教える。

| 確かめたこと | 条件 |
| --- | --- |
| 4 つのバンドル（`maplibre-gl.js`、`-csp`、`-dev`、`-csp-worker`）を読み込める | `ctest` の `bundle.maplibre-*`、`worker.maplibre-bundle` |
| raster ソース（256 px の JPEG）、raster-dem ソース（Terrain-RGB、512 px の PNG）と terrain、傾き 60 度、回転 | `ctest` の `maplibre.terrain`。開発機（Mesa）の OpenGL ES で描き、画素、標高（`queryTerrainElevation`）、WebGL のエラーがないことを見る。タイルは試験用のローカルのサーバーが出す |
| GeoJSON の fill と line、`setFilter`、`setLayoutProperty`、`setData` の繰り返し | 同上。画素 |
| `queryRenderedFeatures`、画面の四隅の `unproject`（地形あり）、`easeTo`、`flyTo` | 同上。戻り値と、動いた先 |
| 帰属表示が DOM に作られる | 同上 |
| Qt Quick のアイテム（`MapboxGLMap`）での表示、クエリ、`call`、`invoke`、`on`、画像、スタイルの切り替え、大きさの変更、タッチ | `ewgl-quick-check --maplibre DIR`、開発機。Mapbox GL JS と同じ 72 項目がすべて通る。トークンも通信も要らない |
| 地図を作って消すことの繰り返し、非表示、読み込みの途中での破棄 | `ewgl-quick-check --maplibre DIR life 6`、開発機 |

そのために足した Web API は、`ResizeObserver`、`DocumentFragment`（`document.createDocumentFragment`）、要素の `namespaceURI` の 3 つである。
WebGL 2 の関数は、足していない。上の試験の範囲では、MapLibre GL JS は、実装済みの関数だけを呼んだ。

確かめていないこと、できないことは次のとおりである。

- 6.20.0 で確かめたのは、5.24.1 と同じ地形の試験（`module.maplibre.terrain`）と Qt Quick のアイテムの確認だけである。
- ベクタータイルのスタイル、文字（グリフ）、シンボル、地球表示、`hillshade`、`color-relief`、立体の建物は、MapLibre GL JS では確かめていない。
- Chrome の描画との画素の比較は、MapLibre GL JS ではしていない。
- 性能（毎秒のフレーム数、メモリ）は、MapLibre GL JS では測っていない。
  地形のときにラスターのフェードを切る指定（[quick.md](quick.md) 6 節）が MapLibre GL JS でも効くかどうかも、確かめていない。
- Raspberry Pi 4 や、ほかの GPU（PowerVR など）では動かしていない。
  Mapbox GL JS では、WebGL 2 が受け付けて OpenGL ES 3 が断る引数が地形で見つかった（`renderbufferStorage` の `DEPTH_STENCIL`）。同じ種類の差が MapLibre GL JS の別の呼び出しで出るかどうかは、その機器で `EWGL_GLQUEUE_ERRORS=1` を付けて動かせば分かる。
- ライセンスは、Mapbox GL JS とは別である（MapLibre GL JS は BSD-3-Clause）。

## 7. 限界

- 「確認済み」は、挙げた試験と目視の範囲である。
  WebGL の適合性試験や、Mapbox GL JS のレンダリング試験の全件は通していない。
- 4.1 の表は、名前があるかどうかを調べた結果である。
  名前があっても、4.2 のとおり一部だけを実装したものがある。
- アプリケーションが Mapbox GL JS のプラグインやほかのライブラリを読み込む場合、それらが使う API は調べていない。
