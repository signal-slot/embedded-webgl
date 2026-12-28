# Zephyr での動作

ランタイムは Zephyr の上でも動く。
V8 は JIT（実行時に機械語を作るコンパイラ）付きでビルドし、スレッドやメモリは Zephyr の POSIX API から得る。
描画には **YakoGL** を使う。
YakoGL は、OS の GPU ドライバなしで GPU を直接動かす OpenGL ES と EGL の実装である（公開リポジトリ signal-slot/yakogl）。

実機で動かしたボードは、Toradex Verdin AM62P、Raspberry Pi 4、reTerminal、Armadillo-X2 である（7 節）。

## 1. アプリケーション

`zephyr/` の下に、段階ごとのアプリケーションがある。

| ディレクトリ | 内容 | GPU | 確かめた範囲 |
| --- | --- | --- | --- |
| `v8-hello` | V8 だけを動かす | 使わない | QEMU で最後まで動く |
| `three-hello` | 無改造の three.js が、何も描かない WebGL の代用品に 201 個のメッシュを描く | 使わない | QEMU で試験が通る |
| `slint-three` | Slint の画面の一部に three.js か Mapbox GL JS のページを埋め込む。製品の使い方に当たる形 | 使う | 7 節の 4 つのボード |
| `three-gl` | three.js の場面だけを画面いっぱいに出す。Slint も Qt も使わない | 使う | Verdin AM62P、Raspberry Pi 4、Armadillo-X2 |
| `map-hello`、`map-quick` | Mapbox GL JS を Qt で動かすアプリケーション | `map-quick` が使う | このリポジトリではビルドしていない |

### Canvas 2D と画像

`slint-three` では、ページとワーカーが Canvas 2D（`OffscreenCanvas` と `<canvas>` の `getContext('2d')`）、`createImageBitmap`、`<img>` を使える。
Linux と同じ Rust のクレート（`runtime/platform/native/graphics`）を、std なしで（機能 `embedded`）ビルドして使う。
プログラムは Rust の静的ライブラリを一つしか持てないので、このクレートは `slint-three` の Rust のライブラリ（`zephyr/slint-three/rust`）に入る。
C++ の側（`runtime/platform/native/nativegraphics.cpp`）は、`zephyr/runtime.cmake` の `ewgl_zephyr_graphics()` が加える。
ほかのアプリケーションには入っていない。

std なしのビルドは、Linux のビルドと次の点が違う。

- **フォント**：ファイルシステムがないので、フォントのファイルはイメージに入れる。
  `-DEWGL_ZEPHYR_FONTS=<ファイル>;<ファイル>` で渡し、プログラムが起動時に `ewgfx_fonts_add()` でクレートに渡す。
  どのフォントを使うかは、fontconfig の代わりに、ファミリーの名前と一般名（`sans-serif` なら Noto Sans、DejaVu Sans など）で決める。
  渡さなければ、文字は何も描かれない（CMake が警告を出す）。
- **画像の形式**：PNG と JPEG だけを読む（zune-png と zune-jpeg）。
  GIF と WebP は読めず、WebP では書き出せない。
  JPEG の EXIF の向きは、Linux と同じく反映する。
- **色の空間**：画像の ICC プロファイルは使わない。
  色はファイルの値のまま読む。
- **ロック**：スピンロックではなく、プログラムの `std::mutex` を使う（`ewgfx_platform_mutex_*`）。
  優先度の高いスレッドが回り続けると、同じ CPU にいるロックの持ち主が動けなくなるからである。

二つのビルドの読み方が同じであることは、両方の機能を有効にした `cargo test --all-features` が、同じ PNG と JPEG の結果を比べて確かめる。

Mapbox GL JS は、地図の記号の画像と、漢字のラベル（`localIdeographFontFamily`）に Canvas 2D を使う。
Canvas 2D がないと、Mapbox の Streets はワーカーでエラーを出し、ほとんど描かない。
日本語の文字には、Noto Sans CJK のような CJK のフォントが要る。
Noto Sans CJK の Regular（約 20 MB）は、そのまま RAM の上のイメージに載る。

## 2. ビルドに要るもの

| もの | 内容 |
| --- | --- |
| Zephyr | YakoGL の `west.yml` が指定するコミット（af17c0c8、4.4.99）。QEMU だけなら v4.4.1 でも動いた |
| ツールチェーン | Zephyr SDK 1.0.1 の aarch64 用 GCC 14.3 を、C11 スレッド付きで作り直したもの。SDK のままの libstdc++ には `std::thread` がない |
| Python | Zephyr の要求するパッケージが入ったもの。`WEST_PYTHON` で指定する |
| V8 のチェックアウト | `tools/build-v8.sh` が作る `third_party/v8-build/v8` |
| YakoGL | `slint-three` と `three-gl` が使う。`driver/` にボードの定義がある |
| no_std 版の Slint | `slint-three` だけが使う。YakoGL の `examples/nostd/README.md` の手順で、公開版にパッチを当てて作る |

環境変数は次のとおり。

```sh
export ZEPHYR_BASE=<Zephyr のソース>
export ZEPHYR_SDK_INSTALL_DIR=<スレッド付きツールチェーンの SDK>
export ZEPHYR_TOOLCHAIN_VARIANT=zephyr
export WEST_PYTHON=<Python>
```

## 3. V8 のビルド

```sh
tools/build-v8-zephyr.sh
V8_ZEPHYR_POINTER_COMPRESSION=1 tools/build-v8-zephyr.sh
```

このスクリプトは、`zephyr/v8-hello` を構成して Zephyr のコンパイルフラグを読み取り、同じフラグで V8 を静的ライブラリ `out/zephyr-arm64/obj/libv8_monolith.a` にする。
2 行目は、ポインター圧縮ありの V8 を `out/zephyr-arm64-pc` に作る。
実機の `slint-three` と `three-gl` は圧縮ありを使うので、両方を実行しておく。
出力先は `V8_ZEPHYR_OUT` で変えられる。

V8 と、それをリンクするアプリケーションは、同じ C ライブラリ、同じ ABI を見なければならない。
そのため、Zephyr のツリーを替えたら V8 も作り直す。
ボードを替えただけなら作り直さない（下の「一つの V8 を全部のボードで使う」）。

V8 の主な設定は、JIT あり（Sparkplug、Maglev、TurboFan）、WebAssembly なし、国際化（ICU）なしである。

V8 と abseil への変更は `zephyr/v8/patches/` にパッチとして置いてあり、`tools/v8-patches.sh` が当てる。
当たっているパッチは飛ばすので、何度実行してもよい。
このスクリプトは `tools/build-v8.sh` からも呼ばれる。
Zephyr 用のパッチは Zephyr のツールチェーンでしか効かないが、0014 から 0019 はホストの V8 にも効く。

