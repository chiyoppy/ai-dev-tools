# Agent Gateway MCP

Claude Code や Claude Desktop から Codex と Antigravity に作業を依頼するローカル MCP サーバーです。Node.js 20.11 以上と、`--ignore-user-config` およびカスタム権限プロファイルに対応した Codex CLI が必要です。Codex CLI 0.175.0 と Antigravity CLI 1.5.27 のフラグを前提にしています。

## ツール

| ツール | 用途 | 主な引数 |
| --- | --- | --- |
| `review` | 並列レビュー。`code`、`design`、`test_plan` の既存の基準を適用し、指摘と判定を比較する | `paths`、`kind`、`diff` または `diffRef`、`instructions`、`agents` |
| `cross_check` | 分析、原因仮説、修正案を個別に検証する | `claim`、`paths`、`diff` または `diffRef`、`question`、`agents` |
| `delegate` | 1つのエージェントへ調査、実装、修正、テストを委譲する | `task`、`agent`、`permission`、`workspace`、`paths` |
| `status` | 既定プロファイル、CLIと接続の状態、同時実行数、読み書きの許可範囲を確認する | なし |

`review` と `cross_check` は既存の `results`、`comparison`、`files`、`skipped` を返します。一方のエージェントが失敗しても、他方の結果は利用できます。diff のみを `review` する場合は `paths: []` を指定します。`cross_check` はパスや diff を省略して仮説だけを渡せます。`timeoutSec` は 10〜1800 秒を指定できます。

差分は `diff` に貼る代わりに `diffRef` で渡せます。`{"repo": "/path/to/checkout", "base": "main"}` と指定すると、ゲートウェイが自分で `git diff` を実行します。`base` との分岐点から作業ツリーまで（追跡中のファイルのみ）が対象で、`head` を指定するとそのコミットまでになります。新規の未追跡ファイルは `paths` で渡してください。`paths` と同じ規則がかかり、秘密情報らしいファイルの差分は除外して `skipped` に載せ、秘密情報らしい文字列はマスクし、500,000 バイトを超える差分は拒否します。

クライアントが進捗トークンを付けて呼び出すと、待機中と実行中に `AGENT_GATEWAY_PROGRESS_SEC` 秒ごとの進捗通知（`codex queued (40s)` など）を送ります。

## Agent Registry

| ID | 既定モデル | Effort | 対応する権限 |
| --- | --- | --- | --- |
| `codex` | `gpt-6.2-sol` | `medium` | `read-only`、`workspace-write` |
| `antigravity` | `gemini-4-neon-high` | `high` | `read-only`, `workspace-write`（`AGY_WORKSPACE_WRITE=0` で `read-only` のみ） |
| `antigravity-opus` | `claude-opus-5-5-high` | `high` | `antigravity` と同じ（`delegate` 専用） |

`antigravity-opus` は Antigravity のサブスクリプション枠（`agy usage` の「Claude and GPT models」）で Claude Opus 5.5 を動かし、Claude 側の使用量を使わずに作業を委譲するためのプロファイルです。`review` と `cross_check` には参加しません。agy のモデル ID は effort の接尾辞を持ち、`--effort` と食い違うと agy が実行を拒否するため、起動時に `AGY_OPUS_MODEL` と `AGY_OPUS_EFFORT` の整合性を確認します。`status` は `agy models` にそのモデルがあるかも確認します。

### 呼び出しごとのモデル指定

表のモデルは既定値で、呼び出しごとに差し替えられます。`delegate` は `model`（と `effort`）、`review` と `cross_check` は `models`（例：`{"codex":"gpt-6.2-sol","antigravity":"gemini-4-neon-high"}`）で指定します。エージェント ID は「どの CLI とどの契約で動かすか」、`model` は「どのモデルか」です。

- Antigravity のエージェントは、`agy models` に出るモデルならどれでも指定できます（Google の契約で使える Gemini と Claude）。一覧は `status` の各エージェントの `models` に出ます。一覧にないモデルは、実行前に候補を添えて断ります。ID の接尾辞（`-low`、`-medium`、`-high`）が effort を決めるので、食い違う `effort` はエラーにします。
- Codex は一覧を出せないため、`models` は `null` です。ChatGPT の契約で使えるモデル名をそのまま渡します。
- 同時実行数とロックはエージェント単位のままで、モデルを変えても変わりません。

