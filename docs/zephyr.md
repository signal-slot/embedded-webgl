# Zephyr での動作

ランタイムは Zephyr の上でも動く。
V8 は JIT（実行時に機械語を作るコンパイラ）付きでビルドし、スレッドやメモリは Zephyr の POSIX API から得る。
2026-12-15 に、Toradex Verdin AM62P の実機で three.js の場面が画面に出ることを確かめた（6 節）。

移植の土台は、姉妹リポジトリ qt-mapbox-gl-js のブランチ `feat/zephyr`（コミット 21f55c7）である。
そこでは、Mapbox GL JS が Toradex Verdin AM62P の上で Qt Quick の項目として動いている。

## 1. アプリケーション

`zephyr/` の下に、段階ごとのアプリケーションがある。

| ディレクトリ | 内容 | GPU | 確かめた範囲 |
| --- | --- | --- | --- |
| `v8-hello` | V8 だけを動かす | 使わない | QEMU で最後まで動く |
| `three-hello` | 無改造の three.js が、何も描かない WebGL の代用品に 201 個のメッシュを描く | 使わない | QEMU で試験が通る |
| `slint-three` | Slint の画面の一部に three.js か Mapbox GL JS のページを埋め込む。製品の使い方に当たる形 | 使う | three.js は Verdin AM62P と Raspberry Pi 4 の実機で、Mapbox GL JS は Verdin AM62P の実機で動いた |
| `three-gl` | three.js の場面だけを画面いっぱいに出す。Qt は使わない | 使う | Verdin AM62P と Raspberry Pi 4 の実機で、毎秒 60 フレームで動いた |
| `map-hello`、`map-quick` | qt-mapbox-gl-js から引き継いだ、Mapbox GL JS のアプリケーション | `map-quick` が使う | このリポジトリではビルドしていない |

**YakoGL** は、OS の GPU ドライバなしで GPU を直接動かす、自社の OpenGL ES と EGL の実装である。

### Canvas 2D と画像

`slint-three` では、ページとワーカーが Canvas 2D（`OffscreenCanvas` と `<canvas>` の `getContext('2d')`）、`createImageBitmap`、`<img>` を使える。
Linux と同じ Rust のクレート（`runtime/platform/native/graphics`）を、std なしで（機能 `embedded`）ビルドして使う。
プログラムは Rust の静的ライブラリを一つしか持てないので、このクレートは `slint-three` の Rust のライブラリ（`zephyr/slint-three/rust`）に入る。
C++ の側（`runtime/platform/native/nativegraphics.cpp`）は、`zephyr/runtime.cmake` の `ewgl_zephyr_graphics()` が加える。
ほかのアプリケーションには、まだ入っていない。

std なしのビルドは、Linux のビルドと次の点が違う。

- **フォント**：ファイルシステムがないので、フォントのファイルはイメージに入れる。`-DEWGL_ZEPHYR_FONTS=<ファイル>;<ファイル>` で渡し、プログラムが起動時に `ewgfx_fonts_add()` でクレートに渡す。どのフォントを使うかは、fontconfig の代わりに、ファミリーの名前と一般名（`sans-serif` なら Noto Sans、DejaVu Sans など）で決める。渡さなければ、文字は何も描かれない（CMake が警告を出す）。
- **画像の形式**：PNG と JPEG だけを読む（zune-png と zune-jpeg）。GIF と WebP は読めず、WebP では書き出せない。JPEG の EXIF の向きは、Linux と同じく反映する。
- **色の空間**：画像の ICC プロファイルは使わない。色はファイルの値のまま読む。
- **ロック**：スピンロックではなく、プログラムの `std::mutex` を使う（`ewgfx_platform_mutex_*`）。優先度の高いスレッドが回り続けると、同じ CPU にいるロックの持ち主が動けなくなるからである。

