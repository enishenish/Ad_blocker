# 技術全体像（Technical Overview）

本ドキュメントは、Chrome Manifest V3 準拠の広告ブロッカー拡張機能 **Simple AdBlocker** の実装済みアーキテクチャ、ビルドパイプライン、フィルタリングエンジン、並行制御・状態管理、セキュリティ設計、および 4 層自動テスト基盤の技術詳細を網羅的に解説します。

関連ドキュメント:
- [AGENTS.md](../AGENTS.md) — 開発規約と設計上の不変条件
- [アーキテクチャ設計（初版）](./architecture.md)
- [フィルタリング方針](./filtering-policy.md)

---

## 1. システム概要と設計思想

**Simple AdBlocker** は、TypeScript（`strict: true`）・Vite 8・Vitest・Playwright を用いて構築された Chrome Manifest V3（MV3）拡張機能です。UI 層（ポップアップ／遮断ログ詳細ページ）には React 19 と `design-kit` を採用しつつ、`background.js` と `content.js` は外部ランタイム依存ゼロを維持しています。

### 3 つのコア設計原則

1. **低誤検知（Low False-Positive）を最優先**
   - ネットワーク層では `domainType: "thirdParty"` かつ `main_frame` 除外を強制し、ファーストパーティ資産やページ遷移自体を壊しません。
   - コスメティック層では `[class*="ad"]` のような広すぎる部分一致を避け、広告枠固有のセレクタのみを採用しています。
2. **MV3 Service Worker ライフサイクル耐性**
   - Background Service Worker は非アクティブ時にいつでも停止・破棄されるため、タブ別統計をインメモリではなく `chrome.storage.session` に永続化し、タブごとの非同期更新キューと組み合わせることで状態の整合性を保ちます。
3. **純粋関数分離とテスト容易性**
   - ドメイン判定・DNR ルール生成・ホワイトリスト構築・コスメティックセレクタ解決をブラウザ非依存の純粋関数として切り出し、Background / Content の各コントローラも外部依存（`chrome.*` や `Document`）を注入可能に設計しています。React 19 UI（Popup / Logs）は `happy-dom` 上で `chrome` グローバルをモック化してコンポーネント単位で自動検証しています。

---

## 2. 全体アーキテクチャとモジュール依存関係

```mermaid
flowchart LR
    Popup["Popup UI (src/popup)"] <-->|"PopupToBackgroundMessage"| BG["Background Controller (src/background/controller.ts)"]
    Logs["Logs Page (src/logs)"] <-->|"GET_TAB_BLOCK_LOGS"| BG
    BG -->|"updateEnabledRulesets / updateDynamicRules"| DNR["Chrome DNR Engine"]
    DNR -->|"ad_rules.json (106 rules)"| Net["Network Requests"]
    DNR -->|"onRuleMatchedDebug / getMatchedRules"| BG
    BG <-->|"sync / local / session"| Storage["Chrome Storage (3 Tiers)"]
    BG -->|"APPLY_CONTENT_STATE"| CS["Content Script (src/content/index.ts)"]
    CS -->|"REPORT_COSMETIC_COUNT"| BG
    CS -->|"style injection + MutationObserver"| DOM["Web Page DOM"]
```

### レイヤー別ディレクトリ・ファイル責務

