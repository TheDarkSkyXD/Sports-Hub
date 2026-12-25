# Source API audit for catalog hosts

Research date is October 25, 2026 in America/Chicago. Live captures ran October 26, 2026, approximately 01:18 to 01:24 UTC. This report covers all ten assigned hosts and their registry IDs. It describes the current dirty checkout, not a clean release or a commit.

## Findings and integration priorities

| Host | All registry IDs | Current acquisition | Result |
| --- | --- | --- | --- |
| `isportsurge.ws` | `sportsurge` | Native HTTP category HTML and event HTML | No usable API confirmed. Listings are server-rendered. Detail contains an opaque script. |
| `v2.sportsurge.net` | `sportsurge-v2` | Browser catalog HTML | HTTP blocked by Cloudflare. No endpoint declaration or positive API payload obtained. |
| `v2.streameast.ga` | `streameast` | Browser catalog HTML | HTTP blocked by Cloudflare. Independent web fetch redirects to SSO. No API confirmed. |
| `livetv.sx` | `livetv` | Native HTTP listing HTML, identity-bearing event HTML, player anchors | Unused public feed-refresh API confirmed. Returns HTML, not JSON. |
| `vipbox.fm` | `vipbox-cfb`, `vipbox-nfl`, `vipbox-nba`, `vipbox-nhl` | Native listing HTML and event detail HTML | Unused public feed JSON API confirmed for NFL, basketball, and hockey. Empty CFB page publishes no API configuration. |
| `www.vipboxtv.sk` | `vipboxtv-cfb` | Native listing and detail HTML, pinned to `.sk` | Redirects to `.st`. Its NFL page publishes a positive feed JSON API, but the registered CFB page has no API configuration. |
| `strikeout.im` | `strikeout-nfl`, `strikeout-cfb`, `strikeout-nba`, `strikeout-nhl`, `strikeout-mlb` | Native listing HTML and event detail HTML | Unused public feed JSON APIs confirmed across all five registered categories. |
| `mlbbox.me` | `mlbbox-mlb` | Native listing HTML and detail HTML, published `embedsports.me` iframe | Unused public feed JSON API confirmed. New same-host player paths need an explicit ownership rule. |
| `crichd.pk` | `crichd` | Native HTTP HTML, including declared mobile redirect | No usable API confirmed. Markup contains events and Watch links. An opaque script prevents an exhaustive absence claim. |
| `sportsbite.org` | `sportsbite` | Native `/matches` JSON, retained catalog event selection, JSON feed parsing | Existing API integration. Frontend also declares `/api/forestgump/matches`, which returned additional events in paired live captures. `/channels` is a separate channel catalog. |

The smallest new feed integrations are VIPBox and Strikeout. Their API output expands into player page routes already understood by the current ownership rules. They still require transport support for a public per-page header. MLBBox needs the same transport support plus a narrowly validated new player route. LiveTV needs form POST support. SportsBite's frontend catalog route is an additional endpoint candidate, but more returned rows do not establish playable feeds.

## Method and evidence boundaries

I read `AGENTS.md`, `docs/code-style/code-style.md`, the research skill, and SuperDev's portable runtime contract. No production files, tests, app processes, databases, builds, or PRs changed. No Electron, browser, or inspector attachment occurred.

Public HTTP requests used no login, cookies, or user session. The capture helper used at most two concurrent requests, an 18-second request timeout, and a 4 MB response limit. Follow-up probes used 15- or 18-second timeouts. No media manifests or video segments were requested. Player checks fetched HTML only. The capture code does not execute downloaded JavaScript.

Independent web research opened all ten first-party homepages and relevant category pages. It also searched first-party Sportsurge, StreamEast, iSportsurge, and LiveTV pages for API declarations. Search found no additional usable API declaration. Web content may be cached. Terminal captures establish the live statuses and payloads below. Differences between those observations are recorded rather than reconciled by assumption.

Ignored evidence lives in `.desktop-runtime/source-api-audit/catalogs/`. Each ordinary capture has `.meta.json` with status, time, final URL, and script references, plus `.body.txt`. Schedule probes also save sanitized `.page.txt` evidence. Runtime fetch tokens, CSRF values, security hashes, and sensitive URL query values are redacted. No header value belongs in a fixture or implementation.

