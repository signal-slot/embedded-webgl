# Worker、DOM、その他の Web API の調査

対象は Mapbox GL JS 3.35.0 である（[environment.md](environment.md)）。
API の全体の棚卸しは [api-inventory.md](api-inventory.md) にある。

## 1. 結論

- **ブラウザなしのホストで、無改造の `mapbox-gl.js` が `load` から破棄まで動いた。**
  Node.js の上に約 1,200 行の代用オブジェクト（DOM、Canvas、WebGL、Worker）を置いた実験である。
  Streets と Standard の両方で、スタイル・タイル・グリフの取得、Worker との通信、入力による地図の移動、リサイズ、`map.remove()` がエラーなく通った。
  描画そのものは行っていない（WebGL と Canvas 2D は何も描かない代用品である）。
- **必要な DOM は小さい。**
  要素の木、属性、クラス、インラインスタイルの保持、固定のサイズ、イベントの配送があれば足りる。
  CSS の解釈とレイアウトは要らない。
- **HTML のパーサーが要る。**
  帰属表示（著作権表示）の文字列を `DOMParser` で解析するためで、Mapbox のタイルを使う地図では必ず通る。
- **Worker は module 形式で起動される。**
  ただしバンドルには `import` 文も `import.meta` もなく、クラシックスクリプトとして評価しても動いた。
  CSP 用バンドル（`mapbox-gl-csp.js` と `mapbox-gl-csp-worker.js`）も同じホストで動いた。
- **structured clone が運ぶ型は限られる。**
  Mapbox の独自シリアライズがクラスのインスタンス、`Map`、`Set`、エラーを素のオブジェクトに直すので、実際に渡ったのはプリミティブ、素のオブジェクト、配列、`ArrayBuffer`、型付き配列、`ImageBitmap` だけだった。
- **ネットワークは `fetch` の 1 経路である。**
  `file:` の URL だけが `XMLHttpRequest` に回る。
  `Cache` API はなくても動く。
- **初期化で失敗につながるチェックは 3 つである。**
  コンテナ要素の取得、`webgl2` コンテキストの取得、Worker の起動である。
  それ以外（CSS の読み込み判定など）は警告か機能の縮退にとどまる。

## 2. 方法

### 2.1 ソースの調査

Worker の生成、メッセージ通信、ネットワーク、DOM 操作、初期化の各経路を、ソースで追った。
位置はソースツリー（`third_party/mapbox-gl-js/src/`）からの相対パスで示す。

### 2.2 ブラウザなしのホスト（`tools/web-host/`）

「どの API が要るか」を、必要十分かどうかまで確かめるために、ブラウザを使わずに無改造のバンドルを動かした。

- JavaScript エンジンは Node.js 26.12.1（V8）である。
  Node.js が持つ `fetch`、`URL`、`Blob`、`TextDecoder`、`AbortController`、`performance`、`structuredClone`、`MessageChannel`、`WebAssembly`、タイマーはそのまま使う。
- それ以外はすべて代用オブジェクトで与える。

| ファイル | 内容 | 行数 |
| --- | --- | ---: |
| `dom.cjs` | 要素の木、属性、クラス、スタイルの保持、イベント配送、小さな HTML パーサー | 326 |
| `canvas.cjs` | `OffscreenCanvas`、2D コンテキスト、`ImageData`、`ImageBitmap`、`createImageBitmap`、`DOMMatrix`、`Path2D` | 225 |
| `gl.cjs` | 何も描かない WebGL 2 コンテキスト | 151 |
| `worker-boot.cjs` | Worker スレッドの起動 | 71 |
| `host.mjs` | `window` の定義、`Worker`、実行の手順、出力 | 290 |
| `record.cjs` | アクセスの記録 | 106 |

- 代用オブジェクトは `Proxy` で包み、Mapbox が読み書きしたメンバーをすべて記録する。
  ホストが定義していないメンバーの読み出しは `missing` として記録する。
- WebGL の代用品は、定数を OpenGL ES のヘッダーから、`getParameter` と `getExtension` の答えを Chrome での記録（[webgl2.md](webgl2.md)）から取る。
  `getUniformLocation` は、シェーダのソースにプリプロセッサを適用して、宣言があるユニフォームにだけ値を返す。
- Canvas 2D の代用品は、パスもテキストも描かない。
  画像のデコードは、ヘッダーから寸法を読むだけである。
- Worker は Node.js のワーカースレッドで動かす。
  メッセージは Node.js の `postMessage`（HTML の structured clone と同じアルゴリズム）で運び、通った値の型を数える。

手順は、バンドルの評価、`new mapboxgl.Map()`、`load` と `idle` の待機、入力（ドラッグ、ホイール、矢印キー）、リサイズ（800×600 から 640×480）、`map.remove()` である。

```sh
node tools/web-host/host.mjs                    # トークン不要。GeoJSON だけのスタイル
node tools/web-host/host.mjs --csp --name local-csp
MAPBOX_ACCESS_TOKEN=pk.... node tools/web-host/host.mjs --style mapbox://styles/mapbox/streets-v12 --name streets-v12
MAPBOX_ACCESS_TOKEN=pk.... node tools/web-host/host.mjs --style mapbox://styles/mapbox/standard \
    --ops build/gl/standard/ops.ndjson --name standard
```

Mapbox のスタイルを使う実行は、地図ロード 1 回として課金対象になる。
セッションの計測（`map-sessions/v1`）とイベントの送信（`events/v2`）は、Mapbox のコードがそのまま行う。
出力には URL のクエリ文字列を書かないので、トークンは残らない。

| 出力（リポジトリには入れていない） | 内容 |
| --- | --- |
| `web-host-<名前>.csv` | スレッド、メンバー、種類（`get`、`set`、`call`、`in`、`missing`）、回数、最初に現れた段階 |
| `web-host-<名前>.json` | 到達したイベント、エラー、通信の一覧と時刻、メッセージに含まれた型 |

