# アーキテクチャ

> この文書は、Mapbox GL JS を Qt で動かす計画として書いた最初の設計書である。
> 判断の根拠を残すために、当時のまま置いている。
> いまの構成（Slint、Flutter、C API、WebGPU、Qt なしのアダプタ）は [overview.md](overview.md) にある。

Phase 0 の調査にもとづく、ランタイムの構成と判断の根拠である。
対象は Mapbox GL JS 3.35.0、Qt 6.12 である。
Phase 0 の計測は Qt 6.11.3 で行った（[research/environment.md](research/environment.md)）。

G1 のレビュー（[reviews/g1.md](reviews/g1.md)）で承認されるまでは、提案である。
「未決定」と書いた項目は、レビューまたは Phase 1 の計測で決める。

## 1. 概要

- **JavaScript エンジンは V8（JIT あり）にする。**
  `QJSEngine` は無改造のバンドルをパースできない。
- **Mapbox GL JS は、配布されている UMD バンドルを 1 文字も変えずに評価する。**
  ソース変換も polyfill の差し込みも行わない。
- **ブラウザは作らない。**
  Mapbox GL JS が実際に使う Web API だけを、Qt の公開 API の上に実装する。
  CSS、レイアウト、HTML の描画は実装しない。
- **描画は OpenGL ES 3.0 へ直接渡す。**
  ランタイムが持つ FBO に描き、テクスチャとして Qt に渡す。
- **Qt への依存は Platform Adapter に閉じ込める。**
  エンジンの API も、抽象層の後ろに置く。

```mermaid
graph TD
    App[アプリケーション：QML、C++、Mapbox GL JS のバンドル]

    subgraph bindings[bindings/qt]
        Quick[Qt Quick のアイテム]
        Widget[Qt Widgets のウィジェット]
        Standalone[単体実行のウィンドウ]
    end

    subgraph runtime[runtime]
        Host[MapHost：1 つの地図の実行環境]
        subgraph webapi[Web API 層]
            DOM[DOM、イベント、HTML パーサー]
            GL[WebGL 2]
            C2D[Canvas 2D、ImageBitmap]
            Net[fetch、Request、Response]
            WK[Worker、structured clone]
            Misc[タイマー、rAF、performance、Storage、URL、Blob、TextDecoder]
        end
        Engine[エンジン抽象層]
        PA[Platform Adapter のインターフェース]
    end

    V8[V8]
    subgraph qt[Platform Adapter の Qt 実装]
        QtCore[イベントループ、QThread]
        QtNet[QNetworkAccessManager]
        QtGui[QImage、QPainter、フォント、画像のデコード]
        QtGL[QOpenGLContext、OpenGL ES 3.0]
    end

    App --> bindings
    bindings --> Host
    Host --> webapi
    webapi --> Engine
    webapi --> PA
    Engine --> V8
    PA --> qt
```

## 2. 判断の一覧

| 番号 | 判断 | 根拠 | 状態 |
| ---: | --- | --- | --- |
| D1 | エンジンは V8（JIT あり） | `QJSEngine` はパース不可。小さなインタプリタ方式のエンジンは WebAssembly と `Intl` を持たず、タイル解析が 6〜18 倍遅い | **確定**（2026-11-20。SoW の標準案からの変更） |
| D2 | エンジン抽象層を置く。ほかのエンジンの実装は持たない | V8 の API は版によって変わるので、その変更を 1 か所に閉じ込める | **確定**（2026-11-29。小型構成の代替案は取り下げた） |
| D3 | UMD バンドル（`mapbox-gl.js`、または CSP 用の 2 ファイル）と、ES モジュールのビルド（`dist/esm/`、MapLibre GL JS 6 以降）の両方を読み込める | はじめは UMD だけを対象にして、モジュールのローダーを作らなかった。MapLibre GL JS が 6.0 から ES モジュールだけになったので、ローダーを足した（[compatibility.md](compatibility.md) 4.4 節） | **確定**（2026-12-04。UMD だけとした案からの変更） |
| D4 | Worker は `QThread` ごとに isolate を 1 つ持つ。`{type: 'module'}` のときは ES モジュールとして、そうでなければクラシックスクリプトとして評価する | ライブラリが求めるとおりに動かす。はじめはどちらもクラシックスクリプトとして評価していた | **確定**（2026-12-04） |
| D5 | Canvas 2D は `QImage` と `QPainter` で実装する | アイコン 1,656 件中 1,653 件が Chrome と許容範囲で一致。Qt Canvas Painter は GPLv3 で、この用途に向かない | **確定**（2026-11-20） |
| D6 | WebGL 2 は OpenGL ES 3.0 へ直接対応させ、ANGLE を挟まない | 記録した呼び出しの再生で GL のエラー 0、シェーダは無変換 | 提案 |
| D7 | 描画先はランタイムの FBO（`RGBA8` と `DEPTH24_STENCIL8`） | Standard が既定のフレームバッファの深度をコピーする | 提案 |
| D8 | DOM は最小実装。CSS とレイアウトは実装しない | 実験のホストは 326 行で `load` から破棄まで通った | 提案 |
| D9 | ロゴと帰属表示は、DOM の状態を読んで Qt の側で描く | CSS を描かないため。表示は規約上の義務 | 提案 |
| D10 | ネットワークは `QNetworkAccessManager` の上の `fetch` 1 経路 | Mapbox は `file:` 以外をすべて `fetch` に通す | 提案 |
| D11 | Mapbox GL JS を同梱しない。課金と計測の通信を妨げない | Product Terms 2.14 | 確定（SoW 3.1） |
| D12 | Qt の Private API を使わない | これまでの構成はすべて公開 API で足りた | 提案（Qt Quick との結合は Phase 2 で再確認） |
| D13 | メインの JS は、Qt Quick のアイテムでは専用のスレッドで、単体の実行ファイルでは GUI スレッドで動かす | 3.2 節 | **確定**（2026-11-29。Qt Quick のアイテムをこの形で作った） |
| D14 | Qt の基準の版は 6.12 | Phase 0 の計測は 6.11.3 で行ったので、Phase 1 の最初に 6.12 でやり直す | **確定**（2026-11-20） |
| D15 | 対象は Linux（x86_64 と、aarch64 の Jetson Orin Nano）だけ。表示は Wayland | Windows と macOS は対象にしない | **確定**（2026-11-20） |

