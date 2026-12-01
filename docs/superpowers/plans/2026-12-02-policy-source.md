# キャンセル規定の出典 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** MCP から入るキャンセル規定に出典（どこで・いつ確かめたか）を持たせ、画面で見せ、「合ってる」の1回押しで確かめてもらえるようにする。

**Architecture:** 予約に `policyFrom`（出典の文・入れた日時・確かめた日時と人）を足す。出典の状態は「書き込み前後の規定」と送られた `policyFrom`/`policyChecked` から1つの純粋関数で決める。API は記録（log）と 400 の判定、MCP は「具体的な規定には出典が要る」の入力の縛りと説明、画面は出典の行・確かめるやること・×のシートを受け持つ。

**Tech Stack:** Deno + TypeScript、zod、Deno KV、MCP SDK、1ファイルの画面 `web/index.html`（素の JS）。

**Spec:** `docs/superpowers/specs/2026-12-02-policy-source-design.md`

## Global Constraints

- 画面に「AI」「自動」など誰が入れたかの言葉を出さない。出すのは「出典：{text}（{日付} 確認）」。
- 入力画面（予約の追加・編集）に欄を足さない。人の操作は「合ってる」の1回押しと、今ある編集画面だけ。
- `policyFrom.text` は改行・連続空白を1つの空白にして前後を詰め、1〜200字（空白だけは不可）。
- 用語: 予約をやめる＝キャンセル。権限は「見るだけ／編集できる」。
- ボタンは標準・小の2種、高さ 46px、主ボタンは1画面に1つ（`docs/design-system.md`）。360px と 390px、文字「標準」「特大」で横のはみ出し 0。
- 既存の create 応答の `policySource`（"explicit"/"fare"/"template"/"unknown"）は名前も意味も変えない。
- コミットは英語＋日本語（`---` 区切り）。Claude・モデル名・帰属行を入れない（`.git/hooks/commit-msg` が止める）。
- `web/index.html` を直したら、コミット前に開発サーバで画面を読み込んで確かめる（構文の崩れは client_boot_test でも出る）。
- 毎タスクの終わりに `deno task verify`（fmt:check・check・lint・test・replay）が通ること。

## Review Focus

1. 編集画面は保存のたびに同じ `policy` を送る → 出典が消えないこと（Task 2 のテスト）。
2. 編集できる共有の家族が「合ってる」を押す → 持ち主の台帳の予約が確かめ済みになる。見るだけは 403（Task 2 のテスト）。
3. 出典の文に `<script>`・`javascript:`・改行が入る → 保存で1行に詰め、画面ではエスケープしてリンクは http(s) だけ（Task 1 と Task 4 のテスト・確認）。
4. 運賃（fare）の PATCH で規定が書き換わる → 古い出典が残らない（Task 2 のテスト）。
5. 分けて取った便の「確かめる」→ 1枚・1回押しで全部が確かめ済み（Task 4 の確認）。

---

### Task 1: 保存の形と出典の決め方

**Files:**
- Modify: `src/web/policy.ts`（`samePolicy` を足す）
- Modify: `src/web/store.ts`（`webPolicyFromSchema`・`webPolicyFromTextSchema`・`webLogWhatSchema`・`webReservationSchema`・`webCreateSchema`・`webPatchSchema`・`nextPolicyFrom`・`patchReservation`・`createReservationWithEffects` の保存・`mergeReservations`）
- Test: `src/web/tests/policy_from_test.ts`（新規）

**Interfaces:**
- Produces:
  - `samePolicy(a: WebPolicy, b: WebPolicy): boolean`（policy.ts。両方を `normalizePolicy` して比べる）
  - `webPolicyFromTextSchema`: 文字列 → 改行・連続空白を1つの空白・trim → 1〜200字
  - `webPolicyFromSchema = z.object({ text: z.string(), at: z.string(), checkedAt: z.string().nullable().default(null), checkedBy: z.string().nullable().default(null) })`、型 `WebPolicyFrom`
  - `webReservationSchema` に `policyFrom: webPolicyFromSchema.nullable().default(null)`
  - `webLogWhatSchema` に `"policy_set"`・`"policy_checked"`
  - `webCreateSchema` に `policyFrom: webPolicyFromTextSchema.nullable().default(null)`、`policyChecked: z.boolean().default(false)`
  - `webPatchSchema` に `policyFrom: webPolicyFromTextSchema.optional()`、`policyChecked: z.literal(true).optional()`
  - `nextPolicyFrom(cur: WebReservation | null, nextPolicy: WebPolicy, input: { policyFrom?: string | null; policyChecked?: boolean }, now: string, checker: string | null): WebPolicyFrom | null`
  - `patchReservation(kv, token, id, patch, ids, actor, checker: string | null = null)`（最後の引数を足す）

