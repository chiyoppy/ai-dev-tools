# cross-review-mcp

Claude から Codex と Gemini にコードレビューを依頼し、結果を突き合わせるためのローカル MCP サーバー（stdio）です。

| 項目 | 採用技術 |
| --- | --- |
| Primary Agent | Claude（Claude Desktop / Claude Code） |
| インターフェース | MCP（stdio） |
| 実装言語 | TypeScript（Node.js 20 以上） |
| Codex 接続 | Codex CLI + ChatGPT OAuth（OpenAI API キーは使わない） |
| Gemini 接続 | Antigravity CLI（`agy`）+ Google アカウント（Google AI Pro など）。フォールバックで Gemini CLI + `GEMINI_API_KEY` |
| Secrets 管理 | agy はサインインを agy 自身が保持（このサーバーは触らない）。API キー方式のときは 1Password Environments（`.env` をローカルにマウント） |
| 並列制御 | `Promise.allSettled` |
| 出力形式 | JSON Schema（両者共通） |
| 実行権限 | Read-only Sandbox |

## ツール

| ツール | 用途 |
| --- | --- |
| `cross_review` | ファイル／ディレクトリ（と任意の diff）を Codex と Gemini に並列でレビューさせ、指摘を比較する |
| `cross_check` | Claude 自身の分析（レビュー結果、バグの原因推定、修正案など）を両者に検証させる |
| `cross_review_status` | CLI のインストール、Codex の ChatGPT ログイン、Gemini 側（agy のサインイン、または API キーの取得可否）、Gemini のバックエンド、許可ディレクトリを確認する（キーやトークンは返さない） |
| `cross_review_quota` | Codex と Gemini の残り使用量を返す（下記「残り使用量」参照。キーやトークンは返さない） |

### レビューの観点と判定（`cross_review`）

`cross_review` は `kind` で何をレビューするかを指定できます。省略すると `code` です。

| `kind` | 対象 | 見ること |
| --- | --- | --- |
| `code` | コードの変更 | 出荷前に作者が直したい不具合（バグ、セキュリティ、データ消失、エラー処理、通常の使い方で起きる競合、保守性） |
| `design` | 設計書 | 要件を最も単純な仕組みで満たすか、過不足、安全性。実装の細かい順序やタイミングはコードレビューに回す |
| `test_plan` | 検証計画 | 各要件を最少の確認で確かめられるか、壊れた実装でも通る確認、不安定な確認 |

どの `kind` でも、指摘には「具体的な引き金（誰が、どの状態で、何をするか）」と「利用者やデータに起きること」を求めます。通常の使い方で起きないもの（本人にしか害のない細工、開発時だけの動作、プラットフォーム API の仕様違反、独立した失敗の同時発生、人が偶然には入れない短い間）は指摘にしません。

`severity` は起きやすさと結果を合わせて付けます。`verdict` は `severity` から決まります。

`test_plan` だけは重さの物差しが違います。計画の抜けは製品の不具合ではないので、「計画どおりに確かめたとき、出荷前に何に気づけないか」で付けます。

| `severity`（`test_plan`） | 条件 |
| --- | --- |
| `critical` | 秘密・権限・保存データに関する要件が満たされていなくても計画が通り、計画のほかの確認でも分からない |
| `high` | ある要件を確かめる確認が、計画のどこにも無い（自動テスト・AI の確認・人の確認のどれかがあれば「ある」と数える） |
| `medium` | 要件は確かめているが、要件自身が区別している場合の片方を確かめていない。または確認が不安定 |
| `low` | 確認をもっと厳しく・深くできる、テストの準備や手順の細部（権限、待ち、ヘルパー、制限時間、どのブラウザで開くか）、重複や費用の高い確認 |

`test_plan` では、設計が排除している実装を想像して「この確認はすり抜けられる」と指摘することはしません。

2回目以降のレビューでは、直した指摘は「元の指摘が成り立たなくなった」時点で完了です。直した箇所をさらに深く確かめるよう求める指摘（追加した確認がもっと確かめられる、など）は出しません。

| `verdict` | 条件 |
| --- | --- |
| `request_changes` | `critical` か `high` が1件以上 |
| `comment` | `critical`・`high` は無く、`medium` が1件以上。作業は進めてよく、直すかどうかは作者が決める |
| `approve` | `low` より重い指摘が無い |

