# NanoPC-T6（RK3588、Mali-G610）での動作

Qt なしのランナー `ewgl-run-native` をクロスビルドして、ボードの上で試験と計測を行った（2026-12-14）。
画面には何も出していない。
ランナーは、ウィンドウのない EGL の描画先に描く。

## 1. 環境

| 項目 | 内容 |
| --- | --- |
| ボード | FriendlyElec NanoPC-T6、RK3588（Cortex-A76 4 個と A55 4 個）、メモリ 8 GB |
| OS | Armbian 26.8.10（Debian 13 trixie）、カーネル 6.18.55、glibc 2.41 |
| GPU | Mali-G610 MC4、カーネルのドライバは panthor |
| OpenGL ES | Mesa 25.0.7 の Panfrost、OpenGL ES 3.1 |
| Vulkan | ドライバなし（ローダーだけが入っている）。5 節で、Mesa の PanVK をインストールせずに使った |
| フォント | 1 つも入っていない |

## 2. ビルド

開発機（x86-64）でクロスビルドした。
ボードにパッケージは入れていない。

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

コンパイラは V8 のビルドに使う clang である。
sysroot の中の GCC 14 の libstdc++ を使うので、できたバイナリはボードのライブラリだけで動く。
strip した `ewgl-run-native` は 46.7 MB だった。

## 3. 試験

`native.*` の試験のうち、HTTP サーバーの要らない 82 本をボードで実行した。
76 本が通った。

| 試験 | 本数 | 通った数 |
| --- | --- | --- |
| ランタイム、ワーカー、ページの読み込み | 34 | 34 |
| WebGL 2 | 13 | 12 |
| WebGPU（wgpu の OpenGL ES 経由） | 10 | 10 |
| three.js（WebGLRenderer と WebGPURenderer） | 10 | 9 |
| Web Audio | 9 | 9 |
| Canvas 2D | 6 | 2 |

通らなかった 6 本は、どれも文字を描く試験である。
ボードにフォントがないので、文字の幅が 0 になり、何も描かれない。
フォントを入れた状態では確かめていない。

## 4. フレームの時間

320 フレームのうち、はじめの 20 を除いた値である。
画面のない描画先は、フレームを毎秒 60 回（16.7 ms に 1 回）までに抑える。
だから 16.8 ms は「上限に届いている」という意味である。
`render()` は three.js が 1 フレームを描く呼び出しの時間である。

| 内容 | 大きさ | フレームの平均 | 95% 点 | `render()` |
| --- | --- | --- | --- | --- |
| 物体 200 個の場面、WebGLRenderer | 1280×720 | 16.8 ms | 16.9 ms | 2.4 ms |
| 同じ | 1920×1080 | 16.8 ms | 16.9 ms | 3.5 ms |
| 物体 200 個の場面、WebGPURenderer | 1280×720 | 16.8 ms | 16.8 ms | 10.2 ms |
| 同じ | 1920×1080 | 17.2 ms | 16.9 ms | 11.2 ms |
| 物体 1000 個の場面、WebGLRenderer | 1280×720 | 16.8 ms | 16.8 ms | 5.0 ms |
| 同じ | 1920×1080 | 16.8 ms | 16.8 ms | 4.8 ms |
| 物体 1000 個の場面、WebGPURenderer | 1280×720 | 28.6 ms | 30.5 ms | 29.3 ms |
| 同じ | 1920×1080 | 29.3 ms | 33.1 ms | 30.1 ms |
| <https://norio.github.io/tokyo-platform/>（WebGPU） | 1280×720 | 38.1 ms と 37.7 ms（2 回） | 41.4 ms と 45.9 ms | |

場面は、光の当たる結び目（7680 三角形）と箱 200 個または 1000 個と格子である。

- **WebGL は、物体 1000 個でも毎秒 60 フレームの上限に届く。**
  `render()` は 5 ms で、余裕がある。
- **WebGPU は、物体 200 個なら上限に届き、1000 個では毎秒 35 フレームほどになる。**
  このボードでは wgpu が OpenGL ES で描く（`docs/webgpu.md`）。
  `render()` は物体 1 個あたり約 29 µs で、WebGLRenderer の 6 倍ほどである。
  内訳は測っていない。
- **東京のページは読み込めて、毎秒 26 フレームほどで動くが、絵が欠ける。**
  「ready」まで 20.5 秒。
  駅名の看板、広告、木が描かれない。
  ページが使う WebGPU の機能が、OpenGL ES の上の互換モードにないためである（`docs/webgpu.md` の「What the OpenGL backend cannot do」）。
  Vulkan のドライバを使うと描かれる（5 節）。

## 5. Vulkan のドライバ（PanVK）を使う

ボードには Vulkan のローダーはあるが、ドライバがない。
Mesa の Vulkan ドライバ（PanVK）を、インストールせずに使った。

```sh
cd <作業用のディレクトリ>
apt-get download mesa-vulkan-drivers          # 落とすだけで、入れない（25.0.7-2+deb13u1）
dpkg-deb -x mesa-vulkan-drivers_*.deb .
sed 's#"library_path": *"[^"]*"#"library_path": "'"$PWD"'/usr/lib/aarch64-linux-gnu/libvulkan_panfrost.so"#' \
    usr/share/vulkan/icd.d/panfrost_icd.json > panfrost.json
export VK_DRIVER_FILES=$PWD/panfrost.json
```

これでランタイムは Vulkan で WebGPU を動かす（`EWGL_WEBGPU_BACKEND=vulkan` で固定して確かめた）。

| 内容 | 結果 |
| --- | --- |
| WebGPU の試験 15 本 | 15 本とも通った |
| フレームの渡し方 | Vulkan と OpenGL ES で共有する画像（dma-buf）。渡す時間は 0.39 ms |
| 物体 200 個の場面、WebGPURenderer、1280×720 | 16.8 ms（上限）。`render()` は 7.9 ms |
| 物体 1000 個の場面、同じ | 27.6 ms。`render()` は 21.0 ms |
| 東京のページ、1280×720 | 43.9 ms と 43.6 ms（2 回）。「ready」まで 34.2 秒。エラーなし |

- **東京のページが、看板、広告、木も含めて描かれる。**
  OpenGL ES 経由で欠けていたものが出る。
- 開発機（NVIDIA）の絵と比べると、床に落ちる影がない。
  ページが負荷に合わせて画質を下げたのか、ドライバの違いなのかは調べていない。
- 看板の文字は出ない。
  ボードにフォントがないためである（3 節）。
- フレームは OpenGL ES 経由（38 ms）より遅い。
  ただし、OpenGL ES 経由は描く内容が欠けているので、同じ仕事の比較ではない。

## 6. 確かめていないこと

- 画面に出すこと（KMS、Wayland）と、Slint や Flutter への組み込み。
- Vulkan のドライバをパッケージとして入れた場合（5 節は作業用のディレクトリに展開して使った）。
- 音を鳴らすこと。
- HTTP サーバーを使う試験と、地図（Mapbox GL JS、MapLibre GL JS）。
