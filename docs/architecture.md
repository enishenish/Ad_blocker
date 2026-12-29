# アーキテクチャ設計（Architecture）

本ドキュメントでは、**Simple AdBlocker** のシステム構成、Manifest V3 権限設計、ビルドパイプライン、ストレージ設計、メッセージングプロトコル、および DNR / コスメティックフィルタの動作仕様を定義します。

関連規約: [AGENTS.md](../AGENTS.md)

---

## システム全体図

```mermaid
flowchart LR
    Popup["Popup UI (src/popup)"] <-->|"chrome.runtime.sendMessage / storage"| BG["Background Service Worker (src/background)"]
    Logs["Logs Page (src/logs)"] <-->|"GET_TAB_BLOCK_LOGS"| BG
    BG -->|"updateEnabledRulesets / updateDynamicRules"| DNR["Chrome Declarative Net Request Engine"]
    DNR -->|"static rules (dist/rules/ad_rules.json)"| Net["Network Requests"]
    DNR -->|"onRuleMatchedDebug / getMatchedRules"| BG
    BG <-->|"chrome.storage.sync (settings) / local (total) / session (tab stats)"| Storage["Chrome Storage"]
    CS["Content Script (src/content)"] -->|"CSS injection + MutationObserver"| DOM["Web Page DOM"]
    CS <-->|"cosmetic count / state sync"| BG
```

---

## Manifest V3 定義と権限設計

`public/manifest.json` では最小限かつ明確な目的を持つ権限のみを要求します。

| 項目 | 設定値 | 用途・理由 |
| --- | --- | --- |
| `incognito` | `"not_allowed"` | 通常環境とシークレット環境の統計・設定の混入を防止 |
| `permissions` | `declarativeNetRequest` | 静的ルールセットおよびサイト許可用の動的ルール制御 |
| `permissions` | `declarativeNetRequestFeedback` | 非パッケージ読み込み環境でのタブ別マッチ数・バッジ計測 |
| `permissions` | `storage` | 設定・累計カウント・タブ別統計の永続化（`TRUSTED_CONTEXTS` 限定） |
| `host_permissions` | `http://*/*`, `https://*/*` | HTTP/HTTPS サイトでのネットワークルール適用とホワイトリスト制御 |
| `declarative_net_request` | `ad_rules` (`rules/ad_rules.json`) | ビルド時に生成・検証される静的 DNR ルールセット |
| `background` | `service_worker: "background.js"`, `type: "module"` | 単一 ESM バンドルとして動作 |
| `content_scripts` | `matches: ["http://*/*", "https://*/*"]`, `js: ["content.js"]`, `run_at: "document_start"` | ページ描画前に広告枠 CSS を注入 |

---

## ビルドパイプライン設計

Chrome MV3 の実行制約に対応するため、サードパーティの拡張機能ビルドプラグインには依存せず、`scripts/build.mjs` で Vite のプログラマティック `build()` API を 4 ターゲットに分けて呼び出します。

1. **Popup UI**: `src/popup/index.html` → `dist/popup/`（`@vitejs/plugin-react` を用いた Vite Web アプリビルド、`base: './'`、React 19 + `design-kit`）
2. **遮断ログ詳細ページ**: `src/logs/index.html` → `dist/logs/`（`@vitejs/plugin-react` を用いた Vite Web アプリビルド、`base: './'`、拡張内部ページのみ、React 19 + `design-kit`）
3. **Background Service Worker**: `src/background/index.ts` → `dist/background.js`（単一 ESM バンドル、`codeSplitting: false`、React / `design-kit` 非混入）
4. **Content Script**: `src/content/index.ts` → `dist/content.js`（単一 IIFE バンドル、**`import` 文を含まないこと**、React / `design-kit` 非混入）
5. **静的アセット・生成物**:
   - `public/manifest.json`（`package.json` の `version` を自動同期）→ `dist/manifest.json`
   - `src/rules/networkDomains.ts` のルール定義をコンパイル・重複排除・スキーマ検証し、`dist/rules/ad_rules.json` を出力
   - `scripts/generateIcons.mjs` が Node 標準の `zlib` のみを使用して `icon16.png` / `icon48.png` / `icon128.png`（シールドモチーフ）を生成

---

## データモデルと Chrome Storage 設計

Chrome Storage のクォータ制限や Service Worker のスリープ特性を考慮し、3 種類のストレージを用途別に使い分けます。

### 1. `chrome.storage.sync` — ユーザー設定 (`BlockerSettings`)
```ts
export interface BlockerSettings {
  enabled: boolean;      // 全体の ON/OFF
  allowlist: string[];   // 正規化済み許可ドメイン一覧
}
```
- デバイス間同期対象。変更頻度が低いため `sync` の書き込み制限に抵触しません。

### 2. `chrome.storage.local` — 累計統計
```ts
totalBlockedCount: number
```
- `chrome.storage.sync` の 1 分間書き込み回数制限を回避するため `local` に保存し、高頻度インクリメント時はスロットルして書き込みます。

