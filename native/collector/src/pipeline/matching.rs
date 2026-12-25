//! Schedule and source-event matching.
use super::{domain::feed_eligible, model::*};
pub use crate::identity::{
    combat_card_title, wrestling_event_key, wrestling_promotion, wrestling_show_key,
};
use crate::identity::{combat_titles_match, race_session_in_title};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
};

#[cfg(test)]
thread_local! {
    pub(super) static EVENT_MATCHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static ALIAS_PREPARATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static INDEX_PREPARATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
#[cfg(test)]
pub(super) fn index_preparations(reset: bool) -> usize {
    INDEX_PREPARATIONS.with(|counter| {
        if reset {
            counter.replace(0)
        } else {
            counter.get()
        }
    })
}
#[cfg(test)]
pub(super) fn alias_preparations(reset: bool) -> usize {
    ALIAS_PREPARATIONS.with(|counter| {
        if reset {
            counter.replace(0)
        } else {
            counter.get()
        }
    })
}

pub use crate::identity::normalized_name;
use crate::identity::{AliasOwners, alias_key, catalog};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MatchMode {
    #[default]
    Current,
    InventoryLive,
}

struct PreparedMatchup {
    index: usize,
    home: HashSet<String>,
    away: HashSet<String>,
    home_id: String,
    away_id: String,
}
struct MatchupAliases {
    home: HashSet<String>,
    away: HashSet<String>,
    home_id: String,
    away_id: String,
}
struct CachedMatch {
    observation: Observation,
    future: bool,
    stale: bool,
    result: Match,
}

type MatcherIndex = HashMap<(MatchMode, Option<Vec<League>>), Arc<ObservationMatcher>>;

pub struct GamePreparation {
    games: Vec<Game>,
    matchups: Vec<Option<MatchupAliases>>,
    owners: Arc<AliasOwners>,
    references: HashMap<crate::types::ProviderEventRef, Vec<usize>>,
    indexes: Mutex<MatcherIndex>,
    matches: Mutex<HashMap<MatchMode, HashMap<String, CachedMatch>>>,
}
impl GamePreparation {
    pub fn new(games: &[Game]) -> Self {
        let matchups: Vec<_> = games
            .iter()
            .map(|game| {
                game.home()
                    .zip(game.away())
                    .map(|(home, away)| MatchupAliases {
                        home: aliases(game, home),
                        away: aliases(game, away),
                        home_id: team_id(game, home),
                        away_id: team_id(game, away),
                    })
            })
            .collect();
        let mut owners = AliasOwners::default();
        for (game, pair) in games.iter().zip(&matchups) {
            if let Some(pair) = pair {
                for (id, names) in [(&pair.home_id, &pair.home), (&pair.away_id, &pair.away)] {
                    for name in names {
                        owners.add(alias_key(game.league, name), id);
                    }
                }
            }
        }
        let mut references: HashMap<crate::types::ProviderEventRef, Vec<usize>> = HashMap::new();
        for (index, game) in games.iter().enumerate() {
            for reference in [&game.event_ref, &game.session_ref].into_iter().flatten() {
                let indexes = references.entry(reference.clone()).or_default();
                if !indexes.contains(&index) {
                    indexes.push(index);
                }
            }
        }
        Self {
            indexes: Mutex::new(HashMap::new()),
            matches: Mutex::new(HashMap::new()),
            references,
            owners: Arc::new(owners),
            games: games.to_vec(),
            matchups,
        }
    }
    pub fn games(&self) -> &[Game] {
        &self.games
    }
    fn index(&self, mode: MatchMode, leagues: Option<&[League]>) -> Arc<ObservationMatcher> {
        let scope = leagues.map(|leagues| {
            let mut scope = leagues.to_vec();
            scope.sort_unstable();
            scope.dedup();
            scope
        });
        let mut indexes = self.indexes.lock().expect("matching index cache poisoned");
        Arc::clone(indexes.entry((mode, scope.clone())).or_insert_with(|| {
            Arc::new(ObservationMatcher::with_preparation(
                self,
                mode,
                scope.as_deref(),
            ))
        }))
    }
}
#[test]
fn preparing_an_empty_schedule_borrows_known_college_aliases() {
    let key = alias_key(League::Ncaaf, "alabama");
    let official = catalog().owners.get(&key).unwrap();
    let schedule = GamePreparation::new(&[]);
    let scheduled = schedule.owners.get(&key).unwrap();
    assert!(
        std::ptr::eq(official, scheduled),
        "copied an unchanged catalog entry"
    );
}

pub struct ObservationMatcher {
    games: Vec<Game>,
    leagues: Vec<League>,
    mode: MatchMode,
    prepared: Vec<PreparedMatchup>,
    home_by_alias: HashMap<String, Vec<usize>>,
    away_by_alias: HashMap<String, Vec<usize>>,
    live_owners: Arc<AliasOwners>,
    college_by_team: HashMap<String, Vec<usize>>,
}
fn team_id(game: &Game, team: &Team) -> String {
    crate::identity::team_id(game.league, team)
}
pub fn league_name(league: League) -> &'static str {
    match league {
        League::Nfl => "nfl",
        League::Ncaaf => "ncaaf",
        League::Nba => "nba",
        League::Wnba => "wnba",
        League::Nhl => "nhl",
        League::Mlb => "mlb",
        League::F1 => "f1",
        League::NascarCup => "nascar-cup",
        League::NascarTruck => "nascar-truck",
        League::Motogp => "motogp",
        League::Motorsport => "motorsport",
        League::Ufc => "ufc",
        League::Boxing => "boxing",
        League::Wwe => "wwe",
        League::Tna => "tna",
        League::Aew => "aew",
        League::Wrestling => "wrestling",
    }
}
fn aliases(game: &Game, team: &Team) -> HashSet<String> {
    #[cfg(test)]
    ALIAS_PREPARATIONS.set(ALIAS_PREPARATIONS.get() + 1);
    crate::identity::aliases(game, team)
}
fn rejected(reason: &str, ids: Vec<String>) -> Match {
    Match::Unmatched {
        reason: reason.into(),
        possible_game_ids: ids,
    }
}
fn matched(game: &Game) -> Match {
    Match::Matched {
        game_id: game.id.clone(),
    }
}
pub(super) fn stale(observation: &Observation, now: i64, fresh_until: Option<i64>) -> bool {
    now > fresh_until
        .unwrap_or(0)
        .max(observation.observed_at + 30 * 60_000)
}

