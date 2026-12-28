# ブラウザ API 依存の棚卸し

対象は Mapbox GL JS 3.35.0（コミット `d3001bf4`）である（[environment.md](environment.md)）。
1〜5 節は静的なソース調査、6 節は実ブラウザでの実行時トレースの結果である。

## 1. 結論

- Mapbox GL JS が参照するブラウザ API は、JavaScript 組み込みを除いて **596 種類**（使用箇所 2,774）である。
- 配布バンドルが参照するグローバルは **102 個**で、そのすべてをソース側の棚卸しで説明できた。
- 量が多いのは WebGL 2（213 種類）と DOM（186 種類）である。
  DOM の使用箇所の 67% は `src/ui/`（コントロール、マーカー、ポップアップ、入力ハンドラ）にある。
- WebAssembly は 3D 関連の 3 モジュール（建物生成、Draco、Meshopt）だけが使う。
- ES2017 以降の組み込みは 21 種類で、`WeakRef` と `FinalizationRegistry` 以外は polyfill で補える。

## 2. 方法

### 2.1 ソースの型解析（`tools/api-inventory/inventory.mjs`）

Mapbox GL JS のソースは TypeScript なので、型検査器でシンボルを解決して抽出した。

1. Mapbox のソースツリーが固定する TypeScript（6.0.3）と `tsconfig.browser.json` でプログラムを作る。
2. バンドルの入力である `src/index.ts`（本体）と `src/source/worker.ts`（Worker）から、値としての `import` をたどり、到達できるファイルを求める。
   型だけの `import` はたどらない。
3. 到達できる各ファイルで、値の位置にある識別子のシンボルを解決する。
   宣言が TypeScript の標準ライブラリ（`lib.dom.d.ts`、`lib.es*.d.ts` など）か `@types/offscreencanvas` にあるものを記録する。
4. 型注釈、`interface`、`type` の中は記録しない。
   ビルド時に消え、実行時の依存にならないためである。

型で解決するので、`gl.bindBuffer(...)` のようにローカル変数を経由する呼び出しも `WebGLRenderingContextBase.bindBuffer` として記録できる。
文字列検索では区別できない同名メソッド（`Map.prototype.set` と `Headers.prototype.set` など）も区別できる。

各行には次の列がある。

| 列 | 内容 |
| --- | --- |
| `category` | API の分類 |
| `api` | `所有する型.メンバー`、またはグローバル名 |
| `lib`／`edition` | 宣言がある標準ライブラリと、ECMAScript の版 |
| `bundle` | `main`、`worker`、`main+worker`（両方から到達できるファイル） |
| `file`／`line` | ソース位置 |
| `caller` | 呼び出し側（`クラス.メソッド` など） |
| `guard` | 存在判定の手がかり（`typeof`、`?.`、`try`、`in`、`if`） |

### 2.2 配布バンドルの自由変数（`tools/api-inventory/bundle-globals.mjs`）

配布バンドルを acorn でパースし、どのスコープでも宣言されていない識別子を列挙した。
これは出荷されるコードが参照しうるグローバルの全体であり、2.1 が解析しない `node_modules` の依存ライブラリも含む。

### 2.3 再生成

```sh
tools/fetch-mapbox.sh
(cd third_party/mapbox-gl-js/src && npm ci --ignore-scripts)
(cd tools/api-inventory && npm install)
node tools/api-inventory/inventory.mjs       # 約 10 秒
node tools/api-inventory/bundle-globals.mjs
```

出力は `docs/research/data/` に置く。

| ファイル | 内容 |
| --- | --- |
| `api-inventory.csv` | 全使用箇所（13,477 行） |
| `api-inventory-dynamic.csv` | 動的アクセスのレビュー対象 |
| `api-inventory-files.csv` | 解析した 575 ファイルと、属するバンドル |
| `api-inventory-dependencies.csv` | バンドルに入るが解析していない依存ライブラリ |
| `bundle-globals.csv` | 配布バンドルの自由変数 |

## 3. 集計