| パッチ | 内容 |
| --- | --- |
| `0001-gcc-has-warning.patch`、`0002-gcc-arm64-simd.patch` | V8 を GCC でコンパイルするための修正 |
| `0003-zephyr-platform.patch` | Zephyr 用のプラットフォーム層。ページは `aligned_alloc` で取り、スレッドは pthread を使う |
| `0004-zephyr-libc-gaps.patch` | picolibc と Zephyr に欠けている関数の代わり。picolibc の `malloc_usable_size` は値が合わず、ヒープを壊した |
| `0005-zephyr-no-sampling.patch` | シグナルを使うプロファイラを外す |
| `0006-zephyr-small-dispatch-table.patch` | JS ディスパッチ表の予約を 256 MB から 4 MB にする（下の「予約はメモリになる」） |
| `0007-zephyr-application.patch` | カーネルの設定で決まる値を、V8 が自分で読まず、アプリケーションに尋ねる（下の「一つの V8 を全部のボードで使う」） |
| `0008-zephyr-code-memory.patch` | 機械語を置くメモリを、アプリケーションに実行可能にしてもらう（下の「JIT の機械語を置くメモリ」） |
| `0009-zephyr-application-memory.patch` | V8 のブロック（ヒープのページ、コード領域）のメモリを、アプリケーションから受け取る（下の「V8 のページの置き場」） |
| `0010-zephyr-code-area.patch` | コード領域を、アプリケーションのコード用の区画から受け取る（下の「JIT の機械語を置くメモリ」） |
| `0011-arm64-deoptimizer-aligned-sp.patch` | 脱最適化で出力フレームを積む間も、スタックポインタを 16 バイト境界に保つ（下の「割り込みと V8 のスタック」） |
| `0012-zephyr-pointer-compression-cage.patch` | ポインター圧縮のケージの位置をアプリケーションから受け取り、圧縮に伴う予約を小さくする（下の「ポインター圧縮」） |
| `0013-zephyr-reserve-addresses.patch` | V8 が予約だけするブロック（ポインターの表）を、アドレスだけにして、使う部分にだけアプリケーションが実メモリを置く（下の「ポインター圧縮」） |
| `0014-maglev-destroy-before-compile.patch` | Maglev のバックグラウンドのタスクが、コンパイルより先に用済みのジョブを破棄する。`--maglev-destroy-on-background` を有効にしたときだけ働く（ランタイムの既定では無効。下の「V8 のフラグとコンパイラのパッチ」） |
| `0015-maglev-division-by-negative-constant.patch` | 負の定数での割り算で、Maglev が毎回最適化を取り消していたのを直す（上流の main にある修正の取り込み） |
| `0016-maglev-install-task.patch` | コンパイルが済んだ Maglev のジョブを、エンジンのスレッドへのタスクで取り付ける |
| `0017-heap-reducing-gc-retains-maps.patch` | 「メモリを減らす」ごみ集めでも、最適化済みのコードが埋め込んだマップ（クラスの型の情報）を数回のごみ集めのあいだ残す。段階的に進むごみ集め（中程度のメモリの通知、V8 自身の memory reducer）に効く。一度に行うごみ集め（危機的な通知）には効かない |
| `0018-for-in-keyed-load-no-deopt-loop.patch` | `for-in` の中のキーによる読み出しが、最適化と取り消しを繰り返さない（Maglev と TurboFan）。Mapbox GL JS の `serialize()` に当たる |
| `0019-turbofan-install-task.patch` | 0016 と同じことを TurboFan のジョブにする |
| `abseil-cpp/0001-zephyr.patch` | スレッドの識別を `thread_local` で行う。Zephyr の `pthread_setspecific` は main スレッドで失敗し、最初の GC が止まった |
| `abseil-cpp/0002-zephyr-raw-log.patch` | 致命的エラーのメッセージをコンソールに出す。これがないと `abort()` だけが見える |

### JIT の機械語を置くメモリ

Zephyr の arm64 は、読み書きできる普通のメモリを、カーネルの権限では実行できない（ページ表の PXN ビット）。
V8 の JIT は、作った機械語を置く領域（コード領域）を、実行できるようにしてもらう必要がある。

コード領域は、アプリケーションの**コード用の区画**（`CONFIG_EWGL_V8_CODE_AREA_MB`、既定 32 MB）から取る。
パッチ 0010 は、V8 がコード領域として予約するブロックを、`v8_zephyr_allocate_code()` に頼む（V8 はこの予約を `kNoAccessWillJitLater` で求める。他の OS では `kNoAccess` に読み替えるが、Zephyr では区別のために残す）。
区画は 2 MB 単位で、2 MB の倍数の位置にある。
そのため、コード領域を写すページ表の項目は、ほかのメモリを写さない。

区画のページ表の項目は、イメージの起動時に一度だけ作る（`zephyr/v8/application.c` の `code_area_map()`）。
これは POST_KERNEL の初期化で動き、カーネルがほかの CPU を起こす前（`z_smp_init()` は APPLICATION の後）に終わる。
パッチ 0008 は、V8 がコード用の権限を求めたとき `v8_zephyr_set_code_memory()` を呼ぶ。
この関数は、有効なままの項目の PXN を外し（解放のときは戻し）、TLB を消すだけである。
有効な項目の権限だけを変えることは、ほかの CPU がその写像を使っている間でも、Arm のアーキテクチャで許されている。
実行時に `k_mem_update_flags()` を呼ぶ方法は使わない。
この関数は範囲の写像をいったん外してから付け直し、範囲の両端にかかる 2 MB の項目を、break-before-make の手順なしにページ表へ分けるので、ほかのスレッドが使う隣のメモリの写像も乱れうる。
`CONFIG_USERSPACE` のイメージでは断り、V8 は JIT なしで動く。

区画が一杯だと、isolate はコード領域を取れず、起動できない。
コード領域の大きさは、エンジンの設定 `codeBytes` で決める。
Zephyr では既定で 8 MB である（Linux の V8 の既定は 128 MB 以上の予約で、下の「予約はメモリになる」の理由で使えない）。
ポインター圧縮なしでは isolate（ウィンドウと、ワーカーごと）に 8 MB ずつ要るので、既定の 32 MB は四つ分である。
ポインター圧縮ありでは、すべての isolate が区画の全体を一つのコード領域として共有する（下の「ポインター圧縮」）。

区画は小さくしすぎない。
Armadillo-X2 の Streets では、使用の最大が 60 秒で 9〜10.5 MB、240 秒で 11.3 MB で、実行のあいだ伸び続けた。
領域が一杯になると、V8 の JIT は止まらずにその関数の最適化をやめる（`Factory::CodeBuilder::TryBuild()`）ので、遅くなったことに気づけない。

QEMU の `v8-hello` で、JIT なしと比べた（2026-12-16、開発機の上のエミュレーション）。
どの試験も、両方で同じ結果になった。

| 試験 | JIT なし | JIT あり |
| --- | --- | --- |
| `fib(30)` | 1010 ms | 390 ms |
| 行列の計算（最適化の取り消しを含む） | 9000 ms | 530 ms |
| 型付き配列 | 730 ms | 90 ms |
| GC | 1640 ms | 670 ms |

### 割り込みと V8 のスタック

Zephyr の arm64 では、スレッドはカーネルの権限（EL1）で動き、割り込みや例外はそのスレッドのスタックにレジスタを退避する。
Linux では、JavaScript はユーザーの権限（EL0）で動き、割り込みはカーネルのスタックを使うので、V8 のスタックには触れない。
この違いのため、V8 のスタックポインタ（sp）は Zephyr では常に 16 バイト境界にある必要がある。
Zephyr はスタックの境界検査（SCTLR_EL1.SA）を有効にしているので、境界にない sp への退避は失敗する。

V8 の arm64 の脱最適化の入口（`DeoptimizationEntry`）は、sp を呼び出し元のフレームの上端に移してから、出力フレームを一つずつ積む。
上端もフレームの大きさも 16 バイトの倍数とは限らないので、最後のフレームを積むまで、sp は 8 バイト境界にしかないことが多い。
そこに割り込みが来るか、フレームを写す浮動小数点の命令が遅延 FPU 切り替えのトラップを起こすと、退避の書き込みが境界検査で失敗する。
その失敗の例外も同じ sp に退避しようとして失敗するので、CPU は例外の入口から出られず、割り込みも禁止されたままになる。
ほかの CPU は、その CPU の FPU のレジスタを待つか、そのスレッドの終了を待って止まる。
Verdin AM62P で Mapbox GL JS の Streets を表示すると、地図のワーカーが脱最適化したときに、こうして止まった。

パッチ 0011 は、出力フレームの大きさの合計を先に求め、sp をすべての出力フレームの下へ一度だけ動かし、各フレームをその位置に写す。
V8 の arm64 で sp が境界から外れうるのは、この入口だけだった（ほかのコードは `AssertSpAligned` で境界を確かめている）。

### 予約はメモリになる

Linux の V8 は、広いアドレス空間を予約しておき、使うページだけに実メモリを割り当てる。
Zephyr への移植では、ページを malloc の領域から取るので、予約した大きさがそのまま実メモリになる。
ポインター圧縮ありの構成では、予約だけのブロックは使う部分にだけ実メモリが付く（下の「ポインター圧縮」）。

この違いが効くのが、**JS ディスパッチ表**（関数ごとに、呼び出すコードの場所を持つ表）である。
V8 は isolate（JavaScript の実行環境）ごとに 256 MB を予約し、64 kB ずつ使っていく。
Zephyr では、何も実行しないうちに 256 MB が消える。
実際に使う量は、three.js の場面で 192 kB、Mapbox GL JS の地図で 256 kB だった（Linux で測った値）。

パッチ 0006 は、Zephyr 向けのビルドで表を 4 MB（262144 項目）にする。
`three-hello` の malloc の使用量は、281 MB から 29 MB に減った。
表が一杯になると、V8 はメモリ不足のメッセージを出してプロセスを終える。