The rerunnable local evidence checks are `probe.mjs`, `schedules.mjs`, and `contract.mjs`. The last one verifies the three positive URL expansions, captured HTML ownership, and unrelated-ID negatives. These are research checks, not production tests.

## Current Rust collection paths

The authoritative IDs and URLs are in [the registry](../../lib/football/source-registry.json). [Native registry loading](../../native/collector/src/registry.rs) consumes that file.

- [HTTP collection](../../native/collector/src/http.rs) combines the six registered iSportsurge category HTML pages. It directly requests SportsBite `/matches` and retains that catalog for event selection.
- [Browser catalogs](../../native/collector/src/browser.rs) define Sportsurge v2 and StreamEast origins and parse their category and detail HTML.
- [HTML listings](../../native/collector/src/listing_html.rs) parse LiveTV, generic VIPBox-family rows, iSportsurge, and CricHD. They do not consume the schedule JSON endpoints discovered here.
- [HTML details](../../native/collector/src/detail_html.rs) validate event metadata, read published `[data-uri]` links for the VIPBox family, read MLBBox's published embed iframe, and read LiveTV player anchors.
- [JSON listings](../../native/collector/src/listing_json.rs) and [JSON details](../../native/collector/src/detail_json.rs) already preserve SportsBite `event_key`, `kickoffMs`, team metadata, and `streams[].id` through event selection and feed identity.
- [Player ownership](../../native/collector/src/event_policy.rs) validates explicit event-to-player routes. A new API request must not bypass those checks.

The current `PageReader.request_wire` accepts only URL, optional body, Accept, and cancellation. Its Reqwest implementation sends GET without a body or POST with `Content-Type: application/json` when a body exists. It has neither a custom-header parameter nor a form-body option. The schedule API's required header and LiveTV's form request are therefore not current transport capabilities.

## Shared schedule API contract

The first-party pages publish an inline `const siteConfig = {...}` declaration. The relevant values are `scheduleData`, `fetck_token`, `loaded_page`, and `tzOffSet`. `fetck_token` is the provider's exact misspelled key. The request header is `fetch-token`.

The referenced bundles declare this request. This excerpt omits unrelated presentation code.

```javascript
fetch('/schedule/' + siteConfig.scheduleData + '/', {
	method: 'POST',
	headers: {
		'Content-Type': 'application/json',
		'fetch-token': siteConfig.fetck_token,
	},
});
```