| 分類 | API の種類 | 使用箇所 | 主なソース |
| --- | ---: | ---: | --- |
| JavaScript 組み込み | 276 | 10,703 | 全体 |
| WebGL 2 | 213 | 1,080 | `src/render`（637）、`src/gl`（148）、`3d-style`（126）、`src/terrain`（61） |
| DOM | 186 | 857 | `src/ui`（574）、`src/util`（156） |
| I/O | 66 | 363 | `src/source`（178）、`src/util`（119） |
| その他 | 55 | 195 | `src/ui`（78）、`src/util`（57）、`3d-style`（29） |
| Canvas 2D | 45 | 131 | `src/data`（85）、`src/util`（27）、`src/render`（13） |
| Scheduling | 19 | 104 | `src/util`（49）、`src/ui`（32） |
| Worker | 12 | 44 | `src/util`（18）、`src/precipitation`（16） |

解析した 575 ファイルの内訳は、本体だけが 254、Worker だけが 21、両方が 300 である。

## 4. 分類ごとの要点

### 4.1 JavaScript 組み込み

ES2017 以降の組み込みは次の 21 種類である。


| 版 | API（使用箇所） |
| --- | --- |
| ES2017 | `Object.values`（26）、`Object.entries`（11） |
| ES2018 | `Promise.prototype.finally`（1） |
| ES2019 | `Object.fromEntries`（2）、`Array.prototype.flat`（1）、`flatMap`（1）、`String.prototype.trimStart`（1） |
| ES2020 | `Promise.allSettled`（5） |
| ES2021 | `WeakRef`（1）と `deref`（7）、`FinalizationRegistry`（1）と `register`（1）、`AggregateError`（3）と `errors`（1）、`String.prototype.replaceAll`（1） |
| ES2022 | `Object.hasOwn`（70）、`Array.prototype.at`（57）、`Error` の `cause`（3） |
| ES2025 | `Set.prototype.intersection`（1）、`difference`（1） |

- `WeakRef` と `FinalizationRegistry` は `src/render/image_atlas.ts` の `ImageAtlasCache` だけが使う。
  存在判定はなく、エンジンの対応が必要である。
- `Intl` は `Intl.Collator`（スタイル式の `collator`）、`Intl.NumberFormat`（スタイル式の `number-format` と `ScaleControl`）で使う。

### 4.2 WebGL 2

- メソッドとプロパティが 106 種類、定数が 107 種類である。
- 宣言元で分けると、WebGL 1 と共通のもの（`WebGLRenderingContextBase`）が 148、WebGL 2 で追加されたものが 58 である。
- `getExtension` で要求する拡張は次の 11 個である。
  `EXT_color_buffer_float`、`EXT_color_buffer_half_float`、`EXT_disjoint_timer_query_webgl2`、`EXT_texture_filter_anisotropic`（`MOZ_`、`WEBKIT_` 接頭辞つきも試す）、`KHR_parallel_shader_compile`、`OES_texture_float_linear`、`WEBGL_blend_func_extended`、`WEBGL_debug_renderer_info`、`WEBGL_lose_context`。
- Worker 側にも 61 種類の参照がある。
  これは両方のバンドルから到達できるファイルにあるためで、Worker が実際に WebGL を呼ぶかどうかは実行時トレースで確認する。

描画方式ごとの分類と GLES 3.x との差分は `webgl2.md` で扱う。

### 4.3 Canvas 2D

- 45 種類、131 か所である。
- 使用箇所の 65% は `src/data/usvg/`（ベクターアイコンのラスタライズ）にある。
  パス、グラデーション、クリップ、`Path2D`、`DOMMatrix`、変換行列を使う。
- それ以外は、画像からピクセルを取り出す `drawImage`＋`getImageData` などである。
- テキスト描画（`fillText`、`strokeText`、`font`）は `src/render/draw_debug.ts` のデバッグ表示だけが使う。
- グリフの生成は依存ライブラリ `@mapbox/tiny-sdf` が行うため、この棚卸しには現れない（5.3）。

詳細は `canvas2d.md` で扱う。

### 4.4 DOM

- 186 種類、857 か所で、うち 574 か所が `src/ui/` にある。
- 要素の生成と操作（`createElement`、`appendChild`、`classList`、`setAttribute`、`style`）、イベント（`addEventListener`、`MouseEvent`、`TouchEvent`、`WheelEvent`、`KeyboardEvent`）、サイズ取得（`getBoundingClientRect`、`clientWidth`、`offsetWidth`、`getComputedStyle`）が中心である。
- `HTMLVideoElement`（`VideoSource`）、`DOMParser`、全画面 API、`FontFaceSet` も参照する。
- `style` 経由で参照する CSS プロパティは 16 種類である（`display`、`transform`、`visibility`、`pointerEvents`、`width`、`height` など）。

