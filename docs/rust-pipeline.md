# Rust pipeline

The pipeline uses one Rust state owner and one SQLite connection. Rust owns schedule ingestion, source admission, matching, publication, probe queues, playback selection, proof retention, persistence, and inventory projection.

Electron hosts browser windows and video playback. The TypeScript coordinator connects Rust to Electron and Node, handles cancellation, and delivers replies. Rust chooses polling deadlines, eligible games, retry priorities, and retained feeds.

```mermaid
flowchart LR
  Schedule[Schedule services] --> Native[Rust state owner]
  Sources[Due source listings] --> Native
  Native <--> Store[(SQLite evidence)]
  Native --> Work[Bounded collection and playback queues]
  Work --> Fetch[Rust HTTP requests and parsing]
  Work --> Host[Electron browser and media adapters]
  Fetch --> Native
  Host -->|Browser and video observations| Native
  Native --> Views[Board and source snapshots]
  Views --> UI[React interface]
```

## Ownership

| Code | Responsibility |
| --- | --- |
| `native/collector/src/pipeline/mod.rs` | State transitions, schedule publication, commands, deadlines, and lifecycle |
| `pipeline/schedule.rs` | Schedule HTTP requests, concurrency, parsing, history, and season membership |
| `source_runner.rs` | HTTP listing, detail, and player requests. Raw catalog pages stay in Rust. |
| `embed_catalog.rs` | RockyVideo and StreamFree event identities, media choices, and route validation |
| `pipeline/observations.rs` | Indexed observations and player evidence shared by discovery and publication |
| `pipeline/discovery.rs` and `sources.rs` | Listing and detail admission, publication, and transport cooldowns |
| `pipeline/matching.rs` and `domain.rs` | Event identity, game matching, calendar rules, and ownership |
| `pipeline/probes.rs` and `feeds.rs` | Probe admission, fairness, completed outcomes, and media proof |
| `pipeline/sessions.rs` | Viewer selection, authorization, generations, and recovery |
| `pipeline/store.rs` | SQLite reads, writes, ownership, and persisted evidence |
| `pipeline/views.rs`, `catalog.rs`, and `catalog_plan.rs` | Inventory, catalog admission, and browser collection plans |
| `pipeline_api.rs` | Native addon boundary and transfer of the repository connection |
| `lib/football/runtime/coordinator.ts` | External-operation dispatch, cancellation, reply delivery, and the timer returned by Rust |
| `lib/football/runtime/native-schedule.ts` | Native schedule adapter and progress delivery |
| `desktop/` and `lib/playback/` | Browser acquisition, media playback, and observations returned to the pipeline |

Rust paths without a directory prefix and paths beginning with `pipeline/` are relative to `native/collector/src/`.

## State transitions

`Pipeline::step` receives a command, timer wake, progress report, or completed operation. It returns replies, operations to launch, operations to cancel, and the next wake deadline. Each asynchronous operation carries a token with its epoch and health revision. A completion cannot establish proof after its owner has changed.

The host applies a batch after the native call returns. It sends progress and completions through the same input queue. This prevents a synchronous callback from reentering Rust while Rust holds mutable state.

The store transfers its connection into the pipeline when the coordinator starts. Repository access then uses the same owner. The migration retains the existing SQLite schema and does not run a database migration.

On Windows, Rust allocations use mimalloc. This setting belongs to the addon and does not replace Electron's allocator. Fixed regexes share their execution caches. The matcher reuses the schedule index until the games change. Discovery and publication share immutable rows. A correction to a listing or its detail invalidates that pair. The pipeline still checks expiry and game ownership on each publication.

The room reads `/api/sources?view=room` for candidates and feed health. Source settings read `/api/sources` for the full inventory and diagnostics. Both views support conditional requests with ETags.

The room can also send `{"kind":"wait-for-feed","after":revision}` to `POST /api/sources`, using the last room revision. When a game gets its first verified feed, Rust replies with `{"kind":"feed-ready","revision":...}`. Refresh the room snapshot and listen again. An idle request returns `{"kind":"ok"}` after 25 seconds so the room can renew the request. Players keep working while the room listens.

## Games and feeds by source

`GET /api/sources/{sourceId}/games` returns current player choices for one registered source. Use an ID from `/api/sources`, such as `rockyvideo` or `streamfree`. Rust reads the current matches without asking the provider to fetch its listings again.

The response contains `sourceId` and `games`. Each game has its schedule `gameId`, `name`, optional ESPN `eventRef`, and a list of `feeds`. Join on `gameId` to get teams and start times from `/api/games`. Each feed has a `candidateId`, `label`, and `availability`. Only `availability.kind === "playable"` means the player showed advancing video.

To open a verified player, send `kind: "open"`, a UUID `requestId`, the `gameId`, and the feed's `candidateId` as `initialCandidateId` to `POST /api/playback`. Reuse the request ID when retrying the same request. Player sessions and temporary media URLs stay in the playback layer.

A registered source with no current players returns an empty `games` array. An unknown source ID returns HTTP 404.

## Collection limits

Listing discovery admits four requests globally and one per source family. Detail discovery admits eight requests globally and two per host. Each detail pass admits at most eighty observations. Further passes continue pending work without exceeding the active limits.

Source listings can cover an entire provider. The pipeline fetches them when their polling policy permits, then matches individual events against the schedule. Detail acquisition and media checks use eligible games. Automatic feed work covers live events and scheduled events on today or tomorrow in America/Chicago, subject to fresh schedule evidence and provider rules.

Ten working feeds per game is a discovery priority target. It does not discard published backups. Different source labels for the same checked route count as one working feed.

