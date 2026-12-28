# WebGL 2 への依存と OpenGL ES 3.x への対応

Mapbox GL JS が呼ぶ WebGL 2 の API を、OpenGL ES 3.0 の関数に対応させられるかを調べた結果をまとめる。
対応表を作っただけでなく、Chrome で記録した呼び出しをネイティブの OpenGL ES で再生し、同じ画が出ることを確かめた。

- 調査日：2026-11-19
- 対象：Mapbox GL JS 3.35.0（[environment.md](environment.md)）
- 記録：Chrome 156.0.8078.47（ヘッドレス、ANGLE と SwiftShader）
- 再生：Qt 6.11.3、Mesa 26.2.6、Intel Arc Graphics（Meteor Lake）、OpenGL ES 3.2
- 実験コード：`tools/gl-capture/`（記録と比較）、`tests/gl/`（再生）
- 対応表：`data/webgl2-matrix.csv`

## 1. 結論

**Mapbox GL JS の WebGL 2 の呼び出しは、OpenGL ES 3.0 にそのまま対応する。変換が要るのは、画像のアップロード、既定のフレームバッファ、戻り値の型である。**

- Streets と Standard のセッションを記録し、ネイティブの OpenGL ES 3.2 で再生した。GL のエラーは 0 件で、シェーダ 124 本はすべて無変換でコンパイルできた。
- 再生した画像と Chrome の画像の差は、pixelmatch（しきい値 0.1）で異なると判定された画素が 0.15% 以下だった。
- ソースが参照するメソッドとプロパティ 104 種類のうち、76 種類は引数をそのまま渡せる。うち 39 種類は、WebGL のオブジェクトと GL の名前の対応表を引く。
- 定数 104 種類のうち 100 種類は、OpenGL ES と同じ値である。
- Mapbox が要求する WebGL 拡張に対応するネイティブの拡張は、このマシンではすべて使えた。どれも、なければ機能を落として動く作りである。
- 1 フレームの GL 呼び出しにかかる時間は、中央値で Streets が約 2 ms、Standard が約 3 ms だった。JS から C++ を呼ぶコストを加えても、16.7 ms の予算に収まる。
- デスクトップ GL でビルドされた Qt から、OpenGL ES 3.2 のコンテキストを作れた。

## 2. 方法

### 2.1 記録

Chrome で無改造の `mapbox-gl.js` を動かし、`getContext('webgl2')` が返すコンテキストを `Proxy` で包んだ。
すべての呼び出しについて、名前、引数、戻り値を記録する（`tools/gl-capture/recorder.js`）。

- WebGL のオブジェクト（バッファ、テクスチャ、ユニフォームの位置など）は、通し番号に置き換える。
- `ArrayBuffer` と型付き配列は、中身を別のファイルに書き出す。
- 画像（`ImageBitmap` など）は、RGBA のピクセルに変換して書き出す。
- フレームの境界と、キャンバスの大きさを記録する。

セッションは次の順である。
場所は東京駅付近、キャンバスは 800 × 600 である。

1. ロードして、描画が落ち着くまで待つ（画像 0）。
2. ズーム 15.5、方位 30 度、傾き 55 度に移す（画像 1）。
3. キャンバスの幅を 640 に変える（画像 2）。
4. `map.remove()` を呼ぶ。

各段階で、フレームを描いた直後に `canvas.toDataURL()` で画像を取った。

| スタイル | 呼び出し数 | データ | フレーム数 |
| --- | ---: | ---: | ---: |
| Streets | 143,591 | 22.7 MB | 61 |
| Standard | 199,538 | 313.4 MB | 69 |

### 2.2 再生

`gl-lab replay` は、記録を読み、Qt で作った OpenGL ES のコンテキストに同じ呼び出しを順に発行する。
呼び出しのたびに `glGetError` を調べ、シェーダのコンパイルとプログラムのリンクの成否を確かめる。
画像を取った位置で、フレームバッファを読み出して PNG に保存する。

再生は、ランタイムが実装する WebGL 層の最小の形である。
再生のために書いた変換が、そのまま 4 節の一覧になる。

## 3. 結果

### 3.1 再生の成否