### 4.5 I/O

- `fetch`（5 か所）と `XMLHttpRequest`（1 か所）の両方の経路がある。
- キャンセルは `AbortController`／`AbortSignal` に依存し、使用箇所が多い（`signal` が 83、`aborted` が 52）。
- 画像は `createImageBitmap`（5 か所）と `HTMLImageElement` の両方の経路がある。
- `Cache`／`CacheStorage`（タイルキャッシュ）、`Blob`、`URL`、`URLSearchParams`、`TextDecoder`、`atob`／`btoa` を使う。

### 4.6 Worker

- `Worker` の生成は 1 か所である。
- メッセージ通信は `postMessage`、`MessageChannel`、`MessagePort` を使う。
- `structuredClone` を 26 か所で直接呼ぶ。

### 4.7 Scheduling

`setTimeout`、`clearTimeout`、`requestAnimationFrame`、`cancelAnimationFrame`、`requestIdleCallback`、`cancelIdleCallback`、`queueMicrotask`、`performance.now`、`performance.mark`／`measure`、リソースタイミングの取得を使う。

### 4.8 その他

| API | 用途 | 位置 |
| --- | --- | --- |
| `WebAssembly` | 建物生成、Draco、Meshopt のデコーダ | `3d-style/util/building_gen.ts`、`draco_decoder_gltf.ts`、`meshopt_decoder.ts` |
| `WebAssembly`（判定のみ） | SIMD 対応の判定、Meshopt の URL 選択 | `src/util/is_wasm_simd_supported.ts`、`src/util/config.ts` |
| `localStorage` | 11 か所 | `src/util/mapbox.ts`（6）、`src/ui/control/devtools.ts`（5） |
| `navigator`、`Geolocation` | `GeolocateControl`、ユーザーエージェント、言語 | `src/ui`、`src/util` |
| `history`、`location` | URL ハッシュとの同期、URL の解決 | `src/ui/hash.ts`、`src/util/ajax.ts` ほか |
| `console` | 警告とエラーの出力 | 全体 |
| `matchMedia`、`screen`、`DeviceOrientationEvent` | 表示設定、端末の向き | `src/ui`、`src/util` |

WebCrypto の使用はなかった。

## 5. 検証と漏れのレビュー

### 5.1 配布バンドルとの突き合わせ

配布バンドル 3 種類の自由変数は合計 102 個である。
このうち 96 個は、ソース側の棚卸しに同じ名前のグローバル、または同じ名前の型のメンバーとして現れる。
残る 6 個の理由は次のとおりである。

| 自由変数 | 理由 |
| --- | --- |
| `define`、`exports`、`module`、`this` | UMD ラッパー（`rollup/bundle_prelude.js`）にあり、`src/` の外 |
| `globalThis` | TypeScript 上は標準ライブラリのシンボルとして解決されない |
| `WorkerGlobalScope` | `src/util/util.ts:579` がローカルに `declare` しており、標準ライブラリの宣言を使わない |

したがって、依存ライブラリ（18 パッケージ）が持ち込むグローバルで、ソース側の棚卸しにないものはない。
ただし、依存ライブラリがそれらのグローバルの**どのメンバー**を使うかは、この突き合わせでは分からない。

### 5.2 動的アクセス

計算されたキーによるプラットフォームオブジェクトへのアクセスは 4 か所あり、すべて内容を確認した。

| 位置 | コード | 実際にアクセスする名前 |
| --- | --- | --- |
| `src/gl/vertex_buffer.ts:103`、`113` | `gl[AttributeType[member.type]]` | `BYTE`、`UNSIGNED_BYTE`、`SHORT`、`UNSIGNED_SHORT`、`INT`、`UNSIGNED_INT`、`FLOAT` |
| `src/ui/handler/mouse.ts:153`、`188` | `e[this._pitchRotateKey]` | `ctrlKey`、`altKey`、`shiftKey`、`metaKey` |

`window` などのグローバルオブジェクトを `any` に変換する箇所や、`any` 型の連鎖を通すアクセスは検出されなかった。

### 5.3 限界

- 依存ライブラリ（`pbf`、`@mapbox/vector-tile`、`earcut`、`gl-matrix`、`@mapbox/tiny-sdf` など 18 パッケージ）の内部は解析していない。
  グローバルの範囲では 5.1 で補ったが、メンバー単位では補えていない。
  `@mapbox/tiny-sdf` は Canvas 2D を使うので、`canvas2d.md` で個別に確認する。