### 2.3 結果の概要

| 実行 | バンドル | `load` | `idle` | 入力 | リサイズ | エラー |
| --- | --- | --- | --- | --- | --- | --- |
| ローカル（GeoJSON） | `mapbox-gl.js` | 到達 | 到達 | 地図が動いた | 640×480 | なし |
| ローカル（GeoJSON） | `mapbox-gl-csp.js` | 到達 | 到達 | 地図が動いた | 640×480 | なし |
| Streets | `mapbox-gl.js` | 到達 | 到達 | 地図が動いた | 640×480 | なし |
| Standard | `mapbox-gl.js` | 到達 | 到達 | 地図が動いた | 640×480 | なし |

「地図が動いた」は、ドラッグで中心が、ホイールでズームが、矢印キーで中心が変わったことを `map.getCenter()` と `map.getZoom()` で確かめたものである。
`mapboxgl.supported()` は `true` を返した。

記録されたメンバーの数は次のとおりである（Standard）。

| 区分 | メインスレッド | Worker |
| --- | ---: | ---: |
| グローバル（Node.js が持つものを含む） | 33 | 15 |
| DOM、`window`、イベント | 約 200 | 2 |
| Canvas 2D と画像 | 29 | 15 |
| WebGL 2（うち定数 61） | 159 | 3（定数のみ） |
| ホストになかったメンバーの読み出し | 10 | 0 |

DOM の約 200 には、イベントの種類ごとの `addEventListener` と `removeEventListener` を別々に数えた分を含む。

## 3. Worker

### 3.1 生成の経路

Worker を作る場所は `src/util/web_worker.ts` の 1 か所である。

```ts
if (WorkerClass.workerClass != null) return new WorkerClass.workerClass();
return new self.Worker(WorkerClass.workerUrl, ({name, type: 'module', ...WorkerClass.workerParams}));
```

- **`type: 'module'` は固定である。**
  ソースのコメントによれば、利用者側のバンドラーが `import.meta` を差し込んでも壊れないようにするためで、Worker のバンドル自体は「クラシックとしてもモジュールとしても有効」である。
- **URL は 3 通りある。**

| 配布形態 | Worker の URL | 根拠 |
| --- | --- | --- |
| `mapbox-gl.js`（UMD） | `Blob` から作る `blob:` の URL | `rollup/bundle_prelude.js` |
| `mapbox-gl-csp.js` | 利用者が `mapboxgl.workerUrl` に設定する URL | 同上 |
| ESM（`dist/esm/`） | `new URL('worker.js', import.meta.url)`、または `import` 文 1 行の `Blob` | `src/util/web_worker_esm_npm.ts`、`web_worker_esm_cdn.ts` |

- **`mapboxgl.workerClass` に `Worker` 互換のクラスを設定すると、URL を使わずにそのクラスが使われる。**
- Worker の数は既定で 2 である（`mapboxgl.workerCount`）。
  Worker のプールは全 `Map` で共有され、最後の `Map` が破棄されると `terminate()` が呼ばれる（`src/util/worker_pool.ts`）。

### 3.2 UMD バンドルの仕組み

`mapbox-gl.js` は 3 つのチャンク（共有、Worker、本体）を 1 ファイルに収めている。
評価時に、共有チャンクと Worker チャンクを**関数の文字列化**でソースに戻し、`Blob` にして URL を作る。

```js
mapboxgl.workerUrl = window.URL.createObjectURL(new Blob([workerBundleString], {type: 'text/javascript'}));
```

ランタイムへの要求は次のとおりである。

- `Function.prototype.toString` が元のソースを返すこと。
  V8 は返す。
- `Blob` と `URL.createObjectURL` があり、`new Worker(blobURL)` がその内容を読めること。
- CSP 用バンドルを使えば、この 2 点は要らない。
  代わりに、Worker のファイルの URL をアプリケーションが与える。

### 3.3 module Worker の要件

配布バンドル 3 種類を調べた。

| バンドル | `import` 文、`export` 文 | `import.meta` | 動的 `import()` | `importScripts` |
| --- | ---: | ---: | ---: | ---: |
| `mapbox-gl.js` | 0 | 0 | 2 | 0 |
| `mapbox-gl-csp.js` | 0 | 0 | 1 | 0 |
| `mapbox-gl-csp-worker.js` | 0 | 0 | 1 | 0 |

- **モジュールとしての構文は使っていない。**
  実験では Worker のバンドルをクラシックスクリプトとして評価し、問題なく動いた。
  したがって、ランタイムは `type: 'module'` を受け取っても、ES モジュールのローダーを Worker に用意する必要はない。
- **動的 `import()` は構文として現れる。**
  エンジンが `import()` 式をパースできる必要がある。
  実際に呼ばれるのは、独自のタイル供給元（`src/source/tile_provider.ts`）を使うときだけで、Streets と Standard では呼ばれなかった。
- ESM ビルド（`dist/esm/`）は静的な `import` を使うので、こちらを動かすならモジュールのローダーが要る。
  UMD で足りるので、ESM ビルドは対象にしない。
  （2026-12-04 に改めた。モジュールのローダーを作り、ESM ビルドも、モジュールとしての Worker も動かしている。[compatibility.md](../compatibility.md) 4.4 節。）

### 3.4 Worker 側の環境

- **`WorkerGlobalScope` が要る。**
  Mapbox は `self instanceof WorkerGlobalScope` で Worker かどうかを判定する（`src/util/util.ts:582`）。
  この判定で、メッセージの処理順（Worker ではスケジューラを通す）とリファラの取り方が変わる。
  メインスレッドでは `WorkerGlobalScope` が**未定義**でなければならない。