impl ObservationMatcher {
    pub fn new(games: &[Game], mode: MatchMode) -> Self {
        Self::with_preparation(&GamePreparation::new(games), mode, None)
    }
    fn with_preparation(
        preparation: &GamePreparation,
        mode: MatchMode,
        leagues: Option<&[League]>,
    ) -> Self {
        #[cfg(test)]
        INDEX_PREPARATIONS.set(INDEX_PREPARATIONS.get() + 1);
        let selected: Vec<_> = preparation
            .games
            .iter()
            .enumerate()
            .filter(|(_, game)| leagues.is_none_or(|leagues| leagues.contains(&game.league)))
            .collect();
        let games: Vec<_> = selected.iter().map(|(_, game)| (*game).clone()).collect();
        let pairs: Vec<_> = selected
            .iter()
            .map(|(index, _)| preparation.matchups[*index].as_ref())
            .collect();
        let live_owners = preparation.owners.clone();
        let mut leagues: Vec<_> = games.iter().map(|game| game.league).collect();
        leagues.sort_unstable();
        leagues.dedup();
        let mut matcher = Self {
            games: games.clone(),
            leagues,
            mode,
            prepared: Vec::new(),
            home_by_alias: HashMap::new(),
            away_by_alias: HashMap::new(),
            live_owners,
            college_by_team: HashMap::new(),
        };
        for (index, game) in games.iter().enumerate() {
            let (Some(home), Some(away)) = (game.home(), game.away()) else {
                continue;
            };
            let pair = pairs[index].expect("matchup aliases follow matchup games");
            let clean = |names: &HashSet<String>, owner: &String| {
                names
                    .iter()
                    .filter(|name| {
                        let live = matcher
                            .live_owners
                            .get(&format!("{}:{name}", league_name(game.league)));
                        live.is_none_or(|owners| owners.len() == 1 && owners.contains(owner))
                    })
                    .cloned()
                    .collect::<HashSet<_>>()
            };
            let row = PreparedMatchup {
                index,
                home: clean(&pair.home, &pair.home_id),
                away: clean(&pair.away, &pair.away_id),
                home_id: pair.home_id.clone(),
                away_id: pair.away_id.clone(),
            };
            let p = matcher.prepared.len();
            for alias in &row.home {
                matcher
                    .home_by_alias
                    .entry(alias.clone())
                    .or_default()
                    .push(p);
            }
            for alias in &row.away {
                matcher
                    .away_by_alias
                    .entry(alias.clone())
                    .or_default()
                    .push(p);
            }
            if home.id.is_some() && away.id.is_some() {
                matcher
                    .college_by_team
                    .entry(row.home_id.clone())
                    .or_default()
                    .push(p);
                if row.away_id != row.home_id {
                    matcher
                        .college_by_team
                        .entry(row.away_id.clone())
                        .or_default()
                        .push(p);
                }
            }
            matcher.prepared.push(row);
        }
        matcher
    }