- [ ] **Step 1: 失敗するテストを書く（`policy_from_test.ts`）**

`nextPolicyFrom` の表（設計の「保存」の表と carbon 3・5）をそのまま値で確かめる。`cur` は `webReservationSchema.parse` で作った予約（policy `"free24"`、policyFrom なし／あり）。

```ts
const NOW = "2026-12-02T03:00:00.000Z";
// 1. 規定と出典 → 出典が入る（未確認）
assertEquals(nextPolicyFrom(cur, "free24", { policyFrom: "JR東日本 払戻し 340円" }, NOW, "母"),
  { text: "JR東日本 払戻し 340円", at: NOW, checkedAt: null, checkedBy: null });
// 2. 規定だけで同じ → そのまま
assertEquals(nextPolicyFrom(withFrom, "free24", {}, NOW, "母"), withFrom.policyFrom);
// 3. 規定だけで違う → null
assertEquals(nextPolicyFrom(withFrom, "none", {}, NOW, "母"), null);
// 4. policyChecked だけ → 確かめ済み
assertEquals(nextPolicyFrom(withFrom, "free24", { policyChecked: true }, NOW, "母")?.checkedBy, "母");
// 5. 出典なしで policyChecked → null のまま
assertEquals(nextPolicyFrom(cur, "free24", { policyChecked: true }, NOW, "母"), null);
// 6. unknown → null（出典が送られても）
assertEquals(nextPolicyFrom(withFrom, "unknown", { policyFrom: "x" }, NOW, "母"), null);
// 7. 規定と出典と policyChecked → 入れて確かめ済み（本人から聞いた）
assertEquals(nextPolicyFrom(null, "none", { policyFrom: "母さんに確認（12/2）", policyChecked: true }, NOW, "母")?.checkedAt, NOW);
// 8. 違う規定 + policyChecked（出典なし）→ null（人が直した）
assertEquals(nextPolicyFrom(withFrom, "none", { policyChecked: true }, NOW, "母"), null);
// 9. 文の正規化
assertEquals(webPolicyFromTextSchema.parse("  a\n\n b  "), "a b");
assertEquals(webPolicyFromTextSchema.safeParse(" \n ").success, false);
assertEquals(webPolicyFromTextSchema.safeParse("x".repeat(201)).success, false);
// 10. 古い行（policyFrom 無し）が読める
assertEquals(webReservationSchema.parse(legacyRow).policyFrom, null);
```

- [ ] **Step 2: 落ちるのを確かめる**

Run: `deno test -A --unstable-kv --unstable-temporal src/web/tests/policy_from_test.ts`
Expected: FAIL（`nextPolicyFrom` が無い）

- [ ] **Step 3: 実装する**

- `nextPolicyFrom` の順序: unknown → null／`policyFrom` が文字列 → 新しい出典（`policyChecked` なら `checkedAt: now, checkedBy: checker`）／`cur` が null か `!samePolicy(cur.policy, nextPolicy)` → null／同じ規定 → `cur.policyFrom`、ただし `policyChecked` かつ未確認なら確かめ済みにする。
- `patchReservation`: `next` を作ったあと `next.policyFrom = nextPolicyFrom(cur, next.policy, { policyFrom: patch.policyFrom, policyChecked: patch.policyChecked }, now, checker)`。
- create の保存（`createReservationWithEffects` で `r` を作るところ）: `policyFrom: nextPolicyFrom(null, policy, { policyFrom: input.policyFrom, policyChecked: input.policyChecked }, now, checker)`。checker は create の呼び出し元から渡す（引数を足す。既定 null）。
- `mergeReservations`: `a.policy === "unknown" && b.policy !== "unknown"` で規定を写すとき、`next.policyFrom = b.policyFrom` も写す（`filled` は "policy" のまま）。