- **`WebGL2RenderingContext` のインターフェースオブジェクトが Worker にも要る。**
  共有コードが `WebGL2RenderingContext.LINEAR` のように定数を読む（`src/render/texture.ts` ほか）。
  与えなかった実行では、Standard で `WebGL2RenderingContext is not defined` のエラーが出た。
  コンテキストは作らないので、定数を持つオブジェクトがあれば足りる。
- 記録された Worker のグローバルは次の 15 個である。
  `fetch`、`Request`、`Headers`、`AbortController`、`URL`、`Blob`、`TextDecoder`、`MessageChannel`、`performance`、`setTimeout`、`clearTimeout`、`queueMicrotask`、`atob`、`structuredClone`、`WebGL2RenderingContext`。
  加えて `OffscreenCanvas`、`createImageBitmap`、`ImageBitmap`、`ImageData`、Standard では `WebAssembly` を使う。
- Worker 自身への登録は `self.addEventListener('message', ...)` と `self.postMessage(...)` だけである。
- **エラーの伝搬にブラウザの仕組みは使わない。**
  ハンドラが投げた例外は、Mapbox が `$Error` という形のオブジェクトに直して応答として返す（`src/util/actor.ts`）。
  `self.onerror` は、バンドルの評価中だけ設定される。

### 3.5 メッセージ通信

通信は `Actor`（`src/util/actor.ts`）が行う。

- 送信は `target.postMessage({id, type, targetMapId, sourceMapId, data}, [...buffers])` である。
- 応答は `type: '<response>'` の同じ形で返る。
- キャンセルは `AbortSignal` で行い、対応する応答を捨てる。
  Worker には `abortTile` などの別メッセージを送る。
- メインスレッドは受信をすぐ処理する。
  Worker はスケジューラに積み、優先度順に 1 件ずつ処理する。
  次の処理への切り替えには、`MessageChannel` で自分にメッセージを送る方法を使う（`src/util/throttled_invoker.ts`）。
  `MessageChannel` がなければ `setTimeout(0)` に落ちる。

### 3.6 独自シリアライズと structured clone の分担

`postMessage` の前に、Mapbox は `serialize()` を通す（`src/util/web_worker_transfer.ts`）。

| 値 | 独自シリアライズの処理 | structured clone に渡る形 |
| --- | --- | --- |
| プリミティブ、`null`、`undefined` | そのまま | そのまま |
| 配列 | 要素を再帰的に処理 | 配列 |
| 素のオブジェクト | プロパティを再帰的に処理 | 素のオブジェクト |
| 登録済みのクラス（`Color`、式、バケットなど） | プロパティを写し、`$name` にクラス名を入れる | 素のオブジェクト |
| `Map`、`Set`、`Headers` | `$name` つきの素のオブジェクトに直す | 素のオブジェクト |
| `Error`（`AJAXError`、`DOMException`、`AggregateError` を含む） | `$name: '$Error'` の素のオブジェクトに直す | 素のオブジェクト |
| `ArrayBuffer` | そのまま渡し、転送リストに加える | `ArrayBuffer`（転送） |
| 型付き配列、`DataView` | そのまま渡し、**その `buffer` を転送リストに加える** | 型付き配列（バッファは転送） |
| `ImageBitmap` | そのまま渡し、転送リストに加える | `ImageBitmap`（転送） |
| `ImageData` | そのまま渡し、`data.buffer` を転送リストに加える | `ImageData` |
| `Date`、`RegExp`、`Boolean`／`Number`／`String` のオブジェクト | そのまま | そのまま |
| 未登録のクラス | 例外を投げる | 渡らない |

受信側は `deserialize()` で `$name` を見てクラスを復元する。
`Object.create(klass.prototype)` でインスタンスを作り、プロパティを書き戻す。

実験で structured clone を通った値を数えた。

| 型 | Streets（メイン → Worker） | Streets（Worker → メイン） | Standard（メイン → Worker） | Standard（Worker → メイン） |
| --- | ---: | ---: | ---: | ---: |
| 素のオブジェクト | 6,314 | 14,924 | 7,562 | 20,406 |
| 配列 | 4,763 | 5,455 | 25,993 | 11,684 |
| 文字列 | 13,978 | 18,562 | 50,651 | 20,405 |
| 数値 | 15,150 | 33,604 | 20,940 | 65,017 |
| 真偽値、`null`、`undefined` | 3,269 | 22,615 | 5,777 | 20,127 |
| `ArrayBuffer` | 0 | 1,314 | 0 | 2,848 |
| `Uint8Array` | 1,486 | 539 | 1,094 | 345 |
| `Uint16Array` | 0 | 0 | 0 | 149 |
| `Uint32Array` | 0 | 1,034 | 0 | 1,050 |
| `Float32Array` | 0 | 1,014 | 0 | 1,177 |
| `Float64Array` | 0 | 402 | 0 | 508 |
| `ImageBitmap` | 0 | 0 | 0 | 297 |
| 転送した `ArrayBuffer` | 1,486（0.8 MB） | 3,177（15.2 MB） | 1,094（0.8 MB） | 5,533（64.5 MB） |
| 転送した `ImageBitmap` | 0 | 0 | 0 | 149 |

- **`Date`、`RegExp`、`Map`、`Set`、`Error`、`ImageData` は、この 2 つのセッションでは 1 度も渡らなかった。**
- したがって、ランタイムの structured clone の最小の範囲は、プリミティブ、素のオブジェクト、配列、`ArrayBuffer`、型付き配列、`ImageBitmap` である。
  ソース上は `Date`、`RegExp`、`ImageData`、ラッパーオブジェクトも渡りうるので、実装は用意する。
- **同じ `ArrayBuffer` を複数の型付き配列が共有しうる。**
  Mapbox は転送リストを `Set` にして重複を除いている。
  クローンの側は「同じバッファを指す複数のビュー」を保つ必要がある。
  実際に共有が起きた回数は数えていない。