- `any` 型の値を通じたアクセスは、型で解決できないので記録されない。
- 棚卸しは「コードが参照する API」であり、「通常の地図表示で実際に呼ばれる API」ではない。
  `bundle` 列も到達可能性にもとづくもので、実際の実行スレッドとは一致しないことがある。
- 対象は UMD バンドルの入力（`src/index.ts`）である。
  ESM ビルド（`src/index.esm.ts`）は対象にしていない。

## 6. 実行時トレースによる裏付け

### 6.1 結論

- 通常の地図表示（Streets スタイル）で実際に呼ばれたのは、定数を除く 489 種類のうち **279 種類**である。
  初回描画までに呼ばれたのは 239 種類だった。
- **Worker は module 形式で生成される**（`new Worker(blobURL, {type: 'module'})`）。
  ランタイムは ES モジュールとしての Worker 起動に対応する必要がある。
- **Worker は WebGL を呼ばない。**
  静的調査で Worker 側に見えた WebGL の参照は、共有ファイルにあるだけだった。
- **Worker は自分でタイルを `fetch` し、Canvas 2D でグリフを描く。**
  ネットワーク、`Cache`、`OffscreenCanvas` の 2D コンテキストは Worker スレッドでも必要である。
- **Streets スタイルは WebAssembly を使わない。Standard スタイルは Worker で使う**（Meshopt デコーダ）。
- `WeakRef` と `FinalizationRegistry` は、どちらのスタイルでも初期化中に呼ばれる。
- `Intl` と `XMLHttpRequest` は、どちらのセッションでも呼ばれなかった。

### 6.2 方法

`tools/runtime-trace/` は、実際の Chrome で無改造の `mapbox-gl.js` を動かし、呼ばれた Web API を数える。

- `instrument.js` を Mapbox GL JS より先に読み込む。
  グローバルオブジェクトから見えるすべてのインターフェースについて、プロトタイプのメソッドとアクセサ、静的メンバー、コンストラクタを包んで数える。
- `Worker` コンストラクタを包み、各 Worker でも同じスクリプトを先に読み込ませる。
- `trace.mjs` が Playwright で Chrome を操作し、フェーズごとに記録を分ける。

| フェーズ | 内容 |
| --- | --- |
| `script` | バンドルの評価 |
| `init` | `new mapboxgl.Map()` から `load` イベントまで |
| `idle` | `load` から最初の `idle` まで |
| `pan`、`zoom`、`rotate` | マウスのドラッグ、ホイールとダブルクリック、右ドラッグ |
| `keyboard` | 矢印キーと `+`／`-` |
| `resize` | コンテナを 640×480 に変更して `map.resize()` |
| `methods` | `jumpTo`、`queryRenderedFeatures`、`project` |
| `remove` | `map.remove()` |

条件は次のとおりである。

| 項目 | 値 |
| --- | --- |
| ブラウザ | Google Chrome 156（ヘッドレス） |
| WebGL | WebGL 2.0、ANGLE + SwiftShader（ソフトウェア描画） |
| 表示 | 800×600、デバイスピクセル比 1、ロケール `ja-JP` |
| 位置 | 東京駅付近（139.767, 35.681）、ズーム 14 |
| スタイル | `mapbox://styles/mapbox/streets-v12`、`mapbox://styles/mapbox/standard` |

```sh
(cd tools/runtime-trace && npm install)
MAPBOX_ACCESS_TOKEN=pk.... node tools/runtime-trace/trace.mjs
MAPBOX_ACCESS_TOKEN=pk.... node tools/runtime-trace/trace.mjs --style mapbox://styles/mapbox/standard --name standard
node tools/api-inventory/join-trace.mjs
```

トークンはページと Mapbox のサービスにだけ渡り、出力には書かれない。
1 回の実行は Mapbox の地図ロード 1 回として課金対象になる。

記録できないものは、値を持つだけのプロパティ（WebGL の定数など）と、ECMAScript の組み込みである。
組み込みのうち `WeakRef`、`FinalizationRegistry`、`Intl`、`WebAssembly` だけは記録する。

出力は `docs/research/data/` に置く。

