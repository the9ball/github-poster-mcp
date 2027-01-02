# github-poster-mcp (PoC)

エージェント別 GitHub identity のための投稿専用 MCP Worker。
設計の正本は the9ball/.dotfiles Issue #511（専用 App 主軸＋投稿専用 Worker、中継 Worker とは分離）。

## 構成

- GitHub App（PoC は Muse 用 1 つ）の秘密鍵は Cloudflare Worker の secret にのみ置く。
- エージェントは MCP (Streamable HTTP, POST /mcp) の tools/call で投稿と
  対応範囲の照会を依頼する。認証は Worker ごとに異なり、Muse 用 Worker は
  Bearer トークン (secret AGENT_TOKEN)、dot 用 Worker は OAuth 2.1
  (上流は GitHub OAuth で、許可する GitHub ログインは the9ball のみ)。
- Worker が JWT (RS256) 署名 → installation token 発行 → GitHub API 投稿を行う。
  GitHub の秘密鍵は PKCS#1 形式で配布されるため、WebCrypto 用に PKCS#8 へ変換する
  ロジックを内蔵 (workers/muse/test/keyconv.test.mjs で検証済み)。
- ガード: 読み書きの対象は GitHub App のインストール範囲に限定する。Muse 用 Worker のツールは
  コメント投稿、Issue / PR 作成、bot 名義コミット、ブランチ作成、本文更新
  (Issue / PR)、Ready / Draft 切り替え、Issue クローズ、コメント編集
  (自 App の bot の投稿のみ)、PR クローズ、ブランチ削除 (先端 OID 照合つき)、
  ラベル付与・取り外し、ラベル作成、PR の base 変更 (現在の base との照合つき)、
  ブランチマージ (デフォルトブランチを取り込み先にせず、先端 OID の照合つき)、
  ブランチ先端の force 更新 (先端 OID の照合つき、デフォルトブランチを除く)、
  PR Conversation の bot コメントの折り畳み / 解除
  と、読み取り専用ツール (Issue / PR の取得、コメント一覧、PR のチェック要約、
  ファイル内容の取得、ブランチ先端の照会、Actions の実行一覧・詳細・
  ジョブログの取得、対応範囲の照会
  github_get_capabilities) のみで、PR のマージ・auto-merge は含まない。dot 用
  Worker のツールはコメント投稿、Issue / PR 作成、bot 名義コミット、ブランチ作成、本文更新 (Issue / PR)、Ready / Draft 切り替え、
  Issue クローズ、コメント編集、PR クローズ、ブランチ削除、ラベル付与・取り外し、
  ラベル作成、PR の base 変更、ブランチマージ、ブランチ先端の force 更新、PR Conversation の bot コメントの折り畳み / 解除と
  読み取り専用ツールであり、Muse と同じ全 30 ツールを公開する (ラベル作成は
  運用ラベルの作成であり、リポジトリ設定の変更ではないため、書き込み系ツールと
  同様に両 Worker へ実装する)。照会が返すのは インストール対象と公開ツールの一覧
  であり、操作の認可や GitHub App のインストール権限を付与・保証するものではない。
  作成系ツールのうち Issue / PR 作成は task_id と関与したすべての AI の申告
  (implemented_by / involved_ais) が必須で、本文末尾に固定書式フッターを自動
  付与する。申告は空白のみの値を拒否し、implemented_by が involved_ais に
  含まれることまで検証する (道具側での補完はしない)。bot 名義コミットも同じ
  申告が必須だが、フッターではなく申告から Co-Authored-By トレーラーを生成
  する (後述)。ブランチ作成は task_id のみ必須で、申告とフッターはない。
  PR 作成は常に Draft (draft: true 固定) で、Ready な PR は作成しない。
- Dot の Issue / PR 作成は Muse と同じ申告・固定書式
  フッターを用い、既存の GitHub App インストールトークンで作成する。
  PR は常に Draft で、head / base は対象リポジトリ内のブランチに限る。
  OAuth スコープ・App 権限・インストール対象に変更はない。作成した Issue / PR の
  ID・番号・URL・投稿者を返し、監査ログには本文を残さず OAuth ログインと
  申告を含むメタデータを記録する。通信失敗・5xx・作成結果を確認できない応答では
  二重起票を避けるため、再試行前に Issue / PR 一覧を確認する。
  コメント投稿も他の書き込みと同じ結果不明・5xx 時の確認案内と
  監査ログの tool / OAuth ログイン記録を適用する。