- **循環参照と同一オブジェクトの共有は、独自シリアライズが木に展開する。**
  structured clone の側で同一性を保つ必要があるのは、上のバッファの共有だけである。
- 転送したバッファは送信側で切り離される（detach）。
  Mapbox は転送後のバッファを読まない前提で書かれている。
  ランタイムが切り離しを省略しても Mapbox は動くはずだが、確かめていない。

`structuredClone()` の直接の呼び出しは 26 か所ある。
雨と雪の描画パラメータ（`src/precipitation/`、16 か所）、開発用コントロール（7 か所）、3D モデルの状態と属性（`3d-style/`、3 か所）で、どれも素のオブジェクトの複製である。
Standard の Worker で実際に呼ばれた。

## 4. DOM

### 4.1 Mapbox が作る木

`Map` のコンストラクタは、コンテナ要素の下に次の木を作る（`src/ui/map.ts:4358` の `_setupContainer` ほか）。

```text
div#map.mapboxgl-map                      アプリケーションが渡すコンテナ
├─ div.mapboxgl-canary                    CSS の読み込み判定用
├─ div.mapboxgl-canvas-container.mapboxgl-interactive
│   └─ canvas.mapboxgl-canvas             WebGL の描画先。tabindex、aria-label、role を設定
└─ div.mapboxgl-control-container
    ├─ div.mapboxgl-ctrl-top-left ほか 8 つの位置
    │   ├─ div.mapboxgl-ctrl              ロゴ（a.mapboxgl-ctrl-logo）
    │   └─ div.mapboxgl-ctrl.mapboxgl-ctrl-attrib
    │       ├─ button.mapboxgl-ctrl-attrib-button > span.mapboxgl-ctrl-icon
    │       └─ div.mapboxgl-ctrl-attrib-inner   帰属表示の HTML を innerHTML で設定
```

作られた要素は `div`、`canvas`、`a`、`button`、`span` の 5 種類だった。

### 4.2 必要だった操作

実験で Mapbox が呼んだものを、ホスト側の実装の水準で分ける。

| 水準 | メンバー |
| --- | --- |
| 木の操作（実装が要る） | `createElement`、`appendChild`、`insertBefore`、`remove`、`replaceWith`、`childNodes`、`children`、`firstChild`、`parentElement`、`getElementById` |
| 値の保持（保存して返すだけ） | `className`、`classList.add`／`remove`、`setAttribute`／`getAttribute`、`id`、`href`、`rel`、`target`、`type`、`textContent`、`innerHTML` |
| 検索 | `querySelector('.mapbox-improve-map')`、`querySelectorAll('*')` |
| サイズ | `getBoundingClientRect()` の `width`、`height`、`left`、`top`、`offsetWidth` |
| イベント | `addEventListener`、`removeEventListener`、`dispatchEvent` |
| キャンバス | `width`、`height`、`getContext('webgl2')`、`getContext('2d')`、`style` |

- `instanceof HTMLElement` の判定があるので（`src/ui/map.ts:737`）、要素はそのクラスのインスタンスでなければならない。
  `HTMLCanvasElement`、`HTMLImageElement`、`HTMLVideoElement` もテクスチャの種類の判定に使う（`src/render/texture.ts:98`）。
- フォーカスの移動、スクロール位置、`contains` などは、この実験では呼ばれなかった。
  マーカー、ポップアップ、ナビゲーションなどのコントロールを使うと、範囲が広がる（[api-inventory.md](api-inventory.md) の 4.4）。

### 4.3 HTML の解析

帰属表示は、タイルの供給元が返す HTML の文字列である。
Mapbox はこれを安全なリンクだけに絞る（`src/util/sanitize.ts`）。

```ts
const doc = new DOMParser().parseFromString(html, 'text/html');
const elements = Array.from(doc.body.querySelectorAll('*'));
// a 以外は中身に置き換え、a は href、textContent、rel、class だけを写した新しい a に置き換える
return doc.body.innerHTML;
```

- **`DOMParser`、要素の置き換え、`innerHTML` の直列化が要る。**
  最初の実験では `DOMParser is not defined` で止まった。
- 扱う HTML は、`<a href="...">© Mapbox</a>` のような短い断片である。
  ホストでは、正規表現による約 30 行のパーサーで足りた。
  壊れた HTML や文字参照の全種類には対応していない。
- 結果は `innerHTML` で要素に設定され、そのあと `querySelector('.mapbox-improve-map')` で地図の修正リンクを探して `href` を書き換える（`src/ui/control/attribution_control.ts`）。
  したがって、`innerHTML` の設定は文字列の保持では足りず、要素の木にする必要がある。

### 4.4 CSS

- **インラインスタイルは、書いた値を保持すれば足りる。**
  実験で書かれたのは `display`、`visibility`、`width`、`height`、`marginTop`／`Right`／`Bottom`／`Left`、`userSelect` の 9 プロパティだった。
  読まれたのは `userSelect` だけである。
- **`getComputedStyle` は 2 つの用途で呼ばれる。**

| 用途 | 読む値 | 位置 | ホストでの答え |
| --- | --- | --- | --- |
| CSS の読み込み判定 | `.mapboxgl-canary` の `background-color` | `src/ui/map.ts:4348` | `rgb(250, 128, 114)` |
| コンテナの拡大率 | コンテナから祖先に向かって各要素の `transform` | `src/ui/map.ts:4335` | `none` |

- `mapbox-gl.css` を解釈する必要はない。
  読み込み判定は、答えが違っても警告を 1 回出すだけである。
- **ただし、ロゴと帰属表示は CSS で描かれる。**
  ロゴは `a.mapboxgl-ctrl-logo` の背景画像、帰属表示は `div.mapboxgl-ctrl-attrib-inner` の中の HTML である。
  ランタイムが CSS を描かないなら、DOM の状態（ロゴの `display`、帰属表示の `innerHTML`、`mapboxgl-compact` クラス）を読んで、Qt の側で表示する必要がある。
  Mapbox の利用規約が求める表示なので、省略できない。

