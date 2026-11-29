# Statement of Work (SoW)

## Mapbox GL JS専用軽量ランタイムの調査・設計・開発

- **文書ステータス:** 初版・調査先行
- **作成日:** 2026-11-18
- **対象:** Mapbox GL JS（対象バージョンは調査着手時に固定）、Qt 6（対象マイナーバージョンは調査着手時に固定）

## 1. 背景と目的

Mapbox GL JSによる地図表示のためだけにChromium／Qt WebEngineを組み込むと、プロセス、メモリ、配布サイズ、起動時間などのオーバーヘッドが大きい。Mapbox GL JSの**既存JavaScriptコードを原則として変更せず**に実行できる、地図用途に特化した軽量ランタイムを開発する。

このプロジェクトは新しい地図描画エンジンを開発するものではない。Mapbox GL JS自体のスタイル処理、タイル解析、描画ロジックを利用し、ブラウザ依存の実行環境を必要な範囲だけ置き換える。

**最初の仕事は実装ではなく、Mapbox GL JSのソースコードとQtの公開／内部APIを調査し、実現可能性・必要実装量・性能リスクを定量化すること。** 以下の技術選定は調査前の仮説であり、確定事項ではない。

## 2. 成果目標

1. Mapbox GL JSが実際に利用するブラウザAPIを、対象バージョンのソースコードから網羅的に抽出・分類する。
2. `QJSEngine`（QV4）で無改造のMapbox GL JSを実行できるか検証し、採用／不採用を根拠付きで判断する。
3. Qt WebEngineを用いずに、Mapbox GL JSが実際の地図を描画できるPoCを作る。
4. 同一のランタイムコアを、Qtバックエンドの単体アプリケーション、Qt Quickへの組み込み、Qt Widgetsへの組み込みで利用できるようにする。
5. 将来的な非Qtバックエンドに備えて、Qt固有サービスとWeb API互換処理を分離する。ただし非Qt版の完成は初期開発の必須成果にしない。
6. Chromium／Qt WebEngineと同一条件で性能を比較し、軽量化の効果を実測する。

## 3. 基本要件

### 3.1 互換性

- Mapbox GL JSの公開APIおよび通常の初期化コードを原則そのまま使えること。
- Mapbox GL JS本体への恒久的なパッチや独自フォークに依存しないこと。検証用の計測パッチは認めるが、製品実行時の前提にはしない。
- 地図のスタイル、ベクトルタイル、ラスタ画像、フォント、カメラ操作、ユーザー入力を対象範囲として検討すること。
- 互換性の範囲は機能別に明記する。HTML Marker、Popup、カスタムレイヤー、CanvasSource、3Dモデル等はソース調査で依存関係を特定し、対応優先度を決定する。
- Mapboxサービス固有の認証、課金、利用計測の条件を迂回しないこと。

### 3.2 Qt統合

- **Qt Quick:** 通常の`QQuickItem`として組み込み、QMLアイテムの重ね合わせ、クリッピング、透明度、変形、入力イベント、描画更新と共存すること。
- **Qt Widgets:** 通常のWidgetとして組み込めること。
- **Qtベース単体実行:** Qtのイベントループ、ネットワーク、スレッド、画像処理、GPU連携を利用する専用実行アプリケーションを提供すること。
- Qt WebEngine、Chromiumおよび汎用HTML/CSSレンダラーを必須依存としないこと。
- Qt Quickのレンダリングバックエンド、スレッド、GPUリソース所有権と同期の制約を明確にすること。

### 3.3 設計上の制約

- Web API互換レイヤーとプラットフォームサービスは分離する。
- JavaScriptエンジンの選択は調査結果によって決定する。`QJSEngine`を第一候補とするが、V8等との比較を排除しない。
- WebGL 2とOpenGL ES 3.xとの対応を評価する。単純な関数転送だけでなく、型変換、オブジェクト寿命、検証、拡張機能、コンテキスト喪失を扱う。
- Qt Quick Canvas／Canvas2Dの流用は仮説であり、公開API、実装範囲、ライセンス、オフスクリーン利用可否を確認するまで採用を決めない。
- Private APIを使う場合は使用箇所、Qtバージョン依存、保守コストを明記し、可能なら代替案を用意する。

## 4. Phase 0：ソースコード・実行可能性の徹底調査（最優先）

本フェーズの完了とGo/No-Go判断までは、大規模なWebGL／DOM互換実装に着手しない。

### 4.1 調査対象の固定と再現環境

