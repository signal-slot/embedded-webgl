# ライセンスと利用条件の調査

対象は Mapbox GL JS 3.35.0、Qt 6.11.3、V8 15.2.124.45 である（[environment.md](environment.md)）。

これは 2026-11-20 の時点の調査の記録である。
その後にランタイムへ加えたもの（Slint、Flutter、wgpu、Rust のクレート、MapLibre GL JS、three.js）のライセンスは扱っていない。
それらは、リポジトリの先頭の `README.md` の「License」の節に挙げてある。

この文書は条文を読んで整理したもので、法的な助言ではない。
Mapbox との契約と Qt のライセンスの当事者は、ランタイムを組み込んだ製品を開発する会社である。
6 節の項目は、その会社が製品化の前に法務または Mapbox、The Qt Company へ確認する事項である。
ランタイムの開発者の役割は、3 節の条件を実装で守れるようにし、これらの事項を伝えることである。

## 1. 結論

- **オープンソースのライセンスの組み合わせに、障害は見つからなかった。**
  V8 とその依存ライブラリは BSD、Apache-2.0、MIT、zlib、Unicode のライセンスで、Qt の必須モジュールは LGPLv3 で使える。
  GPL だけで提供される Qt モジュール（Qt Canvas Painter など）は使わない。
- **Mapbox GL JS はオープンソースではない。**
  2.0 以降は Mapbox の利用規約のもとでだけ使え、Mapbox のアカウントとサービスの利用が前提になる。
  無改造で実行し、課金と計測の通信を妨げないという本プロジェクトの方針は、条文の要求と一致する。
- **Mapbox の規約には、確認が要る点が 4 つある。**
  車両での利用には開発段階から別ライセンスが要ること、ブラウザ以外の実行環境が明記されていないこと、リバースエンジニアリングと競合製品の開発を禁じる条項があること、自動的な問い合わせを禁じる条項があることである（6 節）。
- **ランタイムが守るべき条件は具体的である。**
  ロゴと帰属表示を出す、Mapbox へ送るデータを変えない、地図データのキャッシュは端末上で 30 日まで、である（3 節）。
- **調査で記録したデータの扱いを決める必要がある。**
  `build/gl/` にはタイルから作られた頂点データと地図の画像がある。
  リポジトリには入れず、記録から 30 日以内に消す。

## 2. 構成要素とライセンス

### 2.1 一覧

| 構成要素 | 版 | ライセンス | 同梱 | 根拠 |
| --- | --- | --- | --- | --- |
| Mapbox GL JS | 3.35.0 | Mapbox の利用規約（独自） | しない（アプリケーションが用意する） | `npm/LICENSE.txt`、Product Terms 2.14 |
| Mapbox GL JS が取得する WebAssembly（Meshopt、Draco、建物生成、RTL テキスト） | 各種 | Mapbox の配信物。上流は MIT、Apache-2.0 など | しない（実行時に取得） | `src/util/config.ts` |
| V8 | 15.2.124.45 | BSD-3-Clause | する（静的リンク） | `v8/LICENSE.v8` |
| ICU（V8 に含む） | 78.2 | Unicode License V3 | する | `v8/third_party/icu/LICENSE` |
| Abseil（V8 に含む） | — | Apache-2.0 | する | `README.chromium` |
| Highway（V8 に含む） | — | Apache-2.0 | する | 同上 |
| simdutf（V8 に含む） | — | MIT | する | 同上 |
| zlib（V8 に含む） | 1.3.2 | zlib | する | 同上 |
| fdlibm、Strongtalk 由来のコード（V8 に含む） | — | 独自の許諾（再配布可）、BSD-3-Clause | する | `v8/LICENSE.fdlibm`、`LICENSE.strongtalk` |
| Qt Core、GUI、Network、OpenGL、QML、Quick、Widgets | 6.11.3 | LGPLv3、GPLv2、商用のいずれか | 動的リンク | 各モジュールの文書 |
| Qt Image Formats（WebP） | 6.11.3 | 同上。同梱の libwebp は BSD-3-Clause | 動的リンク | 同上 |

V8 に含まれるライブラリは、このプロジェクトのビルド設定（`tools/build-v8.sh`）でオブジェクトが生成されたものを挙げた。
`fast_float`、`fp16`、`dragonbox` はヘッダーだけで使われる可能性があるが、この調査ではリンクの有無を確かめていない。