- bot 名義コミット (github_create_commit): GraphQL の createCommitOnBranch で作る。
  作者は App の bot で、署名は GitHub が付け Verified 表示になる。デフォルトブランチ
  へのコミットは拒否し (完全修飾名 refs/heads/... の別表記も受け付けない)、
  expected_head_oid (ブランチの現在の先端) が必須なので、先端が動いていたら
  上書きせず失敗する。Co-Authored-By トレーラーは申告 (involved_ais、「名前
  <メールアドレス>」形式) から道具側が生成し、author の bot 本人 (名前とメール
  アドレスが正確に一致するもの) だけを除く (他の bot の関与は残す)。呼び出し側が
  メッセージに Co-Authored-By 行を書いた場合は拒否する。1 ファイルの上限は
  デコード後 1 MiB、追加ファイル内容の合計は 8 MiB (両 Worker 共通)。
  合計制限は GraphQL 送信用の再シリアライズの負荷を抑えるためで、
  受信 JSON のパース前のサイズ制限ではない。ファイルモードの指定項目がないため、
  通常ファイル以外
  (実行権限付きファイルの追加やモード変更) は拒否し、その場合は従来の push
  経路を使う。なお Worker が直接呼び出しで保証できるのは申告された入力の検証
  までで、ブランチの現在の tree に対するモード変更の検出はできない (モードの
  比較は後述のクライアントが git の tree 同士で行う)。コミットの追加しか
  できないので、履歴の整理は追加コミット + マージ時の squash で行う。
  ブランチ作成 (github_create_branch) は、既存ブランチにしか書けない
  createCommitOnBranch の前提として用意したものである。削除は後述の
  github_delete_branch (先端 OID 照合つき) で別途行う。
- 本文更新 (github_update_issue_body / github_update_pull_request_body): タイトルと
  本文のどちらか、または両方を更新する。ほかの更新や申告が失われる事故を防ぐため、
  更新前の内容との照合を必須にする。本文を変える場合は現在の本文の SHA-256
  (expected_body_sha256)、タイトルを変える場合は現在のタイトルの SHA-256
  (expected_title_sha256) を渡し、一致しなければ更新しない。現在の本文に作成時の
  全 AI 申告フッターがある場合、新しい本文にも同一のフッターがそのまま残って
  いなければ拒否する。フッターの認識は改行コードの違い (CRLF) を吸収し、本文中で
  最後に現れる固定書式ブロックを対象とするため、フッターの後ろに追記がある本文
  でも保護は外れない。マーカーがあるのにブロックとして認識できない場合は、保護
  を外さず拒否する (fail-closed)。マーカーの行の判定では前後の空白と行頭の引用
  記号を取り除くため、字下げや引用が付いたマーカーの行も fail-closed の対象に
  なる。対象種別 (Issue 用 / PR 用) を取り違えた呼び出し
  も拒否する。
  更新は PATCH の応答が対象そのものを返し、要求したタイトル・本文と一致する
  ことを確認してから成功とし、確認できない応答は結果不明として扱う (成功の
  監査ログも書かない)。なお照合 (GET) と PATCH の間に他経路の更新が入る競合は、
  REST に条件付き書き込みがないため防げない残存リスクとして受け入れる。
- Ready / Draft 切り替え (github_set_pull_request_draft): draft: false で Ready 化、
  draft: true で Draft へ戻す (GraphQL の markPullRequestReadyForReview /
  convertPullRequestToDraft)。既に目的の状態なら何もせず changed: false を返す。
- Issue クローズ (github_close_issue): state_reason は completed (既定) か
  not_planned。既に閉じている Issue では何もせず changed: false を返す。
  PR はこのツールでは閉じない。クローズも PATCH の応答が対象そのもので、
  state と state_reason が要求どおりであることを確認してから成功とする。
- コメント編集 (github_update_comment): Issue / PR の通常コメント (issue
  comment) の本文を編集する。レビューコメントやレビュー本文は対象外。
  他者の発言を書き換える事故を防ぐため、自 App の bot が投稿したコメント
  だけを編集でき、投稿者が自 App の bot でない場合は拒否する。本文更新と
  同水準の安全策として、現在の本文の SHA-256 (expected_body_sha256) の
  照合を必須とし、一致しなければ更新しない。更新は PATCH の応答が対象
  そのものを返し、要求した本文と一致することを確認してから成功とする。
- PR クローズ (github_close_pull_request): PR をマージせずに閉じる。
  既に閉じている PR では何もせず changed: false を返す (冪等)。クローズは
  PATCH の応答が対象そのもので、state が closed であることを確認してから
  成功とする。マージ・auto-merge は行わない。