| 項目 | Streets | Standard |
| --- | ---: | ---: |
| 再生した呼び出し | 143,524 | 199,463 |
| 関数の種類 | 67 | 74 |
| GL のエラー | 0 | 0 |
| コンパイルできたシェーダ | 38／38 | 86／86 |
| リンクできたプログラム | 19／19 | 43／43 |
| 扱えなかった呼び出し | 0 | 0 |

再生した呼び出しが記録より少ないのは、フレームの境界などの印を除いたためである。

### 3.2 画像の比較

| スタイル | 画像 | 完全に一致した画素 | 差が 2 段階以内の画素 | pixelmatch（0.1）で異なる画素 |
| --- | --- | ---: | ---: | ---: |
| Streets | 0（初期表示） | 71.8% | 96.0% | 0.004% |
| Streets | 1（傾けた表示） | 46.6% | 97.7% | 0.002% |
| Streets | 2（幅を変更） | 44.9% | 97.7% | 0.002% |
| Standard | 0 | 75.1% | 97.9% | 0.085% |
| Standard | 1 | 79.6% | 98.1% | 0.147% |
| Standard | 2 | 78.7% | 98.0% | 0.147% |

Chrome の側はソフトウェア描画（SwiftShader）、再生の側は Intel の GPU である。
描画系が違うので、アンチエイリアスと補間の丸めに差が出る。
道路、建物、ラベル、アイコン、3D の建物、影は、目視で同じ位置と色に描かれていた。

### 3.3 デスクトップ GL での再生

同じ記録を、OpenGL 4.6 のコアプロファイルのコンテキストでも再生した。
Streets は、エラー 0 件で最後まで通った。
Mesa は、`#version 300 es` のシェーダをデスクトップ GL のコンテキストでも受け付ける（`ARB_ES3_compatibility`）。

これは Mesa での結果である。
OpenGL 4.3 未満のドライバや、macOS の OpenGL 4.1 は、この拡張を持たない。
そこではシェーダを変換するか、ANGLE を使うことになる。
確かめてはいない。

## 4. WebGL 2 と OpenGL ES 3.0 の差

### 4.1 メソッドの分類

ソースが参照する `WebGL2RenderingContext` のメンバーを分類した。
全件は `data/webgl2-matrix.csv` にある。

| 分類 | 数 | 内容 |
| --- | ---: | --- |
| そのまま渡す | 37 | 数値と真偽値を変換するだけ。`viewport`、`stencilFunc`、`drawElements` など |
| オブジェクトを引く | 39 | WebGL のオブジェクトを GL の名前に置き換える。`bindTexture`、`createBuffer`、`uniform1f` など |
| データを渡す | 10 | `ArrayBuffer`、型付き配列、画像を受け取る。`bufferData`、`texSubImage2D`、`uniformMatrix4fv` など |
| 変換する | 13 | 名前、引数、意味が違う。4.2 節 |
| ランタイムが答える | 5 | 対応する GLES の関数がない。`getExtension`、`isContextLost`、`loseContext`、`drawingBufferWidth`、`drawingBufferHeight` |

今回のセッションで呼ばれたのは、Streets で 67 種類、Standard で 74 種類である。
残りは、地形、ラスタ、デバッグ表示、GPU の計測などで使う。

OpenGL ES 3.0 にない機能を使うメソッドは、1 つだけあった。
`getBufferSubData` は、`glMapBufferRange` で読んでコピーすれば実装できる。

### 4.2 変換が要る点

再生のために実装した変換と、ソースから分かった変換である。

