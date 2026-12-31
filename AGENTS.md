# AGENTS.md

このドキュメントは、**Simple AdBlocker**（Chrome Manifest V3 広告ブロッカー拡張機能）を開発・保守するエージェントおよび開発者向けの共通ルールと設計不変条件（Invariants）を定義します。

## プロジェクト概要

- **名称**: Simple AdBlocker
- **目的**: Chrome Manifest V3 準拠の軽量・実用的な広告ブロッカー拡張機能
- **技術スタック**: TypeScript（`strict: true`）+ React 19 + `design-kit`（UI のみ）+ ESLint + Vite + Vitest + happy-dom + Playwright
- **ランタイム依存**: UI 層のみ `react` / `react-dom` / `design-kit`（`background.js`・`content.js` は外部ランタイム依存ゼロを維持）
- **対象 UI / ドキュメント言語**: 日本語

## ディレクトリ構成

```text
adblocker/
├── .github/workflows/ci.yml      # GitHub Actions CI
├── AGENTS.md                     # 本ファイル（開発規約・不変条件）
├── README.md                     # プロジェクト概要・ビルド・導入手順
├── docs/
│   ├── architecture.md           # システム構成・MV3権限・メッセージング・ストレージ設計
│   ├── filtering-policy.md       # 広告・トラッカールール・コスメティックフィルタ方針
│   ├── implementation-plan.md    # マイルストーン別の実装計画と検証チェックリスト
│   └── technical-overview.md     # 技術全体像の詳細解説
├── eslint.config.mjs             # ESLint Flat Config（セキュリティルール含む）
├── knip.json                     # 未使用コード検出（knip）設定
├── package.json
├── playwright.config.ts          # Playwright E2E テスト設定
├── tsconfig.json
├── vitest.config.ts
├── .gitignore
├── public/
│   └── manifest.json             # Chrome Manifest V3 定義
├── scripts/
│   ├── build.mjs                 # Vite 4ターゲットビルド + DNRルール生成 + アイコン生成
│   └── generateIcons.mjs         # Node標準zlibによるPNGアイコン生成 (16/48/128px)
├── src/
│   ├── shared/                   # 型定義・ドメイン判定・URL無害化・chrome.storageラッパー
│   ├── rules/                    # DNRネットワークルール定義・メタデータ・コスメティックセレクタ
│   ├── background/               # Service Worker アダプタ・controller.ts・DNR同期・統計/バッジ管理
│   ├── content/                  # document_start CSS注入・MutationObserver計測・セレクタ別詳細報告
│   ├── popup/                    # 320px幅のポップアップUI（React 19 + design-kit）
│   ├── logs/                     # 遮断ログ詳細ページ（別タブ拡張内部ページ、React 19 + design-kit）
│   └── ui/                       # UI 共通層（UI 専用: 盾アイコン・テーマフック・メッセージ送信・共通 CSS）
└── tests/                        # Vitest テスト + Playwright E2E (tests/e2e/)
```

## 設計上の不変条件（絶対に違反しないこと）

1. **Content Script の単一 IIFE バンドル**
   - Chrome MV3 の `content_scripts` は ES Module の `import` 文を直接実行できない。
   - `dist/content.js` は必ず単一 IIFE バンドル（`import` 文ゼロ）としてビルドすること。
2. **Background Service Worker の自己完結 ESM バンドル**
   - `dist/background.js` は `codeSplitting: false` を指定した単一 ESM バンドルとしてビルドすること。
3. **メッセージ送信元の認可（Sender Authorization）**
   - `chrome.runtime.onMessage` では `sender.id === chrome.runtime.id` を必ず検証し、設定変更・ログ取得・統計リセット等の管理系メッセージは拡張内部ページ（`sender.url` が `chrome-extension://<id>/` で始まる送信元のみ）に限定すること。
   - コンテンツスクリプト系メッセージ（`GET_CONTENT_STATE` / `REPORT_COSMETIC_COUNT`）は最上位 HTTP(S) フレーム・非シークレット・タブ URL 整合を検証すること。
4. **DNR ルールの単一ソース管理**
   - ネットワークブロックルールは `src/rules/networkDomains.ts` で TypeScript として管理し、ビルド時に重複排除・スキーマ検証を行って `dist/rules/ad_rules.json` を自動生成する。
   - `dist/` 配下の生成物は直接編集しない。
5. **低誤検知（Low False-Positive）ポリシー**
   - ネットワークブロックルールは原則 `domainType: "thirdParty"` を指定し、`main_frame` を除外して通常のページ遷移やファーストパーティ機能を壊さない。
   - コスメティックセレクタは `[class*="ad"]` のような広すぎる汎用指定を避け、広告枠固有の安全なセレクタのみを採用する。