| レイヤー | パス | 主な責務 |
| --- | --- | --- |
| マニフェスト | [manifest.json](../public/manifest.json) | MV3 権限、`ad_rules` ルールセット、Service Worker / Content Script / Popup 定義 |
| ビルド基盤 | [build.mjs](../scripts/build.mjs) | Vite 8 による 4 ターゲットビルド、DNR ルール JSON 生成・検証、不変条件チェック |
| アイコン生成 | [generateIcons.mjs](../scripts/generateIcons.mjs) | Node 標準 `zlib` のみを用いた 16 / 48 / 128px RGBA PNG アイコン生成 |
| 共有型・ドメイン | [types.ts](../src/shared/types.ts), [domain.ts](../src/shared/domain.ts), [ui.ts](../src/shared/ui.ts), [theme.ts](../src/shared/theme.ts) | 設定/統計/遮断ログ/方向別メッセージ型、URL 解析・認証/クエリ除外、ドメイン正規化・妥当性検証・許可判定、Popup/Logs 共通 UI ヘルパー（`StatusTone` 含む）・テーマ切替/永続化 |
| UI 共通層（UI 専用） | `src/ui/`（[ShieldIcon.tsx](../src/ui/ShieldIcon.tsx), [useTheme.ts](../src/ui/useTheme.ts), [messages.ts](../src/ui/messages.ts), [common.css](../src/ui/common.css)） | Popup / Logs 共通の盾アイコン・テーマフック・戻り型付きメッセージ送信・共通 CSS（`background.js` / `content.js` からは非参照） |
| ストレージ | [storage.ts](../src/shared/storage.ts) | `sync` / `local` / `session` ストレージの型安全ラッパー |
| フィルタルール | [networkDomains.ts](../src/rules/networkDomains.ts), [cosmeticSelectors.ts](../src/rules/cosmeticSelectors.ts) | 106 件のネットワークブロックルール生成・検証・メタデータ参照、汎用＆サイト別コスメティックセレクタ |
| バックグラウンド | [index.ts](../src/background/index.ts), [controller.ts](../src/background/controller.ts), [dnrManager.ts](../src/background/dnrManager.ts) | Chrome イベント結線、認可/検証/キュー付き状態管理、遮断ログ記録、DNR 静的＆動的ルール同期 |
| コンテンツ | [index.ts](../src/content/index.ts) | `document_start` CSS 注入、250ms デバウンス `MutationObserver` 計測、セレクタ別詳細報告、即時反映 |
| ポップアップ UI | [index.html](../src/popup/index.html), [style.css](../src/popup/style.css), [main.tsx](../src/popup/main.tsx), [PopupApp.tsx](../src/popup/PopupApp.tsx), [usePopupState.ts](../src/popup/usePopupState.ts) | 320px 日本語 UI（React 19 + `design-kit`、ダーク／ライト切替）、ON/OFF・サイト許可・統計/遮断項目プレビュー・再読み込み案内・エラー表示 |
| 遮断ログ詳細 UI | [index.html](../src/logs/index.html), [style.css](../src/logs/style.css), [main.tsx](../src/logs/main.tsx), [LogsApp.tsx](../src/logs/LogsApp.tsx), [useTabLogs.ts](../src/logs/useTabLogs.ts) | 別タブの拡張内部ページ（React 19 + `design-kit`、ダーク／ライト切替）。タブ切替、カテゴリ絞り込み、キーワード検索、通信ログ＆セレクタ内訳表示 |
| 自動テスト・CI | `tests/*.test.{ts,tsx}`, `tests/helpers/`（[deferred.ts](../tests/helpers/deferred.ts), [renderUi.tsx](../tests/helpers/renderUi.tsx)）, [extension.spec.ts](../tests/e2e/extension.spec.ts), [ci.yml](../.github/workflows/ci.yml) | Vitest ユニット/DOM/回帰/成果物テスト、Playwright 実 Chromium E2E、GitHub Actions |

---

## 3. ビルドパイプラインと Chrome MV3 バンドル制約の解決

Chrome Manifest V3 はコンテキストごとに異なるモジュール実行仕様を持つため、サードパーティ製拡張ビルドプラグインに頼らず、[build.mjs](../scripts/build.mjs) が Vite 8 のプログラマティック `build()` API を 4 ターゲットに分けて制御しています。

```mermaid
flowchart TD
    Start["npm run build (scripts/build.mjs)"] --> Clean["dist/ をクリーンアップ"]
    Clean --> Popup["1. Popup UI ビルド (root: src/popup, base: './') -> dist/popup/"]
    Popup --> Logs["1b. 遮断ログ詳細ページビルド (root: src/logs, base: './') -> dist/logs/"]
    Logs --> BG["2. Background ビルド (ESM, codeSplitting: false) -> dist/background.js"]
    BG --> CS["3. Content Script ビルド (IIFE: SimpleAdBlockerContent) -> dist/content.js"]
    CS --> Manifest["4. public/manifest.json -> dist/manifest.json コピー"]
    Manifest --> Rules["5. networkDomains.ts 直接実行 -> buildDnrRules() & validateDnrRules() -> dist/rules/ad_rules.json"]
    Rules --> Icons["6. generateIcons.mjs -> dist/icons/icon{16,48,128}.png"]
    Icons --> Verify["7. 不変条件チェック (content.js / background.js に静的・動的 import 文なし, ad_rules.json 非空配列, logs/index.html 実在)"]
```

