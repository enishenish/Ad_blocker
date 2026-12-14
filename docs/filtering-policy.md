# フィルタリング方針（Filtering Policy）

本ドキュメントでは、**Simple AdBlocker** におけるネットワークブロックルールおよびコスメティック（DOM 非表示）ルールの設計方針、対象広告ネットワーク、誤検知防止ルール、および検証基準を定めます。

関連規約: [AGENTS.md](../AGENTS.md)

---

## 1. ネットワークブロックルール（DNR）方針

ネットワークルールは `src/rules/networkDomains.ts` に TypeScript として定義し、ビルド時に `dist/rules/ad_rules.json` へ変換・検証します。

### 対象カテゴリ

1. **海外主要広告ネットワーク**
   - Google Ads / DoubleClick / Google Syndication / Google AdServices
   - Amazon AdSystem
   - AppNexus (`adnxs.com`) / Rubicon Project / PubMatic / OpenX
   - Criteo / Taboola / Outbrain / MGID / Teads / Media.net 等
2. **日本主要広告ネットワーク・ネイティブ広告**
   - Yahoo! Ads（`yads.c.yimg.jp` などの広告配信専用ホスト）
   - MicroAd / Geniee / Fluct (`adingo`) / i-mobile / nend
   - Logly / PopIn / AdStir / Zucks / GMO SSP / FourM・AdGeneration / 忍者AdMax / X-lift / Fam
   - A8 / ValueCommerce などの純粋な広告計測・配信サブドメイン
3. **主要トラッカー・計測タグ**
   - Google Analytics / ScorecardResearch / Quantserve / Demdex / BlueKai / AdRoll
   - SNS 広告コンバージョンタグ（Twitter / Bing / TikTok / LinkedIn / Pinterest / Snapchat 等の広告専用ホスト）

### 低誤検知（Low False-Positive）原則

通常の Web 閲覧・ログイン・決済・CDN アセット読み込みを壊さないため、以下を徹底します。

- **`domainType: "thirdParty"` の原則適用**: サードパーティリクエストとして読み込まれる場合のみブロックし、ファーストパーティの機能を阻害しない。
- **`main_frame` の除外**: ユーザーが明示的に開いたページ遷移そのもの（`main_frame`）をブロック対象にしない。
- **広すぎる親ドメインの禁止**: `yimg.jp`（Yahoo! 画像・CDN 全体）や `connect.facebook.net` などの汎用インフラドメイン全体はブロックせず、広告配信に限定されたホスト／URL パターンのみを指定する。

---

## 2. コスメティックフィルタ（広告枠非表示）方針

`src/rules/cosmeticSelectors.ts` にて、汎用セレクタ（`GENERIC_COSMETIC_SELECTORS`）とサイト固有セレクタ（`SITE_SPECIFIC_SELECTORS`）を管理します。

### 汎用セレクタの例
- Google AdSense: `ins.adsbygoogle`
- Google Publisher Tag (GPT): `div[id^="div-gpt-ad"]`, `div[id^="google_ads_iframe_"]`
- 主要ウィジェット / 国内広告枠: Taboola / Outbrain / Logly / PopIn / nend / Yahoo! Ads (`yads`) 等の明確な広告コンテナ・iframe セレクタ

### サイト固有セレクタの例
- YouTube 広告スロット: `ytd-ad-slot-renderer`, `#player-ads`, `.ytp-ad-overlay-container` 等

### 避けるべきアンチパターン
- `[class*="ad"]` や `[id*="ad"]` のような広すぎる部分一致セレクタは、記事本文（例: `header`, `loading`, `card`, `bread` 等の意図しない一致）を誤って非表示にするため**使用しない**。

---

## 3. ルール品質・自動検証基準

ビルドスクリプトおよび Vitest テスト（`tests/rules.test.ts`）で以下を自動検証します。

1. **ID の一意性と正整数チェック**: すべての DNR ルールが `1` 以上の重複しない整数 `id` を持つこと。
2. **ドメイン・URL パターンの重複排除**: 同一ルールが重複登録されないこと。
3. **有効な `resourceTypes` 指定**: Chrome MV3 の仕様に適合するリソース種別のみを含むこと。
4. **必須プロパティの妥当性**: `action.type`、`priority`、`condition.urlFilter`（または `requestDomains`）が欠落していないこと。
5. **セレクタ解決関数の検証**: `getCosmeticSelectorsForHost(hostname)` が汎用セレクタと該当サイト固有セレクタを正しく結合して返すこと。
