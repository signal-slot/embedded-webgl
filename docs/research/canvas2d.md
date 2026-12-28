# Canvas 2D の実使用と Qt での代替

Mapbox GL JS が Canvas 2D をどこで何に使うかを調べ、`QImage` と `QPainter` で同じ結果を出せるかを Chrome と比べた結果をまとめる。

- 調査日：2026-11-19
- 対象：Mapbox GL JS 3.35.0（[environment.md](environment.md)）
- 基準：Chrome 156.0.8078.47（ヘッドレス、x86_64 Linux）
- 比較対象：Qt 6.11.3 の `QPainter`（ラスタエンジン、`QImage::Format_ARGB32_Premultiplied`）
- 実験コード：`tools/canvas-ref/`（Chrome 側）、`tests/canvas/`（Qt 側）
- データ：`tools/canvas-ref/compare.mjs` が `canvas-usvg.csv` と `canvas-glyphs.csv` に書く（リポジトリには入れていない）

## 1. 結論

**Mapbox GL JS が使う Canvas 2D は、`QImage` と `QPainter` で実装できる。Qt Quick Canvas と Qt Canvas Painter は使わない。**

- 通常の描画で Canvas 2D を使う処理は 3 つである。ベクターアイコンのラスタライズ、日本語などのグリフの生成、画像からのピクセルの取り出しである。
- どれも `OffscreenCanvas` に描いて `getImageData` で読み出す。画面に出す Canvas 2D はデバッグ表示だけである。
- ベクターアイコンは、Mapbox 自身のテスト集 1,656 件のうち 1,653 件で、Chrome との差が Mapbox のテストの許容差に収まった。
- グリフは、フォントを名前で指定した場合、1,204 個のうち 1,167 個（97%）で外接矩形が Chrome と一致した。一致したグリフの SDF の差は、輪郭付近で平均 0.9／255（約 0.06 ピクセル）である。
- 総称フォント `sans-serif` では、Chrome と Qt が選ぶ書体の太さが違った。描画の差ではなく、フォントの選び方の差である。
- `QPainter` によるグリフ描画は、4 本のスレッドから同時に呼んでも、メインスレッドと同じ結果になった。Worker で使える。
- Qt Quick Canvas の実装は QV4 に結び付いた非公開 API で、V8 からは使えない。Qt Canvas Painter は GPU 専用で、ピクセルを読み出す API を持たない。

## 2. 使用箇所

`getContext('2d')` を呼ぶソースは次のとおりである。

| ファイル | 用途 | スレッド | 通常の描画で必要か |
| --- | --- | --- | --- |
| `src/data/usvg/usvg_pb_renderer.ts` | ベクターアイコンのラスタライズ | メイン | 必要 |
| `@mapbox/tiny-sdf`（`src/render/local_glyph_rasterizer.ts` が使う） | グリフの SDF の生成 | Worker、メイン | 必要（CJK などを表示するとき） |
| `src/util/browser.ts` の `getImageData` | 画像からピクセルを取り出す | メイン | 条件付き |
| `src/source/raster_dem_tile_worker_source.ts` | DEM タイルからピクセルを取り出す | Worker | 条件付き（地形、Standard） |
| `src/util/browser.ts` の `hasCanvasFingerprintNoise` | 読み出した値が正確かの検査 | メイン | 必要（検査に通ること） |
| `src/util/offscreen_canvas_supported.ts` | `OffscreenCanvas` があるかの検査 | 両方 | 必要 |
| `src/render/draw_debug.ts`、`src/util/debug.ts` | デバッグ表示 | メイン | 不要 |

実行時に呼ばれた API は、[api-inventory.md](api-inventory.md) の 6.4 節のトレースにある。
Streets のセッションでは、メインスレッドがパスの描画と `getImageData` を 254 回、Worker が `fillText`、`measureText`、`getImageData` を各 2,034 回呼んだ。

### 2.1 ベクターアイコン

アイコンセットは、SVG を前処理した独自形式（uSVG）で配信される。
描画側は、その木構造をたどって Canvas 2D の API を呼ぶ。
使う機能は次のとおりである。

