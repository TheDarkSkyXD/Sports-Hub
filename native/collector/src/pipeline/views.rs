use super::{
    catalog::*,
    domain,
    matching::{self, FinishedGameMatcher, GamePreparation, MatchMode, SourceEventMatcher},
    model::*,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;
use url::Url;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InventoryInput {
    pub at: i64,
    pub revision: u64,
    pub last_discovery_at: Option<i64>,
    pub browser_collectors_available: bool,
    pub sources: Vec<ListingSource>,
    pub observations: Arc<super::observations::Observations>,
    pub games: Vec<Game>,
    pub candidates: Vec<(String, Vec<Candidate>)>,
    pub attempts: BTreeMap<String, SourceAttempt>,
    #[serde(default)]
    pub details: Arc<super::observations::Details>,
    #[serde(default)]
    pub collection_history: Vec<CollectionAttempt>,
    #[serde(default)]
    pub source_event_bindings: Arc<Vec<SourceEventBinding>>,
    #[serde(default)]
    pub schedule_scopes: Vec<Value>,
    pub sportsurge_catalog: Arc<Value>,
    pub streameast_catalog: Arc<Value>,
    pub visible_game_ids: Option<HashSet<String>>,
    pub fresh_game_ids: Option<HashSet<String>>,
    #[serde(default)]
    pub availability: HashMap<String, Value>,
    #[serde(default)]
    pub identities: HashMap<String, String>,
    pub eligible_candidate_ids: Option<HashSet<String>>,
    #[serde(default)]
    pub observation_deadlines: HashMap<String, i64>,
    #[serde(default)]
    pub rank_ids: Vec<String>,
    #[serde(default)]
    pub eligibility: HashMap<String, bool>,
    #[serde(default)]
    pub uncovered_game_ids: BTreeSet<String>,
}

pub(super) fn candidate_key(candidate: &Candidate) -> String {
    serde_json::to_string(&(&candidate.game_id, &candidate.id)).expect("candidate key")
}
fn visible_games(input: &InventoryInput) -> HashSet<String> {
    input.visible_game_ids.clone().unwrap_or_else(|| {
        input
            .games
            .iter()
            .filter(|game| domain::feed_inventory_eligible(game, input.at))
            .map(|game| game.id.clone())
            .collect()
    })
}
#[cfg(test)]
thread_local! {
    static ELIGIBILITY_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static INVENTORY_DECODES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static LINK_VISITS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static LINK_KICKOFF_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
#[cfg(test)]
pub(super) fn inventory_decodes(reset: bool) -> usize {
    if reset {
        INVENTORY_DECODES.replace(0)
    } else {
        INVENTORY_DECODES.get()
    }
}
fn candidate_eligible(
    input: &InventoryInput,
    visible: &HashSet<String>,
    candidate: &Candidate,
    key: &str,
) -> bool {
    #[cfg(test)]
    ELIGIBILITY_READS.set(ELIGIBILITY_READS.get() + 1);
    visible.contains(&candidate.game_id)
        && input
            .eligibility
            .get(key)
            .or_else(|| input.eligibility.get(&candidate.id))
            .copied()
            .unwrap_or_else(|| {
                input
                    .eligible_candidate_ids
                    .as_ref()
                    .map(|ids| ids.contains(&candidate.id) || ids.contains(key))
                    .unwrap_or(
                        candidate.observed_at >= input.at - 1_800_000
                            && candidate.observed_at <= input.at + 60_000,
                    )
            })
}
fn candidate_indexes(input: &Value, eligible: bool) -> Result<Value, String> {
    let input: InventoryInput = decode(input)?;
    let visible = visible_games(&input);
    let mut indexes = Vec::new();
    for (group, (_, candidates)) in input.candidates.iter().enumerate() {
        for (index, candidate) in candidates.iter().enumerate() {
            let selected = if eligible {
                candidate_eligible(&input, &visible, candidate, &candidate_key(candidate))
            } else {
                visible.contains(&candidate.game_id)
            };
            if selected {
                indexes.push((group, index));
            }
        }
    }
    Ok(json!(indexes))
}

struct CandidateView<'a> {
    row: &'a Candidate,
    availability: Cow<'a, Value>,
    state: FeedState,
    identity: Cow<'a, str>,
    eligible: bool,
    rank: usize,
}

impl<'a> CandidateView<'a> {
    fn new(
        row: &'a Candidate,
        input: &'a InventoryInput,
        visible: &HashSet<String>,
        ranks: &HashMap<&str, usize>,
    ) -> Self {
        let key = candidate_key(row);
        let eligible = candidate_eligible(input, visible, row, &key);
        let availability = input
            .availability
            .get(&key)
            .or_else(|| input.availability.get(&row.id))
            .map(Cow::Borrowed)
            .unwrap_or_else(|| Cow::Owned(json!({"kind":"unknown"})));
        let identity = input
            .identities
            .get(&key)
            .or_else(|| input.identities.get(&row.id))
            .map(|id| Cow::Borrowed(id.as_str()))
            .unwrap_or_else(|| Cow::Owned(domain::provider_probe_identity(&row.locator)));
        let rank = ranks
            .get(key.as_str())
            .or_else(|| ranks.get(row.id.as_str()))
            .copied()
            .unwrap_or(usize::MAX);
        let state = FeedState::from_availability(&availability);
        Self {
            row,
            availability,
            state,
            identity,
            eligible,
            rank,
        }
    }

    fn feed_key(&self) -> (&str, &str) {
        (&self.row.game_id, &self.identity)
    }
}

struct Projection<'a> {
    input: &'a InventoryInput,
    schedule: domain::DiscoverySchedule,
    preparation: Arc<GamePreparation>,
    matcher: SourceEventMatcher,
    finished: FinishedGameMatcher,
    visible: HashSet<String>,
    candidates: HashMap<&'a str, Vec<CandidateView<'a>>>,
    games: HashMap<&'a str, &'a Game>,
    fresh_games: Vec<Game>,
    live_kickoffs: Vec<(League, i64)>,
    source_ids: HashSet<&'a str>,
    public_hosts: HashSet<String>,
    details: &'a super::observations::Details,
    attempts: BTreeMap<String, SourceAttempt>,
    deadlines: HashMap<String, i64>,
    links: HashMap<String, Vec<Value>>,
    linked_urls: HashMap<String, HashSet<String>>,
    distinct_events: HashSet<String>,
    game_links: HashMap<String, Vec<Value>>,
    reasons: HashMap<String, Vec<(String, u64)>>,
    drops: HashMap<String, Value>,
    // A room read only needs a pending link for undecided games. Remember sources to exclude duplicate catalog fallbacks.
    room_unresolved: Option<HashMap<String, HashSet<String>>>,
}