    fn anchored(&self, league: League, anchor: &str, other: &str) -> Vec<usize> {
        let (Some(owners), Some(other_owners)) = (
            self.live_owners.get(&alias_key(league, anchor)),
            self.live_owners.get(&alias_key(league, other)),
        ) else {
            return vec![];
        };
        if owners.len() != 1
            || other_owners.len() <= 1
            || catalog().owners.get(&alias_key(league, anchor)) != Some(owners)
        {
            return vec![];
        }
        let owner = owners.iter().next().unwrap();
        self.college_by_team
            .get(owner)
            .into_iter()
            .flatten()
            .copied()
            .filter(|p| {
                let row = &self.prepared[*p];
                row.home_id == *owner && other_owners.contains(&row.away_id)
                    || row.away_id == *owner && other_owners.contains(&row.home_id)
            })
            .collect()
    }

    pub fn match_observation(
        &self,
        observation: &Observation,
        now: i64,
        fresh_until: Option<i64>,
    ) -> Match {
        if crate::identity::non_live_title(&observation.title) {
            return rejected("unknown-teams", vec![]);
        }
        if observation
            .league
            .zip(observation.sport)
            .is_some_and(|(l, s)| crate::identity::sport(l) != s)
        {
            return rejected("conflicting-scope", vec![]);
        }
        if observation.league.is_some_and(is_motorsports_league) {
            return match_race(observation, &self.games, now, self.mode, fresh_until);
        }
        if observation.league.is_some_and(is_combat_league) {
            return match_combat(observation, &self.games, now, self.mode, fresh_until);
        }
        if observation.league.is_some_and(is_wrestling_league) {
            return match_wrestling(observation, &self.games, now, self.mode, fresh_until);
        }
        let Some(teams) = &observation.teams else {
            return rejected("not-a-matchup", vec![]);
        };
        let is_stale = stale(observation, now, fresh_until);
        if observation.observed_at > now + 60_000 || is_stale && self.mode == MatchMode::Current {
            return rejected("stale-observation", vec![]);
        }
        let [first, second] = teams
            .each_ref()
            .map(|team| crate::identity::participant_name(observation.league, team));
        if first.is_empty() || second.is_empty() || first == second {
            return rejected("not-a-matchup", vec![]);
        }
        let mut strict = Vec::new();
        for (p, other) in self
            .home_by_alias
            .get(&first)
            .into_iter()
            .flatten()
            .map(|p| (*p, &self.prepared[*p].away))
            .chain(
                self.away_by_alias
                    .get(&first)
                    .into_iter()
                    .flatten()
                    .map(|p| (*p, &self.prepared[*p].home)),
            )
        {
            let row = &self.prepared[p];
            if observation
                .league
                .is_none_or(|league| self.games[row.index].league == league)
                && observation.sport.is_none_or(|sport| {
                    sport == crate::identity::sport(self.games[row.index].league)
                })
                && other.contains(&second)
                && !strict.contains(&p)
            {
                strict.push(p)
            }
        }
        strict.sort_unstable_by_key(|p| self.prepared[*p].index);
        let mut contextual = Vec::new();
        let scope = observation
            .league
            .as_ref()
            .map_or(self.leagues.as_slice(), std::slice::from_ref);
        for &league in scope {
            if observation
                .sport
                .is_none_or(|v| v == crate::identity::sport(league))
            {
                contextual.extend(self.anchored(league, &first, &second));
                contextual.extend(self.anchored(league, &second, &first));
            }
        }
        contextual.sort_unstable_by_key(|p| self.prepared[*p].index);
        contextual.dedup();
        let mut possible = Vec::new();
        for p in strict.iter().chain(&contextual) {
            if !possible
                .iter()
                .any(|previous: &&Game| previous.id == self.games[self.prepared[*p].index].id)
            {
                possible.push(&self.games[self.prepared[*p].index]);
            }
        }
        let count = possible.len();
        let mut publication = crate::identity::Publication::from(observation);
        publication.kickoff = None;
        possible.retain(|game| {
            crate::identity::compare_with_owners(
                &crate::identity::EventIdentity::from_game(game),
                &publication,
                &self.live_owners,
            ) != crate::identity::Comparison::Conflicting
        });
        if count > 0 && possible.is_empty() {
            return rejected("conflicting-publication", vec![]);
        }
        let ids = possible.iter().map(|game| game.id.clone()).collect();
        let Some(kickoff) = observation.kickoff else {
            return rejected(
                if possible.is_empty() {
                    "unknown-teams"
                } else if possible.len() == 1 && possible[0].lifecycle == GameLifecycle::Final {
                    "finished-game"
                } else if !contextual.is_empty() {
                    "unverified-contextual-kickoff"
                } else {
                    "unverified-kickoff"
                },
                ids,
            );
        };
        let dated: Vec<_> = possible
            .iter()
            .filter(|game| {
                game.kickoff()
                    .is_some_and(|date| (date - kickoff).abs() <= 3 * 60 * 60_000)
            })
            .copied()
            .collect();
        if dated.len() != 1 {
            return rejected(
                if !dated.is_empty() {
                    "ambiguous-matchup"
                } else if !possible.is_empty() {
                    "conflicting-date"
                } else {
                    "unknown-teams"
                },
                ids,
            );
        }
        if crate::identity::compare_with_owners(
            &crate::identity::EventIdentity::from_game(dated[0]),
            &observation.into(),
            &self.live_owners,
        ) == crate::identity::Comparison::Conflicting
        {
            return rejected("conflicting-publication", vec![]);
        }
        finish(dated[0], is_stale)
    }
}
fn finish(game: &Game, is_stale: bool) -> Match {
    if is_stale && game.lifecycle != GameLifecycle::Live {
        return rejected("stale-observation", vec![game.id.clone()]);
    }
    if game.lifecycle == GameLifecycle::Final {
        return rejected("finished-game", vec![game.id.clone()]);
    }
    matched(game)
}
pub fn match_observation(observation: &Observation, games: &[Game], now: i64) -> Match {
    ObservationMatcher::new(games, MatchMode::Current).match_observation(observation, now, None)
}
pub fn detail_candidate_game_ids(result: &Match) -> &[String] {
    match result {
        Match::Matched { game_id } => std::slice::from_ref(game_id),
        Match::Unmatched {
            reason,
            possible_game_ids,
        } if matches!(
            reason.as_str(),
            "unverified-kickoff" | "unverified-contextual-kickoff" | "unverified-race"
        ) =>
        {
            possible_game_ids
        }
        _ => &[],
    }
}