## 3. 実行モデル

### 3.1 スレッド

| スレッド | 持つもの | 役割 |
| --- | --- | --- |
| マップスレッド | V8 の isolate、DOM、WebGL のコンテキスト | Mapbox GL JS の本体。スタイル、配置、描画 |
| Worker スレッド（既定で 2） | V8 の isolate を 1 つずつ | タイルの取得と解析、グリフの生成、3D モデルのデコード |
| Qt の GUI スレッド | ウィンドウ、入力 | 入力をマップスレッドへ渡し、結果のテクスチャを表示する |
| Qt Quick の描画スレッド | シーングラフ | テクスチャを合成する |

- Worker は、Mapbox GL JS が `new Worker()` を呼んだときに作る。
  Worker のプールは全 `Map` で共有される。
- スレッド間で JS の値は共有しない。
  渡すのは structured clone の結果と、所有権を移した `ArrayBuffer` だけである。
- `QImage` と `QPainter` は、Worker スレッドでも GUI スレッドと同じ結果を出した（[research/canvas2d.md](research/canvas2d.md)）。

### 3.2 マップスレッドをどこに置くか

Mapbox GL JS は、描画フレームの中で WebGL を同期的に呼ぶ。
本体の JS を動かすスレッドの置き場所には、2 つの案があった。

| 案 | 内容 | 長所 | 短所 |
| --- | --- | --- | --- |
| A | GUI スレッドで動かす | 単純。DOM と入力の受け渡しにスレッド間通信が要らない | 重いフレームが UI を止める。計測では、読み込み中の最悪のフレームが GL だけで 54〜188 ms だった |
| B | 専用のスレッドで動かす | UI を止めない | 入力、リサイズ、C++ からの API 呼び出しが非同期になる |

Qt Quick のアイテム（`MapboxGLMap`）は、案 B で作った（[quick.md](quick.md) 2 節）。
地図が重いフレームを描いている間も、画面のほかの部分を止めないためである。
地図を変えるメソッドはすぐに戻り、地図に問い合わせるメソッドだけが地図のスレッドの応答を待つ。
単体の実行ファイル（`ewgl-run`）は、案 A のままである。地図のほかに止めて困る UI がないからである。

どちらの場合も、WebGL の呼び出しを OpenGL ES に渡すのは、さらに別の GL のスレッドである（[glthread.md](glthread.md)）。
Web API 層は、どちらの案でも同じコードで動く。

### 3.3 イベントループ

- 各スレッドは Qt のイベントループを回す。
- タスク（タイマー、メッセージ、ネットワークの完了、入力）は Qt のイベントとして届き、1 つ処理するごとに V8 のマイクロタスクを空にする。
- `requestAnimationFrame` のコールバックは、表示の更新に合わせて呼ぶ。
  単体実行では `QWindow::requestUpdate()`、Qt Quick では `QQuickWindow` のフレームの合図を使う。
- `requestIdleCallback` は実装しない。
  Mapbox GL JS は、ない場合に `setTimeout(0)` を使う。