### ターゲット別の技術的工夫

1. **Popup UI（`dist/popup/`）**: `root: 'src/popup'`, `base: './'` を指定することで、`dist/popup/index.html` がそのまま `manifest.json` の `action.default_popup: "popup/index.html"` に一致し、相対パス `./assets/...` で安全に読み込まれます。
2. **Background Service Worker（`dist/background.js`）**: Vite 8（Rolldown）環境で非推奨警告を出さずに単一 ESM バンドルを生成するため、`rollupOptions.output.codeSplitting: false` を指定しています。
3. **Content Script（`dist/content.js`）**: MV3 の `content_scripts` はトップレベル `import` 文を実行できないため、`formats: ['iife']`（グローバル名 `SimpleAdBlockerContent`）で単一 IIFE として出力し、ビルド後検証で `/^\s*import\s/m` および `/\bimport\s+[\w*{]/` が含まれないことを強制検証しています。
4. **DNR ルールの単一ソース管理**: [networkDomains.ts](../src/rules/networkDomains.ts) はランタイム相対インポートを一切持たず、消去可能な TypeScript 型構文のみで記述されているため、Node.js 24 のネイティブ TypeScript 実行機能により `build.mjs` から直接インポートして `dist/rules/ad_rules.json` を生成できます。
5. **純 Node PNG アイコン生成**: [generateIcons.mjs](../scripts/generateIcons.mjs) は外部ネイティブ画像ライブラリ（`sharp` / `canvas` 等）を使わず、2x2 スーパーサンプリングによるアンチエイリアス描画・IEEE 802.3 CRC32・`zlib.deflateSync` のみで有効な RGBA PNG（16 / 48 / 128px）を生成します。

---

## 4. 広告ブロックエンジン（ネットワーク層 & コスメティック層）

### 4.1 ネットワーク層（Declarative Net Request）

#### 静的ブロックルール（`ad_rules`）
[networkDomains.ts](../src/rules/networkDomains.ts) の `buildDnrRules()` が重複排除と連番 ID 付与を行い、計 **106 件**の静的 DNR ルールを生成します。

| カテゴリ | 定数名 | ルール数 | 代表例 |
| --- | --- | --- | --- |
| 海外主要広告ネットワーク | `GLOBAL_AD_DOMAINS` | 35 | `doubleclick.net`, `googlesyndication.com`, `amazon-adsystem.com`, `adnxs.com`, `criteo.com`, `taboola.com`, `outbrain.com` 等 |
| 日本主要広告ネットワーク | `JAPAN_AD_DOMAINS` | 40 | `yads.c.yimg.jp`, `microad.jp`, `geniee.jp`, `fluct.jp`, `i-mobile.co.jp`, `nend.net`, `logly.co.jp`, `popin.cc`, `ad-stir.com`, `zucks.net` 等 |
| トラッカー・計測タグ | `TRACKER_DOMAINS` | 29 | `google-analytics.com`, `pixel.facebook.com`, `ads-twitter.com`, `bat.bing.com`, `analytics.tiktok.com`, `clarity.ms`, `scorecardresearch.com` 等 |
| URL パス特化フィルタ | `AD_URL_FILTERS` | 2 | `\|\|s.yimg.jp/images/listing/`, `/pagead/js/adsbygoogle.js` |

すべての静的ルールは以下の共通ポリシーに従います。
- `priority`: `1`
- `action.type`: `"block"`
- `condition.domainType`: `"thirdParty"`
- `condition.resourceTypes`: `["script", "image", "sub_frame", "xmlhttprequest", "ping", "media", "other"]`（**`main_frame` は絶対に除外**）
- `validateDnrRules()` により、ID の一意性・正整数、`urlFilter` の非空・重複なし、`thirdParty` 指定、`main_frame` 不包含をビルド時とテスト時の双方で検証しています。