fn match_wrestling(
    observation: &Observation,
    games: &[Game],
    now: i64,
    mode: MatchMode,
    fresh: Option<i64>,
) -> Match {
    let is_stale = stale(observation, now, fresh);
    if observation.observed_at > now + 60_000 || is_stale && mode == MatchMode::Current {
        return rejected("stale-observation", vec![]);
    }
    let (Some(kickoff), Some(league)) = (observation.kickoff, observation.league) else {
        return rejected("unverified-kickoff", vec![]);
    };
    if observation.teams.is_some() || !is_wrestling_league(league) {
        return rejected("unverified-kickoff", vec![]);
    }
    let (Some(key), Some(show)) = (
        wrestling_event_key(league, &observation.title, kickoff),
        wrestling_show_key(league, &observation.title),
    ) else {
        return rejected("unknown-teams", vec![]);
    };
    let same: Vec<_> = games
        .iter()
        .filter(|game| {
            game.wrestling().is_some()
                && game.league == league
                && wrestling_show_key(game.league, &game.name).as_deref() == Some(&show)
        })
        .collect();
    let dated: Vec<_> = same
        .iter()
        .filter(|game| {
            game.kickoff().is_some_and(|date| {
                wrestling_event_key(game.league, &game.name, date).as_deref() == Some(&key)
                    && (date - kickoff).abs() <= 90 * 60_000
            })
        })
        .copied()
        .collect();
    if dated.len() != 1 {
        let conflicts: Vec<_> = same
            .iter()
            .filter(|game| {
                game.kickoff().is_some_and(|date| {
                    wrestling_event_key(game.league, &game.name, date).as_deref() == Some(&key)
                        || (date - kickoff).abs() <= 90 * 60_000
                })
            })
            .copied()
            .collect();
        return rejected(
            if !dated.is_empty() {
                "ambiguous-matchup"
            } else if !conflicts.is_empty() {
                "conflicting-date"
            } else {
                "unknown-teams"
            },
            if !dated.is_empty() { dated } else { conflicts }
                .iter()
                .map(|game| game.id.clone())
                .collect(),
        );
    }
    finish(dated[0], is_stale)
}

