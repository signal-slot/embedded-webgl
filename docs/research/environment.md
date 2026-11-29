# 調査対象と再現環境（G0）

記録日: 2026-11-18

## Mapbox GL JS

| 項目 | 値 |
| --- | --- |
| バージョン | 3.35.0 |
| npm tarball | `https://registry.npmjs.org/mapbox-gl/-/mapbox-gl-3.35.0.tgz` |
| tarball sha256 | `1294e39ae5165c4c7a70b308e1765c8726aec57558eb1a3a0a559124b5338976` |
| Git タグ | `v3.35.0`（注釈付きタグ `57fd3e46…`） |
| Git コミット | `d3001bf47f63854b44417363ad3df6ac53fd63d4` |
| ライセンス | `LICENSE.txt`（Mapbox TOS。Mapbox アカウントと Mapbox 製品での利用が条件） |

取得は `tools/fetch-mapbox.sh` で再現できる。
取得物は `third_party/mapbox-gl-js/` に置き、リポジトリにはコミットしない。

### 配布バンドル（`npm/dist/`）

| ファイル | サイズ (bytes) | sha256 先頭 16 桁 | 用途 |
| --- | ---: | --- | --- |
| `mapbox-gl.js` | 1,928,491 | `77526e8d4f8ebbe8` | 本体と Worker を 1 ファイルに含む標準バンドル |
| `mapbox-gl-csp.js` | 1,855,377 | `40cf0c62c3f871dc` | CSP 用の本体 |
| `mapbox-gl-csp-worker.js` | 1,027,812 | `b709327559546d2a` | CSP 用の Worker |
| `mapbox-gl-dev.js` | 20,810,584 | `6db140ea22ef372f` | 非圧縮の開発用バンドル |
| `mapbox-gl.css` | 41,827 | `b39bcd9d74c257d1` | スタイルシート |

`package.json` は `"type": "module"`、`"main": "dist/mapbox-gl.js"` を宣言している。

## Qt

| 項目 | 値 |
| --- | --- |
| バージョン | 6.11.3（Gentoo のシステムパッケージ、`/usr/lib64`） |
| Qt QML の機能 | `qml-jit`、`qml-worker-script`、`qml-xml-http-request`、`qml-network`、`qml-ssl` が有効 |
| Qt GUI の機能 | `opengl`（デスクトップ GL）、`egl`、`vulkan` が有効。`opengles2`／`opengles3` 系は無効 |
| Private ヘッダ | 導入済み（`QtQml/6.11.3/QtQml/private/qv4arraybuffer_p.h` など） |
| Canvas Painter | モジュールは未導入 |
| Qt WebEngine | 導入済み（Phase 3 の比較対象として利用可能） |

Qt GUI はデスクトップ OpenGL 向けのビルドである。
GLES 3.x コンテキストを実行時に要求できるかは WebGL 2 調査で確認する。

SoW 4.3 が指定する Qt 6.12 の Canvas 関連機能は、この環境では検証できない。

## OS／ハードウェア

| 項目 | 値 |
| --- | --- |
| OS | Gentoo Linux、カーネル 7.2.13-gentoo-dist-bin、x86_64 |
| CPU | Intel Core Ultra 7 155H |
| メモリ | 62 GiB |
| GPU | Intel Arc Graphics (MTL) |
| ドライバ | Mesa 26.2.6 |
| OpenGL | 4.6（Core／Compatibility） |
| OpenGL ES | 3.2（EGL の GBM／Wayland／X11 プラットフォーム） |

## ツール

| 項目 | 値 |
| --- | --- |
| コンパイラ | g++ 16.2.1 |
| CMake | 4.3.5 |
| Node.js | 26.12.1（npm 11.20.0） |
