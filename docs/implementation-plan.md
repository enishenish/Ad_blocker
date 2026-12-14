# 実装計画（Implementation Plan）

本ドキュメントは、**Simple AdBlocker** の段階的な実装マイルストーンと検証計画をまとめたものです。

関連ドキュメント:
- [AGENTS.md](../AGENTS.md)
- [アーキテクチャ設計](./architecture.md)
- [フィルタリング方針](./filtering-policy.md)

---

## マイルストーン一覧

### Milestone 1: プロジェクト基盤・ビルドパイプライン構築
- `package.json`（`build`, `typecheck`, `test` スクリプト、および `typescript`, `vite`, `vitest`, `@types/chrome`, `@types/node` のみ `devDependencies` として定義）
- `tsconfig.json`（`strict: true`, `ES2022`, `Bundler`）
- `vitest.config.ts`（Node 環境テスト設定）
- `public/manifest.json`（Manifest V3 定義）
- `scripts/generateIcons.mjs`（Node 標準 `zlib` のみで 16 / 48 / 128px シールドアイコン PNG 生成）
- `scripts/build.mjs`（Vite 3 ターゲットビルド + DNR ルール JSON 生成・検証 + マニフェスト/アイコン出力）

### Milestone 2: 共有ロジック・内蔵フィルタルール実装
- `src/shared/types.ts`（設定、統計、メッセージ型定義）
- `src/shared/domain.ts`（`extractHostname`, `normalizeDomain`, `isHostAllowlisted`, `isSupportedPageUrl`）
- `src/shared/storage.ts`（`sync` / `local` / `session` ストレージの型安全ラッパー）
- `src/rules/networkDomains.ts`（厳選海外・日本広告ドメイン・トラッカー定義と `buildDnrRules()`）
- `src/rules/cosmeticSelectors.ts`（`GENERIC_COSMETIC_SELECTORS`, `SITE_SPECIFIC_SELECTORS`, `getCosmeticSelectorsForHost()`）

### Milestone 3: Background Service Worker・Content Script 実装
- `src/background/dnrManager.ts`（`syncDnrRules()`, `buildAllowlistDynamicRules()`）
- `src/background/index.ts`（初期化、DNR マッチ計測・フォールバック、タブ監視、バッジ更新、メッセージハンドラ）
- `src/content/index.ts`（`document_start` CSS 注入、スロットル付き `MutationObserver` 計測、`APPLY_CONTENT_STATE` 即時反映）

### Milestone 4: ポップアップ UI 実装
- `src/popup/index.html`（320px 幅の日本語 UI 構造）
- `src/popup/style.css`（モダンで視認性の高いスタイル）
- `src/popup/main.ts`（状態ロード、全体 ON/OFF、現在サイトの許可トグル、再読み込みボタン、統計・リセット、許可サイト一覧管理）

### Milestone 5: 自動テスト・手動検証
- `tests/domain.test.ts`（ドメイン抽出・正規化・ホワイトリスト判定テスト）
- `tests/rules.test.ts`（DNR ルール生成・スキーマ検証・セレクタ取得テスト）
- `tests/dnrManager.test.ts`（Chrome API モックを用いた DNR 同期テスト）

---

## 検証計画

### 自動テスト＆ビルド検証
実装完了後、以下のコマンドをすべて実行して成功を確認します。

```bash
npm run typecheck
npm test
npm run build
```

確認ポイント:
1. `npm run typecheck` で TypeScript の型エラーが 0 件であること。
2. `npm test` で Vitest の全ユニットテストがパスすること。
3. `npm run build` により `dist/` に一式が出力され、`dist/content.js` に `import ` 文が含まれないこと、かつ `dist/rules/ad_rules.json` が有効な JSON ルール配列であること。

### Chrome での手動確認チェックリスト
1. Chrome で `chrome://extensions/` を開き、右上の「デベロッパーモード」を ON にする。
2. 「パッケージ化されていない拡張機能を読み込む」をクリックし、`dist` フォルダを選択する。
3. 広告の多いニュースサイトや広告ブロックテストページ（例: `https://d3ward.github.io/toolz/adblock`）を開き、以下を確認する:
   - ネットワーク広告がブロックされ、広告枠が非表示になること
   - ツールバーアイコンのバッジおよびポップアップにブロック数（通信／非表示内訳）が表示されること
   - ポップアップから「このサイトで広告を許可」を ON にして再読み込みすると、そのサイトのみブロックが停止されること
   - 全体 ON / OFF スイッチが全タブに反映されること