| 機能 | Canvas 2D の API |
| --- | --- |
| 状態 | `save`、`restore`、`setTransform(DOMMatrix)`、`getTransform`、`globalAlpha`、`globalCompositeOperation`（`source-over`、`destination-in`） |
| パス | `beginPath`、`moveTo`、`lineTo`、`quadraticCurveTo`、`bezierCurveTo`、`closePath`、`Path2D`（`rect`、`addPath(path, matrix)` を含む） |
| 塗り | `fill(rule)`、`fill(path, rule)`、`fillStyle`（色、線形グラデーション、放射グラデーション） |
| 線 | `stroke(path)`、`strokeStyle`、`lineWidth`、`lineCap`、`lineJoin`、`miterLimit`、`setLineDash`、`lineDashOffset` |
| 合成 | `drawImage(canvas, 0, 0)`、`clip(path)` |
| ピクセル | `getImageData`、`putImageData` |
| 補助 | `DOMMatrix`、`DOMPoint`、`canvas.width`／`height` の代入 |

`canvas.width` への代入は、ビットマップと描画状態をすべて初期化する。
描画側はこれを毎回の初期化に使っているので、同じ動作が必要である。

`text`、`image`、影、`filter`、`createPattern` は使わない。

### 2.2 グリフ

Mapbox は、CJK の文字をサーバーから取得せず、ローカルのフォントから生成する。
`map` のオプション `localIdeographFontFamily` の既定値は `'sans-serif'` である。

`LocalGlyphRasterizer` は、tiny-sdf を次の設定で使う。

- フォント：`normal <太さ> 48px <ファミリー>`。太さは `200`、`400`、`500`、`900` のいずれか
- `textBaseline` は `alphabetic`、`textAlign` は `left`、`fillStyle` は `black`
- キャンバスは 72 × 72 ピクセル

1 文字ごとに、次の順で呼ぶ。

1. `measureText(char)` で、送り幅（`width`）とインクの範囲（`actualBoundingBoxAscent`、`Descent`、`Left`、`Right`）を得る。
2. `clearRect` で消し、`fillText` で描く。
3. `getImageData` でアルファ値を読み、JS で距離変換をして SDF にする。

必要なのは、1 文字の計測と描画、アルファ値の読み出しだけである。
複数行の配置、文字方向の制御、`strokeText` は使わない。

### 2.3 ピクセルの取り出し

`drawImage(image, 0, 0, w, h)` のあとに `getImageData` を呼び、画像を RGBA のバイト列にする。
負の座標を含む範囲を読み、画像の外側を透明な余白として受け取る使い方がある。

## 3. 方法

Chrome と Qt に同じ描画をさせ、ピクセルを比べた。

**ベクターアイコン**は、Mapbox のリポジトリにある uSVG のテスト集（`test/usvg/`）を使った。
resvg のテスト集から作られたアイコン 552 個を、倍率 0.5、1、2 で描く。
Mapbox が対象外とする 92 種類の接頭辞に当たるものを除くと、1,656 件になる。

1. Chrome で、無改造の描画コード（`renderIcon`）を実行する。`OffscreenCanvas` と `Path2D` を記録用のクラスに差し替え、Canvas 2D の呼び出しをすべて記録する。
2. Qt で、記録した呼び出しを `QPainter` で再生する（`canvas-lab replay`）。
3. 両者のピクセルを、Mapbox のテストと同じ方法で比べる。pixelmatch のしきい値 0.2 で異なると判定された画素が全体の 0.1% を超えたら不一致とする。Mapbox が個別に許容差を定めているアイコンは、その値を使う。

**グリフ**は、Chrome で無改造の tiny-sdf を実行し、計測値、アルファ値、SDF を記録した。
文字は、ひらがな、カタカナ、CJK の記号、東京の地名に現れる漢字、ハングル、ラテン文字の計 301 字である。
太さ 4 種類とファミリー 2 種類（`sans-serif`、`"Noto Sans CJK JP"`）の組み合わせで、2,408 個になる。
Qt では、tiny-sdf の前半（計測、配置、描画、アルファ値の読み出し）を C++ で書いた（`canvas-lab glyphs`）。
Qt のアルファ値を無改造の tiny-sdf に渡して SDF を作り、Chrome の SDF と比べた。

