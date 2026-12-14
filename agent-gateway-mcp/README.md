# Agent Gateway MCP

Claude Code や Claude Desktop から Codex と Antigravity へ作業を依頼するためのローカル MCP サーバーです。API キーを設定すれば、OpenAI API、Gemini API、Claude API にも直接依頼できます。このマシンの Ollama で動くローカルモデルも使えます。Node.js 22 以上と、`--ignore-user-config` およびカスタム権限プロファイルに対応した Codex CLI が必要です。Codex CLI 0.175.0 と Antigravity CLI 1.5.27 のフラグを前提としています。

## ツール

| ツール | 用途 | 主な引数 |
| --- | --- | --- |
| `review` | 並列レビューを行います。`code`、`design`、`test_plan` の既存の基準を適用し、指摘と判定を比較します | `paths`、`kind`、`diff` または `diffRef`、`instructions`、`agents` |
| `cross_check` | 分析、原因仮説、修正案を個別に検証します | `claim`、`paths`、`diff` または `diffRef`、`question`、`agents` |
| `delegate` | 1つのエージェントへ調査、実装、修正、テストを委譲します | `task`、`agent`、`permission`、`workspace`、`paths` |
| `status` | 既定プロファイル、CLI と接続の状態、同時実行数、読み書きの許可範囲を確認します | なし |

`review` と `cross_check` は既存の `results`、`comparison`、`files`、`skipped` に加えて `consensus` を返します。`comparison` は codex と gemini の2者比較、`consensus` は成功したレビュアーが2者以上いるときに、どのレビュアーが同じ問題を指摘したかを人数の多い順にまとめたものです（API エージェントを含む任意の組み合わせで使えます）。一部のエージェントが失敗しても、残りの結果は利用できます。diff のみを `review` したい場合は `paths: []` を指定します。`cross_check` ではパスや diff を省略し、仮説だけを渡すことも可能です。`timeoutSec` には 10〜1800 秒を指定できます。

差分は `diff` に直接貼り付ける代わりに `diffRef` で指定できます。`{"repo": "/path/to/checkout", "base": "main"}` のように指定すると、ゲートウェイ自身が `git diff` を実行します。対象は `base` との分岐点から作業ツリーまで（追跡中のファイルのみ）で、`head` を指定した場合はそのコミットまでが対象になります。新規の未追跡ファイルは `paths` で渡してください。`diffRef` にも `paths` と同じ規則が適用され、機密情報とみられるファイルの差分は除外して `skipped` に記載されます。また、機密情報とみられる文字列はマスクされ、500,000 バイトを超える差分は拒否されます。

クライアントが進捗トークンを付けて呼び出した場合、待機中および実行中に `AGENT_GATEWAY_PROGRESS_SEC` 秒間隔で進捗通知（`codex queued (40s)` など）を送信します。

## Agent Registry

| ID | 既定モデル | Effort | 対応する権限 |
| --- | --- | --- | --- |
| `codex` | `gpt-6.2-sol` | `medium` | `read-only`、`workspace-write` |
| `antigravity` | `gemini-4-neon-high` | `high` | `read-only`、`workspace-write`（`AGY_WORKSPACE_WRITE=0` で `read-only` のみ） |
| `antigravity-opus` | `claude-opus-5-5-high` | `high` | `antigravity` と同じ（`delegate` 専用） |
| `openai-api` | `gpt-6.3-astra` | `medium` | `read-only`（`OPENAI_API_KEY` があるときのみ） |
| `gemini-api` | `gemini-4-neon` | `high` | `read-only`（`GEMINI_API_KEY` または `GOOGLE_API_KEY` があるときのみ） |
| `claude-api` | `claude-opus-5-5` | `high` | `read-only`（`ANTHROPIC_API_KEY` があるときのみ） |
| `local` | `qwen3.8:27b`（Ollama） | `medium` | `read-only`、`workspace-write`（明示的に指定したときのみ） |

`antigravity-opus` は、Antigravity のサブスクリプション枠（`agy usage` の「Claude and GPT models」）で Claude Opus 5.5 を動かし、Claude 側の利用枠を消費せずに作業を委譲するためのプロファイルです。`review` と `cross_check` には参加しません。agy のモデル ID には effort の接尾辞が含まれており、`--effort` と一致しないと agy が実行を拒否するため、起動時に `AGY_OPUS_MODEL` と `AGY_OPUS_EFFORT` の整合性を検証します。また、`status` ではそのモデルが `agy models` に含まれているかも確認します。

