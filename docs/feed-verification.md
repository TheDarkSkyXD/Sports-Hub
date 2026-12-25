# Feed discovery and verification

Rust owns feed eligibility, scheduling, verification results, retry deadlines, and playback-session recovery. React displays those results and reports player events. Electron opens provider players and checks actual video advancement.

Room and inventory responses carry the same typed feed-health summary. Rust counts each physical check route once within a game, even when several source labels lead to it. The same route in two different games remains two checks. Individual labels stay available for exact feed selection.

Collection coverage remains separate from playback health. A failed listing refresh can retain working feeds, and a completed collection can contain feeds that fail playback. Rust supplies source attention states, league totals, link classifications, and retained diagnostic references. React applies search and display filters, formats labels and countdowns, and renders those results.

API reads and player resolution run independently of the playback-check queue. Published feeds appear as soon as resolution completes. Green "feeds found" evidence confirms that the source published those routes; the separate working count requires decoded video. Network limits and provider cooldowns still apply to API reads.

The scheduler runs while the desktop app is open. It wakes every 15 seconds and normally refreshes current schedules every 30 seconds. A separate cron service is unnecessary for the desktop workflow. Closing the app stops background checks.

The periodic wake remains due until serviced. Matching shares preparation for the full schedule, but recomputes ownership, date, freshness, and retry decisions at the current clock.

## Discovery and verification

Discovery finds player routes. Verification runs in two stages.

1. For direct video or clear HLS, Rust uses FFmpeg to decode a sample of up to 256 KiB per media object. The relay can pass the response to the same check once. For HLS it chooses a low-bandwidth video rendition and fetches the initialization data and segment together. Some providers wrap video segments in image containers. Rust unwraps those segments before sampling, with a 16 MiB limit on each wrapped response. A missing playlist, HTML response or still picture can send the check straight to an available fallback player.
2. Electron opens the managed player and observes at least two seconds of advancing video and three presented frames. Only this step makes a feed available. An embedded player, encrypted stream, unsupported format, busy decoder or inconclusive sample goes straight to this step.

The sample has a 1.2-second budget. A finite HLS segment can use the full budget. For open-ended video, sampling stops 180 milliseconds after the first bytes arrive. A slow response can continue into the player. A separate viewing session never waits for a sample or uses a verification response.

Rust recognizes a complete MPEG transport segment containing only the program tables. If the fallback player uses the same channel, the checker tries a newer, distinct segment within the same budget. Two empty segments defer the check without opening that player. A partial segment remains inconclusive, and an independent fallback player still gets a chance.

This proof confirms brief video playback. It does not identify the event shown, verify audio, or promise uninterrupted playback.

Live games remain eligible across midnight. Scheduled games are eligible today and tomorrow in America/Chicago. Finished games receive no new background checks.

Current schedule results publish before optional history and future-date enrichment. Optional work shares an absolute 30-second budget. Later enrichment retains the timestamp of the current read. Optional membership loading cannot keep an otherwise completed refresh open indefinitely.

## Timing

| Work | Normal timing |
| --- | --- |
| Uncovered live discovery | Eligible again after one minute |
| Listings and event pages for an uncovered scheduled game | Every 15 minutes, every 10 minutes inside four hours, every minute inside two hours |
| Covered or active discovery | Usually 30 minutes |
| Unchanged idle discovery | Up to five hours, with a wake near kickoff |
| Working-feed maintenance | Due 30 minutes after the last confirmed playback |
| Playing video | Reports a fresh two-second sample 10 seconds before renewal is due |
| Queued or active renewal | Keeps the same route selectable for up to one extra minute |
| Completed negative media check | Five minutes by default. In the final hour a missing player, timeout or upstream failure on an uncovered game follows the shorter pregame interval. |
| Incomplete check on an uncovered future game | Every 15 minutes, then every 10, five, two and one minute as the start approaches |
| Incomplete check on a backup for a covered future game | Wait until 30 minutes before the start |
| Incomplete check after kickoff or on a live game | After 30 seconds, one minute, two minutes, five minutes, then ten minutes |
| Local capacity delay | Usually two seconds; does not increase the incomplete-attempt count |

Rust checks a new or changed player as soon as it discovers the route and has capacity. A new label or listing timestamp for the same route keeps the existing result. For games without video, Rust shortens the retry interval at four hours, two hours, one hour and 30 minutes before the ESPN start. It measures each wait from the last completed check, even after a restart. Provider cooldowns and the 30-second minimum still apply.

