# Code style

Use these conventions when making relevant code or UI changes. Add future coding conventions to this document.

## UI interactions

- Preserve existing focus and visibility rules when adding controls to another renderer. Verify that changing focus removes controls from the previous item.
- Show pending automatic recovery instead of a manual failure prompt. Keep error and recovery messages outside idle cursor-hiding rules.
- Defer optional panels without changing the lifetime of unsaved form state. Preserve drafts across tab switches until the containing dialog closes.

## Dates and times

- Compare relative dates by calendar day in the displayed time zone.
- Show "Today" or "Tomorrow" with the start time for events on those days. Show the date and time for other events.
- Calculate timestamp conversions and comparisons with code before reporting a date or time disagreement.

## Source parsing and player addresses

- Admit a published player only through an explicit provider host and path shape. A missing matchup in a URL does not make an arbitrary address compatible.
- Keep provider entry points fixed. For rotating media backends, validate each published parent-child relationship and player identity rather than relying on a fixed CDN hostname list.
- Preserve structured publication metadata through enrichment. Keep event identity separate from a shared catalog request URL, and verify both through inventory publication.
- Verify source rules against real captured positive cases and rejected unrelated addresses in both the native collector and playback adapter.
- Verify each published event and player layout that a provider integration claims to support. One event's layout does not establish coverage of the provider's other events.
- Fixture capture must fail when required markup is missing. Do not convert an absent selector result into page text.
- Verify player visibility through its ancestors, including opacity and clipping. An element's own size does not establish its visible area.
- Admit media discovered in generic static iframes only after selected browser ownership is proven.
- Retire a reassigned feed through its previous event and game ownership. A shared player address alone does not establish that a feed moved.
- Use parsed event times in source identity when available. Formatting changes in the original clock text must not invalidate the same event.
- Refresh eligible published players before their retained publication expires. Recompute saved polling deadlines when game eligibility changes.
- Keep temporary schedule freshness separate from collected source publications. Pause checks on stale schedules without deleting events already found by the collector.

## Event identity

- Keep semantic event comparison in the shared Rust identity module. Playback adapters retain exact publication and selected-stream ownership checks.
- Preserve provider namespaces and identity-bearing qualifiers. Display names and numeric local IDs do not establish provider identity.
- Check alias ownership against the catalog, including teams absent from the current schedule. Resolve ambiguity with explicit evidence or leave the event unresolved.

## Native lifecycle

- Keep requested playback state separate from observed media state. Recover unrequested interruptions without overriding explicit pauses, picture-in-picture controls, or ended media.

- Apply requested native-player bounds and visibility before navigation. Selected-frame ownership checks need a laid-out document during loading.
- Keep native loading feedback above provider content until decoded video is confirmed. Preserve the provider viewport and frame ownership while loading.
- Capture native object identities before registering destruction callbacks. Do not retrieve a child handle from its destroyed parent.
- Recheck host identity after asynchronous authorization and before allocating owned resources. Dispose partial allocations when setup fails.
- Bound process-lifetime browser contexts. Reuse them only after connection, authentication, storage, worker and cache cleanup completes; quarantine failed cleanup.
- Complete asynchronous shutdown work before final process-exit events. A callback cannot keep an exiting native process alive.
- Match cleanup to the resource's full lifecycle. Request upload completion does not establish response completion.
- Grant UI capabilities only to registered host roles at their current main-frame origin, and revoke them with the registration.
- Keep window capability registration independent of optional background services.
- Attach private verification windows only after the shared main window is ready. A fixture must not become the last application window during startup.

## Background verification