### V8 のページの置き場

V8 のヒープのページは 256 kB で、256 kB の倍数の位置に置く。
Zephyr の malloc は、位置を揃える要求に対して、大きさと揃えの和（512 kB）の空きを探し、前後の余りを返す。
malloc の領域をプログラムの小さなブロックと分け合うと、空きは 512 kB より小さな切れ端に分かれていく。
置き場のない構成では、malloc に 35 MB の空きがあるのに、256 kB の揃えた要求が失敗して V8 が止まった（`young object promotion failed`）。

パッチ 0009 は、V8 のブロックのメモリをアプリケーションの関数 `v8_zephyr_allocate()` に求める。
`zephyr/v8/application.c` は、Kconfig の `CONFIG_EWGL_V8_PAGE_POOL_MB`（`zephyr/Kconfig.v8`）が 0 でなければ、その大きさの専用の領域（ページの置き場）を 256 kB の単位で管理する。
ポインター圧縮なしでは、256 kB 以上のブロックをそこから取り、小さなブロックと、置き場が一杯のときは malloc から取る。
ポインター圧縮ありでは、V8 のブロックをすべて置き場から取り、一杯のときは失敗を返す（下の「ポインター圧縮」）。
V8 に伝えるメモリの大きさ（`v8_zephyr_memory_bytes()`）は、置き場と malloc の領域の和になる。
`slint-three` と `three-gl` は、終わりに置き場の使用量と、malloc に回ったブロックの数を出す。

ボードごとの大きさは、アプリケーションの `boards/*.conf` にある。

| ボード、アプリケーション | 置き場 | コード用の区画 | malloc の領域 |
| --- | --- | --- | --- |
| Verdin AM62P、`slint-three` と `three-gl` | 104 MB | 24 MB | 64 MB |
| Raspberry Pi 4、`slint-three` | 88 MB | 24 MB | 72 MB |
| Raspberry Pi 4、`three-gl` | 56 MB | 8 MB | 32 MB |
| Armadillo-X2、`slint-three` | 72 MB | 24 MB | 83 MB |
| Armadillo-X2、`three-gl` | 56 MB | 8 MB | 32 MB |

値の理由は、各ファイルのコメントと 7 節にある。

ページとワーカーは、それぞれ自分の V8 のヒープを持つ。
V8 は各ヒープの上限を、そのヒープだけがメモリを使うものとして決めるので、どのヒープも、置き場が一杯になってもごみを集めない。
そこで置き場は、次のときにハンドラを呼ぶ（`v8_page_pool_set_pressure_handler()`）。

- 使用量が 4 分の 3 を超えたとき。
- そのあと使用量が 16 分の 1 増えるたび（最後に呼んだときか、そのあとの最小の使用量から数える）。
- 一杯でブロックを取れなかったとき（100 ms に 1 回まで）。

ハンドラは `ewgl::Engine::memoryPressure()` で、呼ばれた回数を数えるだけである。
呼ぶのは V8 のメモリ確保の中で、別のスレッドのこともあり、そこではごみ集めを始められない。
各エンジンは自分のスレッドでタスクを終えるたびに（`runMicrotasks()`）回数を見て、増えていれば `MemoryPressureNotification` でごみを集める。

通知には 2 つの水準がある。
置き場の使用量が 8 分の 7 までは中程度（`kModerate`）で、V8 はごみ集めをタスクの合間に少しずつ進める。
8 分の 7 を超えたときと、置き場が一杯のときは危機的（`kCritical`）で、V8 は次のタスクの前にごみ集めを一度に行う。
すべてを危機的にしないのは、危機的な通知のごみ集めが、最適化済みのコードが埋め込んだマップを残さないからである。
その時点で生きたオブジェクトのないクラスのコードがすべて捨てられ、あとでコンパイルし直される。
Armadillo-X2 の Streets（60 秒、4 回ずつ、2026-12-23）では、2 つの水準にすると、Maglev のコンパイルの時間が 24.3〜27.0 秒から 15.4〜17.0 秒に、ヒープ全体のごみ集めで止まった時間が 3.1〜3.7 秒から 1.3〜1.6 秒に減った。
置き場の最大は約 2 MB 上がる。
中程度の通知はマーキングを始めるだけで、ページと ArrayBuffer が戻るのはマーキングと掃除が終わってからだからである。

V8 の `--managed-zone-memory`（コンパイラの作業用メモリ Zone を置き場から取る）は使えない。
Zone の区画は 8〜32 KB で、このフラグは区画ごとに 512 KB へ切り上げるので、同じ Zone が 16 倍以上の場所を取る。

### 一つの V8 を全部のボードで使う

V8 のライブラリは QEMU 向けのフラグで一度だけビルドし、実機のイメージにもそのままリンクする。
このとき、V8 のオブジェクトが Zephyr のカーネルの設定を見ていると、別のボードの設定で動くことになる。
たとえば `struct k_thread` の中のスタック情報の位置は、SMP ありの設定では 312 バイト目、SMP なしでは 304 バイト目である。
SMP ありでビルドした V8 が SMP なしのイメージでこの構造体を読むと、スタックの大きさをスタックの先頭と取り違え、最初の GC が `Check failed: segment.start >= segment.top` で止まる。

パッチ 0007 は、V8 から `<zephyr/kernel.h>` を外す。
スタックの範囲、スレッドの名前、CPU の数、ヒープの大きさは、アプリケーションが定義する 4 つの関数で答える。
その定義が `zephyr/v8/application.c` で、イメージ自身の設定でコンパイルされる。
`zephyr/runtime.cmake` を使うアプリケーションには自動で入る。

### ポインター圧縮

**ポインター圧縮**は、V8 のヒープの中のポインターを、4 GB のアドレスの範囲（ケージ）の先頭からの 32 ビットの差で持つ方式である。
ヒープが小さくなり、読み書きするメモリが減る。
Verdin AM62P の Streets では、ページの 1 フレームのスクリプトが 19.7〜20.2 ms から 15.6〜16.7 ms になった（2026-12-18、交互に 3 回ずつ）。
置き場の使用は数 MB 増える。
256 kB より小さなブロックも置き場の 1 単位（256 kB）を使うからである。

アプリケーションは、Kconfig の `CONFIG_EWGL_V8_POINTER_COMPRESSION=y`（`zephyr/Kconfig.v8`）で、圧縮ありの V8 をリンクする（`zephyr/v8/out.cmake`）。
`slint-three` と `three-gl` は、実機のボードの設定でこれを有効にしている。
圧縮なしで作るときは、`-DCONFIG_EWGL_V8_POINTER_COMPRESSION=n` を渡す。
QEMU のアプリケーションと `map-quick` は圧縮なしのままである（圧縮ありでは試していない）。
`-DV8_ZEPHYR_OUT=` で V8 を直接指定することもできる。
その V8 が設定と違う方式なら、`application.c` がビルドを止める（V8 の `v8-gn.h` の `V8_COMPRESS_POINTERS` を見る）。

V8 はケージを、4 GB の倍数の位置に予約する。
Zephyr にはアドレスだけの予約がなく、RAM も 4 GB の倍数の位置にあるとは限らない（AM62P の RAM は 2 GB から始まる）。
そこでパッチ 0012 では、ケージの位置をアプリケーションが決める（`v8_zephyr_cage_base()`）。
`application.c` は、起動時（ほかの CPU が動き出す前）に、ページの置き場を仮想アドレス 4 GB の位置にもう一度対応付け、ブロックをその位置で渡す。
そのため、ページの置き場が要り、置き場の MB 数は 2 の倍数で、仮想アドレスは 32 ビットより広くする（`CONFIG_ARM64_VA_BITS`）。
V8 のブロックは、大きさによらず、すべて置き場から取る。
malloc のメモリはケージの外にあり、V8 が指せないからである。
置き場が一杯のときは、malloc に回さずに失敗を返す。

V8 は、圧縮に伴って次のものも予約する。
Zephyr では予約がそのまま実メモリになるので、小さくした。

| 予約 | V8 の既定 | Zephyr |
| --- | --- | --- |
| 読み出し専用のヒープ（ケージの先頭） | 16 MB | 2 MB（`v8_contiguous_compressed_ro_space_size_mb`） |
| 外部ポインターの表 | 512 MB | 2 MB（`V8_SMALL_POINTER_TABLES`） |
| C++ ヒープのポインターの表 | 512 MB | 2 MB（同上） |