### 3.4 1 フレームの流れ

1. Qt が表示の更新を知らせる。
2. マップスレッドが `requestAnimationFrame` のコールバックを呼ぶ。
3. Mapbox GL JS が WebGL を呼ぶ。
   ランタイムは引数を検証し、OpenGL ES の関数を呼ぶ。描画先はランタイムの FBO である。
4. コールバックが終わったら、FBO の色のテクスチャを表示側へ渡す。
5. 表示側が合成する。

- 計測では、GL の呼び出しは 1 フレーム約 2,700〜4,900 回、時間は中央値で 2〜3 ms だった（[research/webgl2.md](research/webgl2.md)）。
- `preserveDrawingBuffer` が `false` なので、渡したあとの FBO の内容は保たなくてよい。
  テクスチャを 2 枚持って入れ替える方法が使える。

## 4. 構成要素

### 4.1 エンジン抽象層

Web API 層は V8 の型に直接触れず、次の操作だけを使う。

| 操作 | 用途 |
| --- | --- |
| スクリプトの評価、コードキャッシュ | バンドルのロード |
| グローバルとクラスの定義、ホスト関数の登録 | Web API の公開 |
| 値の変換（数値、文字列、オブジェクト、配列） | 引数と戻り値 |
| 型付き配列と `ArrayBuffer` のポインタと長さの取得 | WebGL と Canvas へのデータ渡し |
| ホストが確保したメモリを `ArrayBuffer` として見せる | ネットワークの応答、画像の画素 |
| `ArrayBuffer` の切り離しと、別のエンジンへの移転 | Worker との通信 |
| structured clone の直列化と復元 | 同上 |
| マイクロタスクの実行、Promise の生成と解決 | 非同期処理 |
| 例外の取得、スタックトレース | エラーの報告 |
| 弱参照とファイナライザ | GL のオブジェクトの解放 |

- structured clone は、V8 の `ValueSerializer` で実装した。
- **呼び出しの多い WebGL の束縛は、抽象層を通さない専用の経路を持つ。**
  1 フレームに数千回呼ばれるので、仮想関数と値の箱詰めを避ける。
  V8 での JS から C++ への呼び出しは 1 回 15〜144 ns だった。
- **ネイティブのオブジェクトを持つ JS のオブジェクトを作る操作を、抽象層に加えた**（`Engine::wrap`）。
  キャンバス、パス、グラデーション、デコードした画像がこれを使う。
  ネイティブ側は、JS のオブジェクトが回収されたときに解放する。
  持っているメモリの量を V8 に伝えるので、画像を多く作ると回収が早まる。
- **structured clone は、JS が定義するクラスと、ネイティブのオブジェクトを運べる。**
  `ImageData` は、書き込みのフックが配列に直し、読み出しのフックが作り直す。
  `ImageBitmap` は、デコードした画素を複製せずに共有して渡す。画素は作ったあと変えない。
  V8 は値を読み出している途中で JS を実行させないので、読み出しのフックは値を読み終えてから呼ぶ。

### 4.2 Web API 層

実装する範囲は、実験で Mapbox GL JS が触れたメンバーを起点にする（[research/web-platform.md](research/web-platform.md)）。

| 部品 | 内容 | Qt 側の実装 | 規模の目安 |
| --- | --- | --- | --- |
| DOM | 要素の木、属性、クラス、スタイルの保持、サイズ、イベントの配送 | 独自。サイズと入力は表示側から受け取る | メンバー約 200 |
| HTML | 帰属表示の断片の解析と直列化 | 独自 | 小 |
| WebGL 2 | メソッドとプロパティ 104、定数 104、拡張 9 | OpenGL ES 3.0 | 変換が要るもの約 28、そのまま渡せるもの 76 |
| Canvas 2D | パス、塗り、線、グラデーション、クリップ、テキスト、`getImageData` | `QImage`、`QPainter`、`QRawFont` | メンバー 45 |
| 画像 | `createImageBitmap(Blob)`、`ImageBitmap`、`ImageData` | `QImage`（PNG、JPEG、WebP） | 小 |
| ネットワーク | `fetch`、`Request`、`Response`、`Headers`、`AbortController` | `QNetworkAccessManager` | 中 |
| Worker | `Worker`、`postMessage`、`MessageChannel`、structured clone、転送 | `QThread`、イベントの投函 | 中 |
| その他 | タイマー、`performance`、`URL`、`Blob`、`TextDecoder`、`localStorage`、`navigator`、`screen`、`location`、`matchMedia` | Qt Core | 小が多数 |

- **`WorkerGlobalScope` は Worker にだけ定義する。**
  Mapbox GL JS は、この有無でメインスレッドと Worker を見分ける。