- ブランチ削除 (github_delete_branch): 削除前にブランチの現在の先端 OID と
  引数 expected_oid の一致を確認し、一致しなければ削除しない (先端が動いた
  ブランチの誤削除防止)。削除自体も GraphQL updateRefs で先端 OID を
  beforeOid に固定した条件付き更新として実行するため、照合の後に先端が
  動いていた場合は、動いた先端を消すのではなく拒否される。
  リポジトリのデフォルトブランチは拒否する。open な PR が head か base
  として使っているブランチも拒否する (head ブランチを消すとその PR は
  閉じ、base ブランチを消すとその PR に影響するため、削除前に open な
  PR の使用状況を確認する)。この使用状況の確認は、そのリポジトリ宛ての
  PR だけを対象とする。fork の関係にある別のリポジトリ宛てに、この
  リポジトリのブランチを head として出された PR は検出できないため、
  fork 元・先や fork 関係を判定できないリポジトリでは削除を拒否する。削除後は ref が消えている
  ことを再確認してから成功とし、再確認で ref の状態が判定できない場合
  (不正な応答・通信失敗) は結果不明として扱う。
- ラベル (github_add_labels / github_remove_label / github_create_label): 付与は、
  付けるラベルがすべてリポジトリに存在することを付与前に照会で確かめ、
  1 件でも存在しなければ何も書き込まずに拒否する (GitHub の付与 API は
  存在しない名前を自動で作って付ける可能性があるため、API 側の拒否には
  頼らない。照会から付与までの間にラベルが削除された場合はこの限りでない)。
  既に付いているラベルだけの場合は何もせず changed: false を返す (冪等) し、
  結果には対象の現在のラベル一覧を含める。取り外しは 1 件ずつで、付いて
  いない場合も何もせず changed: false を返す。作成は名前・色 (6 桁 hex、
  先頭の # は任意で取り除く)・説明を受け取り、同名のラベルが同一属性で
  既にある場合は何もせず created: false を返し、属性が異なる場合は黙って
  上書きせず拒否する。ラベル名の同一性は大文字小文字を区別しない。いずれも
  応答が対象と結果を確定できることを確認してから成功とし、確認できない
  応答は結果不明として扱う (成功の監査ログも書かない)。
- PR の base 変更 (github_change_pull_request_base): 積み上げ PR の retarget
  用途。base の取り違えを防ぐため、現在の base と引数 expected_base の一致を
  必須とし (楽観的照合)、一致しなければ変更せず拒否する。新しい base の
  ブランチが存在しない場合と、head ブランチ自身を base に指定した場合は
  拒否する (存在の照会で状態が判定できない場合も書き込まない)。既に新しい
  base になっている場合は何もせず changed: false を返す (冪等)。変更は
  PATCH の応答が対象そのものを返し、base が新しい base に変わり、head が
  変更前と一致していることを確認してから成功とし、確認できない応答は
  結果不明として扱う (成功の監査ログも書かない)。base を変えると PR の
  差分と比較対象が変わり、mergeable 状態も変わり得るため、戻り値には
  変更後の base と head を含める。
- ブランチマージ (github_merge_branch): ソースブランチ (head) をターゲット
  ブランチ (base) へマージする。積み上げ PR で上流ブランチやデフォルト
  ブランチの進みを PR ブランチへ取り込む用途。ターゲットがリポジトリの
  デフォルトブランチの場合は拒否し (デフォルトブランチへの直接マージは
  行わない)、base と head が同じブランチの場合も拒否する。両ブランチの
  存在を確認し (不正な応答・通信失敗は状態不明として書き込まない)、現在の
  base 先端と必須引数 expected_base_oid の一致を必須とし (楽観的照合)、
  一致しない場合はマージしない。head が既に base へ取り込み済み (祖先) の
  場合は、マージ API を呼ばず何もせず changed: false を返す (冪等。監査
  ログも書かない)。判定には compare 照会を使い、応答が対象ブランチと先端
  OID を確認できない場合は書き込まない。compare は読み取った
  baseOid...headOid で固定し、マージ API の head にも読み取った head OID
  を渡すため、照会後にソースブランチが動いても、対象は読み取った
  コミットだけになる。マージは GitHub の Merge a branch
  API で行い、競合 (409) は自動解決せずそのまま返す。応答のマージコミット
  について、親に変更前の base 先端と head 先端が含まれることを確認して
  から成功とし、確認できない応答は結果不明として扱う (成功の監査ログも
  書かない)。残存リスクとして、照合からマージまでの間に base が動く競合は
  防げない。Merge a branch API には expected_base_oid を渡す条件がない
  ため、照合は呼び出し時点で古い前提を検出するためのものであり、マージ
  自体は API 呼び出し時点の base 先端に対して行われる。
- ブランチ先端の force 更新 (github_force_update_branch): ブランチの先端を、
  リポジトリ内に既に存在するコミット OID へ付け替える。リベース後の PR
  ブランチの先端を、リベース後のコミット (呼び出し側が
  github_create_commit 等でリポジトリ内に用意済み) へ付け替える用途で、
  このツール自体はコミットを作らない。この操作は履歴を書き換える:
  付け替えると、それまで先端だったコミットはそのブランチから到達
  できなくなり、取り消しが効かない場合がある。リポジトリのデフォルト
  ブランチは拒否する。現在の先端と必須引数 expected_oid の一致を必須とし、
  一致しない場合は更新しない。更新自体も GraphQL updateRefs で beforeOid
  に現在の先端を固定し、force を有効にした条件付き更新として実行する
  ため、照合の後に先端が動いていた場合は前提条件の不一致で拒否される。
  移動先 new_oid は、リポジトリ内のコミットとして存在することを照会で
  確かめ、存在しない場合は拒否する (照会で状態が判定できない場合も
  書き込まない)。既に先端が new_oid の場合は何もせず changed: false を
  返す (冪等。更新 API は呼ばず、監査ログも書かない)。更新後は ref を
  読み戻し、先端が new_oid と一致することを確認してから成功とし、
  確認できない場合は結果不明として扱う (成功の監査ログも書かない)。
- PR Conversation のコメント折り畳み / 解除 (`github_minimize_comments` /
  `github_unminimize_comments`): 両 Worker の明示指定書き込みツール。
  用途はローカルレビュー CLEAR 後・マージ判断直前に、最終サマリを残した上で
  適格な中間エージェントコメントを畳むこと。ツールは対象選択・内容判断・認可
  判断を行わない。依頼側が個別対象と操作の認可を確認すること。
  入力は `repo`, PR `number`, `comments` (1〜10 件)、`task_id` (1〜128 文字の
  非空一行)。コメント一覧から `id` (正の安全な整数)・`node_id` (不透明な
  1〜256文字、空白/制御文字なし)・`expected_author` (REST の bot 名義、
  `name[bot]`) を固定する。重複 ID/node ID、未知のキーや型違いは全体拒否。
  ユーザー本人の名義で AI が投稿したコメントも含め、User / Organization 名義、
  単体 Issue コメント、PR review 本体・inline・別リポジトリ/別 PR は対象外。
  ユーザー名義を許す入力や任意分類はない。別経路で扱う判断は本ツールの認可外。
  例: `{"repo":"owner/repo","number":17,"comments":[{"id":123,"node_id":"IC_example","expected_author":"example-app[bot]"}],"task_id":"example"}`。
  実コミット・実コメントでの試験や配備は別途認可が必要。
  インストール範囲全ページと PR の同一性を確認した上で、対象ごとに REST と
  GraphQL で所属、著者型、著者名と数値 ID、コメント ID、状態を再照合する。
  REST の bot login と GraphQL の Bot login に `[bot]` を付けた値を ASCII 大小
  非区別で照合する。bot であることだけで操作認可や適格性を証明しない。
  折り畳みは分類 RESOLVED 固定、解除は現在の分類 resolved
  (ASCII 大小非区別) のみ。既に目的の状態なら権限フラグにかかわらず no-op。
  他分類の既折り畳みは minimize で変更せず、unminimize でも解除しない。
  実際の書き込みには対応する viewerCanMinimize / viewerCanUnminimize が true
  であることが必要。通常の unminimize は本ツール以外が RESOLVED で畳んだ
  適格コメントも解除できる。minimize を取り消すときは changed=true だった対象か、
  当該操作を別記録で確認した対象だけを渡し、no-op は除く。由来はツールが検査しない。
  各結果の `index` (0始まり), id, node_id, ok, changed, isMinimized,
  minimizedReason, reason を返す。ok/changed が true/true は確認済み変更、
  true/false は no-op、false/false は確定拒否または NOT_ATTEMPTED、
  null/null は結果不明。状態は確認できた観測値のみで、確認不能時は null。
  結果不明の観測状態は書き込みの成否を保証しない。件数 count, succeeded,
  failed, changed_count, unknown_count, not_attempted_count も返し、部分成功を
  全件成功扱いしない。reason は固定コードで本文/生エラー/token を返さない。
  認証・レート制限・結果不明時は残りを NOT_ATTEMPTED として停止する。
  mutation 結果が不明な場合は再送せず現状を照会してユーザー判断を仰ぐ。
  FORBIDDEN / NOT_FOUND だけのエラーかつ対象 field が null で、読み戻して
  同じ対象の状態・分類が変わらないときのみ確定拒否として続ける。
  レート残量0が正常な確認済み成功応答に付いた場合は成功を保持して残りを停止。
  外部 subrequest 予算は1呼び出しにつき50以下 (Workers Free)。
  冷時 token 最大2、installation 各 page、PR 1件、対象ごとの REST/query/
  mutation/必要時readback 最大4件。単一 installation page・10件なら
  通常成功34件、最悪44件。全 install page の照合後に残り4件/対象の
  予算を確保できなければ最初の mutation 前に拒否する。11件以上は分割し、
  結果不明・全体停止時には分割した次の呼び出しへも自動で進まない。
  固定 token を使用し更新必要なら停止、redirect は拒否する。mutation は直列で
  前回送信から1秒以上間隔をあけてから次の REST/query 照合を行う。
  原子的比較更新ではなく、直前照合と mutation の間の他経路更新を完全には防げない。
  各件の結果確定後に本文なしの個別監査 (拒否/no-op/不明/未試行含む) を保存する。
  KV は最大30 put (1件3回)；切断・中断時に完全保存は保証しない。
  監査失敗時は件別結果と固定警告を返す。監査失敗だけを理由に書き込みを再送しない。
  OAuth scope や GitHub App 権限は変更しない。配備後、既存 OAuth token でも
  新しい書き込みツールが利用可能になる場合がある。権限の実際の可否は未実測。
  両 Worker で新機能の配備・ライブ確認が済むまでは運用規約の完了としない。
- 読み取り系ツール (github_get_issue / github_get_pull_request /
  github_list_issue_comments / github_get_pull_request_checks /
  github_get_file_contents / github_get_branch): PAT の完全代替に向けた
  読み取り専用ツール群。両 Worker に実装する。書き込みは一切行わず、
  GitHub API の呼び出しは REST GET のみ (コメント一覧の固定 GraphQL 読み取り
  query は POST を使うが mutation ではない) で、インストール範囲の制限は
  書き込み系と同様に適用する。監査ログは書かない
  (github_get_capabilities と同じ扱いで、本文などの大きなデータも
  ログへ残さない)。応答は対象そのものであること (番号・ID・SHA の一致)
  を確認してから整形して返し、確認できない応答はエラーにする。
  Issue 取得は、PR の番号が渡された場合は種別違いとして拒否する
  (本文更新ツールの種別判定と同じ)。Issue / PR の取得結果には本文の
  SHA-256 (body_sha256) を含め、本文更新ツールの照合にそのまま使える。
  コメント一覧は直近 limit 件 (1〜100、既定 30) を時系列順で返す
  (一覧 API は古い順固定のため全件をページングして集め、総数
  total_count と古い側の切り捨ての有無 truncated を明示する)。
  本文が 4000 文字を超えるコメントは切り詰めて body_truncated で示す。
  コメント一覧には追加で `node_id` (REST の不透明な ID、取得不能なら null)、
  `isMinimized` と `minimizedReason` を返す。返却するコメントの node ID のみを
  最大20件ずつ固定 GraphQL query で読み、型・ID・所属リポジトリ・PR/Issue 番号
  を確認できた状態だけ返す。権限不足、異常応答、予算不足等は状態2項目を null
  として REST の結果を維持し、null は未折り畳みの意味ではない。
  コメント一覧でも1呼び出しの外部 subrequest は50以下 (後述)。REST 全ページを
  優先し、一覧が完結しない場合は成功扱いしない。追加 query は監査も不要。
  チェック要約は PR の head コミットに対する check runs (名前・状態・
  結論) と combined status (状態と個別ステータス) の要約のみで、
  workflow run のログは含まない (後述の未決事項)。check runs と個別
  ステータスはそれぞれ先頭 100 件までで、総数と切り詰めの有無を
  明示する (combined state は従来型ステータスの集約であり、check runs
  全体を表さない)。ファイル内容は
  256 KiB (262144 バイト) を上限とし、上限超過とバイナリ (NUL バイトで
  判定) は内容を返さずその旨を返す。ディレクトリはエントリ一覧
  (1 ディレクトリ最大 1,000 件で、1,000 件に達した場合は
  entries_truncated: true で欠けている可能性を示す)、
  シンボリックリンクとサブモジュールは参照先のメタデータを返す。
  要求パス自体がシンボリックリンクでリンク先へ解決される場合は、
  内容を返さない。解決先パスで返る形では解決先パス (resolved_path) を
  示すが、GitHub はリンク先が通常ファイルの場合に path へ要求パスを
  そのまま入れ、内容はリンク先のもの、sha はリンク自身の blob の SHA を
  返す形もあるため、デコード前の生バイトから計算した Git blob の
  SHA-1 が応答 sha と一致しない場合も内容を返さない。
  テキストのデコードは BOM を保持し、UTF-8 としてデコードできない
  内容は置換文字でごまかさず、理由を付けて内容を省く。
  ブランチ先端の照会は、書き込み系ツールが前提条件に使う
  expected_oid 等の取得に使う。
- Actions の実行状況とログ (github_list_workflow_runs /
  github_get_workflow_run / github_get_workflow_job_log): CI の失敗調査に
  使う読み取り専用ツール群。両 Worker に実装する。書き込みは一切行わず、
  GitHub API の呼び出しはすべて GET のみ (ログ取得のリダイレクト追随を
  含む) で、監査ログは書かない。読み取りには GitHub App の Actions
  読み取り権限を使う (所有者が両 App へ追加済み。インストール側の承認
  状態によっては、配備後のライブ確認で権限エラーになる可能性があり、
  その場合は所有者の承認操作が要る)。実行一覧は新しい順で、ブランチと
  状態 (status) での絞り込みと limit (1〜100、既定 30) を受け付け、
  総数 total_count と切り詰めの有無 truncated を明示する (履歴全体の
  ページングはしない)。実行詳細は run の状態・結論・head のブランチと
  SHA・イベント・時刻と、その run のジョブ一覧 (ID・名前・状態・結論・
  ステップの要約) を返し、応答の run ID とリポジトリ名が要求と一致する
  ことを確認してから返す。ジョブは先頭 100 件までで、総数と切り詰めの
  有無を明示する。ジョブログは、取得前にジョブ自体を照会して ID の一致を
  確認してから取得する。GitHub API は署名付き URL へのリダイレクトを
  返すため、リダイレクトは自動追随させず、認証付きリクエストは API
  側だけに送り、署名付き URL へは認証情報を付けずに取得する
  (再リダイレクトは追わない)。ログ本文はストリーミングで読み、
  メモリに保持するのは末尾の 256 KiB (262144 バイト) までだけとする
  (大きなログでも Worker のメモリ制限を超えないため)。上限を超える
  場合は末尾側を行境界で切り出して返し
  (CI 失敗の原因は末尾に出ることが多いため)、総バイト数 total_bytes と
  log_truncated で切り詰めを明示する。バイナリ (NUL バイトで判定) と
  UTF-8 としてデコードできない内容は、理由を付けて内容を返さない。
  この判定はログ全量に対して行い、返却する末尾より前にある NUL や
  不正バイトも検出する。
  ログ本文には機微な内容が含まれ得る (登録済みシークレットは GitHub が
  マスクするが、ワークフローが誤って出力した認証情報や内部情報は残り
  得る) ため、取得したログをそのまま公開の場所へ貼らないこと。
- 監査ログ: 依頼元・repo・番号・コメント ID・task_id・時刻のメタデータのみ (本文なし)。
  AUDIT KV に期限なしで保存し、控えを Workers Logs に 7 日間残す。KV への保存は
  3 回まで試し、それでも失敗したら `audit_persist_failed` としてログに残して、
  ツールの結果でも知らせる (単一操作の成功はエラーにはしない。折り畳み / 解除は
  一括の成功を主張せず、書き込み結果は件別結果を参照する)。
  プレビューには KV がなく、console 出力だけになる。
- Workers Logs: リクエストごとの自動ログ (invocation logs) とトレースは止める。

## コミット用クライアントスクリプト

コミットではファイルの全文を送る必要があるため、AI が内容を引数に書き写す
方式は採らない。`workers/muse/client/create-commit.mjs` (依存なしの Node) は、
送信内容を作業ツリーからではなく、固定したローカルコミットの git オブジェクト
から導く。レビューされたコミットと送信内容がずれる余地をなくすためで、作業
ツリーを一切読まないので、シンボリックリンク経由のチェックアウト外読み取りや
.git 領域の読み取りは構造上起きない。

```
POSTER_MCP_URL=<Worker の /mcp URL> POSTER_AGENT_TOKEN=<トークン> \
  node workers/muse/client/create-commit.mjs \
    --dir <チェックアウトのパス> --job <ジョブ JSON のパス> [--dry-run]
```

ジョブ JSON には repo / branch / 送信するローカルコミットの OID
(`commit`) / その親であるべきリモート基点の OID (`expected_base_oid`) /
メッセージ / 申告を書く。クライアントは次をすべて満たす場合だけ送信する。

- ローカルコミットの親がちょうど 1 つで、expected_base_oid と一致する
  (ルートコミットやマージコミットは対象外)。
- リモートブランチの現在の先端が expected_base_oid のままで、その OID を
  expected_head_oid として使う。
- 変更はコミットと親の tree の差分から導き、モードは tree 同士で比較する。
  通常ファイル (100644) 以外の追加・変更と、モードの変更 (実行ビットの
  付け外しを含む) は対象外として停止する。削除はパスだけを送る。

`--dry-run` では送信せず、送信内容の要約だけを表示する。MCP エンドポイントと
トークンは環境変数でのみ受け取る (プライベートリポジトリの先端取得には
GITHUB_TOKEN も使える)。

このクライアントの送信経路は Muse 用の固定 Bearer トークンであり、Dot の
OAuth 2.1 接続にそのまま使うものではない。今回 Dot 側に別の認証クライアントは
追加しない。Dot からのコミット作成でも、送信前に固定したコミットの git tree と
親の tree を比較し、通常ファイルのみ・モード変更なし・対象の head OID 一致を
確認する必要がある。Worker 側は宣言されたファイルモードのみ検証できるため、
これらを確実に検証できない場合は認可済みの通常 push 経路を使う。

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
   チャットに貼らない。次の B で本人が直接 secret 登録する)。