| ファイル | 内容 |
| --- | --- |
| `runtime-trace-<スタイル>.csv` | スレッド、API、フェーズごとの呼び出し回数 |
| `runtime-trace-<スタイル>.json` | 実行条件、フェーズの所要時間、転送量、コンソール出力（リポジトリには入れていない） |
| `api-usage-matrix.csv` | 静的な棚卸しの各 API に、最初に呼ばれた段階を付けたもの |
| `api-usage-unmatched.csv` | 実行時に呼ばれたが、静的な棚卸しにない API |

### 6.3 静的な棚卸しとの結合

`api-usage-matrix.csv` は、各 API が最初に呼ばれた段階を示す。
段階は「初回描画」（`script`、`init`、`idle`）、「操作」（`pan` から `methods`）、「破棄」（`remove`）、「未呼び出し」である。
WebGL の定数 107 種類は記録できないので、表から除いた。

Streets スタイル:

| 分類 | 初回描画 | 操作 | 破棄 | 未呼び出し |
| --- | ---: | ---: | ---: | ---: |
| WebGL 2 | 64 | 2 | 3 | 37 |
| DOM | 75 | 22 | 0 | 89 |
| I/O | 43 | 5 | 0 | 18 |
| Canvas 2D | 29 | 0 | 0 | 16 |
| Scheduling | 12 | 0 | 1 | 6 |
| Worker | 7 | 0 | 2 | 3 |
| その他 | 9 | 5 | 0 | 41 |

Standard スタイル:

| 分類 | 初回描画 | 操作 | 破棄 | 未呼び出し |
| --- | ---: | ---: | ---: | ---: |
| WebGL 2 | 68 | 9 | 2 | 27 |
| DOM | 75 | 23 | 0 | 88 |
| I/O | 48 | 6 | 0 | 12 |
| Canvas 2D | 30 | 0 | 0 | 15 |
| Scheduling | 13 | 0 | 0 | 6 |
| Worker | 8 | 0 | 2 | 2 |
| その他 | 16 | 3 | 0 | 36 |

静的な側は TypeScript のインターフェース名（`CanvasPath.lineTo` など）、実行時の側は Chrome のプロトタイプ名（`OffscreenCanvasRenderingContext2D.lineTo` など）で記録される。
そこで、分類の中でメンバー名が一致するものを結合した。
同じ分類の中に同名のメンバーが複数ある場合（`width` など）は、区別できずにまとめて一致する。

### 6.4 スレッドごとの実態

**メインスレッド**（Streets で 388 項目）

- WebGL 2 は 69 種類のメソッドとプロパティを呼ぶ（Standard では 79 種類）。
  静的な棚卸しの 106 種類より少ない。
- コンテキストは `canvas.getContext('webgl2', ...)` の 1 回だけ生成する。
  属性は `alpha: true`、`antialias: false`、`depth: true`、`stencil: true`、`premultipliedAlpha: true`、`preserveDrawingBuffer: false` だった。
- テクスチャは `texStorage2D` で確保し、`texSubImage2D` に `Uint8Array` を渡して更新する。
  Standard では `ImageBitmap` と `Float32Array` も渡す。
- バッファは `bufferData` に `ArrayBuffer`、`bufferSubData` に `ArrayBuffer`、`Uint8Array`、`Uint32Array`、`Float32Array` を渡す。
- DOM は、要素 5 種類（`div`、`canvas`、`a`、`button`、`span`）の生成、属性とクラスの設定、ツリー操作、サイズ取得が中心である。
- 登録するイベントは、`AbortSignal` の `abort` を除いて 25 種類である。
  `mousedown`、`mousemove`、`mouseup`、`mouseover`、`mouseout`、`click`、`dblclick`、`contextmenu`、`wheel`、`touchstart`、`touchmove`、`touchend`、`touchcancel`、`keydown`、`keyup`、`blur`、`resize`、`scroll`、`orientationchange`、`online`、`visibilitychange`、`fullscreenchange`、`webglcontextlost`、`webglcontextrestored`、`message`。
- Canvas 2D は `OffscreenCanvas` 上でパス描画と `getImageData` を使う（ベクターアイコンのラスタライズ）。
- `localStorage`、`Cache`、`DOMParser`、`document.fonts`、`matchMedia`、`navigator.connection` も呼ぶ。

**Worker スレッド**（Streets で 66 項目、Worker は 2 つ）

- `fetch` でベクタータイルを取得する。
  `AbortController`、`Request`、`Response`、`Headers`、`URL`、`URLSearchParams`、`Cache`／`CacheStorage` を使う。