**premultiplication** は、色とアルファ値の全組み合わせ 65,536 通りを `fillRect` で 1 画素ずつ塗り、`getImageData` の値を比べた。

Qt 側は、ウィンドウを使わない `offscreen` プラットフォームで実行した。

## 4. 結果

### 4.1 ベクターアイコン

| 比較 | 許容差内 | 件数 |
| --- | ---: | ---: |
| Qt と Chrome | 1,653 | 1,656 |
| Chrome と期待画像 | 1,632 | 1,656 |
| Qt と期待画像 | 1,629 | 1,656 |

- Qt と Chrome が合わなかった 3 件は、同じアイコン（`painting_stroke_control-points-clamping-2`）の 3 つの倍率である。制御点がほぼ重なった 3 次ベジェ曲線に、丸い結合で太い線を引く。差は画素の 0.25〜0.39% である。
- Chrome が期待画像と合わなかった 24 件は、すべて `painting_fill` の分類で、Qt も同じ 24 件で合わなかった。期待画像は別の描画系で作られたもので、この 24 件は Chrome と Qt が同じ側に外れている。
- 1,656 件のうち 1,650 件では、pixelmatch が異なると判定した画素が 1 つもなかった。
- 全画素が完全に一致したのは 305 件である。残りは、輪郭のアンチエイリアスの値が違う。差のある画素の割合は、中央値で 1.5% である。

再生にかかった時間は、1 件あたり平均 0.66 ms だった（記録の読み込みを除く）。

一致させるために、`QPainter` の既定の動作を変えた点が 5 つある。

| 点 | Canvas 2D | Qt での対応 |
| --- | --- | --- |
| マイター結合の上限 | 線幅に対するマイター長の比（SVG と同じ） | `Qt::MiterJoin` ではなく `Qt::SvgMiterJoin` を使う |
| 破線の単位 | ユーザー座標の長さ | `QPen` は線幅の倍数で指定する。線幅で割る |
| 長さ 0 の破線 | 端の形（丸、四角）だけを描く | Qt は描かない。ごく短い長さに置き換える |
| 始点に戻る開いたパス | `closePath` を呼ばなければ結合しない | Qt は始点と終点が同じなら結合する。終点をわずかにずらす |
| グラデーションの補間 | premultiply する前の成分で補間する | `QGradient::ComponentInterpolation` を指定する |

3 つ目と 4 つ目を入れる前は、不一致が 13 件だった。

次の点は、API の意味の違いとして実装で吸収した。

- Canvas の現在のパスは、点を追加した時点の変換行列で変換される。塗るときの変換行列は、グラデーションにだけ効く。再生側は、パスをデバイス座標で持ち、ブラシに変換行列を設定した。
- `createRadialGradient(x0, y0, r0, x1, y1, r1)` の開始円は `QRadialGradient` の focal、終了円は center に当たる。
- 同じ位置に複数の色止めを置ける。`QGradient::setColorAt` は上書きするので、`setStops` で渡す。

### 4.2 premultiplication と読み出し

| 検査 | 結果 |
| --- | --- |
| 不透明な色の読み出し（`hasCanvasFingerprintNoise` と同じ手順） | 全画素が一致 |
| 色とアルファ値の全組み合わせ | 最大の差は 1。差のある画素は 3.57% |

Chrome も Qt も、キャンバスを premultiply した 8 ビットで持ち、読み出すときに元に戻す。
丸め方がわずかに違うので、半透明の色で 1 段階の差が出る。
不透明な色は正確に読み出せる。

画像からピクセルを取り出す経路（2.3 節）では、ランタイムは画像を自分でデコードする。
premultiply を経由せずに元の RGBA を返せるので、Chrome より損失が少なくなる。
Mapbox のコードは、この経路で値が丸められることに依存していない。

### 4.3 グリフ

フォントを `"Noto Sans CJK JP"` と名前で指定した場合の結果である。
Qt 側は、計測と描画の方法を 8 通り試した。
表は代表的な 3 つである。