6. Install App → 対象アカウントに、Only select repositories で必要なリポジトリだけを選ぶ。
   All repositories を選ぶと将来追加されるものも含めて全件が操作対象になる。
   複数のインストールがある場合は各 Worker に GITHUB_INSTALLATION_ID を指定する。
   未指定時はインストールが 1 件のときだけ自動選択する。
   各ツールは毎回 GET /installation/repositories で全ページを照会する。
   一覧はキャッシュせず、取得失敗時は操作を拒否する。既存のトークンは有効期限の
   2 分前まで再利用する。移行前に両 App の選択範囲を確認すること。

### B. Cloudflare 側 (案内時に実施)

1. Cloudflare の画面で Worker `github-poster-muse` を作成する (中身はテンプレートのままでよい)。
2. 下の「シークレットの設定・更新」の手順 1〜3 に従って、必須のシークレットを登録する。登録前や Worker が
   まだない状態では、次のデプロイは失敗する。
3. workers/muse/ をルートディレクトリとしてデプロイする。
4. 監査ログ用 KV namespace は、初回のデプロイ時に自動で作られる (デプロイ用トークンに
   Workers KV Storage の編集権限が必要)。

#### シークレットの設定・更新

必須の名前は各 `wrangler.toml` の `secrets.required` で管理し、値は Cloudflare の画面で
手作業で設定する。値はリポジトリにも Terraform にも置かず、控えはパスワードマネージャーに保存する。