- [ ] **Step 4: 通るのを確かめる**

Run: `deno test -A --unstable-kv --unstable-temporal src/web/tests/policy_from_test.ts` → PASS、続けて `deno task verify` → 全部 PASS

- [ ] **Step 5: コミット**

```bash
git add src/web/policy.ts src/web/store.ts src/web/tests/policy_from_test.ts
git commit  # "Keep where a cancellation policy was checked, next to the policy" ＋ 日本語
```

### Task 2: API（400・記録・確かめた人・共有）

**Files:**
- Modify: `src/web/api.ts`（POST /api/reservations、PATCH /api/reservations/:id、create の hint の文、merge の応答）
- Test: `src/web/tests/policy_from_api_test.ts`（新規。`sharing_test.ts` の `shared()` と同じ組み立てで持ち主と家族を作る）

**Interfaces:**
- Consumes: Task 1 の `nextPolicyFrom`・`patchReservation(..., checker)`・log の what
- Produces: PATCH の本文 `{ policyChecked: true }` で確かめ済みになる。応答の `reservation.policyFrom` を画面と MCP が読む。

- [ ] **Step 1: 失敗するテストを書く**

`handleWebApi` 経由で:
- `policy_from: POST に policy なしで policyFrom → 400 invalid`（PATCH も同じ）。判定は生の JSON（`raw.policy === undefined && raw.policyFrom != null`）。
- `policy_from: PATCH に規定と出典 → reservation.policyFrom.text と log の最後が policy_set（note = 出典の文）`
- `policy_from: 編集画面の保存（同じ policy と ほかの欄）→ policyFrom が残り、記録は増えない`
- `policy_from: PATCH { policyChecked: true } → checkedBy は表示名、log に policy_checked`。同じ PATCH をもう一度 → 記録は増えない。
- `policy_from: fare の PATCH で規定が入る（不明 → 運賃の規定）→ policyFrom は null のまま`、`出典つき予約に別の policy だけを PATCH → policyFrom は null`
- `policy_from: 編集できる家族の policyChecked → 持ち主の台帳で確かめ済み、checkedBy は家族の表示名`
- `policy_from: 見るだけの家族の policyChecked → 403`
- `policy_from: merge で出典と確かめ済みが写る`（規定不明の予約に、出典つきの予約を merge）
- `policy_from: 出典の文の <script> と改行 → 保存は1行で、文字はそのまま（エスケープは画面の仕事）`

- [ ] **Step 2: 落ちるのを確かめる**

Run: `deno test -A --unstable-kv --unstable-temporal src/web/tests/policy_from_api_test.ts` → FAIL

- [ ] **Step 3: 実装する**

- POST と PATCH の先頭で上の 400 を返す（`{ error: "invalid", issues: [{ path: ["policyFrom"], message: "policyFrom は policy と一緒に送る" }] }`）。
- PATCH: `patchReservation(..., actor, user === null ? null : displayLabel(user))`。前後を比べて、`policyFrom` が新しく入った（前が null か text・at が違う）なら `logIt(ledger, id, "policy_set", r.policyFrom.text)`、`checkedAt` が null から入ったなら `logIt(ledger, id, "policy_checked")`（同じ PATCH で両方なら policy_set だけ）。
- POST: `createReservationWithEffects(kv, token, parsed.data, ids, actor, user === null ? null : displayLabel(user))`。出典つきで作られたら `logIt(token, r.id, "policy_set", text)` を created の後に。
- create の hint（今の「推測で入れず、ユーザーに確認して…」）を「キャンセル規定が不明なので、キャンセル期限を見張れません。公式の規定ページや予約確認メールで確かめたら、update_reservation の policy に入れ、どこで確かめたかを policyFrom に書いてください。確かめられなければユーザーに聞いてください。」にする。

- [ ] **Step 4: 通るのを確かめる**

Run: 上のテスト → PASS、`deno task verify` → PASS

- [ ] **Step 5: コミット**（"Record and check a policy's source through the API" ＋ 日本語）

### Task 3: MCP（入力の縛り・説明・一覧）