6. **Chrome Storage の用途分離（クォータ・ライフサイクル対策）**
   - `chrome.storage.sync`: ユーザー設定（`enabled`, `allowlist`）
   - `chrome.storage.local`: 累計ブロック数（`totalBlockedCount`、書き込みはスロットル制御）
   - `chrome.storage.session`: タブごとの統計・遮断ログ（`TabStats`）および DNR 同期失敗状態（`dnrSyncState`）— Service Worker スリープ復帰後も維持
7. **サイト別許可（ホワイトリスト）の DNR 動的ルール制約**
   - 許可ルールの `action.type` は `"allowAllRequests"`、`priority` は `1000`、`condition.requestDomains` は対象ドメイン配列とする。
   - Chrome MV3 の仕様上、`allowAllRequests` に指定できる `resourceTypes` は `["main_frame", "sub_frame"]` のみであるため、それ以外のタイプを含めないこと。
8. **ブロック数・バッジ表示のフォールバック**
   - 非パッケージ読み込み環境では `declarativeNetRequestFeedback`（`onRuleMatchedDebug` / `getMatchedRules`）でタブごとの正確な通信ブロック数と遮断ログを計測する。
   - 当該 API が利用できない環境では、`chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: true })` へフォールバックする設計を維持する。

## コーディング & テスト規約

- **TypeScript 厳格モード**: `strict: true` を維持し、`any` の使用を避ける。
- **純粋関数の分離**: ドメイン正規化、ホワイトリスト判定、DNR ルール生成、許可ルール構築、コスメティックセレクタ解決は Chrome API に依存しない純粋関数として切り出し、Node 環境の Vitest で単体テストできるようにする。
- **品質メトリクス計測**: ESLint（`src/**/*.{ts,tsx}`）で `complexity`（15）・`max-depth`（4）を計測し、プロジェクト横断の未使用コードは `npm run check:dead-code`（`knip.json`、`npm run check` に統合済み）で検証する。`src/background/controller.ts` のような密結合な状態・キュー・認可管理は、AI/人間の可読性維持のため過度なファイル細分化を避け、同一ファイル内の小関数整理を優先する。
- **既存コメント・設計意図の保持**: 無関係なコメントやドキュメントを削除・改変しない。

## UI Design System (`design-kit`)

- UI（`src/popup/`・`src/logs/`・`src/ui/`）は `design-kit`（`Button`, `Panel`, `Field`, `Select`, `ControlFrame`, `Status`, `Bracket`, `Checkbox`, `Radio`, `Switch`, `Slider`, `Progress`）と `design-kit/styles.css` を使用する。
- UI 実装・CSS 編集の前に `nobu-design-kit` スキルを確認すること。
- 生の HEX 色、`border-radius`、独自ボタン、ネイティブの checkbox/radio/range/progress を書かないこと。
- UI 変更後は必ず `npm run check:design-kit`（または `npx --no-install design-kit-check src`）を実行し、違反 0 件を確認すること。
- `background.js` および `content.js` には React や `design-kit` を混入させないこと。

## 標準コマンドと完了条件

実装・変更を行った際は、以下がすべて成功することを完了条件とする。

1. `npm run check` — `lint`（ESLint セキュリティルール含む）・`check:design-kit`（`design-kit-check src`）・`typecheck`・`check:dead-code`（`knip`）・`build`・`test`（ユニット / DOM / 誤検知回帰 / ビルド成果物検証）が一括で成功すること
2. `npm run test:e2e` — Playwright による実 Chromium 拡張 E2E テストがパスすること（`dist/content.js` に `import ` 文が含まれないこと、かつ `dist/rules/ad_rules.json` が有効な JSON ルール配列であることも自動検証済み）

## ドキュメント索引

- [README.md](./README.md) — プロジェクト概要・導入・使い方
- [docs/architecture.md](./docs/architecture.md) — アーキテクチャ・権限・ビルド・メッセージング設計
- [docs/filtering-policy.md](./docs/filtering-policy.md) — フィルタリング方針・対象ネットワーク・ルール検証基準
- [docs/implementation-plan.md](./docs/implementation-plan.md) — マイルストーン別実装計画・検証手順
- [docs/technical-overview.md](./docs/technical-overview.md) — 技術全体像（アーキテクチャ・ビルド・DNR/コスメティック・セキュリティ・4層テスト詳細解説）
