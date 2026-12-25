# Source API audit for event sources, 2026-10-25

Research only. This report covers the 11 assigned hosts and all 34 corresponding registry IDs. No production files, tests, databases, or application processes were changed. Root owns implementation and the running Electron app.

Two hosts publish confirmed game APIs that the captured Rust collectors do not use. Trend48 has a documented match API. NFLStreams publishes game records with player links. A FoxTrend player also publishes a LiveTV channel catalog, which has no game ownership data.

## Evidence and limits

Direct HTTP captures ran on 2026-10-26 UTC, starting at 01:17:48, during the evening of October 25 in America/Chicago. Each metadata file records its request time, requested URL, final URL, status, content type, and capture name. Requests used at most two concurrent workers, a 14-second request timeout, and a 5 MiB response limit. No media playlists, video segments, authenticated endpoints, feedback POSTs, presence subscriptions, or synchronization POSTs were requested.

The ignored capture directory is `.desktop-runtime/source-api-audit/events/`. `audit.mjs` performs bounded public GETs. `registry.json` freezes the assigned registry entries. `positive-payloads.json` contains selected real Trend48 and NFLStreams records, including exact team URLs. Full sanitized positive responses remain beside their `.meta.json` files. Cookies and response headers containing cookies were never collected. Signed media URLs and sensitive query values were redacted.

Independent web-tool reads covered all 11 hosts. Trend48, IOHIT, and the JSON URLs were inaccessible through that tool. Direct HTTP returned 200 for those URLs. Several web-tool page views were old, so this report uses timestamped direct captures for current schemas and redirects. No browser, inspector, or Electron attachment was used. No playback claim follows from an HTTP 200.

"No API found" means no confirmed game API in the fetched pages and inspected scripts named below. It does not establish that a host has no API elsewhere. All 68 direct capture metadata files have an existing body file. Their final status was 200, including redirects to different pages. A redirect is not a positive payload for the original event.

The main integration evidence is available in these local files:

| Evidence | Captured payload | Capture metadata |
| --- | --- | --- |
| Selected real API records | [Positive payloads](../../.desktop-runtime/source-api-audit/events/positive-payloads.json) | Request times and full response names are in the endpoint rows below. |
| Trend48 API declaration | [API description](../../.desktop-runtime/source-api-audit/events/trend48.st--_api.txt) | [Metadata](../../.desktop-runtime/source-api-audit/events/trend48.st--_api.meta.json) |
| Trend48 full catalog | [Full matches](../../.desktop-runtime/source-api-audit/events/trend48.st--_api_matches_all.txt) | [Metadata](../../.desktop-runtime/source-api-audit/events/trend48.st--_api_matches_all.meta.json) |
| Trend48 manual catalog | [Manual matches](../../.desktop-runtime/source-api-audit/events/trend48.st--_api_manual_events.txt) | [Metadata](../../.desktop-runtime/source-api-audit/events/trend48.st--_api_manual_events.meta.json) |
| Trend48 exact event | [Match record](../../.desktop-runtime/source-api-audit/events/trend48.st--_api_match_m_kansas_city_chiefs_vs_seattle_seahawks_1026.txt) | [Metadata](../../.desktop-runtime/source-api-audit/events/trend48.st--_api_match_m_kansas_city_chiefs_vs_seattle_seahawks_1026.meta.json) |
| Trend48 published player | [Event HTML](../../.desktop-runtime/source-api-audit/events/trend48.st--_event_m_kansas_city_chiefs_vs_seattle_seahawks_1026.txt) | [Metadata](../../.desktop-runtime/source-api-audit/events/trend48.st--_event_m_kansas_city_chiefs_vs_seattle_seahawks_1026.meta.json) |
| NFLStreams games and players | [Game catalog](../../.desktop-runtime/source-api-audit/events/nflstreams.org--_wp_content_uploads_arenaflex_live_games_json.txt) | [Metadata](../../.desktop-runtime/source-api-audit/events/nflstreams.org--_wp_content_uploads_arenaflex_live_games_json.meta.json) |
| NFLStreams exact team URLs | [Team map](../../.desktop-runtime/source-api-audit/events/nflstreams.org--_wp_content_uploads_arenaflex_teams_json--3f763d313739323937373032382d36653734376538656239.txt) | [Metadata](../../.desktop-runtime/source-api-audit/events/nflstreams.org--_wp_content_uploads_arenaflex_teams_json--3f763d313739323937373032382d36653734376538656239.meta.json) |
| NFLStreams published ownership | [Seattle team HTML](../../.desktop-runtime/source-api-audit/events/nflstreams.org--_teams_seattle_seahawks_live_.txt) | [Metadata](../../.desktop-runtime/source-api-audit/events/nflstreams.org--_teams_seattle_seahawks_live_.meta.json) |