**Files:**
- Modify: `src/mcp/web_api_tools.ts`（`bookingInput`・`createInput`・update の入力・`POLICY_DESC`・create_reservation の説明（今の 560〜563 行）・`createBookings`・save_policy_template の説明）
- Modify: `src/mcp/web_api_view.ts`（`presentReservation` に `policyFrom`、needsCheck に「名前が未確認」、forbidden の文）
- Test: `src/mcp/tests/web_api_tools_test.ts`、`src/mcp/tests/web_api_view_test.ts`

**Interfaces:**
- Consumes: Task 2 の API（`policyFrom` 文字列・`policyChecked` 真偽を受け取る）
- Produces: MCP の入力 `policyFrom?: string`（1〜200字）、`policyChecked?: boolean`（create・update・bookings の各行は policyFrom だけ）

- [ ] **Step 1: 失敗するテストを書く**

- `update_reservation: 具体的な規定に policyFrom が無いと invalidArgs（path ["policyFrom"]）で API を呼ばない`（`fakeApi().calls.length === 0`）
- `update_reservation: policy "unknown" は policyFrom なしで通る`
- `update_reservation: policy と policyFrom と policyChecked が PATCH の本文にそのまま載る`
- `create_reservation: bookings の各 POST に policy と policyFrom（b.policyFrom ?? input.policyFrom）が載る。b.policy が具体的で両方 null なら invalidArgs`
- `web_api_view: presentReservation が policyFrom を出す`、`service に「未確認」を含むと needsCheck に「名前が未確認」`、`forbidden の文に「編集できる」が入る`

- [ ] **Step 2: 落ちるのを確かめる**

Run: `deno test -A --unstable-kv --unstable-temporal src/mcp/tests/` → FAIL

- [ ] **Step 3: 実装する**

- 縛りは「`policy` が undefined でも "unknown" でもないのに `policyFrom` が無い」→ `invalidArgs([{ path: ["policyFrom"], message: "キャンセル規定を入れるときは、どこで確かめたか（ページ名か URL・正確な決まり）を policyFrom に書く。本人から聞いたなら「〇〇さんに確認（日付）」と書き、policyChecked: true を付ける。確かめられなければ policy を入れずにユーザーに聞く" }])`。
- `POLICY_DESC` と create_reservation の説明の「規定はユーザーに確認して」を、設計の「MCP」節の文（公式の規定ページや予約確認メールで確かめたときだけ／定額は近い％にして正確な額を policyFrom に／確かめられなければ聞く／本人から聞いたら policyChecked）に置き換える。
- save_policy_template の説明に「出典つきでまだ確かめていない規定（policyFrom.checkedAt が null）は既定に保存しない」を足す。
- forbidden: 「この操作は予約の持ち主だけができます。編集できる共有なら、日時・金額・キャンセル規定などは直せます（確定・キャンセル・削除・招待は持ち主だけ）。」

- [ ] **Step 4: 通るのを確かめる**（上のテスト → PASS、`deno task verify` → PASS）

- [ ] **Step 5: コミット**（"Ask MCP clients for a source when they set a policy" ＋ 日本語）

### Task 4: 画面（出典の行・確かめるやること・×のシート・記録）

**Files:**
- Modify: `web/index.html`（`LOG_WORDS`、`scheduleHtml` の foot、今日やることの規定の枝（`const policySeen` のループ）、`openTodoSheet` の kind 分岐と選んだときの処理、`openAdd` の第2引数、ボタンの結びつけ（`[data-todo-x]` の近く））

**Interfaces:**
- Consumes: 予約の `policyFrom: { text, at, checkedAt, checkedBy } | null`、PATCH `{ policyChecked: true }`
- Produces（画面の中だけ）:
  - `sourceHtml(text: string): string` — 全部エスケープし、`https?://` で始まる部分だけ `<a href target="_blank" rel="noopener">` にする
  - `openAdd(r, opts?: { focus?: "policy" })` — `focus: "policy"` なら開いたあと `#polModes` を画面の真ん中へスクロール
  - ボタン `data-policy-ok="id1,id2"`（押すと各 id に PATCH し、`refresh()`、お知らせ「確かめました」）
  - やることの kind `"policycheck"`（spec: `{ key: "policycheck:{id}", kind, title, rows, canEdit }`）

- [ ] **Step 1: 記録の言葉**: `LOG_WORDS` に `policy_set: "キャンセル規定を入れた"`、`policy_checked: "キャンセル規定を確かめた"`（note は今の表示どおり括弧で出典の文が出る）。

