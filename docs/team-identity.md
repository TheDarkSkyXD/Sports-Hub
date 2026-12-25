# Team and event identity

Names identify candidates. A scheduled event supplies the identity that matching and playback must agree on.

## Rust owns semantic comparison

`native/collector/src/identity.rs` owns Unicode normalization, alias ownership, and publication comparison. TypeScript playback adapters call that module through `lib/playback/identity.ts`.

The normalizer preserves letters outside the Latin alphabet and meaningful combining marks. It folds Latin accents for lookup. Transliteration requires an explicit alias. Normalization does not establish that two different names belong to the same team.

The cached catalog combines the college catalog with professional team records from ESPN. Alias ownership includes teams absent from the current schedule. An abbreviation can have several owners. A dated opponent or an explicit event reference can provide additional evidence.

## Event references retain provenance

Observations can carry a sport and an ESPN event reference. Scheduled games carry explicit provider references when the schedule parser knows them. A numeric local game ID alone does not establish ESPN provenance.

Reference lookup returns candidates because a race meeting can contain several sessions. Participant, competition, time, and session evidence still constrain those candidates. Conflicting evidence blocks acceptance. Missing evidence can leave a listing unresolved.

`externalGameId` remains an expected local game ID. It does not convert a source value into a verified provider reference.

## Playback keeps event identity separate from publication ownership

`EventIdentity` records the league, kickoff, available provider references, and a subject. Subjects distinguish team matchups, race sessions, combat events, and wrestling shows.

After a source publication matches a game, its playback locator can retain that expectation. A later title or alias change can pass semantic comparison. Provider adapters still check the selected event, route, stream, and publication ownership. A semantic match does not prove the video contains the expected event.

## Evaluation limits

Replay capture preserves event variants, titles, and typed observation fields. Explicit `sourceEvents` entries select source-event matching with the supplied evidence and freshness deadline. Without those entries, replay uses observation matching. Database capture does not reconstruct all runtime evidence.

The benchmark reports matcher construction, the first matching pass, and repeated matching separately. Its fixed fixture clock measures prepared matching. It does not measure schedule refresh, network collection, or media verification.

The catalogs cover supported competitions. They do not establish worldwide spelling coverage, historical validity intervals, or every women's, youth, and reserve competition. New sources and competitions need reviewed examples with competing events and explicit expected results.

## Maintenance commands

| Command | Behavior |
| --- | --- |
| `npm run catalog:pro` | Fetches the configured ESPN directories and generates the professional catalog after validation. |
| `npm run catalog:pro:check -- --input-dir=PATH` | Compares the catalog with captured directory responses without changing it. |
| `npm run identity:replay -- --snapshot=PATH --output=PATH` | Evaluates a snapshot and reports changed decisions against its optional baseline. |
| `npm run identity:benchmark -- --snapshot=PATH --output=PATH` | Measures prepared source-event matching against the snapshot's expected decisions. |

The benchmark requires a reviewed matched result and explicit source evidence for every observation. Replay defaults to the local diagnostics database when `--snapshot` is absent.