| Worker | 名前 | 値の入手元 |
|---|---|---|
| dot / muse | `GITHUB_APP_PRIVATE_KEY` | 各 GitHub App の Private keys で生成した .pem の中身全体 |
| dot | `GITHUB_CLIENT_SECRET` | GitHub OAuth App の Client secrets |
| muse | `AGENT_TOKEN` | 自分で生成した長いランダム文字列。Muse 側の MCP 接続設定と同じ値 |

1. Cloudflare の Workers & Pages で対象の Worker (`github-poster-dot` または
   `github-poster-muse`) を開き、Settings → Variables and Secrets へ進む。
2. 新規なら Add で種類に Secret を選び、名前と値を入れる。更新なら対象の Edit で値を入れ直す。
3. Deploy を押すと反映される。
4. `AGENT_TOKEN` を変えたときは、すぐに Muse 側の MCP 接続設定も同じ値に更新する。Worker は
   新しい値だけを受け付けるので、更新が済むまで Muse からの接続は 401 で失敗する。
5. 接続して読み取り系ツールを 1 回実行し、動くことを確認する (初回構築では、コードを
   デプロイした後に行う)。`GITHUB_CLIENT_SECRET` は認可のときにだけ使うので、dot を
   接続し直して確認する。
6. 秘密鍵と Client secret は、確認が済んでから GitHub 側の古いものを削除する。