| 点 | WebGL 2 | OpenGL ES 3.0 での対応 | 確認 |
| --- | --- | --- | --- |
| 既定のフレームバッファ | `bindFramebuffer(target, null)` はキャンバスの描画バッファを指す | ランタイムが FBO を持ち、`null` をそれに置き換える | 再生 |
| 描画バッファの大きさ | `canvas.width` への代入で変わる。WebGL の呼び出しではない | 代入を受けて FBO を作り直す | 再生 |
| 描画バッファの形式 | `depth: true`、`stencil: true` | `DEPTH24_STENCIL8` にする。4.3 節 | 再生 |
| `pixelStorei` の WebGL 専用の値 | `UNPACK_FLIP_Y_WEBGL`、`UNPACK_PREMULTIPLY_ALPHA_WEBGL`、`UNPACK_COLORSPACE_CONVERSION_WEBGL` | GL に渡さず、アップロードのときに行の反転と乗算を行う | 再生 |
| 画像のアップロード | `texSubImage2D` に `ImageBitmap` を渡す。大きさは画像から決まる | ランタイムがピクセルを取り出して渡す | 再生 |
| 画像の形式の変換 | RGBA の画像を `RED` のテクスチャに入れる | 要求された形式に合わせて、チャンネルを落とす | 再生 |
| 引数の重複定義 | `bufferData` は大きさ、`ArrayBuffer`、型付き配列を受け取る。`bufferSubData` の `srcOffset` は要素数で数える | 引数の型で分岐し、バイト数に直す | 再生 |
| 関数名 | `clearDepth`、`depthRange` | `glClearDepthf`、`glDepthRangef` | 再生 |
| ユニフォームの位置 | オブジェクトで返す。`null` を渡した呼び出しは無視する | 整数と対応づける。`null` は -1 にする | 再生 |
| ユニフォームの配列 | `Float32Array` と JS の配列のどちらも受け取る | どちらからも `float` の列を作る | 再生 |
| 問い合わせの戻り値 | `getParameter` は、名前によって数値、文字列、配列、オブジェクトを返す | 名前ごとに型を決める。`TEXTURE_BINDING_2D` は、束縛したときの JS のオブジェクトを返す | 記録 |
| プログラムの問い合わせ | `getProgramParameter` は真偽値か数値を返す | 名前ごとに型を決める | 記録 |
| 拡張 | `getExtension` は、定数や関数を持つオブジェクトを返す | ネイティブの拡張の有無で、オブジェクトを作って返す | 記録 |
| シェーダ | GLSL ES 3.00 | そのまま渡す | 再生 |
| GPU の名前 | `WEBGL_debug_renderer_info` | `glGetString(GL_RENDERER)`、`glGetString(GL_VENDOR)` | ソース |
| 非同期の読み出し | `readPixels` に PBO のオフセットを渡し、`fenceSync` のあとに `getBufferSubData` で読む | `glMapBufferRange` | ソース |

「記録」は、Chrome の記録で呼び出しと戻り値を確かめたが、再生では値を使っていないものである。
「ソース」は、今回のセッションでは呼ばれなかったものである。

`TEXTURE_BINDING_2D` の問い合わせは、Standard で 35 回あった。
ランタイムは、GL の名前から JS のオブジェクトを引ける必要がある。

`UNPACK_PREMULTIPLY_ALPHA_WEBGL` は、型付き配列のアップロードにも効く。
Streets では、RGBA の `Uint8Array` のアップロード 14 回すべてが、`true` に設定した状態で行われた。

### 4.3 描画バッファの深度の形式

Standard は、既定のフレームバッファの深度を、`DEPTH24_STENCIL8` のテクスチャを付けた FBO へ `blitFramebuffer` でコピーする。
セッション中に 35 回あった。

OpenGL ES は、深度のコピーで、読む側と書く側の形式が同じであることを求める。
したがって、ランタイムが持つ描画バッファの深度とステンシルは `DEPTH24_STENCIL8` でなければならない。
再生ではこの形式で FBO を作り、エラーは出なかった。

Qt Quick のシーンに直接描く構成では、既定のフレームバッファの形式をランタイムが決められない。
ランタイムは自分の FBO に描き、結果をテクスチャとして Qt に渡す構成になる。

### 4.4 オブジェクトの寿命

| オブジェクト | Streets（生成／削除） | Standard（生成／削除） |
| --- | ---: | ---: |
| バッファ | 2,554／2,548 | 4,303／2,232 |
| 頂点配列 | 551／548 | 562／408 |
| テクスチャ | 62／62 | 386／87 |
| シェーダ | 38／38 | 86／86 |
| プログラム | 19／0 | 43／0 |
| フレームバッファ | 0／0 | 4／2 |

