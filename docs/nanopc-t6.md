# NanoPC-T6（RK3588、Mali-G610）での動作

2026-12-14 に、Qt なしのランナー `ewgl-run-native` をクロスビルドして、ボードの上で試験と計測を行った。
画面には何も出していない。ランナーは、ウィンドウのない EGL の描画先に描く。

## 1. 環境

| 項目 | 内容 |
| --- | --- |
| ボード | FriendlyElec NanoPC-T6、RK3588（Cortex-A76 4 個と A55 4 個）、メモリ 8 GB |
| OS | Armbian 26.8.10（Debian 13 trixie）、カーネル 6.18.55、glibc 2.41 |
| GPU | Mali-G610 MC4、カーネルのドライバは panthor |
| OpenGL ES | Mesa 25.0.7 の Panfrost、OpenGL ES 3.1 |
| Vulkan | ドライバなし（ローダーだけが入っている） |
| フォント | 1 つも入っていない |

## 2. ビルド

開発機（x86-64）でクロスビルドした。ボードにパッケージは入れていない。

1. ボードの `/usr/include`、`/usr/lib/aarch64-linux-gnu`、`/usr/lib/gcc/aarch64-linux-gnu`、`/usr/lib/linux` を写して sysroot にする。
   ボードにない libcurl の開発ファイルは、ボードで `apt-get download` したパッケージを sysroot に展開した。
   細かい手順は `cmake/toolchain-aarch64-linux-gnu.cmake` の先頭にある。
2. V8: `V8_SYSROOT=<sysroot> tools/build-v8.sh 15.2.124.45 mono-arm64-pc`
3. ランタイム:

```sh
cmake -S . -B build-arm64 -G Ninja \
    -DCMAKE_TOOLCHAIN_FILE=cmake/toolchain-aarch64-linux-gnu.cmake -DEWGL_SYSROOT=<sysroot> \
    -DEWGL_QT=OFF -DV8_VARIANT=-arm64-pc -DEWGL_RUST_TARGET=aarch64-unknown-linux-gnu
cmake --build build-arm64 --target ewgl-run-native
```

コンパイラは V8 のビルドに使う clang である。sysroot の中の GCC 14 の libstdc++ を使うので、できたバイナリはボードのライブラリだけで動く。
strip した `ewgl-run-native` は 46.7 MB だった。

## 3. 試験

`native.*` の試験のうち、HTTP サーバーの要らない 82 本をボードで実行した。76 本が通った。

| 試験 | 本数 | 通った数 |
| --- | --- | --- |
| ランタイム、ワーカー、ページの読み込み | 34 | 34 |
| WebGL 2 | 13 | 12 |
| WebGPU（wgpu の OpenGL ES 経由） | 10 | 10 |
| three.js（WebGLRenderer と WebGPURenderer） | 10 | 9 |
| Web Audio | 9 | 9 |
| Canvas 2D | 6 | 2 |

通らなかった 6 本は、どれも文字を描く試験である。ボードにフォントがないので、文字の幅が 0 になり、何も描かれない。
フォントを入れた状態では確かめていない。

## 4. フレームの時間

320 フレームのうち、はじめの 20 を除いた値である。画面のない描画先は、フレームを毎秒 60 回までに抑える。
消去だけのページは 16.8 ms だったので、それより長い値はページの処理の時間である。

| 内容 | 大きさ | 平均 | 95% 点 |
| --- | --- | --- | --- |
| three.js の場面、WebGLRenderer | 1280×720 | 19.4 ms | 20.3 ms |
| 同じ | 1920×1080 | 19.4 ms | 20.4 ms |
| 同じ場面、WebGPURenderer | 1280×720 | 113.9 ms | 169.5 ms |
| 同じ | 1920×1080 | 131.2 ms | 188.6 ms |
| <https://norio.github.io/tokyo-platform/>（WebGPU） | 1280×720 | 74.9 ms | 85.7 ms |

場面は、光の当たる結び目（7680 三角形）と箱 200 個と格子である。

- **WebGL は毎秒 51 フレームほどで、大きさを変えても同じだった。**
  画素の数ではなく、JavaScript と描画命令の側で決まっている。どこで決まるかは調べていない。
- **WebGPU は WebGL の 6 倍ほど遅い。**
  このボードでは wgpu が OpenGL ES で描き、できたフレームを CPU を通して写している（`docs/webgpu.md`）。
  `render()` の呼び出しだけで 67 ms かかっている。内訳は測っていない。
- **東京のページは読み込めて動くが、絵が欠ける。**
  「ready」まで 24.6 秒。駅名の看板、広告、木が描かれない。
  ページが使う WebGPU の機能が、OpenGL ES の上の互換モードにないためで、2 種類の検証エラーが 18 回ずつ出る（`docs/webgpu.md` の「What the OpenGL backend cannot do」）。
  このページを正しく描くには Vulkan のドライバが要る。

## 5. 確かめていないこと

- 画面に出すこと（KMS、Wayland）と、Slint や Flutter への組み込み。
- Vulkan のドライバ（Mesa の PanVK）を入れた場合。
- 音を鳴らすこと。
- HTTP サーバーを使う試験と、地図（Mapbox GL JS、MapLibre GL JS）。
