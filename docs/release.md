# リリースの手順

Rust の crate（`bindings/rust`）は、ビルド済みのライブラリを GitHub のリリースから取得する。
そのため、リリースでは「ライブラリのアーカイブ」「そのハッシュを持つ crate」「タグ」の三つをそろえる。
この文書は、その順序と確認の方法を示す。

## 配るもの

| もの | 場所 | 中身 |
| --- | --- | --- |
| ライブラリのアーカイブ | GitHub のリリース `v<版>` | `embedded-webgl-<版>-<ターゲット>.tar.gz`。`libembedded-webgl.so.0`、`icudtl.dat`、`LICENSES/` |
| crate | crates.io | ソースと `prebuilt.sha256`（アーカイブの SHA-256 の一覧） |

ターゲットは `x86_64-unknown-linux-gnu` と `aarch64-unknown-linux-gnu` の二つである。
crate のビルドスクリプト（`bindings/rust/build.rs`）は、crate の版とターゲットからアーカイブの名前を決め、`prebuilt.sha256` のハッシュと一致したものだけを使う。
したがって、crate を公開する時点で、同じ版のアーカイブがリリースに置かれていなければならない。

## 手順

1. 版を決める。
   `bindings/rust/Cargo.toml` の `version` を書き換える。
2. アーカイブを作る。

   ```sh
   tools/build-dist.sh x86_64 dist
   tools/build-dist.sh aarch64 dist
   ```

   V8 が未ビルドなら、ターゲットごとに 1 時間以上かかる。
   スクリプトは、できたライブラリが glibc 2.31 より新しいものを必要とする場合と、システムの C++ ライブラリを必要とする場合に失敗する。
   成功すると、アーカイブが `dist/` にでき、そのハッシュが `bindings/rust/prebuilt.sha256` に 1 行ずつ追加される。
3. アーカイブを確かめる。
   「確認の方法」の節を見よ。
4. `Cargo.toml` と `prebuilt.sha256` を commit し、タグ `v<版>` を付けて push する。
5. GitHub でリリース `v<版>` を作り、二つのアーカイブを添付する。

   ```sh
   gh release create v<版> dist/embedded-webgl-<版>-*.tar.gz --title v<版>
   ```

6. crate を公開する。
   `bindings/rust/Cargo.toml` の `publish = false` を消してから、`bindings/rust` で `cargo publish` を実行する。
   `cargo publish` は crate を単独でビルドして確かめるので、手順 5 が先に済んでいる必要がある。

同じ版のアーカイブを作り直した場合は、ハッシュが変わる。
公開済みの crate のハッシュは変えられないので、作り直すときは版を上げる。

## 確認の方法

### 古い系で動くこと

アーカイブを展開したディレクトリで、C のテストプログラムを動かす。
テストプログラムは `build-dist-<アーキテクチャ>` で `ninja ewgl-capi-test-shared ewgl-capi-icu-test-shared` を実行すると得られる。

```sh
LD_LIBRARY_PATH=<展開先> ./ewgl-capi-icu-test-shared
LD_LIBRARY_PATH=<展開先> ./ewgl-capi-test-shared <展開先>/icudtl.dat tests/page/order.html
```

ビルドした PC より古い glibc の系（コンテナや実機）で実行する。
2026-12-28 に、x86_64 のライブラリを Debian 13（glibc 2.41）のコンテナで確かめた。
このとき、ビルドした PC（glibc 2.44）向けの通常のビルドは、同じコンテナで読み込めなかった。
glibc 2.31 の系では確かめていない。
同じ日に、64 ビット Arm のライブラリを NanoPC-T6 の Linux（Armbian、Debian 13、glibc 2.41）で確かめた。
このボードにはフォントが 1 つも入っておらず、Canvas 2D で文字を描く検査だけが落ちた。
フォントのファイルを 1 つ `$HOME/.fonts` に置くと、40 件すべてが通った。

二つ目のテストプログラムには、ページのファイルを絶対パスで渡す。

### crate が単独でビルドできること

公開前の crate は、ハッシュを `prebuilt.sha256` に入れた状態で、次のように確かめられる。
`<場所>` は、アーカイブを `v<版>/` の下に置いた HTTP サーバーか、`file://` で始まるディレクトリである。

```sh
cd bindings/rust
EWGL_PREBUILT_URL=<場所>/v<版> cargo package --allow-dirty
```

`cargo package` は、公開される内容だけを別のディレクトリに取り出してビルドする。
リポジトリのビルド（`build/`）は使われない。

### 同じ手順で同じアーカイブになること

`build-dist-<アーキテクチャ>` を消して `tools/build-dist.sh` をもう一度実行し、アーカイブの SHA-256 が同じであることを見る。
2026-12-28 に、x86_64 について、同じ PC の同じディレクトリで 2 回ビルドして一致した。
別の PC や別のディレクトリでは確かめていない。

## アーカイブに入るライセンス

`tools/package-prebuilt.sh` が、ライブラリに入っているものの条文を `LICENSES/` に集める。

- このプロジェクト（MIT と Apache-2.0）
- V8 と、V8 が含む第三者のコード（ICU、zlib、abseil-cpp、libc++ など）
- ライブラリに入る Rust の crate（`runtime/rust` の依存。一覧は `LICENSES/crates/INDEX.txt`）

V8 の版を上げたときと、Rust の依存を変えたときは、展開した `LICENSES/` に不足がないかを見る。