- **`WebGL2RenderingContext` の定数は、コンテキストのない Worker にも定義する。**
- **Web の IDL が定める引数の変換（辞書の読み出しなど）は、ランタイムが行う。**
  `setTransform(DOMMatrix)` や `new MouseEvent(type, init)` では、引数のプロパティを読む必要がある。

### 4.3 WebGL 2

詳細は [research/webgl2.md](research/webgl2.md) にある。
設計に関わる点だけを挙げる。

- **既定のフレームバッファ**は、`bindFramebuffer(null)` をランタイムの FBO に置き換えて実現する。
- **オブジェクト**（バッファ、テクスチャ、プログラムなど）は、JS のラッパーが OpenGL の名前を持つ。
  Mapbox GL JS はプログラムを削除しないので、コンテキストの破棄ですべて解放する。
- **画像のアップロード**では、行の反転、アルファの乗算、チャンネルの削減をランタイムが行う。
- **コンテキストの喪失**は、`WEBGL_lose_context` と、GPU のリセットの通知の両方で起こす。
- **入力の検証**は省略しない（SoW 9 節）。
  バッファの長さと範囲、列挙値、オブジェクトの所属を、OpenGL を呼ぶ前に調べる。
  Phase 0 の再生は検証を実装していないので、検証を入れた状態での時間は Phase 1 で測る。
- **拡張**は、ネイティブの拡張がある場合だけ `getExtension` で返す。

Phase 1 の実装（`runtime/webgl/`）で決まった点を挙げる。

- **WebGL のコンテキスト 1 つに、ネイティブの OpenGL ES のコンテキストを 1 つ対応させる。**
  `loseContext()` は、ネイティブのコンテキストごと破棄する。
  削除されずに残ったオブジェクトは、このとき一度に解放される。
- **1 つの Host が同時に持てる WebGL のコンテキストは 1 つである。**
  失ったあとで、別のキャンバスから新しいコンテキストを作ることはできる。
  地図を 2 つ同時に表示するには、Host を 2 つ使う。
- **束縛の状態は、ランタイムが写しを持つ。**
  束縛したオブジェクトを問い合わせに返すためと、検証のためである。
  JS のオブジェクトは、どこにも束縛されていないあいだだけ回収の対象になり、回収されたら GL のオブジェクトを消す。
- **検証の範囲は、データの外を読み書きさせないことである。**
  渡された配列の大きさ、描画が参照する頂点とインデックスの範囲、ユニフォームブロックに対するバッファの大きさを、OpenGL を呼ぶ前に調べる。
  OpenGL ES はこれらを未定義とし、WebGL はエラーにすると定めている。
  インデックスの最大値を調べるために、インデックスバッファは写しをメモリに持つ。
  OpenGL ES が自分でエラーにする引数（未知の列挙値など）は、ドライバに任せ、そのエラーを `getError()` が返す。
  WebGL の適合性試験が求める検証のすべてを実装したのではない。
- **アクセストークンがないと、Mapbox GL JS は読み込みの直後に自分でキャンバスを消す**（`Map#_revokeAuth`）。
  ランタイムはこれを妨げない（SoW 3.1）。
  トークンなしの自動試験は、消される前のフレームの画素を読んで確かめる。

### 4.4 Canvas 2D とテキスト

詳細は [research/canvas2d.md](research/canvas2d.md) にある。

- コンテキストは `QImage`（`Format_ARGB32_Premultiplied`）への `QPainter` である。
- 用途は、アイコンのラスタライズ、漢字などのグリフの生成、画像からの画素の取り出しの 3 つである。
- グリフは Chrome と 1 画素以内で一致するが、ビット単位では一致しない。
  フォントの選び方（総称ファミリ `sans-serif` の解決）は Chrome と違う。
  アプリケーションがフォントのファミリを指定することを勧める。

Phase 1 の実装（`runtime/platform/qt/qtgraphics.cpp`、`runtime/webapi/js/29-canvas.js`）で決まった点を挙げる。

- **描画は C++、状態の写しと引数の整理は JS に置く。**
  Canvas 2D の呼び出しは 1 セッションで数千回なので、WebGL と違い、エンジン抽象層を通す。
  V8 に依存するコードは、この部分にはない。
- **ウィンドウと Worker が、同じ実装を使う。**
  Platform Adapter の `Graphics` を 1 つ作り、Host ごとに組み込む。
  `QGuiApplication` が要る（フォントのため）。表示先がないときは、Qt の `offscreen` プラットフォームで動く。
- **画像のデコードは、スレッドプールで行う。**
  `createImageBitmap(blob)` は、データを写してから別のスレッドでデコードし、結果をタスクとして返す。
  Host を破棄するときは、進行中のデコードが終わるのを待つ。
