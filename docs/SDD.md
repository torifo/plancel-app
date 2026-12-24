# plancel — SDD (Spec-Driven Development Document)

> 仮称: **plancel** (plan + cancel)。名称は人間側オーナーが最終決定する。
> ステータス: 設計フェーズ。**このドキュメントの段階ではコードを書かない。**

## 1. プロダクト概要

### 課題
外食・宿・イベント等の予約では「複数候補を仮押さえ → 直前に1つ確定 → 残りをキャンセル」という運用が現実的だが、既存ツールは確定済み予約の管理しかできない。結果、**キャンセル忘れ**と**キャンセル料の発生**が起きる。

### 解決
- 予約を「候補グループ(プラン)」として束ねて管理
- 1件確定すると残りが自動で「要キャンセル」状態になる
- キャンセル料が上がる**境界の直前に通知**する

### スコープ(フェーズ1)
- 利用者: 開発者本人 + 身内のみ(数名)
- 予算: **0円**(全て無料枠で構成)
- 公開・マネタイズはフェーズ2以降(予算発生後)

## 2. アーキテクチャ

三層分離の慣例に従う: **core / adapter / MCP**

```
┌─ 入口A(本人): Claude 会話 ──→ MCP server ─┐
│                                            ├─→ core (schema/validation/store)
└─ 入口B(身内): LINE Bot → parser adapter ──┘         │
                  │                                    ▼
                  └ Gemini無料枠(vision含む)      notifier adapter
                                                   ├ LINE Messaging API
                                                   └ Email (Resend)
```

### 設計上の最重要判断
1. **インサート層が最難関**。全入口は「テキスト or 画像 → 正規化 → 共通スキーマ」の1本に集約する。入口を増やしても正規化コードは増やさない。
2. **MCP は planned-but-deferred ではなく MVP スコープ**。本人の入口 = Claude + MCP であり、パース処理を Claude 本体に委譲することで LLM API コストを回避する(reclab と同じ判断)。
3. **パースの精度担保はバリデーション駆動フォールバック**(§5)。LLM の自己申告 confidence は使わない。
4. **デバッグ容易性を第一級の設計目標とする**(§10)。時刻・外部送信・LLM の3つの非決定性を全て注入可能な抽象の背後に隔離し、コアロジックはローカルで決定的にテスト・再現できること。実装コストより追跡可能性を優先する。

### デプロイ
- 第一候補: Deno Deploy(新プラットフォーム。Classic は 2026-07 廃止済み)+ Deno KV。`Deno.cron` を通知スケジューラに使う。
- 第二候補: 自前 VPS(既存の claude-usage-bot 同居先)。この場合は Deno ランタイム + SQLite に差し替え。**ストア層は interface で抽象化し、KV/SQLite を差し替え可能にすること。**

## 3. データモデル

6エンティティ。ストレージは KV 前提でキー設計するが、リレーショナルにも写像可能な形にする。

### 3.0 Event(排他性なしの束ね)
```ts
interface Event {
  id: string;              // ULID
  title: string;           // 例: "夏の北陸旅行" "○○ライブ遠征" "出張"
  date_range: { start: string; end: string } | null; // ISO date
  notes: string | null;
  created_at: string;
  updated_at: string;
}
```
- 複数の Plan / Reservation を束ねる**非排他**のコンテナ。旅行に限らず出張・遠征・冠婚葬祭など予約が複合するあらゆる文脈に使う。
- Event 自体は状態を持たない(構成要素の状態の集計ビューとして表示する)。
- 単発予約は Event なしで存在できる(所属は任意)。