The bundle sources are [VIPBox's schedule bundle](https://vipbox.fm/schedule.bun.min.js?v=0.21), [Strikeout's schedule bundle](https://strikeout.im/schedule.thin.bun.min.js?v=0.21), [MLBBox's main bundle](https://cdn.mlbbox.me/cat/scripts/main.min.js?v=0.1.2), and [VIPBoxTV's site bundle](https://cdn.vipboxtv.st/scripts/site.en.min.js?v=0.1.2). Their corresponding category pages explicitly reference them.

Useful responses have `links`, `slugs`, `linkAppends`, `linkUri`, and `linkUriRpcs`, plus presentation templates. `links` maps provider event ID strings to arrays of `{lang, langIcon, player, playerIcon, linkCat, hd, name}`. These are player-choice rows. They do not supply event kickoff times or team metadata. Counts include channels and alternate commentary entries as well as games.

The scripts use the HTML row's provider ID, read `slugs[id]` and `linkAppends[id]`, and assign each feed its one-based array ordinal. They substitute `[linkNo, slug, append]` for `linkUriRpcs`, normally `['|LINK_NO|', '|PARAM|', '|PARAM2|']`. This is a declared player route template, not a guessed endpoint. Do not process the returned ad object or inject its HTML templates.

### Header test and transport recommendation

A cookieless VIPBox POST with a freshly published `siteConfig.fetck_token` returned HTTP 200 and 4,822 bytes containing 24 links. One POST to the same endpoint without `fetch-token`, without cookies, and without a body returned HTTP 200 with exactly `{}`. The negative capture is `vipbox-nfl-no-token.body.txt` and its metadata file.

The token is available in anonymous first-party HTML. The positive capture required no login, account credential, or session cookie. The no-token response proves header-gated payload availability. It does not prove that the provider uses account authentication, nor establish the token's expiry or IP-binding rules. Do not decode, persist, log, or hard-code it. Acquire it from the same fresh page and keep it in memory for the bounded request.

Implement a narrowly scoped request-header capability if root chooses this integration. An ordinary URL/body/Accept request cannot produce the observed positive result. Reject `{}`, missing required maps, missing event IDs, mismatched slugs or categories, invalid ordinals, and unexpected route templates. Keep API unavailability separate from an empty, explicitly published category.

### Positive expansions and negative ownership evidence

All three cases passed `node .desktop-runtime/source-api-audit/catalogs/contract.mjs`. The checks read actual captures and fail if required markup disappears. `integration-contract.json` and the three `*.public-contract.json` files contain sanitized declarations and the exact values below.

| Provider | Listing identity and event page | API expansion for link 1 | Captured HTML check |
| --- | --- | --- | --- |
| VIPBox | `data-bs-target="#2192773157"`, `aria-controls="2192773157"`, `/onair/nfl/seattle-seahawks-vs-kansas-city-chiefs` | `/live/|PARAM2|/|PARAM|-|LINK_NO|` with `nfl`, `seattle-seahawks-vs-kansas-city-chiefs`, `1` produces [this player page](https://vipbox.fm/live/nfl/seattle-seahawks-vs-kansas-city-chiefs-1) | HTTP 200. Exact player `og:url`. Heading names the matchup and Video 1. `event_start_ts=1792974000`, equal to listing `2026-10-26T00:20` at offset zero. |
| Strikeout | `data-bs-target="#2192773157"`, `aria-controls="2192773157"`, `/nfl/stream-seattle-seahawks-vs-kansas-city-chiefs-live` | `/|PARAM2|/|LINK_NO|/|PARAM|-stream` produces [this player page](https://strikeout.im/nfl/1/seattle-seahawks-vs-kansas-city-chiefs-stream) | HTTP 200. Exact player `og:url`. Heading names the matchup and Stream 1. Same kickoff as the listing. |
| MLBBox | `<details data-target-id="40813272">`, `/mlb/tampa-bay-rays-vs-milwaukee-brewers-stream` | `/|PARAM|-live/|PARAM2|/stream-|LINK_NO|` with `tampa-bay-rays-vs-milwaukee-brewers`, `mlb`, `1` produces [this player page](https://mlbbox.me/tampa-bay-rays-vs-milwaukee-brewers-live/mlb/stream-1) | HTTP 200. Exact player `og:url`. Heading names the matchup and Link 1. `event_start_ts=1793059200`, equal to listing `2026-10-27T00:00+00:00`. |

The event detail HTML for each listed event also returned 200. The captured root event URL and matchup remain separate from the selected player URL.

For VIPBox and Strikeout, unrelated provider ID `450215437` is `nfl-network`. Substituting that ID generates the NFL Network player, not the Seahawks game. For MLBBox, unrelated ID `3068683384` is `mlb-network`. The evidence checks reject those joins before admitting a player. They make no request to a fabricated API ID.

MLBBox supplies a stronger negative. IDs `40813272` and `2607256418` share the same matchup slug and event URL, but their listing times are October 27 and October 28 respectively. The fetched player declares October 27. It must not be attached to the October 28 publication. Preserve provider event ID, listing kickoff, selected ordinal, and validated player metadata. Neither slug nor player URL alone distinguishes these events.

Numeric IDs are provider-scoped. Similar IDs across these sibling sites do not authorize cross-source ownership. Preserve alternate-commentary titles such as the separate Peyton and Eli publication rather than merging them into the ordinary game row.

## Host evidence

### isportsurge.ws

Registry ID is `sportsurge`. Its registry entry starts at `/index6`; the native HTTP path requests the registered NFL, CFB, NBA, NHL, MLB, and F1 category pages and joins their body markup. Event acquisition reads HTML. The generic detail parser accepts compatible published player links. NASCAR detail also requires its published race identity and kickoff.

The [registered homepage](https://isportsurge.ws/index6) returned 301 to `/index9`, then 200 with 34,692 bytes. Independent web research instead saw a cached redirect to `/index7`. The [NFL category](https://isportsurge.ws/nfl/livestreams3) returned 200 with 13,671 bytes. It contains published event anchors and only local text-filter, copyright-year, and analytics scripts.

The published [Seattle Seahawks versus Kansas City Chiefs detail](https://isportsurge.ws/watch/nfl/seattle-seahawks-kansas-city-chiefs/449105344) returned 200 with 656,447 bytes. The [published NASCAR detail](https://isportsurge.ws/event/nascar-cup-series/nascar-cup-series-2026-yellawood-500-live-streaming-links) returned 200 with 654,265 bytes. The ordinary detail has a short `changeStream(streamId)` DOM-selection handler and a roughly 637 KB opaque inline script. No clear catalog or feed API declaration was recovered from the inspected source. The opaque script was not executed.

Confidence is high that the current listings are directly available as HTML. Confidence is limited on API absence because of the opaque detail script. Recommend retaining the HTML path. There is no confirmed new endpoint to implement from this audit. Captures use the `isportsurge-*` prefix.

### v2.sportsurge.net

Registry ID is `sportsurge-v2`, a browser catalog. Its registered category URLs cover CFB, NFL, basketball, hockey, baseball, F1, WNBA, MotoGP, and NASCAR. Current Rust category and detail parsers consume browser HTML, not an API.

Both the [homepage](https://v2.sportsurge.net/) and [registered NFL category](https://v2.sportsurge.net/watch-nfl-streams/) returned HTTP 403 Cloudflare challenge documents, 5,610 and 5,685 bytes respectively. Neither response exposes the provider application's scripts. Independent web research can read a cached `/live-sports/` page and published category links, but that does not reveal an exact API declaration or a live API payload.

Result is blocked uncertainty. No endpoint was guessed or probed. Recommend keeping the existing browser catalog until a declared API can be observed under root's browser ownership. Captures use `sportsurge-v2-*`.

### v2.streameast.ga

Registry ID is `streameast`, a browser catalog. Current Rust code consumes published category cards, event metadata, and server publications from HTML.

Both the [homepage](https://v2.streameast.ga/) and [NFL category](https://v2.streameast.ga/nfl-streams/) returned HTTP 403 Cloudflare challenge documents, 5,587 and 5,623 bytes respectively. Independent web research reported a redirect to the first-party SSO handoff for this host and path and could not read the destination. No login or SSO flow was attempted.

Result is blocked uncertainty. No API declaration or positive payload was obtained. Recommend retaining the existing browser collector. Do not treat an ESPN scoreboard or an SSO handoff as StreamEast's feed API. Captures use `streameast-*`.

### livetv.sx

Registry ID is `livetv`, currently registered for NFL and CFB. The native listing parser reads [American-football category HTML](https://livetv.sx/enx/allupcomingsports/27/). Detail parsing validates canonical event ID, structured `BroadcastEvent` and `SportsEvent` metadata, teams, and kickoff before accepting player anchors.

The category returned HTTP 200 with 116,803 bytes. Its [referenced site script](https://cdn.livetv907.me/js/int.js?61) declares read-only POST `/ajax/livereload.php` with `lng` and `my`, plus score popovers. Those are HTML refreshes rather than a JSON game API. Account preference, voting, comment, and betting operations in the same script were excluded and not called.

The category explicitly publishes [event 572367416](https://livetv.sx/enx/eventinfo/572367416_seattle_seahawks_kansas_city_chiefs/). It redirects to a localized slug while preserving numeric identity. Its returned detail declares `renewlinks2(eid,lng,clearint)`, which performs `$.post('/ajax/renewlinks.php', {eid:eid,lng:lng})` and replaces `#links_block` with the returned HTML. The page's refresh control supplies `572367416` and `en`.

A cookieless form POST to [the declared refresh endpoint](https://livetv.sx/ajax/renewlinks.php), body `eid=572367416&lng=en`, returned 200 `text/html; charset=utf-8` and 19,801 bytes. It publishes 20 webplayer anchors. Two fit the current NFL iframe route shape:

```text
/webplayer.php?t=ifr&c=3080345&lang=en&eid=572367416&lid=3080345&ci=142&si=27
/webplayer.php?t=ifr&c=3080344&lang=en&eid=572367416&lid=3080344&ci=142&si=27
```

Other anchors include `webplayer2.php` and non-iframe player types. They are not admitted by the current ownership policy. A second positive control for published hockey event `527591010` returned seven anchors in 9,106 bytes, but its sport identity is outside this registry entry's current football scope.

Confidence is high that this is a public, unused feed-refresh API. Recommend using it only after the original detail proves event identity. Join returned links through exact `eid`, channel and link identity, and existing sport rules. Reject wrong-event fragments. Keep detail HTML for identity because the fragment is not a complete event document. Add bounded form POST support if root chooses it. Do not label all 20 returned links playable. Captures are `livetv-nfl-detail`, `livetv-nfl-renewlinks`, and the hockey control.

### vipbox.fm

Registry IDs are `vipbox-cfb`, `vipbox-nfl`, `vipbox-nba`, and `vipbox-nhl`. Current collection parses server-rendered categories and per-event HTML, then accepts compatible `[data-uri]` player links. No native code requests the discovered category schedule endpoint.

The [NFL listing](https://vipbox.fm/nfl-schedule) publishes `scheduleData="bmZsfA=="` and the required header value. [Basketball](https://vipbox.fm/basketball-schedule) and [hockey](https://vipbox.fm/hockey-schedule) publish their own values. Each references the [schedule bundle](https://vipbox.fm/schedule.bun.min.js?v=0.21).

| Registry ID | Declared POST path | Live status | Provider IDs | Feed rows |
| --- | --- | --- | --- | --- |
| `vipbox-nfl` | `/schedule/bmZsfA==/` | 200, valid JSON served as text/html | 8 | 24 |
| `vipbox-nba` | `/schedule/YmFza2V0YmFsbHw=/` | 200, valid JSON served as text/html | 16 | 56 |
| `vipbox-nhl` | `/schedule/aG9ja2V5fA==/` | 200, valid JSON served as text/html | 17 | 58 |
| `vipbox-cfb` | None published in the captured [CFB page](https://vipbox.fm/ncaaf-schedule) | Page 200, no scheduleData or token | Not measured | Not measured |

Confidence is high for the first three categories. The captured CFB page supplies no request parameters, so no CFB endpoint was invented. A future populated CFB page may publish one, but that is unverified here.

Recommend one feed-map fetch per category, joined to HTML provider IDs and the exact published event URL. NFL's positive contract and unrelated-ID negative are above. NBA and NHL share the declared protocol, but this audit did not fetch every expanded player. Captures are `vipbox-*-links.*` and `vipbox-nfl-script-0.*`.

### www.vipboxtv.sk

Registry ID is `vipboxtv-cfb`. Its [registered CFB URL](https://www.vipboxtv.sk/ncaaf-stream) returned 301 to `https://www.vipboxtv.st/ncaaf-stream`, then 200 with 12,039 bytes. The current native HTTP redirect rules allow the CricHD mobile host transition but do not allow this `.sk` to `.st` transition. The current player ownership rule is also pinned to `.sk` CFB paths.

The redirected page references [the site bundle](https://cdn.vipboxtv.st/scripts/site.en.min.js?v=0.1.2), whose `loadData()` explicitly requests `/schedule/` plus the page's `scheduleData`, with the same fetch-token header. The captured CFB page has no `scheduleData` or token.

The homepage publishes the [NFL category](https://www.vipboxtv.st/nfl-stream). That page supplies `bmZsfA==`; its declared `/schedule/bmZsfA==/` returned 200 with 11 provider IDs and 31 feed rows. Its template is the same protocol with a site-specific route shape. This is strong evidence for an API on the redirected service, but not a live positive CFB payload or an authorization to add NFL to this registered source.

Confidence is high on the domain redirect and protocol. CFB API coverage is unconfirmed. Recommend resolving the explicitly observed domain migration separately, then using only parameters published by the registered CFB page when populated. Do not infer a `.sk` API, hard-code NFL parameters for CFB, or widen source leagues. Captures are `vipboxtv-*`.

### strikeout.im

Registry IDs are `strikeout-nfl`, `strikeout-cfb`, `strikeout-nba`, `strikeout-nhl`, and `strikeout-mlb`. Current collection uses category and event HTML and explicit same-host player rules.

The [NFL listing](https://strikeout.im/nfl) references [the thin schedule bundle](https://strikeout.im/schedule.thin.bun.min.js?v=0.21). That bundle declares the same API request and link expansion contract as VIPBox. Each category below publishes its own request value.

| Registry ID and primary page | Declared POST path | Live status | Provider IDs | Feed rows |
| --- | --- | --- | --- | --- |
| [`strikeout-nfl`](https://strikeout.im/nfl) | `/schedule/bmZsfA==/` | 200, valid JSON served as text/html | 11 | 31 |
| [`strikeout-cfb`](https://strikeout.im/ncaaf) | `/schedule/bmNhYWZ8/` | 200, valid JSON served as text/html | 2 | 2 |
| [`strikeout-nba`](https://strikeout.im/nba) | `/schedule/bmJhfA==/` | 200, valid JSON served as text/html | 20 | 89 |
| [`strikeout-nhl`](https://strikeout.im/nhl) | `/schedule/bmhsfA==/` | 200, valid JSON served as text/html | 15 | 45 |
| [`strikeout-mlb`](https://strikeout.im/mlb) | `/schedule/bWxifA==/` | 200, valid JSON served as text/html | 4 | 16 |

The CFB payload's IDs are `834036755` for `delaware-vs-wku` and `1186026629` for `sam-houston-vs-missouri-state`. They are published matchups, not merely channels. The player HTML for these two rows was not fetched.

Confidence is high on declared requests and positive feed maps. NFL's exact expansion, player HTML, and unrelated-ID rejection passed the evidence checks above. Recommend retaining existing HTML event and time collection and replacing repeated per-event feed enumeration with a category map where ownership matches. Preserve the alternate Peyton and Eli event ID and title. Captures are `strikeout-*-links.*` and `strikeout-nfl-script-0.*`.

### mlbbox.me

Registry ID is `mlbbox-mlb`. The [registered listing](https://mlbbox.me/mlb-streams) returned 200 with 39,143 bytes and references [the main bundle](https://cdn.mlbbox.me/cat/scripts/main.min.js?v=0.1.2). Its `#fetchSchedule()` declares the public POST request, and `#buildLinkUri()` performs the exact substitutions described above.

The declared `/schedule/bWxifA==/` returned 200, valid JSON served as text/html, with four provider IDs and 16 feed rows. This includes MLB Network, pregame, and two dated publications of the same matchup. The HTML row's provider ID is on `<details data-target-id="...">`, rather than the older sibling sites' `data-bs-target` anchor.

Current Rust detail parsing reads the published `embedsports.me` iframe from a textarea. It admits that explicitly associated embed, with route constraints. The newly observed same-host route `/<slug>-live/mlb/stream-<ordinal>` is not part of that existing ownership rule. A new feed-map integration cannot safely return it merely because the URL exists.

Confidence is high on the API and one player expansion. Recommend adding the API map only with a precise same-host player rule, exact slug and category join, positive ordinal bounds, and a player kickoff check against the selected publication. The duplicate-date negative above is a required case. Keep the existing embed acquisition available if the API does not publish a useful map. Captures are `mlbbox-mlb-links.*`, `mlbbox-game-detail.*`, and `mlbbox-api-server-1.*`.

### crichd.pk

Registry ID is `crichd`. The [registered homepage](https://crichd.pk/) returned 301 to [the declared mobile hostname](https://m.crichd.pk/), then 200 with 56,401 bytes. Rust already allows this exact redirect. The current listing parser consumes `/event/<slug>` anchors, timestamps, and teams from HTML. Detail parsing validates the countdown kickoff and matchup and admits explicitly published Watch anchors.

The published [PGA and LPGA event page](https://crichd.pk/event/pga-lpga-golf) returned 200 with 16,660 bytes. The inspected homepage and detail reference the site's [lazy image script](https://m.crichd.pk/assets/js/lazyload.js), [countdown script](https://m.crichd.pk/assets/js/counter.js), [share script](https://m.crichd.pk/assets/js/share.js), and [jquery.js](https://m.crichd.pk/assets/js/jquery.js). The first three are small local UI helpers with no fetch call or API declaration. The file called jquery.js is approximately 641 KB of opaque code, not evidence that all of its behavior is a standard jQuery library. It was fetched but not executed or assumed harmless.

No clear event or feed API declaration was recovered. Confidence is high that HTML exposes the current schedule path, but limited on API absence because of the opaque script. Recommend retaining existing HTML collection. No confirmed new endpoint is ready to implement. Captures are `crichd-*`.

### sportsbite.org

Registry ID is `sportsbite`, already a native JSON catalog using [the public matches endpoint](https://sportsbite.org/matches). The current Rust schema is `{scraped_at,days:[{date,events:[...]}]}` with `event_key`, `title`, `start`, `kickoffMs`, `category`, optional teams, and `streams:[{id,manifest_url,format}]`. Event selection comes from the retained source catalog, not a guessed per-event HTTP API. Detail ownership retains both `event_key` and `streams[].id`.

The [homepage](https://sportsbite.org/) references [the active frontend bundle](https://sportsbite.org/sb/index-CRM6ef3Q-r15.js). That bundle declares `km=origin+'/channels'`, `_m=origin+'/matches'`, and a request-normalization function that rewrites `/matches` to `/api/forestgump/matches` and `/channels` to `/api/forestgump/channels`. It also declares external PPV, Streamed, and Watchfooty sources. Their existence does not make them new registry integrations in this host's scope.

The paired captures at 01:23:59 UTC returned the following responses without cookies or custom request headers.

| Endpoint | HTTP and type | Payload timestamp | Events | Published stream rows |
| --- | --- | --- | --- | --- |
| `/matches` | 200 application/json, 50,816 bytes | `2026-10-26T01:23:05.571Z` | 12 | 78 |
| `/api/forestgump/matches` | 200 application/json, 73,918 bytes | `2026-10-26T01:20:18.151Z` | 17 | 127 |

The proxy response contains the same 12 event keys plus `fg-barcelona-vs-real-madrid`, `fg-arizona-cardinals-vs-denver-broncos`, `fg-las-vegas-raiders-vs-los-angeles-rams`, `fg-detroit-lions-vs-green-bay-packers`, and `fg-utah-jazz-vs-los-angeles-lakers`. Both responses declare `schedule_source="streamed.pk"`. Both timestamps fit the current 30-minute freshness limit. The proxy is older in this pair, so this observation does not support a claim that it always refreshes sooner. It establishes a real coverage difference at the captured time.

This is a confirmed, currently unused first-party catalog route. Recommend considering the frontend's declared route for the existing source, with the current schema, freshness checks, event-key namespace, and cached event selection preserved. Do not create a second SportsBite source or merge on display titles. Validate relevant events with the actual parser before changing the route.

More stream rows are not more working feeds. The payload includes `/tlive-embed/` entries. Current ownership accepts specific `/lol-embed/` and `/rs-embed/` relationships, not every published path. This audit did not widen or test playback support. Preserve those limits when assessing the proxy candidate.

The separately declared [channels endpoint](https://sportsbite.org/channels) returned 200 application/json and 577,186 bytes. Its object has `total`, `online`, `offline`, `sources`, `source`, and `channels`. Channel entries have channel ID and name, category, country, status, format, and manifest or iframe fields. It is a channel catalog without event kickoff or matchup ownership. Do not attach its channels to games or add this large catalog to every game collection cycle.

Confidence is high on existing integration, exact frontend declarations, and positive response schemas. Evidence files are `sportsbite-matches*`, `sportsbite-proxy-*`, `sportsbite-channels.*`, and `sportsbite-home-script-0.*`.

## Verification and handoff

Every assigned host appears in the inventory and has a current acquisition path, first-party evidence, and an explicit result. The API request and URL contracts above came from actual pages and scripts. The positive captures preserve real provider IDs and stream ordinals. No production implementation or app verification occurred in this research scope.

Root received early recommendations for the schedule APIs, the missing-header behavior, the MLBBox identity collision, LiveTV's form refresh, and SportsBite's alternate catalog. Root owns all production decisions and verification. The next implementation should add only the bounded transport capability and provider-specific join it actually needs, then prove it with these captures and unrelated-event negatives.