- Mapbox GL JSのGitタグ、npm配布パッケージ、配布バンドル、Workerバンドルを取得し、正確なコミットID／バージョンを記録する。
- Qtのバージョン、ビルド構成、利用モジュール、OS、GPU、ドライバを記録する。
- 静的ソース調査と、実行時の機能・呼び出しトレースを区別して報告する。
- 結果を再現できる抽出スクリプトと小さな検証プログラムをリポジトリに残す。

### 4.2 ブラウザAPI依存の網羅的棚卸し

Mapbox GL JSの本体およびWorkerのソースを対象に、次を抽出する。

| 分類 | 調査内容 |
| --- | --- |
| JavaScript組み込み機能 | ECMAScript構文、標準組み込みオブジェクト、TypedArray、ArrayBuffer、Promise、Wasm等 |
| DOM | `window`、`document`、HTMLElement、要素生成、サイズ、CSS、イベント、座標変換 |
| Canvas 2D | `getContext('2d')`、画像転送、ピクセル読出し、フォント、パス、描画機能 |
| WebGL 2 | 呼び出しメソッド、定数、オブジェクト型、拡張機能、状態管理 |
| Worker | 起動形式、通信、structured clone、transfer list、detach、エラー伝搬 |
| I/O | Fetch、XHR、Blob、URL、ImageBitmap、画像／フォント読込、キャンセル |
| Scheduling | タイマー、`requestAnimationFrame`、microtask、フレーム制御 |
| その他 | WebAssembly、WebCrypto、Storage等の使用箇所と機能依存 |

抽出結果には**ファイル名・行番号・呼び出し側・必須／条件付き・代替可能性**を付ける。文字列検索だけで終わらせず、動的アクセスや間接呼び出しの漏れをレビューする。

### 4.3 Canvas 2Dの実使用調査

- `getContext('2d')`の全使用箇所、呼び出されるメソッドとオプションを列挙する。
- Mapboxの通常描画で必須の機能と、オプション機能／アプリケーション側でのみ使用する機能を分ける。
- `QImage`／`QPainter`で代替できる処理、Qt Quick Canvasから再利用できる処理、Canvas2D／Canvas Painterの導入を要する処理を分類する。
- 特に`getImageData`、`drawImage`、画像形式変換、色空間、ピクセル配置・stride・premultiplicationの一致を確認する。
- Qt 6.12のCanvas関連機能について公開API、利用条件、ライセンス、実行スレッド、オフスクリーン描画対応を一次資料と実験で検証する。

**成果物:** `docs/research/canvas2d.md`、API利用一覧、最小再現コード。

### 4.4 QJSEngine／QV4の互換性・性能調査

- 対象の配布バンドルを`QJSEngine`または`QQmlEngine`にロードし、パース、モジュール解決、初期化時エラーを記録する。
- Mapboxが使用するECMAScript標準機能を実際のQtビルドでテストする。
- `QJSValue`公開APIからTypedArray／ArrayBufferのデータにどの程度効率的にアクセスできるか調査する。
- ArrayBufferのBackingStore、外部メモリ利用、コピー回数、所有権移転、detachが実現できるか、公開API／Private APIごとに検証する。
- 独立した`QJSEngine`を複数スレッドに置いたWorker相当の実験を行い、エンジンのスレッドアフィニティとメッセージ通信を検証する。
- Promise／microtaskの実行順序、Qtイベントループとの連携、タイマーを検証する。
- WebAssemblyが必要になる機能を特定し、QJSEngineでのサポート状況と代替実装の可能性を確認する。
- 必要に応じてV8等で**同じワークロード**を動かし、メモリ使用量、初期化時間、ArrayBuffer転送、JavaScript処理速度を比較する。

**特別なGo/No-Go条件:** WebGLへの大量のTypedArray転送やWorker間のバッファ移転で、QV4の公開APIのみでは性能・互換性が成立しない場合、その事実を明記する。Private APIへの依存を黙って前提にしない。

**成果物:** `docs/research/qv4.md`、テストプログラム、ベンチマーク、エンジン選定記録。

### 4.5 WebGL 2依存の網羅的調査

- Mapbox側の全WebGL 2メソッド／定数／拡張要求を抽出する。
- 描画方式ごとに使用APIを分類する（地図、シンボル、terrain、3D、カスタムレイヤー等）。
- GLES 3.xへの直接対応、変換実装が必要なもの、非対応のものを区分する。
- GPUドライバごとの必要拡張とフォールバックを調査する。
- JS→C++→GLESの呼び出しコストとTypedArray転送コストを測るマイクロベンチマークを作成する。
- MapboxのWebGLコンテキスト生成、リサイズ、レンダーターゲット、context loss、GPUリソース解放をトレースする。

**成果物:** `docs/research/webgl2.md`、APIマトリクス、GPU要求一覧。

### 4.6 Worker／DOM／その他Web API調査