### 2.2 使わないもの

| 構成要素 | ライセンス | 使わない理由 |
| --- | --- | --- |
| Qt Canvas Painter | GPLv3 または商用 | LGPL で使えない。機能も足りない（[canvas2d.md](canvas2d.md)） |
| Qt Quick Canvas の内部実装 | Private API | QV4 の型に結び付いている（同上） |
| Qt WebEngine、Chromium | LGPLv3 ほか | このランタイムは使わない |
| Qt Quick 3D、Qt Graphs など | GPLv3 または商用 | 必要がない |

Qt の文書は、GPLv3 だけで提供されるモジュールとして次を挙げている。
Qt Canvas Painter、Qt CoAP、Qt Graphs、Qt GRPC、Qt HTTP Server、Qt Lottie Animation、Qt MQTT、Qt Network Authorization、Qt Qml Compiler、Qt Quick 3D、Qt Quick 3D Physics、Qt Quick Timeline、Qt Virtual Keyboard、Qt Wayland Compositor。
本プロジェクトが使う 8 モジュールは、この一覧にない。

## 3. Mapbox GL JS と Mapbox のサービス

### 3.1 読んだ文書

| 文書 | 日付 | 取得元 |
| --- | --- | --- |
| パッケージの `LICENSE.txt` | 2023-01 更新 | `third_party/mapbox-gl-js/npm/LICENSE.txt` |
| Terms of Service | 2024-03-31 更新 | `https://www.mapbox.com/legal/tos` |
| Product Terms | 2026-10-20 更新 | `https://www.mapbox.com/legal/product-terms` からリンクされた PDF |
| 帰属表示の説明 | 日付なし | `https://docs.mapbox.com/help/dive-deeper/attribution/` |
| 料金の説明 | 日付なし | `https://docs.mapbox.com/mapbox-gl-js/guides/pricing/` |

取得したのは 2026-11-20 である。
規約は「掲載と同時に有効」と書かれているので、製品化の時点で読み直す必要がある。
日本の顧客向けの別の Product Terms があるが、読んでいない。

### 3.2 ソフトウェアの許諾

- パッケージの `LICENSE.txt` は、ソフトウェアを「Mapbox の製品とともに使う場合に限って」許諾している。

  > licensed under the Mapbox TOS for use only with the relevant Mapbox product(s)

- Product Terms 2.14 は、Mapbox GL JS 2.0 以降を「Mapbox Web SDK」と呼び、許諾の根拠を契約だけに限っている。

  > Customer’s license to use Mapbox gl-js version 2.0 or higher (“Mapbox Web SDK”) is granted solely by the Agreement.

- 許諾は Mapbox のアカウントが有効なあいだだけ続き、アカウントか契約が終わると自動的に終わる。
- 1.13 以前の版は BSD-3-Clause だが、本プロジェクトの対象ではない。

本プロジェクトへの影響は次のとおりである。

- **ランタイムは Mapbox GL JS を同梱しない。**
  許諾を受けるのは Mapbox のアカウントを持つ顧客であり、ランタイムの開発者ではない。
  バンドルはアプリケーションの開発者が自分のアカウントで取得して組み込む。
  リポジトリも `third_party/` をコミットしていない。
- **Mapbox のサービスを使わない地図（他社のタイルだけを使う構成）には、Mapbox GL JS 3.x を使えない。**
  技術的には動くが、許諾の範囲外である。

### 3.3 改変と、送信データへの干渉

Product Terms 2.14 は次のように定める。

> Customer shall not modify, interfere with or limit the data that a Mapbox Web SDK sends to Mapbox, whether by modifying the Mapbox Web SDK or through other means.

> Customer shall not modify the billing or accounting code in a Mapbox Web SDK.

- 課金と会計のコード、および Mapbox へ送るデータは、改変しても、**ほかの手段で**妨げてもならない。
- それ以外の部分は、アプリケーションへの組み込みに必要な範囲で改変できる。
- ソースには、該当する箇所に目印がある（`src/util/sku_token.ts` の前後のコメント）。

ランタイムはブラウザの代わりに動くので、「ほかの手段」に当たらないように、次を守る。