#### 動的ホワイトリストルール（`dnrManager.ts`）
[dnrManager.ts](../src/background/dnrManager.ts) は `syncQueue` により非同期呼び出しを直列化しつつ、Chrome DNR と設定を同期します。

- **全体 ON / OFF**: `updateEnabledRulesets` で `STATIC_RULESET_ID`（`"ad_rules"`）を有効化 / 無効化します。
- **サイト別許可（ホワイトリスト）**: `buildAllowlistDynamicRules()` が `ALLOWLIST_RULE_ID_BASE`（`100000`）以降の連番 ID で以下の動的ルールを構築し、既存の動的ルールと丸ごと入れ替えます。
  - `priority`: `1000`（静的ブロックルール `priority: 1` より優先）
  - `action.type`: `"allowAllRequests"`
  - `condition.requestDomains`: `[domain]`
  - `condition.resourceTypes`: `["main_frame", "sub_frame"]`（Chrome MV3 の仕様上、`allowAllRequests` に指定できるのはこの 2 種類のみ）

---

### 4.2 コスメティック層（DOM 非表示 & 計測）

[cosmeticSelectors.ts](../src/rules/cosmeticSelectors.ts) は **39 件**の汎用セレクタ（`GENERIC_COSMETIC_SELECTORS`）と、ドメイン一致時に追加するサイト固有セレクタ（`SITE_SPECIFIC_SELECTORS`: `youtube.com` 7 件、`yahoo.co.jp` 1 件）を管理します。

[content/index.ts](../src/content/index.ts) の `createCosmeticController` は以下のライフサイクルで動作します。

1. **`document_start` での早期 CSS 注入**: ページ描画前に Background へ `GET_CONTENT_STATE` を送信して `{ shouldHide }` のみを受け取り（許可リスト全体は非配布）、有効であれば `<style data-simple-adblocker="cosmetic">`（`display: none !important; visibility: hidden !important;`）を `document.head ?? document.documentElement` に注入して広告枠のちらつき（FOUC）を防ぎます。既存要素と ID 衝突しない場合のみ `id="simple-adblocker-cosmetic"` を付与し、要素削除時の再注入は上限 5 回（`MAX_STYLE_REINJECTIONS = 5`）に制限しています。
2. **要素数計測とスロットル付き監視**: `DOMContentLoaded` 後（または即時）に `collectCosmeticMatches()` で一致要素数とセレクタ別内訳を計測し、以降は `MutationObserver`（`childList: true, subtree: true`）を **250ms デバウンス**で動かして動的挿入された広告枠も再計測します。件数または内訳に変化があった場合のみ `REPORT_COSMETIC_COUNT` を送信します。
3. **ライブ状態反映**: Popup 等からの操作で `APPLY_CONTENT_STATE` を受信すると、リロードを待たずに `<style>` の注入・削除と `MutationObserver` の開始・停止を即時切り替えます。

---

## 5. Background Service Worker の状態管理・並行制御・シーケンス

[background/index.ts](../src/background/index.ts) は Chrome API イベントを購読する薄いアダプタ層に徹し、すべてのビジネスロジックを [controller.ts](../src/background/controller.ts) の `createBackgroundController(deps)` に集約しています。

### 3 層 Chrome Storage 設計

| ストレージ領域 | 保存キー | 型・内容 | 設計理由 |
| --- | --- | --- | --- |
| `chrome.storage.sync` | `blockerSettings` | `BlockerSettings` (`enabled`, `allowlist`) | デバイス間同期対象。変更頻度が低く書き込みクォータに収まる |
| `chrome.storage.local` | `totalBlockedCount` | `number` | `sync` の 1 分間書き込み上限を回避。**500ms スロットル**で加算をバッチ保存 |
| `chrome.storage.session` | `tabStats:<tabId>` / `dnrSyncState` | `TabStats` (`hostname`, `networkBlocked`, `cosmeticHidden`, `navigationTime`, `generation`, `documentId?`, `networkLogs`, `cosmeticDetails`) / `{ failed }` | Service Worker スリープ・再起動を跨いでタブ別統計・遮断ログ（16KB 予算）・DNR 未適用状態を維持 |