The baseline is the existing dirty main checkout, not HEAD. The relevant implementation is in [the registry](../../lib/football/source-registry.json), [listing dispatch](../../native/collector/src/listing_html.rs), [JSON listing dispatch](../../native/collector/src/listing_json.rs), [published HTML collectors](../../native/collector/src/published.rs), [detail collectors](../../native/collector/src/detail_html.rs), [JSON details](../../native/collector/src/detail_json.rs), [HTTP policy](../../native/collector/src/http.rs), and [event ownership policy](../../native/collector/src/event_policy.rs). Root may change these files after this evidence freeze.

## Registry coverage and current acquisition

| Host | All corresponding registry IDs | Current acquisition in the captured checkout | Result |
| --- | --- | --- | --- |
| methstreams.st | `methstreams`, `methstreams-f1`, `methstreams-nba`, `methstreams-nhl`, `methstreams-mlb`, `methstreams-fight` | HTML `general` or `motorsports` listing parser. Fight uses `published::events`. Details use `channel_players` or `published::players`. | No public game API found. |
| crackstreams.st | `crackstreams-st`, `crackstreams-f1`, `crackstreams-nba`, `crackstreams-nhl`, `crackstreams-mlb`, `crackstreams-fight` | Same HTML paths as Methstreams. | No public game API found. |
| foxtrend.app | `foxtrend`, `foxtrend-sports` | `listing_html::foxtrend` reads `FOXTREND_SCHEDULE_BOOT` for motorsports. Sports uses `published::events`. Published Foxiy event pages carry players. | No game API found. Host and markup drift confirmed. Referenced Foxiy LiveTV JSON is separate. |
| buffstreams.ch | `buffstreams-f1`, `buffstreams` | HTML `motorsports` and `published::events`. Details use `channel_players` or `published::players`. | No public game API found. |
| methstreams.vg | `methstreams-vg-f1` | HTML `motorsports`, then `channel_players`. | No public game API found. |
| trend48.st | `trend48` | `published::events` reads embedded `EVENTS` or `events.byDate` and HTML cards. `published::players` reads published iframe and link attributes. | Confirmed missing match API integration. |
| nbabitez.com | `nbabitez` | `published::linked_cards`, then `published::players`, including hidden `linkk` inputs. | No public game API found. Obfuscated detail script leaves uncertainty. |
| sportsurgei.is | `sportsurgei`, `sportsurgei-nba`, `sportsurgei-nhl`, `sportsurgei-mlb`, `sportsurgei-f1`, `sportsurgei-motogp`, `sportsurgei-ufc`, `sportsurgei-boxing` | `published::linked_cards`, then `published::players`. | No public game API found across all eight registered listing URLs. |
| iohit.st | `iohit` | `published::events` reads `a.event-card[data-href]`. `published::players` reads `button[data-url]` and iframe addresses. | No public game API found. |
| mlbbite.org | `mlbbite-mlb`, `mlbbite-nba`, `mlbbite-nfl`, `mlbbite-fight`, `mlbbite-motor-sports` | `published::events` reads `a.gc[data-ts][href]`. Details use `published::players`. | No public game API found across all five registered listings. |
| nflstreams.org | `nflstreams` | `listing_html::nflstreams` reads `.fixture_main_container`, published team URLs, times, and ESPN IDs. `nflstreams_players` validates team-page ownership and reads six template iframe tabs. | Confirmed missing JSON game collection. Existing player links and ownership model can be retained. |

None of the assigned families had a dedicated JSON parser in the captured `listing_json::parse_json` dispatch. Embedded page JSON and JSON-LD do not establish a separate API integration.

## Trend48 has a documented match API