| 要求 | 内容 | 根拠となる実測 |
| --- | --- | --- |
| 通信を妨げない | `api.mapbox.com/map-sessions/v1` と `events.mapbox.com/events/v2` への通信を、遮断、遅延、間引きしない | [web-platform.md](web-platform.md) の 5.2 |
| URL を書き換えない | Mapbox が付ける `sku`、`sdk`、`access_token` のパラメータをそのまま送る | `src/util/mapbox.ts` |
| 環境の値を偽らない | 性能イベントが読む `navigator.userAgent`、`screen`、`devicePixelRatio`、ウィンドウの大きさに、実際の値を与える | [web-platform.md](web-platform.md) の 7.5 |
| 識別子を保持する | 匿名の識別子を保存する `localStorage` を、アプリケーションの再起動をまたいで保つ | `src/util/mapbox.ts:394` |
| リファラを送る | トークンの URL 制限が働くように、アプリケーションが決めた `location` を送る | [web-platform.md](web-platform.md) の 5.1 |

`localStorage` を保持しないと、起動のたびに新しい利用者として数えられる。
料金が増える方向なので規約には反しないと考えるが、Mapbox が受け取るデータの意味は変わる。

調査の実験（`tools/web-host/`）は、ユーザーエージェントと画面の大きさに仮の値を使った。
製品では実際の値にする。

### 3.4 課金

- 課金の単位は Map Load である。

  > “Map Load” means a new instantiation of a Mapbox GL map through the Mapbox Web SDK, (i.e., anytime new mapboxgl.Map() is called, subject to a 12-hour timeout).

- Map Load の料金が適用される条件は、Qualified Renderer を使うことである。
  Qualified Renderer は「Mapbox GL JS 1.0 以降の使用」と定義されている（Product Terms 3.57）。
- Qualified Renderer を使わない場合、またはそれが送る情報に干渉した場合は、API リクエストの数で課金される（2.8.3）。
- Terms of Service は、料金を不当に減らす行為を禁じ、最新版でない SDK では料金が高くなりうると述べている。

本プロジェクトは Mapbox GL JS を無改造で動かすので、Qualified Renderer の定義の文面には合う。
ただし、ブラウザ以外の実行環境で動かした場合の扱いは、どの文書にも書かれていない（6 節）。

調査でも、Mapbox のスタイルを読み込むたびに Map Load が数えられている。

### 3.5 ロゴと帰属表示

Product Terms 1.4 が求める表示は次のとおりである。

| 表示 | 条件 |
| --- | --- |
| Mapbox のロゴ | 常に |
| 「© Mapbox」（`www.mapbox.com/about/maps` へのリンク） | Mapbox の地図データを使うとき |
| 「© OpenStreetMap」（`www.openstreetmap.org/about` へのリンク） | 同上 |
| 「Improve this map」（地図の修正窓口へのリンク）を地図の右下に | Mapbox の地図を表示するとき |

- 表示は目立ち、利用者が容易に見られる形でなければならない（1.4.3）。
- 説明のページによれば、ロゴは別の隅へ移せるが、ロゴの見た目は変えられない。
  文字の帰属表示は、読める範囲で色と大きさを変えられる。
- 製品の識別表示を消したり隠したりすることは禁じられている（1.5 (iii)）。

ランタイムへの要求は [web-platform.md](web-platform.md) の 4.4 のとおりである。
Mapbox GL JS は表示を DOM と CSS で作るので、CSS を描かないランタイムは、同じ内容を Qt の側で描く必要がある。
ロゴの画像は `mapbox-gl.css` に埋め込まれた SVG であり、ランタイムへの同梱は Mapbox のソフトウェアの再配布に当たる可能性がある。
アプリケーションが用意した `mapbox-gl.css` から取り出す方法を第一候補にする。

リンクは、Qt のアプリケーションでは既定のブラウザを開く形になる。
ブラウザを開けない機器での扱いは、Mapbox に確認する（6 節）。

### 3.6 キャッシュと再配布

- 既定では、地図データの書き出し、ダウンロード、キャッシュ、保存は禁じられている（1.9 (v)）。
- 例外として、端末上のキャッシュが認められている。

  > caching is limited to thirty (30) days on the same device making the Mapping API request