### 3.1 Plan(排他的な候補グループ)
```ts
interface Plan {
  id: string;              // ULID
  event_id: string | null; // 所属 Event(任意)
  title: string;           // 例: "7/12 ディナー候補" "8/1の宿"
  date_range: { start: string; end: string } | null; // 宿泊等は range になる
  confirm_quota: number;   // 確定枠数。デフォルト 1
  status: "open" | "settled" | "closed";
  reservation_ids: string[];
  created_at: string;
  updated_at: string;
}
```
- **Plan の意味論は排他**: `confirmed` 数が `confirm_quota` に達した時点で、残りの `candidate` を全て `to_cancel` へ自動遷移させる(§4)。
- `confirm_quota` の一般化により「4候補から2つ確定」等に対応。MVP の UI/MCP はデフォルト1で扱ってよいが、ロジックは quota 前提で書くこと。

### 3.2 Reservation(予約)
```ts
interface Reservation {
  id: string;              // ULID
  plan_id: string | null;  // 単独予約は null 許容
  event_id: string | null; // Plan 経由でなく Event 直付けも可(候補なしの確定予約)
  service_name: string;    // 店名・宿名
  provider: string | null; // 予約経路(食べログ/じゃらん/電話…)
  starts_at: string;       // ISO datetime
  ends_at: string | null;
  location: string | null;
  amount_jpy: number | null;      // 予約金額(通知の損失額表示に使用)
  status: "candidate" | "confirmed" | "to_cancel" | "cancelled" | "done" | "voided";
  cancellation_policy: CancellationPolicy | "unknown"; // ← unknown を許容(§3.3)
  policy_template_id: string | null; // 補完元テンプレ(監査用。値は必ずコピー済み)
  source: "mcp" | "line" | "manual";
  raw_input_ref: string | null;   // ParseJob への参照
  notes: string | null;
  created_at: string;
  updated_at: string;
}
```

### 3.3 CancellationPolicy(段階的キャンセル料)
```ts
interface CancellationPolicy {
  stages: PolicyStage[];   // until_offset 降順(遠い方から)
}
interface PolicyStage {
  until_offset_hours: number; // その料率でキャンセルできる最も遅い時点。例: 168 = 7日前まで。無料期間は fee_percent:0 の段として必ず明示する(黙示しない)
  fee_percent: number;        // 0–100
  fee_fixed_jpy: number | null; // 固定額型のサービス用(percent と排他ではなく併記可)
}
```
- 検証ルール: stages は offset 降順・fee 単調非減少であること。
- 各段の料率は自分の境界から**外側**（開始から遠い側）へ、次の段の境界まで適用される。無料期間は「段が無いこと」で暗黙に表さず、`fee_percent: 0` の段として必ず明示する（コア `src/core/domain/policy.ts` と台帳 `src/web/policy.ts` は同じ読み方をする。一致は `src/web/tests/policy_parity_test.ts` が縛る）。
- `"unknown"` は**弾かずに登録を許容**する。インサート摩擦の最小化が優先。unknown の予約には専用通知(§6)で後追い入力を促す。
- UI/出力上は普段「無料キャンセル: ◯月◯日まで」の1行に要約し、全段階は折りたたみで提示する。

### 3.4 PolicyTemplate(サービス別ポリシーのキャッシュ)
```ts
interface PolicyTemplate {
  id: string;
  service_key: string;     // 正規化キー(ドメイン or "provider:service_name")
  policy: CancellationPolicy;
  hit_count: number;
  last_used_at: string;
}
```
- **デフォルト提案としてのみ機能**する。適用時は必ず Reservation 側に値をコピー(テンプレ更新が過去予約に波及してはならない)。
- 同一サービスでもプラン毎にポリシーが違い得るため、適用時は人間確認を1回挟む(ワンタップ承認)。
- フェーズ2でユーザー間共有の集合知データに育てる想定(build-to-grow)。

### 3.5 ParseJob(パース差し戻し管理)
```ts
interface ParseJob {
  id: string;
  input_type: "text" | "image";
  raw_input: string;         // テキスト or 画像の保存参照
  attempts: ParseAttempt[];  // パーサー毎の結果履歴
  status: "parsed" | "needs_review" | "resolved" | "failed";
  conflicts: FieldConflict[]; // パーサー間で食い違ったフィールド
  review_reasons?: ParserReviewReason[]; // validなGroqをGemini査読へ回した機械判定理由
  created_at: string;
}
interface ParseAttempt {
  parser: string;            // "gemini-flash" | "groq-llama" | "claude-mcp" ...
  raw_response: string;      // LLM の生応答を必ず全保存(リプレイ基盤 §10.4 の入力)
  output: Partial<Reservation> | null;
  validation_errors: string[];
  correlation_id: string;    // 構造化ログとの突合キー
}
interface FieldConflict {
  field: string;
  options: { parser: string; value: unknown }[]; // 「AとBどっち?」提示用
}
```