### 3. `chrome.storage.session` — タブ別統計・遮断ログ (`TabStats`) / DNR 同期状態 (`dnrSyncState`)
```ts
export interface TabStats {
  tabId: number;
  hostname: string | null;                 // 完全 URL は保持しない
  networkBlocked: number;
  cosmeticHidden: number;
  navigationTime: number;
  generation: number;                      // ナビゲーション世代（SW 復帰時は維持・実遷移時のみ更新）
  documentId?: string;                     // 同一ホスト内遷移時の旧文書イベント破棄用
  networkLogs: NetworkBlockLogEntry[];     // 上限 100 件（新しい順・ホストのみに無害化）
  cosmeticDetails: CosmeticBlockDetail[];  // 上限 50 件（件数降順）
}
```
- Service Worker が非アクティブでメモリが破棄されてもタブ単位の計測値・遮断ログを維持するため `session` を使用します。
- `dnrSyncState`（`{ failed: boolean }`）も `session` に保存し、SW 復帰後の初回応答前に再照合・再試行します。

---

## ランタイムメッセージプロトコル

Popup / Content Script / Background 間の通信には型安全なメッセージユニオンを使用します。

| メッセージ種別 | 送信元 → 送信先 | 役割 |
| --- | --- | --- |
| `GET_POPUP_STATE` | Popup → Background | 現在タブのドメイン、許可状態、ブロック内訳、主な遮断項目プレビュー、累計数、許可リストを取得 |
| `GET_TAB_BLOCK_LOGS` | Logs / Popup → Background | 指定タブ（または対象タブ）の通信ブロックログ・非表示セレクタ詳細・タブ一覧を取得 |
| `SET_GLOBAL_ENABLED` | Popup → Background | 全体 ON / OFF を切り替え、DNR と全タブの Content Script へ反映 |
| `TOGGLE_ALLOWLIST` | Popup → Background | 指定ドメインをホワイトリストへ追加・削除し、DNR と該当タブへ反映 |
| `REMOVE_ALLOWLIST_DOMAIN` | Popup → Background | 許可リスト一覧から指定ドメインを削除 |
| `RESET_TOTAL_COUNT` | Popup → Background | 累計ブロック数を 0 にリセット |
| `GET_CONTENT_STATE` | Content → Background | 当該タブで広告枠を非表示にすべきか（`{ shouldHide }`）のみ取得（許可リスト全体は非配布） |
| `REPORT_COSMETIC_COUNT` | Content → Background | ページ上で非表示にした広告枠総数およびセレクタ別内訳（`details`）を報告し、タブ統計とバッジを更新 |
| `APPLY_CONTENT_STATE` | Background → Content | 設定変更時にアクティブ／対象タブへ `{ shouldHide, targetHostname? }` を通知し、ホスト一致時のみコスメティック CSS を即時適用・解除（別ドメイン遷移後の古い通知を除外） |

---

## DNR 同期とホワイトリスト仕様

`src/background/dnrManager.ts` で DNR の状態を直列化して同期します（並行呼び出しによる競合を防止）。

- **全体 ON / OFF**: `chrome.declarativeNetRequest.updateEnabledRulesets` により `ad_rules` を有効／無効化します。
- **サイト別許可（ホワイトリスト）**:
  - 動的ルールとして以下を登録します。
    - `priority`: `1000`（静的ブロックルールより高優先）
    - `action`: `{ type: "allowAllRequests" }`
    - `condition`: `{ requestDomains: [domain], resourceTypes: ["main_frame", "sub_frame"] }`
  - **制約**: Chrome MV3 の仕様上、`allowAllRequests` は `main_frame` と `sub_frame` 以外の `resourceTypes` を許可しないため、必ずこの 2 つのみを指定します。
  - ホワイトリスト判定は `isHostAllowlisted(hostname, allowlist)` で完全一致およびサブドメイン一致（`.domain`）を扱います。

---

## コスメティックフィルタのライフサイクル

1. `document_start` で `src/content/index.ts` が起動し、Background へ `GET_CONTENT_STATE` を送信して `{ shouldHide }` のみを受け取ります（ホワイトリスト全体は Content Script へ配布しません）。
2. 有効かつ許可サイトでない場合、`getCosmeticSelectorsForHost(hostname)` で得たセレクタ群に対し `display: none !important; visibility: hidden !important;` を指定した `<style data-simple-adblocker="cosmetic">` を注入します（ページ側に同 ID の要素がない場合のみ `id="simple-adblocker-cosmetic"` を付与し、要素削除時の再注入は上限 `MAX_STYLE_REINJECTIONS = 5` 回に制限）。
3. DOM 構築後、スロットル付きの `MutationObserver` で一致する広告枠要素数を計測し、件数が変化したタイミングで `REPORT_COSMETIC_COUNT` を Background へ送信します。
4. Popup 等から設定が変更されると、`APPLY_CONTENT_STATE` を受信して即座に `<style>` 要素の追加／削除を行います（すでに発生済みの通信はページ再読み込みで反映されるため、Popup に再読み込みボタンを表示します）。

---

## バッジ・ブロック数計測のフォールバック

- **ローカル開発（Unpacked）**: `declarativeNetRequestFeedback` 権限により `chrome.declarativeNetRequest.onRuleMatchedDebug` で `ad_rules` への一致イベントを受け取り、タブ別・累計カウントを加算してバッジを更新します。
- **公開環境等への配慮**: `onRuleMatchedDebug` が利用できない環境では、`chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: true })` にフォールバックします。