### API エージェント（`openai-api`、`gemini-api`、`claude-api`）

CLI とサブスクリプションの代わりに、各社の公式 SDK（`openai`、`@google/genai`、`@anthropic-ai/sdk`）で API を直接呼び出すエージェントです。対応する API キーが環境変数にあるときだけ動き、料金はその API キーに課金されます。キーがなければ `status` で `connection.ok: false`（`optional: true`）と表示され、`setup.sh` の確認でも「off」として扱われ失敗にはなりません。

- 既定のレビュー（`codex` と `antigravity`）には加わりません。`review` / `cross_check` の `agents` に `["codex", "claude-api"]` のように書いたとき、または `delegate` の `agent` に指定したときだけ使われます。
- ツールを持たないため `read-only` のみです。ゲートウェイが `paths` のファイルを検証・マスクしてプロンプトに入れ、モデルは文章（レビューでは JSON）で答えます。コードの修正案は応答の中に書かれるので、呼び出し側が適用します。`workspace-write` は拒否します。
- レビューでは各 API の構造化出力（OpenAI の `text.format` の strict JSON Schema、Gemini の `responseJsonSchema`、Claude の `output_config.format`）でスキーマを強制し、ゲートウェイ側でも Zod で検証します。
- effort は OpenAI では `reasoning.effort`、Gemini では `thinkingLevel`（`max` は `xhigh` に読み替え）、Claude では adaptive thinking の `output_config.effort` になります。Claude ではポリシー判定で断られたときに API 側の既定フォールバックへ切り替える `fallbacks: "default"` を付けています。
- `status` は API キーが設定されているかだけを見て、API は呼びません（`authentication: "unverified"`）。キーが無効な場合は最初の呼び出しで HTTP 401 としてわかります。
- API キーはゲートウェイのプロセスにだけ渡り、Codex や agy の子プロセスには渡しません。値は結果とログからマスクされます。
- キーは Claude Code の MCP 登録の `env` に書くか、ゲートウェイを起動するシェルの環境変数として渡します。登録に書くと `~/.claude.json` に平文で残る点に注意してください。

### ローカルモデル（`local`）

`local` は、このマシンの Ollama で動くモデルです。Codex や Antigravity と同じツールから同じ引数で使えますが、呼び出し側が名前を指定したときだけ動きます。`review` と `cross_check` の既定には含まれず、`delegate` の既定にもなりません。

- レビューと分析の検証では `agents: ["local"]` を指定します。結果は他のエージェントと同じ形式で `results` に入ります。`comparison` が比較するのは Codex と Gemini のみですが、`consensus` には `local` の指摘も含まれます。
- 調査やコーディングでは、`delegate` に `agent: "local"` を指定します。既定は読み取り専用で、モデルには依頼文と `paths` の内容だけを渡します。
- `permission: "workspace-write"` を指定すると、worktree 内のファイル編集とコマンド実行ができます。編集用のツールとサンドボックスには Codex CLI を使い、接続先のモデルだけを Ollama に差し替えます。権限は `codex` エージェントと同じで、OpenAI のモデルは使いません。
- 接続先はこのマシンのアドレスに限定しています。Ollama のクラウドモデルも拒否するため、渡したファイルがモデルの実行のために外部へ送られることはありません。
- Ollama は自動では起動しません。`ollama serve` または `brew services start ollama` で起動しておいてください。停止している場合は `status` とエラーに表示されます。
- 他のエージェントより時間がかかります。M3 Max（48GB）と `qwen3.8:27b` での実測は、数行のファイルのレビューが約50秒、小さな関数の追加（編集とコマンド実行）が約8分でした。このため、タイムアウトの既定値は 1200 秒、同時実行数は 1 です。
- 読み取り専用の依頼で渡せるプロンプトは、既定の設定で約 147KB までです。超えた場合は、途中で切れた内容を読ませないようエラーにします。
- `effort` に `low` を指定すると、読み取り専用の依頼では思考を省いて速く答えます。