- [ ] **Step 2: 出典の行**: `scheduleHtml` の `foot` に、`r.policyFrom` があれば `<div class="sch-foot">出典：{sourceHtml(text)}（{fmtDate(at)} 確認{checkedAt ? `・${checkedBy ? esc(checkedBy) + "さんが" : ""}確かめた` : ""}）{未確認かつ書ける人なら <button class="rowbtn" data-policy-ok="{id}">合ってる</button>}</div>` を足す（運賃の foot がある予約は両方並べる）。書ける人＝自分の予約か `r.shared.role === "editor"`。

- [ ] **Step 3: 確かめるやること**: 規定の枝で、`r.policyFrom && !r.policyFrom.checkedAt && canWrite(r) && !unbooked(r) && r.status !== "to_cancel"` の予約は「規定を入れる」の代わりに出す。分けて取った便は、同じ持ち主・同じ書ける可否に加えて「同じ `policyFrom.text`・どれも未確認」の行だけ束ねる。
  - タイトル `${r.service} のキャンセル規定を確かめる`、ラベル「いつでも」（soft）、説明 `${fmtDate(startMs(r))} · 出典：${esc(text の先頭 30 字)}${30字超なら "…"}`
  - ボタン `<button class="rowbtn" data-policy-ok="{束ねた id をカンマで}">合ってる</button><button class="rowbtn" data-edit-policy="{代表 id}">直す</button>`
  - 見るだけの家族・未予約・要キャンセルは今の枝のまま（規定は入っているので「規定を入れる」も出ない）。

- [ ] **Step 4: ×のシート**: `openTodoSheet` に `kind === "policycheck"` の枝: `{ value: "ok", label: "合ってる", desc: "出典のとおりなら押します" }`、`{ value: "edit", label: "直す", desc: "キャンセル料の欄を開きます" }`、`later(7)`、`hide("もう出さない", "確かめないままでいいとき。期限は今の規定で見張ります。")`。選んだとき: ok → 束ねた全 id に PATCH、edit → `openAdd(代表, { focus: "policy" })`。

- [ ] **Step 5: 直すの結びつけ**: `[data-edit-policy]` → `openAdd(data.find(...), { focus: "policy" })`。`[data-policy-ok]` → 各 id に `api("PATCH", ..., { policyChecked: true })`、`refresh()`、`showSnack("確かめました")`。失敗は `failed(e)`。

- [ ] **Step 6: 開発サーバで確かめる**（preview_start `plancel-dev`、HTML を直したら止めて立て直す）
  - テストデータ（名前は「テスト」から）: 出典つき未確認の宿1件、出典に `https://example.com/a?x=1 <b>x</b> javascript:alert(1)` を含む予約1件、分けて取った便2件（同じ出典・未確認）、出典なし規定不明の予約1件。出典つきは開発の台帳へ `fetch('/api/reservations/{id}', { method: 'PATCH', body: { policy, policyFrom } })` で入れる。
  - 見ること: 今日やることに「確かめる」が出る（便は1枚）、「合ってる」1回で全部消える、記録に「キャンセル規定を入れた（出典：…）」「キャンセル規定を確かめた」、出典の行のリンクは https の部分だけで `<b>` は文字のまま、`javascript:` はリンクにならない、「直す」でキャンセル料の欄が真ん中に来る、×のシートの4つ。
  - 360・390px、文字「標準」「特大」で `scrollWidth > innerWidth` が false、新しいボタンの高さ 46px（ui-consistency の決まり）。
  - 終わったらテストデータを DELETE で消す。

- [ ] **Step 7: `deno task verify` → PASS、コミット**（"Show a policy's source and let the family check it in one tap" ＋ 日本語）

### Task 5: 通しの確かめ

- [ ] **Step 1**: MCP の実走（`local/scratch/mcpcall.ts` で開発の台帳に対して、`update_reservation` に規定だけ送る → 弾かれる／規定と出典を送る → 入る／`list_reservations` で `policyFrom` と「名前が未確認」が見える）。
- [ ] **Step 2**: 全体の差分をレビュー（Opus の新しい目で、設計の文書と照らして）。指摘は本物だけ直す。
- [ ] **Step 3**: 本番へは本人の許可を取ってから（push は聞く）。