- **デコードする形式は、PNG、JPEG、WebP、GIF に限る。**
  形式は、MIME タイプではなくデータの先頭から判定する。
  Qt に入っているほかの形式のプラグイン（SVG、TIFF、PDF など）には届かない。
- **大きさの上限は、1 辺 32,767 画素、合計 2^26 画素（RGBA で 256 MB）である。**
  キャンバス、画像、`getImageData` の範囲に適用する。
  上限を超えるキャンバスは画素を持たず、描画は何もしない。超える読み出しとデコードは失敗する。
- **`ImageBitmap` は、premultiply していない RGBA で持つ。**
  テクスチャに上げるときは、`UNPACK_PREMULTIPLY_ALPHA_WEBGL` と `UNPACK_FLIP_Y_WEBGL` に従う。
  ブラウザは `ImageBitmap` に対してこの 2 つを無視するので、ここは仕様と違う。
  Mapbox GL JS は、画像を上げるときにこの 2 つを毎回設定するので、結果は同じになる。
- **実装していないもの**は、影、`filter`、パターン、`arcTo`、`roundRect`、当たり判定、SVG のパス文字列からの `Path2D`、文字の方向と字間、`OffscreenCanvas` の WebGL、`convertToBlob` である。
  影などのプロパティは値を保持するだけで、描画には効かない。メソッドは存在しない。
  `source-in` などの合成は、描いた図形の内側にだけ効く（ブラウザはキャンバス全体に効く）。
  フォントの大きさは、整数の画素に丸める。
- **`<img>` は、取得とデコードだけを行う。**
  `src` を代入すると `fetch` で取得し、`load` か `error` を配送する。
  Standard スタイルが色の表（LUT）を data URL から読むのに使う。

### 4.5 ネットワーク

- リクエストは、Mapbox GL JS が組み立てた URL、メソッド、ヘッダー、本体をそのまま送る。
  リファラは、アプリケーションが設定した `location` から作る。
- 中断は `QNetworkReply::abort()` に対応させる。
- Worker スレッドからのリクエストも、同じ `fetch` で受ける。
  `QNetworkAccessManager` をスレッドごとに持つか、1 つのスレッドに集めるかは、Phase 1 で決める。
- HTTP のキャッシュは Qt のディスクキャッシュを使い、**端末ごとに持ち、30 日で消す**（[research/licenses.md](research/licenses.md) の 3.6）。実装済み（[quick.md](quick.md) 2 節）。
  `Cache` API は最初は実装しない。Mapbox GL JS は、ない場合にそのまま動く。
- 許すスキームは `http:` と `https:` を既定にする。
  アプリケーションが、独自のスキームと `file:` を明示的に許可できるようにする。

### 4.6 Platform Adapter

Web API 層が Qt を直接呼ばないように、次のインターフェースを置く。

| インターフェース | 内容 | Qt での実装 |
| --- | --- | --- |
| イベントループとタイマー | タスクの投函、遅延実行 | `QCoreApplication`、`QTimer` |
| スレッド | Worker の生成と終了 | `QThread` |
| HTTP | リクエスト、応答のストリーム、中断 | `QNetworkAccessManager` |
| 画像と 2D の描画（`Graphics`） | デコード、パス、テキスト、フォントの寸法。Canvas 2D の束縛ごと Qt 側に置く | `QImage`、`QImageReader`、`QPainter`、`QRawFont` |
| GL のコンテキスト | 生成、カレントにする、拡張の問い合わせ | `QOpenGLContext`、`QOffscreenSurface` |
| 表示先 | サイズ、ピクセル比、フレームの合図、テクスチャの受け渡し | `QWindow`、`QQuickItem`、`QOpenGLWidget` |
| 保存領域 | `localStorage`、キャッシュの場所 | `QSettings`、`QStandardPaths` |
| 環境 | 言語、ユーザーエージェント、画面の大きさ | `QLocale`、`QScreen` |

Qt 以外の実装（SDL、DRM/KMS など）は、このインターフェースの別の実装として作れる。
初期の範囲では作らない（SoW 8 節）。

### 4.7 Qt への組み込み

| 形 | 表示の方法 | 状態 |
| --- | --- | --- |
| 単体実行 | `QWindow` に描画結果のテクスチャを転送し、その上にロゴと帰属表示を描く | Phase 1（実装済み） |
| Qt Widgets | `QOpenGLWidget` の中にテクスチャを描く | Phase 2 |
| Qt Quick | 共有したコンテキストのテクスチャを、`QNativeInterface::QSGOpenGLTexture::fromNative()` でシーングラフに渡す | Phase 2 |