### 呼び出しごとのモデル指定

表に示したモデルは既定値であり、呼び出しごとに差し替えられます。`delegate` では `model`（および `effort`）、`review` と `cross_check` では `models`（例：`{"codex":"gpt-6.2-sol","antigravity":"gemini-4-neon-high"}`）で指定します。エージェント ID が「どの CLI とどの契約で動かすか」を、`model` が「どのモデルを使うか」を表します。

- Antigravity のエージェントでは、`agy models` に表示されるモデルであればどれでも指定できます（Google の契約で利用できる Gemini と Claude）。利用可能な一覧は、`status` における各エージェントの `models` に表示されます。一覧にないモデルが指定された場合は、実行前に候補を添えて拒否します。モデル ID の接尾辞（`-low`、`-medium`、`-high`）が effort を決めるため、それと一致しない `effort` を指定した場合はエラーになります。
- `local` では、`ollama list` に表示されるモデルを指定できます（例：`qwen3.6:35b`）。
- Codex はモデル一覧を取得できないため、`models` は `null` になります。ChatGPT の契約で利用できるモデル名をそのまま渡してください。
- API エージェントでは、その API が受け付けるモデル ID をそのまま指定できます（例：`{"claude-api":"claude-sonnet-5-5"}`）。一覧は取得しないので `models` は `null` です。
- 同時実行数とロックの単位はエージェントごとのままで、モデルを変更しても変わりません。

レビューとクロスチェックでは既定で両方のエージェントを使用し、委譲の既定は Codex の `read-only` です。各エージェントは `AGENT_GATEWAY_MAX_CONCURRENCY` 件（既定 2）まで同時実行でき、上限を超えた依頼は到着順に待機します。この上限は同一マシン上のすべてのゲートウェイプロセスで共有され、`AGENT_GATEWAY_LOCK_DIR` 配下のロックで制御されます。エージェント別に変更したい場合は `CODEX_MAX_CONCURRENCY`、`AGY_MAX_CONCURRENCY`、`API_MAX_CONCURRENCY`（API エージェント3つそれぞれに適用）を指定します。同じチェックアウトに対する書き込み委譲は、エージェントや同時実行数の設定にかかわらず常に1件ずつ実行されます。待機時間はエージェントの実行タイムアウトに含まれません。MCP クライアントからキャンセルが通知されると、待機中の依頼は破棄され、実行中の CLI は終了します。ロックを取得できなかった場合、書き込み委譲は再試行可能なエラーを返し、読み取り専用の依頼はロックなしで続行できます。なお、ロックに記録されたプロセスがすでに終了している場合は回復します。使用量は CodexBar で確認してください。

### 認証と権限

- `codex login` で ChatGPT に、`agy` で Google AI サブスクリプションを利用する Google アカウントにサインインしておきます。認証には各 CLI が保持している情報を使用します。
- 読み取り専用のタスクは、作業用の空ディレクトリで実行します。ゲートウェイが許可されたファイルの実パスを検証し、サイズ制限および機密情報の除外・マスキングを適用したうえでプロンプトへ渡します。Codex ではシェル、MCP、Web 検索を無効化し、Antigravity では Plan モードでファイル、シェル、MCP、URL の操作を拒否します。
- 書き込み委譲（`permission: "workspace-write"`）で指定する `workspace` は、次のいずれかに該当する必要があります。いずれも読み取り許可範囲内にあることが前提です。
  - `AGENT_GATEWAY_WORKTREE_REPOS` 配下のリポジトリに属する、リンクされた git worktree のルート。本体のチェックアウトは拒否されます。worktree は呼び出し側が `git worktree add` で作成し、必要な依存関係があれば事前にインストールしておきます。プロジェクトごとの設定は不要です。
  - `AGENT_GATEWAY_WRITABLE_ROOTS` の要素と実パスが一致するディレクトリ（従来の方式）。
