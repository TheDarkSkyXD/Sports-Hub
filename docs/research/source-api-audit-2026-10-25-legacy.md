# Legacy source API audit, October 25, 2026

No new game or feed API was confirmed for these eight hosts. Dudestream's WordPress API is already integrated. IHDStreams exposes one unused version-token endpoint, but it returns neither games nor players. No production integration is recommended from this group.

## Scope and evidence

This research covers all 65 corresponding registry IDs in the current dirty main checkout. It does not change production code, tests, branches, builds or app state. Root owns the running app. Requests ran sequentially with 15-second request limits and 3 MB response limits, without executing site JavaScript, fetching media, using cookies, attaching a browser or inspecting the Electron app. Captures span 2026-10-26T01:17:51.890Z to 2026-10-26T01:20:09.093Z.

All 53 registered category URLs on the seven non-Dudestream hosts returned 200. Dudestream was limited to one category page and its exact existing category API after both returned 403. Every Dudestream ID was mapped against the shared current Rust path. No endpoint guessing or challenge bypass is recommended. No confirmed API means no API was established by these observations; it does not mean no API exists.

The [registry](../../lib/football/source-registry.json), [native HTML dispatch](../../native/collector/src/listing_html.rs), [publication parsers](../../native/collector/src/published.rs), [detail parsers](../../native/collector/src/detail_html.rs), [HTTP acquisition](../../native/collector/src/http.rs) and [JSON dispatch](../../native/collector/src/listing_json.rs) establish existing integration. In particular, http.rs read_html_with contains the current WordPress category/posts sequence, listing_json.rs dispatches wordpress JSON to published::wordpress, and detail_html.rs routes legacy-schedule to buffstream_players and microdata/wordpress to published::players.

The [October 14 report](source-api-review-2026-10-14.md) and [existing positive API fixture](../../tests/fixtures/source-api-review.json) document the prior Dudestream integration. This audit reads the current checkout rather than treating that prior report as proof of present reachability.

Independent first-party web reads were attempted for all eight hosts. The web reader returned provider pages for WS Crackstreams, Buffstream, Markky, Crackstreams SO, StreamEastHD and IHDStreams. Ecrack was inaccessible through that service; Dudestream returned 403. Some web-reader pages were cached or stale. All live status/schema statements below use the timestamped direct captures.

Sanitized captures, request metadata, extraction scripts and positive publication records are under the ignored [.desktop-runtime/source-api-audit/legacy/](../../.desktop-runtime/source-api-audit/legacy/). [analysis.json](../../.desktop-runtime/source-api-audit/legacy/analysis.json) indexes each exact URL, status, timestamp, source filename, script declarations, JSON-LD types and representative event links. These are research captures, not committed fixtures or playback proof. Cookies and response headers were not captured. Media URL queries are redacted; Cloudflare challenge bodies are omitted.

## Current acquisition paths

- Buffstream rows and crackstreams-cfb read static category HTML, parse tables/cards, then inspect the exact published detail HTML and compatible iframe.
- legacy-schedule rows read static category cards through published::legacy, then buffstream_players validates the canonical detail, matchup and exact iframe publication.
- IHDStreams rows use published::cards for microdata, then published::players for the exact watch page and published same-origin embed variables.
- Dudestream rows use WordPress categories/posts JSON for listing. They still read published event HTML to obtain compatible player addresses.

These paths already avoid running category-page ads/scripts. Replacing one with JSON would not by itself prove lower playback/browser cost. No performance claim or video-playback claim is made.

## Host findings

### ws.crackstreams.me

All seven registered categories returned 200 HTML. The six legacy-schedule entries publish dated heading/paragraph event anchors. The CFB row uses the existing Buffstream parser. NFL cards publish paired team-specific Buffstream routes, including channel-two siblings, rather than a JSON catalog. CFB had no qualifying event-route anchors at capture time. No catalog/player API declaration appeared in these pages or their first-party scripts.