- Qt Quick に渡す関数は公開 API である（`QtQuick/qsgtexture_platform.h`）。
- **Qt Quick の描画が OpenGL で動いていることが前提になる。**
  Linux と組み込みでは OpenGL が既定である。
  対象を Linux に限ったので（D15）、既定のままでよい。
  アプリケーションが Vulkan の描画方式を選んだ場合は対応しない。
- 地図の上に重ねる QML のアイテム、クリップ、透明度、変形は、地図がテクスチャつきの通常のアイテムになるので、シーングラフがそのまま扱う。
- **デスクトップ GL 向けにビルドされた Qt から、OpenGL ES のコンテキストを作れた**（`xcb` と `wayland`）。
  デスクトップ GL 4.6 のコンテキストでも Streets の再生は通ったので、Qt Quick がデスクトップ GL で動いている場合は、同じ種類のコンテキストを使う選択肢もある。

Phase 1 の実装（`runtime/platform/qt/`、`runtime/input.h`、`runtime/overlay.h`）で決まった点を挙げる。

- **OpenGL のコンテキストを 2 つ使い、テクスチャを共有する。**
  1 つはページ（WebGL）のもので、ランタイムのテクスチャに描く。
  もう 1 つは表示用で、そのテクスチャをウィンドウへ転送し、上にロゴと帰属表示を `QPainter` で描く。
  表示の処理がページの OpenGL の状態に触れないので、状態の保存と復元が要らない。
  Qt Quick へ渡すときも、同じ「共有したテクスチャ」の形になる（R5）。
- **入力は、表示側が「何が起きたか」を伝え、ランタイムが DOM のイベントにする**（`runtime/input.h`）。
  マウス、ホイール、キー、タッチ、大きさ、フォーカス、表示と非表示である。
  フォーカスの移動、`click` と `dblclick` の合成、`mouseover` と `mouseout` は、ランタイムの側で行う。
  レイアウトがないので、ポインタの対象は、つねに地図のキャンバスである。
- **ロゴと帰属表示は、DOM の状態を読んだ結果を表示側へ渡す**（`runtime/overlay.h`）。
  渡すのは、表示するか、どの隅か、折りたたむか、帰属表示の文字列とリンクである。
  フレームの終わり、入力のあと、文書の木が変わったあとに読み直し、前回と違うときだけ知らせる。
  描画と、押された位置の判定は、表示側（`QtMapOverlay`）が行う。寸法は `mapbox-gl.css` に合わせた。
- **ロゴの画像は、アプリケーションが渡す `mapbox-gl.css` から取り出す。**
  ランタイムは写しを持たない（[research/licenses.md](research/licenses.md) の 3.5）。
  スタイルシートがないときは、名前を文字で描く。規約が求める表示にはならないので、スタイルシートを渡す必要がある。
- **リンクを開く動作は、表示側のコールバックである。**
  既定は `QDesktopServices::openUrl()` で、ブラウザのない機器では差し替える。
  「Improve this map」のリンクには、Mapbox GL JS がアクセストークンを入れる。ログに出すときは消す必要がある。
- **捕まえられなかった例外は、まずページへ `error`（Promise の拒否は `unhandledrejection`）として配送する。**
  リスナーが `preventDefault()` を呼ばなければ、Host の `onUncaught` へ渡す。
- **段階ごとのログを、Host の `onLog` で受け取れる。**
  区分は、`memory`（Host の終了時のヒープの大きさ）、`startup`（エンジンと Web API の初期化時間）、`worker`（生成、スクリプトの評価時間、終了）、`webgl`（コンテキストの生成と喪失、ドライバの名前）、`net`（リクエストごとの結果と時間。トークンは消す）、`frame`（60 フレームごとのコールバックと表示の時間）である。
  Worker のログは、ウィンドウの側へまとめて届く。

### 4.8 アプリケーションから見た形

- アプリケーションは、Mapbox GL JS のバンドル、アクセストークン、初期化のスクリプトを渡す。
  初期化のスクリプトは、ウェブページに書くものと同じ JavaScript である。
- C++ と QML からは、JS の式の評価、関数の呼び出し、イベントの購読を行う。
  よく使う操作（中心、ズーム、スタイルの変更）の型つきの API は、Phase 2 で `Map` の公開 API に対応させて作る。
- マーカーとポップアップは DOM と CSS で描かれるので、そのままでは表示されない。
  位置（`map.project()` の結果）を Qt の側へ知らせ、QML のアイテムとして描く方法を用意する。

## 5. データの流れとコピー