- **プログラムは削除されない。** `map.remove()` のあとも `deleteProgram` は呼ばれなかった。
- **`map.remove()` は、削除のあとに `WEBGL_lose_context` の `loseContext()` を呼ぶ。** 残ったオブジェクトの解放は、コンテキストの破棄に任されている。
- Standard では、バッファの約半分とテクスチャの大半が、削除されずに残った。

ブラウザでは、削除されなかったオブジェクトは、JS のオブジェクトが回収されたときか、コンテキストが失われたときに解放される。
ランタイムは、`loseContext()` とキャンバスの破棄で、GL のコンテキストごと解放する必要がある。
JS のオブジェクトの回収に合わせて GL のオブジェクトを消すかどうかは、設計で決める。

### 4.5 コンテキストの生成、リサイズ、喪失

- **生成**：`getContext('webgl2', {antialias: false, alpha: true, stencil: true, depth: true, failIfMajorPerformanceCaveat: false, preserveDrawingBuffer: false})` を 1 回呼ぶ。Chrome が返した属性では、`premultipliedAlpha` が `true` だった。
- **合成**：描画バッファは、乗算済みアルファの RGBA である。Qt に渡すテクスチャも乗算済みとして扱う。
- **リサイズ**：キャンバスの大きさを変えたとき、Streets は `viewport` を呼ぶだけだった。Standard は、画面と同じ大きさの FBO とテクスチャを 1 組作り直した。
- **喪失**：Mapbox は、キャンバスの `webglcontextlost` と `webglcontextrestored` を受け取る。描画のたびに `isContextLost()` を呼ぶ（Streets で 492 回）。ランタイムが喪失を起こすのは `loseContext()` が呼ばれたときだけにできる。GPU のリセットを通知するかどうかは、設計で決める。

`preserveDrawingBuffer` が `false` のとき、ブラウザは合成のあとで描画バッファを消す。
Mapbox は毎フレーム自分で `clear` を呼ぶので、再生では消さなくても画像が一致した。

### 4.6 シェーダ

| 項目 | Streets | Standard |
| --- | ---: | ---: |
| シェーダの数 | 38 | 86 |
| ソースの合計 | 725 KB | 1,696 KB |
| コンパイルの時間（1 本、平均） | 0.15 ms | 0.08 ms |
| リンクの時間（1 プログラム、平均） | 4.0 ms | 4.7 ms |

- すべて `#version 300 es` で始まる。
- 使っている機能は、ユニフォームブロック（`std140`）、`layout(location)`、`sampler3D`、`sampler2DShadow`、`textureLod`、`dFdx`、`gl_FragDepth`、`gl_InstanceID`、`flat` である。どれも GLSL ES 3.00 の範囲にある。
- `#extension GL_EXT_blend_func_extended : require` は、拡張が使えて、かつ Mapbox が有効にしたときだけ現れる条件つきの行である。

WebGL は、シェーダを検証し、ドライバの不具合を避けるために書き換えてからドライバに渡す。
再生では書き換えずに渡し、Mesa では問題が出なかった。
Mapbox のシェーダは信頼できる入力なので、検証を省けるかどうかは、対象のドライバで確かめて決める。
ランタイムは、シェーダを書き換えずにドライバに渡している。

属性の位置で、ドライバの差が 1 つあった。
Standard の `a_flood_light_wall_radius` について、Chrome（ANGLE）は 5 を返し、Mesa は -1（使われていない）を返した。
Mapbox は返された値に従って動くので、実行時には問題にならない。

## 5. 拡張と GPU への要求

### 5.1 拡張

Mapbox が `getExtension` で要求する拡張と、対応するネイティブの拡張である。