The page declares local jquery.min.js, bootstrap.min.js and under-loader-cat.js scripts. The loader creates an advertising script element and invokes advertising pop/video functions. ShareThis and Cloudflare declarations concern sharing and infrastructure. They do not establish a feed API. Keep current HTML acquisition. Confidence is high for the inspected paths and scripts, with no claim that an undisclosed API cannot exist.

Registered IDs: `crackstreams-cfb`, `crackstreams-ws-nba`, `crackstreams-ws-nfl`, `crackstreams-ws-nhl`, `crackstreams-ws-mlb`, `crackstreams-ws-ufc`, `crackstreams-ws-boxing`.

First-party script bodies inspected:

- [https://ws.crackstreams.me/under-loader-cat.js](<https://ws.crackstreams.me/under-loader-cat.js>) returned 200, 304 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-240791cb96ec.txt)
- [https://ws.crackstreams.me/jquery.min.js](<https://ws.crackstreams.me/jquery.min.js>) returned 200, 84261 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-9a9a925a9931.txt)
- [https://ws.crackstreams.me/bootstrap.min.js](<https://ws.crackstreams.me/bootstrap.min.js>) returned 200, 36921 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-ddde4d3368cc.txt)
- [https://ws.crackstreams.me/cdn-cgi/scripts/7d0fa10a/cloudflare-static/rocket-loader.min.js](<https://ws.crackstreams.me/cdn-cgi/scripts/7d0fa10a/cloudflare-static/rocket-loader.min.js>) returned 200, 12332 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-f49d9bce7d6c.txt)

Primary category evidence: [https://ws.crackstreams.me/nfl-streams-live52](<https://ws.crackstreams.me/nfl-streams-live52>), [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-f47d4778e0bd.txt).

### ms.buffstream.io

All six registered categories returned 200 HTML. NFL/NBA/NHL/MLB/CFB use the existing Buffstream table/anchor parser; the motor category uses legacy-schedule. JSON-LD contains WebSite, SiteNavigationElement and FAQPage metadata, not an event/player response. under-loader-cat.js and the detail page's under-loader.js load advertising. No provider catalog/player API declaration was found.

The published Atlanta detail page returned 200. Its canonical address uses HTTP for the same team route. Its iframe points to the published embedsports.me American-football Atlanta/San-Francisco stream-1 player. This is a player HTML address, not a JSON endpoint, and the current buffstream_players path already admits this publication shape after matchup and canonical checks. The same team route can be reused next week, so retain source, matchup and kickoff identity separately. Keep current acquisition. Confidence is high for inspected paths and scripts.

Registered IDs: `buffstream-cfb`, `buffstream-nfl`, `buffstream-nba`, `buffstream-nhl`, `buffstream-mlb`, `buffstream-motogp`.

First-party script bodies inspected:

- [https://ms.buffstream.io/under-loader-cat.js](<https://ms.buffstream.io/under-loader-cat.js>) returned 200, 256 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-520675d84868.txt)
- [https://ms.buffstream.io/under-loader.js](<https://ms.buffstream.io/under-loader.js>) returned 200, 256 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-da4eb0cb3744.txt)

Primary category evidence: [https://ms.buffstream.io/nfl-streams-live-31](<https://ms.buffstream.io/nfl-streams-live-31>), [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-c3466e45e982.txt).

Positive player-publication evidence: [https://ms.buffstream.io/nfl-streams/atlanta-falcons-live-stream](<https://ms.buffstream.io/nfl-streams/atlanta-falcons-live-stream>), [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-7a7998beabf0.txt).

### markkystreams.me

All seven registered categories returned 200 HTML. NFL publishes dated event anchors to ms.buffstream.io with team-route siblings. CFB had no qualifying event-route anchors. The only first-party scripts declared are jquery.min.js and bootstrap.min.js, both fetched successfully. Their generic library Ajax support is not a provider API declaration. No catalog/player API declaration was found in any registered category. Keep the existing legacy-schedule and Buffstream detail paths. Confidence is high for the inspected paths and scripts.

Registered IDs: `markkystreams-nba`, `markkystreams-nfl`, `markkystreams-nhl`, `markkystreams-mlb`, `markkystreams-ufc`, `markkystreams-boxing`, `markkystreams-ncaaf`.

First-party script bodies inspected:

- [https://markkystreams.me/bootstrap.min.js](<https://markkystreams.me/bootstrap.min.js>) returned 200, 36921 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-26ea439d09de.txt)
- [https://markkystreams.me/jquery.min.js](<https://markkystreams.me/jquery.min.js>) returned 200, 84261 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-ed2d3937c015.txt)

Primary category evidence: [https://markkystreams.me/nflstreams](<https://markkystreams.me/nflstreams>), [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-c17a6965b81d.txt).

### ecrackstreams.me

All seven registered categories returned 200 HTML in direct HTTP captures. The web research service could not access its NFL or root page; that service failure does not override the direct 200 evidence. NFL includes repeated Buffstream event anchors. Duplicate anchors do not establish extra unique feeds. CFB had no qualifying event-route anchors. jquery.min.js, bootstrap.min.js and under-loader-cat.js were fetched. The custom loader invokes advertising, with no catalog/player declaration. Keep the existing legacy-schedule and Buffstream detail paths. Confidence is high for inspected HTTP paths and scripts; independent web-service visibility is limited.

Registered IDs: `ecrackstreams-nba`, `ecrackstreams-nfl`, `ecrackstreams-nhl`, `ecrackstreams-mlb`, `ecrackstreams-ufc`, `ecrackstreams-boxing`, `ecrackstreams-ncaaf`.

First-party script bodies inspected:

- [https://ecrackstreams.me/under-loader-cat.js](<https://ecrackstreams.me/under-loader-cat.js>) returned 200, 256 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-bcc68a93be1f.txt)
- [https://ecrackstreams.me/jquery.min.js](<https://ecrackstreams.me/jquery.min.js>) returned 200, 84261 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-ddab751494de.txt)
- [https://ecrackstreams.me/bootstrap.min.js](<https://ecrackstreams.me/bootstrap.min.js>) returned 200, 36921 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-f409137b3618.txt)

Primary category evidence: [https://ecrackstreams.me/nflstreams](<https://ecrackstreams.me/nflstreams>), [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-1f56c6a87880.txt).

### crackstreams.so

All seven registered categories returned 200 HTML. NFL publishes dated Buffstream player-page links; CFB had no qualifying event-route anchors. JSON-LD is BreadcrumbList metadata, not a stream catalog. jquery.min.js, bootstrap.min.js and under-loader.js were fetched. The custom loader concerns advertising. No provider catalog/player API declaration was found. Keep the existing legacy-schedule and Buffstream detail paths. Confidence is high for the inspected paths and scripts.

Registered IDs: `crackstreams-so-nba`, `crackstreams-so-nfl`, `crackstreams-so-nhl`, `crackstreams-so-mlb`, `crackstreams-so-ufc`, `crackstreams-so-boxing`, `crackstreams-so-ncaaf`.

First-party script bodies inspected:

- [https://crackstreams.so/under-loader.js](<https://crackstreams.so/under-loader.js>) returned 200, 306 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-044bbcaaab45.txt)
- [https://crackstreams.so/jquery.min.js](<https://crackstreams.so/jquery.min.js>) returned 200, 84261 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-09b95d7eeea9.txt)
- [https://crackstreams.so/bootstrap.min.js](<https://crackstreams.so/bootstrap.min.js>) returned 200, 36921 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-16f0a7b2aec5.txt)

Primary category evidence: [https://crackstreams.so/nfl-streams-2](<https://crackstreams.so/nfl-streams-2>), [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-418688fa9a12.txt).

### streameasthd.app

All nine registered categories returned 200 HTML. They publish same-host sport/team player-page routes, including NFL, NBA, NHL, MLB, fights, wrestling and F1. The local css/jquery.min.js and css/bootstrap.min.js scripts were fetched; remaining declarations concern sharing, ads, chat and a clock. No provider catalog/player API declaration was found.

The registered NFL page explicitly links the Atlanta team route. Its detail page returned 200 with the same public embedsports.me Atlanta/San-Francisco stream-1 iframe as Buffstream. This confirms one shared player publication, not interchangeability of the two source catalogs. Keep source namespace, source event URL, matchup/time and exact selected player separate. The current legacy-schedule listing and buffstream_players detail code already cover this shape. Confidence is high for the inspected paths and scripts.

Registered IDs: `streameasthd-nba`, `streameasthd-nfl`, `streameasthd-nhl`, `streameasthd-mlb`, `streameasthd-ufc`, `streameasthd-boxing`, `streameasthd-ncaaf`, `streameasthd-wwe`, `streameasthd-f1`.

First-party script bodies inspected:

- [https://streameasthd.app/css/bootstrap.min.js](<https://streameasthd.app/css/bootstrap.min.js>) returned 200, 36923 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-a5868c91e32d.txt)
- [https://streameasthd.app/css/jquery.min.js](<https://streameasthd.app/css/jquery.min.js>) returned 200, 84263 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-e8f5e966aa8b.txt)

Primary category evidence: [https://streameasthd.app/nflstreams15](<https://streameasthd.app/nflstreams15>), [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-54506fece838.txt).

Positive player-publication evidence: [https://streameasthd.app/nfl-streams/atlanta-falcons-live-stream](<https://streameasthd.app/nfl-streams/atlanta-falcons-live-stream>), [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-e5ef8ef7a6ef.txt).

### dudestream1.com

All twelve registered rows use family wordpress. Current acquisition already requests a category by the registry slug, validates one matching category, then requests narrow post fields with up to three bounded pages. Listing conversion retains the post link as the event address and ignores WordPress publication time as game kickoff. Detail HTML still supplies the player. The existing API does not itself return a verified game-to-player mapping.

The NFL category HTML and exact current category API both returned 403 text/html Cloudflare challenges. Challenge bodies were reduced to their title in captures. No challenge was solved, no browser attached and no cookies used. The category failure prevented discovering a live category ID, so this audit did not guess one or request speculative post/player endpoints. Public declaration and positive payload evidence for the existing integration remain in the October 14 report and its source-api-review.json fixture. No new API was confirmed. Confidence is high that the API is already integrated, but current live API schema/feed coverage is blocked.

Registered IDs: `dudestream-nba`, `dudestream-nfl`, `dudestream-nhl`, `dudestream-mlb`, `dudestream-cfb`, `dudestream-wnba`, `dudestream-mma`, `dudestream-boxing`, `dudestream-f1`, `dudestream-nascar`, `dudestream-motogp`, `dudestream-wwe`.

Primary category evidence: [https://dudestream1.com/category/nfl/](<https://dudestream1.com/category/nfl/>), [capture](../../.desktop-runtime/source-api-audit/legacy/dudestream1.com-d1dc47558e4a.txt).

Existing category endpoint checked: [https://dudestream1.com/wp-json/wp/v2/categories?slug=nfl&_fields=id,slug,name](<https://dudestream1.com/wp-json/wp/v2/categories?slug=nfl&_fields=id,slug,name>), [capture](../../.desktop-runtime/source-api-audit/legacy/dudestream1.com-7cc384818f8c.txt). Current post request template in http.rs is /wp-json/wp/v2/posts?categories={validated_category_id}&per_page=100&page={1..3}&_fields=id,link,title,categories. It returns post identity/title/link/category, not an asserted player list.

### ihdstreams.top

All ten registered sport pages returned 200 HTML. NFL/NBA/NHL/F1 had published watch routes in this capture. CFB/WNBA/UFC/Boxing/MLB/WWE had no qualifying watch-route anchors. The current microdata card parser already reads event publications, and published::players decodes same-origin embed paths from the detail page's base64 variables after matching the event title.

The NFL page's inline script at captured line 2241 declares fetch('/events-version.php',{cache:'no-store',credentials:'same-origin'}). The response was HTTP 200 text/plain; charset=utf-8, 16 bytes, containing the token 1792977002-37130. The preceding currentGamesVersion declaration has that same token. The script compares text and reloads the HTML page only when it changes. This endpoint contains no games, provider event IDs, player addresses or feed numbers. It cannot replace either collection stage.

The exact published Pittsburgh-at-New-Orleans watch route returned 200. Captured lines 467 and 672 declare _raw and _e1 as L2VtYmVkL25mbC9jaDEucGhw, which decodes to /embed/nfl/ch1.php; _e2 is empty. EVENT_SLUG is pittsburgh-steelers-at-new-orleans-saints and the event JSON-LD startDate is 2026-10-25T13:30:00Z. These are HTML publication data already supported by the current parser, not a new feed API. The embed was not fetched and video was not tested.

The category JSON-LD contains generic and stale SportsEvent data, including an April fight inside an NFL response. VideoObject contentUrl/embedUrl point at the homepage. Neither establishes a current feed. StreamCenter badge image URLs are artwork only; no StreamCenter API was probed here. protection.js contains interaction restrictions. service-worker.js fetches static assets or forwards an existing request, with no catalog API declaration. It is registered explicitly by the inline page script.

An exploratory reversed Atlanta matchup watch URL returned 410 and was not used as positive evidence. The subsequent Pittsburgh URL came directly from the captured NFL anchor. No API candidate was inferred from that unsuccessful address.

Recommendation: retain current microdata/detail acquisition. Do not add version-token polling as an integration in this task. It would add polling without yielding feed data. Confidence is high in the token schema and checked HTML declarations; no general API-absence claim is made.

Registered IDs: `ihdstreams-nba`, `ihdstreams-nfl`, `ihdstreams-nhl`, `ihdstreams-mlb`, `ihdstreams-cfb`, `ihdstreams-wnba`, `ihdstreams-ufc`, `ihdstreams-boxing`, `ihdstreams-f1`, `ihdstreams-wwe`.

First-party script bodies inspected:

- [https://ihdstreams.top/protection.js](<https://ihdstreams.top/protection.js>) returned 200, 4211 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-18be6bfaf443.txt)
- [https://ihdstreams.top/service-worker.js](<https://ihdstreams.top/service-worker.js>) returned 200, 3674 bytes. [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-8b4218594c5b.txt)

Primary category evidence: [https://ihdstreams.top/index.php?sport=NFL](<https://ihdstreams.top/index.php?sport=NFL>), [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-bd71c282881c.txt).

Endpoint evidence: [https://ihdstreams.top/events-version.php](<https://ihdstreams.top/events-version.php>), [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-8aac8965d286.txt). Positive detail evidence: [https://ihdstreams.top/watch/pittsburgh-steelers-at-new-orleans-saints](<https://ihdstreams.top/watch/pittsburgh-steelers-at-new-orleans-saints>), [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-df9db295e2a8.txt).

## Registry coverage

Each row below maps the registered identity to the current acquisition path. HTML counts elsewhere in this report include raw link declarations, not deduplicated games or verified feeds. An empty sport archive does not imply the host has no API.

| Registry ID | Registered entry point | Current family/path | Live check |
| --- | --- | --- | --- |
| `crackstreams-cfb` | [https://ws.crackstreams.me/cfb-streams-live42](<https://ws.crackstreams.me/cfb-streams-live42>) | `buffstream` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-c16ee0373139.txt) |
| `buffstream-cfb` | [https://ms.buffstream.io/cfb-streams-live-26](<https://ms.buffstream.io/cfb-streams-live-26>) | `buffstream` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-f4472f495ec6.txt) |
| `buffstream-nfl` | [https://ms.buffstream.io/nfl-streams-live-31](<https://ms.buffstream.io/nfl-streams-live-31>) | `buffstream` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-c3466e45e982.txt) |
| `buffstream-nba` | [https://ms.buffstream.io/nba-streams-live-15](<https://ms.buffstream.io/nba-streams-live-15>) | `buffstream` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-0fc55f107e74.txt) |
| `buffstream-nhl` | [https://ms.buffstream.io/nhl-streams-live-29](<https://ms.buffstream.io/nhl-streams-live-29>) | `buffstream` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-380fc74f463d.txt) |
| `buffstream-mlb` | [https://ms.buffstream.io/mlb-streams-live-29](<https://ms.buffstream.io/mlb-streams-live-29>) | `buffstream` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-ffa4bda663da.txt) |
| `ihdstreams-nba` | [https://ihdstreams.top/index.php?sport=NBA](<https://ihdstreams.top/index.php?sport=NBA>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-371443b60d23.txt) |
| `ihdstreams-nfl` | [https://ihdstreams.top/index.php?sport=NFL](<https://ihdstreams.top/index.php?sport=NFL>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-bd71c282881c.txt) |
| `ihdstreams-nhl` | [https://ihdstreams.top/index.php?sport=NHL](<https://ihdstreams.top/index.php?sport=NHL>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-261fc2d7cd19.txt) |
| `ihdstreams-mlb` | [https://ihdstreams.top/index.php?sport=MLB](<https://ihdstreams.top/index.php?sport=MLB>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-6b63c476fddd.txt) |
| `ihdstreams-cfb` | [https://ihdstreams.top/index.php?sport=CFB](<https://ihdstreams.top/index.php?sport=CFB>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-ace67623665a.txt) |
| `ihdstreams-wnba` | [https://ihdstreams.top/index.php?sport=WNBA](<https://ihdstreams.top/index.php?sport=WNBA>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-2513aafbe495.txt) |
| `ihdstreams-ufc` | [https://ihdstreams.top/index.php?sport=UFC](<https://ihdstreams.top/index.php?sport=UFC>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-32f8c8b23859.txt) |
| `ihdstreams-boxing` | [https://ihdstreams.top/index.php?sport=Boxing](<https://ihdstreams.top/index.php?sport=Boxing>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-323b8ac76331.txt) |
| `ihdstreams-f1` | [https://ihdstreams.top/index.php?sport=F1](<https://ihdstreams.top/index.php?sport=F1>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-c2adae17d300.txt) |
| `ihdstreams-wwe` | [https://ihdstreams.top/index.php?sport=WWE](<https://ihdstreams.top/index.php?sport=WWE>) | `microdata` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ihdstreams.top-87d0902e872c.txt) |
| `dudestream-nba` | [https://dudestream1.com/category/nba/](<https://dudestream1.com/category/nba/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-nfl` | [https://dudestream1.com/category/nfl/](<https://dudestream1.com/category/nfl/>) | `wordpress` | 403 [capture](../../.desktop-runtime/source-api-audit/legacy/dudestream1.com-d1dc47558e4a.txt) |
| `dudestream-nhl` | [https://dudestream1.com/category/nhl/](<https://dudestream1.com/category/nhl/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-mlb` | [https://dudestream1.com/category/mlb/](<https://dudestream1.com/category/mlb/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-cfb` | [https://dudestream1.com/category/cfb/](<https://dudestream1.com/category/cfb/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-wnba` | [https://dudestream1.com/category/wnba/](<https://dudestream1.com/category/wnba/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-mma` | [https://dudestream1.com/category/mma/](<https://dudestream1.com/category/mma/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-boxing` | [https://dudestream1.com/category/boxing/](<https://dudestream1.com/category/boxing/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-f1` | [https://dudestream1.com/category/f1/](<https://dudestream1.com/category/f1/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-nascar` | [https://dudestream1.com/category/nascar/](<https://dudestream1.com/category/nascar/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-motogp` | [https://dudestream1.com/category/motogp/](<https://dudestream1.com/category/motogp/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `dudestream-wwe` | [https://dudestream1.com/category/wwe/](<https://dudestream1.com/category/wwe/>) | `wordpress` | Not individually fetched; shared WordPress path blocked by 403 |
| `markkystreams-nba` | [https://markkystreams.me/nbastreams](<https://markkystreams.me/nbastreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-6075b057885c.txt) |
| `markkystreams-nfl` | [https://markkystreams.me/nflstreams](<https://markkystreams.me/nflstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-c17a6965b81d.txt) |
| `markkystreams-nhl` | [https://markkystreams.me/nhlstreams](<https://markkystreams.me/nhlstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-ebdf9f00b78d.txt) |
| `markkystreams-mlb` | [https://markkystreams.me/mlbstreams](<https://markkystreams.me/mlbstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-fdb59ea620f6.txt) |
| `markkystreams-ufc` | [https://markkystreams.me/mmastreams](<https://markkystreams.me/mmastreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-eacc6db1a11d.txt) |
| `markkystreams-boxing` | [https://markkystreams.me/boxingstreams](<https://markkystreams.me/boxingstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-73e141f96760.txt) |
| `markkystreams-ncaaf` | [https://markkystreams.me/cfbstreams](<https://markkystreams.me/cfbstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/markkystreams.me-754ca9b18adb.txt) |
| `ecrackstreams-nba` | [https://ecrackstreams.me/nbastreams](<https://ecrackstreams.me/nbastreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-365bf7588025.txt) |
| `ecrackstreams-nfl` | [https://ecrackstreams.me/nflstreams](<https://ecrackstreams.me/nflstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-1f56c6a87880.txt) |
| `ecrackstreams-nhl` | [https://ecrackstreams.me/nhlstreams](<https://ecrackstreams.me/nhlstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-4b7aa65da3f3.txt) |
| `ecrackstreams-mlb` | [https://ecrackstreams.me/mlbstreams](<https://ecrackstreams.me/mlbstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-ad294cbf5cb5.txt) |
| `ecrackstreams-ufc` | [https://ecrackstreams.me/mmastreams](<https://ecrackstreams.me/mmastreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-30e245f351e6.txt) |
| `ecrackstreams-boxing` | [https://ecrackstreams.me/boxingstreams](<https://ecrackstreams.me/boxingstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-282d069c514b.txt) |
| `ecrackstreams-ncaaf` | [https://ecrackstreams.me/cfbstreams](<https://ecrackstreams.me/cfbstreams>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ecrackstreams.me-bdbf12942e6a.txt) |
| `crackstreams-so-nba` | [https://crackstreams.so/nba-regular-2](<https://crackstreams.so/nba-regular-2>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-679dbe3f583a.txt) |
| `crackstreams-so-nfl` | [https://crackstreams.so/nfl-streams-2](<https://crackstreams.so/nfl-streams-2>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-418688fa9a12.txt) |
| `crackstreams-so-nhl` | [https://crackstreams.so/nhl-streams-2](<https://crackstreams.so/nhl-streams-2>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-5bafb7eabe1f.txt) |
| `crackstreams-so-mlb` | [https://crackstreams.so/mlb-streams-2](<https://crackstreams.so/mlb-streams-2>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-3d92ebbed3c8.txt) |
| `crackstreams-so-ufc` | [https://crackstreams.so/mma-streams-2](<https://crackstreams.so/mma-streams-2>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-13d2f67ab7a3.txt) |
| `crackstreams-so-boxing` | [https://crackstreams.so/boxing-streams-2](<https://crackstreams.so/boxing-streams-2>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-de3a9bad06c1.txt) |
| `crackstreams-so-ncaaf` | [https://crackstreams.so/cfb-streams-2](<https://crackstreams.so/cfb-streams-2>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/crackstreams.so-46e21dc47d82.txt) |
| `crackstreams-ws-nba` | [https://ws.crackstreams.me/blog/category/nba/streams/2](<https://ws.crackstreams.me/blog/category/nba/streams/2>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-ca0c5be4a064.txt) |
| `crackstreams-ws-nfl` | [https://ws.crackstreams.me/nfl-streams-live52](<https://ws.crackstreams.me/nfl-streams-live52>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-f47d4778e0bd.txt) |
| `crackstreams-ws-nhl` | [https://ws.crackstreams.me/nhl-streams-live47](<https://ws.crackstreams.me/nhl-streams-live47>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-84dd407839c4.txt) |
| `crackstreams-ws-mlb` | [https://ws.crackstreams.me/mlb-streams38](<https://ws.crackstreams.me/mlb-streams38>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-570113eac04d.txt) |
| `crackstreams-ws-ufc` | [https://ws.crackstreams.me/mma-streams-live-41](<https://ws.crackstreams.me/mma-streams-live-41>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-ad9f824a796d.txt) |
| `crackstreams-ws-boxing` | [https://ws.crackstreams.me/boxing-streams-live45](<https://ws.crackstreams.me/boxing-streams-live45>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ws.crackstreams.me-0389e2909762.txt) |
| `streameasthd-nba` | [https://streameasthd.app/nbastreams14](<https://streameasthd.app/nbastreams14>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-311b1dc8a077.txt) |
| `streameasthd-nfl` | [https://streameasthd.app/nflstreams15](<https://streameasthd.app/nflstreams15>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-54506fece838.txt) |
| `streameasthd-nhl` | [https://streameasthd.app/nhlstreams16](<https://streameasthd.app/nhlstreams16>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-729ec8d082aa.txt) |
| `streameasthd-mlb` | [https://streameasthd.app/mlbstreams12](<https://streameasthd.app/mlbstreams12>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-62fc9c9f287c.txt) |
| `streameasthd-ufc` | [https://streameasthd.app/mmastreams14](<https://streameasthd.app/mmastreams14>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-55719a5a8d07.txt) |
| `streameasthd-boxing` | [https://streameasthd.app/boxingstreams12](<https://streameasthd.app/boxingstreams12>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-e3b5cc106670.txt) |
| `streameasthd-ncaaf` | [https://streameasthd.app/cfbstreams12](<https://streameasthd.app/cfbstreams12>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-81eb1f853c5e.txt) |
| `streameasthd-wwe` | [https://streameasthd.app/wwestreams12](<https://streameasthd.app/wwestreams12>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-c961a0bebcc4.txt) |
| `streameasthd-f1` | [https://streameasthd.app/f1streams7](<https://streameasthd.app/f1streams7>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/streameasthd.app-cd44ca6a607f.txt) |
| `buffstream-motogp` | [https://ms.buffstream.io/motor-streams-live-26](<https://ms.buffstream.io/motor-streams-live-26>) | `legacy-schedule` | 200 [capture](../../.desktop-runtime/source-api-audit/legacy/ms.buffstream.io-28e38ba1221f.txt) |

## Integration disposition

No code ownership or implementation is requested from this group. A future positive API integration would need a first-party declaration plus a live payload that preserves source event identity and exact stream ownership. Game-only JSON, version tokens, image APIs and generic JSON-LD do not meet that requirement. Current static publications remain the evidence for these hosts.

The audit is frozen at the timestamps above. No app verification, build, typecheck or test suite was run because this task changes only research notes and ignored capture scripts. The current app and existing dirty edits were left untouched.