サンドボックスなしでは、オブジェクトは外部ポインターを自分で持つので、外部ポインターの表はほとんど使わない。
C++ ヒープのポインターの表を使うのは、C++ のヒープ（cppgc）のオブジェクトを包むオブジェクトだけで、このランタイムは cppgc を使わない。

小さくした後も、表は isolate ごとに 10 MB ある（JavaScript の呼び出し先の表が 4 MB、ポインターの表が 2 MB ずつ 3 つ）。
V8 は表の全体のアドレスを予約し、使う分だけ 64 kB ずつ実メモリを求める。
パッチ 0013 で、V8 が場所もアクセスも指定せずに求めるブロックは、アドレスだけになる（`v8_zephyr_reserve()`）。
`application.c` は、ケージの上（仮想アドレス 8 GB から）にその範囲を取る。
V8 が一部を使い始めると（`v8_zephyr_commit()`）、置き場の 256 kB の単位をそこに対応付け、使い終わると（`v8_zephyr_decommit()`）置き場に返す。
対応付けは Zephyr の `arch_mem_map()` と `arch_mem_unmap()` で行う。
どちらもページテーブルのロックを取り、全部の CPU に古い対応を捨てさせる。
ポインター圧縮なしの構成では `v8_zephyr_reserve()` が NULL を返し、ブロックは全体が実メモリになる。
Mapbox GL JS の地図（`src/map.js`）の置き場の最大は、このパッチで Armadillo-X2 が 63 MB から 46 MB に、Raspberry Pi 4 が 62 MB から 45 MB になった（どちらも 72 MB の置き場、1 回ずつ）。

圧縮ありでは、同じプロセスの isolate（ページとワーカー）が、機械語の範囲（code range）を 1 つ共有する。
大きさは、最初の isolate が求めた大きさになる（V8 の `Heap::SetUp`）。
そのため、圧縮ありのときは、エンジンは機械語の区画の全体（`CONFIG_EWGL_V8_CODE_AREA_MB`）を求める（`v8_code_area_bytes()`）。
isolate ごとの 8 MB を求めると、ページとワーカーの機械語が全部で 8 MB に詰め込まれ、ページの V8 が、ほとんど何も回収できない完全なごみ集めを繰り返す。

### V8 のフラグとコンパイラのパッチ

ランタイムは、V8 の既定値に次のフラグを足す（`runtime/engine/v8/engine_v8.cpp`）。
Linux でも同じである。

- **`--max-valid-polymorphic-map-count=16`**：V8 は、1 か所のプロパティの読み出しが 5 種類以上のオブジェクトを見ると、型ごとの検査をやめて、全体で 1 つの表を引く。
  Mapbox GL JS の uniform は 10 種類ほどのクラスなので、こうした場所が多い。
  追う種類を 16 まで広げると、Verdin AM62P の Streets で、ページの 1 フレームのスクリプトが 21.2、21.6 ms から 19.9、20.4 ms になった（2026-12-18）。
- **`--no-maglev-destroy-on-background`**：V8 は、コードを取り付け終えた Maglev（中間の最適化コンパイラ）のジョブを、バックグラウンドのスレッドに渡して破棄する。
  ジョブは Zone にグラフ全体を持つ。
  そのスレッドは、コンパイル待ちの関数がある間は破棄をしない。
  地図を読み込む間はコンパイル待ちが途切れないので、用済みのジョブが溜まる。
  Armadillo-X2 の Streets では、120〜170 個のジョブが malloc の 24〜39 MB を持ち、15 回のうち 2 回がメモリ不足で止まった。
  このフラグで、ジョブはコードを取り付けたスレッドでその場で破棄される。
  生成される機械語は変わらない。
  同じ Streets で、malloc の最大は 33〜39 MB、Zone の最大は 7〜10 MB になり、ページのフレームの数は変わらなかった（6 回）。

コンパイラのパッチの理由は次のとおりである。

- **0015**：Maglev は、定数での割り算 `x / c` を、マジックナンバーの掛け算と符号ビットの加算に置き換える。
  足す符号ビットを、`c` が負のときも割られる数から取っていたので、結果が 1 ずれ、直後の検算で最適化を取り消していた。
  インタープリターの記録は変わらないので、Maglev は同じコードをまた作り、取り消しとコンパイルを繰り返す。
  Mapbox GL JS の `Pbf.readSVarint`（`(e + 1) / -2`）がこれに当たり、ベクタータイルの座標を 1 つ読むたびに通る。
- **0016、0019**：V8 がコンパイル済みのジョブを取り付けるのは、エンジンのスレッドがスタックの検査を通るとき、つまり JavaScript を実行している間だけである。
  ワーカーがメッセージを処理し終えて次を待っている間は、検査に来ない。
  その間に終わったジョブは、グラフ全体を持つ Zone ごと、次のメッセージまで残る。
  CPU が 1 つの Raspberry Pi 4 の Streets では、ワーカー 1 つのエンジンが取り付け待ちのジョブを 97 個、19.7 MB 分持ち、V8 は読み込みの途中でメモリ不足で止まった。
  パッチでは、コンパイルのスレッドが、ジョブを取り付け待ちの列に入れたときに、エンジンの前面のタスクの列へ取り付けのタスクを 1 つ送る。
- **0014**：`--no-maglev-destroy-on-background` の代わりになるかを見るためのものである。
  コンパイルのスレッドがどちらも長いコンパイルの途中だと、その間に用済みになったジョブは待つ。
  基板では測っていないので、ランタイムの既定はフラグのままである。

## 4. QEMU での実行

```sh
cmake -GNinja -B build-zephyr/three-hello -S zephyr/three-hello \
    -DBOARD=qemu_cortex_a53/qemu_cortex_a53/smp -DPython3_EXECUTABLE=$WEST_PYTHON
ninja -C build-zephyr/three-hello run
```

`three-hello` の出力の例（2026-12-15、JIT なしの V8）:

```
three-hello: host (730 ms: engine 130, Web APIs 600), malloc 11 MB
three-hello: three.module.js imported (730 ms), malloc 21 MB
three-hello: three.js r187: first render() 1450 ms, then median 190.0 ms, slowest 210.0 ms
three-hello: ok - three.js renders a lit scene of 201 meshes on the WebGL stand-in
three-hello: 1/1 passed
three-hello: malloc 29 MB in use, at most 29 MB
```

時間は、負荷の高い開発機の上のエミュレーションの値であり、実機の速さを示さない。
JIT 付きの V8 では、2 回目以降の `render()` が 190 ms から 30 ms になり、malloc の最大は 29 MB から 50 MB になった（2026-12-16）。

## 5. 画面いっぱいに出す経路（`three-gl`）

`three-gl` は、ページの絵を EGL のウィンドウへ直接出す。
ランタイムの側の部品は `EglWindowSurface`（`runtime/platform/native/eglwindowsurface.h`）である。
ページの OpenGL ES 呼び出しはページのスレッドからドライバへ直接届き、GL 用のスレッドはない。
YakoGL が、プロセスのすべての GL 呼び出しを 1 つのスレッドで受ける作りだからである。

ウィンドウ、画面への表示、ウォッチドッグは、YakoGL のボード層（`yakogl_board.h`）に任せる。
ボードは `-DBOARD` だけで選ぶ。

```sh
cmake -GNinja -B build-zephyr/three-gl -S zephyr/three-gl -DBOARD=verdin_am62p/am62p54/a53 \
    -DPython3_EXECUTABLE=$WEST_PYTHON "-DZEPHYR_MODULES=<hal_ti>;<fatfs>;<yakogl>/driver;<yakogl>"
ninja -C build-zephyr/three-gl
```

YakoGL の `west.yml` から作った west のワークスペースの中では、`-DZEPHYR_MODULES` は要らない。
開発中の起動には、YakoGL の `tools/board.sh <ボード> run` を使う。
AM62P と Armadillo-X2 では、ボードの Linux から kexec で Zephyr に移るので、ボードの Linux は止まる。
Raspberry Pi 4 と reTerminal では tryboot で起動する。

GPU と JavaScript が並列に動くように、次の 2 つをしている。

- **ページが窓に直接描く**：キャンバスと窓の大きさが同じで、窓が深度 24 ビットとステンシル 8 ビットを持ち、アルファの有無がページの指定と合うときは、窓をそのまま WebGL の描画先にする（`Surface::drawsIntoWindow()`）。
  条件が合わなければ、中間のテクスチャに描き、別のコンテキストで窓に描き写す。
