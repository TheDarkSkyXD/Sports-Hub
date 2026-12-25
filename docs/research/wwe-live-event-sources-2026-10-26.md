# WWE live event sources

Checked October 26, 2026, Chicago time. Direct HTTP captures began October 27 at 02:07 UTC.

## Recommendation

Prioritize [Strikeout WWE](https://strikeout.im/wwe), then [VIPBox WWE](https://vipbox.fm/wwe-schedule). Both publish current Raw listings and returned schedule JSON with player rows. These are category additions within an existing provider family, not new providers. Their shared event IDs do not establish independent feeds.

For a truly new wrestling-specific candidate, investigate [WatchWrestling.re's October 26 Raw page](https://watchwrestling.re/wwe-raw-10-26-26-26th-october-2026/) first. Direct HTTP confirmed labeled live-stream links and a working, page-advertised JSON post endpoint. That verifies publication only. All playback remains untested.

No inspected source establishes coverage of every WWE live event, particularly house shows. No implementation, app launch, browser automation, or PR was performed.

## Existing sources and missing categories

The working [source registry](../../lib/football/source-registry.json) has 15 entries whose `leagues` include `wwe`. Neither Strikeout nor VIPBox has a WWE entry. Saved HTML, scripts, and JSON responses support the findings below. The evidence is in [summary.json](../../.desktop-runtime/wwe-source-research-20261026/summary.json), [details.json](../../.desktop-runtime/wwe-source-research-20261026/details.json), [category-expansions.json](../../.desktop-runtime/wwe-source-research-20261026/category-expansions.json), and [schedule-apis.json](../../.desktop-runtime/wwe-source-research-20261026/schedule-apis.json).

| Source | Direct observation | Limit |
| --- | --- | --- |
| [Strikeout WWE](https://strikeout.im/wwe) | HTTP 200. Raw, NXT, SmackDown, generic PPV, and WWE Network rows. | The web search tool returned older content elsewhere in this audit. Use the direct capture for current listings. |
| [VIPBox WWE](https://vipbox.fm/wwe-schedule) | HTTP 200. Current Raw, generic PPV, and WWE Network rows. | A generic PPV row does not identify a dated premium event. |
| [PPV](https://api.ppv.st/api/streams), [Streamed](https://streamed.st/api/matches/all), and [Sportsupa](https://streamed.pk/api/matches/all) | HTTP 200 JSON. NXT and SmackDown present, Raw absent in these captures. | Streamed and Sportsupa responses are byte-identical. Do not count them as proven independent supply. Absence describes this snapshot only. |
| [LiveSportPro](https://api.kultsport.com/api/matches/all) | HTTP 200 JSON. Raw row present with `sources: []`. | The Raw row supplies no source URL. |
| [iHDStreams WWE](https://ihdstreams.top/index.php?sport=WWE) | Category HTTP 200 advertises Raw. [Raw detail](https://ihdstreams.top/watch/wwe-monday-night-raw) returned 403. | Listing accessible, detail unavailable in this check. |
| [StreamEastHD Raw](https://streameasthd.app/wwe-streams/monday-night-raw-live-stream) | HTTP 200. Publishes `https://embedsports.me/boxing/monday-night-raw-stream-1` as an iframe. | Heading still says Season 2024. The catalog's 7 p.m. ET Raw time disagrees with WWE's 8 p.m. ET preview. Neither the embed nor its media was tested. |

Strikeout and VIPBox homepages link their WWE categories. Their published scripts declare `POST /schedule/<scheduleData>/` with a `fetch-token` header populated from anonymous page configuration. Direct requests returned HTTP 200 JSON from [Strikeout's published schedule route](https://strikeout.im/schedule/d3dlfA==/) and [VIPBox's published schedule route](https://vipbox.fm/schedule/d3dlfA==/). These links identify POST endpoints, not ordinary GET pages.

Each response contains two Raw player rows under `links["1123845075"]`, with `slugs` and link templates. Shared event IDs across the family leave feed independence unproven. No authentication bypass or token values are included here. See the captured [Strikeout script](../../.desktop-runtime/wwe-source-research-20261026/strikeout-script.txt) and [VIPBox script](../../.desktop-runtime/wwe-source-research-20261026/vipbox-script.txt).

## New wrestling-specific candidates

These domains are absent from the inspected registry. All listed event pages returned HTTP 200 through direct Node HTTP reads unless stated otherwise. No player was opened. Public page access does not establish geographic availability, account requirements, or media rights.

| Candidate | Observable publication and collection approach | Assessment |
| --- | --- | --- |
| [WatchWrestling.re Raw](https://watchwrestling.re/wwe-raw-10-26-26-26th-october-2026/) | Raw dated October 26, countdown, three labeled live-stream groups, and replay language. Homepage also lists October 23 SmackDown and October 20 NXT. HTML advertises [post JSON 56862](https://watchwrestling.re/wp-json/wp/v2/posts/56862), which returned HTTP 200 with title, link, dates, and rendered content. | Best new candidate for a follow-up. Static HTML and observed JSON both expose event content. No documented event API or verified live media. |
| [WrestlingNetworks Raw](https://wrestlingnetworks.com/watch-wwe-raw-10-26-26/) | Countdown, backup live-stream group, and other labeled stream groups. Homepage lists NXT and SmackDown and has a PPV category. HTML advertises [post JSON 86963](https://wrestlingnetworks.com/wp-json/wp/v2/posts/86963), but that endpoint returned 403. | HTML candidate. Body incorrectly says `10/26/25` beside October 2026. Dates need official reconciliation. JSON access is unavailable in this check. |
| [WrestlingLive Raw](https://wrestlinglive.in/watch-wwe-raw-10-26-2026-live-26-october-2026-online-full-show/) | Current Raw page publishes labeled HD, SD, and LQ stream links. Direct homepage HTML also lists October 23 SmackDown and October 20 NXT. No API was identified. | HTML candidate. Its [own homepage](https://wrestlinglive.in/) says it links third-party videos and does not guarantee availability. The web tool's older homepage snapshot lagged the direct response. |
| [WatchWrestling.boo Raw](https://watchwrestling.boo/wwe-raw-10-26-26-october-26-2026/) | Replay wording, a Videoplays server label, and an iframe. Page-advertised [post JSON 2472](https://watchwrestling.boo/wp-json/wp/v2/posts/2472) returned 200. | Replay candidate. A dated Raw post and iframe do not establish live coverage. The web tool could not open this detail URL, but direct HTTP succeeded. |
| [WatchWrestling.ae Raw](https://watchwrestling.ae/wwe-raw-10-26-26-26th-october-2026/) | Current dated preview and full-show claims. Advertised [post JSON 54756](https://watchwrestling.ae/wp-json/wp/v2/posts/54756) returned 200. | Lower priority. No actionable stream anchors or iframe appeared in the checked rendered post content. Visible publication date is October 27. A site time typo also disagrees with WWE. |
| [WatchWrestlingUp](https://watchwrestlingup.org/) | Direct HTTP 522, connection timed out. Web fetch also timed out. | Unavailable in this check. Current listings and redirect destination unverified. |

Similar names and layouts do not establish common ownership or independent feeds. Login and geographic limits on these third-party players remain unverified. Their public article pages were readable without signing in, except for the failures described above.

A second direct check confirmed WatchWrestling.re's Raw page and post JSON. Its rendered post contains 12 stream buttons across three labeled live-stream groups. The buttons store encoded targets in `data-src` and have no ordinary `href`. Reading the post JSON alone does not resolve those targets or verify media. See the [saved post response](../../.desktop-runtime/wwe-source-research-20261026/watchwrestling-re-post.txt) and [additional HTTP checks](../../.desktop-runtime/wwe-source-research-20261026/new-candidate-parent-check.json).

## Official schedule and broadcast distinctions

WWE's [October 26 Raw preview](https://www.wwe.com/shows/raw/2026-10-26) confirms Monday, October 26, 2026, at 8 p.m. Eastern on Netflix. Calculated equivalents are 7 p.m. Chicago, 5 p.m. Pacific, and October 27 at 00:00 UTC. The inspection occurred after the advertised start. A preview is not proof that a broadcast was still live at inspection time.

| Event class | Official coverage evidence | Collection implication |
| --- | --- | --- |
| Raw | The dated WWE preview names Netflix. Netflix's [viewing guide](https://www.netflix.com/tudum/articles/how-to-watch-wwe-on-netflix) requires account login and includes available live programming in the subscription. | Use dated previews for broadcast times. Netflix access depends on territory and supported playback. |
| SmackDown | WWE's [where-to-watch page](https://www.wwe.com/wwenetwork) names USA Network in the U.S., Fridays at 8 p.m. Eastern. | This finding is search-index evidence. Direct HTTP returned a short JavaScript cookie document, not the coverage text. |
| Weekly NXT | WWE's [April 2026 CW announcement](https://www.wwe.com/article/the-cw-network-acquires-exclusive-broadcast-rights-to-wwe-nxt-premium-live-events) confirms Tuesday programming on The CW. | Check the dated show and local station schedule. The announcement uses ET/PT, so do not assume simultaneous regional airing. |
| Main-roster premium live events | WWE's [ESPN agreement](https://corporate.wwe.com/about/news/2025/08-06-2025) names WrestleMania, Royal Rumble, SummerSlam, Survivor Series, and Money in the Bank. The indexed current where-to-watch page specifies ESPN Unlimited. | Keep separate from Raw and NXT PLEs. Account entitlement and exact event availability were not tested. |
| NXT premium live events | The April 2026 CW announcement places NXT PLEs on The CW beginning with The Great American Bash. Direct HTTP confirmed the announcement. | Do not apply older Peacock coverage or the main-roster ESPN destination to NXT by default. |
| House shows and tours | WWE's [events catalog](https://www.wwe.com/events) includes tour listings. The [October 29 Youngstown event](https://www.wwe.com/event/road-to-survivor-series-wargames-1) provides a 7:30 p.m. venue time and tickets. | No event-specific broadcast destination was observed. Generic site-wide streaming banners do not establish that this show is televised. |
| Saturday Night's Main Event | WWE's indexed where-to-watch page names Peacock. | Treat this special separately from the main-roster PLE destination. Direct page-body verification remains missing. |

Netflix's viewing guide distinguishes U.S. Raw rights from broader WWE availability in selected international markets. Its visible article date is July 2025, so its country list is not an exhaustive October 2026 check. Neither the guide nor an aggregator's WWE Network row establishes access to all WWE events.

WWE's events catalog returned server-rendered event links and venue details through HTTP, with a location-specific redirect. No public schedule API was established here. The general [upcoming-events article](https://www.wwe.com/article/wwe-upcoming-events) had older October 12 through 17 listings in the search index. Dated show pages provide stronger evidence for October 26.

## Next checks

1. Evaluate the existing VIPBox family against the captured WWE category and schedule responses, starting with Strikeout's broader weekly coverage.
2. If more supply is needed, inspect WatchWrestling.re's published Raw links in a separately authorized playback session. Check NXT, SmackDown, and a named PLE before claiming broad coverage.
3. Keep source publication, playable media, and independent feeds as separate findings. Recheck event dates against WWE and preserve replay versus live classification.

The Prove It Works principle limited conclusions to the actual HTTP responses and captured publication metadata. Playback, geographic availability, sustained uptime, and complete event coverage remain unverified. No code tests or typecheck were run for this research-only document.

## Implementation and Electron verification

Implemented and checked on October 26, 2026, Chicago time. The final live snapshot was October 27 at 03:56 UTC. The original research above describes the earlier observations.

The app now registers Strikeout WWE, VIPBox WWE, WatchWrestling.re, and WrestlingLive. Strikeout and VIPBox use the existing schedule API collector. The two post sites use a Rust adapter that validates the dated event, explicit broadcast time, live section, and published player addresses. The app retains the existing Raw, NXT, and SmackDown event IDs.

The final Electron Sources view showed 19 WWE sources. WatchWrestling.re contributed 12 Raw candidates and WrestlingLive contributed eight. Strikeout contributed one eligible NXT candidate. VIPBox's current catalog contained no named eligible WWE event. Earlier captured Raw responses from Strikeout and VIPBox each resolve two candidates in the tests. Catalog coverage changed during verification.

Fixed Buffstreams' WWE category and card discovery, StreamEast HD's Raw classification, and FoxTrend's observed redirect and player publication. IOHit's category is now read, but the latest inventory reports an unverified event date. DudeStream still returns HTTP 403 and MLBBite Fight returns HTTP 404. Crackstreams and Methstreams' inspected upcoming NXT pages did not publish player links.

Electron exposed a publication timing bug that the original fixed-clock test missed. WrestlingLive's detail record contained eight players, but its listing timestamp preceded its successful collection snapshot by one millisecond, so projection excluded it. The final listing parser now uses its supplied publication clock. New tests reproduce both one-millisecond and 100-millisecond delays. Each failed with `4 !== 24` before the fix and publishes all 24 fixture candidates afterward. Event metadata and cached detail timestamps remain unchanged. Parser-version bumps refresh the changed collectors' saved results.

The final suite passed 2,158 JavaScript tests with one skipped test and no failures. All 190 native tests passed. Typecheck and the compiled application build passed. Independent reviews passed after the weekly-page and timestamp corrections. The running standalone server's collector hash matches the latest local addon.

No new feed passed decoded playback during the live check. The inspected new Raw candidates timed out during browser media capture and remain incomplete. Collected candidates do not establish playable video, event identity on screen, or independent backends. WrestlingLive's captured NXT and SmackDown layouts are recognized, but their pages contain replay parts rather than supported live-player publications. Non-Raw live-player support for that provider remains unverified.

The latest single local Electron app remains running. No PR or commit was created. Evidence remains local under [the verification directory](../../.desktop-runtime/wwe-source-research-20261026/), including [the final Sources screenshot](../../.desktop-runtime/wwe-source-research-20261026/electron-final.png), [the final live summary](../../.desktop-runtime/wwe-source-research-20261026/final-live-summary.json), and [the final full-suite log](../../.desktop-runtime/wwe-source-research-20261026/full-suite-timestamp-final.log).