レビューとクロスチェックの既定は両方です。委譲の既定は Codex の `read-only` です。1つのエージェントは `AGENT_GATEWAY_MAX_CONCURRENCY` 件（既定 2）まで同時に実行し、超えた依頼は到着順に待ちます。上限はこのマシンのすべてのゲートウェイプロセスで共有し、`AGENT_GATEWAY_LOCK_DIR` のロックで調整します。`CODEX_MAX_CONCURRENCY` と `AGY_MAX_CONCURRENCY` でエージェント別に変えられます。同じチェックアウトへの書き込み委譲は、エージェントや同時実行数にかかわらず常に1件ずつです。待ち時間はエージェントの実行タイムアウトに含めません。MCPクライアントがキャンセルを通知すると、待機中の依頼は破棄し、実行中のCLIは終了します。書き込み委譲はロックを取得できなければ再試行可能なエラーを返し、読み取り専用の依頼はロックなしで続行できます。ロックに記録されたプロセスが終了済みなら回復します。使用量は CodexBar で確認してください。

### 認証と権限

- `codex login` で ChatGPT に、`agy` で Google AI サブスクリプションを利用する Google アカウントにサインインします。各 CLI が保持する認証を使用します。
- 読み取り専用のタスクは作業用の空ディレクトリで実行します。ゲートウェイが許可されたファイルを実パスで検証し、サイズ制限と秘密情報の除外・マスキングを適用してプロンプトに渡します。Codex はシェル、MCP、Web 検索を無効化し、Antigravity は Plan モードでファイル、シェル、MCP、URL の操作を拒否します。
- 書き込み委譲（`permission: "workspace-write"`）の `workspace` は、次のどちらかである必要があります。どちらも読み取り許可範囲に入っていることが前提です。
  - `AGENT_GATEWAY_WORKTREE_REPOS` の配下にあるリポジトリの、リンクされた git worktree のルート。本体のチェックアウトは拒否します。worktree は呼び出し側が `git worktree add` で作り、依存関係が必要なら先にインストールしておきます。プロジェクトごとの設定は要りません。
  - `AGENT_GATEWAY_WRITABLE_ROOTS` の要素と実パスが一致するディレクトリ（従来の方式）。
- Codex の権限プロファイルが、そのチェックアウトと実行用ディレクトリへの書き込みを許可し、コマンドのネットワークと追加承認を無効化します。既知の認証ファイルや `.git`、`.claude` はアクセス拒否の対象です。未分類の秘密情報は `AGENT_GATEWAY_DENIED_PATHS` に指定してください。エージェントはコミットしません。結果の `changes` に `git status --porcelain` の内容が入るので、呼び出し側が差分を確認して取り込みます。タイムアウト時は実行済みの変更がディスクに残り得ます。
- Antigravity の書き込みは既定で有効です。`AGY_WORKSPACE_WRITE=0` で無効にできます。`--mode accept-edits` で worktree を作業ディレクトリにして実行し、MCP と URL は拒否したまま、ホーム配下の認証情報の場所（`~/.ssh`、`~/.aws`、`~/.claude`、`~/.config` など）と `AGENT_GATEWAY_DENIED_PATHS` をファイルツールの読み書きとも拒否します。Codex と同じくシェルコマンド（テストやビルド）も実行できます。コマンドは agy の端末サンドボックス（`--sandbox`、macOS では seatbelt）の中だけで動かし、サンドボックスの外に出る実行（`unsandboxed`）は拒否します。`AGY_RUN_COMMANDS=0` で編集のみに戻せます。Codex との違いは、制限の中身を agy のサンドボックスに任せている点です。Codex はゲートウェイが「ネットワークなし、worktree 以外は書き込み不可」を指定しますが、agy ではその指定ができず、サンドボックスの既定の挙動に依存します。agy 1.5.27（macOS）で確かめた範囲では、worktree の外への書き込みは `Operation not permitted`、外部への通信は名前解決の段階で失敗します。コマンドからホーム配下の認証情報を読めるかどうかは未確認です。
- `.claude` は、ホーム直下（`~/.claude`）とプロジェクト内の設定ファイルを読み取り拒否にしています。プロジェクトの `.claude/skills`、`rules`、`commands`、`agents`、`worktrees` は読めます。ディレクトリを `paths` に渡したときは `.claude` の中へは降りないので、必要なものはパスを直接指定してください。
- `status` は Codex の ChatGPT ログイン状態を確認します。Antigravity は CLI とモデル一覧の取得可否を確認し、ログイン状態は `authentication: "unverified"` と報告します。

```json
{
  "task": "キャッシュの更新処理を修正し、既存テストを実行する",
  "agent": "codex",
  "permission": "workspace-write",
  "workspace": "/Users/you/Projects/isolated-checkout"
}
```

## インストールと既存登録の移行

新しく入れる場合と更新する場合は、リポジトリ直下の `./setup.sh` を使ってください。ビルド、Claude Code への登録、ルールとフックの配置、状態の確認までを一度に行います（使い方は[直下の README](../README.md)）。以下は、旧 `cross-review` の登録を移行する場合と、手作業で登録する場合の手順です。ルールとフックだけを入れ直すには `npm run install:global` を使います。