### 4.5 サイズ

地図の大きさは次の値から決まる。

1. コンテナの `getBoundingClientRect()` の `width` と `height`（0 のときは 400×300）。
2. 祖先の `transform` による拡大率（`none` なら 1）。
3. `window.devicePixelRatio`。

キャンバスには `width = devicePixelRatio × ceil(幅)` を設定し、`style.width` に CSS ピクセルの幅を書く（`src/ui/map.ts:4391`）。
`offsetWidth` は、コントロールを小さく表示するかどうかの判定と、マウス座標の補正に使う。

リサイズは `window` の `resize` イベントで始まる。
`trackResize` が有効なら、次のフレームで `map.resize()` が呼ばれ、コンテナのサイズを読み直す。
実験では、コンテナのサイズを変えて `resize` を配送すると、キャンバスが 640×480 になった。
`ResizeObserver` は使わない。

### 4.6 イベントの配送

入力のリスナーは `src/ui/handler_manager.ts:161` で登録される。

| 対象 | イベント | オプション |
| --- | --- | --- |
| キャンバスのコンテナ | `touchstart` | `{passive: true}` |
| 同上 | `touchmove`、`wheel` | `{passive: false}` |
| 同上 | `touchend`、`touchcancel`、`mousedown`、`mousemove`、`mouseup`、`mouseover`、`mouseout`、`dblclick`、`click`、`keyup`、`contextmenu` | なし |
| 同上 | `keydown` | `{capture: false}` |
| `document` | `mousemove` | `{capture: true}` |
| `document` | `mouseup` | なし |
| `window` | `blur` | なし |

ほかに、`window` に `resize`、`orientationchange`、`fullscreenchange`、`online`、`visibilitychange`、キャンバスに `webglcontextlost`、`webglcontextrestored`、コンテナに `scroll` を登録する。

配送の要件は次のとおりである。

- **キャプチャとバブリングが要る。**
  ドラッグ中の `mousemove` と `mouseup` は `document` で受ける。
  ホストでは、キャンバスを対象にして、祖先をたどる配送を実装した。
- **`preventDefault()` が呼ばれる。**
  何もしなくてよいが、メソッドは要る。
- ドラッグ直後のクリックを止めるために、`window` に `click` のキャプチャリスナーを一時的に登録する（`src/util/dom.ts`）。

実験でハンドラが読んだプロパティは次のとおりである。

| イベント | 読まれたプロパティ |
| --- | --- |
| `MouseEvent` | `type`、`clientX`、`clientY`、`button`、`buttons`、`ctrlKey`、`shiftKey`、`touches`（なし） |
| `WheelEvent` | `type`、`clientX`、`clientY`、`deltaY`、`deltaMode`、`shiftKey`、`touches`（なし） |
| `KeyboardEvent` | `type`、`keyCode`、`altKey`、`ctrlKey`、`metaKey`、`shiftKey`、`clientX`（なし）、`clientY`（なし）、`touches`（なし） |

- 「なし」は、ホストのイベントが持たないプロパティを Mapbox が読んだものである。
  どのイベントも共通のコードが `touches` と座標を調べるためで、`undefined` で正しく動く。
- キーの判定には、非推奨の `keyCode` を使う。`key` と `code` は読まれなかった。
- 座標は `clientX`／`clientY` から、要素の `getBoundingClientRect()` の `left`／`top` を引いて求める。
- タッチ入力は配送していない。

## 5. 読み込みの経路

### 5.1 `fetch` の使い方

リクエストはすべて `src/util/ajax.ts` の `makeRequest` を通る。

```ts
const request = new Request(url, {method, body, credentials, headers, referrer: getReferrer(), referrerPolicy, signal});
if (type === 'json') request.headers.set('Accept', 'application/json');
const fetched = await fetch(request);
```

`fetch` 互換の要件は次のとおりである。

| 対象 | 使うメンバー |
| --- | --- |
| `Request` | コンストラクタ（`method`、`body`、`credentials`、`headers`、`referrer`、`referrerPolicy`、`signal`）、`url`、`headers.set`／`get` |
| `Response` | `ok`、`status`、`statusText`、`headers`、`arrayBuffer()`、`json()`、`text()`、`clone()`、`body` |
| `Headers` | `get`、`set`、反復、コンストラクタ |
| `AbortSignal` | `aborted`、`reason`、`throwIfAborted()`、`addEventListener('abort')` |
| エラー | 中断は `name === 'AbortError'` の例外。HTTP のエラーは Mapbox が `AJAXError` にする |

- **メソッドは `GET` と `POST` だけである。**
  `POST` はイベントの送信に使う。
- **リファラは Mapbox が明示的に渡す。**
  メインスレッドでは `location.href`、Worker ではメインスレッドから受け取った値である（`setGlobalParams` メッセージ）。
  URL 制限つきのトークンは、サーバーがこのヘッダーを見て判定する。
  ランタイムは、アプリケーションが決めた `location` を `Referer` として送る必要がある。
- **`file:` の URL は `XMLHttpRequest` に回る**（`isFileURL`）。
  ページ自体が `file:` のときは、相対 URL もこちらに回る。
  ローカルのスタイルやタイルを `file:` で扱うなら `XMLHttpRequest` が要る。
  `http:`、`https:` と、アプリケーション独自のスキームだけを使うなら要らない。
- **`Cache` API は任意である。**
  `caches` が未定義なら、タイルのキャッシュを使わずに動く（`src/util/tile_request_cache.ts` の `getCaches`）。
  実験のホストには `caches` がない。
  キャッシュを使う場合は、`caches.open`、`cache.match`、`put`、`delete`、`keys` と、`new Response(body, {status, statusText, headers})` が要る。