## 4. 状態遷移

```
Reservation:
 candidate ──(確定)──→ confirmed ──(来店/宿泊完了)──→ done
     │                     │
     │←──(同プラン内で他が確定)                (自発キャンセル)
     ▼                     ▼
 to_cancel ──(キャンセル実施報告)──→ cancelled
```
- Plan 内の `confirmed` 数が `confirm_quota` に達した瞬間、同プランの他 `candidate` を全て `to_cancel` に遷移させ、即時通知(§6)を発火する。**この自動遷移が本プロダクトのコア動作。**(quota=1 が通常ケース)
- `to_cancel` のまま予約日時を過ぎたものは要注意リストとして残す(消さない)。
- `voided`(誤登録の無効化)は全状態から遷移可能。物理削除は行わず `reservation.voided` イベントの追記で表現する(通知対象・一覧から除外されるが履歴には残る)。

## 5. パースパイプライン(マルチLLM・バリデーション駆動)

```
入力 → 経路判定
  画像   → Gemini Flash(vision必須のため固定)
  テキスト → 一次: Groq → 怪しい入力だけ二次: Gemini Flash査読
        (例外: 「N日前から◯%」型の規定を含むテキストだけ Gemini Flash を先に試す。ADR-5 追記)
        ↓
  機械的バリデーション(Zod)
    ├ 必須充足 & ルール通過、査読条件なし → 登録
    ├ ルール通過でも警告/複数暦日/時刻・場所・規定の疑義 → Gemini査読
    ├ 欠損 or ルール違反 → 次段パーサーで再試行
    └ 全段失敗 → ParseJob(needs_review)化し、欠損フィールドだけ人間に質問
```

### ルールベース検証(= 精度担保の実体)
- 必須: `service_name`, `starts_at`
- `starts_at` が過去でない(過去なら警告付き確認)
- キャンセル期限 ≦ `starts_at`
- `amount_jpy` ≧ 0
- policy stages の単調性(§3.3)

### 方針
- **LLM 出力の confidence 自己申告は判定に使わない。**
- Gemini査読条件は`review-policy.ts`の決定的ルールだけで判定し、理由を`ParseJob.review_reasons`に保存する。
  通常入力はGroqだけで完了し、画像用Gemini枠を温存する。査読が429/無回答でもvalidなGroq結果を維持する。
- 後段パーサーの出力はルール検証を通った場合だけ採用する。全段が不完全な場合に限り、確認画面用の部分情報を保持する。
- `starts_at`/`ends_at`は`Temporal.Instant`へ正規化してから比較し、`+09:00`と`Z`の同一時刻を食い違い扱いしない。
- 複数パーサーの出力が食い違った場合、**食い違ったフィールドのみ** FieldConflict として人間にワンタップ選択を求める。全文再入力は絶対にさせない。
  ただし自由記述`notes`の表現差は構造化項目の精度を守らないためFieldConflictにせず、後段の補足を採用する。
- パーサーは `Parser` interface で抽象化。チェーン構成(順序・組合せ)は設定ファイルで宣言し、コード変更なしで差し替え可能にする。フェーズ2で有料モデルへの置換は設定変更のみで完了すること。
- プライバシー: Gemini 無料枠は入力が学習利用され得る。送信前に電話番号・メールアドレスをマスクする前処理を必須で挟む。

## 6. 通知(notifier adapter)

**発火判定と送信を2段に分離する(Outbox パターン)**:

```
ドメインイベント / cron tick
  → 発火判定(純粋関数: 予約群 + Clock → 発火すべき通知のリスト)
  → Outbox に積む(冪等キー: reservation_id + trigger種別 + 境界時刻)
  → Notifier が Outbox を配送(送信成功で消込。失敗はリトライ)
```

- 冪等性は **Outbox 側で一元管理**。Notifier 実装は冪等性を意識しなくてよい。
- `Notifier` interface の実装順: **① ConsoleNotifier(標準出力/ファイル。最初の実装)** → ② LINE Messaging API(月200通無料)→ ③ Email(Resend)。送信ロジックなしで発火判定を完全にデバッグしてから実チャネルを繋ぐ。
- 通知の発火は状態遷移コードから直接呼ばず、**ドメインイベントログの購読**として実装する(§10.2)。状態遷移と通知の依存を切る。

### トリガー(優先度順)
1. **キャンセル料率が上がる境界の24時間前**(最重要)。`amount_jpy` があれば「今キャンセルすれば無料 / 明日から ¥2,400 の損」と具体額を出す。
2. プラン内で1件確定した瞬間 → 「残り N 件が要キャンセルです」即時通知。
3. `policy: unknown` の予約が存在 → 「期限不明のキャンセル候補があります」(日次ダイジェストに含める)。
4. 予約当日朝のリマインド(confirmed のみ)。

### スケジューラ
- Deno Deploy: `Deno.cron`(15分間隔で境界チェック)。VPS: systemd timer で同等処理。
- cron 本体は「Clock を読んで発火判定関数を呼び、Outbox に積む」だけの薄い層にする(テストは発火判定関数を直接叩く)。

## 7. MCP サーバー(入口A・MVPスコープ)

ツール定義(MVP 確定版 — **追加・取得 + 状態遷移のコアのみ**):
| tool | 説明 |
|---|---|
| `create_event` | Event 作成(排他性なしの束ね) |
| `create_reservation` | 構造化済み予約を登録(パースは Claude 会話側が担当) |
| `create_plan` / `add_to_plan` | 候補グループ作成・追加(confirm_quota 指定可、既定1) |
| `confirm_reservation` | 確定。quota 到達時に他候補の to_cancel 遷移を副作用として返す |
| `report_cancelled` | キャンセル実施の報告(状態遷移のコアのため MVP に残す) |
| `void_reservation` | 誤登録の無効化(物理削除でなく voided イベント追記。修正は void → 再作成で行う) |
| `set_policy` | unknown ポリシーの後追い入力(既存値の書き換えではなく policy.provided イベント) |
| `list_pending_cancellations` | 要キャンセル一覧(期限順・損失額付き) |
| `get_plan` / `get_event` | 候補一覧 / Event 配下の全構成要素と状態集計 |

先送り(v1.x): 汎用 update(タイトル・日時等の編集)、物理 delete。当面の修正は `void_reservation` → 再作成で回す(追記型イベントログと整合する唯一の修正手段として意図的にこの1本に絞る)。

- MCP はスキーマ化された読み書き口に徹する。パース知能は持たない。
- ツール入力は §3 のスキーマをそのまま Zod で検証。

## 8. LINE Bot(入口B・フェーズ1後半)

- 身内の唯一の入口。テキスト転送・スクショ・フリーテキスト(「土曜19時に◯◯を仮予約、前日まで無料」)を受け付け、§5 パイプラインに流す。
- 差し戻し(FieldConflict / 欠損質問)は LINE の Quick Reply でワンタップ回答。
- 通知チャネルと同一の Bot に統合する(双方向)。

## 9. フェーズ計画(依存レイヤー基準)

実装順序は機能単位ではなく**依存レイヤー単位**で進める。L2a / L2b / L4 は相互独立のため並行可。