| Qt 側の方法 | 外接矩形が一致 | アルファ値の差（平均） | SDF の差（輪郭付近の平均） | 輪郭付近で差が 8 を超える画素 |
| --- | ---: | ---: | ---: | ---: |
| 既定のヒンティング、グリフごとの外接矩形（`QRawFont::boundingRect`） | 1,167／1,204 | 1.79 | 0.91 | 4.0% |
| 既定のヒンティング、輪郭の外接矩形（`QPainterPath::boundingRect`） | 385／1,204 | 1.65 | 0.89 | 3.8% |
| ヒンティングなし、グリフごとの外接矩形 | 389／1,204 | 7.70 | 3.15 | 16.4% |

値は 0〜255 の段階である。
SDF は 1 ピクセルの距離を約 16 段階で表すので、差 0.91 は 48 ピクセルの描画で約 0.06 ピクセルに当たる。
地図に表示するときの基準の大きさ（24 ピクセル）では、その半分である。

- **Chrome はインクの範囲を整数で返す。** `actualBoundingBox*` の 4 つの値は、すべて整数だった。FreeType がラスタライズしたビットマップの範囲である。Qt では `QRawFont::boundingRect` が同じ性質の値を返す。輪郭から求めた範囲は小数になり、切り上げたあとの値が合わない。
- **ヒンティングは既定のままがよい。** このマシンの fontconfig の設定は `hintstyle=hintslight` である。Qt の既定はこれに従う。Qt でヒンティングを切ると、Chrome から離れる。
- 外接矩形が合わなかった 37 個は、すべて太さ 200 で、1 ピクセルの差である。
- アルファ値が全画素で一致したグリフはなかった。ラスタライズの結果は近いが、同じではない。
- 送り幅は、CJK とハングルで一致した。ラテン文字の 14 個で 0.01 ピクセルを超える差があり、最大は 0.99 ピクセル（太さ 900 の `A`）だった。

ヒンティングなしの条件で、`drawText` の代わりに輪郭を `fillPath` で塗る方法も試した。結果は `drawText` とほぼ同じで、Chrome には近づかなかった。

### 4.4 総称フォントの選び方

`sans-serif` を指定した場合、外接矩形が一致したのは 1,204 個のうち 517 個だった。
原因は、選ばれる書体の違いである。

| 太さ | Chrome が CJK の文字に使った書体 | Qt が使った書体 |
| --- | --- | --- |
| 200 | Noto Sans CJK JP の Regular | Noto Sans CJK JP の Light |
| 400 | 同 Regular | 同 Regular |
| 500 | 同 Regular | 同 Medium |
| 900 | Regular、Light、Medium、Black のどれとも違う | 同 Black |

Chrome の書体は、`sans-serif` の結果を、名前で指定した各太さの結果と比べて特定した。
Qt が使った書体は、`QRawFont` のファミリー名と、fontconfig が太さごとに返すファイルから判断した。

- Chrome では、太さ 200 と 500 の指定が CJK の文字に反映されなかった。総称フォントから代替フォントを探す過程で太さが落ちていると推測するが、確かめていない。
- Qt は、指定した太さに近い書体を選ぶ。
- ラテン文字は、Chrome と Qt で別のフォントになった。

太さ 400 では、CJK とハングルの 292 字すべてで計測値が一致した。

Mapbox の既定値は `sans-serif` なので、このマシンでは、細字、中字、太字のラベルの太さが Chrome と違って見える。
Qt の側が、スタイルの指定に近い。

### 4.5 スレッド

2,408 個のグリフを、メインスレッドと 4 本の `QThread` で描いた。
4 本は同時に動かした。
計測値とアルファ値のハッシュは、5 つとも一致した。

`QImage` への `QPainter` の描画と、`QFont`、`QTextLayout`、`QRawFont` は、GUI スレッド以外から使える。
fontconfig を使うプラットフォームでは、テキストの描画も含まれる。
Worker ごとに isolate を持つ構成（[v8.md](v8.md)）で、Worker のスレッドが直接グリフを描ける。

### 4.6 速度

| 処理 | 時間 |
| --- | --- |
| Qt：アイコン 1 件の再生 | 平均 0.66 ms |
| Qt：グリフ 1 個の計測と描画 | 0.04〜0.17 ms |
| Chrome：グリフ 1 個（SDF の計算を含む） | 0.54〜0.95 ms |