```sh
cd agent-gateway-mcp
npm ci
npm run build
npm run migrate:mcp -- --dry-run
npm run migrate:mcp
```

移行スクリプトは Claude Code のユーザー設定、標準の macOS Claude Desktop 設定、このリポジトリの `.mcp.json` を確認します。別の設定ファイルは `npm run migrate:mcp -- /absolute/path/to/config.json` で指定できます。旧登録名と実行パスを更新し、読み取り許可とモデルの設定を引き継ぎます。変更前の設定ファイルはバックアップします。Claude を終了してから移行し、完了後に再起動してください。

`cross_review` と `cross_review_status` は移行期間中のエイリアスです。`reviewers: ["codex", "gemini"]` と従来の `CROSS_REVIEW_*` の読み取り設定も受け付けます。MCP クライアントの名前空間付き参照は `mcp__agent-gateway-mcp__review` などの新しい名前に更新してください。移行後は `AGENT_GATEWAY_LEGACY_TOOLS=false` で旧ツール名を無効にできます。

### Claude Code へ新規登録

```sh
claude mcp add agent-gateway-mcp --scope user \
  -e AGENT_GATEWAY_ALLOWED_ROOTS="$HOME/Projects" \
  -e CODEX_BIN="$(command -v codex)" \
  -e AGY_BIN="$(command -v agy)" \
  -- "$(command -v node)" "$PWD/dist/index.js"
```

### Claude Desktop へ新規登録

`~/Library/Application Support/Claude/claude_desktop_config.json` の `mcpServers` に追加します。

```json
{
  "mcpServers": {
    "agent-gateway-mcp": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/you/Projects/ai-dev-tools/agent-gateway-mcp/dist/index.js"],
      "env": {
        "AGENT_GATEWAY_ALLOWED_ROOTS": "/Users/you/Projects",
        "CODEX_BIN": "/opt/homebrew/bin/codex",
        "AGY_BIN": "/Users/you/.local/bin/agy"
      }
    }
  }
}
```

### 設定

| 環境変数 | 既定値 |
| --- | --- |
| `AGENT_GATEWAY_ALLOWED_ROOTS` / `AGENT_GATEWAY_WRITABLE_ROOTS` | 空。パスは macOS/Linux でコロン区切り |
| `AGENT_GATEWAY_WORKTREE_REPOS` | 空。この配下のリポジトリのリンクされた worktree を書き込み可能にする。コロン区切り |
| `AGENT_GATEWAY_DENIED_PATHS` | 空。追加で拒否するパスをコロン区切りで指定 |
| `AGENT_GATEWAY_MAX_CONCURRENCY` | 2。エージェントごとの同時実行数（最大 8）。`CODEX_MAX_CONCURRENCY`、`AGY_MAX_CONCURRENCY` で個別に上書き |
| `AGENT_GATEWAY_PROGRESS_SEC` | 20。進捗通知の間隔 |
| `AGENT_GATEWAY_TIMEOUT_SEC` | 300 |
| `AGENT_GATEWAY_MAX_FILES` / `AGENT_GATEWAY_MAX_FILE_BYTES` / `AGENT_GATEWAY_MAX_TOTAL_BYTES` | 50 / 200,000 / 1,000,000 |
| `CODEX_MODEL` / `CODEX_EFFORT` | `gpt-6.2-sol` / `medium` |
| `AGY_MODEL` / `AGY_EFFORT` | `gemini-4-neon-high` / `high` |
| `AGY_OPUS_MODEL` / `AGY_OPUS_EFFORT` | `claude-opus-5-5-high` / `high`。接尾辞と effort を揃える |
| `AGY_WORKSPACE_WRITE` | `true`。Antigravity に worktree への書き込みを許可する。`0` で読み取り専用 |
| `AGY_RUN_COMMANDS` | `true`。Antigravity の書き込みタスクで、端末サンドボックス内のコマンド実行を許可する。`0` で編集のみ |
| `AGY_JSON_SCHEMA` / `AGY_SANDBOX` | `true` / `false`。`AGY_SANDBOX=1` は読み取りタスクにも端末サンドボックスを付ける |
| `GIT_BIN` | `git`。`diffRef` と worktree の確認に使う |
| `AGENT_GATEWAY_LEGACY_TOOLS` | `true` |
| `AGENT_GATEWAY_LOCK_DIR` | `~/.cache/agent-gateway-mcp`。エージェントの枠とチェックアウトごとの実行ロック |

移行後は `status` と、小さなファイルへの `review` を実行して接続を確認できます。
