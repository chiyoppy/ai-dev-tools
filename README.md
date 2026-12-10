# ai-dev-tools

Claude Code を司令塔として [pstack](https://github.com/cursor/plugins/tree/main/pstack) のワークフローで開発を進め、必要に応じて Codex（OpenAI）と Antigravity（Gemini、および Google のプランで動く Claude Opus）へ作業を振り分けます。この開発環境をマシンに一度セットアップするだけで、どのプロジェクトでも同じように使えるようにするリポジトリです。

```
Claude Code（Opus 5.5）        判断と統合
   │
pstack                         進め方（architect、arena、interrogate、tdd、verify …）
   │   ← ルール1枚で、他社モデルの席をゲートウェイに回す
Agent Gateway MCP              他社エージェントの実行、権限の制御、結果の正規化
   │                           review / cross_check / delegate / status
Codex CLI ・ Antigravity CLI
```

各プロジェクトのリポジトリに配置するのは、そのアプリの動かし方と検証手順をまとめた verify スキルだけです。それ以外はすべて、このリポジトリからマシンに導入します。

## 入っているもの

- **`agent-gateway-mcp/`** は、Claude Code から Codex と Antigravity を呼び出すためのローカル MCP サーバーです。読み取り・書き込みの許可範囲を制御し、機密情報とみられるファイルを除外したうえでエージェントへ渡します。設定値の一覧や詳細な挙動は [agent-gateway-mcp/README.md](agent-gateway-mcp/README.md) を参照してください。
- **`claude-global/`** は、マシン共通で Claude Code に読み込ませるファイル群です。pstack で他社モデルに割り当てる席をゲートウェイ経由に切り替えるルールと、Claude が `codex exec` や `agy -p` を直接実行しようとした際に止めるフックが含まれています。
- **`setup.sh`** は、上記の2つをこのマシンへ導入するためのスクリプトです。
- **`.claude/skills/`** は、このリポジトリ自身の verify スキルです。ゲートウェイを変更した際の検証手順がまとめられています。

## 最初の1回（マシンごと）

事前に必要なものは、Node.js 20.11 以上、git、Claude Code、Codex CLI、Antigravity CLI（`agy`）です。Codex は `codex login` で ChatGPT に、`agy` は一度起動して Google アカウントにサインインしておいてください。サインインだけはスクリプトで自動化できません。

準備ができたら、このリポジトリのディレクトリで次のコマンドを実行します。

```sh
./setup.sh
```

このスクリプトは、前提条件の確認とゲートウェイのビルドを行ったうえで、Claude Code のユーザースコープ（すべてのプロジェクトで有効）にサーバーを登録します。あわせてルールとフックを `~/.claude` に配置し、最後に登録したサーバーを一度起動して状態を表示します。不足しているものがある場合は、何も変更せず導入方法を表示して終了します。

何度実行しても問題ありません。反映されるのは差分のみで、すでに登録済みの設定（モデルの指定など）はそのまま保持され、置き換えられたファイルはバックアップされます。事前に変更内容を確認したい場合は、`./setup.sh --dry-run` を実行してください。

リポジトリの配置先が `~/Projects` 以外の場合は、`./setup.sh --projects-root ~/src` のように指定してください。エージェントが読み取れるのはこのディレクトリ配下のみで、書き込みもその配下にあるリポジトリの git worktree に限定されます。

pstack を未導入の場合は、スクリプトの案内に従って Claude Code 上で次のコマンドを実行します。

```
/plugin marketplace add cursor/plugins
/plugin install pstack@cursor-plugins
/pstack:setup-pstack
```

完了したら、Claude Code のセッションを開き直してください。ルールと MCP サーバーは新しいセッションから有効になります。

## 新しいプロジェクトで使うとき

リポジトリを `~/Projects`（または `--projects-root` で指定したディレクトリ）の配下に置けば、追加の設定は不要です。ゲートウェイもルールもユーザースコープで入っているため、そのまま利用できます。

あらかじめ用意しておくとよいのは、そのプロジェクト用の verify スキルだけです。Claude Code でプロジェクトを開いて `/pstack:create-verification-skill` を実行すると、アプリの起動方法、操作手順、証跡の残し方を調査し、`.claude/skills/verify-<アプリ名>/` へ書き出します。これをリポジトリにコミットしておけば、以降のどのセッションでも実際に動かして検証できるようになります。依存関係のインストール手順（`npm ci` など）もあわせて記載しておくと、worktree での作業前の準備に使われます。

## 日々の使い方

普段は Claude Code に通常どおり指示を出すだけです。他社モデルが関わる場面では、ルールに従って Claude がゲートウェイを呼び出します。

**変更を厳しく見てほしいとき。** 「この変更を interrogate して」と依頼します。Claude は自系列のモデルに加え、Codex と Gemini にも同じ変更を調査させます。差分は Claude が貼り付けるのではなく、ゲートウェイが git から直接取得します。他社モデルの指摘のうち、Claude が実際に実行して再現できたものだけが報告に残ります。

**設計や実装を複数案から選びたいとき。** 「arena で3案出して」と依頼します。Claude は案ごとに git worktree を作成し、Claude 系の案は自身のサブエージェントに、他社モデルの案は Codex と Antigravity に作成させます。書き込みは各 worktree 内でのみ行われ、元のチェックアウトには触れません。採点は Claude と他社のモデル（Codex または Gemini）が行い、Claude がベースにする案を選んだうえで、他の案の良い点を取り込みます。

**自分の分析が合っているか確かめたいとき。** 「この原因分析を Codex と Gemini に確認して」と依頼します。Claude は自身の結論と根拠となるファイルを渡し、両者の判定と意見が食い違った点を返します。

**まとまった作業を任せたいとき。** 「これは Codex に委譲して」と依頼します。調査のみであれば読み取り専用で実行し、コードを書かせる場合は worktree を作成して任せます。エージェントはコミットを行いません。Claude が変更ファイルの一覧と差分を確認し、実際に動かして検証してから取り込みます。Claude の利用枠を使わずに Opus を利用したい場合は、「agy の Opus に委譲して」と依頼できます。

**作業を任せる先のモデルを切り替えたいとき。** その場限りであれば、「これは agy の Gemini に委譲して」「Codex のモデルは gpt-6.2-sol で」のように指定します。普段の割り当てを変更したい場合は、`~/.claude/rules/agent-gateway-models.md` を編集してください。このファイルは、Claude が他へ任せる作業（実装の委譲、arena の各案、interrogate の検証役、レビュー、swarm、調査）ごとに使用するモデルを1行ずつ並べた表です。席は `claude opus high`（Claude のサブエージェント）、`codex`、`antigravity claude-opus-5-5-high` のように記述します。`setup.sh` は初回のみこのファイルを作成し、以後は上書きしません。選択可能なモデルは「ゲートウェイの status を見せて」で確認できます。

**状態を確認したいとき。** 「ゲートウェイの status を見せて」と依頼すると、各エージェントのモデル、サインイン状態、同時実行数の上限、読み取り・書き込みの許可範囲を確認できます。

同一エージェントへの依頼は同時に2件まで実行され、超過分は順番に待機します。複数のプロジェクトで並行利用しても、上限はマシン全体で共有されます。長時間の作業中は、進捗状況が Claude Code へ定期的に通知されます。

## 設定を変える

設定を変更する場合は、`./setup.sh` にオプションを付けて再実行するのが基本です。

- `--projects-root <ディレクトリ>` は、読み取りおよび worktree への書き込みを許可するディレクトリを変更します。
- `--no-hook` は、直接実行を止めるフックを導入しません。すでに導入済みの場合は解除します。
- `--agy-write off` は、Antigravity のエージェントを読み取り専用にします。既定では Codex と同様に worktree への書き込みを許可しています。Antigravity はシェル、MCP、URL を拒否した状態で動作し、認証情報の場所も個別に拒否します（詳細は [agent-gateway-mcp/README.md](agent-gateway-mcp/README.md) の「認証と権限」を参照してください）。`--agy-write on` で元に戻せます。

同時実行数やモデルなど、その他の設定値は Claude Code への登録に含まれる環境変数で決まります。変更したい場合は、`claude mcp remove agent-gateway-mcp --scope user` で一度登録を解除してから値を付けて再登録するか、`~/.claude.json` の該当箇所を編集してください。たとえば `AGENT_GATEWAY_MAX_CONCURRENCY` は同時実行数（既定 2）を指定します。なお、`./setup.sh` はすでにある値を上書きしません。

## 更新するとき

```sh
git pull
./setup.sh
```

ルールとフックは `~/.claude` にコピーしたものが使われるため、このリポジトリでブランチを切り替えただけでは他のプロジェクトの挙動は変わりません。`./setup.sh` を実行した時点で初めて反映されます。一方、ゲートウェイ本体だけは登録先がこのチェックアウト内の `agent-gateway-mcp/dist` を直接指しているため、再ビルドすると次のセッションから新しいビルドが動作します。

## うまくいかないとき

まずは `./setup.sh` を再実行してください。最後に表示される状態から、準備が整っていないエージェントを特定できます。

- **`NOT READY` と表示されるエージェントがある。** Codex の場合は `codex login`、Antigravity の場合は `agy` を起動してサインインし直してください。
- **Claude Code に `agent-gateway-mcp` のツールが表示されない。** セッションを開き直してください。それでも表示されない場合は、`claude mcp list` で接続状態を確認してください。
- **「outside the allowed directories」で拒否される。** 対象のパスが `--projects-root` の範囲外にあります。`/tmp` に置いた成果物も読み取れません。
- **書き込みの委譲が拒否される。** 指定したパスが本体のチェックアウトになっていないか確認してください。書き込みが許可されるのは、`git worktree add` で作成した worktree のルートのみです。
- **Claude が `codex exec` を直接実行しようとして止められた。** フックが機能しています。ゲートウェイ経由でやり直すよう Claude に伝われば、そのまま続きます。ターミナルから自分で `codex` や `agy` を実行する分には影響しません。

## 安全のための決まり

- エージェントが読み取れるのは、許可されたディレクトリ配下のみです。`.env`、鍵ファイル、`~/.ssh`、`~/.claude` などは、許可ディレクトリ内にあっても渡しません。また、機密情報とみられる文字列はマスクします。
- 読み取り専用の依頼では、エージェントは空の作業ディレクトリで実行され、ファイル操作もシェルも使えません。必要なファイルはゲートウェイ側で読み取って渡します。
- 書き込みは、リンクされた git worktree 内に限定されます。Codex はネットワーク無効の状態で動作し、コミットは行いません。
- API キーは使用しません。Codex は ChatGPT のサインインを、Antigravity は Google のサインインを、それぞれ各 CLI が保持している状態のまま利用します。

## このリポジトリ自体を変更するとき

```sh
cd agent-gateway-mcp
npm ci
npm run build
npm test
```

上記のテストに加えて、実際のサーバーを介した動作確認を `.claude/skills/verify-agent-gateway/` の手順で行います。ロック処理（`src/agentLock.ts`）を変更した場合は、`.claude/skills/verify-agent-lock/` のモデル検査も通してください。`claude-global/` を変更した際は、`./setup.sh` を実行して手元のマシンにも反映してください。