### 5.2 資源ごとの経路

実験で観測した通信である。

| 資源 | スレッド | 経路 | デコード |
| --- | --- | --- | --- |
| スタイル（JSON） | メイン | `fetch` → `json()` | JSON |
| アイコンセット（`iconset.pbf`） | メイン | `fetch` → `arrayBuffer()` | protobuf。ラスタライズは Canvas 2D（[canvas2d.md](canvas2d.md)） |
| グリフ（`fonts/v1/.../{範囲}.pbf`） | メイン | `fetch` → `arrayBuffer()` | protobuf（SDF）。Worker へ転送 |
| 漢字などのグリフ | Worker | 通信なし | `OffscreenCanvas` の `fillText` と `getImageData`（[canvas2d.md](canvas2d.md)） |
| ベクタータイル（`.vector.pbf`） | Worker | `fetch` → `arrayBuffer()` | protobuf |
| 3D タイル（`.glb`） | Worker | `fetch` → `arrayBuffer()` | glTF と Meshopt（WebAssembly） |
| Meshopt デコーダ（`.wasm`） | Worker | `WebAssembly.instantiateStreaming(fetch(...))` | WebAssembly |
| セッションの計測（`map-sessions/v1`） | メイン | `fetch`（GET） | なし |
| イベント（`events/v2`） | メイン | `fetch`（POST、JSON） | なし |

実験で観測していない経路は、ソースから次のとおりである。

| 資源 | 経路 | 位置 |
| --- | --- | --- |
| 画像（スプライト、ラスタータイル、`addImage` の URL） | `fetch` → `arrayBuffer()` → `createImageBitmap(new Blob([bytes], {type: 'image/png'}))` | `src/util/ajax.ts` の `getImage` |
| ラスタ DEM | Worker で同じ経路。そのあと `OffscreenCanvas` に描いて `getImageData` | `src/source/raster_dem_tile_worker_source.ts` |
| 動画 | `document.createElement('video')` と `source` 要素 | `src/util/ajax.ts` の `getVideo` |

- **画像のデコードは `createImageBitmap(Blob)` の 1 経路である。**
  `Blob` の `type` は常に `image/png` と書かれるが、中身は PNG、JPEG、WebP のどれかである。
  ランタイムは中身の先頭バイトで形式を判定する必要がある。
  リクエストには `accept: image/webp,*/*` が付く。
- `HTMLImageElement` による読み込み（`new Image()`）は、この版の読み込み経路にはない。
  `Image` は配布バンドルの自由変数にあるが、実験では参照されなかった。
- 同時に実行する画像のリクエストは、Mapbox が自分で制限する（`config.MAX_PARALLEL_IMAGE_REQUESTS`）。
- **Standard の Worker は `instantiateStreaming` を使う。**
  `Response` を受け取って WebAssembly をコンパイルする API で、`Response` の本体をストリームまたはバイト列として読める必要がある。

### 5.3 通信の時間

Node.js の `fetch` では、通信の速さが実行ごとに大きく変わった。
`load` までの時間は、Streets で 1.8 秒から 14.9 秒、Standard で 2.0 秒から 46.8 秒だった。
Standard の 1 回は、60 秒待っても `load` に達しなかった。
遅い実行では、グリフ 10 件の応答に最大 6.3 秒、3D タイルの本体の受信に最大 50 秒かかっていた。
CPU のプロファイルでは 3 スレッドとも 97% 以上が待機だったので、原因は通信である。

これはホストの性質であり、Mapbox の要求ではない。
ただし、同じ接続先に 10〜25 件のリクエストを同時に出すので、ランタイムのネットワーク層の並列性（HTTP/2 の多重化など）が初回表示の時間に効く可能性がある。
Qt のネットワーク層での挙動は確かめていない。

## 6. スケジューリング

| API | 用途 | ないとき |
| --- | --- | --- |
| `requestAnimationFrame`／`cancelAnimationFrame` | 描画フレーム（`src/util/browser.ts` の `frame`） | 動かない。`animationFrameProvider` オプションで差し替えられる |
| `setTimeout`／`clearTimeout` | 遅延処理、タイムアウト | 動かない |
| `queueMicrotask`、`Promise` | 非同期処理の継続 | 動かない |
| `MessageChannel` | Worker のスケジューラ | `setTimeout(0)` を使う |
| `requestIdleCallback` | シェーダの事前コンパイル | `setTimeout(0)` を使う |
| `performance.now` | 時刻 | 動かない |
| `performance.mark`、`measure`、`getEntriesByType`、`getEntriesByName`、`clearMarks` | 性能の計測とイベントの送信 | 未確認（Node.js にあるため） |

- 実験のホストは、`requestAnimationFrame` を 16 ms の `setTimeout` で代用した。
- **`load` と `idle` は同じフレームで発火することがある。**
  実験の途中で、`load` を待ってから `idle` の待ち受けを登録したために取りこぼし、地図が止まったように見えた。
  ランタイムの問題ではないが、試験コードを書くときに注意が要る。
- `requestIdleCallback` はホストにないので、代替の経路で動いた。

## 7. ブラウザ依存の初期化チェック

### 7.1 `mapboxgl.supported()`

`@mapbox/mapbox-gl-supported` が次の順に調べる。
アプリケーションが呼ぶ関数で、`Map` のコンストラクタは呼ばない。

| 順 | 条件 | 失敗時の理由 |
| ---: | --- | --- |
| 1 | `window` と `document` がある | `not a browser` |
| 2 | `Object.hasOwn` がある | `Object.hasOwn not supported` |
| 3 | `Worker` がある | `Web Workers not supported` |
| 4 | `canvas.getContext('2d').getImageData(0, 0, 1, 1).width === 1` | `insufficient Canvas/getImageData support` |
| 5 | `canvas.getContext('webgl2', ...)` が取れ、`void main() {}` の頂点シェーダがコンパイルできる | `insufficient WebGL2 support` |

