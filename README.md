# github-poster-mcp (PoC)

エージェント別 GitHub identity のための投稿専用 MCP Worker。
設計の正本は the9ball/.dotfiles Issue #511（専用 App 主軸＋投稿専用 Worker、中継 Worker とは分離）。

## 構成

- GitHub App（PoC は Muse 用 1 つ）の秘密鍵は Cloudflare Worker の secret にのみ置く。
- エージェントは MCP (Streamable HTTP, POST /mcp) の tools/call で投稿を依頼するだけ。
  認証はエージェントごとの Bearer トークン (secret AGENT_TOKEN)。
- Worker が JWT (RS256) 署名 → installation token 発行 → GitHub API 投稿を行う。
  GitHub の秘密鍵は PKCS#1 形式で配布されるため、WebCrypto 用に PKCS#8 へ変換する
  ロジックを内蔵 (workers/muse/test/keyconv.test.mjs で検証済み)。
- ガード: 投稿先リポジトリは ALLOWED_REPOS の allowlist 制。Muse 用 Worker のツールは
  コメント投稿、Issue / PR 作成、bot 名義コミット、ブランチ作成のみで、マージ・
  auto-merge・ブランチ削除は含まない。
  作成系ツールは task_id と関与したすべての AI の申告 (implemented_by / involved_ais) が
  必須で、本文末尾に固定書式フッターを自動付与する。申告は空白のみの値を拒否し、
  implemented_by が involved_ais に含まれることまで検証する (道具側での補完はしない)。
  PR 作成は常に Draft (draft: true 固定) で、Ready な PR は作成しない。
- bot 名義コミット (github_create_commit): GraphQL の createCommitOnBranch で作る。
  作者は App の bot で、署名は GitHub が付け Verified 表示になる。デフォルトブランチ
  へのコミットは拒否し、expected_head_oid (ブランチの現在の先端) が必須なので、
  先端が動いていたら上書きせず失敗する。Co-Authored-By トレーラーは申告
  (involved_ais、「名前 <メールアドレス>」形式) から道具側が生成し、author の bot
  本人は除く。呼び出し側がメッセージに Co-Authored-By 行を書いた場合は拒否する。
  ファイルモードの指定項目がないため、通常ファイル以外 (実行権限付きファイルの
  追加やモード変更) は拒否し、その場合は従来の push 経路を使う。コミットの追加
  しかできないので、履歴の整理は追加コミット + マージ時の squash で行う。
  ブランチ作成 (github_create_branch) は、既存ブランチにしか書けない
  createCommitOnBranch の前提として用意したもので、作成のみ (削除は含まない)。
- 監査ログ: 依頼元・repo・番号・コメント ID・task_id・時刻のメタデータのみ (本文なし)。
  AUDIT KV binding があれば永続化、なければ console ログ。

## コミット用クライアントスクリプト

コミットではファイルの全文を送る必要があるため、AI が内容を引数に書き写す
方式は採らない。`workers/muse/client/create-commit.mjs` (依存なしの Node) が、
ローカルのチェックアウトからファイルのバイト列を直接読んで Base64 化し、
ブランチの現在の先端を GitHub API で取得して github_create_commit を呼ぶ。
実行ビット付きファイル・シンボリックリンク・存在しない path があれば中止する。

```
POSTER_MCP_URL=<Worker の /mcp URL> POSTER_AGENT_TOKEN=<トークン> \
  node workers/muse/client/create-commit.mjs \
    --dir <チェックアウトのパス> --job <ジョブ JSON のパス> [--dry-run]
```

ジョブ JSON には repo / branch / メッセージ / 申告 / 対象 path の一覧を書く。
`--dry-run` では送信せず、送信内容の要約だけを表示する。MCP エンドポイントと
トークンは環境変数でのみ受け取る (プライベートリポジトリの先端取得には
GITHUB_TOKEN も使える)。

## ユーザー操作が必要な手順 (順番どおり)

### A. GitHub App の作成 (GitHub の画面操作)

1. GitHub の Settings → Developer settings → GitHub Apps → New GitHub App。
2. 値: Name = `the9ball-muse-agent` (作成済み: App ID 6405395、bot ユーザー ID 373914496)、Homepage URL = 適当な URL、
   Webhook = Active のチェックを外す (webhook なし)。
3. Permissions (Repository permissions のみ):
   - Contents: Read and write
   - Issues: Read and write
   - Pull requests: Read and write
   - Workflows: Read and write
   - Metadata: Read-only (自動で必須)
4. Create GitHub App。作成後に App ID を控える。
5. Private keys → Generate a private key で .pem をダウンロード (秘密鍵ファイル。
   チャットに貼らない。次の C で本人が直接 secret 登録する)。
6. Install App → 対象アカウントに、Only select repositories で the9ball/.dotfiles
   だけを選んでインストールする。

### B. Cloudflare 側 (案内時に実施)

1. Worker `github-poster-mcp` を作成し、workers/muse/ をルートディレクトリとしてデプロイする。
2. secret を登録する: GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY (A-5 の pem の中身) /
   AGENT_TOKEN (長いランダム文字列を生成して登録。Muse 側の MCP 接続設定にも同じ値を使う)。
3. 必要なら監査ログ用 KV namespace を作り、wrangler.toml の binding を有効化する。

### C. 疎通確認 (Muse が実施)

- GET /health の確認、MCP initialize / tools/list の確認。
- テスト用 Issue へ github_post_comment で投稿し、投稿者が App の bot 名義に
  なっていることと、監査ログが残ることを確認する。

## 未決・PoC の範囲外

- 複数 App / 複数エージェント対応 (トークン→App の対応表化)。
- レビュー提出 (Reviews API) ツール等の追加。
- Dot 用 Worker への作成ツール (Issue / PR) の展開 (R2 対応後)。
- 中継用 Worker (Issue #475) とは分離したままにし、共通部品は将来このリポジトリ
  (本番化時は the9ball/.dotfiles の tools/ へ移設) で共有する。
