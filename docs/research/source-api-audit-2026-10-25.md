# Source API audit, October 25, 2026

The audit covers all 130 registered sources across 37 catalog hosts. Sport categories and mirrors share adapters, so 130 entries do not represent 130 independent sites.

Six hosts expose game or feed APIs that the audited collector did not use: NFLStreams, Trend48, VIPBox, Strikeout, MLBBox, and LiveTV. SportsBite already uses JSON, but its frontend now names a different catalog route. The remaining inspected providers either already use their APIs or have no confirmed replacement game API in the inspected pages and scripts.

## Complete coverage

| Audit group | Hosts | Registry entries | Evidence |
| --- | --- | --- | --- |
| Existing API hosts checked directly | 8 | 14 | Table below |
| Event sites | 11 | 34 | [Event-site report](source-api-audit-2026-10-25-events.md) |
| Catalog and player sites | 10 | 17 | [Catalog-site report](source-api-audit-2026-10-25-catalogs.md) |
| Legacy schedules | 8 | 65 | [Legacy-site report](source-api-audit-2026-10-25-legacy.md) |
| Total | 37 | 130 | [Source registry](../../lib/football/source-registry.json) |

Each report names every assigned registry ID and the first-party pages, scripts, and responses inspected. A result of "no API found" is limited to those observations. It does not prove that a provider has no private or undocumented API.

## APIs already in use

The eight hosts below returned HTTP 200 and JSON during bounded, anonymous reads on October 26 UTC, the evening of October 25 in Chicago. Raw responses and request metadata are retained locally in `.desktop-runtime/source-api-audit/existing/summary.json`. The captures contain provider data and are not committed.