Rust gives each game a chance to get its first working feed before filling the backup target. An untried player for an uncovered game today takes priority over tomorrow's games. Once today's games have video, Rust can prepare and decode a first player for tomorrow while it checks today's backups. A newly published route can take the place of a queued retry for the same game. The retry keeps its history.

## Getting a game ready

Rust starts checking newly published feeds for today and tomorrow before a viewer opens the game. Live games and games starting in the next 30 minutes get priority. If ESPN still lists a game as scheduled, Rust gives its first player priority over backups for 30 minutes after the listed start. An explicit request can move a game up in priority.

Rust can prepare one published player per uncovered game while other games are still decoding. This applies to Gooz, StreamCenter, TVApp Ultra and Nova, RockyVideo, StreamFree and dated team embeds from PPV and LiveSportPro. TVApp background checks share a download for up to 15 seconds. Rust indexes the catalog by watch page and validates each game and selected player separately. Viewers get a fresh catalog. A published link, an HTTP success or a valid playlist alone cannot make a feed playable.

TVApp, LiveSportPro and PPV can open recognized player documents directly after validating the selection. StreamFree verification requests the selected player and its media metadata together. Rust accepts a playlist only when the stream key, quality, alternate and expiry agree with the published choice. If that lookup fails, the original player is still available. Viewers open a fresh session.

For RockyVideo Charlie, Rust checks that the selected channel permits an external player and that its single published frame and playlist name the same stream. The relay accepts only current URLs for that channel on a supported media host. The viewer and verifier each get their own player fallback.

When the source needs a browser, the checker can hand a recognized player to Electron as soon as it can associate that player with the selected feed. Ambiguous pages still need evidence of which player owns the stream.

Rust screens a small video sample before it assigns a direct stream to Electron. It can run up to four FFmpeg decoders without waiting for a free decoder. When they are busy the check continues in Electron. For otherwise equal choices in the same game, a sample with motion gets the first turn. The screen can defer a bad sample, select a fallback player or ask Electron to confirm. Screen results alone cannot publish a feed.

Electron runs up to 16 confirmations while idle and four while someone is watching. Rust requires two seconds of observed video advancement and at least three presented frames before marking a feed playable. Rust waits for Electron to release the player before it reuses that capacity. The [verification guide](feed-verification.md) describes media reuse and timing.

The pending list holds up to 256 candidates. The room can show more feeds as checking when other routes are due.

## Provider catalogs

The [registry](../lib/football/source-registry.json) lists the sports each provider covers. Sources in the same family that request the same URL can share a download. Each source keeps its own parsing result, matches, and retry deadline.

[RockyVideo](https://rockyvideo.st/api/events.php?limit=1000) and [StreamFree](https://strmfree.pk/api) publish events and player choices. The collector checks each event against the schedule and resolves the chosen player from its provider. A game can have a matching listing before the provider publishes a player. Only advancing video counts as verified playback.

An empty schedule, a parser error, and a network failure keep their own retry rules.

## Warm and cold state

Completed checks and working-feed records survive restart. The pipeline validates their provider identity and game ownership before reuse. A saved working hint alone does not establish current advancing-video proof. Queued and active jobs do not survive restart.

Working routes become eligible for a background check 30 minutes after the last confirmed playback. A due renewal can run before the app finishes trying all of today's new feeds. Ten seconds before that deadline the open player can send fresh evidence and postpone the check. A player that retries or switches servers confirms stability once after a minute to restore its retry allowance. A queued or active renewal keeps the same route selectable for up to one minute past the deadline without changing its saved timestamp. A deferred or failed result ends that allowance.

Failed checks normally retry after five minutes. In the final hour, a missing player, timeout or upstream failure on a game without video uses the shorter pregame interval. Blocked and unsupported players keep the five-minute delay. Rust measures the wait from the last completed attempt. Reloading a listing or restarting the app preserves that deadline. A missed check stays due. A new player or changed playback route gets its own check.

| Time until ESPN start | Listing and event page refresh | Maximum scheduled wait for an incomplete check |
| --- | --- | --- |
| Over four hours | 15 minutes | 15 minutes |
| Two to four hours | 10 minutes | 10 minutes |
| One to two hours | One minute | Five minutes |
| 30 to 60 minutes | One minute | Two minutes |
| Final 30 minutes | One minute | One minute |

Rust shortens waits to reach the next interval boundary, then 15, five and one minute before the start and the start itself. The 30-second minimum and provider cooldowns still apply. Local capacity can delay an eligible check. Games with video can wait until the final 30 minutes to retry incomplete backups. Opening a game or receiving a live schedule update removes the pregame hold.

After kickoff, incomplete checks retry after 30 seconds, one minute, two minutes, five minutes and then ten minutes. If a game still needs video and the previous attempt finished before kickoff, the first incomplete result at or after kickoff restarts that sequence.

Schedule evidence is fresh for ninety seconds. A restart can display saved schedule and source data while fresh requests run. Reused evidence must still satisfy its ownership, age, and lifecycle rules. A final game retains its selected route through the configured retention period and receives no new automatic media checks.

## Verification

Frozen fixtures under `tests/fixtures/rust-pipeline-*.json` and `tests/fixtures/rust-browser.json` record the pre-migration TypeScript results. Their generation scripts require an explicit baseline directory. They must not derive expected results from the Rust wrappers being checked.

Public coordinator tests cover discovery, queue fairness, restart restoration, reassignment, viewer ownership, and publication boundaries. Native tests cover the state owner, store, schedule client, matching, and projections. Electron verification must attach to the running development app and disconnect without closing it.
