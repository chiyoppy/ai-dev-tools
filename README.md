# ai-dev-tools

Claude Code を司令塔にして、[pstack](https://github.com/cursor/plugins/tree/main/pstack) の進め方で開発し、必要なところで Codex（OpenAI）と Antigravity（Gemini、および Google のプランで動く Claude Opus）に仕事を回す。この開発のやり方を、マシンに一度入れればどのプロジェクトでも同じように使えるようにするためのリポジトリです。

```
Claude Code（Opus 5.5）        判断と統合
   │
pstack                         進め方（architect、arena、interrogate、tdd、verify …）
   │   ← ルール1枚で、他社モデルの席をゲートウェイに回す
Agent Gateway MCP              他社エージェントの実行、権限の制御、結果の正規化
   │                           review / cross_check / delegate / status
Codex CLI ・ Antigravity CLI
```

各プロジェクトのリポジトリに置くものは、そのアプリの動かし方と確かめ方を書いた verify スキルだけです。それ以外はすべてこのリポジトリからマシンに入ります。

## 入っているもの

- **`agent-gateway-mcp/`** は、Claude Code から Codex と Antigravity を呼ぶためのローカル MCP サーバーです。読んでよい場所と書いてよい場所を決め、秘密情報らしいファイルを除外してから相手に渡します。設定値の一覧と細かい挙動は [agent-gateway-mcp/README.md](agent-gateway-mcp/README.md) にあります。
- **`claude-global/`** は、マシン共通で Claude Code に読ませるファイルです。pstack が他社モデルに割り当てる席をゲートウェイ経由にするルールと、Claude が `codex exec` や `agy -p` を直接実行しようとしたら止めるフックが入っています。
- **`setup.sh`** は、上の2つをこのマシンに入れるスクリプトです。
- **`.claude/skills/`** は、このリポジトリ自身の verify スキルです。ゲートウェイを変更したときの確かめ方が書いてあります。

## 最初の1回（マシンごと）

先に入れておくものは、Node.js 20.11 以上、git、Claude Code、Codex CLI、Antigravity CLI（`agy`）です。Codex は `codex login` で ChatGPT に、`agy` は一度起動して Google アカウントにサインインしておいてください。サインインだけはスクリプトが代わりにできません。

準備ができたら、このリポジトリを置いた場所で次を実行します。

```sh
./setup.sh
```

スクリプトは、必要なものが揃っているかを確かめ、ゲートウェイをビルドし、Claude Code にユーザースコープ（すべてのプロジェクトで有効）で登録し、ルールとフックを `~/.claude` に入れ、最後に登録したサーバーを一度起動して状態を表示します。足りないものがあれば、何も変更せずに、何をどう入れればよいかを表示して止まります。

何度実行しても構いません。変わるのは差分だけで、すでに登録済みの設定（モデルの指定など）はそのまま残り、置き換えたものはバックアップされます。実際に何が変わるかを先に見たいときは `./setup.sh --dry-run` を使ってください。

リポジトリ置き場が `~/Projects` でない場合は、`./setup.sh --projects-root ~/src` のように指定します。エージェントはこのディレクトリの中だけを読むことができ、その中のリポジトリの git worktree にだけ書き込めます。

pstack がまだ入っていない場合は、スクリプトが案内するとおり Claude Code の中で次を実行します。

```
/plugin marketplace add cursor/plugins
/plugin install pstack@cursor-plugins
/pstack:setup-pstack
```

終わったら、開いている Claude Code のセッションを開き直してください。ルールと MCP サーバーは新しいセッションから有効になります。

## 新しいプロジェクトで使うとき

リポジトリを `~/Projects`（または `--projects-root` で指定した場所）の下に置けば、追加の設定は要りません。ゲートウェイもルールもユーザースコープなので、そのまま使えます。

やっておくとよいのは、そのプロジェクトの verify スキルを作ることだけです。Claude Code でプロジェクトを開き、`/pstack:create-verification-skill` と頼むと、アプリの起動方法、操作のしかた、証拠の残し方を調べて `.claude/skills/verify-<アプリ名>/` に書き出します。これをリポジトリにコミットしておけば、以後どのセッションでも「実際に動かして確かめる」ができるようになります。依存関係のインストール手順（`npm ci` など）もここに書いておくと、worktree での作業の前準備に使われます。

## 日々の使い方

ふだんは Claude Code にふつうに頼むだけです。他社モデルが関わるところは、ルールに従って Claude がゲートウェイを呼びます。

**変更を厳しく見てほしいとき。** 「この変更を interrogate して」と頼みます。Claude は自分の系列のモデルに加えて、Codex と Gemini にも同じ変更を調べさせます。差分は Claude が貼り付けるのではなく、ゲートウェイが git から直接取り出します。他社モデルの指摘は、Claude が実際に実行して再現できたものだけが報告に残ります。

**設計や実装を複数案から選びたいとき。** 「arena で3案出して」と頼みます。Claude は案ごとに git worktree を作り、Claude 系の案は自分のサブエージェントに、他社の案は Codex と Antigravity に書かせます。書き込みは worktree の中だけで行われ、元のチェックアウトには触れません。採点は Claude と別の会社のモデル（Codex または Gemini）が行い、Claude が土台にする案を選んで、他の案の良いところを取り込みます。

**自分の分析が合っているか確かめたいとき。** 「この原因分析を Codex と Gemini に確認して」と頼みます。Claude は自分の結論と根拠のファイルを渡し、両者の判定と、食い違った点を返します。

**まとまった作業を任せたいとき。** 「これは Codex に委譲して」と頼みます。調べるだけなら読み取り専用で、コードを書かせるなら worktree を作って任せます。エージェントはコミットしません。Claude が変更されたファイルの一覧と差分を確認し、動かして確かめてから取り込みます。Claude の利用枠を使わずに Opus を使いたいときは「agy の Opus に委譲して」と頼めます。

**任せる先のモデルを替えたいとき。** その場だけなら「これは agy の Gemini に委譲して」「Codex のモデルは gpt-6.2-sol で」のように言います。いつもの割り当てを替えるなら、`~/.claude/rules/agent-gateway-models.md` を編集します。このファイルは、Claude が自分以外に任せる作業（実装の委譲、arena の各案、interrogate の検証役、レビュー、swarm、調査）ごとに、どのモデルを使うかを1行ずつ並べた表です。席は `claude opus high`（Claude のサブエージェント）、`codex`、`antigravity claude-opus-5-5-high` のように書きます。`setup.sh` は最初の1回だけこのファイルを作り、以後は上書きしません。選べるモデルは「ゲートウェイの status を見せて」で確認できます。

**状態を知りたいとき。** 「ゲートウェイの status を見せて」と頼むと、各エージェントのモデル、サインインの状態、同時に動かせる件数、読める場所と書ける場所が分かります。

同じエージェントへの依頼は同時に2件まで実行され、それを超えた分は順番を待ちます。複数のプロジェクトで並行して使っても、上限はマシン全体で共有されます。長い作業の間は、Claude Code に進み具合が定期的に届きます。

## 設定を変える

`./setup.sh` にオプションを付けて実行し直すのが基本です。

- `--projects-root <ディレクトリ>` は、読み取りと worktree への書き込みを許可する場所を変えます。
- `--no-hook` は、直接実行を止めるフックを入れません。すでに入っていれば外します。
- `--agy-write off` は、Antigravity のエージェントを読み取り専用にします。既定では Codex と同じく worktree への書き込みを許可しています。Antigravity はシェル、MCP、URL を拒否したまま動き、認証情報の場所は個別に拒否します（詳細は [agent-gateway-mcp/README.md](agent-gateway-mcp/README.md) の「認証と権限」）。`--agy-write on` で戻せます。

同時実行数やモデルなど、それ以外の値は Claude Code の登録にある環境変数で決まります。変えたいときは `claude mcp remove agent-gateway-mcp --scope user` で登録を外し、値を付けて登録し直すか、`~/.claude.json` の該当箇所を編集してください。たとえば `AGENT_GATEWAY_MAX_CONCURRENCY` が同時実行数（既定 2）です。`./setup.sh` は、すでにある値を上書きしません。

## 更新するとき

```sh
git pull
./setup.sh
```

ルールとフックは `~/.claude` にコピーして使っているので、このリポジトリでブランチを切り替えただけでは、他のプロジェクトの挙動は変わりません。`./setup.sh` を実行したときに初めて反映されます。ゲートウェイ本体だけは登録がこのチェックアウトの `agent-gateway-mcp/dist` を指しているため、ここをビルドし直すと次のセッションから新しいものが動きます。

## うまくいかないとき

まず `./setup.sh` をもう一度実行してください。最後に表示される状態で、どのエージェントが準備できていないかが分かります。

- **`NOT READY` と表示されるエージェントがある。** Codex なら `codex login`、Antigravity なら `agy` を起動してサインインし直します。
- **Claude Code に `agent-gateway-mcp` のツールが出てこない。** セッションを開き直します。それでも出なければ `claude mcp list` で接続状態を確かめます。
- **「outside the allowed directories」と断られる。** 対象が `--projects-root` の外にあります。`/tmp` に置いた成果物も読めません。
- **書き込みの委譲が断られる。** 渡したパスが本体のチェックアウトになっていないか確かめます。書き込めるのは `git worktree add` で作った worktree のルートだけです。
- **Claude が `codex exec` を直接実行しようとして止められた。** フックが働いています。ゲートウェイ経由でやり直すよう Claude に伝われば、そのまま続きます。自分でターミナルから `codex` や `agy` を使う分には影響しません。

## 安全のための決まり

- エージェントが読めるのは許可したディレクトリの中だけです。`.env`、鍵ファイル、`~/.ssh`、`~/.claude` などは、その中にあっても渡しません。秘密情報らしい文字列はマスクします。
- 読み取り専用の依頼では、エージェントは空の作業ディレクトリで動き、ファイルもシェルも使えません。必要なファイルはゲートウェイが読んで渡します。
- 書き込みは、リンクされた git worktree の中だけです。Codex はネットワークなしで動き、コミットはしません。
- API キーは使いません。Codex は ChatGPT の、Antigravity は Google のサインインを、それぞれの CLI が持っているまま使います。

## このリポジトリ自体を変更するとき

```sh
cd agent-gateway-mcp
npm ci
npm run build
npm test
```

テストに加えて、実際のサーバーを通した確認を `.claude/skills/verify-agent-gateway/` の手順で行います。ロックの処理（`src/agentLock.ts`）を変えたときは `.claude/skills/verify-agent-lock/` のモデル検査も通します。`claude-global/` を変えたら、`./setup.sh` を実行して自分のマシンにも反映してください。