- Worker生成経路、CSP用バンドルの利用可能性、module Worker要件を調査する。
- Mapboxの独自シリアライズとブラウザ側structured cloneがそれぞれ担当する範囲を明確にする。
- DOMツリー、CSSプロパティ、サイズ計算、イベント配送の最小要件を特定する。
- タイル、画像、フォントの読み込み経路とFetch互換性の要件を整理する。
- ブラウザ依存の初期化チェック（サポート判定、CSS読込判定、GPU判定）を列挙する。

**成果物:** `docs/research/web-platform.md`、依存グラフ、初期化シーケンス。

### 4.7 Phase 0完了条件

以下をすべて満たすこと。

- 対象ソースの調査範囲と方法が記録され、ブラウザAPI一覧をスクリプトで再生成できる。
- Canvas 2D、WebGL 2、Worker、DOM、ネットワークの必須機能が、実ソース位置と紐づけて整理されている。
- QJSEngineの採用可否について、少なくとも実行可否、TypedArray転送、Worker、Wasm依存の実験的根拠がある。
- Qt WebEngineを避けられるか、避けても期待性能に達しない可能性がどこにあるかを説明できる。
- 独自実装が必要な機能、既存Qt APIを流用できる機能、ライセンス上の障害が整理されている。
- Phase 1以降の工数・リスク・優先順位と、採用する技術構成をGo/No-Goレビューで決定する。

## 5. Phase 1：最小ランタイムPoC

Phase 0の結果に基づいて、採用するJavaScriptエンジンを決定する。標準案は`QJSEngine`とQt 6を使用するC++実装。

実装項目：

1. Mapbox GL JSの配布コードのロードと初期化。
2. 最小限のDOM、Canvas、タイマー、イベントループ、Fetch互換処理。
3. Workerバンドルの実行、メッセージ配送と必要なデータ転送。
4. WebGL 2互換オブジェクトとOpenGL ES 3.xへの接続。
5. 実タイルを使った地図の初回フレーム描画。
6. 地図の基本操作（パン、ズーム、リサイズ）とエラー処理。

### Phase 1受入基準

- Mapbox GL JS本体への実行用改変なしで地図の初回描画に成功する。
- スタイル、タイル、ラベルの表示とパン／ズームが動作する。
- 起動・描画・Worker・WebGL各段階のログとプロファイルを取得できる。
- 既知の未対応APIと未対応機能を文書化している。
- Mapboxの地図データ使用条件に適合した方法で試験する。

## 6. Phase 2：Qt組み込み

- Qt Quickの`MapboxGLView`（仮称）を実装する。
- Qt Widgetsの`QMapboxGLWidget`（仮称）を実装する。
- Qtベースの単体実行アプリケーションを実装する。
- ランタイム本体と表示先のウィンドウ／サーフェス管理を分離する。
- Qt QuickのScene Graphとの同期、OpenGLコンテキスト／FBO／テクスチャ共有、描画スレッド、クリッピング、透過、イベント共存を検証する。
- 複数地図インスタンスのライフサイクルとリソース共有を検証する。
- C++およびQMLから地図APIを呼び、地図イベントをQt Signalsに変換できるようにする。

### Phase 2受入基準

- Qt QuickとQt Widgetsの既存UIへ組み込める。
- 地図の上にQML／Widget UIを配置し、入力や描画に破綻がない。
- リサイズ・表示／非表示・複数地図・終了処理においてクラッシュや顕著なリソースリークがない。
- Qt WebEngineをリンクまたは起動しない。

## 7. Phase 3：性能評価と最適化

同一マシン、GPU、地図のスタイル、データ、表示範囲、解像度、デバイスピクセル比、キャッシュ状態、ネットワーク条件で比較する。

**比較対象:**

- 本ランタイム（Qt Quick / Widgets / 単体）
- Qt WebEngine
- 必要に応じて通常のChromium

**測定指標:**

- コールド／ウォーム起動時間、地図初回表示時間
- プロセス群全体のRSS/PSS、ピークメモリ、GPUメモリ（取得可能な範囲）
- CPU使用率、Worker稼働率、フレーム時間分布（中央値、p95、p99）
- パン／ズーム時のフレーム落ち、入力応答遅延
- JS→GPUバッファ転送時間、コピー回数、シェーダーコンパイル時間
- 実行ファイル／配布パッケージのサイズと依存ライブラリ

結果は測定手順、計測ツール、raw dataを含めて再現可能にする。改善倍率や目標値は事前に捏造せず、Phase 0のベースラインをもとに設定する。

## 8. 非Qtバックエンドの扱い