fn generation(observation: &Observation) -> String {
    let mut values = vec![json!(observation.source_id), json!(observation.url)];
    if observation.teams.is_none()
        || matches!(
            observation.league,
            Some(
                League::Ufc
                    | League::Boxing
                    | League::Wwe
                    | League::Tna
                    | League::Aew
                    | League::Wrestling
            )
        )
    {
        values.push(json!(observation.title));
        values.push(json!(observation.league));
    }
    values.extend([
        json!(observation.teams),
        json!(observation.kickoff),
        json!(observation.observed_at),
        json!(observation.parser_version),
    ]);
    json!(values).to_string()
}
fn public_reason(value: &str) -> &str {
    match value {
        "not-a-matchup"
        | "unknown-teams"
        | "unverified-kickoff"
        | "unverified-contextual-kickoff"
        | "ambiguous-matchup"
        | "conflicting-date"
        | "conflicting-game-id"
        | "finished-game" => value,
        _ => "other",
    }
}
fn no_published_feed(evidence: &Value) -> bool {
    evidence["kind"] == "missing"
        && matches!(
            text(&evidence["reason"]),
            "no-published-player" | "not-yet-published"
        )
}
#[derive(Clone, Copy)]
enum FeedState {
    Available,
    Active,
    Queued,
    Waiting,
    Deferred { retry_at: i64 },
    Scheduled { retry_at: i64 },
    Unavailable { checked_at: i64, retry_at: i64 },
}
impl FeedState {
    fn rank(self) -> usize {
        match self {
            Self::Available => 0,
            Self::Active => 1,
            Self::Queued => 2,
            Self::Waiting => 3,
            Self::Deferred { .. } => 4,
            Self::Scheduled { .. } => 5,
            Self::Unavailable { .. } => 6,
        }
    }
    fn from_availability(value: &Value) -> Self {
        match text(&value["kind"]) {
            "playable" => Self::Available,
            "checking" => match text(&value["progress"]["kind"]) {
                "active" => Self::Active,
                "queued" => Self::Queued,
                "deferred" => Self::Deferred {
                    retry_at: number(&value["progress"]["retryAt"]),
                },
                "scheduled" => Self::Scheduled {
                    retry_at: number(&value["progress"]["retryAt"]),
                },
                _ => Self::Waiting,
            },
            "unavailable" => Self::Unavailable {
                checked_at: number(&value["checkedAt"]),
                retry_at: number(&value["retryAt"]),
            },
            _ => Self::Waiting,
        }
    }
}
#[derive(Default)]
struct FeedAggregate<'a> {
    feeds: HashMap<(&'a str, &'a str), FeedState>,
    missing: usize,
}
impl<'a> FeedAggregate<'a> {
    fn add(&mut self, candidate: &'a CandidateView<'_>) {
        let state = candidate.state;
        self.feeds
            .entry(candidate.feed_key())
            .and_modify(|prior| {
                if state.rank() < prior.rank() {
                    *prior = state;
                } else if let (
                    FeedState::Unavailable {
                        checked_at,
                        retry_at,
                    },
                    FeedState::Unavailable {
                        checked_at: old_checked,
                        retry_at: old_retry,
                    },
                ) = (state, *prior)
                {
                    *prior = FeedState::Unavailable {
                        checked_at: checked_at.max(old_checked),
                        retry_at: retry_at.min(old_retry),
                    };
                } else if let (
                    FeedState::Deferred { retry_at },
                    FeedState::Deferred {
                        retry_at: old_retry,
                    },
                ) = (state, *prior)
                {
                    *prior = FeedState::Deferred {
                        retry_at: retry_at.min(old_retry),
                    };
                } else if let (
                    FeedState::Scheduled { retry_at },
                    FeedState::Scheduled {
                        retry_at: old_retry,
                    },
                ) = (state, *prior)
                {
                    *prior = FeedState::Scheduled {
                        retry_at: retry_at.min(old_retry),
                    };
                }
            })
            .or_insert(state);
    }
    fn value(&self) -> Value {
        let mut counts = [0usize; 7];
        let mut checked_at = None::<i64>;
        let mut next_retry = None::<i64>;
        let mut unavailable_retry = None::<i64>;
        for state in self.feeds.values().copied() {
            counts[state.rank()] += 1;
            let retry = match state {
                FeedState::Unavailable {
                    checked_at: at,
                    retry_at,
                } => {
                    checked_at = Some(checked_at.map_or(at, |old| old.max(at)));
                    unavailable_retry =
                        Some(unavailable_retry.map_or(retry_at, |old| old.min(retry_at)));
                    Some(retry_at)
                }
                FeedState::Deferred { retry_at } | FeedState::Scheduled { retry_at } => {
                    Some(retry_at)
                }
                _ => None,
            };
            if let Some(at) = retry {
                next_retry = Some(next_retry.map_or(at, |old| old.min(at)));
            }
        }
        let status = [
            "available",
            "active",
            "queued",
            "waiting",
            "deferred",
            "scheduled",
        ]
        .iter()
        .enumerate()
        .find(|(index, _)| counts[*index] > 0)
        .map(|(index, kind)| json!({"kind":kind,"count":counts[index]}))
        .unwrap_or_else(|| {
            if self.missing > 0 {
                json!({"kind":"pending-collection","count":self.missing})
            } else if let (Some(checked_at), Some(retry_at)) = (checked_at, unavailable_retry) {
                json!({"kind":"unavailable","checkedAt":checked_at,"retryAt":retry_at})
            } else {
                json!({"kind":"no-current-feed"})
            }
        });
        json!({"counts":{"available":counts[0],"active":counts[1],"queued":counts[2],"waiting":counts[3],"deferred":counts[4],"scheduled":counts[5],"unavailable":counts[6]},"status":status,"nextRetryAt":next_retry})
    }
}
fn watchable(game: &Game, health: &Value, at: i64) -> bool {
    (if game.lifecycle == GameLifecycle::Final {
        game.grace_ends_at.is_some_and(|until| at < until)
    } else {
        game.status != GameStatus::Post
    }) && (game.source_url.as_ref().is_some_and(|url| !url.is_empty())
        || number(&health["counts"]["available"]) > 0)
}
fn grouped_evidence(links: &[&Value]) -> Value {
    if links.is_empty()
        || links
            .iter()
            .any(|link| link["evidence"]["kind"] != "collected")
    {
        return Value::Null;
    }
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for link in links {
        for id in rows(&link["evidence"]["candidateIds"]) {
            if seen.insert(text(id)) {
                ids.push(id);
            }
        }
    }
    json!({"kind":"collected","checkedAt":links.iter().map(|link| number(&link["evidence"]["checkedAt"])).max(),"candidateIds":ids})
}
fn acquisition_feeds(health: &Value) -> Value {
    let counts = &health["counts"];
    let working = number(&counts["available"]);
    let checking = ["active", "queued", "waiting", "deferred", "scheduled"]
        .iter()
        .map(|key| number(&counts[*key]))
        .sum::<i64>();
    json!({"kind":"feeds","discovered":working+checking+number(&counts["unavailable"]),"mediaVerified":working,"decoded":working,"checking":checking})
}
fn add_retained_details(history: &mut Value) {
    let mut retained: HashMap<String, (i64, Value)> = HashMap::new();
    let key =
        |game: &Value| json!([game["id"], game["url"], game["league"], game["gameId"]]).to_string();
    for run in ["previous", "lastComplete"] {
        for game in rows(&history[run]["games"]) {
            if game["gameId"].is_null() || game["detail"]["kind"] != "collected" {
                continue;
            }
            let at = number(&game["detail"]["at"]);
            let reference = json!({"run":run,"eventId":game["id"],"eventUrl":game["url"]});
            retained
                .entry(key(game))
                .and_modify(|prior| {
                    if at > prior.0 {
                        *prior = (at, reference.clone());
                    }
                })
                .or_insert((at, reference));
        }
    }
    for run in ["current", "previous", "lastComplete"] {
        if history[run].is_null() {
            continue;
        }
        for game in history[run]["games"].as_array_mut().into_iter().flatten() {
            game["retainedDetail"] = if run == "current"
                && game["detail"]["kind"] != "collected"
                && !game["gameId"].is_null()
            {
                retained
                    .get(&key(game))
                    .map(|(_, reference)| reference.clone())
                    .unwrap_or(Value::Null)
            } else {
                Value::Null
            };
        }
    }
}
const OVERVIEW_LEAGUES: [League; 17] = [
    League::Nfl,
    League::Ncaaf,
    League::Nba,
    League::Wnba,
    League::Nhl,
    League::Mlb,
    League::F1,
    League::NascarCup,
    League::NascarTruck,
    League::Motogp,
    League::Motorsport,
    League::Ufc,
    League::Boxing,
    League::Wwe,
    League::Tna,
    League::Aew,
    League::Wrestling,
];
fn overview(projection: &Projection<'_>, games: &[Value]) -> Vec<Value> {
    let mut all = FeedAggregate::default();
    let mut scoped: HashMap<League, FeedAggregate> = HashMap::new();
    let mut game_counts: HashMap<League, usize> = HashMap::new();
    for game in games {
        let Some(game) = projection.game(text(&game["gameId"])) else {
            continue;
        };
        *game_counts.entry(game.league).or_default() += 1;
        for candidate in projection
            .candidates
            .get(game.id.as_str())
            .into_iter()
            .flat_map(|rows| rows.iter())
            .filter(|candidate| candidate.eligible)
        {
            all.add(candidate);
            scoped.entry(game.league).or_default().add(candidate);
        }
    }
    let complete = |league: League| {
        projection.input.schedule_scopes.iter().any(|scope| {
            scope["league"] == matching::league_name(league) && scope["read"]["kind"] == "complete"
        })
    };
    let mut result = vec![
        json!({"scope":"all","gameCount":games.len(),"unclassifiedGameCount":0,"health":all.value(),"scheduleComplete":OVERVIEW_LEAGUES.iter().all(|league| complete(*league))}),
    ];
    for league in OVERVIEW_LEAGUES {
        result.push(json!({"scope":league,"gameCount":game_counts.get(&league).copied().unwrap_or(0),"unclassifiedGameCount":0,
            "health":scoped.get(&league).map(FeedAggregate::value).unwrap_or_else(|| FeedAggregate::default().value()),"scheduleComplete":complete(league)}));
    }
    result
}
fn source_status(
    projection: &Projection<'_>,
    source: &ListingSource,
    league: Option<League>,
    links: &[Value],
) -> String {
    if source.kind == Some(crate::types::SourceKind::Pending) {
        return "integration-pending".into();
    }
    let history = match source.id.as_str() {
        "sportsurge-v2" => &projection.input.sportsurge_catalog,
        "streameast" => &projection.input.streameast_catalog,
        _ => {
            return projection
                .attempts
                .get(&source.id)
                .map(|attempt| match attempt.outcome {
                    SourceOutcome::Parsed => "parsed",
                    SourceOutcome::Empty => "empty",
                    SourceOutcome::Unsupported => "unsupported",
                    SourceOutcome::ParserChanged => "parser-changed",
                    SourceOutcome::Failed => "failed",
                })
                .unwrap_or("unrecorded")
                .into();
        }
    };
    if !projection.input.browser_collectors_available {
        return "collector-unavailable".into();
    }
    let run = &history["current"];
    if run.is_null() {
        return "waiting".into();
    }
    let catalog = &run["catalog"];
    let interrupted = catalog["state"]["kind"] == "collecting"
        && projection.input.at - number(&run["receivedAt"]) > 180_000;
    let collecting = catalog["state"]["kind"] == "collecting";
    let visible: HashMap<&str, &Value> = links
        .iter()
        .map(|link| (text(&link["url"]), link))
        .collect();
    let events = rows(&catalog["events"])
        .iter()
        .filter(|event| visible.contains_key(text(&event["url"])))
        .filter(|event| {
            league.is_none_or(|league| {
                visible
                    .get(text(&event["url"]))
                    .is_some_and(|link| link["league"] == matching::league_name(league))
            })
        })
        .collect::<Vec<_>>();
    let collection_league = league.map(|league| {
        if source.id == "streameast" && matches!(league, League::NascarCup | League::NascarTruck) {
            League::Motorsport
        } else {
            league
        }
    });
    let rejected = rows(&catalog["rejectedGames"])
        .iter()
        .chain(rows(&catalog["catalogIssues"]))
        .any(|event| {
            collection_league.is_none_or(|league| event["league"] == matching::league_name(league))
        });
    let failed = events
        .iter()
        .any(|event| event["detail"]["kind"] == "failed");
    let pending = events
        .iter()
        .any(|event| event["detail"]["kind"] == "pending");
    if let Some(league) = collection_league {
        let category = &catalog["categories"][matching::league_name(league)];
        if category.is_null() {
            return "waiting".into();
        }
        if category["kind"] == "failed" {
            return "league-failed".into();
        }
        if category["kind"] == "pending" {
            return if interrupted {
                "interrupted"
            } else if collecting {
                "collecting"
            } else {
                "waiting"
            }
            .into();
        }
        return if rejected || failed {
            "partial"
        } else if pending {
            if interrupted {
                "interrupted"
            } else if collecting {
                "collecting"
            } else {
                "partial"
            }
        } else {
            "league-collected"
        }
        .into();
    }
    if interrupted {
        return "interrupted".into();
    }
    let categories = catalog["categories"]
        .as_object()
        .into_iter()
        .flat_map(|categories| categories.values())
        .collect::<Vec<_>>();
    if catalog["state"]["kind"] == "partial"
        || categories
            .iter()
            .any(|category| category["kind"] == "failed")
        || failed
        || rejected
    {
        return "partial".into();
    }
    if collecting {
        return "collecting".into();
    }
    if categories
        .iter()
        .any(|category| category["kind"] == "pending")
        || pending
    {
        "partial"
    } else {
        "complete"
    }
    .into()
}
fn source_summary(
    status: &str,
    health: Value,
    matched: usize,
    incomplete: bool,
    collection_health: &Value,
    links: &[&Value],
) -> Value {
    let attention = matches!(
        status,
        "collector-unavailable"
            | "league-failed"
            | "partial"
            | "interrupted"
            | "unsupported"
            | "parser-changed"
            | "failed"
    ) || collection_health["kind"] == "attention"
        || number(&health["counts"]["unavailable"]) > 0
        || number(&health["counts"]["deferred"]) > 0
        || links
            .iter()
            .any(|link| link["evidence"]["kind"] == "failed");
    let mut summary = json!({"status":status,"attention":attention});
    summary["health"] = health;
    summary["matchedGameCount"] = matched.into();
    summary["incomplete"] = incomplete.into();
    summary
}
/// None means that only a pending source listing can still make the game pending.
fn pending_from_candidates(candidates: &Value, schedule_incomplete: bool) -> Option<bool> {
    if schedule_incomplete {
        return Some(false);
    }
    let mut pending = None;
    for candidate in rows(candidates) {
        let availability = &candidate["availability"];
        if availability["kind"] == "playable" {
            return Some(false);
        }
        if availability["kind"] == "unknown"
            || availability["kind"] == "checking"
                && !matches!(
                    text(&availability["progress"]["kind"]),
                    "deferred" | "scheduled"
                )
        {
            pending = Some(true);
        }
    }
    pending
}
fn room_game(
    game_id: &str,
    candidates: Value,
    pending: bool,
    health: Value,
    watchable: bool,
) -> Value {
    let mut game = json!({"gameId":game_id,"pending":pending});
    game["health"] = health;
    game["watchable"] = watchable.into();
    game["candidates"] = candidates;
    game
}