5 番は、検査用に別のキャンバスと WebGL コンテキストを作る。
ランタイムは、地図用とは別のコンテキストを短時間作れる必要がある。
実験のホストでは `true` を返した。

### 7.2 `Map` のコンストラクタ

| チェック | 位置 | 失敗時 |
| --- | --- | --- |
| `document.getElementById(container)`、または `container instanceof HTMLElement` | `src/ui/map.ts:730` | 例外 |
| コンテナに子要素がある | `:743` | 警告 |
| CSS の読み込み（4.4） | `:4348` | 警告 |
| `canvas.getContext('webgl2', attributes)` | `:4429` | `error` イベントと例外（`Failed to initialize WebGL.`） |
| `'onfullscreenchange' in document` | `:773` | `webkitfullscreenchange` を使う |

### 7.3 GPU とコンテキスト

`src/gl/context.ts` が、コンテキストの生成直後に調べる。

- `WEBGL_debug_renderer_info` で、GPU のベンダー名とレンダラー名を読む。
  特定の GPU の不具合を避ける分岐と、性能イベントの送信に使う。
- 拡張の有無と上限値を読む（[webgl2.md](webgl2.md) の 5 節）。
- `failIfMajorPerformanceCaveat` は、コンテキストの属性としてブラウザに渡すだけである。

### 7.4 機能の判定

どれも、結果によって経路が変わるだけで、失敗にはならない。

| 判定 | 内容 | 位置 | 実験での結果 |
| --- | --- | --- | --- |
| Worker かどうか | `self instanceof WorkerGlobalScope` | `src/util/util.ts:582` | 3.4 |
| `OffscreenCanvas` | `OffscreenCanvas` があり、2D コンテキストが取れ、`createImageBitmap` が関数 | `src/util/offscreen_canvas_supported.ts` | あり |
| キャンバスの指紋対策 | 85×1 の `OffscreenCanvas` に 1 画素ずつ色を塗り、読み戻して一致を見る | `src/util/browser.ts` の `hasCanvasFingerprintNoise` | Standard で実行された |
| WebAssembly の SIMD | 検査用のモジュールを `WebAssembly.validate` に渡す | `src/util/is_wasm_simd_supported.ts` | SIMD 版を取得 |
| 動きの抑制 | `matchMedia('(prefers-reduced-motion: reduce)').matches` | `src/util/browser.ts` | `false` |
| ローカルフォント | `document.fonts` を列挙する | `src/render/local_glyph_rasterizer.ts:152` | `document.fonts` なし |
| `localStorage` | 書き込みと削除を試す | `src/util/mapbox.ts` | あり |
| 回線の種類 | `navigator.connection`（`moz`、`webkit` 接頭辞つきも） | `src/util/live_performance.ts` | なし |
| ブラウザの種類 | `navigator.userAgent` を正規表現で調べる（Firefox と Mac、iPad） | `src/util/dom.ts`、`src/ui/handler/scroll_zoom.ts` | 該当なし |
| 配布元 | `document.currentScript.src` が Mapbox の CDN かどうか | 配布バンドル | `currentScript` なし |
| 言語 | `navigator.language`（`language: 'auto'` のとき） | `src/ui/map.ts:1413` | 未使用 |

- **キャンバスの指紋対策の判定は、2D コンテキストの正確さを要求する。**
  `fillRect` で塗った `rgba(r, g, b, 255)` を `getImageData` が同じ値で返さないと、Mapbox は「ノイズあり」と判断して別の経路を選ぶ。
  QPainter での一致は [canvas2d.md](canvas2d.md) で確かめた。
- `document.fonts`、`navigator.connection`、`document.currentScript` は、なくても動いた。

### 7.5 性能イベント

`load` のあと、Mapbox は性能の計測値をイベントとして送る（`src/util/live_performance.ts`）。
このとき `window.screen.width`／`height`、`window.innerWidth`／`innerHeight`、`devicePixelRatio`、`navigator.userAgent`、`performance.getEntriesByType` を読む。

**`window.screen` がないと、描画フレームの中で例外が出る。**
最初の実験はここで止まった。
利用計測を迂回しないために、このイベントを止めるのではなく、値を与える。

## 8. 依存グラフ

ランタイムの部品と、Mapbox が使う Web API の対応である。
矢印は「下の部品がないと上が動かない」を表す。

```mermaid
graph TD
    subgraph main[メインスレッド]
        Map[Map と Style]
        Painter[Painter]
        UI[コントロールと入力ハンドラ]
        Net1[スタイル・グリフ・アイコンの取得]
        Tele[計測とイベントの送信]
    end
    subgraph worker[Worker スレッド × 2]
        Tile[タイルの取得と解析]
        Glyph[ローカルのグリフ生成]
        Model[3D モデルのデコード]
    end

    Map --> DOM[DOM：要素の木、属性、サイズ、イベント]
    UI --> DOM
    UI --> HTML[HTML パーサー]
    Map --> RAF[requestAnimationFrame とタイマー]
    Painter --> GL[WebGL 2]
    Painter --> C2D[Canvas 2D と ImageData]
    Map --> WK[Worker、postMessage、structured clone]
    Net1 --> Fetch[fetch、Request、Response、AbortController]
    Tele --> Fetch
    Tele --> Env[screen、navigator、localStorage、performance]

    WK --> Blob[Blob と URL.createObjectURL]
    WK --> Tile
    Tile --> Fetch
    Tile --> TD[TextDecoder]
    Glyph --> C2D
    Model --> Wasm[WebAssembly]
    Model --> Bitmap[createImageBitmap と ImageBitmap]
    Bitmap --> Decode[画像のデコード：PNG、JPEG、WebP]

    GL --> Qt[Qt：OpenGL ES、QImage と QPainter、QNetworkAccessManager、QThread]
    C2D --> Qt
    Fetch --> Qt
    Decode --> Qt
    DOM --> Qt
    RAF --> Qt
```