グリフの 2 つの行は、含む処理が違うので比べられない。
Streets のセッションでは、グリフの生成は 2,034 回、アイコンの読み出しは 254 回だった。
どちらも、Canvas 2D の実装の速度がセッションの時間を左右する回数ではない。

## 5. Qt の候補の分類

| 候補 | 判定 | 理由 |
| --- | --- | --- |
| `QImage` と `QPainter` | 採用 | 4 節のとおり。公開 API で、どのスレッドからも使え、ウィンドウが要らない |
| Qt Quick Canvas（`QQuickContext2D`） | 使わない | 非公開 API である。JS との結び付けが QV4 の型（`QV4::ExecutionEngine`、`QV4::PersistentValue`）で書かれており、V8 からは呼べない。`QQuickCanvasItem` を必要とする |
| Qt Canvas Painter（`QCanvasPainter`） | 使わない | 下の 3 点 |

Qt Canvas Painter について、Qt 6.12 の文書で確認した内容である。

- クラスは Qt 6.11 で追加された。
- ライセンスは商用と GPLv3 である。文書に LGPLv3 の記載はない。
- GPU で描くための API で、CPU のバックエンドを持たない。文書は「QPainter のような CPU バックエンドはない」と述べている。
- 描いた結果を `QImage` に読み出す関数は、クラスのメンバーの一覧にない。
- パスによるクリップと破線に対応しない。どちらも uSVG の描画が使う。
- 使えるスレッドについての記載は、読んだ範囲にはなかった。

Mapbox の使い方は、小さなビットマップに描いてすぐ読み出すことである。
GPU で描いて読み戻す構成は、この用途に合わない。

Qt Canvas Painter はこのマシンに入っておらず、動かしてはいない。
判定は文書の記載による。

## 6. 実装の見積もり

ランタイムが用意するものは次のとおりである。

| 部品 | 内容 | 規模の目安 |
| --- | --- | --- |
| `OffscreenCanvas`、`HTMLCanvasElement` の 2D コンテキスト | 2.1 節の表の API。状態は `QPainter` の設定に写す | 再生プログラムの該当部分は約 350 行 |
| `Path2D` | `QPainterPath` を包む | 上に含む |
| `DOMMatrix`、`DOMPoint` | 2 次元の範囲。`setTransform` は引数のプロパティを読む | 小 |
| テキスト | `font` の解析、`measureText`、`fillText`。1 行、左揃え、アルファベットの基線 | 実験プログラムの該当部分は約 80 行 |
| `ImageData` | `Uint8ClampedArray` を持つオブジェクト。`getImageData` は範囲外を透明で返す | 小 |
| `drawImage` | 画像、`ImageBitmap`、キャンバスを受け取る | 小 |

行数は C++ の描画部分だけで、V8 との結び付けを含まない。

`font` の文字列は、ブラウザと同じ規則で解析する必要がある。
Mapbox が渡す形は `normal 400 48px sans-serif` の 1 通りである。

## 7. 限界

- 比較したのは、x86_64 Linux の 1 台である。フォントのラスタライズは FreeType と fontconfig の設定に左右される。Windows、macOS、組み込み Linux では、結果が変わりうる。
- グリフは、Noto Sans CJK JP の 301 字で確かめた。ほかのフォントは試していない。
- ベクターアイコンは、描画命令を再生して比べた。JS から `QPainter` を呼ぶ結び付けは作っていない。
- 画像のデコード（PNG、WebP、色空間の扱い）は比べていない。`drawImage` に画像を渡す経路は、キャンバス同士の合成でだけ確かめた。
- `ImageBitmap` と `createImageBitmap` は、この調査の対象外である（`web-platform.md` で扱う）。
- 1 件のアイコン（3 つの倍率）で、線の形が Chrome と違う。原因は特定していない。
- Chrome が `sans-serif` の太さ 900 で使った書体は、特定できていない。
- デバッグ表示（`draw_debug.ts`、`debug.ts`）が使う `strokeText` などは対象にしていない。
- Qt 6.12 では実行していない。Qt Canvas Painter の判定は文書による。
