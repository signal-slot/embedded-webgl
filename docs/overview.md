# 全体像

embedded-webgl は、WebGL や WebGPU で描く Web ページを、ブラウザなしでアプリケーションに組み込むランタイムである。
この文書は、いまの構成を 1 か所で説明する。
`docs/architecture.md` は、Mapbox GL JS を Qt で動かす計画として書いた最初の設計書で、当時の判断の根拠を残している。
いまの構成と食い違う箇所は、この文書が正しい。

## 1. 何をするものか

- **ページの JavaScript を、1 文字も変えずに動かす。**
  three.js、Mapbox GL JS、MapLibre GL JS の配布物をそのまま読み込む。
  ライブラリごとの特別扱いはランタイムに入れない。
- **ブラウザは作らない。**
  CSS、レイアウト、HTML の描画は持たない。
  画面に出るのは、ページが WebGL または WebGPU で描いたキャンバスである。
  ほかの要素は DOM の木には居るが、描かれない。
- **アプリケーションの画面の一部になる。**
  ページは OpenGL のテクスチャへ描き、ツールキットがそれを自分の部品として表示する。
  ページの上下に、ツールキットの部品を重ねられる。

## 2. 層

```mermaid
graph TD
    App[アプリケーション]
    Slint[Slint: bindings/rust]
    Flutter[Flutter: bindings/flutter]
    Quick[Qt Quick: runtime/quick]
    CAPI[C API: runtime/capi/ewgl.h]
    Host[Host: runtime/host]
    WebAPI[Web API 層: runtime/webapi/js]
    GL[WebGL 2: runtime/webgl]
    GPU[WebGPU: runtime/webgpu]
    Engine[エンジン抽象層と V8: runtime/engine]
    Native[Qt なしのアダプタ: runtime/platform/native]
    QtAd[Qt のアダプタ: runtime/platform/qt]

    App --> Slint --> CAPI
    App --> Flutter --> CAPI
    App --> Quick --> Host
    CAPI --> Host
    Host --> WebAPI --> Engine
    WebAPI --> GL
    WebAPI --> GPU
    Host --> Native
    Host --> QtAd
```

| 層 | 場所 | 役割 |
| --- | --- | --- |
| エンジン抽象層 | `runtime/engine` | V8 を包む。上の層は V8 の型を直接は使わない（WebGL のバインディングだけは速度のために直接使う） |
| Web API 層 | `runtime/webapi/js` | DOM、イベント、fetch、Worker、Canvas 2D、モジュールなどを JavaScript で実装する。番号順に読み込まれ、ビルド時にバイナリへ埋め込まれる |
| WebGL 2 | `runtime/webgl` | OpenGL ES 3 へ直接渡す。描画命令は専用のスレッドへ送れる（`docs/glthread.md`） |
| WebGPU | `runtime/webgpu` | Rust の `wgpu` の上に実装する。Vulkan または OpenGL で描く（`docs/webgpu.md`） |
| Web Audio | `runtime/webaudio` | 音のグラフと信号処理を Rust で実装する。音は ALSA または Qt Multimedia へ出す（`docs/webaudio.md`） |
| プラットフォームのインターフェース | `runtime/platform` | イベントループ、HTTP、スレッド、描画先、2D グラフィックス。ランタイムの核はこれだけを通して外と話す |
| アダプタ | `runtime/platform/qt`、`runtime/platform/native` | 上のインターフェースの実装。Qt 版と、Qt を使わない版（EGL、libcurl、Rust の tiny-skia）がある |
| C API | `runtime/capi` | `libembedded-webgl.so`。Qt なしのアダプタの上に作ってあり、Slint と Flutter はこれを使う |

Rust で書いた部分（WebGPU、Qt なしの 2D グラフィックス）は、`runtime/rust` で 1 つの静的ライブラリにまとめる。
1 つのバイナリに Rust の静的ライブラリを 2 つ入れると、標準ライブラリのシンボルが衝突するためである。

## 3. スレッドとフレーム

- **ページは自分のスレッドで動く。**
  C API では、`ewgl_view_create` が作る「ビュー」1 つが、ページ 1 つとスレッド 1 つに当たる。
  ツールキットのスレッドを、ページの JavaScript が止めることはない。
- **入力はツールキットからビューへ送る。**
  マウス、ホイール、キー、タッチ、大きさの変更、フォーカスの関数がある。
  ページには DOM のイベントとして届く。
- **フレームはテクスチャで受け取る。**
  ツールキットは自分の OpenGL ES コンテキストをビューと共有し、`ewgl_view_take_frame` で最新のテクスチャを受け取る。
  WebGL のフレームはコピーしない。
  WebGPU のフレームは、いまは 1 フレームに 1 回、CPU を通してコピーする（`docs/webgpu.md`）。

## 4. ページの始め方

始め方は 3 つあり、組み合わせられる。

| 方法 | ランナー | C API |
| --- | --- | --- |
| HTML の文書から始める | `--page アドレス` | `ewgl_view_load_page` |
| モジュールをグローバル変数へ読み込む | `--import 名前=アドレス` | `ewgl_view_import_module` |
| スクリプトを実行する | ファイル名 | `ewgl_view_run_script` |

HTML の文書から始めると、スクリプトは HTML の仕様の順で実行される。
対応していない範囲は `docs/compatibility.md` の 4.5 にある。

## 5. 組み込み先

| 組み込み先 | 場所 | 補足 |
| --- | --- | --- |
| Slint | `bindings/rust` | Rust のクレートと Slint の部品 `WebGLView`。第一の対象である |
| Flutter | `bindings/flutter` | Linux のプラグイン。アプリケーションは GTK が始まる前に `GDK_GL=gles` を設定する |
| Qt Quick | `runtime/quick` | 地図のアイテム。Qt のアダプタを直接使う（`docs/quick.md`） |
| そのほか | `runtime/capi/ewgl.h` | EGL の上の OpenGL ES コンテキストがあれば、C から使える |

対象は Linux（x86-64 と 64 ビットの Arm）である。

## 6. ランナーと試験

- `ewgl-run`（`examples/run`）は Qt 版のランナー、`ewgl-run-native`（`examples/run-native`）は Qt なしのランナーである。
  同じ試験のファイルを両方で実行し、2 つのアダプタが同じ結果になることを確かめている。
- 試験は `ctest` で動かす。
  描画する試験には OpenGL ES 3 のコンテキストが要る。
  `tools/run-headless.sh ctest` は、ヘッドレスの Weston の中で全部を実行し、ホストの画面には何も出さない。
- Flutter のコマンドは、必ず `tools/flutter.sh` を通す。
  素の `flutter` は、ホームディレクトリにキャッシュを作るためである。

## 7. ほかの文書

| 文書 | 内容 |
| --- | --- |
| `docs/compatibility.md` | ブラウザとの違い、対応している Web API の一覧 |
| `docs/webgpu.md`（英語） | WebGPU の作り、未対応のもの、OpenGL で動かすときの制約 |
| `docs/webaudio.md`（英語） | Web Audio の作り、スレッド、音の出力先、未対応のもの、計算の精度 |
| `docs/glthread.md` | WebGL の描画命令を別のスレッドへ送る仕組み |
| `docs/performance.md` | 計測の方法と結果 |
| `docs/rpi4.md` | Raspberry Pi 4 での構築と計測 |
| `docs/quick.md` | Qt Quick のアイテム |
| `docs/architecture.md` | 最初の設計書（Mapbox GL JS と Qt）。判断の根拠 |