- **窓を 3 枚にする**：1 枚を表示し、1 枚を GPU が描き、その間に JavaScript が次の 1 枚を用意する。
  スワップは 1 つ前のフレームだけを待ち、そのフレームを表示する（`EglWindowSurface::Target::pipelined`、`CONFIG_THREE_GL_WINDOW_BUFFERS=3`）。

表示されるフレームは、重ねた分だけ 1 フレーム遅れる。
表示の切り替えは画面の更新を待たないので、更新の途中の窓に次のフレームを描き始めることがありうる。
AM62P のパネルの写真では、絵の乱れは見えなかった。

### Linux での確認

同じ `EglWindowSurface` は Linux でも試験している。
`ewgl-run-native --gl-window 幅x高さ` が、2 枚の pbuffer をウィンドウの代わりにして、この経路でページを動かす。
WebGL の試験と three.js の場面がこの経路でも通り（`native.window.*`）、three.js の場面は通常の経路と同じ画素になる。

### YakoGL をホストで動かす確認

YakoGL は、GL の本体とシェーダコンパイラをホスト用にもビルドできる（`YAKOGL_OSAL=linux`）。
GPU のメモリは malloc で取り、何も描かないが、呼び出しの検査とシェーダのコンパイルは実機と同じコードが行う。
これを `ewgl-run-native` にリンクしたものが `ewgl-run-yakogl` である。

```sh
cmake -S <yakogl> -B <dir> -DYAKOGL_OSAL=linux -DYAKOGL_GPU=powervr -DYAKOGL_SHADERC=online \
    -DYAKOGL_REPORT_ES2=OFF -DYAKOGL_CARGO_PROFILE=release
cmake --build <dir> --target yakogl_archive
cmake -B build -DEWGL_YAKOGL_HOST_LIB=<dir>/libyakogl.a && ninja -C build ewgl-run-yakogl
build/ewgl-run-yakogl --audio null --wait --timeout 20000 --gl-window 1024x600 \
    --import THREE=third_party/three/npm/build/three.module.js zephyr/three-gl/src/scene.js
```

`zephyr/three-gl/src/scene.js` は、3 つのプログラム（MeshStandardMaterial、MeshLambertMaterial、LineBasicMaterial）がすべてリンクでき、GL エラーは 0 である。

## 6. Slint の画面に埋め込む経路（`slint-three`）

`slint-three` は、小さな計器盤の画面を Slint で描き、その中の `WebGLView` にページを出す。
`WebGLView` は Linux 版と同じ部品（`bindings/rust/slint/webgl.slint`）である。

```sh
cmake -GNinja -B build-zephyr/slint-three -S zephyr/slint-three -DBOARD=verdin_am62p/am62p54/a53 \
    -DZEPHYR_MODULES="$YK_MODULES" -DPython3_EXECUTABLE=$WEST_PYTHON \
    -DSLINT_NOSTD_DIR=<no_std 版の Slint> -DNOSTD_PATCH_DIR=<no_std 版の femtovg と glow があるディレクトリ>
ninja -C build-zephyr/slint-three
```

![Verdin AM62P のパネルに出た Slint の画面と、その中の three.js](images/zephyr-am62p-slint-three.jpg)

### スレッドとフレーム

ページの JavaScript は main スレッドで動き、OpenGL ES の呼び出しは命令の列に書き込んで GL のスレッドに渡す（[glthread.md](glthread.md)）。
YakoGL は OpenGL ES と EGL の呼び出しを 1 つのスレッドに限るので、画面、Slint のコンテキスト、Slint の描画も GL のスレッドで行う。
GL のスレッドは、ページの呼び出しの合間に、画面の速さ（毎秒 60 回）で Slint の画面を描く。
そのため、Slint の計器は、ページの重さによらず毎秒 60 回動く。
ページは自分のコンテキストでテクスチャに描き、Slint がそのテクスチャを部品の絵として描く（`runtime/platform/native/eglsurface.h`）。

フレームのテクスチャは既定で 4 枚で、ページのスクリプト、GL のスレッド、GPU がそれぞれ別のフレームを扱う（`CONFIG_SLINT_THREE_PAGE_FRAMES`）。
ページの次のフレームは、Slint のウィンドウが 1 枚描かれるたびに 1 つ始まる（`EglSurface::sceneRendered()`）。
ページが次のフレームを頼む前に描かれたウィンドウは、1 枚分だけ覚えておく（`EglSurface::requestFrame()`）。

ランタイムは、場面を GL スレッドで描くとき（`setScene()`）に、YakoGL の `egl_set_open_frame_parks(1)` を呼ぶ（`runtime/platform/native/eglsurface.cpp`）。
YakoGL は、コンテキストを切り替えるときに、そこまでの描画を GPU に渡す。
この呼び出しで、ページのフレームの途中で Slint のコンテキストに切り替えても、フレームを開いたままにできる。
関数のないドライバと古い YakoGL でも動くように、シンボルは弱い参照にしてある。

### ページの選び方

| CMake の変数 | 内容 |
| --- | --- |
| `SLINT_THREE_LIBRARY` | `three`（既定）か `mapbox`。`mapbox` ではページのライブラリが Mapbox GL JS のモジュール版になり、ページが `src/map.js` になる |
| `SLINT_THREE_SCENE` | 描くスクリプト。空ならライブラリの既定のもの |
| `SLINT_THREE_FILES` | ページのファイルの塊に足すファイルの一覧 |
| `SLINT_THREE_ACCESS_TOKEN_FILE` | Mapbox GL JS 用。`MAPBOX_ACCESS_TOKEN=` の行を持つファイル |
| `SLINT_THREE_MEASURE_WEBGL` | ページのフレームのうち WebGL の呼び出しの中の割合を出す |

`src/map.js` は、東京の地図を出し、毎フレーム地図を回して、5 秒ごとに毎秒のフレーム数と 1 フレームの描画時間を出す。
地図のスタイルとデータは、`zephyr/map-quick/style.json` をページのファイルの塊に入れ、ネットワークを使わずに読む。

Mapbox GL JS 3 は、アクセストークンがないと何も描かない（`docs/compatibility.md`）。
`SLINT_THREE_ACCESS_TOKEN_FILE` で渡したトークンはイメージに入り、ページの前にグローバル変数 `MAPBOX_ACCESS_TOKEN` に置かれる。
CMake はトークンを表示しない。
トークンの入ったイメージは、外に出さない。

Mapbox の Streets（`streets-v12`、134 枚のレイヤー）を出すには、スタイル、タイル、文字のグリフを開発機でネットワークから一度読んで、ページのファイルの塊に入れる。
これは Mapbox のデータなので、リポジトリには入れていない。
7 節の Streets の値は、`src/map.js` を元にして、Mapbox への要求をファイルの塊に向けたページで測った。

Kconfig の設定は次のとおり（`zephyr/slint-three/Kconfig`）。

| 設定 | 内容 |
| --- | --- |
| `CONFIG_SLINT_THREE_WINDOW_WIDTH`、`_HEIGHT` | ウィンドウの大きさ（既定 1024x600） |
| `CONFIG_SLINT_THREE_WINDOW_BUFFERS` | ウィンドウを順に描くバッファの数（既定 1。実機のボードは 3） |
| `CONFIG_SLINT_THREE_PAGE_FRAMES` | ページのフレームのテクスチャの数（既定 4） |
| `CONFIG_SLINT_THREE_V8_FLAGS` | 計測のために V8 に足すフラグ |
| `CONFIG_SLINT_THREE_RUN_FOREVER` | ボードをリセットするまで動かす |
| `CONFIG_SLINT_THREE_PIXEL_CHECK` | ウィンドウの中のページを読み戻して、1 つのフレームであることを確かめる |
| `CONFIG_SLINT_THREE_SHOW_THREAD` | ウィンドウの表示を専用のスレッドで行う |

### 判定と診断の出力

`slint-three` と `three-gl` は、終わりに合格か不合格かを出す。
GL のエラー、捕まえられなかった例外のほかに、GPU のコンパイラが断ったプログラムの数（`Host::webglProgramsNotLinked`）も数え、1 つでもあれば不合格にする。
ページはリンクできなかったプログラムなしで描き続け、GL のエラーも例外も出ないからである。