| WebGL の拡張 | ネイティブの拡張 | このマシン | Chrome（SwiftShader） | ないとき |
| --- | --- | --- | --- | --- |
| `EXT_color_buffer_float` | `GL_EXT_color_buffer_float` | あり | あり | 浮動小数点の描画先を使う機能が落ちる |
| `EXT_color_buffer_half_float` | `GL_EXT_color_buffer_half_float` | あり | あり | 同上 |
| `OES_texture_float_linear` | `GL_OES_texture_float_linear` | あり | あり | 浮動小数点テクスチャの線形補間を使わない |
| `EXT_texture_filter_anisotropic` | `GL_EXT_texture_filter_anisotropic` | あり | あり | 異方性フィルタを使わない |
| `EXT_disjoint_timer_query_webgl2` | `GL_EXT_disjoint_timer_query` | あり | なし | GPU 時間の計測をしない |
| `WEBGL_blend_func_extended` | `GL_EXT_blend_func_extended` | あり | なし | 2 色のブレンドを使わない経路になる |
| `KHR_parallel_shader_compile` | `GL_KHR_parallel_shader_compile` | あり | なし | リンクの完了を同期で待つ |
| `WEBGL_debug_renderer_info` | なし（`glGetString`） | — | あり | GPU ごとの回避策を選べない |
| `WEBGL_lose_context` | なし（ランタイムが実装） | — | あり | — |

Chrome で「なし」だった 3 つは、記録したセッションで使われていない。
それでも Streets と Standard は描けたので、この 3 つは必須ではない。
Chrome で「あり」だった拡張が、ないときにどう描かれるかは確かめていない。
「ないとき」の列は、ソースの読解による。

Mapbox は、`UNMASKED_RENDERER_WEBGL` の文字列で GPU を見分ける。
たとえば、`PowerVR` を含むとき、`gl_InstanceID` を使うインスタンス描画を別の方法に切り替える。
ランタイムは、`glGetString(GL_RENDERER)` の値を加工せずに返すのがよい。

### 5.2 使われたテクスチャと描画先の形式

| 形式 | 用途 | Streets | Standard |
| --- | --- | --- | --- |
| `R8` | グリフなど | あり | あり（ミップマップつき） |
| `RGBA8` | アイコン、画像 | あり | あり |
| `DEPTH_COMPONENT16` | 影（比較つきのサンプラ） | — | あり |
| `DEPTH24_STENCIL8` | 深度のコピー先 | — | あり |

どれも OpenGL ES 3.0 の必須の形式である。
今回のセッションでは、浮動小数点の描画先、3D テクスチャへのアップロード、複数の描画先は使われなかった。

### 5.3 上限値

| 値 | WebGL 2 の最小 | Chrome（SwiftShader） | このマシン |
| --- | ---: | ---: | ---: |
| `MAX_TEXTURE_SIZE` | 2,048 | 8,192 | 16,384 |
| `MAX_UNIFORM_BLOCK_SIZE` | 16,384 | 65,536 | 65,536 |
| `MAX_VERTEX_ATTRIBS` | 16 | — | 16 |
| `MAX_TEXTURE_IMAGE_UNITS` | 16 | — | 32 |
| `MAX_UNIFORM_BUFFER_BINDINGS` | 24 | — | 114 |
| `MAX_DRAW_BUFFERS` | 4 | — | 8 |

Mapbox が問い合わせたのは、上の 2 つと、異方性フィルタの最大値だけである。
ユニフォームブロックの大きさは、32 KB を上限として使う。

### 5.4 Qt からのコンテキストの生成

Qt 6.11.3 は、デスクトップの OpenGL を使う設定でビルドされている。
`QSurfaceFormat::setRenderableType(QSurfaceFormat::OpenGLES)` とバージョン 3.0 を指定して、`QOpenGLContext` と `QOffscreenSurface` を作った。

| プラットフォーム | 結果 |
| --- | --- |
| `xcb` | OpenGL ES 3.2 のコンテキストができた |
| `wayland` | 同上 |
| `offscreen` | コンテキストを作れなかった |

`offscreen` は GL の描画を持たないので、WebGL を使う自動テストには `xcb` か `wayland` が要る。

## 6. 呼び出しのコスト

再生にかかる時間を、関数ごとに測った。
時間は、記録の引数を取り出す処理を含むので、上限である。
`glGetError` の呼び出しは除いた。

### 6.1 1 フレームあたり

| スタイル | 呼び出し数（中央値） | 描画の呼び出し（中央値） | GL の時間（中央値） | 最大 |
| --- | ---: | ---: | ---: | ---: |
| Streets | 約 2,700 | 345 | 1.7〜2.1 ms | 54〜60 ms |
| Standard | 約 4,900 | 306 | 2.4〜3.6 ms | 180〜188 ms |