必須のシークレットを増やすときは、先に画面で値を設定してから `secrets.required` に名前を足す。
宣言は名前の確認だけに使われ、設定済みの値は変えない。未設定の名前があるとデプロイは失敗し、
それまでのバージョンが動き続ける。

シークレットと同じ名前を `[vars]` に書かない。宣言済みの名前なら名前の重複でデプロイが失敗し、
宣言していないシークレットなら、デプロイ時に値が消える。

`GITHUB_INSTALLATION_ID` は任意なので宣言していない。必要な場合は `[vars]` に書くか、
画面で Secret として設定する。画面で平文の変数として追加すると、次のデプロイで消える。

### C. 疎通確認 (Muse が実施)

- GET /health の確認、MCP initialize / tools/list の確認。
- テスト用 Issue へ github_post_comment で投稿し、投稿者が App の bot 名義に
  なっていることと、監査ログが残ることを確認する。

### D. Dot の作成系 4 ツール (配備後に別途確認)

- 所有者が認可した配備後、新しい Dot MCP セッションで OAuth を確認し、
  initialize / tools/list / github_get_capabilities から version 0.2.14 以降、
  github_create_issue / github_create_pull_request / github_create_commit /
  github_create_branch を含む 30 ツールの公開と引数、対象リポジトリの
  インストール範囲を確認する。PR マージやレビュー提出は公開されていない。