fn match_combat(
    observation: &Observation,
    games: &[Game],
    now: i64,
    mode: MatchMode,
    fresh: Option<i64>,
) -> Match {
    let is_stale = stale(observation, now, fresh);
    if observation.observed_at > now + 60_000 || is_stale && mode == MatchMode::Current {
        return rejected("stale-observation", vec![]);
    }
    let Some(kickoff) = observation.kickoff else {
        return rejected("unverified-kickoff", vec![]);
    };
    let same: Vec<_> = games
        .iter()
        .filter(|game| {
            game.combat().is_some()
                && Some(game.league) == observation.league
                && combat_titles_match(&observation.title, &game.name)
        })
        .collect();
    let segment = combat_card_title(&observation.title).1;
    let dated: Vec<_> = same
        .iter()
        .filter(|game| {
            let window = if observation.league == Some(League::Ufc) {
                if segment.is_some() || combat_card_title(&game.name).1.is_some() {
                    4 * 60 * 60_000
                } else {
                    3 * 60 * 60_000
                }
            } else {
                90 * 60_000
            };
            game.kickoff()
                .is_some_and(|date| (date - kickoff).abs() <= window)
        })
        .copied()
        .collect();
    if dated.len() != 1 {
        return rejected(
            if !dated.is_empty() {
                "ambiguous-matchup"
            } else if !same.is_empty() {
                "conflicting-date"
            } else {
                "unknown-teams"
            },
            if !dated.is_empty() { dated } else { same }
                .iter()
                .map(|game| game.id.clone())
                .collect(),
        );
    }
    finish(dated[0], is_stale)
}
fn match_race(
    observation: &Observation,
    games: &[Game],
    now: i64,
    mode: MatchMode,
    fresh: Option<i64>,
) -> Match {
    let is_stale = stale(observation, now, fresh);
    if observation.observed_at > now + 60_000 || is_stale && mode == MatchMode::Current {
        return rejected("stale-observation", vec![]);
    }
    if observation.teams.is_some() {
        return rejected("unverified-race", vec![]);
    }
    let conflicting = match observation.league {
        Some(League::NascarCup) => {
            cached_regex!(r"(?i)\b(?:nascar\s+(?:truck|xfinity)\s+series|motogp|formula\s*1|f1)\b")
                .unwrap()
                .is_match(&observation.title)
        }
        Some(League::NascarTruck) => {
            cached_regex!(r"(?i)\b(?:nascar\s+(?:cup|xfinity)\s+series|motogp|formula\s*1|f1)\b")
                .unwrap()
                .is_match(&observation.title)
        }
        _ => false,
    };
    if conflicting {
        return rejected("unknown-race", vec![]);
    }
    let title = normalized_name(&observation.title);
    let track = if observation.league == Some(League::Motorsport) {
        Some(normalized_name(
            &cached_regex!(r"(?i)\s+vs\s+live$")
                .unwrap()
                .replace(&observation.title, ""),
        ))
    } else {
        None
    };
    let possible: Vec<_> = games
        .iter()
        .filter(|game| {
            let Some(race) = game.race() else {
                return false;
            };
            let nascar = matches!(game.league, League::NascarCup | League::NascarTruck);
            let unspecified = nascar
                && track.as_ref().is_some_and(|title| {
                    ["Motor Speedway", "Raceway"].iter().any(|suffix| {
                        *title == normalized_name(&format!("NASCAR {} {suffix}", race.round))
                            || *title == normalized_name(&format!("{} {suffix}", race.round))
                    })
                });
            (Some(game.league) == observation.league || unspecified)
                && title.contains(&normalized_name(&race.round))
                && race_session_in_title(&observation.title, &race.session, game.league)
        })
        .collect();
    let Some(kickoff) = observation.kickoff else {
        return rejected(
            "unverified-race",
            if matches!(
                observation.league,
                Some(League::NascarCup | League::NascarTruck)
            ) {
                possible.iter().map(|game| game.id.clone()).collect()
            } else {
                vec![]
            },
        );
    };
    let dated: Vec<_> = possible
        .iter()
        .filter(|game| {
            game.kickoff().is_some_and(|date| {
                (date - kickoff).abs()
                    <= if matches!(game.league, League::NascarCup | League::NascarTruck) {
                        90 * 60_000
                    } else {
                        20 * 60_000
                    }
            })
        })
        .copied()
        .collect();
    if dated.len() != 1 {
        return rejected(
            if !dated.is_empty() {
                "ambiguous-race"
            } else {
                "unknown-race"
            },
            dated.iter().map(|game| game.id.clone()).collect(),
        );
    }
    finish(dated[0], is_stale)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum UndatedEvidence {
    #[default]
    None,
    PublishedListing,
    LiveClaim,
    RetainedLiveDetail,
}
#[derive(Clone, Debug, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SourceEventEvidence {
    pub undated: UndatedEvidence,
    pub external_game_id: Option<String>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum SourceEventDecision {
    Matched {
        game_id: String,
        #[serde(rename = "match")]
        match_result: Match,
    },
    Possible {
        game_ids: Vec<String>,
        reason: String,
        #[serde(rename = "match")]
        match_result: Match,
    },
    Rejected {
        reason: String,
        #[serde(rename = "match")]
        match_result: Match,
    },
}
impl SourceEventDecision {
    pub fn match_result(&self) -> &Match {
        match self {
            Self::Matched { match_result, .. }
            | Self::Possible { match_result, .. }
            | Self::Rejected { match_result, .. } => match_result,
        }
    }
}
fn listing_source(source_id: &str) -> Option<&'static ListingSource> {
    static REGISTRY: OnceLock<crate::registry::SourceRegistry> = OnceLock::new();
    REGISTRY
        .get_or_init(|| {
            crate::registry::SourceRegistry::parse(include_str!(
                "../../../../lib/football/source-registry.json"
            ))
            .expect("committed registry")
        })
        .get(source_id)
}
pub fn source_coverage(source_id: &str) -> &'static [League] {
    listing_source(source_id)
        .map(|source| source.leagues.as_slice())
        .unwrap_or(&[])
}
pub fn listing_event_evidence(source_id: &str) -> SourceEventEvidence {
    SourceEventEvidence {
        undated: if listing_source(source_id)
            .is_some_and(|source| source.undated_listing_evidence.is_some())
        {
            UndatedEvidence::PublishedListing
        } else {
            UndatedEvidence::None
        },
        external_game_id: None,
    }
}
pub struct SourceEventMatcher {
    preparation: Arc<GamePreparation>,
    mode: MatchMode,
    prepared: HashMap<Vec<League>, Arc<ObservationMatcher>>,
}
impl SourceEventMatcher {
    pub fn new(games: &[Game], mode: MatchMode) -> Self {
        Self::with_preparation(Arc::new(GamePreparation::new(games)), mode)
    }
    pub fn with_preparation(preparation: Arc<GamePreparation>, mode: MatchMode) -> Self {
        Self {
            preparation,
            mode,
            prepared: HashMap::new(),
        }
    }
    fn schedule_match(
        &mut self,
        observation: &Observation,
        now: i64,
        fresh_until: Option<i64>,
    ) -> Match {
        let future = observation.observed_at > now + 60_000;
        let expired = stale(observation, now, fresh_until);
        let mut matches = self
            .preparation
            .matches
            .lock()
            .expect("schedule matches poisoned");
        let cache = matches.entry(self.mode).or_default();
        if let Some(entry) = cache.get_mut(&observation.id)
            && entry.future == future
            && entry.stale == expired
        {
            // Collection time affects schedule matching only through the two freshness checks above.
            entry.observation.observed_at = observation.observed_at;
            if entry.observation == *observation {
                return entry.result.clone();
            }
        }
        #[cfg(test)]
        EVENT_MATCHES.set(EVENT_MATCHES.get() + 1);
        let declared = source_coverage(&observation.source_id);
        let mut leagues = if !declared.is_empty() {
            declared.to_vec()
        } else if let Some(league) = observation.league {
            vec![league]
        } else {
            self.preparation
                .games
                .iter()
                .map(|game| game.league)
                .collect()
        };
        leagues.retain(|league| {
            observation
                .league
                .is_none_or(|l| crate::identity::league_compatible(l, *league))
                && observation
                    .sport
                    .is_none_or(|s| s == crate::identity::sport(*league))
        });
        let result = if let Some(reference) = &observation.event_ref {
            let mut resolved = Vec::new();
            let mut possible = Vec::new();
            let mut reason = "conflicting-game-id";
            for index in self
                .preparation
                .references
                .get(reference)
                .into_iter()
                .flatten()
            {
                let game = &self.preparation.games[*index];
                if !leagues.contains(&game.league) {
                    continue;
                }
                let expected = crate::identity::EventIdentity::from_game(game);
                let publication = crate::identity::Publication::from(observation);
                if expected.date_conflicts(&publication) {
                    reason = "conflicting-date";
                    continue;
                }
                let comparison = crate::identity::compare_with_owners(
                    &expected,
                    &publication,
                    &self.preparation.owners,
                );
                if comparison == crate::identity::Comparison::Conflicting {
                    reason = "conflicting-publication";
                    continue;
                }
                if comparison == crate::identity::Comparison::Unknown
                    && self.preparation.games.iter().any(|other| {
                        if other.league != game.league {
                            return false;
                        }
                        let mut evidence = publication.clone();
                        evidence.event_ref = None;
                        crate::identity::compare_with_owners(
                            &crate::identity::EventIdentity::from_game(other),
                            &evidence,
                            &self.preparation.owners,
                        ) == crate::identity::Comparison::Matches
                    })
                {
                    reason = "conflicting-publication";
                    continue;
                }
                if future || expired && self.mode == MatchMode::Current {
                    reason = "stale-observation";
                    continue;
                }
                if game.lifecycle == GameLifecycle::Final {
                    reason = "finished-game";
                    continue;
                }
                if observation.kickoff.is_none() {
                    possible.push(game.id.clone());
                    continue;
                }
                match finish(game, expired) {
                    Match::Matched { .. } => resolved.push(game),
                    Match::Unmatched { reason: r, .. } => {
                        reason = if r == "finished-game" {
                            "finished-game"
                        } else {
                            "stale-observation"
                        }
                    }
                }
            }
            if resolved.len() == 1 {
                matched(resolved[0])
            } else if resolved.len() > 1 {
                rejected(
                    "ambiguous-matchup",
                    resolved.iter().map(|g| g.id.clone()).collect(),
                )
            } else if !possible.is_empty() {
                rejected("unverified-kickoff", possible)
            } else {
                rejected(reason, vec![])
            }
        } else {
            leagues.sort_unstable();
            leagues.dedup();
            let matcher = self
                .prepared
                .entry(leagues)
                .or_insert_with_key(|scope| self.preparation.index(self.mode, Some(scope)));
            matcher.match_observation(observation, now, fresh_until)
        };
        if cache.len() < 10_000 || cache.contains_key(&observation.id) {
            cache.insert(
                observation.id.clone(),
                CachedMatch {
                    observation: observation.clone(),
                    future,
                    stale: expired,
                    result: result.clone(),
                },
            );
        }
        result
    }