- 範囲は、3 回の実行の最小と最大である。
- 最大のフレームは、ロード直後に、シェーダのコンパイルとリンク、テクスチャのアップロードが集中したフレームである。
- JS から C++ の関数を呼ぶコストは、V8 で 1 回 15〜144 ns だった（[v8.md](v8.md)）。4,900 回で 0.1〜0.7 ms である。

合計は、中央値で 1 フレーム 4 ms 前後になる。
60 fps の予算は 16.7 ms である。
ここには、Mapbox の JS がフレームを組み立てる時間を含まない。

### 6.2 関数ごと

Streets の再生で、時間の合計が大きかった関数である。

| 関数 | 回数 | 1 回の時間 |
| --- | ---: | ---: |
| `linkProgram` | 19 | 4.0 ms |
| `drawElements` | 15,182 | 3.2 µs |
| `texSubImage2D` | 62 | 366 µs |
| `bufferData` | 2,554 | 7.5 µs |
| `uniformMatrix4fv` | 17,835 | 0.8 µs |
| `bindBufferBase` | 22,949 | 0.3 µs |
| `bufferSubData` | 1,064 | 5.6 µs |
| `compileShader` | 38 | 147 µs |
| `stencilFunc` | 13,002 | 0.1 µs |

- 状態を変えるだけの関数は、0.1〜0.4 µs である。
- **リンクが最も重い。** Standard では 43 プログラムで計 200 ms になる。`KHR_parallel_shader_compile` を提供すれば、Mapbox はリンクの完了を待たずに描画を続ける。
- **データの転送は、1 フレームの時間を左右しない。** `bufferData` は 1 回 7.5 µs で、ロード中に集中する。型付き配列の中身を指すポインタを、コピーせずに GL へ渡せることが前提である（[v8.md](v8.md) で確認済み）。

## 7. 描画方式ごとの確認状況

| 描画方式 | 確認 |
| --- | --- |
| 背景、塗り、線、シンボル（ラベルとアイコン） | Streets の再生で確認 |
| 傾けた表示 | Streets と Standard の再生で確認 |
| 3D の建物、影、ライティング、ラスタの地形データ | Standard の再生で確認 |
| ラスタ、ヒートマップ、陰影起伏、地形（terrain）、地球表示、大気 | 未確認 |
| 3D モデル（glTF）、粒子、雨と雪 | 未確認 |
| カスタムレイヤー | 未確認。アプリケーションが WebGL を直接呼ぶので、Mapbox が使わない API も必要になりうる |
| `CanvasSource`、`VideoSource` | 未確認。`texImage2D` にキャンバスや動画を渡す |

未確認の方式は、同じ記録と再生の道具で確かめられる。
浮動小数点の描画先や複数の描画先など、今回使われなかった機能は、これらの方式で使われる。

## 8. 限界

- 再生したのは、Mesa と Intel の GPU の 1 台である。組み込み向けの GPU（Mali、PowerVR、Adreno、Vivante）では確かめていない。
- Chrome の側はソフトウェア描画だった。上限値と拡張の有無は、GPU を使う Chrome とは違う。その場合、Mapbox が別の経路を通る可能性がある。
- 再生は、Chrome が成功させた呼び出しをなぞる。不正な引数に対して WebGL が返すエラーは再現していない。WebGL の入力検証は実装していない。
- 記録した属性の位置を使うために、再生ではリンクの前に位置を固定した。実行時のランタイムでは不要である。
- 画像のアップロードは、Chrome の Canvas 2D でピクセルを取り出して記録した。乗算済みアルファを経由するので、半透明の画素に丸めが入る。
- 呼び出しの時間は、記録の解析を含む上限である。別の負荷が動いているマシンで測った。
- JS から GL までを通した計測ではない。V8 と結び付けた状態では動かしていない。
- 7 節の未確認の描画方式がある。
- Windows と macOS では、OpenGL ES のコンテキストを直接作れない。ANGLE を使う構成は調べていない。