While a viewer watches, the open player can renew proof without opening another provider connection. Paused, frozen or interrupted video cannot renew it. A background check never switches the viewer's session. A new playback failure can still trigger recovery immediately.

After a retry or server switch, the player sends one extra two-second sample after a minute of playback. This lets Rust reset the retry count so a later interruption can recover on the same feed. The player then resumes the normal renewal schedule.

The extra minute applies only after the matching renewal enters the bounded queue. It ends at the same deadline even if the player starts late. A failed or deferred result ends it immediately. The original timestamp stays unchanged until new video advances.

Uncovered means no currently playable feed. A game with published routes that all fail remains uncovered. Provider retry deadlines and host cooldowns still apply.

Eligibility is a minimum wait, not a promised start time. Capacity, host limits, and earlier work can delay admission. The inventory shows the distinction between waiting, queued, active, and delayed checks.

## Priority and recovery

Rust prioritizes the first working feed for each game during both preparation and decoding. Live and upcoming games get the first turns. Once today's games have video, tomorrow's uncovered games can use spare capacity before today's backups finish. Viewer recovery and due renewals keep their priority.

When a check confirms playback, Rust adds the provider lookup time and player startup time to rank timed choices for the next ten minutes. It excludes queue time and the sample decode. A viewer can still select any working feed, and a ranking change leaves an open session on its current feed.

Playback verification uses up to 16 slots while idle and four while viewing. With both urgent and background work ready, it reserves three of four slots for live work and watched recovery, and one for background work. The idle split is 12 and four. Unused reservations can be borrowed. Smaller configured limits remain respected.

New live work can reclaim borrowed slots. Displaced checks retain their intent and queue age, and old completion tokens cannot overwrite their successors. Cancellation retains capacity until the adapter settles. A renewal due today or tomorrow can start while other games still have untried feeds. New feeds keep a turn after three priority checks. Renewals share the normal concurrency limit.

Detail discovery shares eight slots with a limit of two per host. Six slots favor uncovered live games and two preserve background progress. Either group can borrow unused capacity. Reclaiming a slot cancels a newer borrower, waits for cleanup, and leaves its discovery eligible to resume.

Temporary viewing problems carry their reason and retry delay into the Rust session owner. They do not erase working proof or persist a failed media check. Capacity retries keep the selected feed. Other temporary failures permit one same-feed refresh before the existing bounded alternative-selection cycle. Duplicate reports and early heartbeats do not extend the pending retry deadline. Finished-game recovery keeps its existing grace deadline and refresh allowance.

**Switch server** sends a next-feed intent with the current session generation. Rust chooses and commits the selection. The player reports ended media as an observation. Rust decides whether to recover or end playback and returns a typed disposition. HTTP delivery failures use transport retries without changing feed health or replaying a media failure against a new generation.

Explicit offline media, invalid video, unsupported formats, and other conclusive failures retain their negative outcomes. Provider outages and unpublished players can still prevent playback.

## Inventory actions

Available feeds appear first. **Watch** selects that exact feed in the watch room. **Open source** opens its provider page. **Retry this game** requests checks for the displayed game.

Detailed phase information and retry eligibility appear inside expandable diagnostics. Polling waits for each response before scheduling the next read, so slow responses are not repeatedly cancelled by a fixed interval.

## Viewer startup

For viewer startup, the observer checks for a uniquely selected, supported player document on its existing 500 ms interval. If no compatible media request has been identified, it can hand that document to the isolated player before the capture deadline. It rechecks parent selection and visibility after inspecting a child. The isolated player still requires advancing decoded video. Background probes and event pages with additional selection steps retain their existing capture behavior.

## Playback network traces

Electron keeps a short in-memory trace of browser capture, captured-media replay, isolated-player startup, and the final playback check. An opaque identifier derived from the authorized playback session and generation connects these operations. Independent captures receive their own identifier. Requests from different attempts remain separate.

Traces record request, redirect, response, completion, network-error, selected-player, and final-result events. Finding media records a capture result. Only decoded playback records a decoded result. The existing event ownership and playback-proof checks still decide whether a feed works.

The observer retains up to 64 traces with 64 events each and expires inactive traces after 30 minutes. Events contain relative times, opaque URL/request/frame fingerprints, status codes, and bounded outcome labels. They exclude addresses, URL paths and queries, headers, cookies, credentials, and response bodies. Traces disappear when the app exits.

The observer's private `POST /diagnostics` endpoint returns `{traces:[...]}` and requires the existing control token. It is not a renderer or public API. Tracing uses existing browser requests and media samples. It opens no additional players or network connections and leaves the verification schedule unchanged.