- Keep background refreshes separate from user actions. Preserve row order, focus, expanded details, and scroll as results change. Background reads must not disable controls.
- Reserve queued recovery independently of active-work limits. Check intersecting fairness cycles together so background turns cannot exclude watched-game retries.
- Preserve first-attempt fairness when reclaiming check capacity. Verify mixed priorities together with source and game fairness before changing which active check loses its slot.
- Tie recovery priority to the playback session and generation that need it. Share one recovery allowance per game, and preserve admitted work's fair turn through preparation and decode.
- Run maintenance checks in separate playback sessions. Preserve the active viewer's selected feed and generation.
- Keep working-feed maintenance intervals separate from failed-feed and incomplete-check retries.
- Finish available feeds' first attempts for today before tomorrow, and interleave due current-day failed or incomplete retries fairly with new attempts. Rechecks of working feeds follow today's first attempts and can run before tomorrow's. Future-day automatic retries follow first attempts. Capacity and cancellation do not complete a first attempt. Include every sibling from each source, and preserve explicit retry requests.
- Preserve completed feed-check outcomes across restarts, separately from working-video proof. Restore them only for a currently published route with matching game ownership. Active and queued work do not establish a completed attempt.
- Retain completed negative acquisition evidence independently of optional game attribution. Reject stale generations and invalid ownership before persistence; a missing matchup must not erase a completed retry deadline.
- Retry temporary viewer connection failures within the player startup deadline. Keep connection recovery separate from feed-verification status.
- Let the active media library manage automatic live synchronization. Do not seek ahead of downloaded video from a periodic UI timer.
- Keep optional fallback setup out of direct playback startup. Share one startup deadline across attempts, and allow bounded later recovery only after video has played.
- Separate the no-progress cutoff from the playback-proof deadline. Let advancing video finish its proof within the original deadline without reloading it. Expire verification attempts with no decoded progress as temporary deferrals.
- Route terminal player outcomes through the viewer's recovery owner. Keep local capacity and cancellation separate from feed failure, and verify the caller and player together.
- Return accepted playback transitions, including scheduled recovery waits, as successful state responses. Keep rejected commands and unavailable services distinguishable from normal recovery.
- Preserve failure causes when adapting provider errors into check results. Verify the reported cause through the consuming inventory.
- Verify diagnostic adapters with the producer's actual outcome variants through the consuming boundary. Keep captured media distinct from decoded playback.
- Resolve provider player bindings independently of named window properties. A property named after an element ID can be a DOM element rather than the declared player instance.
- Classify aborted operations from their signal's cause so timeouts and cancellations keep their retry behavior.
- Read stable persisted inputs once per synchronous planning pass. Reuse them across passes only with explicit invalidation for local writes and external commits. Recompute time-sensitive decisions at the current clock.
- Verify scheduling changes under incoming command bursts and immediately settling background work. Measure total native work as well as event-loop fairness.
- Measure queue wait, active work, and result delivery separately. Parallel throughput does not establish how quickly an individual check finishes.
- Capture migration expectations from the working checkout before replacing an implementation. Existing uncommitted behavior belongs in the baseline.
- Match boundary codecs to all values accepted by the source schema. Verify restored records as well as freshly serialized data.
- Keep pipeline decisions in the Rust state owner. Host adapters return observations through typed messages. Renderers report media facts and explicit user intent, then display native health, eligibility, and recovery decisions without reconstructing them.
- Preserve observation timestamps through later enrichment and transport receipt. Cache persisted timestamps rather than receipt times when detecting store changes. Injected clocks and production clocks must retain their own time domain.
- Keep a bounded operation's deadline with its resource owner. An outer refresh must not cancel it at the same deadline before its completed result can be accepted.
- Keep cancelled work's resource ownership until cleanup completes. Reject its late result before admitting it as new evidence.
- Validate boundary fixtures with production schemas and platform contracts before relying on their failure assertions.
- Cache constant regular expressions at their call sites and borrow the cached matcher. Cloning a compiled expression can recreate its execution cache. Prepare shared projection inputs once per pass instead of cloning them for each row.
- Before advancing a fixture clock, wait for the completed state being tested. A callback invocation establishes that work started, not that its result was committed.
- Exercise performance checks with advancing clocks and occupied queues as well as cached reads. A frozen clock can hide repeated planning between asynchronous completions.
- Count verified feeds by the identity used for checks. Source labels and aliases do not establish additional working feeds.
- Keep transient upstream player sessions free of HTTP media caches. Bound browser verification separately from the number of discovered feeds.