`instructions` には、製品の前提（何の製品で誰が使うか）、対象外、決定済みのことと受け入れたリスクを書きます。そこに書いたことは指摘になりません。2回目以降のレビューでは、何回目かと、前回の指摘と対応の一覧も書きます。その場合レビュアーは、前回の指摘が直ったかと、直したことで生まれた問題を見て、変えていない部分の新しい指摘は `critical`・`high` に限ります。

### 出力

両レビュアーは同じスキーマで返します（`src/schema.ts`）。

```jsonc
{
  "results": [
    {
      "reviewer": "codex",            // "codex" | "gemini"
      "status": "ok",                 // "ok" | "error" | "timeout" | "skipped"
      "durationMs": 41230,
      "model": null,
      "summary": "...",
      "verdict": "request_changes",   // "approve" | "comment" | "request_changes"
      "findings": [
        {
          "severity": "high",         // "critical" | "high" | "medium" | "low" | "info"
          "file": "/Users/you/Projects/app/src/cache.ts",
          "line": 42,                 // null = 行に紐づかない
          "title": "...",
          "message": "...",
          "suggestion": "..."         // null 可
        }
      ],
      "error": null
    },
    { "reviewer": "gemini", "...": "..." }
  ],
  "comparison": {                     // 両方 ok のときだけ。片方失敗なら null
    "agreed":     [{ "file": "...", "line": 42, "codex": { }, "gemini": { } }],
    "codexOnly":  [ ],
    "geminiOnly": [ ],
    "verdicts": { "codex": "request_changes", "gemini": "comment", "agree": false }
  },
  "files":   ["/Users/you/Projects/app/src/cache.ts"],
  "skipped": [{ "path": "/Users/you/Projects/app/.env", "reason": "secret file (.env)" }]
}
```

`comparison.agreed` は「同じファイルで行番号の差が 3 行以内」の指摘を同一とみなした機械的な突き合わせです。最終判断は Claude が `message` を読んで行ってください。

片方が失敗・タイムアウトしても、もう片方の結果は返ります（失敗側は `status` と `error` が入る）。

### 残り使用量（`cross_review_quota`）

取得できるものだけを返し、取得できないものは「不明」と明示します。

| | 取れるもの | 取れないもの |
| --- | --- | --- |
| Codex（ChatGPT ログイン） | プランの使用枠（例: 5 時間枠・週枠）ごとの使用率／残り率とリセット時刻、Codex が返す場合はクレジット残高（`hasCredits` / `unlimited` / `balance`）とプラン種別 | 枠の絶対量（メッセージ数など。OpenAI は割合でしか返さない） |
| Gemini（agy、既定） | `agy usage --json` が返すサブスクリプションの枠ごとの残り率（Gemini Models の 5 時間枠・週枠など）とリセット時刻、agy 自身の表（`table`）、このサーバーが送ったリクエスト数とトークン数 | 枠の絶対量（agy は割合でしか返さない） |
| Gemini（AI Studio の API キー、`GEMINI_BACKEND=gemini-cli`） | このサーバーが送ったリクエスト数とトークン数（今日＝太平洋時間の日付／起動以降、モデル別）、最後に受けたクォータエラー（429）、AI Studio の制限・使用量ページの URL | 残りクォータ・残高（API キーで読める API もレスポンスヘッダーも無い。無料枠には前払いクレジット自体が無い） |

- Codex は `codex app-server` の `account/rateLimits/read`（Codex IDE 拡張と同じ JSON-RPC）で取得します。認証は Codex 自身が行い、このサーバーは `~/.codex/auth.json` もトークンも読みません。
- agy は `agy usage --json` で取得します（会話は始めないのでクォータは消費しない）。agy の認証情報はこのサーバーは読みません。
- Gemini のカウントはメモリ上だけで、MCP サーバーが再起動すると 0 に戻ります。AI Studio 側の実数は https://aistudio.google.com/rate-limit と https://aistudio.google.com/usage で確認してください。1 日の上限（RPD）は太平洋時間の 0 時にリセットされます。

## セキュリティ設計