- `OffscreenCanvas` の 2D コンテキストで `fillText`、`measureText`、`getImageData` を呼ぶ。
  Streets のセッションでは各 2,034 回だった。
  `TextMetrics` の `actualBoundingBox*` も読む。
  日本語の地図ではグリフをローカルのフォントから生成するためで、テキスト描画とフォントメトリクスが Worker で必須になる。
- `TextDecoder.decode` を 41,307 回呼ぶ。
  タイルの文字列デコードであり、実装の速度が効く。
- メインスレッドとの通信は `postMessage` と `MessageChannel` を使う。
- Standard では加えて、`WebAssembly.instantiateStreaming`（Meshopt）、`createImageBitmap(Blob)`、`structuredClone`、`atob`、3D タイル（`.glb`）とラスタ DEM（`.webp`）の取得を行う。

### 6.5 スレッド間の転送量

セッション全体で `postMessage` の転送リストに載ったオブジェクトである。

| スタイル | 方向 | オブジェクト数 | `ArrayBuffer` の合計 |
| --- | --- | ---: | ---: |
| Streets | Worker → メイン | 12,419 | 112.5 MB |
| Streets | メイン → Worker | 7,029 | 5.9 MB |
| Standard | Worker → メイン | 12,532 | 124.9 MB |
| Standard | メイン → Worker | 4,799 | 4.3 MB |

転送されるのは `ArrayBuffer` で、Standard では `ImageBitmap` も含む。
約 2 分のセッションで 100 MB を超えるので、コピーなしの所有権移転ができるかどうかが性能に効く。

### 6.6 Mapbox のサービスへの通信

メインスレッドは、スタイル、アイコンセット、グリフに加えて、次の 2 つにも `fetch` する。

- `https://api.mapbox.com/map-sessions/v1`（地図セッションの計測）
- `https://events.mapbox.com/events/v2`（イベントの送信）

利用計測を迂回しないために、ランタイムはこれらの通信を妨げてはならない（[licenses.md](licenses.md)）。

### 6.7 静的な棚卸しになかった呼び出し

実行時に呼ばれたが静的な棚卸しにない API は 44 種類あった。
内容を確認し、次の 3 つに分けた。

| 種類 | 例 | 理由 |
| --- | --- | --- |
| 依存ライブラリ | `measureText`、`textAlign`、`TextMetrics.actualBoundingBox*` | `@mapbox/tiny-sdf` が呼ぶ。5.3 の限界のとおり |
| ブラウザ内部の辞書変換 | `DOMMatrix` の `m11`〜`m44`、`MouseEvent.screenX`、`Event.bubbles`、`UIEvent.view` など | オブジェクトを初期化辞書として渡すと、ブラウザがゲッターを読む。`setTransform(matrix)` や `new MouseEvent(type, event)` で起きる |
| 型で解決できなかったもの | `navigator.connection`、`NetworkInformation.effectiveType`、`URL.createObjectURL`、`URL.host`、`URL.protocol`、`IdleDeadline.timeRemaining` | 標準ライブラリに宣言がない、または `any` を経由する |

2 つ目は重要である。
ランタイムが `DOMMatrix` やイベントを受け取る API を実装するとき、引数のプロパティを自分で読む必要がある。

### 6.8 限界

- トレースしたのは 2 つのスタイル、1 つの場所、1 つの操作手順だけである。
  「未呼び出し」は「不要」を意味しない。
- 次の機能は操作していない。
  タッチ入力、`Marker`、`Popup`、`NavigationControl` などのコントロール、`GeolocateControl`、terrain、`VideoSource`、`CanvasSource`、カスタムレイヤー、全画面表示。
- 描画は SwiftShader によるソフトウェア実装である。
  実 GPU では、拡張の有無によって Mapbox が別の経路を選ぶ可能性がある。
- Chrome が提供する API を前提にした記録である。
  Mapbox は API の有無で経路を変えるので（たとえば `createImageBitmap` がなければ `HTMLImageElement` を使う）、ランタイムが提供しない API は代替経路の API を必要とする。

## 7. 残っている作業

1. 各 API について、Qt での代替手段と実装量を見積もる（`canvas2d.md`、`webgl2.md`、`web-platform.md`）。
2. タッチ入力、`Marker`／`Popup`、主要なコントロールを操作するトレースを追加する。
3. 実 GPU でのトレースを追加し、WebGL の経路の違いを確認する。