### タブ単位直列化キューによる Lost Update 防止
広告の多いページでは `onRuleMatchedDebug` が短時間に並列発火します。各イベントが独立して `getTabStats → +1 → setTabStats` を非同期実行するとカウントが失われる（Lost Update）ため、`enqueueTabUpdate(tabId, task)` により同一 `tabId` に対する更新処理を Promise チェーンで直列化し、`tabs.onRemoved` で `deleteTabStats` とともにキュー参照を解放しています。

### バッジ表示と環境フォールバック
`updateBadgeForTab()` は優先順位順にバッジを決定します。
1. シークレットタブ → `""`（空表示）
2. DNR 同期失敗（`dnrSyncFailed`） → `"!"`（`#dc2626`）
3. 全体 OFF → `"OFF"`（`#64748b`）
4. 非 HTTP/HTTPS ページ → `""`（空表示）
5. ホワイトリスト一致 → `"許可"`（`#f59e0b`）
6. それ以外 → `networkBlocked + cosmeticHidden`（`0` は空、`1000` 以上は `"999+"`、背景 `#059669`）

また、`declarativeNetRequestFeedback`（`onRuleMatchedDebug` / `getMatchedRules`）が利用可能な Unpacked 開発環境では自前計測を行い、利用できない公開環境等では `setExtensionActionOptions({ displayActionCountAsBadgeText: settings.enabled })` へフォールバックする構成になっています。`GET_POPUP_STATE` 時には未フラッシュの累計増分を `flushPendingTotalCount()` で確定させ、必要に応じて `getMatchedRules()` で通信ブロック数を補完します（初回未観測の `generation === 0` または `navigationTime <= 0` では `minTimeStamp` を省略して `{ tabId }` で早期ブロックを回収し、遷移・ホスト変更後の `generation > 0 && navigationTime > 0` では `minTimeStamp: stats.navigationTime` を指定して旧ページのマッチを除外します）。

### 代表的な処理シーケンス

```mermaid
sequenceDiagram
    participant Page as "Web Page DOM"
    participant CS as "Content Script"
    participant DNR as "Chrome DNR"
    participant BG as "Background Controller"
    participant Popup as "Popup UI"

    Page->>DNR: "サードパーティ広告リクエスト"
    DNR-->>Page: "ERR_BLOCKED_BY_CLIENT (block)"
    DNR->>BG: "onRuleMatchedDebug(tabId)"
    BG->>BG: "enqueueTabUpdate(tabId) + 500ms 累計フラッシュ予約"
    CS->>Page: "document_start で cosmetic style 注入"
    CS->>BG: "REPORT_COSMETIC_COUNT (count)"
    BG->>BG: "TabStats 更新 + バッジ更新"

    Popup->>BG: "GET_POPUP_STATE"
    BG->>BG: "flushPendingTotalCount() + getMatchedRules 補完"
    BG-->>Popup: "PopupState"

    Popup->>BG: "TOGGLE_ALLOWLIST (domain, allowlisted: true)"
    BG->>DNR: "syncDnrRules (allowAllRequests priority: 1000)"
    BG->>CS: "APPLY_CONTENT_STATE"
    CS->>Page: "cosmetic style 削除"
    BG-->>Popup: "更新後の PopupState"
```

---

## 6. メッセージングプロトコルとセキュリティ設計

### 方向別メッセージ型（Discriminated Union）
[types.ts](../src/shared/types.ts) で送信方向ごとに型を分離しています。
- **Popup / Logs → Background（`PopupToBackgroundMessage`）**: `GET_POPUP_STATE`, `GET_TAB_BLOCK_LOGS`, `SET_GLOBAL_ENABLED`, `TOGGLE_ALLOWLIST`, `REMOVE_ALLOWLIST_DOMAIN`, `RESET_TOTAL_COUNT`
- **Content → Background（`ContentToBackgroundMessage`）**: `GET_CONTENT_STATE`, `REPORT_COSMETIC_COUNT`（`count`, 任意 `details`）
- **Background → Content（`BackgroundToContentMessage`）**: `APPLY_CONTENT_STATE`（`shouldHide`, 任意 `targetHostname` — 別ドメイン遷移後の古い通知を Content Script 側で除外）