毎秒の行と終わりの行には、malloc と置き場の使用量、ArrayBuffer の合計、GL スレッドへ向かう途中の呼び出しの合計、各エンジンの Zone の合計、ごみ集めの回数と止まった時間（`Engine::collections()`）、YakoGL の表の使用数（`yakogl_high_water()`）が出る。
V8 がメモリを見つけられずに止まるときは、malloc と置き場の使用量と、すべてのエンジンの Zone とヒープを 1 行ずつ出す。

### ページの絵が正しく出ているかの確認

毎秒のフレーム数だけでは、Slint が描いたページの絵が正しいかは分からない。
ページが描き終わる前のテクスチャを Slint が読めば、二つのフレームが混ざった絵や、古いフレームの絵が出る。
`CONFIG_SLINT_THREE_PIXEL_CHECK=y` と、場面に `src/check.js` を指定したイメージ（`-DSLINT_THREE_SCENE=.../check.js`）は、これを画面のピクセルで確かめる。

- `check.js` は、フレームごとに一色でページ全体を塗る。
  色はフレームの番号で決まる。
- Slint が描き終えた窓を 4 回に 1 回 `glReadPixels` で読み、ページの部分が一色か、最新のフレームの色かを調べる。
- 二色が混ざった窓、古いフレームの窓、どのフレームの色でもない窓が 1 つでもあれば不合格にする。

Verdin AM62P と Raspberry Pi 4 で 60 秒ずつ動かし、読んだ窓（719〜891 枚）に、混ざった窓、古い窓、違う色の窓は 1 枚もなかった（2026-12-16）。
GL のスレッドの方式でも、両方のボードで合格した（2026-12-18）。

### 負荷を上げる試験

負荷を段階的に上げるページ `zephyr/slint-three/src/load.js` がある。
`-DSLINT_THREE_SCENE=<リポジトリ>/zephyr/slint-three/src/load.js` を渡すと、計器盤の中のページがこれになる。
各段階を 3.5 秒ずつ描き、1 行ずつ結果を出す。
各段階の最初の描画（シェーダのコンパイルを含む）は、測定に入れない。

| 段階 | 内容 |
| --- | --- |
| meshes N | 動く箱を N 個。どれも自分の MeshStandardMaterial を持つ。部品の多いアプリケーションに当たる |
| still N | 動かない箱を N 個（行列の更新を止める） |
| instanced N | 1 つの InstancedMesh の中の N 個の箱を、ページが毎フレーム動かす |
| triangles N | およそ N 個の三角形からなる 1 つのメッシュ |

2026-12-16 に測った毎秒のフレーム数である（上限は毎秒 60）。
AM62P のページは 704x504、Raspberry Pi 4 のページは 960x624 である。
この日より後の YakoGL とランタイムでは測り直していない。

| 段階 | Verdin AM62P | Raspberry Pi 4 | Raspberry Pi 4 の `render()` |
| --- | --- | --- | --- |
| meshes 10 | 59.5 | 59.7 | 0.9 ms |
| meshes 25 | 59.8 | 59.9 | 1.5 ms |
| meshes 50 | 59.2 | 58.5 | 2.7 ms |
| meshes 100 | 57.9 | 57.9 | 4.8 ms |
| meshes 200 | 36.9 | 57.9 | 9.3 ms |
| still 50 | 59.6 | 59.6 | 2.4 ms |
| still 100 | 59.3 | 59.0 | 4.7 ms |
| still 200 | 39.2 | 57.3 | 9.3 ms |
| instanced 100 | 59.6 | 59.5 | 0.3 ms |
| instanced 500 | 56.3 | 49.9 | 0.4 ms |
| triangles 10000 | 59.8 | 59.8 | 0.3 ms |
| triangles 50000 | 59.7 | 59.7 | 0.2 ms |
| triangles 200000 | 4.1 | 24.2 | 39.3 ms（GL のエラーあり） |

- Raspberry Pi 4 の instanced 500 は、YakoGL が「0 を掛ける計算」を省くようになった後、毎秒 58〜59 フレームになった。
- AM62P では、meshes と still は、200 個で毎秒 40 フレームを下回る。
  1 回の描画の呼び出しに約 0.1 ms かかる。
  この日の YakoGL は、値だけが変わる描画でも、描くたびに GPU に渡す設定を組み直していた。
  同じ Raspberry Pi 4 の Linux と Mesa では、still 200 の `render()` は 3.9 ms で、Zephyr と YakoGL の 9.0 ms より短い。
  three.js の JavaScript は同じなので、差は WebGL より下の GL の呼び出しにある。
- 20 万個の三角形の段階の描画は、どちらのボードでも `GL_INVALID_OPERATION` になった（8 節の「32 ビットの索引」）。

ランタイムは、プリミティブの再開（索引 0xFFFF などで図形を切る機能）を、索引のバッファの範囲の中に再開の印があるときだけ有効にする（`runtime/webgl/webgl_v8.cpp`）。
WebGL 2 ではこの機能が常に有効だが、YakoGL は有効だと描くたびに索引を CPU で読み直すからである。

## 7. ボードごとの設定と結果

とくに書かないかぎり、開発用の起動で 60 秒動かしたときの値である。
「合格」は、6 節の判定が通ったことを指す。

### Verdin AM62P

PowerVR BXS-4-64、1024x600 の DSI パネルである。

![Verdin AM62P のパネルに出た three.js の場面](images/zephyr-am62p-three-gl.jpg)

設定とその理由は次のとおり（`boards/verdin_am62p_am62p54_a53.conf`）。

- **メモリ**：A53 側の区画は 344 MB で、`slint-three` のイメージはそのうち約 280 MB を占める（フォントを入れると、その分だけ増える。Noto Sans と Noto Sans CJK で約 302 MB）。
  104 MB が V8 のページの置き場、24 MB が V8 の機械語の区画、64 MB が malloc の領域である。
- **CPU の周波数**：U-Boot の SPL は A53 を 1250 MHz に設定し、Zephyr のイメージはそのまま引き継ぐ。
  同じモジュールの Toradex の Linux は 1400 MHz で動かしている。
  イメージは `main()` の前に、デバイスマネージャ（TISCI）に 1400 MHz を求める（`zephyr/cpu-clock.c`、`CONFIG_EWGL_CPU_CLOCK_HZ`）。
- **シェーダーの置き場**：YakoGL がコンパイルしたシェーダーとプログラムを置く静的な領域（`CONFIG_YAKOGL_SHADERC_KEEP_BYTES`、既定は 1 MB）を 2 MB にしている。
  Streets は最大 1,235,264 バイトを使う。
  1 MB のままだと `line` のシェーダーが断られ（`keep full`）、地図は毎秒 1〜2 フレームになる。
- **GPU の待ち方**：YakoGL は GPU の仕事の終わりを、既定では回って待つ。
  `CONFIG_YAKOGL_DRV_GPU_PVR_IRQ_WAIT=y` で割り込みで待たせると、GL スレッドの CPU の負荷は 84〜90% から 48〜50% に下がり、地図の速さは変わらなかった（各 1 回）。
  ボードの設定には入れていない。

結果は次のとおり。

| 場面 | 結果 |
| --- | --- |
| `three-gl` の three.js の場面 | 合格。画面の上限（毎秒 60）で動く。`render()` は 1.1 ms、置き場の最大は 28 MB。カメラの写真で場面が出ているのを見た（2026-12-19、1 回） |
| `slint-three` の three.js の場面 | 合格。上限で動く。ページの 1 フレームのスクリプトは 1.3 ms。カメラの写真の色の検査が通った（2026-12-19） |
| `slint-three` の Mapbox の地図（`src/map.js`） | 合格。地図は毎秒 59.2〜59.3 フレーム、1 フレームの描画は 7.2〜7.8 ms、Slint の 1 フレームは 3.0 ms。カメラで地図を確かめた（2026-12-17、YakoGL 037691460c） |
| `slint-three` の Mapbox Streets | 合格。地図は毎秒 47.7、48.1 フレーム（2026-12-27、YakoGL 9310851dc7、2 回、画面は見ていない） |

Streets の補足である。

- 値は、1 秒ごとの「ページの新しいフレームがあったウィンドウ」の、最後の 35 秒の平均である。
- 最初に読み終えるまで（`idle`）は、英語のラベルで 6.9 秒、日本語のラベルで 7.8 秒だった（2026-12-18、各 1 回）。
  このとき、カメラで道路、水、公園、鉄道の線と、日本語のラベルを確かめた。