Qtへの依存がある機能はPlatform Adapterとして切り出し、将来のLinuxネイティブ／組み込み環境を想定する。ただし、**初期スコープはQtで動作するランタイムとQtへの組み込み**であり、SDL／DRM/KMS版やZephyr版の完成を約束しない。

JavaScriptエンジンを含めて完全な非Qt化を目指す場合は、Phase 0/3の結果を踏まえて別途SoWを策定する。

## 9. ライセンス・配布・セキュリティ

- Mapbox GL JSの正確な対象バージョンの利用許諾、配布条件、Mapboxサービス利用条件、トークン・テレメトリ・課金関連の要件を確認する。
- Qtの採用モジュールごとのLGPL/GPL/商用ライセンスを確認する。Canvas Painter等を採用する場合は個別に評価する。
- Qt Private APIの利用は別途リスク承認を必要とする。
- JSとタイル／画像／フォント等は外部入力として扱い、境界チェック、GPUリソース管理、通信制限、スレッド安全性を確認する。
- WebGL 2の入力検証を性能向上のために無条件で省略しない。
- 脆弱性対応、Mapbox／Qtのアップデート追従方法を検討する。

## 10. 成果物一覧

| 成果物 | 内容 |
| --- | --- |
| `docs/research/api-inventory.md` | ブラウザAPI依存一覧、ファイル・行番号、優先度 |
| `docs/research/canvas2d.md` | Canvas 2D使用箇所、Qt代替案、実験結果 |
| `docs/research/qv4.md` | QJSEngine互換性、バッファ転送、Worker、Wasm、ベンチマーク |
| `docs/research/webgl2.md` | WebGL API・拡張機能の対応マトリクス |
| `docs/research/web-platform.md` | DOM、Worker、Fetch、イベントループ依存 |
| `docs/architecture.md` | 確定したアーキテクチャと判断根拠 |
| `docs/compatibility.md` | Mapbox GL JS機能別の対応状況と制約 |
| `docs/performance.md` | ベンチマーク手法と結果 |
| `tools/` | API抽出、検証、計測用スクリプト |
| `tests/` | 自動互換性テストと再現ケース |
| `runtime/` | ランタイムPoC／共通コンポーネント |
| `bindings/qt/` | Qt Quick／Widgets連携 |
| `examples/` | 単体実行、Qt Quick、Qt Widgetsの例 |

## 11. 進行管理と判断ゲート

| ゲート | 判断内容 |
| --- | --- |
| G0：調査開始 | Mapbox／Qt／OS／GPUの対象バージョンと再現環境を確定 |
| G1：Phase 0完了 | QJSEngine採用可否、必要Web API量、ライセンス上の成立性、PoC実施可否 |
| G2：Phase 1完了 | 無改造Mapbox GL JSの実地図描画と操作が成立するか |
| G3：Phase 2完了 | Qt Quick／Widgetsに自然に組み込めるか |
| G4：Phase 3完了 | Qt WebEngineに対する軽量化効果と保守コストが見合うか |

各ゲートでは、成功したことだけでなく、未確認事項、再現手順、計測値、代替案、次段階のリスクを記録する。

## 12. 初期スコープ外

- Mapbox GL JSの描画ロジックそのものの書き換え
- Chromium／Qt WebEngineの内蔵
- 汎用ブラウザや汎用HTML/CSSレンダリングエンジンの開発
- すべてのWeb API／WebGL拡張の完全実装
- 初期段階での全Mapbox GL JS機能の完全互換保証
- 非Qtバックエンド／Zephyrバックエンドの完成
- 地図コンテンツ、スタイル、フォント等のライセンスを無視した同梱

## 13. 最初に着手する作業

1. 対象バージョンを固定し、Mapbox GL JS本体とWorkerの全ソースを取得する。
2. Web API、Canvas 2D、WebGL 2の使用箇所を抽出するスクリプトを実装し、目視レビューで漏れを補正する。
3. Qtの公開APIとPrivate APIを確認し、ArrayBuffer／TypedArrayのネイティブアクセス、detach、Worker間転送を小さな実験で検証する。
4. Mapbox GL JSバンドルをQJSEngineで読み込み、最初の実行阻害要因をログ化する。
5. Canvas 2Dの実利用をQtの`QImage`／`QPainter`で代替できるか確認する。
6. WebGL 2のAPI利用一覧とGLES 3.xとの差分を作成する。
7. 調査成果をレビューし、**実装方式を確定してから**本体実装を開始する。

---

**成功の定義:** Mapbox GL JSの無改造実行を維持しながらQt WebEngineを不要にし、Qtアプリケーションへ統合可能な軽量ランタイムを実現すること。その成立性はソース調査、互換性テスト、実測性能によって判断する。