- Codex では、権限プロファイルによって対象チェックアウトと実行用ディレクトリへの書き込みを許可しつつ、コマンドからのネットワーク通信と追加承認を無効化します。既知の認証ファイルや `.git`、`.claude` はアクセス拒否の対象です。未分類の機密情報がある場合は、`AGENT_GATEWAY_DENIED_PATHS` に指定してください。エージェントはコミットを行いません。実行結果の `changes` に `git status --porcelain` の出力が入るため、呼び出し側で差分を確認して取り込みます。なお、タイムアウトした場合は、それまでに実行された変更がディスク上に残ることがあります。
- Antigravity への書き込み委譲は既定で有効になっており、`AGY_WORKSPACE_WRITE=0` で無効化できます。実行時は worktree を作業ディレクトリとして `--mode accept-edits` で起動し、MCP と URL は拒否したまま、ホーム配下の認証情報の場所（`~/.ssh`、`~/.aws`、`~/.claude`、`~/.config` など）と `AGENT_GATEWAY_DENIED_PATHS` に対するファイルツールの読み書きを拒否します。Codex と同様にシェルコマンド（テストやビルド）も実行可能です。コマンドは agy の端末サンドボックス（`--sandbox`、macOS では seatbelt）内でのみ実行し、サンドボックス外での実行（`unsandboxed`）は拒否します。`AGY_RUN_COMMANDS=0` を指定すれば編集のみに戻せます。Codex との違いは、制限の内容を agy のサンドボックスに委ねている点です。Codex ではゲートウェイが「ネットワーク無効、worktree 以外は書き込み不可」を指定しますが、agy ではそのような指定ができないため、サンドボックスの既定の挙動に依存します。agy 1.5.27（macOS）で確認した範囲では、worktree 外への書き込みは `Operation not permitted` となり、外部への通信は名前解決の段階で失敗します。ただし、コマンドからホーム配下の認証情報を読み取れるかどうかは未確認です。
- `.claude` については、ホーム直下（`~/.claude`）とプロジェクト内の設定ファイルの読み取りを拒否しています。一方、プロジェクト内の `.claude/skills`、`rules`、`commands`、`agents`、`worktrees` は読み取れます。ディレクトリを `paths` に渡した場合は `.claude` 配下が探索されないため、必要なものはパスを直接指定してください。
- `status` は Codex の ChatGPT ログイン状態を確認します。Antigravity については CLI とモデル一覧の取得可否を確認し、ログイン状態は `authentication: "unverified"` と報告します。

```json
{
  "task": "キャッシュの更新処理を修正し、既存テストを実行する",
  "agent": "codex",
  "permission": "workspace-write",
  "workspace": "/Users/you/Projects/isolated-checkout"
}
```

## インストールと既存登録の移行

新規導入や更新の際は、リポジトリ直下の `./setup.sh` を使用してください。ビルド、Claude Code への登録、ルールとフックの配置、状態確認までを一括で行います（使い方は[直下の README](../README.md)を参照してください）。以下では、旧 `cross-review` の登録を移行する場合と、手動で登録する場合の手順を説明します。なお、ルールとフックだけを再配置したい場合は `npm run install:global` を使用します。

```sh
cd agent-gateway-mcp
npm ci
npm run build
npm run migrate:mcp -- --dry-run
npm run migrate:mcp
```

移行スクリプトは、Claude Code のユーザー設定、標準の macOS 版 Claude Desktop 設定、およびこのリポジトリの `.mcp.json` を確認します。別の設定ファイルを対象にする場合は、`npm run migrate:mcp -- /absolute/path/to/config.json` のように指定してください。旧登録名と実行パスを更新しつつ、読み取り許可とモデルの設定を引き継ぎ、変更前の設定ファイルはバックアップします。移行は Claude を終了した状態で実行し、完了後に再起動してください。

`cross_review` と `cross_review_status` は移行期間中のエイリアスとして残しています。`reviewers: ["codex", "gemini"]` や従来の `CROSS_REVIEW_*` による読み取り設定も引き続き受け付けます。MCP クライアントからの名前空間付き参照は、`mcp__agent-gateway-mcp__review` などの新しい名前に更新してください。移行が完了したら、`AGENT_GATEWAY_LEGACY_TOOLS=false` を設定することで旧ツール名を無効化できます。

### Claude Code へ新規登録

```sh
claude mcp add agent-gateway-mcp --scope user \
  -e AGENT_GATEWAY_ALLOWED_ROOTS="$HOME/Projects" \
  -e CODEX_BIN="$(command -v codex)" \
  -e AGY_BIN="$(command -v agy)" \
  -- "$(command -v node)" "$PWD/dist/index.js"
```