- malloc の最大は 43〜44 MB、Zone の最大は 8〜11 MB、ページの置き場の最大は 104 MB のうち 72〜73 MB だった（2026-12-23、3 回）。
- ページのスレッドの時間の約 94% は、Mapbox GL JS の JavaScript である（2026-12-18、スレッドを 1 ms ごとに止めて調べた）。

毎秒 60 フレームに届かない理由は、GPU の側にある。
1 フレームを 16.7 ms に収めるために要る値と、測った値を並べる（2026-12-23、YakoGL a2ea65aff2。このときの地図は毎秒 36〜39 フレーム）。

| 項目 | 測った値 | 毎秒 60 に要る値 |
| --- | --- | --- |
| ページのスクリプト | 1 フレーム 15.4〜15.9 ms | 16.7 ms より短く |
| GL スレッドの仕事（GPU を待つ時間を除く） | ページの 1 フレーム 7.0〜7.2 ms、1 ウィンドウ 3.1〜3.6 ms | 余裕がある |
| GPU の TA（ジオメトリ） | ページの 1 フレーム 16.4〜17.1 ms | 約 13 ms |
| GPU の 3D（画素） | ページの 1 フレーム 14.0〜14.4 ms、Slint の 1 ウィンドウ 2.7〜3.4 ms | ページの分が約 10.5 ms |

- GPU の値は、YakoGL の HWPerf（GPU の時刻の記録）から読んだ。
- スクリプトには、抜きん出て遅い関数がなかった。
  内訳は、線 3.7 ms、記号 3.4 ms、描画の段取り 2.1 ms、塗り 1.6 ms、タイル 1.3 ms、配置 1.1 ms である。
- TA の時間は、線のインデックスの数におよそ比例する（1 個あたり約 60〜65 ns）。
  線のプログラムは、1 フレームに約 49 回、インデックス約 34 万を描く。
- その後の YakoGL の修正で、3D はページの 1 フレーム 10.2〜10.5 ms、TA は 14.4〜14.6 ms になった（2026-12-27、作業用の YakoGL で測った値）。
  TA は 13 ms に 1.5 ms ほど足りない。
- 測定用の設定では、ページの TA は、3D の仕事と重ならないときは 13.0〜13.4 ms、重なると 16.5〜17.5 ms かかる。
  この伸びが残っている制約である（YakoGL の issue #33927）。
- ページは、フレームのテクスチャが GPU から戻るのを待つ。
  テクスチャを 4 枚より増やすには YakoGL の作業領域（フレームセット）も 4 組より多く要るが、YakoGL の上限は 4 組である。
  増やしても GPU は速くならず、終わっていない提出が溜まるだけなので、直すのは TA の時間である。

### Raspberry Pi 4

Broadcom V3D 4.2 である。
画面は 1280x720 で、ウィンドウは画面が読むメモリへ直接描く。
このボードの画面は見ていない。
確かめたのはコンソールの出力である。

設定とその理由は次のとおり（`boards/rpi_4b.conf`、`zephyr/snippets/ewgl-v8`）。

- **イメージの RAM**：YakoGL のボード層が与える RAM は 144 MiB で、JIT 付きの V8 は入らない。
  スニペット `ewgl-v8` が、イメージを 0x200000 から 320 MiB（0x14200000 まで）にする（`rpi_4b.overlay`）。
  ファームウェアはイメージを 0x200000 に読み込み、ARM 側に 948 MiB を渡し、デバイスツリーを 0x2eff1f00 に置く（2026-12-23 に実機で読んだ値）。
  イメージはその番地より下で終わらなければならない。
  `slint-three` のイメージは 303 MB を使う。
- **カーネルのアドレス空間**：RAM を増やすと、YakoGL の GPU 用の領域の別名が、YakoGL のボード層が決めるアドレス空間（256 MB）に入らなくなり、起動してすぐ `insufficient virtual address space` で止まる。
  スニペットはアドレス空間を 512 MB にする（`CONFIG_KERNEL_VM_SIZE`）。
- **GPU のメモリ**：56 MiB にしている（`CONFIG_YAKOGL_V3D_CARVEOUT_BYTES`）。
  YakoGL の既定の 48 MiB は Streets で埋まり、ドライバが頂点バッファを断って、`fill` のプログラムがリンクできなかった。
  56 MiB では、Streets の 17 回の実行で、拒否、リンクの失敗、GL のエラーがどれも 0 回だった。
  使った最大は 53.2 MB である（1 回の計測）。
  64 MiB にすると、アドレス変換の表（`CONFIG_MAX_XLAT_TABLES=64`、YakoGL のボードの設定）が足りなくなって起動で止まる。
  この値も上げた実行はしていない。
- **置き場と malloc**：`slint-three` は置き場 88 MB、malloc 72 MB である。
  Streets は、置き場 72 MB では置き場を使い切って止まる回があり、malloc 52 MB では 12 回のうち 3 回 malloc が尽きた。
  88 MB と 72 MB では、置き場の最大が 80〜84 MB、malloc の最大が 46〜54 MB だった。
  この三つ（GPU、置き場、malloc）は、足りなくなった大きさを上げた値である。
  なぜこのボードでそれだけ使うのかは調べていない。
- **ページのフレーム**：テクスチャは 3 枚にしている（`CONFIG_SLINT_THREE_PAGE_FRAMES=3`）。
  960x624 のページの 1 フレームは GPU のメモリの 2.4 MB で、Slint が読むタイル形式の写しにも同じだけ要る。
- **テクスチャの変換**：V3D は、自分の並び（タイル）のテクスチャしか読めない。
  `CONFIG_YAKOGL_V3D_TFU=y` で、この並べ替えを CPU ではなく GPU の専用回路に任せている。
- **起動の道具**：YakoGL の `tools/board/pi4.sh` は 256 MiB（`LOAD_END=0x10200000`）を超えるイメージを断る（2026-12-23）。
  320 MiB のイメージを流すには、この値を 0x14200000 にする。

結果は次のとおり。
このボードのイメージは、CPU を 1 つだけ使う。

| 場面 | 結果 |
| --- | --- |
| `three-gl` の three.js の場面 | 合格。上限（毎秒 60）で動く。`render()` は 0.4 ms（2026-12-19、1 回） |
| `slint-three` の three.js の場面 | 合格。上限で動く。ページの 1 フレームのスクリプトは 0.6 ms（2026-12-19、1 回） |
| `slint-three` の Mapbox の地図（`src/map.js`） | 合格。ウィンドウは毎秒 59.2、ページは毎秒 58.2（中央値、2026-12-23、1 回） |
| `slint-three` の Mapbox Streets | 3 回とも合格。60 秒に 148〜159 フレーム（2026-12-23、960x624 のページ、フォントなし） |

Streets は 1 秒に 2.2〜2.7 枚である。
このボードの Streets は、1 つの CPU を使い切っていて、その 6〜7 割は YakoGL の V3D ドライバの描画の呼び出し（1 回 約 3 ms）である。
スクリプトは 1 フレームに 158〜199 ms かかるが、その 65〜77% は WebGL の呼び出しの中で、ほぼ全部が GL のスレッドを待つ時間だった。

### reTerminal（Compute Module 4、V3D 4.2）

SoC と GPU は Raspberry Pi 4 と同じで、Raspberry Pi 4 用（`rpi_4b`）の `slint-three` のイメージがそのまま起動する。
起動は YakoGL の `tools/board.sh reterminal run` である。

| 場面 | 結果（2026-12-27、各 1 回） |
| --- | --- |
| Mapbox の地図（`src/map.js`） | 合格。毎秒 58 フレーム（ウィンドウ 59） |
| Mapbox Streets | 合格。60 秒で 136 フレーム |

- 320 MiB のイメージは収まる。
  ファームウェアは ARM 側に 948 MiB を渡し、デバイスツリーを 0x2eff1d00 に置く。
- YakoGL の `tools/board/reterminal.sh` も 256 MiB を超えるイメージを断るので、上限を 0x14200000 にして流した。
- 内蔵のパネル（DSI、720x1280）には何も出ない。
  YakoGL の Raspberry Pi 4 系のボードの部分には DSI のパネルを動かすコードがなく、イメージは HDMI に出す。
  このボードの内蔵のパネルを使うには、パネルのドライバが要る。