依存の向きから、実装の順序は次のようになる。

1. イベントループ、タイマー、`fetch`（スタイルの取得まで進む）。
2. DOM と HTML パーサー、`requestAnimationFrame`（`Map` のコンストラクタが完了する）。
3. `Worker` と structured clone（タイルが解析される）。
4. WebGL 2 と Canvas 2D（描画される）。
5. `createImageBitmap`、WebAssembly（ラスター、3D）。

## 9. 初期化のシーケンス

Streets での実験の記録と、ソースを合わせたものである。

```mermaid
sequenceDiagram
    participant App as アプリケーション
    participant M as メインスレッド（Mapbox）
    participant H as ホスト（ランタイム）
    participant W as Worker × 2
    participant S as Mapbox のサーバー

    App->>H: mapbox-gl.js を評価
    M->>H: Blob と URL.createObjectURL（Worker のソース）
    App->>M: new mapboxgl.Map({container, style})
    M->>H: getElementById、要素の生成、getComputedStyle
    M->>H: getBoundingClientRect、devicePixelRatio、canvas.width／height
    M->>H: canvas.getContext('webgl2')
    M->>H: getExtension、getParameter（GPU の情報と上限値）
    M->>H: 入力と window のイベントを登録
    M->>H: new Worker(blobURL, {type: 'module'}) × 2
    H->>W: Worker のバンドルを評価
    M->>W: checkIfReady、setGlobalParams（リファラ、設定）
    M->>S: スタイルの取得（fetch）
    M->>H: ロゴと帰属表示のコントロールを DOM に追加
    S-->>M: スタイル（JSON）
    M->>S: アイコンセットの取得、イベントの送信
    M->>W: setLayers、setImages、loadTile
    W->>S: ベクタータイルの取得（fetch）
    W->>M: getGlyphs、getImages（不足分の要求）
    M->>S: グリフの取得
    M->>H: アイコンのラスタライズ（OffscreenCanvas）
    W->>H: 漢字などのグリフ生成（OffscreenCanvas）
    W-->>M: バケット（ArrayBuffer を転送）
    loop フレームごと
        H->>M: requestAnimationFrame のコールバック
        M->>H: バッファとテクスチャの転送、描画
    end
    M->>App: load イベント、idle イベント
    M->>S: セッションの計測、性能イベント
```

破棄（`map.remove()`）では、イベントの登録解除、DOM の要素の削除、WebGL のオブジェクトの削除、`loseContext()`、`Worker.terminate()` が行われる。
実験ではすべて記録された。

## 10. ランタイムへの要求のまとめ

| 項目 | 要求 | 実装の見込み |
| --- | --- | --- |
| DOM | 要素の木、属性、クラス、スタイルの保持、固定のサイズ、イベント配送 | ホストでは 326 行。Qt Quick のアイテムの大きさと入力を写す |
| HTML | 帰属表示用の小さなパーサーと直列化 | 小さい。Qt の HTML 処理は使わず、自前で書く |
| CSS | 解釈しない。ロゴと帰属表示は Qt の側で描く | 表示の仕様を決める必要がある |
| Worker | `QThread` ごとにエンジンを 1 つ。クラシックスクリプトとして評価。`WorkerGlobalScope` を定義 | [v8.md](v8.md) |
| structured clone | プリミティブ、オブジェクト、配列、`ArrayBuffer`、型付き配列、`ImageBitmap`、転送 | V8 の `ValueSerializer` が使える見込み（未確認） |
| `fetch` | `Request`、`Response`、`Headers`、`AbortController`、リファラ | `QNetworkAccessManager` の上に書く |
| 画像 | `createImageBitmap(Blob)`。形式は中身で判定 | `QImage`（WebP は Qt Image Formats が要る） |
| 環境の値 | `location`、`navigator`、`screen`、`devicePixelRatio`、`localStorage`、`matchMedia` | アプリケーションの設定から与える |

## 11. 限界

- **描画は確かめていない。**
  WebGL と Canvas 2D の代用品は何も描かないので、この実験が示すのは「初期化、通信、入力、破棄の経路が通る」ことである。
  描画の結果は [webgl2.md](webgl2.md) と [canvas2d.md](canvas2d.md) で、別々に確かめた。
  全体を結合した描画は、ランタイムで確かめた（[../performance.md](../performance.md) 3 節）。
- **ホストは Node.js であり、多くの Web API を Node.js が提供している。**
  `fetch`、`Blob`、`URL`、`TextDecoder`、`AbortController`、`MessageChannel`、`structuredClone`、`performance`、`WebAssembly` の実装の細部が Mapbox の期待と合うかは、ランタイムの実装で改めて確かめる必要がある。
- **「必要だった」メンバーは、2 つのスタイル、1 つの場所、1 つの操作手順でのものである。**
  タッチ入力、マーカー、ポップアップ、ナビゲーションなどのコントロール、全画面表示、位置情報、ラスタータイル、ラスタ DEM、動画、`file:` の URL は動かしていない。
- 代用品が返す値（グリフの寸法、画像の寸法、GPU の上限値）は固定値や Chrome での記録である。
  別の値で Mapbox が別の経路を選ぶ可能性は調べていない。
- structured clone で渡らなかった型（`Date`、`RegExp`、`ImageData`）が、ほかのスタイルや API で渡るかどうかは、ソースの上で可能だと分かっているだけである。
- HTML パーサーは、帰属表示に現れる単純な断片だけを扱う。
- 通信の時間のばらつきは、原因を Node.js とネットワークのどちらとも切り分けていない。
- ESM ビルドと、`mapboxgl.workerClass` を使う構成は動かしていない。