- **読めるパスは許可リストのみ**: `CROSS_REVIEW_ALLOWED_ROOTS` のディレクトリ配下だけ。シンボリックリンクは実体パスで判定するので、リンク経由で外に出られない。
- **秘密ファイルは許可リスト内でも拒否**: `.env` / `.env.*`（`.env.example` などテンプレートは可）、`.ssh` `.gnupg` `.aws` `.kube` `.docker` `.codex` `.gemini` `.git` 配下、`~/.config/gcloud`、`id_rsa` 系、`*.pem` `*.key` `*.p12` `*.tfvars` `*.tfstate`、`.npmrc` `.netrc` `.git-credentials`、`credentials*.json`、`secrets.*` など（`src/pathGuard.ts`）。`GEMINI_ENV_FILE` 自体も拒否。
- **ファイル内容のキーも伏せる**: レビュアーに送る前に `AIza…` `sk-…` `ghp_…` 秘密鍵ブロックなどを `[REDACTED]` に置換。
- **CLI はファイルを直接読まない**: サーバーが許可済みファイルの内容をプロンプトに埋め込み、CLI は空の一時ディレクトリで動かす。
- **Read-only**:
  - Codex: `codex exec --sandbox read-only -c approval_policy="never"`
  - Gemini（agy）: `--mode plan`（読み取り専用の検索・閲覧ツールのみ）に加えて、`--settings` でこの実行だけ `read_file(*)` `write_file(*)` `command(*)` `mcp(*)` `read_url(*)` `execute_url(*)` を deny。ヘッドレスでは承認を求められないので、承認が必要な操作も agy 自身が拒否する。`--disable-slash-commands` は agy 1.5 では plan モードを無効にしてしまうので使わない。
  - Gemini（Gemini CLI）: `--approval-mode plan`（読み取り専用モード）、`-e none` と `--allowed-mcp-server-names` で拡張・MCP サーバーを読み込まない。`GEMINI_SANDBOX=1` で `--sandbox` も付く。