- キャッシュは、その端末が Mapbox の API から直接取得したものでなければならない。
- プロキシ、スクリーンショット、静止画で地図データを配ることは禁じられている（2.8.1）。
- 対象は、タイル、静的な地図画像、スタイル、グリフ、スプライトである（3.32）。

ランタイムへの要求は次のとおりである。

- HTTP のキャッシュと `Cache` API を実装する場合は、**端末ごとに持ち、30 日で消す**。
- タイルをアプリケーションに同梱して配る機能、ほかの端末と共有する機能は作らない。
  オフライン利用は別の契約の対象である。

### 3.7 調査で記録したデータ

調査では、Mapbox のサービスから取得したデータにもとづく記録を作った。

| 場所 | 内容 | 地図データを含むか | 扱い |
| --- | --- | --- | --- |
| `build/gl/` | WebGL の呼び出しの記録（頂点データ、テクスチャ）、地図の画像 | 含む | コミットしない。記録から 30 日以内に消す |
| `build/web-host/`、`tools/web-host/` の出力（`web-host-*.json`） | 通信先の URL（クエリなし）、型の集計 | 含まない | コミットできる |
| `docs/research/data/` の `runtime-trace-*.csv` と `webgl2-matrix.csv` | API の呼び出し回数 | 含まない | コミットできる |
| `build/canvas/` | アイコンの描画命令と画像 | Mapbox GL JS のテスト用データ | コミットしない |

- 地図の画像は、報告書やリポジトリに載せていない。
  印刷物と動画への利用には別の条件があり（1.7）、静止画は帰属表示つきで認められる範囲が決まっている。
- 今後、描画の比較を自動化するときは、Mapbox のデータを保存せずに済む方法（自作の GeoJSON だけのスタイルなど）を基本にする。

### 3.8 利用者のデータ

- 顧客は、利用者に通知し、必要な同意を得て、プライバシーの説明を公開する義務を負う（1.11）。
- 位置情報の精密なデータを扱う場合は、地域によって同意とオプトアウトが要る（2.9.5）。
- Mapbox GL JS が送るのは、匿名の識別子、SDK の名前と版、スタイルの情報、性能の計測値である（`src/util/mapbox.ts`、`src/util/live_performance.ts`）。
  端末の位置は、`GeolocateControl` を使わないかぎり取得しない。
- Web 向けの SDK について、計測を止める公式の手段は文書に見つからなかった。

これはアプリケーションの開発者の義務だが、ランタイムの文書で案内する必要がある。

## 4. Qt

### 4.1 モジュールごとのライセンス

Qt の文書（`doc.qt.io/qt-6/`、各モジュールのページ）で確かめた。

| モジュール | 用途 | ライセンス | 同梱される第三者のコード |
| --- | --- | --- | --- |
| Qt Core | イベントループ、スレッド、文字列 | 商用、LGPLv3、GPLv2 | PCRE2、zlib、double-conversion、TinyCBOR、Unicode のデータなど（BSD、MIT、zlib、Unicode） |
| Qt GUI | `QImage`、`QPainter`、OpenGL のコンテキスト、フォント | 同上 | libpng、libjpeg-turbo、FreeType（FTL または GPLv2）、HarfBuzz（MIT）など |
| Qt Network | HTTP | 同上 | Public Suffix List（MPL-2.0）、libpsl（BSD-3-Clause）。TLS は OpenSSL を使える |
| Qt OpenGL | OpenGL の補助クラス | 同上 | なし |
| Qt QML、Qt Quick | Qt Quick への組み込み | 同上（Qt 5.4 以降） | JavaScriptCore のマクロアセンブラ（BSD-2-Clause）、Yoga（MIT） |
| Qt Widgets | Widgets への組み込み | 同上 | なし |
| Qt Image Formats | WebP のデコード | 同上 | libwebp（BSD-3-Clause）、libtiff |

- FreeType は FTL と GPLv2 の選択である。
  FTL を選べば、LGPL の構成と矛盾しない。
- Linux のディストリビューションの Qt は、これらを同梱せずにシステムのライブラリを使うことが多い。
  配布するアプリケーションが何を含むかは、配布の形で変わる。

### 4.2 LGPLv3 で使う場合の義務

LGPLv3 の本文（4 節）から、アプリケーションを配布する者の主な義務は次のとおりである。