#[derive(Serialize)]
struct RoomProjection<'a> {
    revision: &'a Value,
    collecting: bool,
    games: Vec<RoomGame<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RoomGame<'a> {
    game_id: &'a str,
    pending: bool,
    health: &'a Value,
    watchable: bool,
    candidates: &'a Value,
}

pub(super) fn room_projection(snapshot: &Value) -> impl Serialize + '_ {
    let games = rows(&snapshot["games"])
        .iter()
        .map(|game| {
            let incomplete =
                game["feeds"]["kind"] == "incomplete" && game["feeds"]["reason"] == "schedule";
            let pending =
                pending_from_candidates(&game["candidates"], incomplete).unwrap_or_else(|| {
                    rows(&game["sourceLinks"])
                        .iter()
                        .any(|link| link["evidence"]["kind"] == "pending")
                });
            RoomGame {
                game_id: text(&game["gameId"]),
                pending,
                health: &game["health"],
                watchable: game["watchable"]
                    .as_bool()
                    .expect("native game watchability"),
                candidates: &game["candidates"],
            }
        })
        .collect();
    RoomProjection {
        revision: &snapshot["revision"],
        collecting: snapshot["sportsurgeV2"]["current"]["state"]["kind"] == "collecting"
            || snapshot["streameast"]["current"]["state"]["kind"] == "collecting",
        games,
    }
}

pub fn room_sources(snapshot: &Value) -> Value {
    serde_json::to_value(room_projection(snapshot)).expect("serializable room projection")
}

pub(super) fn browser_category_deadline(
    catalog: &Value,
    league: &str,
    schedule: &domain::DiscoverySchedule,
) -> Result<i64, String> {
    let category = &catalog["categories"][league];
    if category.is_null() || category["kind"] == "pending" {
        return Ok(schedule.now);
    }
    if category["kind"] == "failed"
        || rows(&catalog["rejectedGames"])
            .iter()
            .any(|event| event["league"] == league)
        || rows(&catalog["catalogIssues"])
            .iter()
            .any(|event| event["league"] == league)
    {
        return Ok(number(&category["at"]) + 300_000);
    }
    let kind = if catalog.get("catalogIssues").is_some() {
        "sportsurge-v2"
    } else {
        "streameast"
    };
    let observations = rows(&catalog["events"])
        .iter()
        .filter(|event| event["league"] == league)
        .map(|event| event_observation(kind, event, number(&category["at"])))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(schedule.deadline(
        number(&category["at"]),
        &observations,
        &[decode(&json!(league))?],
    ))
}