- 書き込み試験には別途所有者の承認を得て、承認済みの公開テスト用リポジトリに
  一意な task_id とテスト用タイトル・本文、implemented_by / involved_ais を渡し、
  テスト Issue を 1 件だけ作成する。返された番号・URL と github_get_issue の
  読み戻しを照合し、dot App の bot 名義・本文末尾の固定書式フッター・
  監査ログ (OAuth ログイン・申告を含み本文は含まない) を確認する。
- 同じ承認済み公開テスト用リポジトリで、既定ブランチから新規テスト用
  ブランチを作成し github_get_branch で先端を確認する。固定済みの合成ファイル
  1 件を expected_head_oid と申告 (Name <email> 形式) 付きでコミットし、
  新しい先端・ファイル取得結果・bot author / Verified / Co-Authored-By を確認する。
  そのブランチから Draft PR を 1 件だけ作り、github_get_pull_request で
  Draft 状態・head/base・申告フッター・bot 名義を確認する。各成功時の監査も照合する。
- インストール対象外・申告不足・既存ブランチ作成・既定ブランチ作成/コミット・
  stale expected_head_oid・サイズ/モード制約違反を拒否することを確認する。
  結果不明時は再試行せず対象 Issue / PR / ブランチ・コミットの状態を確認する。
  後処理 (Issue / PR クローズ、テストブランチ削除等) は別途認可を得る。今回の実装検証はモックのみ。