二つのビルドの読み方が同じであることは、両方の機能を有効にした `cargo test --all-features` が、同じ PNG と JPEG の結果を比べて確かめる。
Mapbox GL JS は、地図の記号の画像と、漢字のラベル（`localIdeographFontFamily`）に Canvas 2D を使う。
AM62P の Streets では、これがないとワーカーでエラーが出て（`Cannot read properties of null (reading 'width')`）、ページは 1 分の実行で 7 フレームしか描かなかった。
Canvas 2D を入れると、8.8 秒で最初の表示を終え、その後も描き続けた（7 節の「Canvas 2D と Streets」）。
日本語の文字には、Noto Sans CJK のような CJK のフォントが要る。Noto Sans CJK の Regular（約 20 MB）は、そのまま RAM の上のイメージに載る。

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
```

このスクリプトは、`zephyr/v8-hello` を構成して Zephyr のコンパイルフラグを読み取り、同じフラグで V8 を静的ライブラリ `out/zephyr-arm64/obj/libv8_monolith.a` にする。
V8 と、それをリンクするアプリケーションは、同じ C ライブラリ、同じ ABI を見なければならない。
そのため、Zephyr のツリーを替えたら V8 も作り直す。
ボードを替えただけなら作り直さない（下の「一つの V8 を全部のボードで使う」）。

V8 と abseil への変更は `zephyr/v8/patches/` にパッチとして置いてあり、スクリプトが当てる。
当たっているパッチは飛ばすので、何度実行してもよい。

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
| `0014-maglev-destroy-before-compile.patch` | Maglev のバックグラウンドのタスクが、コンパイルより先に用済みのジョブを破棄する。`--maglev-destroy-on-background` を有効にしたときだけ働く（ランタイムの既定では無効） |
| `0015-maglev-division-by-negative-constant.patch` | 負の定数での割り算で、Maglev が毎回最適化を取り消していたのを直す（上流の main にある修正の取り込み）。ホストの V8 にも当たる |
| `abseil-cpp/0001-zephyr.patch` | スレッドの識別を `thread_local` で行う。Zephyr の `pthread_setspecific` は main スレッドで失敗し、最初の GC が止まった |
| `abseil-cpp/0002-zephyr-raw-log.patch` | 致命的エラーのメッセージをコンソールに出す。これがないと `abort()` だけが見える |

V8 の主な設定は、JIT あり（Sparkplug、Maglev、TurboFan）、WebAssembly なし、国際化（ICU）なしである。
ポインター圧縮は、なしとありの 2 つのビルドがある（下の「ポインター圧縮」）。
実機の `slint-three` と `three-gl` は圧縮ありを使うので、`V8_ZEPHYR_POINTER_COMPRESSION=1 tools/build-v8-zephyr.sh` も実行しておく。
出力先は `V8_ZEPHYR_OUT` で変えられる。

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
`CONFIG_USERSPACE` のイメージでは断り、V8 は JIT なしで動く。

以前は、`v8_zephyr_set_code_memory()` が実行時に `k_mem_update_flags()` を呼んでいた。
この関数は範囲の写像をいったん外してから付け直し、範囲の両端にかかる 2 MB の項目を、break-before-make の手順なしにページ表へ分ける。
その間、ほかのスレッドが使う、隣のメモリの写像も乱れうる。
ほかの CPU がその写像を使っているかもしれない間のこの変更を、Arm のアーキテクチャは許していない。
Streets の地図で CPU が止まった件（下の「割り込みと V8 のスタック」）の原因はこれではなかったが、同じ時期に見つけて直した。

区画が一杯だと、isolate はコード領域を取れず、起動できない。
コード領域は isolate（ウィンドウと、ワーカーごと）に 8 MB ずつ要るので、既定の 32 MB は四つ分である。
ページのプールのあるボードでは、以前はコード領域もプールから取っていたので、区画の大きさだけプールを減らし、二つの合計を変えていない（地図とワーカー二つの 24 MB、Pi 4 の three-gl は 8 MB）。

コード領域の大きさは、エンジンの設定 `codeBytes` で決める。
Zephyr では既定で 8 MB である（Linux の V8 の既定は 128 MB 以上の予約で、下の「予約はメモリになる」の理由で使えない）。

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

V8 の arm64 の脱最適化の入口（`DeoptimizationEntry`）は、sp を呼び出し元のフレームの上端に移してから、出力フレームを一つずつ積んでいた。
上端もフレームの大きさも 16 バイトの倍数とは限らないので、最後のフレームを積むまで、sp は 8 バイト境界にしかないことが多かった。
そこに割り込みが来るか、フレームを写す浮動小数点の命令が遅延 FPU 切り替えのトラップを起こすと、退避の書き込みが境界検査で失敗する。
その失敗の例外も同じ sp に退避しようとして失敗するので、CPU は例外の入口から出られず、割り込みも禁止されたままになる。
ほかの CPU は、その CPU の FPU のレジスタを待つか、そのスレッドの終了を待って止まる。

Verdin AM62P で Mapbox GL JS の Streets を表示すると、地図のワーカーが脱最適化したときに、こうして止まった（2026-12-17）。
止まった CPU では、同期例外の数が 100 ms に約 2900 万回ずつ増え、ESR は SP の境界違反（EC 0x26）を示した。
最初に境界にない sp で受けた例外は、`DeoptimizationEntry_Eager` の中の割り込みだった。
`--jitless` で止まらなかったのは、脱最適化が起きないからである。

パッチ 0011 は、出力フレームの大きさの合計を先に求め、sp をすべての出力フレームの下へ一度だけ動かし、各フレームをその位置に写す。
V8 の arm64 で sp が境界から外れうるのは、この入口だけだった（ほかのコードは `AssertSpAligned` で境界を確かめている）。
パッチの後、JIT ありの Streets は 5 回続けて最後まで動いた（前は 3 回に 2 回ほど止まった）。

### 予約はメモリになる

Linux の V8 は、広いアドレス空間を予約しておき、使うページだけに実メモリを割り当てる。
Zephyr への移植では、ページを malloc の領域から取るので、予約した大きさがそのまま実メモリになる。
ポインター圧縮ありの構成では、パッチ 0013 から、予約だけのブロックは使う部分にだけ実メモリが付く（下の「ポインター圧縮」）。

この違いが効いたのが、**JS ディスパッチ表**（関数ごとに、呼び出すコードの場所を持つ表）である。
V8 は isolate（JavaScript の実行環境）ごとに 256 MB を予約し、64 kB ずつ使っていく。
Zephyr では、何も実行しないうちに 256 MB が消えていた。
実際に使う量は、three.js の場面で 192 kB、Mapbox GL JS の地図で 256 kB だった（Linux で測った値）。

パッチ 0006 は、Zephyr 向けのビルドで表を 4 MB（262144 項目）にする。
`three-hello` の malloc の使用量は、281 MB から 29 MB に減った。
表が一杯になると、V8 はメモリ不足のメッセージを出してプロセスを終える。

### V8 のページの置き場

V8 のヒープのページは 256 kB で、256 kB の倍数の位置に置く。
Zephyr の malloc は、位置を揃える要求に対して、大きさと揃えの和（512 kB）の空きを探し、前後の余りを返す。
malloc の領域をプログラムの小さなブロックと分け合うと、空きは 512 kB より小さな切れ端に分かれていく。
AM62P の Slint で Mapbox GL JS の地図を動かすと、約 25 秒で V8 がメモリ不足で止まった（`young object promotion failed`）。
このとき malloc には 35 MB の空きがあり、失敗したのは 256 kB の揃えた要求だった（揃えた要求の失敗を数える一時的な計測で確かめた）。

パッチ 0009 は、V8 のブロックのメモリをアプリケーションの関数 `v8_zephyr_allocate()` に求める。
`zephyr/v8/application.c` は、Kconfig の `CONFIG_EWGL_V8_PAGE_POOL_MB`（`zephyr/Kconfig.v8`）が 0 でなければ、その大きさの専用の領域（ページの置き場）を 256 kB の単位で管理する。
256 kB 以上のブロックはそこから取り、小さなブロックと、置き場が一杯のときは、これまでどおり malloc から取る。
置き場の単位はページの大きさで、ページの位置に揃っているので、空いた単位が要る数だけ続いていれば使える。
V8 に伝えるメモリの大きさ（`v8_zephyr_memory_bytes()`）は、置き場と malloc の領域の和になる。
`slint-three` と `three-gl` は、終わりに置き場の使用量と、malloc に回ったブロックの数を出す。

| ボード、アプリケーション | 置き場 | malloc の領域 |
| --- | --- | --- |
| AM62P、`slint-three` と `three-gl` | 104 MB | 64 MB |
| Raspberry Pi 4、`slint-three` | 72 MB | 24 MB |
| Raspberry Pi 4、`three-gl` | 56 MB | 32 MB |

置き場は、JIT のコードの領域（`CONFIG_EWGL_V8_CODE_AREA_MB`、24 MB）を設けたときに、その分だけ小さくした。
下の使用量は、それより前の構成（AM62P で 128 MB）で測った。

AM62P で測った使用量（2026-12-16）。

| ページ | 置き場の最大 | malloc の最大 | 置き場が一杯で malloc に回ったブロック |
| --- | --- | --- | --- |
| Slint の中の Mapbox GL JS の地図（ワーカー 2 つ、60 秒） | 86 MB | 14 MB | 0 |
| Slint の中の負荷の試験（`load.js`） | 77 MB | 10 MB | 0 |
| `three-gl` の既定の場面 | 32 MB | 7 MB | 0 |

置き場が 96 MB、malloc が 128 MB の構成でも、地図は 2 回とも最後まで動いた。
Raspberry Pi 4 の負荷の試験は、置き場が 64 MB のとき最大 61 MB を使い、6 個のブロックが malloc に回った。
Raspberry Pi 4 の地図は、置き場が 88 MB のとき置き場を使い切り、5 個のブロックが malloc に回った。
置き場を 96 MB、malloc を 24 MB にすると（イメージの RAM は同じ）、負荷の試験は置き場の最大 77 MB と malloc の最大 14 MB、地図は 89 MB と 19 MB で、malloc に回ったブロックはどちらもなかった。
負荷の試験の数字は、どちらのボードでも置き場を設ける前と同じだった。

ページとワーカーは、それぞれ自分の V8 のヒープを持つ。
V8 は各ヒープの上限を、そのヒープだけがメモリを使うものとして決めるので、どのヒープも、置き場が一杯になってもごみを集めない。
置き場が 104 MB の AM62P で、Slint の中の地図の層を順に隠す試験（GPU の計測あり）を動かすと、置き場は 102 MB まで埋まり、14,019 個のブロックが malloc に回った。
この試験の 3 回（YakoGL は 2 通り）のうち 1 回は、約 16 秒で malloc も尽き、V8 が止まった（`Fatal process out of memory: Zone`、コンパイラの作業用のメモリ）。
ボードはそのまま起動し直した。

そこで置き場は、使用量が 4 分の 3 を超えたとき、そのあと使用量が 16 分の 1 増えるたび（最後に呼んだときか、そのあとの最小の使用量から数える）、一杯でブロックを malloc に回したとき（100 ms に 1 回まで）に、ハンドラを呼ぶ（`v8_page_pool_set_pressure_handler()`）。
初めは「4 分の 3 を超えたら 1 回、半分を下回るまで次は呼ばない」だった。
Mapbox Streets は半分と一杯の間に居続けるので、2 回目が呼ばれないまま置き場が一杯になり、V8 がごみ集めの途中で止まった（下の「Armadillo-X2」）。
ハンドラは `ewgl::Engine::memoryPressure()` で、呼ばれた回数を数えるだけである。
呼ぶのは V8 のメモリ確保の中で、別のスレッドのこともあり、そこではごみ集めを始められない。
各エンジンは自分のスレッドでタスクを終えるたびに（`runMicrotasks()`）回数を見て、増えていれば `MemoryPressureNotification` でごみを集める。
同じ試験は、置き場の最大が 94 MB、malloc に回ったブロックが 0 個、ハンドラが 1 回で、最後まで動いた（2026-12-17、1 回）。
malloc の最大は 54 MB から 34 MB に下がった。
層ごとの地図のフレームレートは、1 秒ごとの値のばらつきの中に収まった。
ただし、最初の 1 秒は 5.1 fps（描画 101 ms）で、これはごみ集めの時間の可能性がある。

### 一つの V8 を全部のボードで使う

V8 のライブラリは QEMU 向けのフラグで一度だけビルドし、AM62P と Raspberry Pi 4 のイメージにもそのままリンクする。
このとき、V8 のオブジェクトが Zephyr のカーネルの設定を見ていると、別のボードの設定で動くことになる。

Raspberry Pi 4 で最初に起きた失敗がこれだった。
V8 はスレッドのスタックの範囲を `struct k_thread` から読む。
この構造体の中のスタック情報の位置は、SMP ありの設定では 312 バイト目、SMP なしでは 304 バイト目である。
SMP ありでビルドした V8 は、SMP なしの Raspberry Pi 4 のイメージで 8 バイトずれた場所を読み、スタックの大きさをスタックの先頭と取り違えた。
最初の GC が `Check failed: segment.start >= segment.top` で止まった。

パッチ 0007 は、V8 から `<zephyr/kernel.h>` を外す。
スタックの範囲、スレッドの名前、CPU の数、ヒープの大きさは、アプリケーションが定義する 4 つの関数で答える。
その定義が `zephyr/v8/application.c` で、イメージ自身の設定でコンパイルされる。
`zephyr/runtime.cmake` を使うアプリケーションには自動で入る。

### ポインター圧縮

**ポインター圧縮**は、V8 のヒープの中のポインターを、4 GB のアドレスの範囲（ケージ）の先頭からの 32 ビットの差で持つ方式である。
ヒープが小さくなり、読み書きするメモリが減る。
`V8_ZEPHYR_POINTER_COMPRESSION=1 tools/build-v8-zephyr.sh` で、この方式の V8 を `out/zephyr-arm64-pc` にビルドする。
アプリケーションは、Kconfig の `CONFIG_EWGL_V8_POINTER_COMPRESSION=y`（`zephyr/Kconfig.v8`）で、それをリンクする（`zephyr/v8/out.cmake`）。
`slint-three` と `three-gl` は、AM62P と Raspberry Pi 4 のボードの設定でこれを有効にしている。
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

V8 は、圧縮に伴って次のものも予約する。Zephyr では予約がそのまま実メモリになるので、小さくした。

| 予約 | V8 の既定 | Zephyr |
| --- | --- | --- |
| 読み出し専用のヒープ（ケージの先頭） | 16 MB | 2 MB（`v8_contiguous_compressed_ro_space_size_mb`） |
| 外部ポインターの表 | 512 MB | 2 MB（`V8_SMALL_POINTER_TABLES`） |
| C++ ヒープのポインターの表 | 512 MB | 2 MB（同上） |

サンドボックスなしでは、オブジェクトは外部ポインターを自分で持つので、外部ポインターの表はほとんど使わない。
C++ ヒープのポインターの表を使うのは、C++ のヒープ（cppgc）のオブジェクトを包むオブジェクトだけで、このランタイムは cppgc を使わない。

小さくした後も、表は isolate ごとに 10 MB あった（JavaScript の呼び出し先の表が 4 MB、ポインターの表が 2 MB ずつ 3 つ）。
V8 は表の全体のアドレスを予約し、使う分だけ 64 kB ずつ実メモリを求める。
以前の Zephyr の層は、予約の時点で全体に実メモリを渡していた。
Mapbox GL JS の地図（ページとワーカー 2 つ）では、置き場の 63 MB のうち 32.8 MB が表で、ヒープのページは 22.8 MB だった（Armadillo-X2、置き場のブロックを大きさごとに数える一時的な計測、1 回）。

パッチ 0013 で、V8 が場所もアクセスも指定せずに求めるブロックは、アドレスだけになる（`v8_zephyr_reserve()`）。
`application.c` は、ケージの上（仮想アドレス 8 GB から）にその範囲を取る。
V8 が一部を使い始めると（`v8_zephyr_commit()`）、置き場の 256 kB の単位をそこに対応付け、使い終わると（`v8_zephyr_decommit()`）置き場に返す。
対応付けは Zephyr の `arch_mem_map()` と `arch_mem_unmap()` で行う。どちらもページテーブルのロックを取り、全部の CPU に古い対応を捨てさせる。
ポインター圧縮なしの構成では `v8_zephyr_reserve()` が NULL を返し、ブロックはこれまでどおり全体が実メモリになる。

| 地図（`src/map.js`）の置き場の最大 | 前 | 後 |
| --- | --- | --- |
| Armadillo-X2（72 MB のうち） | 63 MB | 46 MB |
| Raspberry Pi 4（72 MB のうち） | 62 MB | 45 MB |

どちらも 1 回ずつで、地図は合格し、毎秒のフレーム数は変わらなかった（X2 は 59〜60、Pi 4 は 58.7）。
AM62P では確かめていない（2026-12-20、ボードが応答しなかった）。
QEMU では `v8-hello`（圧縮あり、なし）と `three-hello` が動いた。

圧縮ありでは、同じプロセスの isolate（ページとワーカー）が、機械語の範囲（code range）を 1 つ共有する。
大きさは、最初の isolate が求めた大きさになる（V8 の `Heap::SetUp`）。
ランタイムは isolate ごとに 8 MB を求めていたので、初めはページとワーカーの機械語が全部で 8 MB に詰め込まれた。
AM62P の Streets では、ページの V8 が、ほとんど何も回収できない完全なごみ集めを、0.5〜1.6 秒ずつ続けた（`--trace-gc` で確かめた）。
ページのスクリプトは、その間 2〜3 倍の時間がかかった。
いまは、圧縮ありのときは機械語の領域の全体（`CONFIG_EWGL_V8_CODE_AREA_MB`、24 MB）を求める（`v8_code_area_bytes()`）。
1 回の実行で、すべての isolate の完全なごみ集めは合わせて 9 回になり、圧縮なしの 11 回と同じ程度になった（各 1 回、`--trace-gc`）。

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

## 5. 実機の画面に出す経路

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

### Linux での確認

同じ `EglWindowSurface` は Linux でも試験している。
`ewgl-run-native --gl-window 幅x高さ` が、2 枚の pbuffer をウィンドウの代わりにして、この経路でページを動かす。
WebGL の試験と three.js の場面がこの経路でも通り（`native.window.*`）、three.js の場面は従来の経路と同じ画素になった。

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

PowerVR（AM62P の GPU）向けの YakoGL（コミット ddda836c）で、2026-12-15 に次の結果を得た。

- `zephyr/three-gl/src/scene.js`：3 つのプログラム（MeshStandardMaterial、MeshLambertMaterial、LineBasicMaterial）がすべてリンクでき、GL エラーは 0 だった。
- `tests/three/scene.js`（影を使う）：フラグメントシェーダのコンパイルが拒否された。
  メッセージは `'getShadow' : a sampler argument chosen at run time is not lowered yet` である。
  three.js の影（シャドウマップ）は、YakoGL のコンパイラがこの形を扱えるようになるまで使えない。
  2026-12-16 に YakoGL の本体（06851fc9c3）で確かめても、V3D 用と PowerVR 用の両方で同じだった。
  拒否される形は、サンプラーの配列の要素を、定数の添字で関数に渡すこと（`f(m[0], uv)`）である。
  配列でないサンプラーを関数に渡す形と、配列の要素を関数を通さずに使う形は通る。Mesa はどれも通す。
  three.js は、影ごとに `getShadow( directionalShadowMap[ 0 ], ... )` の形で呼ぶので、この形に当たる。

## 6. 実機での結果

### Verdin AM62P

2026-12-15 に、Verdin AM62P（PowerVR BXS-4-64、1024x600 の DSI パネル）で `three-gl` を動かした。
YakoGL の `tools/board.sh am62p run`（kexec での開発用の起動）でイメージを起動し、パネルをカメラで撮った。

![Verdin AM62P のパネルに出た three.js の場面](images/zephyr-am62p-three-gl.jpg)

- 光の当たったノット（MeshStandardMaterial）、12 個の箱（MeshLambertMaterial）、格子が描かれ、ノットは回り続けた。
- 60 秒たつとアプリケーションが終わり、ボードは自分でリセットして Linux に戻った。
- 起動して間もない写真では、箱のまわりに横長の乱れが見えた。その後の写真にはない。原因は調べていない。

上の写真は、フレームを `glBlitFramebuffer` で提示していた版のものである。
同じ日に、GPU で描いて提示する版（下の Raspberry Pi 4 の項を参照）を動かし、シリアルのコンソールも記録した。
ランナーの判定は `verdict=done` である。

| 項目 | 値 |
| --- | --- |
| 速さ | 60 秒で 3068 フレーム。毎秒 52 フレーム前後 |
| `render()`（JavaScript） | 1 フレーム 13.0 ms |
| 提示（描画の完了待ちを含む） | 1 フレーム 5.8 ms |
| 最初の `render()`（シェーダのコンパイルを含む） | 329 ms |
| malloc の使用量 | 最大 26 MB |
| GL エラー、JavaScript の例外 | どちらも 0 |

`glBlitFramebuffer` を使っていた版の速さは、このボードでは測っていない。

### Raspberry Pi 4

2026-12-15 に、Raspberry Pi 4（Broadcom V3D 4.2）で `three-gl` を動かした。
YakoGL の `tools/board.sh pi4 run` でイメージを起動し、シリアルのコンソールを記録した。
このボードにはカメラがないので、画面は見ていない。

```
three-gl: host (74 ms: engine 6, Web APIs 68)
three-gl: three.module.js imported (147 ms)
three-gl: three.js r187, WebGL 2.0 (OpenGL ES 3.0 YakoGL), Broadcom V3D 4.2 (YakoGL), 1024x600
three-gl: first render() 356 ms
three-gl: programs 3, draw calls 14, triangles 3984, GL error 0
three-gl: 50.2 frames per second, slowest 26 ms, render() 3.7 ms a frame
three-gl: 2975 frames shown, 0 uncaught errors
three-gl: a frame took 16.0 ms to show after render() (board_show() 4.3 ms of it)
three-gl: malloc 20 MB in use, at most 25 MB
three-gl: PASS
```

- 60 秒のあいだ 2975 フレームを描き、GL のエラーも JavaScript の例外もなかった。YakoGL のランナーの判定は `verdict=done` である。
- malloc の使用量は最大 25 MB で、36 MB の領域に収まった。このときボード層が与える RAM は 144 MB だった。
- 最初の版は毎秒 5.4 フレームで、1 フレームに約 185 ms かかった。
  内訳を測ると、`render()`（JavaScript）は 3.7 ms、提示は 181.6 ms で、そのうち `board_show()` は 4.3 ms だった。
  残りの約 177 ms は、`glBlitFramebuffer` でのコピーとスワップの中にある。
  YakoGL の `glBlitFramebuffer` は、CPU が 1 画素ずつ変換する実装である（YakoGL の `src/gl/blit.rs`）。
- この結果を受けて、`EglWindowSurface` はコピーをやめ、ページのテクスチャを GPU で描くようにした。
  描画には、ページとテクスチャを共有する専用のコンテキストを使う。
  上の出力はこの版のもので、毎秒 50 フレーム前後になった。
  提示は 181.6 ms から 16.0 ms に減った。

ここまでの数値は、1024x600 の窓を画面のメモリへ転送していたときのものである。
2026-12-16 に、画面いっぱい（1280x720）の窓で、転送する構成と、画面が読むメモリへ直接描く構成を比べた。
どちらも 60 秒動いて合格し、GL のエラーはなかった。

| 1280x720 | 転送する | 直接描く |
| --- | --- | --- |
| 速さ | 毎秒 36 フレーム前後 | 毎秒 47 フレーム前後 |
| `render()`（JavaScript） | 3.7 ms | 3.6 ms |
| 提示 | 23.7 ms | 17.6 ms |
| そのうち `board_show()` | 6.2 ms | 0.1 ms |

### Armadillo-X2（i.MX 8M Plus、GC7000UL）

`three-gl` の three.js の場面が、Armadillo-X2 の HDMI の画面（1920x1080）に、毎秒 60 フレームで出た（2026-12-19、1 回、60 秒）。
画面は見ていない。確かめたのはコンソールの出力だけである。

| | |
| --- | --- |
| three.js | r187、WebGL 2.0（OpenGL ES 3.0 YakoGL）、Vivante GC7000UL |
| ウィンドウ | 1024x600、バッファ 3 枚、画面がその場で走査する（コピーなし） |
| 表示したフレーム | 3536（1 秒ごとの値の中央は 59.9、最初の 1 秒は 31.8） |
| `render()` | 1.1 ms（1 秒ごとの値で最も多いもの） |
| GL のエラー、捕まえられなかった例外 | 0、0 |
| V8 のページの置き場（ポインター圧縮あり） | 56 MB のうち最大 28 MB |
| malloc | 最大 8 MB |

バッファが 1 枚で、ウィンドウを画面にコピーする設定では、毎秒約 29.5 フレームだった（1 回。1 フレーム 34.6 ms のうち `board_show()` が 20.4 ms）。

YakoGL の main（acfa91071e）では、作業用の変更も追加の引数もなしで作れる。
YakoGL に Armadillo-X2 の登録が入り（cdb9312788）、その設定が `CONFIG_FPU_SHARING=y` になった（V8 は複数のスレッドで浮動小数点を使う）。
この YakoGL で `three-gl` を 1 回動かし、合格した（2026-12-20、毎秒 59.9 フレーム）。
Mapbox GL JS の地図（`src/map.js`）は、YakoGL 305930ebbb で合格した（同じ日、1 回、断られたプログラム 0 個、GL のエラーなし）。
それより前は、線のプログラムを GPU のコンパイラが断った（YakoGL の issue #29830）。
そのとき、地図もウィンドウも毎秒 29.5 だった。原因は GPU ではなく、次の 2 つだった（YakoGL の `gc_render_perf()` では、GPU が動いていたのは時間の 41%）。

- YakoGL の `board_show()` は、このボードでは画面がウィンドウを取るまで（最長で画面の 1 周期）待つ。
  GL スレッドがそこで待つと、ページの OpenGL ES の呼び出しを実行する時間がなくなり、ウィンドウが 2 周期に 1 枚になった。
  `CONFIG_SLINT_THREE_SHOW_THREAD=y`（このボードの設定に入れた）は、`board_show()` を画面のスレッドで呼ぶ。
  描くウィンドウの部分は、前の表示が終わってから使う。
  これで地図は毎秒約 43 になった（1 回、合格）。three.js の場面は毎秒 60.0 ウィンドウで合格した（1 回）。
- 残りは `glDrawElements` の CPU の時間である。線の描画が 1 フレームに 8 回あり、1 回に約 2.4 ms かかる（GL スレッドの 1 秒のうち 764 ms）。
  線のプログラムの 16 KiB の uniform ブロックを、描画のたびに写しているためである（AM62P で直したものと同じ。Vivante 側は YakoGL の issue #30030）。
  その修正（PR #30043）が入った YakoGL の main（81b545d259）で動かすと、地図は毎秒 59.6〜60.0 フレーム、ウィンドウは毎秒 60.0 で、合格した（1 回、断られたプログラム 0 個、GL のエラーなし）。
  GL スレッドが呼び出しを実行していた時間は、1 秒のうち 818 ms から 119〜136 ms になり、1 ms 以上かかる `glDrawElements` はなくなった。

このボードの画面は見ていない（NanoKVM は、このイメージの絵を取り込めない）。

Streets の地図（「Canvas 2D と Streets」のページ。タイルはページのファイルの塊に入れる）は、このボードで最後まで動くが、合格しない（2026-12-20）。

初めは、起動して約 3 秒で V8 が `Fatal process out of memory: Zone` で止まった（1 回、YakoGL 81b545d259）。
イメージが使える RAM は 256 MB で、これは Linux が kexec のために空けてある領域の大きさである。
Streets は AM62P で、V8 のページの置き場を 104 MB まで、malloc を 58 MB まで使った。
このボードの設定は、置き場が 72 MB、malloc の領域が 24 MB で、それでイメージは 256 MB のうち 240 MB を占めた。

| 256 MB の中身（Streets のイメージ） | 大きさ |
| --- | --- |
| V8 のページの置き場 | 72 MB |
| V8 のコードの領域 | 24 MB |
| malloc の領域 | 24 MB |
| カーネルのヒープ | 8 MB |
| YakoGL の固定の領域（描画の状態 31 MB、コンテキスト 9 MB、プログラム 4 MB、シェーダーのコンパイラ 5 MB） | 約 50 MB |
| プログラムのコード | 25 MB |
| 読むだけのデータ（うち Streets のタイルとフォントが約 22 MB） | 28 MB |

次の 2 つで、256 MB に入った。

- V8 の表が、使う分だけ実メモリを取る（上の「ポインター圧縮」、パッチ 0013）。
- YakoGL の描画の状態が 32.8 MB から 0.57 MB になる（YakoGL の e85034d900）。

置き場を 72 MB、malloc の領域を 64 MB にして作ると、イメージは 250 MB で、60 秒の最後まで動いた（1 回）。
この割り当ては、ボードの設定（`zephyr/slint-three/boards/armadillo_x2_mimx8ml8_a53.conf`）に入っている。
簡単な地図は、この設定と YakoGL の e85034d900 で毎秒 58.6〜59.2 フレームで合格した（イメージは 227 MB、1 回）。
置き場の最大は 54 MB、malloc の最大は 43 MB だった。
置き場を 92 MB、malloc を 44 MB にした 1 回は、約 7 秒で malloc が尽きて止まった（そのとき置き場は 55 MB）。

合格しない理由は 2 つで、どちらも YakoGL の側である。

- ラベルのプログラム（Mapbox の `symbol` の頂点シェーダー）を、GPU のコンパイラが断る（`LoadBalancingTempsUnmeasured { num_out: 8, temps: 20, temps_max: 16 }`）。
- 遅い。地図は毎秒 3〜4 フレーム、ウィンドウは毎秒 10〜12 である。
  GL スレッドは 1 秒のうち 430〜660 ms を呼び出しの実行に使い、そのほとんどが 1 ms 以上かかる `glDrawElements` である（毎秒 132〜153 回、合わせて 380〜605 ms。1 回の実行）。
  Slint のウィンドウの描画も、平均 17 ms かかる（`src/map.js` では 3.8 ms）。
  YakoGL の `gc_render_perf()` と、線の層を 9 秒ずつ隠すページで分けると、次のとおりだった（1 回）。

| 隠した層 | 線の描画と頂点番号（1 フレーム） | 地図のフレーム（毎秒） | GPU が動いていた時間（1 秒のうち） | GPU への投入（毎秒） | GPU を待った時間（1 秒のうち） |
| --- | --- | --- | --- | --- | --- |
| なし | 39〜51 回、24.6 万〜30.5 万 | 1〜3 | 480〜673 ms | 18〜57 | 58〜199 ms |
| 道路の塗り | 34.5 回、16.0 万 | 4〜5 | 600〜661 ms | 35〜51 | 195〜397 ms |
| 道路以外の線 | 11.6 回、14.3 万 | 5〜6 | 834〜885 ms | 18〜22 | 592〜648 ms |
| 線の全部 | 0 回 | 13〜23.5 | 402〜518 ms | 60〜73 | 0 ms |

  線があると GPU が上限になる（1 回の投入に 40〜46 ms）。線の頂点番号 1 つあたり数百 ns で、AM62P（約 60 ns）より 1 桁近く遅い。
  線を全部隠すと GPU は上限でなくなり（1 回の投入に約 7 ms、待ちなし）、残るのは `glDrawElements` の CPU の時間である（1 ms 以上の呼び出しが毎秒 161〜263 回、合わせて 284〜479 ms）。
  この CPU の時間は、描画の頂点番号の数に比例する。1 ms 以上かかった描画 40 回（何も隠さないとき）では、どのプログラムでも頂点番号 1 つあたり約 280 ns だった（1 万 9470 個で 5.4 ms、2 万 9442 個で 8.1 ms。1 回の実行）。
  描画の間にテクスチャの更新や設定の変更はなかった。`src/map.js` で見えなかったのは、描画が小さいからである。

YakoGL の 2 つの修正（PR #30207 は頂点番号を CPU で読まない、PR #30209 は線のシェーダーの命令を減らす。どちらも main にはまだない）を合わせて動かすと、次のようになった（1 回、不合格のまま）。

| 隠した層 | 地図のフレーム（毎秒）前 | 後 | 1 ms 以上の `glDrawElements`（毎秒）前 | 後 |
| --- | --- | --- | --- | --- |
| なし | 1〜3 | 2〜3.8 | 49〜123 回 | 13〜14 回 |
| 道路の塗り | 4〜5 | 6.7〜7 | 73〜134 回 | 22〜29 回 |
| 道路以外の線 | 5〜6 | 6.1〜7 | 108〜124 回 | 10〜18 回 |
| 線の全部 | 13〜23.5 | 28.5〜30 | 161〜263 回 | 67〜108 回 |

60 秒で、地図のフレームは 157〜166 から 425 に、ウィンドウは 1223〜1313 から 2379 に増えた。
線があるときは、GPU がほぼ動き続けている（道路以外の線を隠した相では、空きは 4〜5%）。
線を全部隠しても、1 フレームに 2〜4 回の描画が約 3 ms ずつかかる。

同じ YakoGL で、線のフラグメントシェーダーが単色を書くだけにした計測（頂点シェーダーは同じ）では、何も隠さないときの地図が毎秒 2〜3.8 から 13.5 になった（1 回。60 秒で 690 フレーム）。
線の GPU の時間の 3 分の 2 以上は、フラグメントの側にある。そのときも GPU はほぼ動き続けていて、残りは頂点の側と塗りの描画である。

残った遅い描画は 2 種類だった（1 ms 以上の 90 回を記録）。

- 74 回は、`GL_SHORT` の配列と `GL_FLOAT` の配列を両方使うプログラムの描画で、GPU を待たずに、頂点番号 1 つあたり約 1 µs の CPU の時間を使う。
- 16 回は、頂点番号 6 個の描画で、5〜15 ms のほぼ全部が GPU を待つ時間である。

74 回のほうは、色の属性が配列では `GL_FLOAT` 2 個で、シェーダーでは `vec4` で受ける「塗り」のプログラムだった。
YakoGL は、配列がシェーダーの入力より狭いとき、描画のたびに CPU で変換していた。
これを直す変更（YakoGL の PR #30218）を足すと、1 ms 以上の描画は毎秒 13〜47 回から 0〜3 回に減った（1 回）。
最初に止まった画面の色を 32×24 の点で読んで比べると、読めた 672 点の全部が変更の前と同じだった。
ただし、60 秒の地図のフレームは 425 から 454 で、ほとんど増えない。
このページを遅くしているのは GPU である。

線のフラグメントシェーダーのどこが重いかも分けた（どれも 1 回、60 秒の地図のフレーム）。

| 線のフラグメントシェーダー | フレーム |
| --- | --- |
| そのまま | 454 |
| ユニフォームブロックの同じ場所を 1 回だけ読む（YakoGL の PR #30216。上の 454 に入っている） | 425 → 425 |
| テクスチャーを読まない | 401 |
| `discard` をしない | 419 |
| 単色を書くだけ | 690 |

テクスチャーの読み出しも `discard` も、原因ではない。
ユニフォーム 9 個を定数にしても 412、`main()` の計算を半分ずつ外しても 438 と 429 で、変わらない（外した計算を YakoGL のコンパイラーが消していれば、の話である）。
遅くならないのは、補間された値（varying）を 1 つも読まない単色の版だけである。
線のフラグメントシェーダーは、約 11 個、25 成分の補間された値を読む。
ただし、原因は画素の数ではない（どれも 1 回）。

| 線の頂点シェーダーの最後に足した変更 | フレーム |
| --- | --- |
| なし | 454 |
| 線の幅を 20 分の 1 にする | 320 |
| 線の頂点を全部、画面の外に出す | 454 |
| 線の頂点を全部、画面の 1 点に集める | 401 |

線の画素が 1 つもなくても、同じだけ遅い。
時間は頂点の側で使われていて、それがフラグメントシェーダーが補間された値を読むかどうかで変わる。
頂点シェーダーが補間された値に定数を書くだけにしても、342 フレームで変わらない。
重いのは頂点シェーダーの計算ではなく、頂点ごとに運ぶ補間された値の数である。
YakoGL の担当によると、YakoGL は、フラグメントシェーダーが読む補間された値を 1 つずつ別の行（vec4）にして、頂点ごとに 15 行を GPU に持たせている。
GPU が頂点の出力に持てる行の数は決まっていて、行が多いと、同時に処理できる頂点が減る。
これを 8 行に詰める変更（YakoGL の PR #30252）を試した（どれも 1 回）。
そのままでは、線の頂点シェーダーが「確かめていない一時レジスターの数」として断られ、線が描かれない。
試し用の YakoGL でその上限を 16 から 20 に上げると、Streets のプログラムが初めて全部通り、ラベルも描かれて、60 秒の最後まで動いて合格した。
画面の色は、ラベルの分を除いて、詰める前と同じだった。
しかし、線のある場面は速くならなかった（何も隠さないとき毎秒 2.8 から 3.1）。
単色の線のフラグメントシェーダーが読む行の数を変えて測ると、行が増えるほど遅くなる（60 秒の地図のフレーム、どれも 1 回、5 行だけ 2 回）。

| 読む行の数 | フレーム |
| --- | --- |
| 0 | 554 |
| 1 | 528 |
| 3 | 462 |
| 5 | 414 と 433 |
| 本物のシェーダー（7 行のはず） | 303 |

1 行でも読むと急に遅くなる、という形ではない。
本物の線のプログラムは、詰めたあと 7 行（位置を入れて 8）になっている（YakoGL のコンパイラーをホストで動かして確かめた）。

詰めたあとの YakoGL で、線のある場面の地図の毎秒のフレームを比べた（道路の縁取り、道路の塗り、ほかの線を、順に隠した場面）。

| 線のシェーダー | 縁取り | 塗り | ほかの線 |
| --- | --- | --- | --- |
| 本物（3 回） | 2.8〜3.6 | 3.9〜4.4 | 4.0〜4.4 |
| 本物、線の幅を 20 分の 1 にする | 2.4 | 4.3 | 5.0 |
| フラグメントは単色（0 行）、頂点は本物 | 8.7 | 10.4 | 14.5 |
| フラグメントは単色、頂点は 19 命令（位置を行列に掛けるだけ） | 12.1 | 15.3 | 18.9 |
| 線を全部隠す | 20〜25 | | |

頂点シェーダーを 19 命令にすると、線のある場面は、線を全部隠したときに近づく。
本物の頂点シェーダーは 579 命令で、頂点 1 つごとに実行される（1 フレームに 13 万〜25 万の頂点番号）。
その分で 1 フレームに約 30〜50 ms、フラグメントと行の側でさらに約 130 ms かかっている。
Mesa のコンパイラー（etnaviv）は同じ頂点シェーダーを 506 命令にする。
YakoGL のコンパイラーの出来で 2 倍になるような差はなく、シェーダーそのものが長い。

初めは、頂点シェーダーの末尾に「位置と varying を上書きする文」を足して「ほとんど空にした」つもりで測り、単色のときと変わらなかったので「シェーダーによらない時間がある」と読んだ。
これは誤りだった。
YakoGL のコンパイラーは上書きされる前の計算を消さず、その頂点シェーダーは 594 命令のままだった。
YakoGL の小さなベンチマークでも、シェーダーが軽ければ頂点番号 1 つは 2〜19 ns で済む。
ラベルが描かれるようになってからは、線を全部隠しても GPU はほぼ動き続けている。

1 ms 以上かかる描画の呼び出しも、まだ残っている（1 回の実行で 119 個を記録した）。
どれも、呼び出しの中で GPU を 1 回待っているだけである（中央値は約 30 ms、最大 132 ms）。
6 個の頂点番号の描画、ラベルの描画、小さな塗りで、描画そのものは軽い。
前に溜まった線の描画を GPU が終えるのを待っている。

5 行の 1 回目は、約 20 秒で V8 が「Fatal process out of memory: Zone」で止まった（Streets がこれで止まったのは 2 回目で、約 20 回に 2 回）。
V8 の Zone（構文解析とコンパイラーの作業用）と ArrayBuffer は malloc から取る。
V8 がメモリー不足で止まるときに、malloc と置き場の使用量を 1 行ずつ出すようにした。
ラベルも描かれるようになった YakoGL では、10 回のうち 3 回止まり、その行が出た。
置き場は 72 MB の全部が使われ、58 個のブロックが malloc に回り、malloc も 64 MB のうち 63.9 MB まで使われていた。
V8 の行は「MarkCompactCollector: young object promotion failed」で、ごみ集めの途中で置き場からページが取れなかった。
ごみ集めを頼んだのは 3 回だけだった。
頼み方を上のとおり変えると、3 回とも最後まで動き、置き場の最大は 58〜63 MB、ごみ集めを頼んだ回数は 8〜9 回になった（地図のフレームは 338〜382 で、減っていない）。
3 回では、止まらなくなったとまでは言えない。

そのあと十数回のうち 1 回、別の止まり方をした。
V8 の行は「Zone」（解析やコンパイルの作業用メモリーで、malloc から取る）で、止まる 1 秒前に malloc の使用量が 14 MB から 40 MB に増えていた。
置き場は 72 MB のうち 49 MB で、一杯ではなかった。
malloc を何が使ったかは、まだ分かっていない。
見分けるために、毎秒の行と終わりの行に、ArrayBuffer の合計と、GL スレッドへ向かう途中の呼び出し（アップロードのデータを含む）の合計を出すようにした。
V8 が止まるときは、そのエンジンの Zone の使用量と ArrayBuffer の合計も出す。
いくつものエンジンが同時に止まると行が混ざって読めなかったので、最初の 1 つだけが出す。

2026-12-21 に、詰める変更（#30252）、狭い配列の変更（#30218）、実機で確かめた一時レジスターの上限（#30347）が YakoGL の main に入った（6b887c9743）。
試し用の変更なしの main で、Streets は 3 回とも最後まで動いて合格した（断られたプログラムは 0、GPU のリセットは 0）。

| | 1 回目 | 2 回目 | 3 回目 |
| --- | --- | --- | --- |
| 60 秒の地図のフレーム | 448 | 432 | 445 |
| 表示したウィンドウ | 2378 | 2386 | 2507 |
| 置き場の最大（72 MB のうち） | 58 MB | 57 MB | 57 MB |
| malloc の最大（64 MB のうち） | 50 MB | 55 MB | 46 MB |
| そのうち ArrayBuffer の最大 | 15 MB | 17 MB | 16 MB |
| そのうち GL スレッドへ向かう途中の最大 | 2 MB | 2 MB | 2 MB |

線のある場面の地図は毎秒 3〜6 フレームで、線を全部隠すと 26〜29 だった。速さは試し用の YakoGL のときと変わらない。
簡単な地図（`src/map.js`）は main で毎秒 59.8〜60.0 フレームで合格した（1 回、3580 ウィンドウのうち 3376 フレーム、置き場の最大 47 MB、malloc の最大 17 MB）。

malloc の山は、ArrayBuffer でも GL スレッドへ向かう途中のデータでもない。
2 回目の実行では、毎秒の行で malloc が 33〜37 MB の秒が 3 つあり、そのうち 2 つは ArrayBuffer が 5〜6 MB、途中のデータが 1〜2 MB だった（ふだんは malloc 13〜25 MB）。
その 2 つは、隠した層を戻した直後の 1 秒である。
残りは V8 の最適化コンパイラーの Zone である。
一時的な計測では、1 つのエンジンの Zone が 20 MB に達し、エンジンごとの最大の合計は 50 MB だった（ホストで最適化コンパイラーを止めると、エンジンごとの最大は 5〜8 MB に下がる）。
メッセージの複製のバッファーは最大 0.2 MB で、原因ではない。
そこで終わりの行に、V8 のコンパイラーの行（機械語の最大と、Zone の合計の最大）と、システムヒープの行を足した。
どちらも各エンジンがタスクの終わりに測った値の合計で、測るのは 50 ms に 1 回までである。

V8 の `--managed-zone-memory`（Zone を置き場から取る）は使えない。
Zone の区画は 8〜32 KB で、このフラグは区画ごとに 512 KB へ切り上げるので、同じ Zone が 16 倍以上の場所を取る。
ポインター圧縮ありでは置き場が満杯になると V8 は止まるので、置き場 72 MB では 5 秒で、100 MB（malloc 36 MB）でも約 18 秒で止まった。

malloc に回せるメモリを、実際の使用量で探した（YakoGL の main に PR #30778 を足したもの、60 秒と 240 秒の実行）。

| 領域 | 大きさ | 使用の最大 |
|---|---|---|
| 機械語の領域（`CONFIG_EWGL_V8_CODE_AREA_MB`） | 24 MB | 60 秒で 9〜10.5 MB、240 秒で 11.3 MB |
| システムヒープ（`CONFIG_HEAP_MEM_POOL_SIZE`） | 8 MB | 7.2 MB |

機械語の領域は小さくしない。
240 秒のあいだ最大は伸び続け、ホスト（毎秒 59 フレーム）では約 80 秒で 14.6 MB になった。
領域が一杯になると、V8 の JIT は止まらずにその関数の最適化をやめる（`Factory::CodeBuilder::TryBuild()`）ので、遅くなったことに気づけない。
残る候補は YakoGL の固定の表である（共有グループ 2 つ分の 8.77 MB のうち 1 つ分は使わない、プログラム 512 個分の 4.43 MB に対して Streets は約 60 個）。

malloc の領域は 2 つの方法で大きくできる。

- **枠の空きを使う**：イメージは 256 MB の枠のうち 250 MB で、約 12 MB が空いていた。YakoGL は実行時にイメージの外の RAM を使わない（YakoGL の担当がソースで確認）。malloc を 72 MB にするとイメージは 252 MB になり、枠の上に 4 MB が残る。これをボードの設定にした。Streets は 3 回とも合格し、malloc の最大は 46〜53 MB だった。
- **YakoGL の表を小さくする**：YakoGL の `yakogl_high_water()`（f1e38f5142 から）で測ると、Streets は共有グループ 2 個中 1 個、プログラム 512 個中 55 個、シェーダー 512 個中 38 個、テクスチャ 512 個中 284 個を使う。終わりの行にこの値を出す。`YAKOGL_MAX_PROGRAMS=128` でイメージは 8.4 MB、`YAKOGL_MAX_SHARE_GROUPS=1` でさらに 3.0 MB 小さくなる（YakoGL の PR #31138 と #31163、まだ main にない）。2 つとも使って malloc を 83 MB にしたイメージ（252 MB）は、Streets が 3 回とも合格した。

YakoGL の 2 つの設定を入れた実行は合わせて 18 回で、止まった回はない。
malloc の最大は 44〜64 MB で、64 MB に達した 3 回は、もとの 64 MB の領域なら止まっていた回である（そのときの Zone は 26〜32 MB）。

`YAKOGL_MAX_PROGRAMS` が YakoGL の main に入った（0c5c3895c8）ので、X2 のイメージはプログラムの表を 128 個分にし（`zephyr/slint-three/CMakeLists.txt`）、malloc を 80 MB にした。
この設定でも止まる回がある。
Streets の 15 回のうち 2 回が、約 57 秒で止まった（隠した線の層を全部戻した直後）。
そのとき malloc は 1〜2 秒で 14〜19 MB から 68 MB 以上になり、80 MB を使い切った。
2 回のうち 1 回は、V8 の最適化コンパイラーのスレッドを 1 本にした実行（`--concurrent-turbofan-max-threads=1`）で、止まったスレッドのエンジンの Zone は 3.5 MB だった。
つまり、この山は 1 つのエンジンの Zone だけでは説明できない。
ほかのエンジンの Zone か、V8 の外の何かが取っているはずだが、まだ分かっていない。
そこで、V8 がメモリを見つけられずに止まるときは、すべてのエンジンの Zone とヒープを 1 行ずつ出すようにした（それまでは止まったスレッドのエンジンだけだった）。

`YAKOGL_MAX_SHARE_GROUPS` も main に入った（bb82691204）ので、共有グループを 1 個にし、malloc を 83 MB にした。
この設定で、5 つの場面の Streets は 5 回とも合格した（malloc の最大 46〜58 MB）。
線の層を 5 秒ごとに全部隠して戻す場面を 240 秒流しても（戻すのは 24 回）、malloc の最大は 49 MB で、68 MB を超える山は出なかった。
層を戻すこと自体は、山の原因ではない。
毎秒の行には、各エンジンが最後に測った Zone の合計も出すようにした。
毎秒の行には、その 1 秒に GL スレッドへ渡した呼び出しとデータの量（KB）も出す。

山の原因は、用済みになった Maglev（V8 の中間の最適化コンパイラー）のジョブだった。
V8 が Zone の区画を取る所と返す所を一時的に差し替えて数えると、山の瞬間の Zone は 24〜39 MB で、ほぼ全部が `maglev-compilation-job-zone` という名前だった。
そのとき区画を持つ Zone は 120〜170 個あり、最大でも 2.8 MB、1 MB 以上は 2〜7 個だった。
つまり、大きな関数 1 つのコンパイルではなく、小さなジョブが多数残っている。
ホストでも、Maglev のコンパイルは 60 秒で約 3500 回あり、最長で 16 ミリ秒だった。
V8 は、コードを取り付け終えた Maglev のジョブ（Zone にグラフ全体を持つ）を、バックグラウンドのスレッドに渡して破棄する（`--maglev-destroy-on-background`、既定で有効）。
そのスレッドは、コンパイル待ちの関数がある間は破棄をしない（`src/maglev/maglev-concurrent-dispatcher.cc` の `JobTask::Run` は、コンパイル待ちの列が空のときだけ破棄の列を見る）。
地図を読み込む間はコンパイル待ちが途切れないので、用済みのジョブが溜まる。
TurboFan のスレッドを 1 本にしても止まったのは、このためである。
ランタイムは、V8 の既定値に `--no-maglev-destroy-on-background` を足した（`runtime/engine/v8/engine_v8.cpp`）。
ジョブは、コードを取り付けたスレッドでその場で破棄される。
生成される機械語は変わらない。
X2 の Streets（5 つの場面、60 秒）は 6 回とも合格し、malloc の最大は 33〜39 MB（足す前の 20 回余りは 44〜67 MB）、Zone の最大は 7〜10 MB、ページのフレームは 430〜498 枚（足す前は 442〜519 枚）だった。

V8 のパッチは、ホストの V8 にも当たるようにした（`tools/v8-patches.sh`。`tools/build-v8.sh` と `tools/build-v8-zephyr.sh` の両方が呼ぶ）。
Zephyr 用のパッチは Zephyr のツールチェーンでしか効かないが、Maglev の 2 つ（0014、0015）はどのビルドにも要る。

0015 は Maglev の誤りを直す。
Maglev は、定数での割り算 `x / c` を、マジックナンバーの掛け算と符号ビットの加算に置き換える。
足す符号ビットを、`c` が負のときも割られる数から取っていたので、結果が 1 ずれ、直後の検算（`x == 結果 * c`）で最適化を取り消していた（理由は「not int32」）。
インタープリターの記録は「小さな整数」のまま変わらないので、Maglev は同じコードをまた作り、取り消しとコンパイルを繰り返す。
Mapbox GL JS の `Pbf.readSVarint`（`(e + 1) / -2`）がこれに当たり、ベクタータイルの座標を 1 つ読むたびに通る。
ホストの Streets（200 秒）では、Maglev のコンパイル 5263 回のうち 840 回と、取り消し 1783 回のうち 920 回がこれだった（V8 の該当ファイルだけを差し替えた計測）。
上流の V8 の main は、`c` が負のとき商の符号ビットを足すように直っている。0015 はその 1 行である。
パッチを当てて作り直したホストの V8 では、`readSVarint` だけの再現ページで、Maglev が `readSVarint` をコンパイルするのは 1 回、「not int32」の取り消しは 0 回になり、合計は同じだった（正負が混ざる入力で 566 ミリ秒、足す前の版は 1274〜3909 ミリ秒）。
Streets（41 秒）でも「not int32」は 0 回だった。
基板ではまだ測っていない。

0014 は、2bf1e2b のフラグの代わりになるかを見るためのものである。
バックグラウンドのタスクが、破棄の列をコンパイル待ちの列より先に見る。
ホストの Streets（41 秒、ほかのビルドで混んでいる機械、5 回ずつ）では、バックグラウンドの破棄を有効にして Zone の最大が 10〜17 MB（16.8、10.3、13、10、12 MB）、エンジンのスレッドが取り付け以外に使った時間が 14〜86 ミリ秒だった。
フラグ（その場で破棄）では 11〜13 MB、104〜288 ミリ秒だった。
0014 では、コンパイルのスレッド（2 本）がどちらも長いコンパイルの途中だと、その間に用済みになったジョブは待つ。16.8 MB の回は、8.3 MB のジョブ 1 つとほかの 20 個だった。
基板はコンパイルが遅く、待つ時間が長いので、フラグを外すかどうかは基板で測ってから決める。それまでランタイムの既定はフラグのままである。
YakoGL の main（815c0a94ca、PR #30778 を含む）でも、さらに 10 回とも合格した（malloc の最大 33〜41 MB、Zone の最大 7〜12 MB、ページのフレーム 426〜518 枚で平均 473 枚、GPU のリセットは 0 回）。
線の層を隠して戻す場面の 240 秒も合格した（ページのフレーム 3146 枚、malloc の最大 36 MB、Zone の最大 12 MB）。
X2 のイメージは、シェーダーの表も 128 個分にした（`YAKOGL_MAX_SHADERS`、YakoGL 553e75b02a 以降。Streets が同時に持つのは 38 個で、イメージは 1.0 MB 小さくなる）。
終わりの行には、YakoGL 自身が malloc から取った量も出す（`yakogl_heap_stats`、YakoGL 8ac7937ba1 以降）。
Streets で最大 2051 KB、簡単な地図で 822 KB だった。
malloc の 83 MB の半分は Streets でも使われないが、その分を V8 のページの置き場に回しても得にならない。
置き場を 94 MB、malloc を 61 MB にすると（2 回）、置き場が詰まってヒープに回収を頼む回数は 7〜10 回から 1 回に減ったが、malloc の最大は 51 MB と 56 MB に増えた（ArrayBuffer が 15〜17 MB から 24 MB と 27 MB に増える。ArrayBuffer を解放するのもヒープの回収だからである）。
ページのフレームは 519 枚と 462 枚で、もとの設定の 10 回（426〜518 枚）と区別できない。
置き場を 80 MB、malloc を 75 MB にした 2 回は、回収を頼む回数が 4 回、malloc の最大が 36 MB と 35 MB、フレームが 502 枚と 486 枚で、これも区別できない。
そこで、置き場は 72 MB、malloc は 83 MB のままにした。
簡単な地図（`src/map.js`）は、YakoGL の main とシェーダーの表 128 個分で 60 秒に 3399 枚のフレームを描いた（置き場 94 MB の設定で 1 回。置き場の最大は 47 MB、malloc の最大は 18 MB）。
補間された値を足すだけのシェーダーは、GPU が応答しなくなり、YakoGL が約 2 秒ごとに GPU をリセットした（YakoGL の issue #30237）。
YakoGL は、この GPU で描画先がタイル形式でないとき、ステンシルと深度の判定をシェーダーの前に行わない。
そのため、タイルの外で捨てられる線の画素も、シェーダーを最後まで実行する。
ページの描画先は、Slint と共有するテクスチャーで、タイル形式ではない。
これが主な原因かどうかは、まだ確かめていない。

メモリーの余裕は小さい。
V8 のページのプールは 72 MB のうち 70〜72 MB まで、malloc は 64 MB のうち 48〜50 MB まで使う。
PR #30218 を足す前の YakoGL では、画面を読むページが「Fatal process out of memory: Zone」で 1 回止まった。

ログについては、YakoGL は 0ecbb83305 以降が要る。
それより前は、Zephyr の既定のログ（溜めて別のスレッドが出す方式）のままだと、最初の 1 行が出る前に止まった（issue #29811）。
YakoGL のボード層が、スレッドがまだない `PRE_KERNEL_1` で記録を書くときに `log_flush()` で眠り、スケジューラがアイドルスレッドなしで動いたためである。
上の表の実行は、回避策として `CONFIG_LOG_MODE_IMMEDIATE=y` で行った。
修正の後、既定のログのまま `three-gl` と `slint-three`（three.js の場面）を 1 回ずつ動かし、どちらも合格した（3537 フレーム、3531 ウィンドウ）。

イメージは、Armadillo Base OS から kexec で起動する（YakoGL の `tools/board.sh x2 run`、開発用の実行）。
`slint-three` も同じ日に動かした（各 1 回、60 秒、ウィンドウ 1024x600、ページ 704x504、バッファ 3 枚）。

| | three.js の場面 | Mapbox GL JS の地図（`src/map.js`） |
| --- | --- | --- |
| 判定 | 合格 | **不合格**（下） |
| 表示したウィンドウ、ページのフレーム | 3531、3211 | 3515、3249 |
| 最後の 1 秒のページのフレーム | 59 | 59 |
| ページの 1 フレームのスクリプト（最後の 1 秒） | 1.3 ms | 4.9 ms |
| V8 のページの置き場の最大（72 MB のうち） | 28 MB | 63 MB |

地図は速さは出ているが、線（道路）が出ない。
YakoGL の GC7000 のシェーダーのコンパイラが、Mapbox GL JS の `line` の頂点シェーダーを断るからである（`LoadBalancingTempsUnmeasured { num_out: 13, temps: 23, temps_max: 16 }`、YakoGL の issue #29830）。
実機で確かめた範囲を超えるレジスタの数のシェーダーを、YakoGL は GPU に渡さない。
最初の実行は、これを合格と判定した。ページはリンクできなかったプログラムなしで描き続け、GL のエラーも例外も出ないからである。
そこで `slint-three` と `three-gl` は、GPU のコンパイラが断ったプログラムの数（`Host::webglProgramsNotLinked`）を出し、1 つでもあれば不合格にする。
直した後の地図の実行は「2 programs the GPU's compiler refused」で不合格になり、`three-gl` は 0 で合格した。

### GPU と JavaScript を並列に動かす

ここまでの版では、GPU が描き終わるまで JavaScript が待ち、JavaScript の実行中は GPU が空いていた。
2026-12-16 に、次の 2 つを変えて重ねた。

- **ページが窓に直接描く**：それまでは中間のテクスチャに描き、別のコンテキストで窓に描き写していた。
  YakoGL は、別のコンテキストに切り替えるたびに GPU の完了を待つので、この形では重ならない。
  キャンバスと窓の大きさが同じで、窓が深度 24 ビットとステンシル 8 ビットを持ち、アルファの有無がページの指定と合うときは、窓をそのまま WebGL の描画先にする（`Surface::drawsIntoWindow()`）。
  条件が合わなければ、中間のテクスチャを使う。
- **窓を 3 枚にする**：1 枚を表示し、1 枚を GPU が描き、その間に JavaScript が次の 1 枚を用意する。
  スワップは 1 つ前のフレームだけを待ち、そのフレームを表示する（`EglWindowSurface::Target::pipelined`）。

どちらのボードも、60 秒動いて合格し、上限の毎秒 60 フレームに届いた。

| | 変更前 | 変更後 | `render()` | 提示 |
| --- | --- | --- | --- | --- |
| Raspberry Pi 4（1280x720） | 毎秒 47 フレーム前後 | 59.9 | 3.6 ms | 0.2 ms |
| Verdin AM62P（1024x600） | 毎秒 52 フレーム前後 | 59.7 | 12.9 ms | 0.1 ms |

表示されるフレームは、重ねた分だけ 1 フレーム遅れる。
AM62P のパネルをカメラで 3 回撮り、絵に乱れがないことを見た。
Raspberry Pi 4 の画面は見ていない。
表示の切り替えは画面の更新を待たないので、更新の途中の窓に次のフレームを描き始めることがありうる。

### Slint の画面に埋め込む

`slint-three` は、小さな計器盤の画面を Slint で描き、その中の `WebGLView` に three.js のページを出す。
`WebGLView` は Linux 版と同じ部品（`bindings/rust/slint/webgl.slint`）である。
ページの場面は `three-gl` と同じものを使う。

```sh
cmake -GNinja -B build-zephyr/slint-three -S zephyr/slint-three -DBOARD=verdin_am62p/am62p54/a53 \
    -DZEPHYR_MODULES="$YK_MODULES" -DPython3_EXECUTABLE=$WEST_PYTHON \
    -DSLINT_NOSTD_DIR=<no_std 版の Slint> -DNOSTD_PATCH_DIR=<no_std 版の femtovg と glow があるディレクトリ>