    pub fn match_event(
        &mut self,
        observation: &Observation,
        evidence: &SourceEventEvidence,
        now: i64,
        fresh_until: Option<i64>,
    ) -> SourceEventDecision {
        // Provider evidence and live windows can change independently of the schedule.
        let mut result = self.schedule_match(observation, now, fresh_until);
        let fresh = (now - observation.observed_at < 30 * 60_000
            || fresh_until.is_some_and(|until| now <= until))
            && observation.observed_at <= now + 60_000;
        if let Match::Unmatched {
            reason,
            possible_game_ids,
        } = &result
            && observation.kickoff.is_none()
            && reason == "unverified-kickoff"
            && possible_game_ids.len() == 1
            && (matches!(evidence.undated, UndatedEvidence::RetainedLiveDetail) || fresh)
            && let Some(game) = self
                .preparation
                .games
                .iter()
                .find(|game| game.id == possible_game_ids[0])
        {
            let eligible = match evidence.undated {
                UndatedEvidence::PublishedListing => feed_eligible(game, now),
                UndatedEvidence::RetainedLiveDetail => {
                    (game.lifecycle == GameLifecycle::Live || fresh) && feed_eligible(game, now)
                }
                UndatedEvidence::LiveClaim => {
                    feed_eligible(game, now)
                        && game
                            .kickoff()
                            .is_some_and(|date| (date - now).abs() <= 30 * 60_000)
                }
                UndatedEvidence::None => false,
            };
            if game.lifecycle != GameLifecycle::Final
                && observation.league == Some(game.league)
                && eligible
            {
                result = matched(game)
            }
        }
        if let Some(expected) = &evidence.external_game_id {
            match &result {
                Match::Matched { game_id } if game_id != expected => {
                    result = rejected("conflicting-game-id", vec![game_id.clone()])
                }
                Match::Unmatched {
                    possible_game_ids, ..
                } if !possible_game_ids.is_empty() && !possible_game_ids.contains(expected) => {
                    result = rejected("conflicting-game-id", possible_game_ids.clone())
                }
                _ => {}
            }
        }
        match &result {
            Match::Matched { game_id } => SourceEventDecision::Matched {
                game_id: game_id.clone(),
                match_result: result,
            },
            Match::Unmatched {
                reason,
                possible_game_ids,
            } if !possible_game_ids.is_empty()
                && reason != "finished-game"
                && reason != "conflicting-game-id" =>
            {
                SourceEventDecision::Possible {
                    game_ids: possible_game_ids.clone(),
                    reason: reason.clone(),
                    match_result: result,
                }
            }
            Match::Unmatched { reason, .. } => SourceEventDecision::Rejected {
                reason: reason.clone(),
                match_result: result,
            },
        }
    }
}
pub struct FinishedGameMatcher {
    preparation: Arc<GamePreparation>,
    final_ids: HashSet<String>,
    kickoffs: Vec<i64>,
    matcher: OnceLock<Arc<ObservationMatcher>>,
}
impl FinishedGameMatcher {
    pub fn new(games: &[Game]) -> Self {
        Self::with_preparation(Arc::new(GamePreparation::new(games)))
    }
    pub fn with_preparation(preparation: Arc<GamePreparation>) -> Self {
        let finals = preparation
            .games
            .iter()
            .filter(|game| game.lifecycle == GameLifecycle::Final);
        let mut kickoffs: Vec<_> = finals.clone().filter_map(Game::kickoff).collect();
        kickoffs.sort_unstable();
        Self {
            final_ids: finals.map(|game| game.id.clone()).collect(),
            preparation,
            kickoffs,
            matcher: OnceLock::new(),
        }
    }
    fn matcher(&self) -> &ObservationMatcher {
        self.matcher
            .get_or_init(|| self.preparation.index(MatchMode::InventoryLive, None))
    }
    pub fn finished_game_id(
        &self,
        observation: &Observation,
        now: i64,
        expected: Option<&str>,
    ) -> Option<String> {
        let kickoff = observation.kickoff?;
        if self.final_ids.is_empty() {
            return None;
        }
        if let Some(reference) = &observation.event_ref {
            let ids: Vec<_> = self
                .preparation
                .references
                .get(reference)
                .into_iter()
                .flatten()
                .filter_map(|i| {
                    let game = &self.preparation.games[*i];
                    let coverage = source_coverage(&observation.source_id);
                    if !coverage.is_empty() && !coverage.contains(&game.league)
                        || !self.final_ids.contains(&game.id)
                        || expected.is_some_and(|id| id != game.id)
                    {
                        return None;
                    }
                    let publication = crate::identity::Publication::from(observation);
                    (crate::identity::compare_with_owners(
                        &crate::identity::EventIdentity::from_game(game),
                        &publication,
                        &self.preparation.owners,
                    ) != crate::identity::Comparison::Conflicting)
                        .then_some(game.id.clone())
                })
                .collect();
            return (ids.len() == 1).then(|| ids[0].clone());
        }
        // UFC card segments have the widest matching window. Provider references are checked above.
        const MAX_SKEW: i64 = 4 * 60 * 60_000;
        let first = self
            .kickoffs
            .partition_point(|time| *time < kickoff.saturating_sub(MAX_SKEW));
        if self
            .kickoffs
            .get(first)
            .is_none_or(|time| *time > kickoff.saturating_add(MAX_SKEW))
        {
            return None;
        }
        let mut observation = observation.clone();
        observation.observed_at = now;
        let result = self.matcher().match_observation(&observation, now, None);
        match result {
            Match::Unmatched {
                reason,
                possible_game_ids,
            } if reason == "finished-game"
                && possible_game_ids.len() == 1
                && expected.is_none_or(|id| id == possible_game_ids[0]) =>
            {
                Some(possible_game_ids[0].clone())
            }
            _ => None,
        }
    }
    pub fn finished_bound_event(
        &self,
        observation: &Observation,
        event_id: &str,
        bindings: &[SourceEventBinding],
    ) -> Option<String> {
        if self.final_ids.is_empty() || observation.kickoff.is_some() {
            return None;
        }
        let teams = observation.teams.as_ref()?;
        let pair = |teams: &[String; 2]| {
            let mut names = teams.each_ref().map(|name| normalized_name(name));
            names.sort();
            names
        };
        let binding = bindings.iter().find(|row| {
            row.source_id == observation.source_id
                && row.event_id == event_id
                && row.url == observation.url
                && Some(row.league) == observation.league
                && pair(&row.teams) == pair(teams)
        })?;
        if !self.final_ids.contains(&binding.game_id) {
            return None;
        }
        let result = self
            .matcher()
            .match_observation(observation, observation.observed_at, None);
        match result {
            Match::Unmatched {
                possible_game_ids, ..
            } if possible_game_ids.len() == 1 && possible_game_ids[0] == binding.game_id => {
                Some(binding.game_id.clone())
            }
            _ => None,
        }
    }
}
pub fn merge_schedule_partitions(partitions: &[Vec<Game>]) -> Vec<Game> {
    let mut merged: Vec<Game> = Vec::new();
    let mut conflicts = HashSet::new();
    for games in partitions {
        for game in games {
            if conflicts.contains(&game.id) {
                continue;
            }
            let previous = merged.iter().position(|row| row.id == game.id);
            if let Some(index) = previous {
                let before = &merged[index];
                let shape_conflict = match (&before.kind, &game.kind) {
                    (GameKind::Race { race: a }, GameKind::Race { race: b }) => {
                        a.event_id != b.event_id
                            || a.session_id != b.session_id
                            || a.session != b.session
                            || a.round != b.round
                    }
                    (
                        GameKind::Wrestling { wrestling: a },
                        GameKind::Wrestling { wrestling: b },
                    ) => a.event_id != b.event_id,
                    (GameKind::Combat { combat: a }, GameKind::Combat { combat: b }) => {
                        a.event_id != b.event_id
                    }
                    (
                        GameKind::Matchup {
                            home: a, away: b, ..
                        },
                        GameKind::Matchup {
                            home: c, away: d, ..
                        },
                    ) => {
                        a.id.clone().unwrap_or_else(|| normalized_name(&a.name))
                            != c.id.clone().unwrap_or_else(|| normalized_name(&c.name))
                            || b.id.clone().unwrap_or_else(|| normalized_name(&b.name))
                                != d.id.clone().unwrap_or_else(|| normalized_name(&d.name))
                    }
                    _ => false,
                };
                if before.league != game.league
                    || shape_conflict
                    || before
                        .kickoff()
                        .zip(game.kickoff())
                        .is_some_and(|(a, b)| (a - b).abs() > 3 * 60 * 60_000)
                {
                    merged.remove(index);
                    conflicts.insert(game.id.clone());
                    continue;
                }
                let mut ids = before.partitions.clone().unwrap_or_default();
                for id in game.partitions.iter().flatten() {
                    if !ids.contains(id) {
                        ids.push(id.clone())
                    }
                }
                merged[index].partitions = Some(ids);
            } else {
                let mut value = game.clone();
                let mut ids = Vec::new();
                for id in game.partitions.iter().flatten() {
                    if !ids.contains(id) {
                        ids.push(id.clone())
                    }
                }
                value.partitions = Some(ids);
                merged.push(value)
            }
        }
    }
    merged
}