### E. 独自ドメインと workers.dev の併用 (過渡期)

| Worker | WAF を通る経路 | 従来の経路 |
|---|---|---|
| dot | `https://the9ball-dot-agent.the9ball.net/mcp` | `https://github-poster-dot.shaula-756.workers.dev/mcp` |
| muse | `https://the9ball-muse-agent.the9ball.net/mcp` | Muse 用 Worker の workers.dev の URL |

- WAF ルールは the9ball/cloudflare-infra で管理し、独自ドメインにだけ効く。
  workers.dev とプレビュー URL は WAF を通らない。
- 独自ドメインと DNS レコードは wrangler.toml の `routes` から作られる。
  cloudflare-infra の Terraform には書かない。
- dot は OAuth のメタデータをホストごとに返す。トークンは認可したホストでだけ
  有効なので、独自ドメインへ接続し直すときは再認可する。従来の接続はそのまま使える。
- GitHub OAuth App には、両方のホストの `/callback` を callback URL として登録する。
- デプロイに使うトークンには、the9ball.net の Workers Routes の編集権限が必要。

## Dot 作成系ツール展開と R2 の順序 (所有者判断)

[.dotfiles #511 の所有者判断 (2026-12-29)](https://github.com/the9ball/.dotfiles/issues/511#issuecomment-8187671859)
により、従来の「R2 対応後に展開」という条件を置き換え、個人用ツールとして
GitHub OAuth による本人確認とログイン allowlist が既に有効であることを理由に、
利便性を優先して作成系4ツールの展開を先行する。

R2 (許可クライアントの限定、クライアント情報の監査ログへの記録) は未対応であり、
[.dotfiles #511](https://github.com/the9ball/.dotfiles/issues/511) の今後の改善事項に残す。
現行の Dot OAuth は GitHub ログインのみを照合し、監査ログの OAuth 情報は
oauth_login のみ。所有者が同意したクライアントは ChatGPT 以外でも操作でき、
クライアントをログで区別できない。同意フィッシング等で意図しないクライアントを
許可すると、Dot 名義で作成系を含む書き込みを行い得る。所有者はこの残存リスクを
受け入れた。poster に PR のマージ機能はなく、PR の作成は Draft 固定、
bot 名義のコミット作成は既定ブランチ以外に限られ、既存のブランチマージも
既定ブランチへの直接反映は禁止されている。main への反映には
引き続き従来の所有者・ローカル側の工程と認可が必要である。
この判断は R2 を実装したことや、OAuth スコープ、App 権限、インストール対象の
変更を意味しない。

## 未決・PoC の範囲外

- CI の実行ログ (workflow run のログ) の取得: 所有者が両 GitHub App へ
  Actions 読み取り権限を追加済みで、取得ツール (github_list_workflow_runs /
  github_get_workflow_run / github_get_workflow_job_log) は本 PR で実装した。
  インストール側の承認状態によっては配備後のライブ確認で権限エラーに
  なる可能性があり、その場合は所有者の承認操作が要る。ライブ確認は
  配備後に行う。
  チェック要約 (github_get_pull_request_checks) の読み取りが、追加の
  Checks / Commit statuses 読み取り権限なしに App トークンで可能かは
  未確定である (公開リポジトリではこれらのエンドポイントは認証なしでも
  読めることを確認済みで、App トークンでも追加権限なしで読める
  可能性がある)。配備後に実測して確定させ、結果に合わせて説明を直す。
  権限が不足する環境ではチェック要約はエラーになり、ほかの読み取り系
  ツールには影響しない。
- 複数 App / 複数エージェント対応 (トークン→App の対応表化)。
- レビュー提出 (Reviews API) ツール等の追加。
- 中継用 Worker (Issue #475) とは分離したままにし、共通部品は将来このリポジトリ
  (本番化時は the9ball/.dotfiles の tools/ へ移設) で共有する。