The [home page](https://trend48.st/) declares `var API_BASE="\/api"`, calls `fetch(API_BASE+'/matches/live',{credentials:'omit'})`, and builds an API link using that base. The linked [API description](https://trend48.st/api) returned 200 `application/json` and explicitly documents the endpoints below. These paths were discovered, not guessed.

| Endpoint | Live check | Coverage and schema |
| --- | --- | --- |
| [`/api/matches/all`](https://trend48.st/api/matches/all) | 200 JSON, 94,128 characters | 293 objects. All cached games, including upcoming games and persistent channels. |
| [`/api/matches/live`](https://trend48.st/api/matches/live) | 200 JSON, 4,234 characters | 13 objects. A current subset, unsuitable as the only inventory. |
| [`/api/manual-events`](https://trend48.st/api/manual-events) | 200 JSON, 88,871 characters | 273 curated objects. Current response uses `watch_url`, not `embed_url`, despite the endpoint description mentioning `embed_url`. |
| [`/api/match/m-kansas-city-chiefs-vs-seattle-seahawks-1026`](https://trend48.st/api/match/m-kansas-city-chiefs-vs-seattle-seahawks-1026) | 200 JSON, 354 characters | One object matching the captured list ID. |

The same API document advertises `/matches/all-today`, `/matches/popular`, `/categories`, and `/health`. They were not fetched because the full list and exact detail established the needed contract.

Match objects carry `id`, `title`, `category`, millisecond `date`, `popular`, `manual`, `sources`, and `watch_url`. Each source retains its `source` namespace and provider-local `id`. Optional stream number, HD, and language fields are documented. The document says source IDs are internal identifiers, not provider URLs. It publishes no stream-resolution endpoint.

The full response contained 50 American-football, 55 basketball, 48 hockey, 2 baseball, 5 motorsport, and 3 fight records. It also contained 124 soccer records and several other sports. Category alone does not distinguish NFL from college football, NBA from WNBA, or the different motorsport and fight leagues. Keep the existing league classification and schedule matching. Persistent channel records can have `date: 0`; do not turn them into games. All 293 captured records had one source. No multi-source positive case was present.

The selected real record is preserved in `positive-payloads.json` with these identity fields:

```json
{
	"id": "m-kansas-city-chiefs-vs-seattle-seahawks-1026",
	"title": "Kansas City Chiefs vs Seattle Seahawks",
	"category": "american-football",
	"date": 1792974000000,
	"sources": [{"source": "manual", "id": "m-kansas-city-chiefs-vs-seattle-seahawks-1026"}],
	"watch_url": "https://trend48.st/event/m-kansas-city-chiefs-vs-seattle-seahawks-1026"
}
```

The [published watch page](https://trend48.st/event/m-kansas-city-chiefs-vs-seattle-seahawks-1026) returned 200 HTML with `iframe#streamIframe` pointing to `https://trendy48.site/top/seahawks`. The API documentation permits appending `?source=<name>&stream=<n>` to `watch_url`. The [manual stream 1 watch page](https://trend48.st/event/m-kansas-city-chiefs-vs-seattle-seahawks-1026?source=manual&stream=1) returned 200 with the same iframe. This proves one pin, not arbitrary source names, stream numbers, or multi-source behavior.

A second [API-published motorsport watch page](https://trend48.st/event/circuit-of-the-americas-ted-s-notebook-us-formula-1-1792969200) returned 200 and published `https://embed.st/embed-noads/hotel/circuit-of-the-americas-ted-s-notebook-us-formula-1-1792969200/1`. This is a real nonmanual publication.

The smallest integration is JSON `/matches/all` collection with the existing HTML detail and event-page locator. Preserve the exact API event ID and each source namespace and ID. Keep the shared catalog request URL separate from the selected event URL. Validate `watch_url` against the fixed Trend48 origin and published event identity. Fetch the exact documented `/match/<id>` only if the collector needs event-specific JSON. A per-event detail request is not needed merely to rediscover data already in the full catalog.

The current ownership policy needs separate attention. Its Trend48-to-Trendy48 branch accepts `/embed/<slug>-<number>`, but the real manual positive publishes `/top/seahawks`. JSON listing alone does not make that route playable. Admit a new route only with the exact published event, player, and game ownership evidence. Do not allow arbitrary `/top/*` addresses based on this one example. Pinned watch routes add policy and identity work without adding feeds in the captured single-source snapshot, so they are not the smallest first integration.

The API document requests polling no faster than once per 60 seconds. It describes 30-second public caching and ETag support. Retain the 60-second minimum and upcoming inventory. Never use the live-only subset as the replacement catalog. Confidence is high for listing and publication contracts, and limited for playback because no application verification was authorized.

Captures use the `trend48.st--_api*` and `trend48.st--_event*` filenames. These include the full catalog, manual catalog, exact match response, unpinned HTML, pinned HTML, and nonmanual HTML.

## NFLStreams publishes games and player links

The [home page](https://nflstreams.org/) explicitly declares the following URLs:

- `window.arenaflexOverlay.feed` names [`live-games.json`](https://nflstreams.org/wp-content/uploads/arenaflex/live-games.json).
- The scoreboard configuration's `scoreboardUrl` names [`scoreboard.json`](https://nflstreams.org/wp-content/uploads/arenaflex/scoreboard.json).
- A preload and an inline `XMLHttpRequest` name [`teams.json` with its published version query](https://nflstreams.org/wp-content/uploads/arenaflex/teams.json?v=1792977028-6e747e8eb9).

The referenced [overlay script](https://nflstreams.org/wp-content/themes/arenaflex/assest/js/arenaflex-status-overlay.min.js?ver=1790547250) consumes the published feed. The [bundle](https://nflstreams.org/wp-content/themes/arenaflex/assest/js/bundle.min.js?ver=1790547250) fetches the configured scoreboard. Both scripts returned 200. The overlay also has a POST synchronization path with nonce-related configuration. It was not requested and is not needed for read-only collection. The page's PirateCat ad configuration and premium token links are unrelated to game discovery and were excluded.

| Endpoint | Live check | Coverage and schema |
| --- | --- | --- |
| `live-games.json` | 200 JSON, 12,224 characters | `{etag, generated, live_games, channels, custom_schedule}`. Twelve games, six player links each, and three separate channels. |
| `scoreboard.json` | 200 JSON, 6,078 characters | `{etag, generated, events, sport, date}`. Twelve ESPN-shaped events with IDs, dates, competitors, scores, and status. No player links. |
| Published versioned `teams.json` | 200 JSON, 5,989 characters | Array of 34 `{u,n,l,s}` records. Exact published team URL, name, logo, and sport. Includes special championship entries. No game schedule or player inventory. |

Each `live_games` record has a numeric local `id`, string `espn_id`, `home`, `away`, `kickoff_ms`, `live_start_ms`, `ended_ms`, status fields, and `links: [{name,url}]`. Preserve both provider and ESPN IDs. All 12 captured games' home names mapped to records in `teams.json`. Do not derive a URL from a display-name slug.

The captured Seattle game has local ID `2086`, ESPN ID `401873022`, and six `https://piratecat.store/smartplayer.php?hd=seattle-seahawks=ch01` through `ch06` links. These are published player entry points, not signed media URLs. `teams.json` publishes `https://nflstreams.org/teams/seattle-seahawks-live/` and `https://nflstreams.org/teams/kansas-city-chiefs-live/` exactly. The captured [Seattle team page](https://nflstreams.org/teams/seattle-seahawks-live/) names ESPN ID `401873022`, declares both team slugs, and embeds those same six player addresses in its templates.

The game feed's `generated` value was `1792919037`, or 2026-10-25 09:03:57 UTC. Its flags still described the game as `pre`, while the scoreboard showed play in progress. Both kickoff fields identify 2026-10-26 00:20 UTC: `new Date(1792974000000).toISOString()` returns `2026-10-26T00:20:00.000Z`. All 12 captured game kickoffs agree with their scoreboard dates. Keep the authoritative schedule match and the team page's selected-event ownership checks. Do not use the stale status or estimated `ended_ms` as final game state.

The smallest integration is JSON game collection plus the exact published team URL, existing event-page locator, existing template parsing, and observer ownership. Use `teams.json` as a published URL map. The JSON can also supply candidate links, but collection must keep the source game ID and selected matchup with every link. A reusable team player address alone cannot prove ownership after the team page moves to its next event. Separate `channels` from game links.

Confidence is high that the game and player API exists and duplicates the captured HTML player publication. Confidence in cache freshness is lower because the live response itself contains stale status and time data. No player was opened or verified.

Captures use `nflstreams.org--_wp_content_uploads_arenaflex_*`, the two script captures, and `nflstreams.org--_teams_seattle_seahawks_live_.txt`. `positive-payloads.json` preserves the selected game, matching team records, and scoreboard event without changing their IDs or times.

## Other assigned hosts

### Methstreams.st

All six registered listings were fetched with 200 HTML responses: [NFL](https://methstreams.st/NFL), [NBA](https://methstreams.st/NBA), [NHL](https://methstreams.st/NHL), [MLB](https://methstreams.st/MLB), [F1](https://methstreams.st/F1), and [fight](https://methstreams.st/MMA-Boxing). The [captured Chiefs game](https://methstreams.st/event/m-kansas-city-chiefs-vs-seattle-seahawks-1026) returned 200 and published three numbered Foxiy `main` player links. Its refresh call is `fetch(location.href,{cache:'no-store',credentials:'same-origin'}).then(...r.text())`. It refetches HTML. `/feedback.php` is a POST for feedback, not a discovery API, and was not called. Poster URLs under Streamed's `/api/images/` are image services, not evidence of this host exposing a match API. No public game endpoint was declared. Keep HTML acquisition. Confidence is high for the observed acquisition path and moderate for absence beyond inspected pages.

### Crackstreams.st

All six registered listings returned 200 HTML: [NFL](https://crackstreams.st/NFL), [NBA](https://crackstreams.st/NBA), [NHL](https://crackstreams.st/NHL), [MLB](https://crackstreams.st/MLB), [F1](https://crackstreams.st/F1), and [fight](https://crackstreams.st/MMA-Boxing). The [same published matchup](https://crackstreams.st/event/m-kansas-city-chiefs-vs-seattle-seahawks-1026) publishes three numbered Foxiy `main` links. Its refresh also requests the current HTML document. The shared structure does not prove a shared API or permission to substitute one host's event identity for another's. No public game endpoint was declared. Keep the existing HTML paths. Confidence is high for this observation, moderate for API absence.

### Buffstreams.ch

The [home listing](https://buffstreams.ch/) and [F1 listing](https://buffstreams.ch/F1) returned 200 HTML. The F1 snapshot had a Rally TV channel and one timed motorsport event. The [published event page](https://buffstreams.ch/event/circuit-of-the-americas-teds-notebook-us) returned 200 and published a Foxiy hotel player whose provider ID retains `circuit-of-the-americas-ted-s-notebook-us-formula-1-1792969200`. The event slug and provider player ID differ, so preserve both. Its refresh fetches `location.href` and reads text. No JSON game endpoint was declared. Keep HTML acquisition for both IDs. Confidence is moderate because the broad source's individual sport categories were not all fetched.

### Methstreams.vg

The only registered listing, [F1](https://methstreams.vg/F1), returned 200 HTML. The [published timed event](https://methstreams.vg/event/circuit-of-the-americas-teds-notebook-us) returned 200 with the same provider hotel ID observed on Buffstreams. The page refreshes its current HTML and has feedback POST code. Neither is a game API. No public game endpoint was declared. Keep `motorsports` and `channel_players`, with distinct source event identity. Confidence is high for the single registered path, moderate for API absence.

### Foxtrend.app

All captured registered category URLs returned 200 HTML after redirects. [Home](https://foxtrend.app/home) redirects to `foxtrend.fyi/`; [American Football](https://foxtrend.app/American-Football) to `/NFL`; [Basketball](https://foxtrend.app/Basketball) to `/NBA`; [Baseball](https://foxtrend.app/Baseball) to `/MLB`; [Motor Sports](https://foxtrend.app/Motor-Sports) to `/F1`; and [Fight](https://foxtrend.app/Fight) to `/UFC`. [Ice Hockey](https://foxtrend.app/Ice-Hockey) redirects to the home page. The redirected HTML uses `/game/<id>` cards rather than the old collector's embedded schedule contract. No public game API was declared. This is a host and HTML contract change, not a confirmed API migration.

The [redirected Chiefs game page](https://foxtrend.fyi/game/m-kansas-city-chiefs-vs-seattle-seahawks-1026) returned 200 and linked to its exact Foxiy event. The motorsport page's captured current entry was Rally TV. Its [Foxiy event](https://foxiy.st/event/admin-rally-tv) returned 200 and published an embed iframe. The referenced [event UI script](https://foxiy.st/event-ui.js?v=1791719165) switches already-published `data-e` iframe URLs without a JSON stream lookup.

That Foxiy page also declares `#chatBox[data-ltv-feed="/live-tv?feed=json"]`. The script reads `box.getAttribute('data-ltv-feed')` and `fetch(feed).then(...r.json())`. The exact [LiveTV JSON URL](https://foxiy.st/live-tv?feed=json) returned 200 JSON, 34,953 characters, with `channels` containing 194 `{id,name,country,category,logo,abbr}` objects. There are no player URLs or game IDs in those records. The script builds `https://rit45.st/live-tv?ch=<id>` navigation, not a matchup feed. Preserve this finding for a separately scoped channel feature. It cannot replace game acquisition. Confidence is high for redirects and the separate channel endpoint, moderate for absence of a game API.

### NBABitez.com

The [registered home page](https://nbabitez.com/) returned 200 HTML, with scheduled matchup cards and numeric event IDs. A captured [Charlotte and Washington detail](https://nbabitez.com/Charlotte-Hornets-vs-Washington-Wizards/75093) returned 200 HTML and published many hidden `input[id^=linkk]` records. Those inputs preserve provider stream IDs and player addresses. It also contains a large obfuscated script with generic `fetch` calls. Static inspection did not establish a concrete game or feed endpoint from that code. Do not call fabricated `/api` paths or treat generic fetch calls as confirmation. Keep linked-card and published-input parsing. Confidence is high for the existing static publication and lower for API absence because the obfuscated script was not executed or fully deobfuscated.

### Sportsurgei.is

All eight registered listing URLs returned 200 HTML: [NFL](https://sportsurgei.is/nfl), [NBA](https://sportsurgei.is/nba), [NHL](https://sportsurgei.is/nhl), [MLB](https://sportsurgei.is/mlb), [F1](https://sportsurgei.is/formula1), [MotoGP](https://sportsurgei.is/motogp), [UFC](https://sportsurgei.is/ufc), and [boxing](https://sportsurgei.is/boxing). They publish matchup links with numeric provider IDs. No listing declared a game JSON endpoint. The referenced [bootstrap script](https://sportsurgei.is/js/bootstrap.min.js) returned 200 but contains a short analytics loader, not a game API. The captured [Panthers matchup link](https://sportsurgei.is/Carolina-Panthers-vs-Tampa-Bay-Buccaneers/69546) redirected to the homepage, so it is not a positive detail payload. Preserve that uncertainty rather than importing the resulting homepage as game feeds. Keep HTML acquisition. Confidence is high for all listing paths and moderate for API absence and current detail coverage.

### IOHIT.st

The [registered home page](https://iohit.st/) returned 200 HTML and published 21 distinct `/event/` links in the capture, including persistent channels. A [captured Sacramento and Memphis event](https://iohit.st/event/sacramento-kings-vs-memphis-grizzlies-2601707) returned 200 HTML and published eight `button.feed-btn[data-url]` entries. The entries included its own `/embed/watch/Kings` route and Embed.st admin, golf, and hotel routes. Those are static player publications, not API responses.

The referenced [player-v2.js](https://iohit.st/js/player-v2.js?v=1790765784) returned 200 and implements `LiveSportsPlayer.loadFeed(url,type,container)`. The page passes each button's `dataset.url` and `dataset.type` directly. No JSON lookup is involved. The separate [io.js](https://iohit.st/io.js) returned 200 but is heavily obfuscated. Its generic networking code does not expose a confirmed game endpoint under static inspection. Presence code uses event ID `62137` and Laravel Echo, but viewer counts are not feed discovery. No presence channel was joined. Keep static publication and existing event ownership. Confidence is high for the captured page and lower for API absence because obfuscated code remains uncertain.

### MLBBite.org

All five registered listings returned 200 HTML: [MLB](https://mlbbite.org/MLB), [NBA](https://mlbbite.org/NBA), [NFL](https://mlbbite.org/NFL), [fight](https://mlbbite.org/Fight), and [motorsports](https://mlbbite.org/Motor-Sports). The HTML publishes `a.gc[data-ts][href]` with exact event slugs and team names. The [captured Chiefs game](https://mlbbite.org/kansas-city-chiefs-vs-seattle-seahawks) returned 200 and published its Foxiy event plus three numbered `main` players. The declared external scripts were email decoding and analytics. No game JSON endpoint was declared. Keep `published::events` and `published::players`. Confidence is high for all five listing paths and the positive detail, moderate for API absence.

## Integration handoff

Root owns native and TypeScript changes. This report author owns only this file and ignored capture files. The candidate freeze was sent before implementation began.

1. Integrate Trend48's full JSON catalog, retain source namespaces and exact watch URLs, and preserve the 60-second minimum polling interval. Keep HTML detail for published player ownership. Handle the newly observed player route as a separate evidence-backed policy change.
2. Integrate NFLStreams' game JSON and published team URL map. Retain the current team-page locator and observer ownership. Treat stale API status and conflicting kickoff metadata as input constraints, not permission to weaken matching.
3. Keep the remaining hosts on their inspected HTML paths. Record FoxTrend's redirects as a distinct acquisition change. Do not call the Foxiy channel catalog a game API.

Verification for this research consisted of real public response captures, JSON parsing, exact registry-ID enumeration, and source inspection. Production tests, typecheck, builds, application launches, and playback verification were outside this research scope and were not run.