### セキュリティ境界と入力検証

1. **送信元拡張 ID 検証**: `sender.id !== deps.runtimeId` の場合は即座に `{ error: 'UNAUTHORIZED_SENDER' }` を返却。
2. **特権分離（拡張内部ページ vs Content Script）**:
   - 管理系メッセージ（設定変更・ホワイトリスト操作・統計取得/リセット）は、送信元 URL が `chrome-extension://${deps.runtimeId}/` で始まる拡張内部ページからのみ許可し、Web ページ上の Content Script からの権限昇格（`FORBIDDEN_SENDER`）を遮断します。
   - この判定は `sender.url` を基準としているため、ツールバーポップアップだけでなく通常のブラウザタブで `popup/index.html` や将来のオプションページを開いた場合も正しく動作します。
   - `REPORT_COSMETIC_COUNT` は逆に `sender.tab?.id >= 0` を持つコンテンツスクリプトからのみ許可します。
3. **ドメイン・ペイロード実行時検証**:
   - [domain.ts](../src/shared/domain.ts) の `isValidDomain()` により、空白・スラッシュ・URL スキーム・長すぎるホスト名（> 253 文字）・不正な IPv4 オクテット等を拒否します。
   - `enabled` / `allowlisted`（`boolean`）、`count`（有限数値）、`tabId`（0 以上の整数）を実行時に検証し、不正値は `{ error: 'INVALID_PAYLOAD' }` で弾きます。
4. **サブドメイン許可解除の一貫性**:
   - `example.com` を許可した状態で `news.example.com` を閲覧中に許可を OFF にした場合、`removeMatchingAllowlistEntries()` が一致する親ドメインエントリも含めて除去します。
5. **XSS / 応答ハング対策**:
   - Popup / Logs UI は React 19 のテキストエスケープのみで構成し、`dangerouslySetInnerHTML` / `innerHTML` / `outerHTML` / `insertAdjacentHTML` の使用を ESLint（`no-restricted-properties`）および `design-kit-check` で機械的に禁止しています。
   - `handleRuntimeMessage` 全体を `try / catch` で保護し、例外時も `{ error: ... }` を返してメッセージポートのハングを防ぎます。

---

## 7. ポップアップ UI・遮断ログ詳細ページ設計

- **ポップアップ UI**: [index.html](../src/popup/index.html)・[style.css](../src/popup/style.css)・[main.tsx](../src/popup/main.tsx)・[PopupApp.tsx](../src/popup/PopupApp.tsx)・[usePopupState.ts](../src/popup/usePopupState.ts) で React 19 + `design-kit` 製の 320px 幅日本語 UI（ダーク標準・ライト切替対応）を提供します。
  - **保護状態の視覚化**: `Status` トーン（停止中 `neutral`・許可中 `warning`・ルール未適用/エラー `danger`・保護中 `success`）とヘッダー状態で視覚化し、通信失敗時は `通信エラー` を表示してトグルを安全に無効化します。
  - **遮断された項目プレビュー**: 上位のブロックドメイン（カテゴリ `Status` 付き）および非表示セレクタをコンパクト表示し、「詳細ログを開く」ボタンから別タブで `logs/index.html?tabId=<id>` を開きます。
  - **再読み込みバナー**: 全体 ON/OFF やサイト許可変更（親ドメイン削除を含む）時のみ `#reload-banner` を表示し、クリックで対象タブをリロードしてポップアップを閉じます。
  - **`?tabId=` クエリパラメータ対応**: `getRequestedTabId(window.location.search)` により、通常のツールバー起動時はアクティブタブを参照しつつ、E2E テスト時は任意の対象タブを明示的に指定してリアルな UI 操作を検証できます。