| レイヤー | 内容 | 依存 |
|---|---|---|
| L0 | Zod スキーマ(単一ソース)+ Clock + Store interface + EventLog | なし |
| L1 | ドメインロジック(状態遷移・quota判定・policy計算)— **純粋関数群** | L0 |
| L2a | 発火判定 + Outbox + ConsoleNotifier | L1 |
| L2b | MCP server(+ debug ツール群) | L1 |
| L3 | cron スケジューラ | L2a |
| L4 | パーサーパイプライン + リプレイ基盤(モックLLMで開発) | L0 |
| L5 | LINE(Bot 入口 + LINENotifier)+ 実 LLM 接続 | L2a, L4 |

- **MVP-1 = L0〜L3**(ここまで外部サービス接続ゼロ、完全ローカルで動作検証可能)
- **MVP-2 = L4〜L5**、v1.x 以降(メール転送・ics・Email通知・ブックマークレット)とフェーズ2(Web拡張・Gmail直読・有料LLM・公開)は従来どおり。

## 10. デバッグ容易性の設計(第一級要件)

非決定性の源は **時刻・外部送信・LLM** の3つ。全てを注入可能な抽象の背後に隔離する。

### 10.1 Clock 抽象
- `Date.now()` / `new Date()` の直接呼び出しを**全レイヤーで禁止**(lint ルール化)。全ロジックは `Clock` interface(`now(): Temporal.Instant`)を受け取る。
- 実装: `SystemClock` / `VirtualClock`(set / advance 可能)。境界判定・通知発火・期限跨ぎのテストは VirtualClock で決定的に書く。
- 「3日進めたら何が起きるか」を dev 環境でワンコマンド実行できること。

### 10.2 ドメインイベントログ(追記型)
```ts
interface DomainEvent {
  id: string;             // ULID(= 時系列順)
  type: "reservation.created" | "reservation.confirmed" | "reservation.auto_to_cancel"
      | "reservation.cancelled" | "reservation.voided" | "policy.provided"
      | "plan.settled" | "policy.applied_from_template" | ...;
  entity_id: string;
  payload: unknown;
  caused_by: string | null;   // 因果チェーン(例: confirmed イベント → auto_to_cancel イベント)
  correlation_id: string;
  occurred_at: string;        // Clock 由来
}
```
- 全状態遷移は必ずイベントを追記する。**「なぜこの予約が to_cancel なのか」は caused_by チェーンで常に説明可能**であること。
- 現在状態はイベントの畳み込みで再構築可能とする(スナップショット併用可。KV 上の現在値は導出キャッシュと位置づける)。
- 通知の発火判定はこのイベントログの購読として実装(状態遷移コードは通知を知らない)。

### 10.3 通知プレビュー
- `previewNotifications(asOf: Instant): PendingNotification[]` — 指定時点で発火するはずの通知を**送信せずに**列挙する純粋関数。
- VirtualClock と組み合わせ「今後7日間の通知シミュレーション」を CLI / MCP から実行可能に。

### 10.4 パーサーリプレイ基盤
- ParseJob の raw_input + raw_response を全保存し、記録済みデータをフィクスチャとして再実行するハーネスを用意。
- プロンプト・パーサーチェーン変更のたびに実データ回帰テストを回す。開発中は `MockParser`(フィクスチャ返答)で L4 を LLM 接続なしに構築する。

### 10.5 可観測性
- ログは JSON Lines の構造化ログ。全リクエスト / ParseJob / cron tick に `correlation_id` を発行し、イベントログ・ParseAttempt と突合可能に。
- デバッグ用 MCP ツール(本番は環境フラグで無効化): `debug_dump_state` / `debug_advance_clock`(VirtualClock時のみ)/ `debug_preview_notifications` / `debug_replay_parse(job_id)`。
- シード用フィクスチャ(典型プラン・段階ポリシー・unknown 混在)を同梱し、初期状態を1コマンドで再現可能に。

## 11. 非機能・制約

- 予算 0 円厳守。従量課金 API は使用しない(Claude パースは既存契約、Gemini/Groq は無料枠)。
- ROADMAP.md とフィードバックチャネルを初期から用意(育てる前提)。
- ドキュメントは ADR スタイルで判断を記録。
- 命名・文言・プロンプト文面は人間側オーナーが最終決定する(エージェントは提案まで)。
- リポジトリ名は `plancel-core` / `plancel-mcp` / `plancel-line` の分割 or monorepo をオーナーと確認のこと。