impl<'a> Projection<'a> {
    fn new(input: &'a InventoryInput, preparation: Arc<GamePreparation>) -> Result<Self, String> {
        let visible = visible_games(input);
        let live_kickoffs = input
            .games
            .iter()
            .filter(|game| game.lifecycle == GameLifecycle::Live && visible.contains(&game.id))
            .filter_map(|game| {
                #[cfg(test)]
                LINK_KICKOFF_READS.set(LINK_KICKOFF_READS.get() + 1);
                Some((game.league, game.kickoff()?))
            })
            .collect();
        let mut attempts = input.attempts.clone();
        let schedule =
            domain::DiscoverySchedule::new(&input.games, input.at, &input.uncovered_game_ids);
        for (source_id, attempt) in &mut attempts {
            let source = input.sources.iter().find(|source| source.id == *source_id);
            if source
                .is_some_and(|source| source.kind == Some(crate::types::SourceKind::BrowserCatalog))
                || !matches!(
                    attempt.outcome,
                    SourceOutcome::Parsed | SourceOutcome::Empty
                )
            {
                continue;
            }
            let observations = input.observations.since(source_id, attempt.at);
            let leagues = source
                .map(|source| source.leagues.as_slice())
                .unwrap_or_else(|| matching::source_coverage(source_id));
            attempt.next_eligible_at = Some(schedule.deadline(attempt.at, observations, leagues));
        }
        let mut category_deadlines: HashMap<String, (i64, i64)> = HashMap::new();
        let mut browser_deadlines: HashMap<&str, i64> = HashMap::new();
        for (kind, history) in [
            ("sportsurge-v2", &input.sportsurge_catalog),
            ("streameast", &input.streameast_catalog),
        ] {
            for league in matching::source_coverage(kind) {
                let name = matching::league_name(*league);
                for key in ["current", "previous", "lastComplete"] {
                    let stored = &history[key];
                    let category = &stored["catalog"]["categories"][name];
                    if category.is_null() || category["kind"] == "pending" {
                        continue;
                    }
                    let until = if category["kind"] == "collected" {
                        browser_category_deadline(&stored["catalog"], name, &schedule)?
                    } else {
                        number(&category["at"]) + 300_000
                    };
                    browser_deadlines
                        .entry(kind)
                        .and_modify(|deadline| *deadline = (*deadline).min(until))
                        .or_insert(until);
                    if category["kind"] == "collected" {
                        category_deadlines.insert(
                            format!("{kind}:{name}"),
                            (number(&category["at"]), until + 60_000),
                        );
                    }
                    break;
                }
            }
        }
        for (kind, deadline) in browser_deadlines {
            if let Some(attempt) = attempts.get_mut(kind) {
                attempt.next_eligible_at = Some(deadline);
            }
        }
        let mut deadlines = input.observation_deadlines.clone();
        for observation in input.observations.iter() {
            if deadlines.contains_key(&observation.id) {
                continue;
            }
            let category = category_deadlines.get(&format!(
                "{}:{}",
                observation.source_id,
                observation
                    .league
                    .map(matching::league_name)
                    .unwrap_or("null")
            ));
            let until = if let Some((at, until)) = category {
                (*at == observation.observed_at).then_some(*until)
            } else {
                attempts
                    .get(&observation.source_id)
                    .filter(|attempt| {
                        matches!(
                            attempt.outcome,
                            SourceOutcome::Parsed | SourceOutcome::Empty
                        ) && observation.observed_at >= attempt.at
                    })
                    .and_then(|attempt| attempt.next_eligible_at.map(|at| at + 60_000))
            };
            if let Some(until) = until {
                deadlines.insert(observation.id.clone(), until);
            }
        }
        let ranks = input
            .rank_ids
            .iter()
            .enumerate()
            .map(|(index, id)| (id.as_str(), index))
            .collect();
        let candidates = input
            .candidates
            .iter()
            .map(|(id, rows)| {
                let rows = rows
                    .iter()
                    .map(|row| CandidateView::new(row, input, &visible, &ranks))
                    .collect();
                (id.as_str(), rows)
            })
            .collect();
        Ok(Self {
            input,
            matcher: SourceEventMatcher::with_preparation(
                Arc::clone(&preparation),
                MatchMode::InventoryLive,
            ),
            finished: FinishedGameMatcher::with_preparation(Arc::clone(&preparation)),
            preparation,
            schedule,
            visible,
            live_kickoffs,
            candidates,
            games: input
                .games
                .iter()
                .map(|game| (game.id.as_str(), game))
                .collect(),
            fresh_games: input
                .games
                .iter()
                .filter(|game| {
                    input
                        .fresh_game_ids
                        .as_ref()
                        .is_some_and(|ids| ids.contains(&game.id))
                })
                .cloned()
                .collect(),
            source_ids: input
                .sources
                .iter()
                .map(|source| source.id.as_str())
                .collect(),
            public_hosts: input
                .sources
                .iter()
                .flat_map(|source| {
                    std::iter::once(source.url.as_str())
                        .chain(source.public_urls.iter().flatten().map(String::as_str))
                })
                .filter_map(|value| Url::parse(value).ok())
                .filter_map(|url| url.host_str().map(str::to_owned))
                .collect(),
            details: &input.details,
            attempts,
            deadlines,
            links: HashMap::new(),
            linked_urls: HashMap::new(),
            distinct_events: HashSet::new(),
            game_links: HashMap::new(),
            reasons: HashMap::new(),
            drops: HashMap::new(),
            room_unresolved: None,
        })
    }
    fn health(&self, candidates: &[&CandidateView<'_>]) -> Value {
        let mut aggregate = FeedAggregate::default();
        for candidate in candidates {
            aggregate.add(candidate);
        }
        aggregate.value()
    }
    fn link_health(&self, game_id: Option<&str>, source_id: &str, evidence: &Value) -> Value {
        let candidates = game_id
            .and_then(|id| self.candidates.get(id))
            .into_iter()
            .flatten()
            .filter(|candidate| {
                candidate.eligible && candidate.row.source_ids.iter().any(|id| id == source_id)
            });
        let mut aggregate = FeedAggregate::default();
        if evidence["kind"] == "collected" {
            let mut ids = rows(&evidence["candidateIds"])
                .iter()
                .map(|id| (text(id), false))
                .collect::<HashMap<_, _>>();
            for candidate in candidates {
                if let Some(present) = ids.get_mut(candidate.row.id.as_str()) {
                    *present = true;
                    aggregate.add(candidate);
                }
            }
            aggregate.missing = ids.values().filter(|present| !**present).count();
        } else {
            for candidate in candidates {
                aggregate.add(candidate);
            }
        }
        aggregate.value()
    }
    fn summarize(&self, rows: &[&CandidateView<'_>]) -> Value {
        let mut rows = rows.to_vec();
        rows.sort_by_key(|candidate| (candidate.rank, candidate.row.id.as_str()));
        rows.into_iter()
            .map(|candidate| super::summary(candidate.row, candidate.availability.as_ref().clone()))
            .collect()
    }
    fn collect_links(&mut self) -> Result<(), String> {
        for observation in self.input.observations.iter() {
            if observation.source_id != "sportsurge-v2" && observation.source_id != "streameast" {
                self.add(observation, false, None, None, None)?;
                if self.room_unresolved.as_ref().is_some_and(HashMap::is_empty) {
                    return Ok(());
                }
            }
        }
        add_catalog_links(self)
    }
    fn room(mut self) -> Result<Value, String> {
        let input = self.input;
        let mut games = Vec::new();
        let mut unresolved = HashMap::new();
        for game in &input.games {
            if !self.visible.contains(&game.id) {
                continue;
            }
            let candidates = self
                .candidates
                .get(game.id.as_str())
                .into_iter()
                .flat_map(|rows| rows.iter())
                .filter(|candidate| candidate.eligible)
                .collect::<Vec<_>>();
            let health = self.health(&candidates);
            let watchable = watchable(game, &health, input.at);
            let incomplete = candidates.is_empty()
                && (game.lifecycle == GameLifecycle::Unknown
                    || input
                        .fresh_game_ids
                        .as_ref()
                        .is_some_and(|ids| !ids.contains(&game.id)));
            let summaries = self.summarize(&candidates);
            let pending = pending_from_candidates(&summaries, incomplete);
            if pending.is_none() {
                unresolved.insert(game.id.clone(), HashSet::new());
            }
            games.push((&game.id, summaries, pending, health, watchable));
        }
        if !unresolved.is_empty() {
            self.room_unresolved = Some(unresolved);
            self.collect_links()?;
        }
        let unresolved = self.room_unresolved.unwrap_or_default();
        let games = games
            .into_iter()
            .map(|(id, summaries, pending, health, watchable)| {
                let pending = pending.unwrap_or_else(|| !unresolved.contains_key(id));
                room_game(id, summaries, pending, health, watchable)
            })
            .collect();
        let collecting = input.sportsurge_catalog["current"]["catalog"]["state"]["kind"]
            == "collecting"
            || input.streameast_catalog["current"]["catalog"]["state"]["kind"] == "collecting";
        let mut room = json!({"revision": input.revision, "collecting": collecting});
        room["games"] = Value::Array(games);
        Ok(room)
    }
    fn game(&self, id: &str) -> Option<&Game> {
        self.games.get(id).copied()
    }
    fn visible_observation(&self, observation: &Observation, result: &Match) -> bool {
        match result {
            Match::Matched { game_id } => self.visible.contains(game_id),
            Match::Unmatched {
                reason,
                possible_game_ids,
            } => {
                reason != "finished-game"
                    && (possible_game_ids.is_empty()
                        || possible_game_ids.iter().any(|id| self.visible.contains(id)))
                    && observation
                        .kickoff
                        .is_none_or(|kickoff| domain::feed_date_eligible(kickoff, self.input.at))
            }
        }
    }
    fn evidence(&self, observation: &Observation, result: &Match) -> Value {
        let Some(game_id) = result.game_id() else {
            return json!({"kind":"unmatched","reason":public_reason(result.reason().unwrap_or("other"))});
        };
        let Some(detail) = self.details.get(observation.id.as_str()) else {
            return json!({"kind":"pending"});
        };
        let identity_matches = detail
            .identity
            .as_deref()
            .map(|identity| domain::detail_identity_matches(Some(identity), observation))
            .unwrap_or_else(|| detail.generation == generation(observation));
        let player_locators: Vec<_> = detail
            .players()
            .iter()
            .map(|player| crate::identity::publication_locator(&player.locator))
            .collect();
        let candidates: Vec<_> = self
            .candidates
            .get(game_id)
            .into_iter()
            .flat_map(|rows| rows.iter())
            .filter(|candidate| candidate.row.source_ids.contains(&observation.source_id))
            .map(|candidate| {
                (
                    candidate,
                    crate::identity::publication_locator(&candidate.row.locator),
                )
            })
            .collect();
        let retained = detail.is_resolved()
            && detail.identity.is_some()
            && identity_matches
            && !detail.players().is_empty()
            && self.game(game_id).is_some_and(|game| {
                game.lifecycle == GameLifecycle::Live && game.final_observed_at.is_none()
            })
            && player_locators.iter().all(|player| {
                candidates.iter().any(|(candidate, locator)| {
                    locator == player
                        && candidate.eligible
                        && matches!(candidate.state, FeedState::Available)
                })
            });
        let expires = (detail.at + 1_800_000).max(detail.next_eligible_at)
            + if detail.is_resolved() { 60_000 } else { 0 };
        let short = matches!(
            detail.result,
            DetailOutcome::Failed { .. }
                | DetailOutcome::Unresolved {
                    reason: MissingPlayerReason::ParserChanged,
                    ..
                }
        );
        if detail.at > self.input.at + 60_000
            || !identity_matches
            || ((if short {
                detail.at < self.input.at - 1_800_000
            } else {
                self.input.at > expires
            }) || self.input.at
                > (observation.observed_at + 1_800_000)
                    .max(self.deadlines.get(&observation.id).copied().unwrap_or(0)))
                && !retained
        {
            return json!({"kind":"pending"});
        }
        match &detail.result {
            DetailOutcome::Resolved { .. } => json!({
                "kind":"collected","checkedAt":detail.at,
                "candidateIds":candidates.iter().filter(|(_, locator)| player_locators.contains(locator))
                    .map(|(candidate, _)| &candidate.row.id).collect::<Vec<_>>()
            }),
            DetailOutcome::Failed { failure, .. } => json!({
                "kind":"failed","checkedAt":detail.at,"failure":failure,"retryAt":detail.next_eligible_at
            }),
            DetailOutcome::Unresolved { reason, .. } => json!({
                "kind":"missing","checkedAt":detail.at,"reason":reason,"retryAt":detail.next_eligible_at
            }),
        }
    }
    fn add(
        &mut self,
        observation: &Observation,
        fallback: bool,
        source_evidence: Option<matching::SourceEventEvidence>,
        catalog_evidence: Option<Value>,
        event_id: Option<&str>,
    ) -> Result<(), String> {
        let at = self.input.at;
        if !self.source_ids.contains(observation.source_id.as_str())
            || observation.observed_at > at + 60_000
        {
            return Ok(());
        }
        let stale = fallback
            || at
                > (observation.observed_at + 1_800_000)
                    .max(self.deadlines.get(&observation.id).copied().unwrap_or(0));
        if stale {
            let (Some(_), Some(kickoff)) = (&observation.teams, observation.kickoff) else {
                return Ok(());
            };
            if !self.live_kickoffs.iter().any(|&(league, start)| {
                observation.league.is_none_or(|expected| expected == league)
                    && start.abs_diff(kickoff) <= 10_800_000
            }) {
                return Ok(());
            }
        }
        #[cfg(test)]
        LINK_VISITS.set(LINK_VISITS.get() + 1);
        let evidence = source_evidence
            .unwrap_or_else(|| matching::listing_event_evidence(&observation.source_id));
        if self
            .finished
            .finished_game_id(observation, at, evidence.external_game_id.as_deref())
            .is_some()
            || event_id.is_some_and(|id| {
                self.finished
                    .finished_bound_event(observation, id, &self.input.source_event_bindings)
                    .is_some()
            })
        {
            return Ok(());
        }
        let url = match Url::parse(&observation.url) {
            Ok(url) => url,
            Err(_) => return Ok(()),
        };
        let public = url
            .host_str()
            .is_some_and(|host| self.public_hosts.contains(host));
        let credential = cached_regex!(
            r"(?i)^(?:token|access_token|auth|authorization|key|signature|sig|st|x-amz-.+)$",
        )
        .expect("fixed credential pattern");
        let hash_credential = cached_regex!(
            r"(?i)(?:^#|[&?])(?:token|access_token|auth|authorization|key|signature|sig|st|x-amz-[^=]+)=",
        ).expect("fixed fragment credential pattern");
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
            || !public
            || url.query_pairs().any(|(key, _)| credential.is_match(&key))
            || url
                .fragment()
                .is_some_and(|fragment| hash_credential.is_match(&format!("#{fragment}")))
        {
            return Ok(());
        }
        let piratecat_event = observation.source_id == "piratecat"
            && matches!(
                observation.league,
                Some(League::Nfl | League::Nba | League::Nhl | League::Mlb)
            )
            && observation
                .teams
                .as_ref()
                .is_some_and(|teams| teams.iter().all(|name| !name.trim().is_empty()))
            && cached_regex!(r"^piratecat:(\d{4}-\d{2}-\d{2}):[0-9]{1,20}$")
                .unwrap()
                .captures(&observation.id)
                .is_some_and(|identity| {
                    observation.url == crate::listing_json::piratecat_event_url(&identity[1])
                        && observation
                            .kickoff
                            .and_then(chrono::DateTime::<chrono::Utc>::from_timestamp_millis)
                            .is_some_and(|kickoff| {
                                kickoff
                                    .with_timezone(&chrono_tz::America::New_York)
                                    .format("%Y-%m-%d")
                                    .to_string()
                                    == identity[1]
                            })
                });
        let mlbbox_event = observation.source_id == "mlbbox-mlb"
            && observation.league == Some(League::Mlb)
            && observation.parser_version >= 3
            && observation
                .teams
                .as_ref()
                .is_some_and(|teams| teams.iter().all(|name| !name.trim().is_empty()))
            && observation
                .kickoff
                .is_some_and(|at| (946_684_800_000..=4_102_444_800_000).contains(&at))
            && cached_regex!(r"^mlbbox-mlb:[1-9][0-9]{0,19}$")
                .unwrap()
                .is_match(&observation.id)
            && observation.url == url.as_str()
            && url.host_str() == Some("mlbbox.me")
            && url.query().is_none()
            && url.fragment().is_none()
            && cached_regex!(r"^/mlb/[a-z0-9]+(?:-[a-z0-9]+)*-vs-[a-z0-9]+(?:-[a-z0-9]+)*-stream$")
                .unwrap()
                .is_match(url.path());
        let distinct_event = piratecat_event || mlbbox_event;
        let duplicate = if distinct_event {
            self.distinct_events.contains(&observation.id)
        } else {
            self.linked_urls
                .get(&observation.source_id)
                .is_some_and(|urls| urls.contains(url.as_str()))
        };
        if duplicate {
            return Ok(());
        }
        let decision = self.matcher.match_event(
            observation,
            &evidence,
            at,
            self.deadlines.get(&observation.id).copied(),
        );
        let mut result = decision.match_result().clone();
        if observation.source_id != "streameast" {
            result = domain::resolved_live_channel_match(
                observation,
                &result,
                &self.fresh_games,
                self.details.get(&observation.id),
                at,
                false,
            );
        }
        if !self.visible_observation(observation, &result) {
            return Ok(());
        }
        let game_id = result
            .game_id()
            .filter(|id| self.game(id).is_some())
            .map(str::to_owned);
        if stale
            && game_id
                .as_ref()
                .and_then(|id| self.game(id))
                .is_none_or(|game| game.lifecycle != GameLifecycle::Live)
        {
            return Ok(());
        }
        if fallback && let Some(id) = &game_id {
            let seen = if let Some(unresolved) = &self.room_unresolved {
                unresolved
                    .get(id)
                    .is_some_and(|sources| sources.contains(&observation.source_id))
            } else {
                self.game_links.get(id).is_some_and(|links| {
                    links
                        .iter()
                        .any(|link| link["sourceId"] == observation.source_id)
                })
            };
            if seen {
                return Ok(());
            }
        }
        if distinct_event {
            self.distinct_events.insert(observation.id.clone());
        }
        self.linked_urls
            .entry(observation.source_id.clone())
            .or_default()
            .insert(url.to_string());
        if let Some(unresolved) = &self.room_unresolved
            && game_id
                .as_ref()
                .is_none_or(|id| !unresolved.contains_key(id))
        {
            return Ok(());
        }
        let mut evidence = catalog_evidence.unwrap_or_else(|| self.evidence(observation, &result));
        if let (Some(unresolved), Some(id)) = (&mut self.room_unresolved, &game_id) {
            if evidence["kind"] == "pending" {
                unresolved.remove(id);
            } else if let Some(sources) = unresolved.get_mut(id) {
                sources.insert(observation.source_id.clone());
            }
            return Ok(());
        }
        if evidence["kind"] == "collected"
            && let Some(candidates) = game_id.as_deref().and_then(|id| self.candidates.get(id))
            && let Some(ids) = evidence["candidateIds"].as_array_mut()
        {
            ids.retain(|id| {
                let mut matches = candidates.iter().filter(|row| row.row.id == text(id));
                matches
                    .next()
                    .is_none_or(|first| first.eligible || matches.any(|row| row.eligible))
            });
        }
        let league = game_id
            .as_deref()
            .and_then(|id| self.game(id))
            .map(|game| game.league)
            .or(observation.league);
        let freshness = if stale { "stale-live" } else { "fresh" };
        let classification = if game_id.is_none()
            && cached_regex!(r"(?i)\b24\s*(?:/|x|-)\s*7\b")
                .expect("fixed continuous pattern")
                .is_match(&observation.title)
        {
            json!({"kind":"continuous"})
        } else if let Some(league) = league {
            json!({"kind":"league","league":league})
        } else {
            json!({"kind":"other-event"})
        };
        let health = self.link_health(game_id.as_deref(), &observation.source_id, &evidence);
        let mut link = json!({"title":observation.title,"url":url.as_str(),"gameId":game_id,"league":league,"observedAt":observation.observed_at,"freshness":freshness,"evidence":evidence,"health":health,"classification":classification});
        if distinct_event {
            link["observationId"] = json!(observation.id);
        }
        self.links
            .entry(observation.source_id.clone())
            .or_default()
            .push(link);
        if let Some(game_id) = game_id {
            let mut link = json!({
                "sourceId":observation.source_id,"title":observation.title,"url":url.as_str(),
                "observedAt":observation.observed_at,"freshness":freshness
            });
            link["evidence"] = evidence;
            link["health"] = health;
            link["classification"] = classification;
            if distinct_event {
                link["observationId"] = json!(observation.id);
            }
            self.game_links.entry(game_id).or_default().push(link);
            if let Some(detail) = self.details.get(observation.id.as_str())
                && let DetailOutcome::Unresolved { reason, .. } = &detail.result
                && !matches!(reason, MissingPlayerReason::NotYetPublished)
                && let Some(success) = &detail.last_success
                && success.at < detail.at
                && success.at >= at - 86_400_000
                && detail.generation == generation(observation)
                && domain::detail_identity_matches(Some(&success.identity), observation)
                && self
                    .drops
                    .get(&observation.source_id)
                    .is_none_or(|prior| number(&prior["currentAt"]) < detail.at)
            {
                let reason = if matches!(reason, MissingPlayerReason::ParserChanged) {
                    "parser-changed"
                } else {
                    "player-drop"
                };
                self.drops.insert(
                    observation.source_id.clone(),
                    json!({
                        "kind":"attention","reason":reason,"currentAt":detail.at,"currentCount":0,
                        "baselineAt":success.at,"baselineCount":success.count
                    }),
                );
            }
        } else {
            let reasons = self
                .reasons
                .entry(observation.source_id.clone())
                .or_default();
            let reason = public_reason(result.reason().unwrap_or("other"));
            if let Some((_, count)) = reasons.iter_mut().find(|(key, _)| key == reason) {
                *count += 1;
            } else {
                reasons.push((reason.into(), 1));
            }
        }
        Ok(())
    }
}

pub fn source_inventory(input: &Value, room: bool) -> Result<Value, String> {
    #[cfg(test)]
    INVENTORY_DECODES.set(INVENTORY_DECODES.get() + 1);
    let input: InventoryInput = decode(input)?;
    let preparation = Arc::new(GamePreparation::new(&input.games));
    source_inventory_typed(input, room, preparation)
}

pub(super) fn source_inventory_typed(
    input: InventoryInput,
    room: bool,
    preparation: Arc<GamePreparation>,
) -> Result<Value, String> {
    let mut projection = Projection::new(&input, preparation)?;
    if room {
        return projection.room();
    }
    projection.collect_links()?;
    let sources = source_rows(&mut projection)?;
    let mut games = Vec::new();
    for game in &input.games {
        if !projection.visible.contains(&game.id) {
            continue;
        }
        let links = projection.game_links.remove(&game.id).unwrap_or_default();
        let candidates = projection
            .candidates
            .get(game.id.as_str())
            .into_iter()
            .flat_map(|rows| rows.iter())
            .filter(|candidate| candidate.eligible)
            .collect::<Vec<_>>();
        let health = projection.health(&candidates);
        let source_count = links
            .iter()
            .map(|link| text(&link["sourceId"]))
            .collect::<HashSet<_>>()
            .len();
        let current_sources = links
            .iter()
            .filter(|link| link["freshness"] == "fresh")
            .map(|link| text(&link["sourceId"]))
            .collect::<HashSet<_>>();
        let unique = candidates
            .iter()
            .filter(|candidate| {
                candidate
                    .row
                    .source_ids
                    .iter()
                    .any(|id| current_sources.contains(id.as_str()))
                    && matches!(candidate.state, FeedState::Available)
            })
            .map(|candidate| candidate.feed_key())
            .collect::<HashSet<_>>()
            .len();
        let relevant = sources
            .iter()
            .flat_map(|source| rows(&source["scopes"]))
            .filter(|scope| scope["league"] == matching::league_name(game.league))
            .collect::<Vec<_>>();
        let complete = !relevant.is_empty()
            && relevant
                .iter()
                .all(|scope| scope["read"]["kind"] == "complete");
        let feeds = if !candidates.is_empty() {
            acquisition_feeds(&health)
        } else if game.lifecycle == GameLifecycle::Unknown
            || input
                .fresh_game_ids
                .as_ref()
                .is_some_and(|ids| !ids.contains(&game.id))
        {
            json!({"kind":"incomplete","reason":"schedule"})
        } else if complete
            && links
                .iter()
                .all(|link| link["freshness"] == "fresh" && no_published_feed(&link["evidence"]))
        {
            json!({"kind":"no-feeds","checkedAt":relevant.iter().map(|scope|number(&scope["read"]["checkedAt"])).max().unwrap_or(0)})
        } else {
            json!({"kind":"incomplete","reason":if links.is_empty() {"listings"} else {"details"}})
        };
        let free = number(&acquisition_feeds(&health)["discovered"]);
        let working = number(&health["counts"]["available"]);
        let mut source_candidates: BTreeMap<&str, Vec<&CandidateView<'_>>> = BTreeMap::new();
        for candidate in &candidates {
            for source in &candidate.row.source_ids {
                source_candidates.entry(source).or_default().push(candidate);
            }
        }
        let mut source_links: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
        for link in &links {
            let source = text(&link["sourceId"]);
            source_candidates.entry(source).or_default();
            source_links.entry(source).or_default().push(link);
        }
        let game_sources = source_candidates
            .iter()
            .map(|(source, candidates)| {
                let links = source_links
                    .get(source)
                    .map(Vec::as_slice)
                    .unwrap_or_default();
                let mut evidence = grouped_evidence(links);
                if !evidence.is_null() {
                    evidence["health"] = match links {
                        [only] => only["health"].clone(),
                        _ => projection.link_health(Some(&game.id), source, &evidence),
                    };
                }
                let mut row = json!({"sourceId":source});
                row["health"] = projection.health(candidates);
                row["groupedEvidence"] = evidence;
                row
            })
            .collect::<Vec<_>>();
        let mut row = json!({
            "gameId":game.id, "name":game.name, "league":game.league, "date":game.date,
            "feeds":feeds, "sourceCount":source_count, "uniqueFeedCount":unique,
            "freeChoiceCount":free, "workingChoiceCount":working,
            "watchable":watchable(game, &health, input.at)
        });
        row["health"] = health;
        row["sharedRoutes"] = Value::Array(shared_routes(&projection, game, &candidates, &links)?);
        row["candidates"] = projection.summarize(&candidates);
        row["sourceLinks"] = Value::Array(links);
        row["sources"] = Value::Array(game_sources);
        games.push(row);
    }
    let browser_views = |kind: &str, history: &Value| -> Result<Value, String> {
        let mut result = json!({"current":null,"lastComplete":null,"previous":null});
        for key in ["current", "lastComplete", "previous"] {
            let stored = &history[key];
            if stored.is_null() {
                continue;
            }
            let mut scoped = stored.clone();
            let mut visible = Vec::new();
            let mut matcher = SourceEventMatcher::with_preparation(
                Arc::clone(&projection.preparation),
                MatchMode::InventoryLive,
            );
            for event in rows(&stored["catalog"]["events"]) {
                let category = &stored["catalog"]["categories"][text(&event["league"])];
                let observation = event_observation(
                    kind,
                    event,
                    if category["kind"] == "pending" {
                        number(&stored["catalog"]["startedAt"])
                    } else {
                        number(&category["at"])
                    },
                )?;
                let evidence = event_evidence(kind, event, input.at);
                let decision = matcher.match_event(
                    &observation,
                    &evidence,
                    input.at,
                    projection.deadlines.get(&observation.id).copied(),
                );
                if projection.visible_observation(&observation, decision.match_result()) {
                    visible.push(event.clone());
                }
            }
            scoped["catalog"]["events"] = json!(visible);
            result[key] = catalog_view_with_preparation(
                kind,
                &scoped,
                Arc::clone(&projection.preparation),
                input.at,
                &input.source_event_bindings,
                &HashMap::new(),
            )?;
        }
        Ok(result)
    };
    let sportsurge = browser_views("sportsurge-v2", &input.sportsurge_catalog)?;
    let mut streameast = browser_views("streameast", &input.streameast_catalog)?;
    add_retained_details(&mut streameast);
    let overview = overview(&projection, &games);
    let mut snapshot = json!({
        "at":input.at, "revision":input.revision, "windowStartAt":input.at-super::verification_policy().working_recheck_ms,
        "window":domain::feed_window(input.at), "scheduleScopes":input.schedule_scopes,
        "lastDiscoveryAt":input.last_discovery_at,
        "browserCollectorsAvailable":input.browser_collectors_available
    });
    snapshot["sportsurgeV2"] = sportsurge;
    snapshot["streameast"] = streameast;
    snapshot["sources"] = Value::Array(sources);
    snapshot["games"] = Value::Array(games);
    snapshot["overview"] = Value::Array(overview);
    Ok(snapshot)
}

pub fn external_view_call(operation: &str, input: Value) -> Result<Value, String> {
    match operation {
        "sourceInventory" => source_inventory(&input, false),
        "roomSourceInventory" => source_inventory(&input, true),
        "roomSources" => Ok(room_sources(&input)),
        "inventoryCandidateIndexes" => candidate_indexes(&input, false),
        "inventoryEligibleCandidateIndexes" => candidate_indexes(&input, true),
        "streameastCatalogView" => {
            let mut view = catalog_operation(operation, &input)?;
            if !view.is_null() {
                for game in view["games"].as_array_mut().into_iter().flatten() {
                    game["retainedDetail"] = Value::Null;
                }
            }
            Ok(view)
        }
        _ => catalog_operation(operation, &input),
    }
}

fn source_rows(projection: &mut Projection<'_>) -> Result<Vec<Value>, String> {
    let input = projection.input;
    let mut candidates_by_source: HashMap<&str, Vec<&CandidateView<'_>>> = HashMap::new();
    let mut candidates_by_scope: HashMap<(&str, League), Vec<&CandidateView<'_>>> = HashMap::new();
    for candidate in projection.candidates.values().flat_map(|rows| rows.iter()) {
        if !candidate.eligible {
            continue;
        }
        let mut source_ids = HashSet::new();
        for source_id in &candidate.row.source_ids {
            if source_ids.insert(source_id.as_str()) {
                candidates_by_source
                    .entry(source_id)
                    .or_default()
                    .push(candidate);
                if let Some(game) = projection.game(&candidate.row.game_id) {
                    candidates_by_scope
                        .entry((source_id, game.league))
                        .or_default()
                        .push(candidate);
                }
            }
        }
    }
    let mut result = Vec::new();
    for source in &input.sources {
        let links = projection.links.remove(&source.id).unwrap_or_default();
        let mut matched = links
            .iter()
            .filter_map(|link| link["gameId"].as_str())
            .collect::<HashSet<_>>();
        let fresh = links
            .iter()
            .filter(|link| link["freshness"] == "fresh")
            .filter_map(|link| link["gameId"].as_str())
            .collect::<HashSet<_>>();
        let all = candidates_by_source
            .get(source.id.as_str())
            .map(Vec::as_slice)
            .unwrap_or_default();
        matched.extend(all.iter().map(|candidate| candidate.row.game_id.as_str()));
        let health = projection.health(all);
        let free = number(&acquisition_feeds(&health)["discovered"]);
        let working = number(&health["counts"]["available"]);
        let collection_health = collection_health(
            &source.id,
            &input.collection_history,
            projection.drops.get(&source.id),
        );
        let summary = source_summary(
            &source_status(projection, source, None, &links),
            health,
            matched.len(),
            false,
            &collection_health,
            &links.iter().collect::<Vec<_>>(),
        );
        let compatible = all
            .iter()
            .filter(|candidate| {
                fresh.contains(candidate.row.game_id.as_str())
                    && matches!(candidate.state, FeedState::Available)
            })
            .map(|candidate| candidate.feed_key())
            .collect::<HashSet<_>>()
            .len();
        let public_urls = source
            .public_urls
            .clone()
            .unwrap_or_else(|| vec![source.url.clone()]);
        let mut scopes = Vec::new();
        for league in &source.leagues {
            let collection_league = if source.id == "streameast"
                && matches!(league, League::NascarCup | League::NascarTruck)
            {
                League::Motorsport
            } else {
                *league
            };
            let name = matching::league_name(*league);
            let collection_name = matching::league_name(collection_league);
            let category_urls = source
                .public_categories
                .iter()
                .flatten()
                .filter(|category| category.league == *league)
                .map(|category| category.url.clone())
                .collect::<Vec<_>>();
            let browser_url = if source.kind == Some(crate::types::SourceKind::BrowserCatalog) {
                registry()
                    .browser_category(&source.id, collection_league)
                    .map(|category| category.url.clone())
            } else {
                None
            };
            let scope_urls = if !category_urls.is_empty() {
                category_urls
            } else if let Some(url) = browser_url {
                vec![url]
            } else {
                public_urls.clone()
            };
            let scope_links = links
                .iter()
                .filter(|link| {
                    link["freshness"] == "fresh"
                        && (link["league"] == name
                            || link["league"].is_null()
                            || collection_league != *league
                                && link["league"] == collection_name
                                && link["gameId"].is_null())
                })
                .collect::<Vec<_>>();
            let run = if source.id == "sportsurge-v2" {
                &input.sportsurge_catalog["current"]
            } else if source.id == "streameast" {
                &input.streameast_catalog["current"]
            } else {
                &Value::Null
            };
            let mut read = if source.kind == Some(crate::types::SourceKind::Pending) {
                json!({"kind":"incomplete","reason":"unavailable","checkedAt":null})
            } else if source.kind == Some(crate::types::SourceKind::BrowserCatalog) {
                let category = &run["catalog"]["categories"][collection_name];
                if !input.browser_collectors_available {
                    json!({"kind":"incomplete","reason":"unavailable","checkedAt":null})
                } else if category.is_null() || category["kind"] == "pending" {
                    json!({"kind":"incomplete","reason":"pending","checkedAt":null})
                } else if category["kind"] == "failed" {
                    json!({"kind":"incomplete","reason":"failed","checkedAt":category["at"]})
                } else if input.at
                    > browser_category_deadline(
                        &run["catalog"],
                        collection_name,
                        &projection.schedule,
                    )? + 60_000
                {
                    json!({"kind":"incomplete","reason":"stale","checkedAt":category["at"]})
                } else if rows(&run["catalog"]["rejectedGames"])
                    .iter()
                    .any(|event| event["league"] == collection_name)
                    || source.id == "sportsurge-v2"
                        && rows(&run["catalog"]["catalogIssues"])
                            .iter()
                            .any(|event| event["league"] == name)
                {
                    json!({"kind":"incomplete","reason":"partial","checkedAt":category["at"]})
                } else {
                    json!({"kind":"complete","checkedAt":category["at"]})
                }
            } else if let Some(attempt) = projection.attempts.get(&source.id) {
                if matches!(
                    attempt.outcome,
                    SourceOutcome::Parsed | SourceOutcome::Empty
                ) {
                    if input.at > attempt.next_eligible_at.unwrap_or(attempt.at) + 60_000 {
                        json!({"kind":"incomplete","reason":"stale","checkedAt":attempt.at})
                    } else {
                        json!({"kind":"complete","checkedAt":attempt.at})
                    }
                } else {
                    json!({"kind":"incomplete","reason":"failed","checkedAt":attempt.at})
                }
            } else {
                json!({"kind":"incomplete","reason":"pending","checkedAt":null})
            };
            if read["kind"] == "complete"
                && scope_links
                    .iter()
                    .any(|link| link["league"].is_null() || link["gameId"].is_null())
            {
                read = json!({"kind":"incomplete","reason":if scope_links.iter().any(|link|link["evidence"]["kind"]=="unmatched"&&matches!(text(&link["evidence"]["reason"]),"unverified-kickoff"|"unverified-contextual-kickoff")) {"unverified-date"} else {"partial"},"checkedAt":read["checkedAt"]});
            }
            let scope_candidates = candidates_by_scope
                .get(&(source.id.as_str(), *league))
                .map(Vec::as_slice)
                .unwrap_or_default();
            let health = projection.health(scope_candidates);
            let feeds = if !scope_candidates.is_empty() {
                acquisition_feeds(&health)
            } else if read["kind"] == "complete"
                && !scope_links.is_empty()
                && scope_links
                    .iter()
                    .all(|link| !link["gameId"].is_null() && no_published_feed(&link["evidence"]))
            {
                json!({"kind":"no-feeds","checkedAt":read["checkedAt"]})
            } else {
                json!({"kind":"incomplete","reason":if scope_links.is_empty() {"listings"} else {"details"}})
            };
            let summary_links = links
                .iter()
                .filter(|link| {
                    link["classification"]["kind"] == "league"
                        && link["classification"]["league"] == name
                })
                .collect::<Vec<_>>();
            let mut matched = summary_links
                .iter()
                .filter_map(|link| link["gameId"].as_str())
                .collect::<HashSet<_>>();
            matched.extend(
                scope_candidates
                    .iter()
                    .map(|candidate| candidate.row.game_id.as_str()),
            );
            let summary = source_summary(
                &source_status(projection, source, Some(*league), &links),
                health,
                matched.len(),
                false,
                &collection_health,
                &summary_links,
            );
            let mut scope = json!({"league":league,"publicUrls":scope_urls});
            scope["read"] = read;
            scope["eventCount"] = scope_links.len().into();
            scope["feeds"] = feeds;
            scope["summary"] = summary;
            scopes.push(scope);
        }
        let mut row = json!({
            "id":source.id, "name":source.name.clone().unwrap_or_else(||source.id.replace('-', " ")),
            "catalogUrl":source.url, "leagues":source.leagues, "publicUrls":public_urls,
            "pending":source.kind==Some(crate::types::SourceKind::Pending),
            "collectionMode":"compatible-feed-discovery", "lastAttempt":projection.attempts.get(&source.id),
            "listingCount":links.len(), "matchedGameCount":matched.len(),
            "staleListingCount":links.iter().filter(|link|link["freshness"]=="stale-live").count(),
            "compatibleFeedCount":compatible, "freeChoiceCount":free, "workingChoiceCount":working,
            "unmatchedListingCount":links.iter().filter(|link|link["gameId"].is_null()).count(),
            "unmatchedReasons":projection.reasons.get(&source.id).into_iter().flatten()
                .map(|(reason,count)|json!({"reason":reason,"count":count})).collect::<Vec<_>>()
        });
        row["collectionHealth"] = collection_health;
        row["summary"] = summary;
        row["scopes"] = Value::Array(scopes);
        row["links"] = Value::Array(links);
        result.push(row);
    }
    Ok(result)
}

fn collection_health(source: &str, history: &[CollectionAttempt], drop: Option<&Value>) -> Value {
    let mut scopes: Vec<(Option<League>, Vec<&CollectionAttempt>)> = Vec::new();
    for attempt in history.iter().filter(|attempt| attempt.source_id == source) {
        if let Some((_, rows)) = scopes
            .iter_mut()
            .find(|(league, _)| *league == attempt.league)
        {
            rows.push(attempt);
        } else {
            scopes.push((attempt.league, vec![attempt]));
        }
    }
    let mut findings = Vec::new();
    for (_, rows) in &mut scopes {
        rows.sort_by_key(|row| std::cmp::Reverse(row.at));
        let Some(current) = rows.first() else {
            continue;
        };
        let Some(baseline) = rows.iter().find(|row| {
            row.at < current.at && row.outcome == SourceOutcome::Parsed && row.count > 0
        }) else {
            continue;
        };
        let reason = match current.outcome {
            SourceOutcome::ParserChanged => Some("parser-changed"),
            SourceOutcome::Failed => Some("collection-failed"),
            _ => None,
        };
        let mut finding = json!({"kind":if reason.is_some() {"attention"} else {"healthy"},"currentAt":current.at,"currentCount":current.count,"baselineAt":baseline.at,"baselineCount":baseline.count});
        if let Some(reason) = reason {
            finding["reason"] = json!(reason);
        }
        findings.push(finding);
    }
    findings.sort_by_key(|value| std::cmp::Reverse(number(&value["currentAt"])));
    findings
        .iter()
        .find(|value| value["kind"] == "attention")
        .cloned()
        .or_else(|| drop.cloned())
        .or_else(|| findings.first().cloned())
        .unwrap_or_else(|| json!({"kind":"no-baseline"}))
}

fn shared_routes(
    projection: &Projection<'_>,
    game: &Game,
    candidates: &[&CandidateView<'_>],
    links: &[Value],
) -> Result<Vec<Value>, String> {
    let direct = &projection.input.streameast_catalog["current"]["catalog"];
    let surge = &projection.input.sportsurge_catalog["current"]["catalog"];
    let fresh_link = |kind: &str, url: &Value| {
        links.iter().any(|link| {
            link["sourceId"] == kind && link["freshness"] == "fresh" && link["url"] == *url
        })
    };
    let mut result = Vec::new();
    for event in rows(&direct["events"]) {
        if direct["categories"][text(&event["league"])]["kind"] != "collected"
            || event["detail"]["kind"] != "collected"
            || projection.input.at - number(&event["detail"]["at"]) >= 1_800_000
            || !fresh_link("streameast", &event["url"])
        {
            continue;
        }
        for server in rows(&event["detail"]["servers"]) {
            let mut one = event.clone();
            one["detail"]["servers"] = json!([server]);
            let mapped = event_candidates("streameast", &one, &game.id)?;
            let Some(choice) = candidates.iter().find(|candidate| {
                candidate.row.source_ids.iter().any(|id| id == "streameast")
                    && mapped
                        .iter()
                        .any(|row| row.locator == candidate.row.locator)
            }) else {
                continue;
            };
            for candidate in candidates {
                let CandidateLocator::SportsurgeV2 {
                    event_id,
                    provider_id,
                    url,
                    ..
                } = &candidate.row.locator
                else {
                    continue;
                };
                if !candidate
                    .row
                    .source_ids
                    .iter()
                    .any(|id| id == "sportsurge-v2")
                    || url != text(&server["url"])
                {
                    continue;
                }
                let current = rows(&surge["events"]).iter().any(|event| {
                    event["id"] == *event_id
                        && surge["categories"][text(&event["league"])]["kind"] == "collected"
                        && event["detail"]["kind"] == "collected"
                        && projection.input.at - number(&event["detail"]["at"]) < 1_800_000
                        && fresh_link("sportsurge-v2", &event["url"])
                        && rows(&event["detail"]["providers"]).iter().any(|provider| {
                            provider["id"] == *provider_id
                                && provider["observedAt"] == event["detail"]["at"]
                                && provider["destination"]["kind"] == "link"
                                && provider["destination"]["url"] == *url
                        })
                });
                if current {
                    result.push(json!({"id":format!("{}:{}:{}",game.id,choice.row.id,candidate.row.id),"candidateIds":[choice.row.id,candidate.row.id],"sourceIds":["streameast","sportsurge-v2"],"evidence":"same-published-server"}));
                }
            }
        }
    }
    Ok(result)
}

fn add_catalog_links(projection: &mut Projection<'_>) -> Result<(), String> {
    for kind in ["sportsurge-v2", "streameast"] {
        let history = if kind == "sportsurge-v2" {
            &projection.input.sportsurge_catalog
        } else {
            &projection.input.streameast_catalog
        };
        let keys = if kind == "sportsurge-v2"
            && history["current"]["catalog"]["state"]["kind"] == "complete"
        {
            vec!["current"]
        } else {
            vec!["current", "previous", "lastComplete"]
        };
        let mut seen = HashSet::new();
        for (run_index, key) in keys.iter().enumerate() {
            let stored = &history[*key];
            if stored.is_null() {
                continue;
            }
            for event in rows(&stored["catalog"]["events"]) {
                let category = &stored["catalog"]["categories"][text(&event["league"])];
                if kind == "sportsurge-v2" && category["kind"] != "collected" {
                    continue;
                }
                if !seen.insert(
                    text(&event[if kind == "sportsurge-v2" { "url" } else { "id" }]).to_owned(),
                ) {
                    continue;
                }
                let mut observation = event_observation(
                    kind,
                    event,
                    if category["kind"] == "pending" {
                        number(&stored["catalog"]["startedAt"])
                    } else {
                        number(&category["at"])
                    },
                )?;
                let detail = &event["detail"];
                let retry_at = projection
                    .details
                    .get(format!("{kind}:{}", text(&event["url"])).as_str())
                    .filter(|stored| stored.at == number(&detail["at"]))
                    .map(|stored| stored.next_eligible_at)
                    .unwrap_or(
                        number(&detail["at"])
                            + if detail["kind"] == "failed" {
                                300_000
                            } else {
                                1_800_000
                            },
                    );
                let evidence = if detail["kind"] == "pending" {
                    json!({"kind":"pending"})
                } else if projection.room_unresolved.is_some() {
                    Value::Null
                } else if detail["kind"] == "failed" {
                    json!({"kind":"failed","checkedAt":detail["at"],"failure":match text(&detail["reason"]) {"timeout"=>"timed-out","blocked"=>"blocked","rate-limited"=>"rate-limited",_=>"upstream-error"},"retryAt":retry_at})
                } else {
                    let candidates=projection.candidates.values().flat_map(|rows|rows.iter()).filter(|candidate|candidate.row.source_ids.iter().any(|id|id==kind)&&
                        if kind=="sportsurge-v2" {matches!(&candidate.row.locator,CandidateLocator::SportsurgeV2{event_id,..} if *event_id==text(&event["id"]))}
                        else {event_candidates(kind,event,&candidate.row.game_id).is_ok_and(|rows|rows.iter().any(|row|row.locator==candidate.row.locator))}).map(|candidate|&candidate.row.id).collect::<Vec<_>>();
                    if !candidates.is_empty() {
                        json!({"kind":"collected","checkedAt":detail["at"],"candidateIds":candidates})
                    } else {
                        let reason = if kind == "sportsurge-v2" {
                            if rows(&detail["providers"]).is_empty() {
                                "no-published-player"
                            } else {
                                "unsupported-player"
                            }
                        } else if number(&detail["publication"]["unknown"]) > 0
                            || rows(&detail["servers"])
                                .iter()
                                .any(|server| server["availability"]["kind"] == "unknown")
                        {
                            "parser-changed"
                        } else if rows(&detail["servers"])
                            .iter()
                            .any(|server| server["availability"]["kind"] == "free-unsupported")
                        {
                            "unsupported-player"
                        } else if rows(&detail["servers"])
                            .iter()
                            .any(|server| server["availability"]["kind"] == "free-unresolved")
                        {
                            "no-compatible-media"
                        } else if number(&detail["publication"]["premium"]) > 0
                            || rows(&detail["servers"])
                                .iter()
                                .any(|server| server["availability"]["kind"] == "premium")
                        {
                            "paid-only"
                        } else if detail.get("publication").is_some() {
                            "no-published-player"
                        } else {
                            "parser-changed"
                        };
                        json!({"kind":"missing","checkedAt":detail["at"],"reason":reason,"retryAt":retry_at})
                    }
                };
                let mut historical = None;
                if run_index == 0 && observation.kickoff.is_none() {
                    for older in keys.iter().skip(1) {
                        let prior = &history[*older];
                        for old in rows(&prior["catalog"]["events"]) {
                            if old[if kind == "sportsurge-v2" { "url" } else { "id" }]
                                != event[if kind == "sportsurge-v2" { "url" } else { "id" }]
                            {
                                continue;
                            }
                            let category = &prior["catalog"]["categories"][text(&old["league"])];
                            let old_observation = event_observation(
                                kind,
                                old,
                                if category["kind"] == "pending" {
                                    number(&prior["catalog"]["startedAt"])
                                } else {
                                    number(&category["at"])
                                },
                            )?;
                            let pair = |teams: &[String; 2]| {
                                let mut names =
                                    teams.each_ref().map(|name| matching::normalized_name(name));
                                names.sort();
                                names
                            };
                            if old_observation.kickoff.is_some()
                                && old_observation.source_id == observation.source_id
                                && old_observation.url == observation.url
                                && old_observation.league == observation.league
                                && old_observation
                                    .teams
                                    .as_ref()
                                    .zip(observation.teams.as_ref())
                                    .is_some_and(|(a, b)| pair(a) == pair(b))
                            {
                                historical = Some((old_observation, old));
                                break;
                            }
                        }
                        if historical.is_some() {
                            break;
                        }
                    }
                }
                if let Some((old, old_event)) = historical {
                    let mut matcher = SourceEventMatcher::with_preparation(
                        Arc::clone(&projection.preparation),
                        MatchMode::InventoryLive,
                    );
                    let evidence = if kind == "streameast" {
                        event_evidence(kind, old_event, projection.input.at)
                    } else {
                        matching::SourceEventEvidence::default()
                    };
                    let decision = matcher.match_event(
                        &old,
                        &evidence,
                        projection.input.at,
                        projection.deadlines.get(&old.id).copied(),
                    );
                    let live = decision.match_result().game_id().is_some_and(|id| {
                        projection.visible.contains(id)
                            && projection
                                .game(id)
                                .is_some_and(|game| game.lifecycle == GameLifecycle::Live)
                    });
                    let current_valid = kind != "streameast"
                        || matcher
                            .match_event(
                                &old,
                                &event_evidence(kind, event, projection.input.at),
                                projection.input.at,
                                None,
                            )
                            .match_result()
                            .game_id()
                            .is_some_and(|id| {
                                projection.visible.contains(id)
                                    && projection
                                        .game(id)
                                        .is_some_and(|game| game.lifecycle == GameLifecycle::Live)
                            });
                    if live && current_valid {
                        if kind == "sportsurge-v2" {
                            observation.kickoff = old.kickoff;
                            observation.raw_time = old.raw_time;
                        } else {
                            observation = old;
                        }
                    }
                }
                projection.add(
                    &observation,
                    kind == "streameast" && run_index > 0,
                    Some(event_evidence(kind, event, projection.input.at)),
                    Some(evidence),
                    if kind == "sportsurge-v2" {
                        event["id"].as_str()
                    } else {
                        None
                    },
                )?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod fixture_tests {
    use super::*;
    #[test]
    fn browser_scopes_share_one_calendar_without_sharing_their_deadlines() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let mut input: InventoryInput = decode(&corpus["cases"][0]["input"]).unwrap();
        input.visible_game_ids = Some(HashSet::from(["100".into()]));
        input.uncovered_game_ids.insert("100".into());
        input.browser_collectors_available = true;
        input.sources = vec![
            decode(&json!({
                "id":"sportsurge-v2","family":"sportsurge-v2","kind":"browser-catalog",
                "url":"https://v2.sportsurge.net/","leagues":["nfl","nba"]
            }))
            .unwrap(),
        ];
        let checked = input.at - 180_000;
        input.sportsurge_catalog = Arc::new(json!({"current":{"catalog":{
            "events":[], "categories":{
                "nfl":{"kind":"collected","at":checked},
                "nba":{"kind":"collected","at":checked}
            }
        }}}));
        let preparation = Arc::new(GamePreparation::new(&input.games));
        domain::FEED_ELIGIBILITY_READS.set(0);
        let mut projection = Projection::new(&input, preparation).unwrap();
        let sources = source_rows(&mut projection).unwrap();
        assert_eq!(sources[0]["scopes"][0]["read"]["reason"], "stale");
        assert_eq!(sources[0]["scopes"][1]["read"]["kind"], "complete");
        assert_eq!(domain::FEED_ELIGIBILITY_READS.get(), input.games.len());
    }

    #[test]
    fn collected_health_keeps_missing_references_after_deferred_checks() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let mut input: InventoryInput = decode(&corpus["cases"][0]["input"]).unwrap();
        input.availability.insert(
            "gooz:1".into(),
            json!({"kind":"unavailable","checkedAt":20,"retryAt":80,"reason":"upstream"}),
        );
        let evidence = json!({"kind":"collected","checkedAt":10,"candidateIds":["gooz:1","missing","missing"]});
        let preparation = Arc::new(GamePreparation::new(&input.games));
        let projection = Projection::new(&input, Arc::clone(&preparation)).unwrap();
        assert_eq!(
            projection.link_health(Some("100"), "fixture", &evidence),
            json!({"counts":{"available":0,"waiting":0,"queued":0,"active":0,"deferred":0,"scheduled":0,"unavailable":1},"status":{"kind":"pending-collection","count":1},"nextRetryAt":80})
        );
        input.availability.insert("gooz:1".into(), json!({"kind":"checking","progress":{"kind":"deferred","reason":"capacity","retryAt":60}}));
        let projection = Projection::new(&input, Arc::clone(&preparation)).unwrap();
        assert_eq!(
            projection.link_health(Some("100"), "fixture", &evidence)["status"],
            json!({"kind":"deferred","count":1})
        );
        assert_eq!(
            projection.link_health(
                Some("100"),
                "fixture",
                &json!({"kind":"collected","checkedAt":10,"candidateIds":[]})
            )["status"],
            json!({"kind":"no-current-feed"})
        );
        input.availability.insert("gooz:1".into(), json!({"kind":"checking","progress":{"kind":"scheduled","reason":"deadline","retryAt":70}}));
        let projection = Projection::new(&input, preparation).unwrap();
        let health = projection.link_health(
            Some("100"),
            "fixture",
            &json!({"kind":"collected","checkedAt":10,"candidateIds":["gooz:1"]}),
        );
        assert_eq!(health["status"], json!({"kind":"scheduled","count":1}));
        assert_eq!(health["counts"]["scheduled"], 1);
        assert_eq!(health["counts"]["deferred"], 0);
        assert_eq!(health["nextRetryAt"], 70);
    }
    #[test]
    fn room_only_reads_listings_when_they_can_change_pending() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let mut input = corpus["cases"][0]["input"].clone();
        for (availability, pending, visits) in [
            (json!({"kind":"playable"}), false, 0),
            (json!({"kind":"unknown"}), true, 0),
            (
                json!({"kind":"checking","progress":{"kind":"active"}}),
                true,
                0,
            ),
            (
                json!({"kind":"checking","progress":{"kind":"deferred","retryAt":200}}),
                true,
                1,
            ),
            (
                json!({"kind":"unavailable","checkedAt":100,"retryAt":200}),
                true,
                1,
            ),
        ] {
            input["availability"]["gooz:1"] = availability;
            let full = source_inventory(&input, false).unwrap();
            LINK_VISITS.set(0);
            let room = source_inventory(&input, true).unwrap();
            assert_eq!(room, room_sources(&full));
            assert_eq!(room["games"][0]["pending"], pending);
            assert_eq!(LINK_VISITS.get(), visits);
        }
        let mut later = input["observations"][0].clone();
        later["id"] = json!("other");
        input["observations"].as_array_mut().unwrap().push(later);
        let full = source_inventory(&input, false).unwrap();
        LINK_VISITS.set(0);
        let room = source_inventory(&input, true).unwrap();
        assert_eq!(room, room_sources(&full));
        assert_eq!(
            LINK_VISITS.get(),
            1,
            "stop after the last undecided game has pending evidence"
        );
        input["observations"] = json!([]);
        assert_eq!(
            source_inventory(&input, true).unwrap()["games"][0]["pending"],
            false
        );
    }

    #[test]
    fn source_views_skip_expired_history_before_reading_links_and_keep_live_evidence() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let mut input = corpus["cases"][0]["input"].clone();
        let mut row = input["observations"][0].clone();
        let at = input["at"].as_i64().unwrap();
        row["observedAt"] = json!(at - 31 * 60_000);
        row["id"] = json!("live");
        row["url"] = json!("https://fixture.example/live");
        input["observations"]
            .as_array_mut()
            .unwrap()
            .push(row.clone());
        let expected = source_inventory(&input, false).unwrap();
        assert_eq!(expected["sources"][0]["staleListingCount"], 1);
        for number in 0..48 {
            row["id"] = json!(format!("expired:{number}"));
            row["url"] = json!(format!("https://fixture.example/old-{number}"));
            row["kickoff"] = if number % 2 == 0 {
                Value::Null
            } else {
                json!(at - 86_400_000)
            };
            input["observations"]
                .as_array_mut()
                .unwrap()
                .push(row.clone());
        }
        LINK_VISITS.set(0);
        LINK_KICKOFF_READS.set(0);
        assert_eq!(source_inventory(&input, false).unwrap(), expected);
        assert_eq!(LINK_VISITS.get(), 2);
        assert_eq!(
            LINK_KICKOFF_READS.get(),
            1,
            "read the visible live game's kickoff only once"
        );
    }

    #[test]
    fn all_inventory_scopes_check_each_candidate_once() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let input: InventoryInput = decode(&corpus["cases"][0]["input"]).unwrap();
        let mut input = input;
        let source = input.sources[0].clone();
        for index in 0..128 {
            let mut source = source.clone();
            source.id = format!("additional-source-{index}");
            input.sources.push(source);
        }
        let source_count = input.sources.len();
        let candidate_count = input
            .candidates
            .iter()
            .map(|(_, rows)| rows.len())
            .sum::<usize>();
        let preparation = Arc::new(GamePreparation::new(&input.games));
        ELIGIBILITY_READS.set(0);
        let view = source_inventory_typed(input, false, preparation).unwrap();
        let sources = rows(&view["sources"]);
        assert_eq!(sources.len(), source_count);
        assert_eq!(sources[0]["freeChoiceCount"], json!(1));
        assert_eq!(sources.last().unwrap()["freeChoiceCount"], json!(0));
        assert_eq!(ELIGIBILITY_READS.get(), candidate_count);
    }
    #[test]
    fn an_inventory_prepares_each_games_team_aliases_once() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        for (index, case) in corpus["cases"].as_array().unwrap().iter().enumerate() {
            if case["operation"] != "sourceInventory" {
                continue;
            }
            let matchup_count = case["input"]["games"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|game| game.get("home").is_some() && game.get("away").is_some())
                .count();
            matching::alias_preparations(true);
            let actual = external_view_call("sourceInventory", case["input"].clone()).unwrap();
            assert_eq!(actual, case["expected"], "View output {index}");
            assert_eq!(
                matching::alias_preparations(false),
                matchup_count * 2,
                "Repeated game preparation in view {index}"
            );
        }
    }
    #[test]
    fn fixture_callbacks_only_receive_visible_and_then_eligible_candidates() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let mut input = corpus["cases"][0]["input"].clone();
        let mut hidden = input["candidates"][0][1][0].clone();
        hidden["gameId"] = json!("hidden");
        input["candidates"]
            .as_array_mut()
            .unwrap()
            .push(json!(["hidden", [hidden]]));
        assert_eq!(candidate_indexes(&input, false).unwrap(), json!([[0, 0]]));
        input["eligibility"] = json!({"[\"100\",\"gooz:1\"]":false});
        assert_eq!(candidate_indexes(&input, true).unwrap(), json!([]));
    }
    #[test]
    fn frozen_typescript_views() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        for (index, case) in corpus["cases"].as_array().unwrap().iter().enumerate() {
            let actual =
                external_view_call(case["operation"].as_str().unwrap(), case["input"].clone())
                    .unwrap_or_else(|error| panic!("View case {index}: {error}"));
            assert_eq!(
                actual, case["expected"],
                "View case {index}, {}",
                case["operation"]
            );
        }
    }
}