- Qt を使っていることと、LGPLv3 が適用されることを表示し、ライセンスの本文を添える。
- 利用者が Qt を差し替えられるようにする。
  共有ライブラリとしてリンクするのが通常の方法である（4 (d)(1)）。
- Qt のソースを入手できるようにする。
- **利用者向けの製品（機器）に組み込む場合は、差し替えた Qt を導入するための情報を提供する**（4 (e)）。
  機器を書き換えられない形で出荷する製品では、LGPLv3 の条件を満たせず、商用ライセンスが要る。

本プロジェクトへの影響は次のとおりである。

- ランタイムは Qt を動的にリンクする。
  V8 は静的にリンクするが、V8 は BSD なので制約はない。
- **組み込み機器への搭載では、Qt の商用ライセンスが要るかどうかを機器ごとに判断する必要がある。**
  これはランタイムの設計ではなく、製品の出荷の形で決まる。
- ランタイム自身のライセンスは、MIT と Apache-2.0 のどちらかを選べる形にした（リポジトリの `LICENSE-MIT` と `LICENSE-APACHE`）。

### 4.3 Private API

- これまでの調査で採用を決めた構成は、Qt の公開 API だけを使う（[canvas2d.md](canvas2d.md)、[webgl2.md](webgl2.md)）。
- Qt の文書は、公開モジュールについて Qt 6 のあいだのソース互換とバイナリ互換を約束している。
  Private API の互換性についての記述は、読んだページにはなかった。
- Qt Quick への組み込みでのテクスチャの受け渡しも、公開 API（`QNativeInterface::QSGOpenGLTexture::fromNative()`）で行う。

## 5. JavaScript エンジンと WebAssembly

### 5.1 V8

- V8 本体は BSD-3-Clause である。
- バイナリを配る場合は、著作権表示、条件、免責の文を、文書などに載せる必要がある。
  Abseil と Highway（Apache-2.0）は、ライセンスの本文と `NOTICE` の扱いが加わる。
  ICU は Unicode License V3 の表示が要る。
- V8 のビルドに使う道具（`depot_tools`、`gn`、Chromium のビルド設定）は、成果物には入らない。

### 5.2 Mapbox が配る WebAssembly

Standard スタイルは、実行時に `api.mapbox.com/mapbox-gl-js/` から WebAssembly のモジュールを取得する。
ランタイムはこれを同梱せず、Mapbox GL JS が取得したものを実行するだけである。
事前にコンパイルして保存する場合は、3.6 のキャッシュの条件に当たるかどうかを確認する。

## 6. 確認が要る点

### 6.1 Mapbox への確認

| 番号 | 論点 | 条文 | 状況 |
| ---: | --- | --- | --- |
| 1 | **車両での利用** | Product Terms 1.2.2、Terms of Service | 車両に関係するアプリケーションは、**非製品用途（開発、評価、試験）でも**別の開発ライセンスが要る。車両は、地上と空中、有人と無人を含み、車内で主に使うアプリケーションと車両の部品への搭載が対象である |
| 2 | **ブラウザ以外の実行環境** | 3.31、3.44、3.57 | Licensed Application は「オンラインのウェブサイト、オンラインのデスクトップまたはモバイルのアプリケーション」と定義されている。組み込み機器は挙げられていない。Map Load と Qualified Renderer の定義は実行環境に触れていない |
| 3 | **リバースエンジニアリングと競合** | 1.5 (i)、(iv) | サービスから「構造、考え方、アルゴリズム」を導き出すこと、Mapbox の製品の代替や競合になるものを開発、試験、比較するためにサービスを使うことが禁じられている |
| 4 | **自動的な問い合わせ** | 1.9 (i)、(ii) | 問い合わせは人の操作に応じたものに限られ、一括や自動の問い合わせは禁じられている |
| 5 | **リンクを開けない機器での帰属表示** | 1.4 | 「© Mapbox」などはリンクとして定義されている |

それぞれについての見方は次のとおりである。