| 経路 | コピーの回数 | 方法 |
| --- | ---: | --- |
| HTTP の応答 → `ArrayBuffer` | 0 または 1 | ホストのメモリを `ArrayBuffer` として見せる。`QNetworkReply` から連続した領域で受け取れるかは未確認 |
| Worker → メイン（バケットの頂点データ） | 0 | `ArrayBuffer` の所有権を移す |
| 型付き配列 → `glBufferData` | 0（GL の内部を除く） | ポインタを直接渡す |
| 画像 → テクスチャ | 1 | 反転と乗算の変換。変換が不要なら 0 |
| `getImageData` → `ImageData` | 1 | 乗算済みから非乗算への変換 |
| FBO → Qt Quick | 0 | テクスチャを共有する |

Worker からメインへ移るデータは、約 2 分のセッションで 100 MB を超える（[research/api-inventory.md](research/api-inventory.md) の 6.5）。
V8 では、JS が確保した `ArrayBuffer` もコピーなしで移せることを確かめた。

## 6. ディレクトリの構成

SoW 10 節の成果物の配置に合わせる。

```text
runtime/
  engine/        エンジン抽象層と V8 の実装
  webapi/        Web API 層（dom、webgl、canvas、fetch、worker など）
  platform/      Platform Adapter のインターフェース
  platform/qt/   Qt での実装
bindings/qt/     Qt Quick、Qt Widgets、単体実行のウィンドウ
examples/        単体実行、Qt Quick、Qt Widgets の例
tests/           互換性の試験と、Phase 0 の実験プログラム
tools/           API の抽出、記録、比較のスクリプト
docs/            この文書、調査、互換性、性能
third_party/     Mapbox GL JS と V8（コミットしない）
```

## 7. 対応の範囲と優先度

SoW 3.1 は、機能ごとに対応の範囲を明記することを求めている。
詳細は Phase 1 以降に `docs/compatibility.md` で管理する。

| 優先度 | 機能 | 必要なもの | 根拠 |
| --- | --- | --- | --- |
| 1（Phase 1） | ベクタータイル、スタイル、ラベル、アイコン、パン、ズーム、リサイズ | 4 節の部品すべて | Streets で記録と再生を確認 |
| 1（Phase 1） | Standard スタイル（3D の建物、影、モデル） | WebAssembly、`ImageBitmap` の転送 | 同上 |
| 2 | ラスタータイル、ラスタ DEM、地形、地球表示、ヒートマップ | 画像のデコード、浮動小数点のレンダーターゲット | ラスタ DEM と地形は、開発機で動作を確認した（[compatibility.md](compatibility.md)）。ほかは、API は棚卸し済みで、動作は未確認 |
| 2 | タッチ入力、キーボード、`queryRenderedFeatures`、カメラのアニメーション | イベントの配送 | マウスとキーは確認済み。タッチは未確認 |
| 2 | カスタムレイヤー | WebGL のコンテキストをそのまま渡す | 未確認 |
| 3 | マーカー、ポップアップ、ナビゲーションなどのコントロール | Qt の側での描画（4.8） | DOM と CSS に依存する |
| 3 | `CanvasSource`、`ImageSource` | Canvas と画像 | 未確認 |
| 対象外（当面） | `VideoSource`、全画面表示、`GeolocateControl` | 動画、位置情報 | 別の Qt モジュールが要る |

## 8. セキュリティ

- **JS、タイル、画像、フォントは外部からの入力として扱う。**
- WebGL の引数は、OpenGL を呼ぶ前に検証する（4.3）。
- 画像のデコードは `QImageReader` に任せ、寸法の上限を設ける。
- ネットワークは、許可したスキームと、アプリケーションが決めた範囲に限る（4.5）。
- V8 は、ポインタ圧縮とサンドボックスを切った設定でビルドしている。
  システムの C++ ライブラリとリンクするための選択で、Chromium と同じ防御は持たない。
  実行するコードは Mapbox GL JS とアプリケーションのスクリプトに限られるが、スタイルの式やタイルの内容が JS の実行経路に影響しうるので、V8 の更新には追従する。
- 動的 `import()` は、既定では拒否する。
  Mapbox GL JS が使うのは、独自のタイル供給元を読み込むときだけである。

## 9. リスクと未確認の事項

