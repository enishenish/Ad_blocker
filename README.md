# Simple AdBlocker

Chrome Manifest V3 準拠の軽量・実用的な広告ブロッカー拡張機能です。  
TypeScript + Vite + Vitest を用いて構築し、UI 層（ポップアップ / 遮断ログ詳細ページ）に React 19 と `design-kit`（ダーク／ライト切替対応）、Service Worker / Content Script は外部依存ゼロの純粋な TypeScript で構成しています。

## 主な機能

- **ネットワーク広告・トラッカーブロック（DNR）**: Chrome の `declarativeNetRequest` を用い、海外主要広告ネットワーク・日本の主要広告配信ドメイン・主要トラッカーを厳選内蔵ルールで高速にブロックします。
- **ページ内広告枠の非表示（コスメティックフィルタ）**: `document_start` タイミングで広告コンテナを CSS 非表示にし、動的挿入要素も監視・カウントします。
- **ポップアップ UI（日本語）**:
  - 全体の ON / OFF 切り替え
  - 現在表示中サイトの許可（ホワイトリスト）ON / OFF 切り替え＆登録済み許可サイト一覧の管理
  - このページでのブロック数（通信ブロック / 広告枠非表示の内訳）・主な遮断項目のプレビュー、および累計ブロック数の表示・リセット
  - 設定変更時の再読み込み案内
- **遮断ログ詳細ページ（別タブ）**: ポップアップの「詳細ログを開く」から、タブごとの通信ブロックログ（時刻・カテゴリ・リソース種別・ルール/ドメイン・ホストのみに無害化したURL）と非表示にした広告枠セレクタ一覧を確認できます。カテゴリ絞り込み・キーワード検索・対象タブ切り替えに対応しています。
- **ツールバーバッジ表示**: 現在のタブでブロックした広告数（または停止中 `OFF` / `許可` / ルール適用失敗 `!`）をリアルタイム表示します。

## 技術スタック

- **プラットフォーム**: Chrome Extension Manifest V3
- **UI**: React 19, `design-kit`（ダークテーマ標準・ライトテーマ切替対応）
- **言語 / ビルド / Lint**: TypeScript (`strict: true`), Vite, ESLint (`eslint.config.mjs`), `design-kit-check`, `knip`
- **テスト**: Vitest, happy-dom, Playwright（実 Chromium E2E）
- **ランタイム依存**: UI 層のみ（`react`, `react-dom`, `design-kit`）。`background.js` / `content.js` は外部依存ゼロ

## ディレクトリ構成

```text
adblocker/
├── .github/workflows/ci.yml      # GitHub Actions CI
├── AGENTS.md                     # エージェント・開発者向け規約と不変条件
├── README.md                     # 本ファイル
├── docs/
│   ├── architecture.md           # システム構成・ビルド・メッセージング・ストレージ設計
│   ├── filtering-policy.md       # 広告・トラッカールールおよび誤検知防止方針
│   ├── implementation-plan.md    # マイルストーン別の実装計画と検証手順
│   └── technical-overview.md     # 技術全体像の詳細解説
├── eslint.config.mjs             # ESLint Flat Config（セキュリティルール含む）
├── knip.json                     # 未使用コード検出（knip）設定
├── playwright.config.ts          # Playwright E2E テスト設定
├── public/manifest.json          # Chrome Manifest V3 マニフェスト
├── scripts/                      # ビルドスクリプト・PNGアイコン生成スクリプト
├── src/
│   ├── shared/                   # 共通型・ドメイン判定・URL無害化・Chrome Storage ラッパー
│   ├── rules/                    # DNR ネットワークルール定義・メタデータ・コスメティックセレクタ
│   ├── background/               # Service Worker アダプタ・コントローラ・DNR 同期・バッジ/統計管理
│   ├── content/                  # CSS 注入・MutationObserver 計測・セレクタ別詳細報告
│   ├── popup/                    # ポップアップ UI（320px 幅）
│   ├── logs/                     # 遮断ログ詳細ページ（別タブ拡張ページ）
│   └── ui/                       # UI 共通層（UI 専用: 盾アイコン・テーマフック・メッセージ送信・共通 CSS）
└── tests/                        # Vitest ユニット / DOM / 回帰 / 成果物テスト & Playwright E2E (tests/e2e/)
```

## ビルドと Chrome への読み込み手順

```bash
# 1. 依存パッケージのインストール
npm install

# 2. Lint・design-kit チェック・型チェック・未使用コード検査・ビルド・ユニット/DOM/成果物テストを一括実行
npm run check

# 3. 実 Chromium での E2E テスト（初回のみ npx playwright install chromium が必要）
npm run test:e2e
```

ビルドが成功すると `dist/` ディレクトリに拡張機能一式が出力されます。

1. Chrome で `chrome://extensions/` を開く
2. 右上の「デベロッパーモード」を ON にする
3. 「パッケージ化されていない拡張機能を読み込む」をクリックし、`dist` フォルダを選択する

## ドキュメント

- [AGENTS.md](./AGENTS.md) — 設計上の不変条件・コーディング規約・完了条件
- [docs/technical-overview.md](./docs/technical-overview.md) — 技術全体像（アーキテクチャ・ビルド・DNR/コスメティック・セキュリティ・4層テスト詳細解説）
- [docs/architecture.md](./docs/architecture.md) — アーキテクチャ詳細設計
- [docs/filtering-policy.md](./docs/filtering-policy.md) — フィルタリング方針とルール定義基準
- [docs/implementation-plan.md](./docs/implementation-plan.md) — 実装計画と検証チェックリスト