- `src/map.js` の地図の絵は、HDMI の出力を取り込んで確かめた（2026-12-28）。
  Slint の計器と地図が並んで出ていて、地図は回っていた。
  Streets の絵は確かめていない。
- Streets の遅さの原因は、このボードでは調べていない。

### Armadillo-X2（i.MX 8M Plus、GC7000UL）

HDMI の画面は 1920x1080 で、ウィンドウは 1024x600 である。
このボードの画面は見ていない。
確かめたのはコンソールの出力である。

設定とその理由は次のとおり（`boards/armadillo_x2_mimx8ml8_a53.conf`、`zephyr/slint-three/CMakeLists.txt`）。

- **メモリ**：イメージが使える RAM は 256 MB である。
  これは、ボードの Linux が kexec のために空けてある領域の大きさである。
  `slint-three` は置き場 72 MB、機械語の区画 24 MB、malloc 83 MB、カーネルのヒープ 8 MB で、イメージは 251 MB になる。
- **YakoGL の表**：malloc の領域を広げるために、YakoGL の固定の表を小さくしている。
  プログラムの表を 128 個分（`YAKOGL_MAX_PROGRAMS`、8.4 MB 減る）、共有グループを 1 個（`YAKOGL_MAX_SHARE_GROUPS`、3.0 MB）、シェーダーの表を 128 個分（`YAKOGL_MAX_SHADERS`、1.0 MB）にする。
  Streets が同時に使うのは、プログラム 55 個、シェーダー 38 個、共有グループ 1 個である。
- **置き場を広げない理由**：malloc の 83 MB の半分は Streets でも使われないが、その分を置き場に回しても得にならない。
  置き場を 94 MB、malloc を 61 MB にすると、ヒープに回収を頼む回数は 7〜10 回から 1 回に減ったが、malloc の最大は 51 MB と 56 MB に増えた（ArrayBuffer を解放するのもヒープの回収だからである）。
  ページのフレームは 519 枚と 462 枚で、もとの設定の 10 回（426〜518 枚）と区別できない。
- **表示のスレッド**：YakoGL の `board_show()` は、このボードでは画面がウィンドウを取るまで（最長で画面の 1 周期）待つ。
  GL スレッドがそこで待つと、ページの OpenGL ES の呼び出しを実行する時間がなくなる。
  `CONFIG_SLINT_THREE_SHOW_THREAD=y` は、`board_show()` を専用のスレッドで呼ぶ。
- **浮動小数点**：V8 は複数のスレッドで浮動小数点を使うので、`CONFIG_FPU_SHARING=y` が要る。
- **ウィンドウ**：バッファ 3 枚で、画面がその場で走査する（コピーなし）。
  バッファが 1 枚で、ウィンドウを画面にコピーする設定では、`three-gl` は毎秒約 29.5 フレームだった。
- **ログ**：YakoGL は 0ecbb83305 以降が要る。
  それより前は、Zephyr の既定のログ（溜めて別のスレッドが出す方式）のままだと、最初の 1 行が出る前に止まった。

結果は次のとおり。

| 場面 | 結果 |
| --- | --- |
| `three-gl` の three.js の場面 | 合格。毎秒 59.9 フレーム（2026-12-20、1 回）。`render()` は 1.1 ms、置き場の最大は 56 MB のうち 28 MB、malloc の最大は 8 MB（2026-12-19） |
| `slint-three` の three.js の場面 | 合格。60 秒でウィンドウ 3531、ページのフレーム 3211。ページの 1 フレームのスクリプトは 1.3 ms（2026-12-19、1 回） |
| `slint-three` の Mapbox の地図（`src/map.js`） | 合格。毎秒 59.8〜60.0 フレーム。置き場の最大 47 MB、malloc の最大 17 MB（2026-12-21、1 回） |
| `slint-three` の Mapbox Streets | 60 秒を 4 回、240 秒を 2 回とも合格。60 秒のページのフレームは 472〜523。malloc の最大 33〜37 MB、Zone の最大 6〜9 MB（2026-12-23） |

Streets は、線のある場面で毎秒 3〜6 フレーム、線のレイヤーを全部隠すと 26〜29 である（2026-12-21）。
このページを遅くしているのは GPU である。

- 線の頂点シェーダーは YakoGL のコンパイラで 579 命令で、頂点 1 つごとに実行される（1 フレームに 13 万〜25 万の頂点番号）。
  Mesa のコンパイラ（etnaviv）は同じシェーダーを 506 命令にするので、コンパイラの出来の差ではなく、シェーダーそのものが長い。
- 線のフラグメントシェーダーが読む補間された値（varying）の行が増えるほど遅くなる。
  時間は頂点の側で使われていて、線の画素が 1 つもなくても同じだけ遅い。
- YakoGL は、この GPU で描画先がタイル形式でないとき、ステンシルと深度の判定をシェーダーの前に行わない。
  ページの描画先は Slint と共有するテクスチャーで、タイル形式ではない。
  これが主な原因かどうかは確かめていない。

置き場の最大は、6 回のうち 2 回で 68 MB と 64 MB になり、危機的な通知が 1 回ずつ出て、どちらも一杯にならずに合格した。

## 8. 分かっている問題

- **影**：YakoGL のシェーダコンパイラが、three.js の影（シャドウマップ）のフラグメントシェーダを拒否する（2026-12-16、V3D 用と PowerVR 用の両方）。
  メッセージは `'getShadow' : a sampler argument chosen at run time is not lowered yet` である。
  拒否される形は、サンプラーの配列の要素を、定数の添字で関数に渡すこと（`f(m[0], uv)`）である。
  three.js は、影ごとに `getShadow( directionalShadowMap[ 0 ], ... )` の形で呼ぶ。
- **32 ビットの索引**：0xFFFF を超える索引を含む描画は `GL_INVALID_OPERATION` になった（2026-12-16、YakoGL の issue #29106）。
  YakoGL の GL の層が索引を CPU で 16 ビットに変換するためである。
  この issue は閉じられている（2026-12-28 に見た）。
  直っていない YakoGL では、1 つのメッシュの頂点を 65536 個以下にする（メッシュを分ける）。
- **GL のオブジェクトの数**：YakoGL は、GL のオブジェクトを決まった数だけ持つ（2026-12-17 の時点で、テクスチャとシェーダーとプログラムが 512、フレームバッファが 256、レンダーバッファが 64）。
  バッファは 512 を超えた分を、頂点配列は 16 個を超えた分をヒープに置く（頂点配列は 4096 個まで）。
  それを超えると、作る関数が `GL_OUT_OF_MEMORY` を出し、ランタイムは WebGL の `INVALID_OPERATION` とともに、そのオブジェクトを空として扱う。
  `tests/runtime/webgl/lost.js` の最初の試験（削除しないバッファとテクスチャを 2 万個ずつ作る）は、これで失敗する。
  Mapbox Streets を 1024x600 で東京の中心に出すと、最初に読み終えた時点でバッファ 1252、テクスチャ 32、頂点配列 235 で、動かすとバッファ 6457、テクスチャ 178、頂点配列 1255、プログラム 42 まで増えた（開発機で数えた値）。
- **i.MX 8M Plus は Armadillo-X2 だけ**：Verdin iMX8MP 向けには `three-gl` がリンクできることだけを確かめた（実機では動かしていない）。
- **i.MX 8M Nano は未対応**：YakoGL の GC7000UL のバックエンドは、i.MX 8M Plus の GPU（rev 0x6204）でだけ作って試してある。
  Nano の GPU との違いは調べていない。
- **メモリ不足の知らせ**：C++ の `operator new` が malloc からメモリを得られないと、例外を受ける所がないので、Zephyr SDK の C++ ライブラリはメッセージなしで `abort()` を呼ぶ。
  `zephyr/out-of-memory.cpp` は、そのときに `out of memory:` で始まる行と malloc の使用量を出してから止める。
  `zephyr/runtime.cmake` を使うアプリケーションには自動で入る。
- **終了後の異常終了**：`three-hello` で、`main()` が 0 を返した数秒後に、V8 のワーカースレッドが `abort()` を呼ぶことがあった。
  およそ 170 回の実行で 1 回だけ起き、原因は分かっていない。
  呼び出し元を知るための診断（`zephyr/fatal-trace.c`）を入れてある。
  その後の 320 回では起きていない。