ninja -C build-zephyr/slint-three
```

ページの JavaScript は main スレッドで動き、OpenGL ES の呼び出しは命令の列に書き込んで GL のスレッドに渡す（[glthread.md](glthread.md)）。
YakoGL は OpenGL ES と EGL の呼び出しを 1 つのスレッドに限るので、画面、Slint のコンテキスト、Slint の描画も GL のスレッドで行う。
GL のスレッドは、ページの呼び出しの合間に、画面の速さ（毎秒 60 回）で Slint の画面を描く。
ページは自分のコンテキストでテクスチャに描き、Slint がそのテクスチャを部品の絵として描く（`runtime/platform/native/eglsurface.h`）。
フレームのテクスチャは既定で 4 枚で、ページのスクリプト、GL のスレッド、GPU がそれぞれ別のフレームを扱う（`CONFIG_SLINT_THREE_PAGE_FRAMES`）。
Raspberry Pi 4 では、GPU のメモリ（48 MB）に 4 枚目が入らないので 3 枚にする。

2026-12-18 に、Verdin AM62P で Mapbox Streets（英語）を、2026-12-16 までの方式（Slint とページを main スレッドで交互に描く）と交互に 2 回ずつ動かした。
YakoGL は #29237 を含むものである。

| | 交互に描く方式 | GL のスレッド |
| --- | --- | --- |
| Slint の画面（毎秒） | 29.2、29.5 | 60.0、60.0 |
| 地図の新しいフレーム（毎秒） | 29.2、29.5 | 31.5、31.4 |
| ページの 1 フレームのスクリプト | 33.7、34.1 ms | 25.4、25.3 ms |
| そのうち WebGL の呼び出し | 12.2、12.3 ms | 3.1、3.1 ms |

Slint の計器は、地図の重さによらず毎秒 60 回動くようになった。
地図は、スクリプトが 1 フレームに 22 ms ほどかかるので、まだ毎秒 60 フレームに届かない。
1 フレームの区切りは画面の更新に合わせるので、22〜25 ms のフレームは 2 回の更新ごと（毎秒 30）になる。
GL のスレッドの方式で、画素の検査（`src/check.js`）は AM62P と Raspberry Pi 4 で合格した。
Raspberry Pi 4 では、負荷の試験（`src/load.js`）もすべての段階を通った。

地図のスクリプトの時間の中身を、一時的なサンプリングプロファイラーで調べた（2026-12-18、AM62P、英語の Streets）。
V8 の CPU プロファイラーはシグナルでスレッドを止めるので、Zephyr では動かない。
そこで、別の CPU のスレッドが 1 ms ごとにページのスレッドを止め、割り込みがスタックに残したレジスタから、V8 の `GetStackSample()` で JavaScript のスタックを得た（Windows と macOS の V8 が、スレッドを止めてから使うのと同じ関数）。

- ページのスレッドの時間の約 94% は、Mapbox GL JS の JavaScript だった。
  ほとんどは最適化されたコード（TurboFan）と、V8 の組み込みの処理である。
- そのうち約 2 割は、多くの種類のオブジェクトを見たプロパティの読み出し（megamorphic のインラインキャッシュ）だった。
- ランタイムと Zephyr の分は小さい。計測用の UART への出力が約 2%、時計の読み取りが約 1%、ミューテックスが約 1% だった。
- ページのスレッドで脱最適化を繰り返す関数はなかった（開発機で `--trace-deopt` を使って確かめた）。

V8 は、1 か所のプロパティの読み出しが 5 種類以上のオブジェクトを見ると、型ごとの検査をやめて、全体で 1 つの表を引く。
Mapbox GL JS の uniform は 10 種類ほどのクラスなので、こうした場所が多い。
ランタイムは、追う種類を 16 まで広げる（`--max-valid-polymorphic-map-count=16`、`runtime/engine/v8/engine_v8.cpp`）。
AM62P で、フラグのほかは同じイメージを交互に動かした（定常状態の中央値）。

| V8 のフラグ | ページの 1 フレームのスクリプト | 地図の新しいフレーム（毎秒） |
| --- | --- | --- |
| 既定（4 種類） | 21.2 ms、21.6 ms | 31.5、31.0 |
| 16 種類 | 19.9 ms、20.4 ms | 33.0、32.8 |
| 32 種類 | 20.3 ms | 33.5 |
| `--homomorphic-ic` | 22.3 ms | 31.0 |

開発機では、差はばらつきの中だった（2.36 ms と 2.25 ms、交互に 3 回ずつ）。

V8 のポインター圧縮（3 章の「ポインター圧縮」）の有無だけが違うイメージを、AM62P で交互に 3 回ずつ動かした（2026-12-18、英語の Streets、最後の 40 秒の中央値）。
YakoGL は、描画ごとの処理を減らした変更（#29266 から #29274）がすべて入った main である。

| | 圧縮なし | 圧縮あり |
| --- | --- | --- |
| ページの 1 フレームのスクリプト | 20.0、19.7、20.2 ms | 15.6、16.7、16.4 ms |
| ページのフレーム（毎秒） | 35、34、34 | 37、37、37 |
| 置き場の最大（104 MB のうち） | 82、84、83 MB | 87、86、88 MB |

6 回とも合格し、画面の色の検査も通った。
スクリプトは約 2 割短くなった。
置き場の使用が増えたのは、256 kB より小さなブロックも置き場の 1 単位（256 kB）を使うからである。

日本語の Streets でも、交互に 2 回ずつ動かした（2026-12-19、ボードの既定の設定のイメージと、圧縮を切ったイメージ）。
スクリプトは 19.9、19.9 ms から 16.9、17.1 ms になり、置き場の最大は 82、83 MB から 84、84 MB になった。
4 回とも合格し、画面の色の検査も通った。

いまの速さを決めているのは、スクリプトではなく GPU の仕事の量である（2026-12-19、AM62P、英語の Streets、圧縮あり）。

- V8 が関数を最適化する段階を変えても、地図のフレームは変わらなかった。
  `CONFIG_SLINT_THREE_V8_FLAGS`（V8 に足すフラグ）だけが違うイメージを 1 回ずつ動かした（最後の 40 秒の中央値）。

  | V8 のフラグ | ページの 1 フレームのスクリプト | 地図の新しいフレーム（毎秒） |
  | --- | --- | --- |
  | なし | 16.0 ms | 38 |
  | `--invocation-count-for-turbofan=300 --invocation-count-for-maglev=50` | 15.8 ms | 35 |
  | `--no-maglev` | 16.6 ms | 36 |

  2 行目の実行の最後の数秒は、スクリプトが 11.9〜14.3 ms だったのに、地図は毎秒 35〜41 フレームだった。
- WebGL の呼び出しは 1 フレームに約 860 回で、時計の読み取りを含めて 2.8 ms だった（一時的な計測、1 回）。
  多い順に `drawElements`（1 回 3.3 µs）、`bindBufferBase`（1.7 µs）、`uniformMatrix4fv`（2.2 µs）である。
- YakoGL の HWPerf の記録では、地図が出てからの 2 秒とも、GPU は時間の 92% 動いていた（1 回、一時的な計測）。
  1 秒に、ジオメトリの処理（TA）が 137 回で 587 ms、画素の処理（3D）が 139 回で 643 ms だった。
  この計測を入れたイメージは 17 秒で GPU の停止の記録を残して止まったので、定常状態の値ではない。
  止まるのは計測のせいではなく、ページの TA の仕事が GPU のパラメーターバッファを使い切ったときの YakoGL の処理の不具合である（YakoGL の issue #29907）。
- TA と 3D は、別のフレームの分が重なって動く。毎秒 60 フレームには、どちらも 1 フレームに約 16 ms より短くなければならない（Slint の分も入れて）。
- 線の太さだけをほぼ 0 にした試験用のページでは、地図は毎秒 48 フレームになった（1 回、線のレイヤー 85 枚の `line-width` を 0.02 にした。頂点の数は同じである）。
  HWPerf の値から Slint の分を仮に引くと、ページの 1 フレームの TA は約 15 ms から約 9 ms に、3D も約 15 ms から約 9 ms になった。
  減った約 6 ms の TA は、線の三角形をタイルに振り分ける仕事で、三角形の数や大きさで決まる。
  残る約 9 ms は、線の頂点シェーダーとその出力（1 頂点 30 語）の仕事で、YakoGL のコンパイラが出すコードで決まる（YakoGL の issue #29215 など）。
  この試験の実行は、スクリプトが 14.4〜15.0 ms で、スクリプトの上限に近い。
- GPU の仕事を GL のコンテキストごとに分けて見た（2026-12-20、YakoGL 7326782484、1 回、Slint のウィンドウ 14 枚の間）。
  Slint の 1 ウィンドウは、TA が 0.2〜0.3 ms、3D が 2.6〜3.4 ms である。
  ページの 1 フレームは、たいてい 3 回に分かれて GPU に渡る（例：TA 11.9 ms と 3D 12.2 ms、TA 1.5 ms と 3D 2.0 ms、TA 10.0 ms と 3D 1.7 ms）。
  合わせると、ページの 1 フレームは TA が約 22〜23 ms、3D が約 14〜16 ms で、上の推定（約 15 ms）より TA が長い。
  ページの TA の仕事は間を空けずに続いていたので、地図のフレームを決めているのは TA である。
  3 回に分かれるのは、ページが描画の後に `clear` を呼ぶたびに、YakoGL がフレームを区切るためである（YakoGL の issue #29933）。
- TA の時間は、線の頂点の数で決まる（2026-12-20、YakoGL acfa91071e、試験用のページで線のレイヤーをグループごとに隠した。TA は HWPerf から、数はページで数えた。各 1 回）。

  | 隠したグループ | 線のプログラムの描画（1 フレーム） | 線のインデックス（1 フレーム） | ページの TA（1 フレーム） |
  | --- | --- | --- | --- |
  | なし | 49 回 | 約 34 万 | 約 22 ms |
  | 道路の縁取り（25 枚） | 35 回 | 約 22 万 | 約 14〜16 ms |
  | 道路の本体（46 枚） | 37 回 | 約 19 万 | 約 10〜11 ms |
  | その他の線（14 枚） | 16 回 | 約 18 万 | 約 15〜18 ms |
  | すべての線（85 枚） | 0 回 | 0 | 測っていない（地図は毎秒 56〜59 フレーム） |

  線のほかのプログラムは、1 フレームに約 72 回、インデックス約 10 万である。
  TA は描画の回数ではなくインデックスの数におよそ比例し、線のインデックス 1 個あたり約 60〜65 ns である。
  数はグループを切り替えた後の数秒で動くので、各段階の最後の値を書いた。TA は 1 件ずつの記録から読んだ値で、2 ms ほどの幅がある。
- 用済みの Maglev のジョブをその場で破棄する修正（`--no-maglev-destroy-on-background`、Armadillo-X2 の節）は、このボードの速さを変えない（2026-12-23、YakoGL bb82691204 に PR #30778 を足したもの、60 秒を 3 回）。
  地図は最後の 40 秒の中央値で毎秒 36.0〜36.6 フレーム（1 秒ごとの値は 29.9〜47.4）、ウィンドウは毎秒 59.6〜59.8、スクリプトは 1 フレーム 15.3〜16.0 ms で、修正の前（2026-12-21、毎秒 36.0、15.3 ms）と同じである。
  malloc の最大は 43〜44 MB（前は 46 MB）、Zone の最大は 8〜11 MB、ページの置き場の最大は 104 MB のうち 72〜73 MB（前も 73 MB）だった。
  このボードでは、用済みのジョブが X2 ほど溜まっていなかった。
- この YakoGL では、コンパイルしたシェーダーとプログラムを置く静的な領域（`CONFIG_YAKOGL_SHADERC_KEEP_BYTES`、既定は 1 MB）が Streets で足りない。
  1 MB のままだと `line` のシェーダーが断られ（`keep full`）、プログラムがリンクできず、地図は毎秒 1〜2 フレームになった（2 回）。
  このボードの Streets は最大 1,235,264 バイトを使うので（実行の終わりの `shaderc: keep high-water`、4 回とも同じ値）、ボードの設定で 2 MB にした。
- どのスレッドも CPU を使い切っていない（一時的な計測、各 1 回。10 秒ごとに各スレッドの実行時間を読み、1 つの CPU に対する割合で示す。起動から 30〜60 秒の 3 つの値）。

  | スレッド | YakoGL の既定（GPU を待つ間は回って待つ） | 割り込みで待つ（`CONFIG_YAKOGL_DRV_GPU_PVR_IRQ_WAIT=y`） |
  | --- | --- | --- |
  | GL スレッド | 84〜90% | 48〜50% |
  | main | 60〜62% | 60〜62% |
  | V8 のワーカーのスレッド（3 本の合計） | 9〜22% | 8〜21% |
  | 何もしていない時間（4 つの CPU の合計） | 225〜238% | 257〜278% |
  | 地図（毎秒、最後の 40 秒の中央値） | 36.4 | 35.9 |

  YakoGL は GPU の仕事の終わりを、既定では回って待つ（`driver/rust/src/gpu/pvr/render.rs` の待ちは 1 ms ごとの `k_busy_wait`）。
  割り込みで待たせると、GL スレッドの負荷は約 40 ポイント下がり、地図の速さは変わらなかった。
  つまり、GL スレッドの 84〜90% のうち約 40 ポイントは GPU を待っている時間で、GL スレッドの仕事そのものは 1 つの CPU の約半分である。
  CPU は 4 つのうち 2 つ以上が空いているので、スレッドを増やしても地図は速くならない。
  速さを決めているのは、上の表のとおり GPU の TA である。

Raspberry Pi 4 の Mapbox GL JS の地図（`src/map.js`）は、既定の設定（圧縮あり）と圧縮なしで 1 回ずつ動かし、どちらも合格した。
地図は毎秒約 58 フレームで変わらず、スクリプトは 3.0 ms から 2.8 ms に、置き場の最大は 72 MB のうち 56 MB から 62 MB になった。

Raspberry Pi 4 では、Streets のファイルを入れたイメージが RAM の領域に収まらないので、負荷の試験（`src/load.js`）で比べた（各 1 回、YakoGL は同じ main）。
どちらもすべての段階を通り、毎秒のフレームはどの段階も上限の 60 付近で変わらなかった。
1 フレームの `render()` は、メッシュの多い段階で短くなった（メッシュ 200 個で 3.2 ms から 2.8 ms、動かないメッシュ 100 個で 1.7 ms から 1.4 ms）。
置き場の最大は 72 MB のうち 58 MB から 62 MB になり、一杯になったことはなかった。

three.js の場面（`zephyr/three-gl/src/scene.js`）も、2 つのアプリケーションを 2 枚のボードで、圧縮なしと圧縮ありで動かした（2026-12-19、各 1 回、約 60 秒）。
8 回とも合格し、GL のエラーも、置き場が一杯になったこともなかった。
この場面はどれも画面の上限（毎秒 60）で動くので、毎秒のフレームに差は出ない。

| | 圧縮なし | 圧縮あり |
| --- | --- | --- |
| AM62P、`slint-three`：ページの 1 フレームのスクリプト | 1.4 ms | 1.3 ms |
| AM62P、`three-gl`：`render()`（1 秒ごとの値で最も多いもの） | 1.2 ms | 1.1 ms |
| Raspberry Pi 4、`slint-three`：ページの 1 フレームのスクリプト | 0.7 ms | 0.6 ms |
| Raspberry Pi 4、`three-gl`：`render()`（同上） | 0.4 ms | 0.4 ms |
| 置き場の最大（4 つとも同じ） | 24 MB | 28 MB |

AM62P の `slint-three` は、カメラの写真の色の検査が 2 回とも通った。
AM62P の圧縮ありの `three-gl` は、カメラの写真で場面が出ているのを見た。
Raspberry Pi 4 の画面は見ていない。

![Verdin AM62P のパネルに出た Slint の画面と、その中の three.js](images/zephyr-am62p-slint-three.jpg)

2026-12-16 に 2 枚のボードで 60 秒ずつ動かし、どれも合格した。
AM62P では、カメラで Slint の計器と three.js の場面が並んで出ているのを見た。
Raspberry Pi 4 の画面は見ていない。

| | Verdin AM62P | Raspberry Pi 4 |
| --- | --- | --- |
| 画面の大きさ | 1024x600 | 1280x720 |
| ページの大きさ | 704x504 | 960x624 |
| 毎秒のフレーム | 44 | 59.8（上限） |
| ページの JavaScript | 14.3 ms | 4.3 ms |
| Slint | 2.5 ms | 2.3 ms |
| コンテキストの切り替えで GPU を待つ時間 | 5.9 ms | 4.7 ms |

**Raspberry Pi 4 のテクスチャの変換**：V3D は、自分の並び（タイル）のテクスチャしか読めない。
初めはこの並べ替えを毎フレーム CPU がしていて、Slint の時間が 9.0 ms、画面が毎秒 55 フレームだった。
`CONFIG_YAKOGL_V3D_TFU=y` で GPU の専用回路に任せている。

**コンテキストの切り替えの待ち**：ページは画面の一部なので、窓に直接描く方法は使えず、1 フレームに 2 回コンテキストが替わる。
YakoGL は、そのたびに GPU の完了を待つ。
YakoGL の複製でこの待ちを外すと、待ちは 0.0 ms になり、AM62P は毎秒 57 フレームになった。
YakoGL の担当が原因を調べて直し、この直しは YakoGL 本体に入った（YakoGL の PR #29058）。
待ちが守っていたのは、コンテキストごとの「最後の描画先」の表で、テクスチャはコンテキストの間で共有されている。そこで、表を共有の単位で持つようにして、待ちをなくした。
待ちを外しても、Slint が描き途中のページを読まないことは、下の「ページの絵が正しく出ているかの確認」で確かめた。

**AM62P の JavaScript**：CPU は 1250 MHz で動いていた（上限は 1400 MHz）。
これは U-Boot の SPL が設定した値で（`Changed A53 CPU frequency to 1250000000Hz (U grade) in DT`）、Zephyr のイメージはそのまま引き継いでいた。
同じモジュールの Toradex の Linux は、周波数の表の最高の 1400 MHz で動かしている（速度グレードで有効な項目で、時間のほとんどを 1400 MHz で過ごす）。
2026-12-17 から、AM62P のイメージは `main()` の前に、デバイスマネージャ（TISCI）に 1400 MHz を求める（`zephyr/cpu-clock.c`、ボードの設定 `CONFIG_EWGL_CPU_CLOCK_HZ`）。
4 つのコアとも 1400 MHz を読み返した。
Slint の中の英語の Streets の地図（YakoGL は、交換の待ちを直した PR #29207 を入れたもの）では、ページのスクリプトのうち WebGL の外の時間が 21.1 ms から 19.6 ms に、Slint が 3.0 ms から 2.8 ms に減った（各 1 回）。
毎秒のウィンドウは 22.1 から 22.5 でほぼ変わらず、このとき律速は GPU である。
下の表の値は、1250 MHz のときのものである。
上の表は JIT なしの V8 の値で、ページの JavaScript だけで 14.3 ms かかっていた。
2026-12-16 に JIT 付きの V8 で同じイメージを動かすと、次のようになった（YakoGL は本体のまま）。

| Verdin AM62P | JIT なし | JIT あり |
| --- | --- | --- |
| `slint-three`：毎秒のフレーム | 44 | 59.4 |
| `slint-three`：ページの JavaScript | 14.3 ms | 2.1〜2.6 ms |
| `three-gl`：毎秒のフレーム | 59.7 | 59.9 |
| `three-gl`：`render()` | 12.9 ms | 1.5 ms |
| malloc の最大 | 26 MB | 39 MB |

どちらも 60 秒動いて合格し、GL のエラーはなかった。
`three-gl` は 1 回目の実行でシリアルの記録が空になり、判定が出なかった。同じイメージの 2 回目で上の結果を得た。1 回目の原因は分かっていない。

### ページの絵が正しく出ているかの確認

毎秒のフレーム数だけでは、Slint が描いたページの絵が正しいかは分からない。
ページが描き終わる前のテクスチャを Slint が読めば、二つのフレームが混ざった絵や、古いフレームの絵が出る。
`CONFIG_SLINT_THREE_PIXEL_CHECK=y` と、場面に `src/check.js` を指定したイメージ（`-DSLINT_THREE_SCENE=.../check.js`）は、これを画面のピクセルで確かめる。

- `check.js` は、フレームごとに一色でページ全体を塗る。色はフレームの番号で決まる。
- Slint が描き終えた窓を 4 回に 1 回 `glReadPixels` で読み、ページの部分が一色か、最新のフレームの色かを調べる。
- 二色が混ざった窓、古いフレームの窓、どのフレームの色でもない窓が 1 つでもあれば不合格にする。

2026-12-16 に、JIT 付きの V8 で 60 秒ずつ動かした結果は次のとおりで、どれも合格した。
YakoGL は、本体と、コンテキストの切り替えでの GPU の待ちを外した版（YakoGL の PR #29058）である。
「待ちなし（対照）」は、本体から待ちだけを外した版で、YakoGL の担当が比べるために作った。
「重い」は、1 フレームに 40 回描くページである。

| ボード | YakoGL | 読んだ窓 | 混ざった窓 | 古い窓 | 違う色の窓 | 毎秒の窓 |
| --- | --- | --- | --- | --- | --- | --- |
| Verdin AM62P | 本体 | 886 | 0 | 0 | 0 | |
| Verdin AM62P | PR #29058 | 891 | 0 | 0 | 0 | |
| Raspberry Pi 4 | 本体 | 873 | 0 | 0 | 0 | 59.0 |
| Raspberry Pi 4 | 待ちなし（対照） | 884 | 0 | 0 | 0 | 59.8 |
| Raspberry Pi 4 | PR #29058 | 886 | 0 | 0 | 0 | 59.9 |
| Raspberry Pi 4 | 待ちなし（対照）、重い | 719 | 0 | 0 | 0 | 48.8 |
| Raspberry Pi 4 | PR #29058、重い | 748 | 0 | 0 | 0 | 50.6 |

Raspberry Pi 4 では、本体のコンテキストの切り替えに 1 フレームで 2.7 ms（1.2 ms と 1.5 ms）かかり、待ちを外すと 0.0 ms になった。
待ちを外した対照でも、60 秒のあいだに崩れた絵は出なかった。
これは、この試験では競合が起きなかったことを示すだけで、待ちが要らないことの証明ではない。
malloc の最大は、どの実行も 33 MB だった。

### 負荷を上げたときの速さ

上の数値は、軽い場面のものである。
実際のアプリケーションがどこまで描けるかを見るため、負荷を段階的に上げるページ `zephyr/slint-three/src/load.js` を作った。
`slint-three` に `-DSLINT_THREE_SCENE=<リポジトリ>/zephyr/slint-three/src/load.js` を渡すと、計器盤の中のページがこれになる。
各段階を 3.5 秒ずつ描き、1 行ずつ結果を出す。
各段階の最初の描画（シェーダのコンパイルを含む）は、測定に入れない。

| 段階 | 内容 |
| --- | --- |
| meshes N | 動く箱を N 個。どれも自分の MeshStandardMaterial を持つ。部品の多いアプリケーションに当たる |
| still N | 動かない箱を N 個（行列の更新を止める） |
| instanced N | 1 つの InstancedMesh の中の N 個の箱を、ページが毎フレーム動かす |
| triangles N | およそ N 個の三角形からなる 1 つのメッシュ |

2026-12-16 に、Verdin AM62P（ページは 704x504）で測った値を、毎秒のフレーム数で示す。
上限は毎秒 60 フレームである。

| 段階 | JIT なし | JIT あり | JIT あり、YakoGL の修正 2 つ入り |
| --- | --- | --- | --- |
| meshes 10 | 41.7 | 41.9 | 59.5 |
| meshes 25 | 52.9 | 59.5 | 59.8 |
| meshes 50 | 33.6 | 58.2 | 59.2 |
| meshes 100 | 19.4 | 43.8 | 57.9 |
| meshes 200 | 11.0 | 30.2 | 36.9 |
| still 50 | 36.5 | 59.1 | 59.6 |
| still 100 | 21.5 | 47.1 | 59.3 |
| still 200 | 12.3 | 32.0 | 39.2 |
| instanced 100 | 50.1 | 58.3 | 59.6 |
| instanced 500 | 25.5 | 43.2 | 56.3 |
| triangles 10000 | 30.4 | 59.5 | 59.8 |
| triangles 50000 | 8.5 | 59.1 | 59.7 |
| triangles 200000 | 1.6 | 3.9 | 4.1 |
| GPU のリセット | 2 回 | 2 回 | 0 回 |

「JIT あり」の列から、下の「索引の修正」が入っている。5 万個の三角形の差は、ほとんどがこの修正による。

同じ日に、Raspberry Pi 4（ページは 960x624、JIT あり、YakoGL 本体 c8b8faaf68）でも測った。
この YakoGL 本体には、下のコンテキストの切り替えの直し（PR #29058）が入っている。
シェーダの後ろの余白の直しは PowerVR のためのもので、V3D には関係しない。

| 段階 | 毎秒のフレーム | 1 フレームの `render()` |
| --- | --- | --- |
| meshes 10 | 59.7 | 0.9 ms |
| meshes 25 | 59.9 | 1.5 ms |
| meshes 50 | 58.5 | 2.7 ms |
| meshes 100 | 57.9 | 4.8 ms |
| meshes 200 | 57.9 | 9.3 ms |
| still 50 | 59.6 | 2.4 ms |
| still 100 | 59.0 | 4.7 ms |
| still 200 | 57.3 | 9.3 ms |
| instanced 100 | 59.5 | 0.3 ms |
| instanced 500 | 49.9 | 0.4 ms |
| triangles 10000 | 59.8 | 0.3 ms |
| triangles 50000 | 59.7 | 0.2 ms |
| triangles 200000 | 24.2 | 39.3 ms（GL のエラーあり） |

GPU のリセットはなく、判定は合格だった。malloc の最大は 66 MB で、20 万個の三角形の段階で増える。
Raspberry Pi 4 は、200 個の箱でも毎秒 57 フレーム以上を保つ。1 回の描画の呼び出しは約 0.05 ms で、AM62P の約半分である。
instanced 500 では、`render()` は 0.4 ms だが毎秒 49.9 フレームに落ちる。
1 フレームの内訳では、ページと Slint の CPU の時間は合わせて約 3 ms で、窓を渡して画面に出す段階（`eglSwapBuffers` と画面の切り替え）が 16〜18 ms かかっていた。
行列のバッファを 3 つで回して、GPU が読み終えたバッファに書くようにしても、毎秒 49〜51 フレームのままだった。待ちの原因は、使用中のバッファへの書き込みではない。
`slint-three` が 1 秒ごとに出す V3D の仕事の時間（YakoGL の OSAL が記録する）で見ると、ページの描画の仕事が 1 回 17〜18 ms かかっていた。
YakoGL の担当が Mesa とシェーダのコードを比べると、YakoGL は「0 を掛ける計算」を省いていなかった（YakoGL の issue #29107）。
three.js は映り込みの光が 0 でもその項を計算させるので、Mesa より多くの命令を実行していた（237 命令と 175 命令）。
直した版（YakoGL の PR #29108）では、ページの描画の仕事は 12〜13 ms になり、毎秒 58〜59 フレームに戻った。
描いた絵は、直す前とバイト単位で同じだった（時間を止めた場面を読み出して比べた）。

「YakoGL の修正 2 つ」は次の 2 つである。
初めは YakoGL の作業用の複製に入れて測った。2026-12-16 にどちらも YakoGL 本体に入り、本体（06851fc9c3）で測り直して、表の値と 0.3 フレーム以内で一致した。

- **シェーダの後ろの余白**：GPU のリセットは、どれも最初のフレームで、シェーダのコードを置く領域の、割り当て済みの最後のページの次のページを GPU が読んで起きていた。
  `load.js` の MeshStandardMaterial のフラグメントシェーダは 4088 バイトで、ページの終わりの 8 バイト手前で終わる。
  USC（PowerVR のシェーダの実行部）は、プログラムの先の命令まで先読みする。
  Mesa の PowerVR のドライバは、このためにプログラムごとに 1 命令分（32 バイト）を余分に取る（`pvr_gpu_upload_usc()`）。
  YakoGL の複製で同じく 32 バイトを足すと、リセットはなくなった。
  軽い場面のシェーダは短いので、この問題に当たらなかった。
- **コンテキストの切り替えの待ちを外す**：上の「Slint の画面に埋め込む」の項のもの。

JIT と YakoGL の修正の後も、次の 2 つが残る。

- **描画の呼び出しの数**：AM62P では、meshes と still は、200 個で毎秒 40 フレームを下回る。
  動かない still 200 でも 1 フレームの `render()` は 19.4 ms かかり、1 回の描画の呼び出しに約 0.1 ms かかっている。
  Linux の PC で同じ 200 個を描いて内訳を測ると、1 フレームで YakoGL の描画の呼び出しが 1.16 ms（1 回 5.8 µs）、three.js の JavaScript が約 1.0 ms だった。Mesa では、同じ描画の呼び出しが 0.11 ms である。このランタイムの WebGL の層は、ほとんど時間を使っていない。
  YakoGL は、値だけが変わる描画でも、描くたびに GPU に渡す設定を組み直していた（YakoGL の issue #29062）。また、シェーダが使わない uniform を 5 つ「使っている」と報告するので、three.js はそれらも描くたびに送る。
  ボードでも比べた。同じ Raspberry Pi 4 の Linux で、Mesa の V3D のドライバを使って同じ `load.js` を動かすと、still 200 の `render()` は 3.9 ms だった。Zephyr と YakoGL では 9.0 ms なので、描画の呼び出し 1 回あたり約 27 µs 多い。three.js の JavaScript は同じなので、差は WebGL より下の GL の呼び出しにある。
  CPU の速さは、Zephyr では 1.5 GHz だった（YakoGL の issue #29110 の版が起動時に測った値）。Linux は最大 1.8 GHz まで上げるので、差の一部はこれによるが、大部分ではない。
  AM62P の A53 での割合は測っていない。
- **20 万個の三角形**：この段階の描画は、AM62P でも Raspberry Pi 4 でも `GL_INVALID_OPERATION` になる。
  頂点は 100647 個で、three.js は 32 ビットの索引（599136 個）で 1 回描く。ホスト用の YakoGL でも同じエラーが出る。
  YakoGL の担当が調べた原因（YakoGL の issue #29106）：YakoGL の GL の層は、どの GPU でも索引を CPU で 16 ビットに変換する。その途中で 0xFFFF を超える索引に当たると、描画をやめて `GL_INVALID_OPERATION` を返す。拒否した描画の数には入らない。
  Raspberry Pi 4 で、この段階のページの CPU の時間が 1 フレーム 39 ms に増えるのは、変換で索引を読み進めてから止まるためである。
  YakoGL は `GL_MAX_ELEMENT_INDEX` を 0xFFFFFF と報告しているので、これは YakoGL の不具合である。直るまでは、1 つのメッシュの頂点を 65536 個以下にする（メッシュを分ける）。
  三角形の数そのものの重さは、5 万個まで毎秒 60 フレームだったことしか分かっていない。

**索引の修正**：最初の測定では、5 万個の三角形で毎秒 8.5 フレームだった。
Linux で調べると、時間は YakoGL の `glDrawElements` が索引を全部 CPU で読み直すところにあった。
YakoGL は、プリミティブの再開（索引 0xFFFF などで図形を切る機能）が有効だと、描くたびに索引を読み直す。
WebGL 2 ではこの機能が常に有効なので、ランタイムは作るときに一度有効にしていた。
今のランタイムは、索引のバッファを調べた結果を使い、再開の印が範囲の中にあるときだけ有効にする（`runtime/webgl/webgl_v8.cpp`）。
`load.js` には印がないので、YakoGL は索引を読み直さない。

### Slint の画面の中の地図

`slint-three` に `-DSLINT_THREE_LIBRARY=mapbox` を渡すと、ページのライブラリが Mapbox GL JS のモジュール版になり、ページが `src/map.js` になる。
`src/map.js` は、東京の地図を出し、毎フレーム地図を回して、5 秒ごとに毎秒のフレーム数と 1 フレームの描画時間を出す。
地図のスタイルとデータは、`zephyr/map-quick/style.json` をページのファイルの塊に入れ、ネットワークを使わずに読む。
`-DSLINT_THREE_SCENE` を渡せば、別のページにできる。

Mapbox GL JS 3 は、アクセストークンがないと何も描かない（`docs/compatibility.md`）。
`-DSLINT_THREE_ACCESS_TOKEN_FILE=<ファイル>` で、`MAPBOX_ACCESS_TOKEN=` の行を持つファイルを渡すと、トークンがイメージに入り、ページの前にグローバル変数 `MAPBOX_ACCESS_TOKEN` に置かれる。
CMake はトークンを表示しない。
トークンの入ったイメージは、外に出さない。

AM62P での結果（2026-12-17、YakoGL 本体 037691460c、トークンあり、60 秒、カメラで地図を確かめた）。

| 項目 | 値 |
| --- | --- |
| 地図のフレーム | 毎秒 59.2〜59.3（画面の毎秒 60 が上限） |
| 地図の 1 フレームの描画（`renderstart` から `render` まで） | 7.2〜7.8 ms |
| Slint の 1 フレーム | 3.0 ms |
| V8 のページの置き場の最大 | 89 MB |
| malloc の最大 | 15 MB |
| 判定 | 合格、GL のエラーなし、GPU のリセットなし |

2026-12-16 の YakoGL 本体では、同じ地図が毎秒 31.6 フレーム、1 フレームの描画 27 ms だった。
ページの GL の関数をすべて包んで測ると（一時的な計測）、1 フレーム 29.5 ms のうち 23 ms が `drawElements` の中で、そのほとんどは線を描くプログラムの描画だった（1 フレームに約 8 回、1 回あたり約 2.6 ms）。
面と背景を描くプログラムの描画は、1 回あたり約 0.09 ms だった。
線の描画の時間は、インデックスの数にもバッファの大きさにもほとんど比例しなかった。

YakoGL の描画の段階ごとの時間を測ると、線の描画 1 回の 2.67 ms のうち 2.48 ms が uniform を用意する段階だった。
線のプログラムには、16 KiB の uniform ブロック（`vec4` が 1024 個）がある。
YakoGL は描画のたびに、このブロックを GPU のメモリから 1 語ずつ写していた。
AM62P では、このメモリを CPU はキャッシュせずに読むので、1 語ごとにメモリまで行く。
YakoGL の PR #29149 は、シェーダーがバッファから直接読むようにした。
これで線の描画 1 回は 0.19 ms（uniform の段階は 0.007 ms）になり、地図は上の表の値になった。
この直しは YakoGL 本体に入った（037691460c）。

Raspberry Pi 4 では、YakoGL の main が Mapbox GL JS の線のプログラムを断る（長い uniform 配列を実行時の添字で読む、YakoGL の issue #29117）。
その修正の PR #29127 を使うと、地図は毎秒 58 フレーム、1 フレームの描画 8.7 ms、GL のエラーなしで 60 秒動き、判定は合格だった（2026-12-17）。
このボードにはカメラがないので、絵は確かめていない。

### Slint の画面の中の Streets

Mapbox の Streets（`streets-v12`、134 枚のレイヤー）を、上の地図と同じ位置と回転で Slint の画面の中に出した。
スタイル、タイル、文字のグリフは、開発機でネットワークから一度読んで、ページのファイルの塊に入れた。
これは Mapbox のデータなので、リポジトリには入れていない。
ページは `src/map.js` を元にした一時的なもので、Mapbox への要求をファイルの塊に向ける。
日本語のラベルは Mapbox GL JS の `language: "ja"` で出し、フォントには Noto Sans CJK を入れた。

AM62P での結果（2026-12-18、YakoGL 本体 635cd08d98、CPU 1400 MHz、JIT あり、`-DSLINT_THREE_MEASURE_WEBGL=ON`、60 秒、各 1 回）。
値は、ページが始まって 15 秒より後の中央値である。

| 項目 | 英語のラベル | 日本語のラベル |
| --- | --- | --- |
| 毎秒のウィンドウ | 27.8 | 26.9 |
| 地図のフレーム | 毎秒 27.0 | 毎秒 27.2 |
| ページの 1 フレームのスクリプト | 32.6 ms | 33.7 ms |
| そのうち WebGL の呼び出しの中 | 12.7 ms | 13.0 ms |
| Slint の 1 フレーム | 2.8 ms | 2.8 ms |
| 最初に読み終えるまで（`idle`） | 6.9 秒 | 7.8 秒 |
| V8 のページの置き場の最大 | 83 MB | 83 MB |
| malloc の最大 | 22 MB | 24 MB |
| 判定 | 合格、GL のエラーなし、GPU のリセットなし | 合格、GL のエラーなし、GPU のリセットなし |

カメラで、道路、水、公園、鉄道の線と、日本語のラベル（江東、東京港、羽田空港、大田、川崎、道路の名前）を確かめた。
この YakoGL には、フラグメントシェーダーの一時レジスタを減らす PR #29219 も入っている。
入れる前（4157ca6752）は、英語 26.8、日本語 26.3 だった（各 1 回）。

2026-12-17 の朝の YakoGL 本体では、毎秒 1.6〜2.6 フレームで、ラベルは描かれなかった（7 節の「Canvas 2D と Streets」）。
いまの YakoGL 本体では、ラベルも描かれる。
速さは、主に次の二つの PR で上がった。
英語のラベルの Streets で、YakoGL e81fa4a894 に PR を足して測った（2026-12-17、1400 MHz、各 1 回）。

| YakoGL | 毎秒のウィンドウ | 交換の待ち | GPU の仕事（1 ページのフレームあたり） |
| --- | --- | --- | --- |
| e81fa4a894 | 13.7 | 40.5 ms | 44.4 ms（時間の 65% が仕事中） |
| ＋ PR #29209（線のシェーダーの uniform の読み込みを減らす） | 17.1 | 30.2 ms | 測っていない |
| ＋ PR #29207（交換が前のフレームだけを待つ） | 22.7 | 0.1 ms | 37.5 ms（98%） |
| ＋ 両方 | 28.9 | 0.1 ms | 33.1 ms（96%） |

PR #29209 だけの行は、GPU の仕事を数えない別の実行の値である。

GPU の仕事の時間は、YakoGL の HWPerf の記録から、GPU のどれかの部分が動いていた時間を数えたものである（YakoGL の PR #29217 を足した一時的な計測）。
両方を入れると、GPU は時間の 96% 動いている。
したがって、いまの速さを決めているのは GPU の 1 フレームの仕事の量で、JavaScript でも Slint でもない。
CPU は先に進み、GPU がまだ使っている場所が空くのを、フレームの最初の描画の中で待つ（1 回 2〜9 ms、1 フレームにほぼ 1 回）。
YakoGL の描画の段階ごとの時間で見ると、この待ちは GL の段階ではなく、PowerVR の後段の中にあった。

## 7. 分かっている問題


- **共有ボードでの起動**：開発中の起動は、YakoGL の `tools/board.sh` が Torizon Linux から Zephyr へ kexec で移る。ボードの Linux が止まり、GPU のドライバ（`pvrsrvkm`）も外すので、共有しているボードでは使う人の了解が要る。
- **GL のオブジェクトの数**：YakoGL は、GL のオブジェクトを決まった数だけ持つ（バッファとテクスチャとシェーダーとプログラムが 512、フレームバッファが 256、レンダーバッファが 64。`src/gl/context.rs` の定数で、ビルドの設定では変えられない）。
  頂点配列だけは、16 個を超えた分をヒープに置き、4096 個まで作れる（`src/gl/vao.rs`）。
  それを超えると、作る関数が `GL_OUT_OF_MEMORY` を出し、ランタイムは WebGL の `INVALID_OPERATION` とともに、そのバッファを空として扱う。
  2026-12-17 に AM62P で、`tests/runtime/webgl/lost.js` の最初の試験（削除しないバッファとテクスチャを 2 万個ずつ作る）がこれで失敗した。ほかの 4 つの試験（コンテキストを失うことと取り戻すこと）は通った。
  AM62P で動かしている地図（`src/map.js` と `zephyr/map-quick/style.json`、7 枚のレイヤー）は、同時に生きているオブジェクトが最も多いときで、バッファ 66、テクスチャ 18、頂点配列 26、プログラム 7 だった（2026-12-17、開発機で create と delete の呼び出しを数えた）。
  Mapbox Streets（`streets-v12`、134 枚のレイヤー）を、同じ 1024x600 で東京の中心に出すと、最初に読み終えた時点（ズーム 15）でバッファ 1252、テクスチャ 32、頂点配列 235 だった（2026-12-17、開発機、ネットワークからスタイルとタイルを読んだ）。
  さらにズーム 16、別の場所、ズーム 13、ズーム 17 で傾き 60 度と動かすと、バッファ 6457、テクスチャ 178、頂点配列 1255、プログラム 42 まで増えた。画面から外れたタイルも、Mapbox GL JS がキャッシュに残すからである。
  バッファは最初の表示だけで 512 の 2.4 倍なので、YakoGL はバッファについて 512 を超えた分をヒープに置くようにした（PR #29186、YakoGL 本体 9d4626a5b7）。
  AM62P で、ページのファイルの塊に入れた Streets のタイルを東京で出すと（下の「Canvas 2D と Streets」）、生きているバッファが 574 まで増え、GL のエラーはなかった（2026-12-17、2 回）。
  これより前の YakoGL 本体（16116ded90）では、同じ地図で `glGenBuffers` が `GL_OUT_OF_MEMORY` を出した。
- **i.MX 8M Plus は Armadillo-X2 だけ**：上の「Armadillo-X2」のとおり、`three-gl`、`slint-three` の three.js の場面、Mapbox の地図（`src/map.js`）が毎秒 60 で動く。Streets の地図は YakoGL の main（6b887c9743）で合格するが、線のある場面は毎秒 3〜6 フレームである。Verdin iMX8MP 向けには `three-gl` がリンクできることだけを確かめた（実機では動かしていない）。
- **i.MX 8M Nano は未対応**：YakoGL の GC7000UL のバックエンドは、i.MX 8M Plus の GPU（rev 0x6204）でだけ作って試してある。Nano の GPU との違いは調べていない。
- **Raspberry Pi 4 の RAM**：JIT 付きの V8 は、イメージを約 11 MB 大きくし、malloc も多く使う。YakoGL のボード層が与える 144 MB には入らないので、`zephyr/snippets/ewgl-v8` が `slint-three` と `three-gl` の Raspberry Pi 4 のイメージの RAM を 256 MB にし、アプリケーションの `boards/rpi_4b.conf` が V8 のページの置き場と malloc の領域の大きさを決める（「V8 のページの置き場」）。
  RAM を増やすと、YakoGL の GPU 用の 48 MB の別名が、YakoGL のボード層が決めるカーネルのアドレス空間（256 MB）に入らなくなる。起動してすぐ `insufficient virtual address space` で止まる。そのため、このスニペットはアドレス空間も 512 MB にする（YakoGL の issue #29104）。
  malloc の領域が 36 MB のままだと、`slint-three` はページを始めたところで malloc が尽きた。成功した実行の malloc の最大は 33 MB で、領域の 36 MB より小さかった。V8 が位置を揃えて取るブロックの間に使えない隙間ができるためで、AM62P の地図で同じことを確かめ、ページの置き場を設けた（「V8 のページの置き場」）。
- **メモリ不足の知らせ**：C++ の `operator new` が malloc からメモリを得られないと、例外を受ける所がないので、Zephyr SDK の C++ ライブラリはメッセージなしで `abort()` を呼ぶ。Raspberry Pi 4 で上の malloc 不足を調べたとき、`abort()` の呼び出し元をたどって、これが分かった。`zephyr/out-of-memory.cpp` は、そのときに `out of memory:` で始まる行と malloc の使用量を出してから止める。`zephyr/runtime.cmake` を使うアプリケーションには自動で入る。
- **メモリ**：AM62P の A53 側の区画は 344 MB で、`slint-three` のイメージはそのうち約 280 MB を占める（フォントを入れると、その分だけ増える。Noto Sans と Noto Sans CJK で約 302 MB）。104 MB が V8 のページの置き場、24 MB が V8 の機械語の区画、64 MB が malloc の領域である。
- **終了後の異常終了**：`three-hello` で、`main()` が 0 を返した数秒後に、V8 のワーカースレッドが `abort()` を呼ぶことがあった。およそ 170 回の実行で 1 回だけ起き、原因はまだ分かっていない。
  メッセージは何も出なかった。V8 の検査の失敗ならメッセージが出るので、当時はメッセージを出せなかった abseil の致命的エラーか、C++ の例外による終了が疑わしい。
  呼び出し元を知るための診断（`zephyr/fatal-trace.c`）を入れてある。
  その後、診断を入れた版で 120 回、メモリ不足の知らせ（上記）も入れた 2026-12-16 の版で 200 回動かしたが、一度も起きていない。
- **影**：5 節のとおり、YakoGL のコンパイラが three.js の影のシェーダを拒否する。
- **Canvas 2D と Streets**：AM62P で Streets を出すと（2026-12-17、YakoGL 本体 9d4626a5b7、JIT あり、2 回）、最初の表示まで 8.8 秒かかり、その後は毎秒 1.6〜2.6 フレーム、1 フレームの描画は 380〜550 ms だった。
  記号と文字を描く `symbol` のプログラムはリンクに失敗し、ラベルは描かれなかった（YakoGL のコンパイラが、32 バイトちょうどの varying の名前 `v_gamma_scale_size_fade_opacity` を扱えなかった）。
  遅さのほとんどは線のプログラムの `drawElements` の中で、Mapbox GL JS の JavaScript ではなかった。
  数を YakoGL の担当に渡し、どちらも YakoGL の側で直った。いまの値は 6 節の「Slint の画面の中の Streets」にある。