1. **車両に載せる機器で使う場合は、開発ライセンスが要る。**
   定義は「製造時の搭載か、その後の搭載かを問わない」と書いているので、後付けの機器もこの条項に当たると読める。
   非製品用途の例外（1.2.1）は車両に関係するアプリケーションを除いているので、評価のための実験も開発ライセンスの対象になる。
   このライセンスを取得するのは、製品を開発する会社である。
   ランタイムの開発者は契約の当事者ではなく、ランタイムは用途を限らない汎用の部品である。
2. ブラウザ以外の実行環境は、禁じられても認められてもいない。
   デスクトップのアプリケーションは定義に含まれる。
   Mapbox はネイティブ向けの SDK を別に提供しているので、3 番と合わせて確認する。
3. 本プロジェクトは Mapbox の製品の代替ではなく、Mapbox GL JS を動かす環境である。
   利用者は Mapbox のアカウントとサービスを使い続ける。
   一方で、ソースを読んで必要な API を洗い出す作業と、Chromium との性能比較は、条文の文面に近い。
   Mapbox GL JS のソースは Mapbox 自身が公開しており、2.14 は組み込みのための改変を認めているので、読むこと自体は想定されていると考える。
   それでも、Mapbox のネイティブ向けの SDK と競合すると見なされる可能性は残る。
4. 人が操作しない自動試験でサーバーへ問い合わせることは、この条項に近い。
   非製品用途の試験は 1.2.1 で認められているが、自動の問い合わせの禁止との関係は書かれていない。
   継続的な自動試験では Mapbox のサーバーを使わず、自作のデータで行う方針にする。
5. リンクは既定のブラウザで開く。
   ブラウザのない機器では、URL の表示や二次元コードでの代替が認められるかを確認する。

### 6.2 プロジェクト内で決めること

| 論点 | 選択肢 |
| --- | --- |
| ランタイム自身のライセンス | 非公開、LGPL、BSD／MIT／Apache-2.0 など。Qt を LGPLv3 で使うかぎり、どれも選べる。調査の後に、MIT と Apache-2.0 のどちらかを選べる形に決めた |
| Qt のライセンス | LGPLv3、または商用。機器に組み込む場合は 4.2 の条件で決まる |
| 第三者のライセンス表示 | 配布物に載せる表示の一覧を、ビルドから生成するかどうか |
| 調査データの保管 | 3.7 の期限と、再取得の手順 |

## 7. 更新への追従

脆弱性への対応と、Mapbox と Qt の更新への追従について、ライセンスの面からは次のことが言える。

- **Mapbox GL JS は、最新版に近い版を使う動機が規約にある。**
  Mapbox は 30 日前の通知で新しい版への更新を求められる（3.57）。
  ランタイムは特定の版に固定できず、新しい版が使う Web API に追従し続ける必要がある。
  [api-inventory.md](api-inventory.md) の抽出スクリプトを、版ごとに実行して差分を見る運用が要る。
- **V8 は安定版の系列が短い期間で終わる。**
  セキュリティ修正は新しい系列にだけ入るので、定期的な更新が前提になる。
  V8 の埋め込み API は系列のあいだで変わることがあり、エンジンの抽象層（[v8.md](v8.md)）で吸収する。
- Qt は、LGPL で使える版と商用だけの長期サポート版で、修正の提供期間が違う。
  どの版に追従するかは、Qt 6.11 と 6.12 のどちらを基準にするかの判断と合わせて決める。

## 8. 限界

- 条文の解釈は、技術者が読んだものである。
  法務の確認を経ていない。
- Mapbox の文書は 2026-11-20 に取得したもので、Terms of Service、Product Terms、帰属表示と料金の説明だけを読んだ。
  データ処理の付属書、プライバシーポリシー、日本向けの Product Terms、個別の注文書の条件は読んでいない。
- 帰属表示と料金の説明のページは、取得の経路の都合で短い引用だけを確かめた。
  Product Terms は PDF から本文を取り出して読んだ。
- Qt の第三者コードの一覧は、文書に載っているものである。
  実際の配布物に何が入るかは、Qt のビルド設定で変わる。
- V8 に入る第三者コードは、オブジェクトファイルの有無で判断した。
  ヘッダーだけのライブラリと、生成されたコードに含まれるものは確かめていない。
- Windows と macOS での配布（ANGLE、OpenSSL の代替など）は対象にしていない。
- 特許、商標（Mapbox、Qt、OpenGL の名称とロゴの使い方）、輸出管理は調べていない。
