# Marketing OS Changelog

## 2026-12-14 — TikTok Pixel on basicdietksa.com

Implemented (landing-page/site, branch `landing-page-research`):
- TikTok Pixel `DCFVF3RC77UD5MKEMS40` ("Basic Diet Web - basicdietksa.com", ad account مؤسسة بيسك دايت_adv), created in TikTok Events Manager as browser-only Pixel.
- Loads only after consent, through the same banner as Meta Pixel. Consent key moved to `basicdiet_ads_tracking_consent_v2`; old "declined" is respected, old Meta-only "accepted" is asked again.
- Events: `page` on every route, `ViewContent` on /menu and /jeddah/subscription-prices, `SubmitForm` on successful lead, `Contact` on tel: clicks, `Download` on App Store / Google Play clicks. No name or phone is sent.
- Privacy page updated to name TikTok.

Verified: `tsc --noEmit`, Playwright `meta-pixel.spec.ts` (5/5) and consent tests in `navigation-regression.spec.ts` (3/3).

Not done yet: TikTok Events API (server-side) — needs an access token from Events Manager stored as a Railway variable, never in the repo.

## 2026-10-07 — v2

Completed the first external data-gathering pass for content readiness.

Added:
- public Basic Diet VOC findings,
- competitor/market profile,
- public app/store and restaurant listing signals,
- 30-item grounded daily content backlog,
- explicit baseline status,
- updated project state from "foundation building" to "daily organic content ready."

Important:
The live 30/60/90 Marketing Analytics baseline is still not stored as a repository snapshot because the production endpoint requires authenticated admin access and current credentials are intentionally not copied into repository documentation.

## 2026-10-07 — v1

Created the repository-based Basic Diet Marketing OS.

Added:
- persistent current state,
- product marketing context,
- positioning and messaging,
- offer/pricing context,
- audience/VOC framework,
- data-source map,
- analytics measurement framework,
- documentation of implemented Marketing Analytics,
- content strategy and asset catalog,
- content and winner logs,
- experiment log,
- decision log,
- current execution plan,
- Basic Diet marketing agent skill,
- repository agent bootstrap protocol.

Reason:
Marketing strategy and execution should continue across new chats/agents without depending on conversation memory.


## 2026-10-28
- Document website 15% callback offer and explicit no-plan inquiry contract.
- Track form opens/accepted completions separately from unique saved leads and paid subscriptions.
- Improve preview registration reliability, menu consistency and conversion copy; retain production boundary.

## 2026-10-28 — Website calorie display

- Add the existing unified working calories to 82 explicitly matched POS items across home, menu and details.
- Label values approximate and portion-specific, preserve true zero, and clear values for unmapped weight variants.
- Document source workbook hashes, distinct sandwich/breakfast/size joins, and 26 unavailable items/portions.
- Record that website/backend/dashboard release #174/#61/#175 is now live; application nutrition was not changed by this calorie-display work.

## 2026-10-31 — SEO remediation proposal (review-only)

- Draft server-rendered verified subscription-price comparison, Saudi copy, canonical/sitemap updates, and truthful business hours.
- Document manual Search Console/Google Business Profile steps and production approval gate in `marketing/analytics/2026-10-31-seo-implementation.md`.
- No deployment, ranking uplift, or indexing outcome claimed.