## 12. 決定記録(ADR 要約・2026-07-04)

| # | 決定 | 備考 |
|---|---|---|
| 1 | 名称 **plancel** で確定 | リポジトリは `plancel-core/mcp/line` 分割 or monorepo を実装開始時に確認 |
| 2 | デプロイ先は **Deno Deploy(新プラットフォーム/console.deno.com)で確定**(2026-07-06 改訂) | 無料枠が厳しくなったら VPS + SQLite に退避(Store 抽象で退避経路は確保済み)。注意: ①無料枠は organization 合算(月100万req/帯域100GB/KV 1GiB)で、超過時は全アプリ一時停止 — 他サービスと同居させる場合は公開系と分離を検討 ②デプロイ最初のタスクは「ローカル MCP から新 Deploy の KV へリモート接続(旧 KV Connect 相当)できるかの実測スパイク」。不可なら書き込み用の薄い HTTP 層を追加するか VPS へ |
| 3 | **Event** エンティティを導入 | 排他なしの束ね。「Trip」は旅行に限定されるため不採用。confirm_quota も採用(既定1) |
| 4 | MCP は追加・取得 + `report_cancelled` + `void_reservation` + `set_policy` | 汎用 update / 物理 delete のみ v1.x 先送り(#7 で改訂) |
| 5 | テキスト一次パーサーは **Groq**、二次 Gemini Flash（当初の選定は Llama 3.3 70B。**モデル名は ADR-13 で更新済み** — 引退したため） | 二次を画像経路と同一プロバイダに揃え実装共通化。**無料枠条件は流動的なためデプロイ前に現行クォータを再確認すること**。**2026-07-30 追記**: 「N日前から◯%」型の規定を含むテキストだけ per-input で Gemini 優先(`chainForInput`)。無料境界は原文から上書きする。**2026-08-01 追記**: 通常テキストはGroqだけで完了し、決定的な疑義条件だけGemini査読。Geminiの正確な有効枠はGoogle AI Studioのプロジェクト/モデル表示を正とし、画像経路用の枠を温存する |
| 6 | デバッグ容易性を第一級要件に格上げ(§10) | Clock 抽象・イベントログ・Outbox・リプレイ基盤・通知プレビューを MVP-1 に含める。実装コストより追跡可能性を優先。MVP-1 は外部接続ゼロで完結 |
| 7 | 旧残課題2件を MVP に取り込み解消 | 修正手段 = `void_reservation`(voided イベント追記)→ 再作成。unknown 解消 = `set_policy`(policy.provided イベント)。いずれも書き換えではなく追記系操作として実装し、イベントログと整合させる |
| 8 | 天気連携を v1.x に採用(2026-07-05) | 気象庁公開 JSON(キー不要・実質レート制限なし・予算0と整合)を `WeatherProvider` interface の背後に置く(Mock+リプレイ、Parser/Notifier と同規律)。天気は通知の enrichment + 新トリガー `weather_alert`(台風接近×未確定候補×無料期限前)であり、コア発火判定は天気を知らない純関数のまま。予報改訂の再通知は冪等キーに予報世代を含める。無料期限が予報信頼ウィンドウ(約5〜7日)の外にある場合は「予報値」ではなく「損失曲線上の保険判断」として提示する。location 自由文字列→地域コード解決は失敗時「地域不明=天気なし」に落とす |
| 9 | 既存予約の取り込みは「インサート優先・手動は最後の手段」(2026-07-05) | 既に予約を持つ新規ユーザーの主経路は ①予約確認メールの貼り付け/転送パース ②スクショ(LINE経由・§5パイプライン) ③カレンダー取り込み(.ics インポート — Google カレンダー / TimeTree はエクスポート経由で即対応可。API 直接連携は要調査: TimeTree 公開 API は提供終了歴があるため)。手動一括入力はフォールバックとして残すが UI 上は最後に置く。§2「入口を増やしても正規化コードは増やさない」の原則どおり、全て §5 の共通パイプラインに流す |
| 10 | 通知チャネル実装を確定(2026-07-10): LINE = Messaging API push、Email = **Resend** | 無料枠は LINE 月200通 / Resend 約100通/日・3,000通/月(いずれも流動的、デプロイ前に再確認)。Notifier 抽象の背後で Console/LINE/Email を差し替え。LINE webhook は署名検証 + userId 許可リスト、FieldConflict は Quick Reply ワンタップ解決(解決状態は ParseJob.conflicts の絞り込みで永続化、attempts の生履歴は不変)。欠損フィールドは質問を返し再送してもらう(状態を持つ会話フローは v1.x 検討) |

| 11 | Web台帳の「終わった」は**状態ではなく日付から導出**(2026-08-12) | 終了時刻 = `endOfJstDay(max(startsAt, endsAt))`、境界はキャンセル期限と同じ「その日の終わり」。過去分は台帳と合計から外し、ボトムナビ「終了」＝履歴（終わった予約＋キャンセル済み）に畳む。`endsAt` はパーサーが既に抽出済みで台帳だけが捨てていたので受け取るようにする。**コア側の `done` を借りなかった理由**: 導出なら既存レコードが即日正しくなり、移行も cron の自動書き換えも要らず、日付を直せば台帳に戻る。「行った確定」と「決めないまま流れた候補」の区別は既存 `status` で読めるため `done` を足しても新しく分かることはない。コア統合が必要になった時点でこの導出規則が土台になる |

| 12 | Web台帳が保存する時刻は**書き込み時に正規形へそろえる**(2026-08-12) | `startsAt` / `endsAt` はスキーマ上は素の文字列（厳しくすると既存レコードがパースに失敗して一覧から消える）。そのため同じ文字列を読む側で意味が変わり得た: サーバの `Temporal.Instant.from` はオフセット無し `"2026-08-05T10:00"` を拒み時だけの `"+09"` を受け、ブラウザの `Date.parse` はちょうど逆。厳しい側が隠した行を緩い側が数え続け、終わった予約の判定と最大キャンセル料が web と LINE で食い違う。`src/web/instant.ts` で create / patch の両方を1つの正規形に直し、オフセットの無い値は JST として読む（確認メールの「8月5日 10:00」が意味するもの・カレンダーフィードが既に使っていた読み方）。必須の `startsAt` が読めないときは落とさずそのまま残す（落とすと予約がどの一覧にも出ない）。任意の `endsAt` は null にし、`src/parse/validate.ts` が「捨てた」ことを警告する。形式が混在すると `listReservations` の文字列ソートも前後が入れ替わっていたので、並び順も瞬間比較にした |

| 13 | テキスト一次パーサーの**モデルは固定しない**。プロバイダの引退は「読めなかった」と区別してログに出す(2026-08-20) | ADR-5 で選んだ `llama-3.3-70b-versatile` を Groq が引退させ、404 model_not_found を返すようになった(この日、アカウントには Llama 系チャットモデルが1つも無い)。パーサーは決して throw せず失敗を `output: null` にしてチェーンを次へ落とす設計なので、**モデルの消滅は「読めないメール」と同じ見え方**になる — 応答 200・ログ無言・貼り付けは Gemini だけに依存。その Gemini が 503 を返した日に家族の画面へ英語のエラーが出て、初めて発覚した。決定: ①一次は `openai/gpt-oss-120b`(Groq に残る汎用モデルのうち `response_format: json_object` を守る最大のもの。`qwen3.6-27b` は同プロンプトに json_validate_failed を返すため不採用) ②`parserFailures()` / `allParsersFailed()` で「プロバイダが答えなかった」を全経路のログ level に反映(誰も答えなければ error) ③`/api/parse` は `reason` を返し、画面は「読めなかった」と「繋がらなかった」を言い分ける ④起動時に実際のモデル名と鍵の有無をログに出す ⑤5xx だけ1回再試行(429 はクォータなので再試行しない)。**チェーン識別子 `groq-llama` は据え置く**: `parsers.config.json`・`fixtures/parse/`・保存済み ParseJob がこの文字列で attempts を引いており、その記録は実際に Llama が答えた内容だから。**再発防止の残り**: 定期的な疎通確認(1日1回、各プロバイダへ最小リクエスト)は未実装 |

| 14 | **失敗は見た瞬間に記録し、要望はヘルプから受ける。届け先は KV のみ・管理者がマイページで読む**(2026-08-20) | ADR-13 の残課題（定期的な疎通確認が無い）への答え。①クライアントの失敗系は `failed()` 一本に集約し、人が見た瞬間に `POST /api/reports` へ自動記録する（押されなければ届かない設計では、今回と同じ「誰も言わないまま数日」が再発する）。捕まえられなかった例外・rejected promise も1読み込み5件まで記録 ②補足は任意で、既に書かれた記録に `ref` で後から足す ③ヘルプ末尾とマイページから `kind:"request"` で要望を受ける。**届いて並ぶだけで、取り入れるかは開発者が読んで決める**（オーナー 2026-08-20） ④cron が1日1回プロバイダに疎通を聞き（`src/parse/canary.ts`）、答えないものを `kind:"system"` として同じ一覧に積む。**チェーンは通さない** — フォールスルーは人にとって正しく、signal としては故障を隠すため ⑤失敗の記録は**通知しない**。異常（`system`、2026-09-14〜）と要望（`request`、2026-12-14〜・1日に1人2通・全員で5通まで）は管理者の LINE へ押し出す（いずれもオーナー判断）。全文を見る場所はマイページの1つ ⑥`note` / `sample` は**到着時にサーバで再マスク**（ブラウザ側のマスクを信用しない）。日次上限50件・保存180日。**未解決**: `ParseJob.raw_input` は SDD §10.4 の「ローカル保存・信頼できるアクセス前提」のまま未マスクでマネージド KV に載っている。報告はマスク済みなので、同じ KV に方針の違う2つが並んでいる |

| 15 | **日付だけは規則でも読む — モデルの下の床、モデルへの検査**(2026-09-03) | ADR-13 の再発対策の最後の1つ。`src/parse/rules.ts` が確認メールの書き方（`2026年8月15日(土) 19:00` / `8/20(木) 18:30〜` / `8/1 19時` / チェックイン・アウト / `〜` 範囲、午後・半、全角）を読む。年の無い日付はプロンプトと同じ規則（今日以降で最も近い将来）。①**床**: どのモデルも output を出さなかったテキストで本文が日を名指ししていれば、`parser: "rules"` の attempt として `starts_at`（あれば `ends_at`）を積み、ジョブは failed ではなく **needs_review**（日付入り・店名は人が書く）。モデルが答えている間は参照しない。`allParsersFailed` は rules を数えないので、救われたジョブでも「モデルは全滅」と正しく言える（`/api/parse` は needs_review でも `reason:"unavailable"` を返し、画面は「読み取りにつながらず日時だけ本文から拾った」と言い分ける） ②**検査**: Groq の妥当な答えの `starts_at` が本文に無い日なら review reason `date_not_in_text` を付けて Gemini 査読へ。曜日だけの本文は規則に意見が無い＝不一致ではない。**あえて狭い**: 日付と時刻のみ。店名・場所・金額はモデル。本文に無い日を推測しない。**補助**: `fixtures/parse/*.json` に手で確かめた `truth`（本文だけから決まること。年無しは `starts_at_md`）と `deno task parse:bench <model>`。`expected` は録音であって正解ではない（`real-restaurant-mail` の 29h は誤りで正解は 23h）。規定は正規形（繰り返し料率を畳み・最終境界を捨てる）で比べる |

## 13. 残課題

なし(2026-07-04 時点)。以後発生した課題は本 ADR 表に追記する。