- **遮断ログ詳細ページ**: [index.html](../src/logs/index.html)・[style.css](../src/logs/style.css)・[main.tsx](../src/logs/main.tsx)・[LogsApp.tsx](../src/logs/LogsApp.tsx)・[useTabLogs.ts](../src/logs/useTabLogs.ts) で React 19 + `design-kit` 製の拡張内部ページ（`web_accessible_resources` 非公開、ダーク標準・ライト切替対応）を提供します。
  - 対象タブ切り替え・手動更新、カテゴリ絞り込み（海外広告 / 日本広告 / トラッカー / URLフィルタ / 広告枠非表示）、キーワード検索に対応し、プライバシー保護のため URL のクエリ文字列・ハッシュを除外して表示します。
  - `onRuleMatchedDebug` が利用できない環境でも `getMatchedRules()` のルール ID からメタデータを復元し、フォールバック注意バナーを表示します。

---

## 8. 4 層自動テストと CI パイプライン

| 層 | 実行コマンド | テスト対象・ファイル | 検証内容 |
| --- | --- | --- | --- |
| 第 1 層（ユニット） | `npm test` | [domain.test.ts](../tests/domain.test.ts), [storage.test.ts](../tests/storage.test.ts), [dnrManager.test.ts](../tests/dnrManager.test.ts), [background.test.ts](../tests/background.test.ts) | ドメイン正規化/検証、URL 認証情報/クエリ除外、旧 `TabStats` 互換正規化、DNR 同期、送信元認可（偽装オリジン・サブフレーム含む）、入力検証、並列カウント直列化、遮断ログ上限・フォールバック |
| 第 1 層（誤検知・ルール） | `npm test` | [rules.test.ts](../tests/rules.test.ts) | DNR ルール整合性、ルールメタデータ参照、主要正常サイト（`yimg.jp`, `google.com`, `yahoo.co.jp`, `github.com` 等）の非誤爆回帰 |
| 第 1 層（DOM） | `npm test` | [content.test.ts](../tests/content.test.ts), [popup.test.tsx](../tests/popup.test.tsx), [logs.test.tsx](../tests/logs.test.tsx) | `happy-dom` 上での CSS 注入/解除、セレクタ別計測、React 19 Popup UI / ログページ表示・テーマ切替・フィルタ・タブ切替・XSS 耐性・フォールバック/エラー状態 |
| 第 1 層（成果物） | `npm test` | [buildOutput.test.ts](../tests/buildOutput.test.ts) | `dist/manifest.json` 参照ファイルおよび `dist/logs/index.html` 実在、`web_accessible_resources` 非公開、PNG マジックバイト、`content.js` / `background.js` の `import` ゼロおよび React / `design-kit` 非混入、`ad_rules.json` 検証 |
| 第 2 層（ローカル一括） | `npm run check` | `lint` + `check:design-kit` + `typecheck` + `check:dead-code` + `build` + `test` | ローカル変更時のワンコマンド総合検証（ESLint 複雑度/セキュリティ + `design-kit-check src` + `knip` + 9 テストファイル・58 テスト） |
| 第 3 層（CI） | GitHub Actions | [ci.yml](../.github/workflows/ci.yml) | `main` への push / PR ごとに `npm run check` と E2E を自動実行 |
| 第 4 層（実ブラウザ E2E） | `npm run test:e2e` | [extension.spec.ts](../tests/e2e/extension.spec.ts) | 実 Chromium に `dist/` を読み込み、ローカル HTTP サーバ上で `ERR_BLOCKED_BY_CLIENT`、広告枠非表示、Popup 操作連動、遮断ログ詳細表示/クエリ除外/フィルタを自動検証 |

---

## 9. 今後の拡張ポイント（設計上の考慮事項）

1. **カスタムルール / EasyList 取り込み**: Chrome MV3 の動的ルール上限・静的ルール上限（保証値 30,000 ルール）に収まるよう、ルールコンパイラでの重複排除・ドメイン集約を維持します。
2. **ページ上の要素ピッカー**: Content Script 側で選択したセレクタを保存する際も、管理系メッセージの送信元制限（`chrome-extension://<id>/`）を崩さないよう、Popup / 専用拡張ページ経由または厳格な CSS セレクタ構文検証を通して保存する設計が望まれます。
3. **Chrome ウェブストア公開対応**: ストア公開ビルドでは `declarativeNetRequestFeedback` 権限を外す構成に切り替え、`setExtensionActionOptions({ displayActionCountAsBadgeText: true })` によるバッジフォールバック経路を活用できます。