- **agy の使い方は規約の範囲内**: [Antigravity FAQ](https://antigravity.google/docs/faq/) で許可されている「改変していない CLI をヘッドレス（`agy -p`）で実行」「別のハーネスからツール／サブエージェントとして呼ぶ」形だけを使う。インストール済みの `agy` をそのまま起動し、OAuth トークンなどの認証情報は読まない・渡さない（`GEMINI_API_KEY` も agy には渡さない）。1 回の呼び出しは 1 件の完結したコードレビュー依頼で、会話の継続や外部エージェントループの推論バックエンドとしての利用はしない。
- **キーを渡す相手を限定**: 子プロセスには最小限の環境変数だけを渡す。`GEMINI_API_KEY` は Gemini にだけ。`OPENAI_API_KEY` / `CODEX_API_KEY` はどちらにも渡さず、Codex は `forced_login_method="chatgpt"` で ChatGPT ログインを強制。
- **キーは出力・ログに出ない**: ツール結果とログ（stderr）はすべて、既知のキーの値とキー形式の文字列を伏せてから出す。`dotenv.config()` は stdout に書くことがあり MCP を壊すため使わず、`dotenv.parse()` だけを使う。

注意: Codex の read-only サンドボックスは書き込みとネットワークを止めますが、ディスクの読み取りは止めません。このサーバーは「ツールを使わず、渡した内容だけでレビューせよ」と指示し、空ディレクトリで実行することで影響を抑えています。

## セットアップ（macOS）

### 1. ビルド

```sh
cd ~/Projects/ai-dev-tools/cross-review-mcp   # クローン先に合わせて変更
npm ci
npm run build
npm test
```

### 2. Codex CLI（ChatGPT ログイン）

```sh
npm i -g @openai/codex       # または brew install codex
codex login                  # ブラウザで ChatGPT アカウントにサインイン
codex login status           # "Logged in using ChatGPT" と出ればOK
```

API キーでログインしている場合は `codex logout` してから `codex login` し直してください。

### 3. Antigravity CLI（agy）にサインイン（既定）

```sh
~/.local/bin/agy --version      # 1.5.27 以上を想定
~/.local/bin/agy                # 初回だけ対話モードで起動し、Google AI Pro のアカウントでサインイン
~/.local/bin/agy usage          # Gemini Models の残りが表示されればOK
```

インストーラーは `~/.local/bin/agy` に置きます。`AGY_BIN` を省略するとサーバーはここを自動で使います。

ヘッドレス実行は 1 回ごとに agy の会話として保存されます（`agy conversations list` で見える）。不要なら `agy conversations clean` で整理してください。

### 3b. Gemini CLI と 1Password Environments（`GEMINI_BACKEND=gemini-cli` のときだけ）

```sh
npm i -g @google/gemini-cli  # または brew install gemini-cli
```

1. 1Password デスクトップアプリで **Developer → Environments** を開き、Environment（例: `cross-review`）を作る。
2. 変数 `GEMINI_API_KEY` に [Google AI Studio](https://aistudio.google.com/apikey) で発行したキーを入れる。
3. **Destinations → Local .env file** で、マウント先を例えば `~/.config/cross-review/gemini.env` にする（先に `mkdir -p ~/.config/cross-review`）。

このファイルは 1Password が読み出し時に中身を渡す名前付きパイプで、ディスクにキーは残りません。1Password がロック中だと読み取りが止まるため、サーバーは 10 秒でタイムアウトしてエラーを返します（Codex の結果は返ります）。

同じパイプを 2 つの読み手が同時に開くと 1 回分の中身が分け合われ、片方が空や途中までしか読めません。そのためサーバーは次のようにして読みます。

- 同じプロセス内の同時読み取りは 1 回にまとめ、別プロセス（別の Claude セッションが起動したサーバー）とも `~/.cache/cross-review-mcp/` のロックで 1 つずつ読む。
- 読めたキーはメモリにだけ `GEMINI_KEY_CACHE_TTL_SEC`（既定 600 秒）保持する。ディスクやログには書かない。
- 空で返ってきたときは少し待って最大 3 回まで読み直す（ロック中のタイムアウトは読み直さない）。
- Gemini がキーを拒否したらキャッシュを捨てて読み直し、キーが変わっていれば（ローテーション）1 回だけレビューをやり直す。再起動は不要。

### 4. 絶対パスを調べる

Claude Desktop は最小限の PATH でサーバーを起動するので、すべて絶対パスで指定します。

```sh
which node codex; ls ~/.local/bin/agy
```

## Claude Desktop に登録

`~/Library/Application Support/Claude/claude_desktop_config.json` に追加して、Claude Desktop を再起動します。

```json
{
  "mcpServers": {
    "cross-review": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/YOU/Projects/ai-dev-tools/cross-review-mcp/dist/index.js"],
      "env": {
        "CROSS_REVIEW_ALLOWED_ROOTS": "/Users/YOU/Projects",
        "CODEX_BIN": "/opt/homebrew/bin/codex",
        "AGY_BIN": "/Users/YOU/.local/bin/agy"
      }
    }
  }
}
```

`CODEX_BIN` / `GEMINI_BIN` を絶対パスにすると、そのディレクトリが子プロセスの PATH の先頭に入り、Gemini CLI の `#!/usr/bin/env node` も解決されます。

## Claude Code に登録

```sh
claude mcp remove cross-review --scope user 2>/dev/null
claude mcp add cross-review --scope user \
  -e CROSS_REVIEW_ALLOWED_ROOTS="$HOME/Projects" \
  -e CODEX_BIN="$(which codex)" \
  -e AGY_BIN="$HOME/.local/bin/agy" \
  -- "$(which node)" "$HOME/Projects/chiyoppy/ai-dev-tools/cross-review-mcp/dist/index.js"

claude mcp list   # cross-review が ✓ Connected になればOK
```

API キー方式に戻すときは `-e GEMINI_BACKEND=gemini-cli -e GEMINI_BIN="$(which gemini)" -e GEMINI_ENV_FILE="$HOME/.config/cross-review/gemini.env"` を付けて登録し直します。

Claude Code では 1 回の呼び出しが長くなるので、必要なら `MCP_TOOL_TIMEOUT` を延ばしてください（例: `MCP_TOOL_TIMEOUT=600000 claude`）。

## 動作確認

Claude に次のように頼みます。

1. 「cross_review_status を実行して」→ 両方 `ok: true` になるか確認
2. 「`~/Projects/app/src/cache.ts` を cross_review で見て、Codex と Gemini の指摘を比べて」
3. 「さっきのバグの原因分析を cross_check で検証して」
4. 「Codex と Gemini の残りを cross_review_quota で教えて」

MCP Inspector でも試せます: `npm run inspect`（環境変数は先に export しておく）。

## 設定一覧

| 環境変数 | 既定値 | 説明 |
| --- | --- | --- |
| `CROSS_REVIEW_ALLOWED_ROOTS` | （なし＝全拒否） | 読み取りを許可するディレクトリ。`:` 区切りで複数可、`~` 可 |
| `CODEX_BIN` | `codex` | Codex CLI のパス |
| `GEMINI_BACKEND` | `agy` | `agy`（Antigravity CLI + Google アカウント）か `gemini-cli`（Gemini CLI + API キー） |
| `AGY_BIN` | `~/.local/bin/agy`（無ければ `agy`） | Antigravity CLI のパス |
| `AGY_MODEL` | `gemini-4-neon-high` | `agy models` の ID。`default` で agy 自身の既定。ヘッドレスでは受け付けないモデルがある（AI Pro で `gemini-4-carbon-high` は "not recognized"、Neon と Hydrogen は可） |
| `AGY_EFFORT` | `high` | `none` / `low` / `medium` / `high` / `xhigh` / `max`。`default` でモデルの既定 |
| `AGY_JSON_SCHEMA` | `true` | `--json-schema` で結果スキーマを agy に強制させる。`false` ならプロンプト内のスキーマだけで解析 |
| `AGY_SANDBOX` | `false` | `true` で agy に `--sandbox` を付ける |
| `GEMINI_BIN` | `gemini` | Gemini CLI のパス（`gemini-cli` のとき） |
| `GEMINI_ENV_FILE` | （なし） | `gemini-cli` のとき、1Password がマウントする `.env`。未指定時はサーバー自身の `GEMINI_API_KEY` を使う |
| `GEMINI_KEY_CACHE_TTL_SEC` | `600` | `GEMINI_ENV_FILE` から読んだキーをメモリに保持する秒数。`0` で毎回読む（読み取りの直列化は常に有効） |
| `CODEX_MODEL` / `GEMINI_MODEL` | CLI の既定 | 使うモデル（`GEMINI_MODEL` は `gemini-cli` のとき） |
| `GEMINI_APPROVAL_MODE` | `plan` | `plan`（読み取り専用）か `default`。書き込みを許すモードは受け付けない |
| `GEMINI_SANDBOX` | `false` | `true` で Gemini に `--sandbox` を付ける（macOS Seatbelt） |
| `CROSS_REVIEW_TIMEOUT_SEC` | `300` | レビュアーごとのタイムアウト（ツール引数 `timeoutSec` で上書き可） |
| `CROSS_REVIEW_MAX_FILES` | `50` | 1 回に送るファイル数の上限 |
| `CROSS_REVIEW_MAX_FILE_BYTES` | `200000` | 1 ファイルの上限 |
| `CROSS_REVIEW_MAX_TOTAL_BYTES` | `1000000` | 合計の上限 |

## トラブルシューティング

- **`Command not found: codex`**: `CODEX_BIN` / `GEMINI_BIN` を絶対パスに。
- **Codex が認証エラー**: `codex login status` を確認し、ChatGPT でログインし直す。
- **`Timed out reading env file`**: 1Password のロックを解除する。Environment の Destination が有効か確認する。
- **`Gemini (agy) failed ... authentication required`**: ターミナルで `~/.local/bin/agy` を起動してサインインし直す。
- **`Gemini (agy) returned an empty response`**: agy がツール（シェルなど）を使おうとして拒否されると、成功扱いでも空の応答になります。もう一度実行するか、`AGY_MODEL` を変えてください。
- **`Gemini rejected the API key`**: 1Password Environment の `GEMINI_API_KEY` を確認。
- **ログ**: Claude Desktop は `~/Library/Logs/Claude/mcp-server-cross-review.log`。キーは伏せ字で出ます。

## 開発

```sh
npm run typecheck
npm test          # 本物の CLI の代わりに test/fixtures/bin の偽 CLI を使う
npm run build
```
