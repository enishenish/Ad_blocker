# 実装計画（Implementation Plan）

本ドキュメントは、**Simple AdBlocker** の段階的な実装マイルストーンと検証計画をまとめたものです。

関連ドキュメント:
- [AGENTS.md](../AGENTS.md)
- [アーキテクチャ設計](./architecture.md)
- [フィルタリング方針](./filtering-policy.md)

---

## マイルストーン一覧

### Milestone 1: プロジェクト基盤・ビルドパイプライン構築（完了）
- `package.json`（`build`, `lint`, `check:design-kit`, `check:dead-code`, `typecheck`, `test`, `test:e2e`, `check` スクリプト）および `eslint.config.mjs` / `knip.json`
- `tsconfig.json`（`strict: true`, `ES2022`, `Bundler`）
- `vitest.config.ts` / `playwright.config.ts` / `.github/workflows/ci.yml`
- `public/manifest.json`（Manifest V3 定義）
- `scripts/generateIcons.mjs`（Node 標準 `zlib` のみで 16 / 48 / 128px シールドアイコン PNG 生成）
- `scripts/build.mjs`（Vite ビルド + バージョン同期 + DNR ルール JSON 生成・検証 + アイコン出力）

### Milestone 2: 共有ロジック・内蔵フィルタルール実装（完了）
- `src/shared/types.ts`（設定、統計、遮断ログ、方向別メッセージ型定義）
- `src/shared/domain.ts`（`extractHostname`, `normalizeDomain`, `isValidDomain`, `isHostAllowlisted`, `isSupportedPageUrl`, `sanitizeBlockedUrl`）
- `src/shared/storage.ts`（`sync` / `local` / `session` ストレージの型安全ラッパー）
- `src/rules/networkDomains.ts`（厳選海外・日本広告ドメイン・トラッカー定義、`buildDnrRules()`, `validateDnrRules()`, ルールメタデータ参照）
- `src/rules/cosmeticSelectors.ts`（`GENERIC_COSMETIC_SELECTORS`, `SITE_SPECIFIC_SELECTORS`, `getCosmeticSelectorsForHost()`）

### Milestone 3: Background Service Worker・Content Script 実装（完了）
- `src/background/dnrManager.ts`（`syncDnrRules()`, `buildAllowlistDynamicRules()`）
- `src/background/controller.ts`（DI 対応コントローラ、認可・入力検証・タブ単位直列化キュー・遮断ログ保持・`getMatchedRules` フォールバック）
- `src/background/index.ts`（Chrome イベント購読アダプタ）
- `src/content/index.ts`（`document_start` CSS 注入、250ms デバウンス `MutationObserver` 計測、セレクタ別内訳報告、`APPLY_CONTENT_STATE` 即時反映）

### Milestone 4: ポップアップ UI 実装（完了）
- `src/popup/index.html`（320px 幅の日本語 UI 構造）
- `src/popup/style.css`（モダンで視認性の高いスタイル）
- `src/popup/main.tsx` / `PopupApp.tsx` / `usePopupState.ts`（状態ロード、全体 ON/OFF、現在サイトの許可トグル、再読み込みボタン、統計・リセット、許可サイト一覧管理）

### Milestone 5: 自動テスト・CI 基盤整備（完了）
- `tests/domain.test.ts` / `tests/rules.test.ts` / `tests/dnrManager.test.ts` / `tests/background.test.ts`
- `tests/content.test.ts` / `tests/popup.test.tsx` / `tests/buildOutput.test.ts` / `tests/helpers/`
- `tests/e2e/extension.spec.ts`（Playwright 実 Chromium E2E テスト）

### Milestone 6: 遮断ログ可視化 & ドキュメント整備（完了）
- `src/rules/networkDomains.ts`: ルール ID → カテゴリ・ラベルのメタデータ参照関数追加
- `src/popup/`: 「遮断された項目」コンパクトプレビューと「詳細ログを開く」ボタン追加
- `src/logs/`: 別タブの遮断ログ詳細ページ（通信ブロックログ・非表示セレクタ内訳・カテゴリフィルタ・検索・タブ切替）追加
- `tests/logs.test.tsx` および各レイヤーのテスト・E2E 検証追加
- `README.md` / `AGENTS.md` / `docs/*.md` の表現・ディレクトリ構成を実装済み状態に統一

### Milestone 7: `design-kit` / React 19 UI 刷新・品質ゲート・並行性強化（完了）
- UI 層（`src/popup/`・`src/logs/`）を React 19 + `design-kit`（ダーク標準・ライト切替）へ刷新し、`src/ui/` 共通層および `usePopupState.ts` / `useTabLogs.ts` フックへ整理
- ESLint（複雑度・セキュリティ）・`design-kit-check src`・`knip` 未使用コード検査を `npm run check` へ統合
- `storage.onChanged` 自己通知重複排除（DNR / broadcast / fallback badge 分離・ドメイン妥当性検証・JSON キー化）、`APPLY_CONTENT_STATE` の `targetHostname` 宛先検証、起動直後の `generation=0` ログ回収（`minTimeStamp` 省略）および `handleGetContentState` 別ホスト遷移時の統計リセットを実装

---

## 検証計画

### 自動テスト＆ビルド検証
変更後は以下のコマンドを実行して成功を確認します。

```bash
npm run check
npm run test:e2e
```

確認ポイント:
1. `npm run check`（`lint`・`check:design-kit`・`typecheck`・`check:dead-code`・`build`・`test`）がすべてエラー 0 件で成功すること。
2. `dist/content.js` に `import ` 文が含まれないこと、`dist/rules/ad_rules.json` が有効な JSON ルール配列であること、および `dist/logs/index.html` が出力されること。
3. `npm run test:e2e` で実 Chromium 拡張 E2E（通信遮断・広告枠非表示・ポップアップ連動・遮断ログ詳細表示/フィルタ）がパスすること。

### Chrome での手動確認チェックリスト
1. Chrome で `chrome://extensions/` を開き、右上の「デベロッパーモード」を ON にする。
2. 「パッケージ化されていない拡張機能を読み込む」をクリックし、`dist` フォルダを選択する。
3. 広告の多いニュースサイトや広告ブロックテストページ（例: `https://d3ward.github.io/toolz/adblock`）を開き、以下を確認する:
   - ネットワーク広告がブロックされ、広告枠が非表示になること
   - ツールバーアイコンのバッジおよびポップアップにブロック数（通信／非表示内訳）が表示されること
   - ポップアップから「このサイトで広告を許可」を ON にして再読み込みすると、そのサイトのみブロックが停止されること
   - 全体 ON / OFF スイッチが全タブに反映されること
