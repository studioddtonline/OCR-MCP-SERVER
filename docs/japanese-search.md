# 日本語全文検索

日本語全文検索は OCR-MCP-SERVER の `search_ocr` に必須です。実装は [OCR-SEARCH](https://github.com/studioddtonline/OCR-SEARCH) が所有します。MCP サーバー側は `search_ocr` ツールへの検索 API 接続、設定、認証境界だけを担当し、トークナイザー、専用 FTS5 インデックス、Worker、検索ロジックを重複実装しません。

## 1. ネイティブ拡張の導入

OCR-MCP-SERVER のプロジェクトルートで実行します。

```bash
npm ci
npm run japanese-search:install
npm run japanese-search:check
```

インストーラーは upstream の sqlite-vaporetto v0.4.0 を SHA-256 検証して導入します。Linux x86_64 / aarch64 に対応します。標準の導入先は次のとおりです。

```text
native/sqlite-vaporetto/libsqlite_vaporetto.so
```

モデル同梱版を利用するため、別途 Vaporetto モデルファイルを指定する必要はありません。ネイティブ拡張とモデルのライセンス通知は、導入先に保持してください。

## 2. 設定

`config/config.json` に以下を設定します。パスは絶対パスで指定してください。

```json
"japaneseSearch": {
  "enabled": true,
  "indexPath": "/absolute/path/ocr-japanese-search.sqlite",
  "extensionPath": "/absolute/path/ocr-mcp-server/native/sqlite-vaporetto/libsqlite_vaporetto.so",
  "busyTimeoutMs": 500
}
```

`indexPath` は OCR DB、OAuth DB、静的トークン DB と別ファイルにします。`enabled` は既定で `true` です。`false` にすると `search_ocr` は利用不可になり、標準検索だけで検索するフォールバックは行いません。enabled が `true` の場合、`indexPath` と `extensionPath` は設定検証で必須です。検索件数の上限は統合検索の `search.maxLimit` で設定します。旧 `japaneseSearch.maxLimit` は互換目的で読み取りますが、検索上限には使いません。

## 3. 専用インデックスの構築

OCR-SEARCH の Builder を呼び出します。MCP サーバーは設定ファイルを Builder に読ませず、すべてのパスを明示します。

```bash
npm run japanese-search:index -- \
  --database=/absolute/path/ocr.sqlite \
  --index=/absolute/path/ocr-japanese-search.sqlite \
  --extension=/absolute/path/ocr-mcp-server/native/sqlite-vaporetto/libsqlite_vaporetto.so \
  --busy-timeout-ms=500
```

Builder は元の OCR DB を読み取り専用で開き、一貫した読み取りスナップショットから専用 SQLite DB をステージングファイルへ構築します。Vaporetto で分かち書きした語を FTS5 unicode61 インデックスへ格納し、OCR 本文と表示用メタデータも専用 DB に保持します。元の OCR DB や `images_fts` は変更しません。

構築中は CPU とディスクを使用します。ロールバックジャーナルモードでは読み取りスナップショットが元 DB への書き込みを遅らせる場合があるため、初回構築や再構築は OCR の大量書き込みがない時間帯に行ってください。Builder はステージング DB の検証後に置き換えるため、構築失敗時は既存インデックスを維持します。

## 4. MCP サーバーの再起動

インデックス構築後に MCP サーバーを再起動します。`japaneseSearch.enabled` が `true` の場合、既存の `search_ocr` は OCR-SEARCH の `japanese.required: true` で初期化されます。日本語専用の MCP ツールは登録しません。設定が `false`、設定された index / 拡張ファイルが利用不能、または初期化に失敗した場合もサーバー自体は起動しますが、`search_ocr` は固定のエラーを返します。

OCR-SEARCH が専用 Worker でネイティブ拡張と Vaporetto を初期化します。モデル初期化は数秒以上かかる場合があります。Worker は FIFO で検索を処理し、起動・キュー待機・実行にそれぞれ上限を設けています。Worker の起動や tokenization に失敗した場合は検索要求がエラーになります。標準検索だけへのフォールバックはありません。MCP サーバーと他の OCR ツールは継続して利用できます。

Worker の起動 deadline は 180 秒です。起動前の Worker `error`、予期しない `exit`、起動 timeout は、検索要求または `OcrSearch.ready()` の待機がある場合に限り、共通の再起動予算（指数 backoff、最大 5 回）で復旧を試みます。`ready` 到達で再試行回数をリセットします。インデックスの読み込み・検証を示す `startup-error` は決定的な失敗として再試行しません。実行 timeout や `ready` 到達後の異常終了は起動時の再試行予算を消費しません。

`OcrSearch.ready()` は日本語 Worker が利用可能になるまで待機する API です。日本語検索が無効、または Worker を作成できていない場合は reject し、Repository の `close()` 後も reject します。MCP サーバーは起動時にこの API を await しないため、HTTP サーバーの起動はモデル初期化を待ちません。初回の日本語検索要求は、必要な場合に Worker の復旧を開始させる需要になります。

## 5. 検索仕様と鮮度

MCP サーバーは OCR-SEARCH の `japanese.required: true` を指定します。Worker の初期化・再起動・tokenization に失敗した場合、`search_ocr` はツールエラーを返します。OCR-SEARCH の bounded recovery は利用しますが、復旧できない場合に標準検索だけへ切り替えることはありません。

- 文字列 query は単一 term として扱います。AND / OR / NOT を使う場合は `search_ocr` の再帰 AST を指定します。
- 検索クエリは最大500 Unicodeコードポイントです。補助平面文字も1コードポイントとして数えます。
- `label` と `reviewed` のフィルターは検索時点の OCR DB の値に適用します。
- 結果の OCR 本文、ラベル、ファイル名、レビュー状態も現在の OCR DB から取得します。
- 候補 ID と BM25 順位は専用インデックスのスナップショットに基づきます。
- OCR レコードの追加や本文変更は自動でインデックスへ反映されません。新規レコードや変更後の本文を検索対象にするには再構築が必要です。
- インデックスを置き換えた後は MCP サーバーを再起動してください。実行中の Worker は既存の SQLite 接続を保持します。

日本語 index は Vaporetto による形態素・単語トークン検索です。`search_ocr` の各 AST term は標準 OCR index と日本語 index の双方で評価され、AND / OR / NOT は共通の AST 上で適用されます。日本語 index が無効または利用不能の場合、`search_ocr` はエラーになり標準検索のみでは継続しません。ページングは `search_ocr` の ID 順 `nextAfterId` / `afterId` に統一されます。MCP は OCR-SEARCH の required mode を使うため、日本語検索が利用できない要求を標準検索だけで完了させることはありません。

## 6. 再構築

OCR レコードの追加、OCR 本文の変更、レビュー状態の変更、または元 DB スキーマの変更後に再構築します。

```bash
npm run japanese-search:index -- \
  --database=/absolute/path/ocr.sqlite \
  --index=/absolute/path/ocr-japanese-search.sqlite \
  --extension=/absolute/path/ocr-mcp-server/native/sqlite-vaporetto/libsqlite_vaporetto.so
```

再構築後は MCP サーバーを再起動します。詳細な Worker ライフサイクル、統合検索入力、スナップショットの制約は [OCR-SEARCH の日本語検索ドキュメント](https://github.com/studioddtonline/OCR-SEARCH/blob/main/docs/japanese-search.md) を参照してください。