| 番号 | 事項 | 影響 | 確かめる時期 |
| ---: | --- | --- | --- |
| R1 | Mapbox の規約上、この実行形態が認められるか（ブラウザ以外の環境、競合の条項）。車両向けのライセンスは、製品を開発する会社が取得する | 製品を開発する会社の判断 | 製品を開発する会社へ伝える |
| R2 | メインスレッドの 1 フレームの時間（JS、束縛、検証、GL の合計） | 滑らかさ。エンジンと D13 の選択 | 計測済み（[performance.md](performance.md)）。負荷のあるマシンで、Streets は中央値 10〜16 ms、Standard の 3D は 43〜94 ms。8 割以上が Mapbox GL JS の JS で、Qt WebEngine と同程度か短い。対象の機器では未計測 |
| R3 | V8 の大きさ（約 44 MB）とビルド（87 分、専用の道具） | 「軽量」という目的。配布と保守 | G1 で受け入れを判断 |
| R4 | Jetson Orin Nano（aarch64、NVIDIA の GPU、Wayland）での動作。V8 の aarch64 向けビルド、Jetson 上の Qt 6.12、OpenGL ES の拡張の有無が未確認 | 対象の機器 | Phase 1（x86_64 と並行） |
| R5 | Qt Quick とのテクスチャの共有と、描画スレッドとの同期 | Phase 2 の設計 | Phase 2 の最初 |
| R6 | Qt 6.12 での再確認（Phase 0 の計測は 6.11.3） | Canvas 2D と WebGL の結果 | Phase 1 の最初 |
| R7 | Mapbox GL JS の更新で、使う Web API が増える | 継続的な保守 | 版ごとに抽出スクリプトで差分を見る |
| R8 | 描画の結合（ここまでの確認は、部品ごとである） | Phase 1 の受入基準 | 確認済み。Streets と Standard で、Qt WebEngine の描画と画素で一致した |
| R9 | WebGL の検証を入れたときの呼び出しコスト | R2 | 計測済み。JS からの 1 回の呼び出しが、ドライバの時間を含めて 66〜290 ns（状態の変更 66〜152 ns、検証つきの `drawElements` 259〜287 ns）。1 フレーム 4,900 回で 1 ms 前後。Mesa、Intel の GPU での値で、Jetson では未計測 |
| R10 | isolate 1 つあたりのメモリ（3 つ使う） | メモリの使用量 | 一部を計測。プロセス全体の PSS は Streets で 536 MB、Standard で 801 MB（Qt WebEngine より 2〜3 割少ない）。Worker のヒープと、無名メモリの内訳は未計測 |

## 10. Phase 1 の進め方

SoW 5 節の実装項目を、依存の順に並べる（[research/web-platform.md](research/web-platform.md) の 8 節）。

| 順 | 内容 | 到達点 |
| ---: | --- | --- |
| 1 | エンジン抽象層と V8、イベントループ、タイマー、コンソール | バンドルの評価 |
| 2 | DOM、HTML パーサー、環境の値、`fetch` | `new mapboxgl.Map()` が完了し、スタイルを取得する |
| 3 | `Worker`、structured clone、`ArrayBuffer` の移転 | タイルが解析される |
| 4 | WebGL 2 の束縛と FBO、単体実行のウィンドウ | 背景と図形が描かれる |
| 5 | Canvas 2D、`ImageBitmap`、画像のデコード | ラベルとアイコンが描かれる（Streets の初回描画） |
| 6 | 入力、リサイズ、エラーの報告、ロゴと帰属表示 | Phase 1 の受入基準 |
| 7 | Standard スタイル、計測とプロファイルの取得 | G2 |

- 2 と 3 の正しさは、Phase 0 のブラウザなしのホスト（`tools/web-host/`）の記録と突き合わせて確かめる。
- 4 と 5 の正しさは、Chrome での記録の再生（`tests/gl/`、`tests/canvas/`）と突き合わせて確かめる。
- 6 の入力は、Qt のイベントを合成して表示先へ送り、無改造のバンドルの地図が動くことを確かめる（`tests/runtime/render/input.js`）。
- 未対応の API と機能は [compatibility.md](compatibility.md) にまとめる。
- 7 の計測の方法と、Qt WebEngine との比較は [performance.md](performance.md) にまとめる。
- 4 と 5 の描画は、自作のスタイルを無改造のバンドルで描き、描画バッファの画素を読んで確かめる（`tests/runtime/render/`）。
  ラベルは、漢字だけにすると、グリフをローカルのフォントから作るので、通信なしで確かめられる。
- 5 の Streets の初回描画は、トークンを使って人が確かめる（`examples/streets/`）。1 回の実行が、地図の読み込み 1 回として課金される。
- 試験は、Mapbox のサーバーを使わない自作のスタイルを基本にする。
  Mapbox のスタイルを使う確認は、人が操作する範囲にとどめる（[research/licenses.md](research/licenses.md) の 6 節）。

規模の目安として、Phase 0 の実験コードは、WebGL の再生が 662 行、Canvas の再生が 650 行、ブラウザなしのホストが 1,169 行である。
製品の品質にするには、引数の変換、検証、エラー処理、オブジェクトの寿命の管理が加わるので、この数倍になると見込む。
工数の見積もりは、G1 で範囲（対応する OS、優先度 2 の機能を含めるか）を決めてから出す。