| Registry IDs | Existing catalog API | Observed response |
| --- | --- | --- |
| `tvapp`, `tvapp-nba`, `tvapp-nhl`, `tvapp-mlb` | [TVApp football catalog](https://api-backups.handleapi.win/matches/sport/american-football), with sport-specific sibling routes | Seven football events. Existing resolution reads the selected stream references. |
| `ppv` | [PPV streams](https://api.ppv.st/api/streams) | JSON groups containing events and players. |
| `streamcenter`, `streamcenter-nba`, `streamcenter-nhl`, `streamcenter-mlb` | [StreamCenter football catalog](https://streamcenter.st/api/matches/football), with sport-specific siblings | Two football records. Existing details use the advertised iframe stream API. |
| `piratecat` | [Piratecat schedule](https://piratecat.store/api_schedule.php?action=get_schedule), requested with an explicit date | JSON games and date. The existing collector requests the dates needed for its eligibility window. |
| `streamed` | [Streamed matches](https://streamed.st/api/matches/all) | 50 events with source references. |
| `sportsupa` | [SportSupa matches](https://streamed.pk/api/matches/all) | 50 events with source references. |
| `livesportpro` | [Kultsport matches](https://api.kultsport.com/api/matches/all) | 60 events with source references. |
| `sportsfeed24` | [SportsFeed24 catalog](https://bestfreestreaming.app/api/xhr), JSON POST | Category and subcategory data. Existing details POST to `/api/xrhs`. |

SportsBite and Dudestream are covered by the other groups because their registry addresses do not make their existing API acquisition obvious. SportsBite already reads a JSON catalog. Dudestream already uses WordPress categories and posts, although the audit received HTTP 403 from its current category API. Together, the existing integrations cover 27 registry entries on ten hosts.

## Confirmed acquisition opportunities

| Provider | Published API | Data and required ownership checks |
| --- | --- | --- |
| Trend48 | [`/api/matches/all`](https://trend48.st/api/matches/all), described by [`/api`](https://trend48.st/api) | Full event catalog, including upcoming events. Source IDs are internal references, not player URLs. Retain HTML player extraction and exact event ownership. The provider asks clients not to poll faster than once per minute. |
| NFLStreams | [`live-games.json`](https://nflstreams.org/wp-content/uploads/arenaflex/live-games.json), published alongside `teams.json` and `scoreboard.json` | Twelve games with six player links each. Use published team URLs and ESPN IDs. The cached status was stale; all captured kickoffs matched the scoreboard. Neither establishes playback proof. |
| VIPBox | Category page declares `/schedule/<scheduleData>/` | Feed rows keyed by provider event ID. Requires the fresh anonymous page's `fetch-token` header. HTML still supplies game and date metadata. Empty college pages did not declare an endpoint. |
| Strikeout | Category page declares `/schedule/<scheduleData>/` | Same event-ID join and published URL templates. Captured NFL, NBA, NHL, MLB, and college endpoints returned feed rows. |
| MLBBox | Category page declares `/schedule/<scheduleData>/` | Event IDs distinguish repeated matchup slugs on different dates. A published player must still match the selected event's kickoff. |
| LiveTV | Event page declares POST [`/ajax/renewlinks.php`](https://livetv.sx/ajax/renewlinks.php) | Form-encoded event ID and language return an HTML feed fragment. Keep the event page's teams, date, and selected-event checks. Unsupported player types remain unsupported. |
| SportsBite | Frontend declares [`/api/forestgump/matches`](https://sportsbite.org/api/forestgump/matches) | Same event/stream schema as the legacy `/matches` route. A contemporaneous sample contained more records, including unsupported players. More rows do not establish more playable feeds. |

The VIP-family public token is read from the current anonymous page. No login, cookies, stored credentials, or copied token is needed. A tokenless request returned HTTP 200 with `{}`, so status alone is insufficient validation.

## Limits that remain separate from API acquisition

- Trend48's current Chiefs/Seahawks page publishes `trendy48.site/top/seahawks`, outside the existing admitted player shape. A direct audit read returned HTTP 403 with the title "Not available here." Adding the catalog API does not prove that this player works.
- LiveTV's current detail page advertises an alternate canonical host. Collection now binds the numeric event ID to matching canonical, Open Graph, and JSON-LD paths, with the original team and kickoff checks. This also handles short listing URLs for the same event.
- FoxTrend has moved inspected pages to a different host and markup. This is an HTML adapter concern; the observed related channel JSON has no game-player mapping.
- IHD's `events-version.php` returns a short version token, not games or feeds. It cannot replace collection.
- Dudestream's existing API returned a challenge. Selecting another transport does not establish that the challenge is resolved.

API collection publishes eligible candidates. Working counts and green playback proof still require a completed video check. An HTTP 200, a scheduled event, or a listed embed alone is insufficient.

## Implemented and verified

The native collector now uses the confirmed APIs above. Trend48 uses the full match catalog and retains HTML player validation. NFLStreams caches the exact published game links. VIPBox, Strikeout, and MLBBox join category feed maps to provider event IDs and retain detail ownership checks. LiveTV obtains the declared form response. SportsBite uses its frontend's current catalog route. Existing HTML collection remains for sources without a confirmed replacement.

The collector rejects unusable player addresses individually without discarding valid NFLStreams siblings. Trend48 excludes undated channels and malformed channel IDs without losing valid dated games. MLBBox events sharing a URL retain distinct provider identities, while repeated IDs and legacy URL duplicates remain suppressed. Collection never grants working playback proof.

Verification on the final build:

- Full Node suite: 2,092 passed, one skipped, zero failed.
- Full Rust suite: 187 passed, zero failed.
- Typecheck, focused ESLint, production build, and whitespace checks passed.
- Six real ReactDOM/Electron inventory scenarios passed, including all collected feeds, separate working counts, stable refresh controls and rows, and shared-URL identities.
- The main Electron Settings Sources flow passed, preserving saved room and update preferences.
- The running app reported successful collection attempts for every changed source. Its main player decoded and advanced two videos during inspection.

An anonymous live read through the rebuilt collector produced the following sampled results. These are source observations at the audit time, not an availability guarantee or a count of decoded streams.

| Source | Parsed game observations | Accepted players for the sampled event |
| --- | --- | --- |
| Trend48 | 155 | Zero for the sampled Chiefs/Seahawks player, which remains unsupported |
| NFLStreams | 12 | Six |
| VIPBox NFL | One | Five |
| Strikeout NFL | Three | Five |
| MLBBox | Two | Ten |
| LiveTV | Three | Two |
| SportsBite | Eight | Four |

Sanitized behavior fixtures are in [source-api-audit.json](../../tests/fixtures/source-api-audit.json). Acquisition, sibling handling, event ownership, and inventory checks are in [source-api-audit.test.ts](../../tests/source-api-audit.test.ts), [source-api-inventory.test.ts](../../tests/source-api-inventory.test.ts), and [source-api-playback-policy.test.ts](../../tests/source-api-playback-policy.test.ts). Private runtime evidence remains under `.desktop-runtime/source-api-audit/`.