### Claude Desktop へ新規登録

`~/Library/Application Support/Claude/claude_desktop_config.json` の `mcpServers` に以下の設定を追加します。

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
| `AGENT_GATEWAY_ALLOWED_ROOTS` / `AGENT_GATEWAY_WRITABLE_ROOTS` | 空。macOS/Linux ではパスをコロン区切りで指定します |
| `AGENT_GATEWAY_WORKTREE_REPOS` | 空。この配下のリポジトリに属する、リンクされた worktree を書き込み可能にします（コロン区切り） |
| `AGENT_GATEWAY_DENIED_PATHS` | 空。追加で拒否するパスをコロン区切りで指定します |
| `AGENT_GATEWAY_MAX_CONCURRENCY` | 2。エージェントごとの同時実行数（最大 8）。`CODEX_MAX_CONCURRENCY`、`AGY_MAX_CONCURRENCY`、`API_MAX_CONCURRENCY` で個別に上書きできます |
| `AGENT_GATEWAY_PROGRESS_SEC` | 20。進捗通知の間隔 |
| `AGENT_GATEWAY_TIMEOUT_SEC` | 300 |
| `AGENT_GATEWAY_MAX_FILES` / `AGENT_GATEWAY_MAX_FILE_BYTES` / `AGENT_GATEWAY_MAX_TOTAL_BYTES` | 50 / 200,000 / 1,000,000 |
| `CODEX_MODEL` / `CODEX_EFFORT` | `gpt-6.2-sol` / `medium` |
| `AGY_MODEL` / `AGY_EFFORT` | `gemini-4-neon-high` / `high` |
| `AGY_OPUS_MODEL` / `AGY_OPUS_EFFORT` | `claude-opus-5-5-high` / `high`。接尾辞と effort を揃えます |
| `OPENAI_API_KEY` | なし。設定すると `openai-api` が有効になります |
| `GEMINI_API_KEY`（または `GOOGLE_API_KEY`） | なし。設定すると `gemini-api` が有効になります |
| `ANTHROPIC_API_KEY` | なし。設定すると `claude-api` が有効になります |
| `OPENAI_API_MODEL` / `OPENAI_API_EFFORT` | `gpt-6.3-astra` / `medium` |
| `GEMINI_API_MODEL` / `GEMINI_API_EFFORT` | `gemini-4-neon` / `high` |
| `CLAUDE_API_MODEL` / `CLAUDE_API_EFFORT` | `claude-opus-5-5` / `high`。effort に `default` を指定すると API の既定値を使います |
| `LOCAL_MODEL` / `LOCAL_EFFORT` | `qwen3.8:27b` / `medium` |
| `LOCAL_BASE_URL` | `http://127.0.0.1:11434`。このマシンのアドレスのみ指定できます |
| `LOCAL_CONTEXT_TOKENS` | 65,536（最小 32,768）。大きくすると長い入力を扱えますが、メモリの使用量が増えます。書き込みの依頼では Codex 側の上限だけが変わるため、Ollama 側も `OLLAMA_CONTEXT_LENGTH` で同じ値以上にしてください |
| `LOCAL_TIMEOUT_SEC` / `LOCAL_MAX_CONCURRENCY` | 1200 / 1 |
| `AGY_WORKSPACE_WRITE` | `true`。Antigravity に worktree への書き込みを許可します。`0` を指定すると読み取り専用になります |
| `AGY_RUN_COMMANDS` | `true`。Antigravity の書き込みタスクで、端末サンドボックス内のコマンド実行を許可します。`0` を指定すると編集のみになります |
| `AGY_JSON_SCHEMA` / `AGY_SANDBOX` | `true` / `false`。`AGY_SANDBOX=1` を指定すると、読み取りタスクにも端末サンドボックスを適用します |
| `GIT_BIN` | `git`。`diffRef` と worktree の確認に使用します |
| `AGENT_GATEWAY_LEGACY_TOOLS` | `true` |
| `AGENT_GATEWAY_LOCK_DIR` | `~/.cache/agent-gateway-mcp`。エージェントの実行枠とチェックアウトごとのロックに使用します |

移行後は、`status` と小さなファイルに対する `review` を実行することで接続を確認できます。
