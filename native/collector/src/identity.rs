use crate::{
    pipeline::{domain::feed_calendar_day, model::GameKind},
    types::{Observation, ProviderEventRef},
};
use crate::{
    pipeline::{
        matching::league_name,
        model::{Game, Team},
    },
    types::{League, Sport},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

#[derive(Clone, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EventIdentity {
    pub league: League,
    pub kickoff: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_ref: Option<ProviderEventRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_ref: Option<ProviderEventRef>,
    pub subject: EventSubject,
}
#[derive(Clone, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum EventSubject {
    Matchup { teams: [IdentityTeam; 2] },
    Race { round: String, session: String },
    Combat { title: String },
    Wrestling { title: String },
}
#[derive(Clone, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
pub struct IdentityTeam {
    pub id: String,
    pub name: String,
    pub aliases: Vec<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Comparison {
    Matches,
    Conflicting,
    Unknown,
}
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Publication {
    pub title: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub teams: Option<[String; 2]>,
    #[serde(default)]
    pub league: Option<League>,
    #[serde(default)]
    pub sport: Option<Sport>,
    #[serde(default)]
    pub kickoff: Option<i64>,
    #[serde(default)]
    pub event_ref: Option<ProviderEventRef>,
    #[serde(default)]
    pub session_ref: Option<ProviderEventRef>,
}
impl From<&Observation> for Publication {
    fn from(o: &Observation) -> Self {
        Self {
            title: o.title.clone(),
            category: None,
            teams: o.teams.clone(),
            league: o.league,
            sport: o.sport,
            kickoff: o.kickoff,
            event_ref: o.event_ref.clone(),
            session_ref: None,
        }
    }
}
impl EventIdentity {
    pub fn from_game(game: &Game) -> Self {
        let subject = match &game.kind {
            GameKind::Matchup { home, away, .. } => EventSubject::Matchup {
                teams: [home, away].map(|t| IdentityTeam {
                    id: team_id(game.league, t),
                    name: t.name.clone(),
                    aliases: [t.name.clone(), t.short.clone(), t.abbreviation.clone()]
                        .into_iter()
                        .chain(t.aliases.iter().flatten().cloned())
                        .collect(),
                }),
            },
            GameKind::Race { race } => EventSubject::Race {
                round: race.round.clone(),
                session: race.session.clone(),
            },
            GameKind::Combat { .. } => EventSubject::Combat {
                title: game.name.clone(),
            },
            GameKind::Wrestling { .. } => EventSubject::Wrestling {
                title: game.name.clone(),
            },
        };
        Self {
            league: game.league,
            kickoff: game.kickoff(),
            event_ref: game.event_ref.clone(),
            session_ref: game.session_ref.clone(),
            subject,
        }
    }
    pub fn date_conflicts(&self, p: &Publication) -> bool {
        let (Some(expected), Some(observed)) = (self.kickoff, p.kickoff) else {
            return false;
        };
        let window = match &self.subject {
            EventSubject::Matchup { .. } => 180 * 60_000,
            EventSubject::Race { .. } => {
                if matches!(self.league, League::NascarCup | League::NascarTruck) {
                    90 * 60_000
                } else {
                    20 * 60_000
                }
            }
            EventSubject::Combat { title } => {
                if self.league == League::Ufc {
                    if combat_card_title(&p.title).1.is_some()
                        || combat_card_title(title).1.is_some()
                    {
                        240 * 60_000
                    } else {
                        180 * 60_000
                    }
                } else {
                    90 * 60_000
                }
            }
            EventSubject::Wrestling { .. } => 90 * 60_000,
        };
        (expected - observed).abs() > window
            || matches!(self.subject, EventSubject::Wrestling { .. })
                && feed_calendar_day(expected) != feed_calendar_day(observed)
    }
}
pub fn non_live_title(title: &str) -> bool {
    cached_regex!(r"(?i)\b(?:replay|highlights)\b")
        .unwrap()
        .is_match(title)
}
pub(crate) fn participant_name(league: Option<League>, label: &str) -> String {
    if league == Some(League::Ncaaf) {
        let rank = cached_regex!(r"(?i)^(?:(?:no\.?|#)\s*)?(?:[1-9]|1[0-9]|2[0-5])\s+").unwrap();
        return normalized_name(&rank.replace(label.trim_start(), ""));
    }
    normalized_name(label)
}

#[derive(Default)]
pub struct AliasOwners {
    changes: HashMap<String, HashSet<String>>,
}

impl AliasOwners {
    pub(crate) fn get(&self, key: &str) -> Option<&HashSet<String>> {
        self.changes.get(key).or_else(|| catalog().owners.get(key))
    }

    pub(crate) fn add(&mut self, key: String, id: &str) {
        let official = catalog().owners.get(&key);
        if official.is_some_and(|entries| entries.contains(id)) {
            return;
        }
        self.changes
            .entry(key)
            .or_insert_with(|| official.cloned().unwrap_or_default())
            .insert(id.to_owned());
    }
}

fn participant_owners(league: League, label: &str, owners: &AliasOwners) -> HashSet<String> {
    let key = participant_name(Some(league), label);
    owners
        .get(&alias_key(league, &key))
        .cloned()
        .unwrap_or_default()
}
fn clean_publication_title(title: &str) -> String {
    let title = cached_regex!(r"(?i)^(?:TVrium\s*:\s*|MLB Streams\s*\|\s*|MLB Live:\s*|Live\s+)")
        .unwrap()
        .replace(title.trim(), "");
    let title=cached_regex!(r"(?i)\s+(?:(?:Online\s+)?Live Stream(?:\s*\|\s*(?:Watch MLB|Strikeout))?|Streams Online(?:Starting Soon)?|Online)$").unwrap().replace(&title,"");
    let title = title.nfkc().collect::<String>();
    cached_regex!(r"(?i)\s+[–—]\s+[^\p{L}\p{N}]*DudeStream[^\p{L}\p{N}]*$")
        .unwrap()
        .replace(&title, "")
        .to_string()
}
fn qualified_owner(league: League, label: &str, owners: &AliasOwners) -> bool {
    let qualifiers=cached_regex!(r"(?i)\b(?:women(?:['’]s)?|men(?:['’]s)?|girls|boys|youth|reserves?|academy|u[ -]?\d{1,2}|under[ -]?\d{1,2})\b").unwrap();
    if !qualifiers.is_match(label) {
        return false;
    }
    let base = qualifiers.replace_all(label, "");
    !participant_owners(league, &base, owners).is_empty()
}
fn compare_pair(
    expected: &[IdentityTeam; 2],
    league: League,
    pair: &[String; 2],
    owners: &AliasOwners,
) -> Comparison {
    let candidates = pair
        .each_ref()
        .map(|s| participant_owners(league, s, owners));
    if pair
        .iter()
        .enumerate()
        .any(|(i, label)| candidates[i].is_empty() && qualified_owner(league, label, owners))
    {
        return Comparison::Conflicting;
    }
    let compatible =
        |a: usize, b: usize| candidates[a].is_empty() || candidates[a].contains(&expected[b].id);
    if !(compatible(0, 0) && compatible(1, 1) || compatible(0, 1) && compatible(1, 0)) {
        return Comparison::Conflicting;
    }
    if candidates.iter().any(HashSet::is_empty) || candidates.iter().all(|c| c.len() != 1) {
        return Comparison::Unknown;
    }
    Comparison::Matches
}
pub fn compare_with_owners(
    expected: &EventIdentity,
    p: &Publication,
    owners: &AliasOwners,
) -> Comparison {
    let (league, category_sport) = p
        .category
        .as_deref()
        .map(|c| crate::listing_json::publication_scope(c, &p.title))
        .unwrap_or((None, None));
    if p.league
        .or(league)
        .is_some_and(|l| !league_compatible(l, expected.league))
        || p.sport
            .or(category_sport)
            .is_some_and(|s| s != sport(expected.league))
        || expected.date_conflicts(p)
        || non_live_title(&p.title)
        || p.event_ref.as_ref().is_some_and(|r| {
            Some(r) != expected.event_ref.as_ref() && Some(r) != expected.session_ref.as_ref()
        })
        || p.session_ref
            .as_ref()
            .is_some_and(|r| Some(r) != expected.session_ref.as_ref())
    {
        return Comparison::Conflicting;
    }
    match &expected.subject {
        EventSubject::Matchup { teams } => {
            let structured = p
                .teams
                .as_ref()
                .map(|pair| compare_pair(teams, expected.league, pair, owners));
            let titled = crate::listing_json::catalog_teams(&clean_publication_title(&p.title))
                .map(|pair| compare_pair(teams, expected.league, &pair, owners));
            if structured == Some(Comparison::Conflicting)
                || titled == Some(Comparison::Conflicting)
            {
                Comparison::Conflicting
            } else if structured == Some(Comparison::Matches) || titled == Some(Comparison::Matches)
            {
                Comparison::Matches
            } else {
                Comparison::Unknown
            }
        }
        EventSubject::Race { round, session } => {
            if p.teams.is_some() {
                return Comparison::Conflicting;
            }
            if !race_session_in_title(&p.title, session, expected.league) {
                let sessions = [
                    "practice",
                    "practice-1",
                    "practice-2",
                    "practice-3",
                    "practice-4",
                    "sprint-qualifying",
                    "sprint",
                    "qualifying",
                    "race",
                ];
                if sessions
                    .iter()
                    .any(|s| race_session_in_title(&p.title, s, expected.league))
                {
                    return Comparison::Conflicting;
                }
                return Comparison::Unknown;
            }
            if normalized_name(&p.title).contains(&normalized_name(round)) {
                Comparison::Matches
            } else {
                Comparison::Unknown
            }
        }
        EventSubject::Combat { title } => {
            if combat_titles_match(&p.title, title) {
                Comparison::Matches
            } else if combat_fighters(&p.title).is_some()
                || cached_regex!(r"(?i)\b(?:ufc|bkfc)\s+\d+")
                    .unwrap()
                    .is_match(&p.title)
            {
                Comparison::Conflicting
            } else {
                Comparison::Unknown
            }
        }
        EventSubject::Wrestling { title } => {
            match (
                wrestling_show_key(expected.league, title),
                wrestling_promotion(&p.title)
                    .or(p.league)
                    .and_then(|l| wrestling_show_key(l, &p.title)),
            ) {
                (Some(a), Some(b)) => {
                    if a == b {
                        Comparison::Matches
                    } else {
                        Comparison::Conflicting
                    }
                }
                _ => Comparison::Unknown,
            }
        }
    }
}
pub fn compare_publication(expected: &EventIdentity, p: &Publication) -> Comparison {
    let mut owners = AliasOwners::default();
    if let EventSubject::Matchup { teams } = &expected.subject {
        for team in teams {
            for alias in team.aliases.iter().chain(std::iter::once(&team.name)) {
                owners.add(
                    alias_key(expected.league, &normalized_name(alias)),
                    &team.id,
                );
            }
        }
    }
    compare_with_owners(expected, p, &owners)
}
pub fn compare_legacy_matchup(expected: &crate::types::ExpectedMatchup, title: &str) -> Comparison {
    if expected.league != League::Ncaaf {
        if !matches!(
            expected.league,
            League::Nfl | League::Nba | League::Nhl | League::Mlb
        ) {
            return Comparison::Unknown;
        }
        let title = cached_regex!(r"(?i)^(?:MLB Streams\s*\|\s*|MLB Live:\s*|Live\s+)")
            .unwrap()
            .replace(title, "");
        let title=cached_regex!(r"(?i)\s+(?:(?:Online\s+)?Live Stream(?:\s*\|\s*(?:Watch MLB|Strikeout))?|Streams Online(?:Starting Soon)?|Online)$").unwrap().replace(&title,"");
        let Some(pair) = crate::listing_json::catalog_teams(&title) else {
            return Comparison::Unknown;
        };
        if pair.iter().any(|s| s.split_whitespace().count() < 2) {
            return Comparison::Unknown;
        }
        let wanted = expected.teams.each_ref().map(|s| normalized_name(s));
        let got = pair.each_ref().map(|s| normalized_name(s));
        return if got == wanted || got == [wanted[1].clone(), wanted[0].clone()] {
            Comparison::Matches
        } else {
            Comparison::Conflicting
        };
    }
    let Some(pair) = crate::listing_json::catalog_teams(&clean_publication_title(title)) else {
        return Comparison::Unknown;
    };
    let owners = &AliasOwners::default();
    let wanted = expected
        .teams
        .each_ref()
        .map(|s| participant_owners(expected.league, s, owners));
    let got = pair
        .each_ref()
        .map(|s| participant_owners(expected.league, s, owners));
    if wanted.iter().chain(&got).any(|s| s.len() != 1) {
        return Comparison::Unknown;
    }
    if wanted == got || wanted == [got[1].clone(), got[0].clone()] {
        Comparison::Matches
    } else {
        Comparison::Conflicting
    }
}
pub fn attach_expected(locator: &mut crate::types::CandidateLocator, game: &Game) {
    match locator {
        crate::types::CandidateLocator::SportsurgeV2 {
            expected_event,
            expected_matchup,
            ..
        } => {
            *expected_event = Some(EventIdentity::from_game(game));
            *expected_matchup = None;
        }
        crate::types::CandidateLocator::CatalogStream { expected_event, .. }
        | crate::types::CandidateLocator::Tvapp { expected_event, .. } => {
            *expected_event = Some(EventIdentity::from_game(game))
        }
        _ => {}
    }
}
// Match what the publisher supplied independently of our attached schedule evidence.
pub fn publication_locator(
    locator: &crate::types::CandidateLocator,
) -> std::borrow::Cow<'_, crate::types::CandidateLocator> {
    use crate::types::CandidateLocator::*;
    use std::borrow::Cow;
    let mut route = Cow::Borrowed(locator);
    match locator {
        SportsurgeV2 {
            expected_event: None,
            expected_matchup: None,
            ..
        } => {}
        SportsurgeV2 { .. } => {
            if let SportsurgeV2 {
                expected_event,
                expected_matchup,
                ..
            } = route.to_mut()
            {
                *expected_event = None;
                *expected_matchup = None;
            }
        }
        CatalogStream {
            expected_event: Some(_),
            ..
        }
        | Tvapp {
            expected_event: Some(_),
            ..
        } => {
            if let CatalogStream { expected_event, .. } | Tvapp { expected_event, .. } =
                route.to_mut()
            {
                *expected_event = None;
            }
        }
        _ => {}
    }
    route
}
pub fn compare_observation(observation: &Observation, publication: &Publication) -> Comparison {
    compare_evidence(&observation.into(), publication)
}
pub fn compare_evidence(observation: &Publication, publication: &Publication) -> Comparison {
    let mut observation = observation.clone();
    let (league, expected_sport) = observation
        .category
        .as_deref()
        .map(|c| crate::listing_json::publication_scope(c, &observation.title))
        .unwrap_or((None, None));
    observation.league = observation.league.or(league);
    observation.sport = observation.sport.or(expected_sport);
    let (league, category_sport) = publication
        .category
        .as_deref()
        .map(|c| crate::listing_json::publication_scope(c, &publication.title))
        .unwrap_or((None, None));
    let incoming_league = publication.league.or(league);
    let incoming_sport = publication
        .sport
        .or(category_sport)
        .or(incoming_league.map(sport));
    if observation
        .sport
        .zip(incoming_sport)
        .is_some_and(|(a, b)| a != b)
        || observation
            .league
            .zip(incoming_league)
            .is_some_and(|(a, b)| !league_compatible(a, b))
        || observation
            .league
            .zip(incoming_sport)
            .is_some_and(|(a, b)| sport(a) != b)
        || non_live_title(&publication.title)
    {
        return Comparison::Conflicting;
    }
    if observation.teams.is_some()
        && observation.title != publication.title
        && crate::listing_json::catalog_teams(&clean_publication_title(&publication.title))
            .is_none()
    {
        return Comparison::Unknown;
    }
    let league = observation.league.or(match observation.sport {
        Some(Sport::Hockey) => Some(League::Nhl),
        Some(Sport::Baseball) => Some(League::Mlb),
        _ => None,
    });
    let Some(league) = league else {
        return if observation.title == publication.title
            && observation.teams == publication.teams
            && !non_live_title(&publication.title)
        {
            Comparison::Matches
        } else {
            Comparison::Unknown
        };
    };
    let subject = if let Some(teams) = &observation.teams {
        EventSubject::Matchup {
            teams: teams.each_ref().map(|name| {
                let owners = participant_owners(league, name, &AliasOwners::default());
                let id = if owners.len() == 1 {
                    owners.into_iter().next().unwrap()
                } else {
                    alias_key(league, &normalized_name(name))
                };
                IdentityTeam {
                    id,
                    name: name.clone(),
                    aliases: vec![name.clone()],
                }
            }),
        }
    } else {
        match sport(league) {
            Sport::Combat => EventSubject::Combat {
                title: observation.title.clone(),
            },
            Sport::Wrestling => EventSubject::Wrestling {
                title: observation.title.clone(),
            },
            _ => {
                return if observation.title == publication.title
                    && observation.teams == publication.teams
                    && !non_live_title(&publication.title)
                {
                    Comparison::Matches
                } else {
                    Comparison::Unknown
                };
            }
        }
    };
    compare_publication(
        &EventIdentity {
            league,
            kickoff: observation.kickoff,
            event_ref: observation.event_ref.clone(),
            session_ref: None,
            subject,
        },
        publication,
    )
}

pub fn normalized_text(value: &str) -> String {
    let mut latin = false;
    value
        .nfkd()
        .flat_map(char::to_lowercase)
        .filter(|c| {
            if is_combining_mark(*c) {
                return !latin;
            }
            latin = c.is_ascii_alphabetic();
            true
        })
        .collect()
}
pub fn normalized_name(value: &str) -> String {
    cached_regex!(r"\band\b")
        .unwrap()
        .replace_all(&normalized_text(value), "&")
        .chars()
        .filter(|c| c.is_alphanumeric() || is_combining_mark(*c))
        .collect()
}
pub fn sport(league: League) -> Sport {
    match league {
        League::Nfl | League::Ncaaf => Sport::Football,
        League::Nba | League::Wnba => Sport::Basketball,
        League::Nhl => Sport::Hockey,
        League::Mlb => Sport::Baseball,
        League::F1
        | League::NascarCup
        | League::NascarTruck
        | League::Motogp
        | League::Motorsport => Sport::Motorsport,
        League::Ufc | League::Boxing => Sport::Combat,
        League::Wwe | League::Tna | League::Aew | League::Wrestling => Sport::Wrestling,
    }
}
pub fn league_compatible(observed: League, scheduled: League) -> bool {
    observed == scheduled
        || observed == League::Motorsport
            && matches!(scheduled, League::NascarCup | League::NascarTruck)
}
pub fn team_id(league: League, team: &Team) -> String {
    if let Some(id) = &team.id {
        return format!("{}:{id}", league_name(league));
    }
    let owners = participant_owners(league, &team.name, &AliasOwners::default());
    if owners.len() == 1 {
        return owners.into_iter().next().unwrap();
    }
    alias_key(
        league,
        &team
            .id
            .clone()
            .unwrap_or_else(|| normalized_name(&team.name)),
    )
}
#[derive(Deserialize)]
struct CatalogTeam {
    id: String,
    aliases: Vec<String>,
    #[serde(default)]
    league: Option<League>,
}
pub struct Catalog {
    pub by_id: HashMap<String, HashSet<String>>,
    pub owners: HashMap<String, HashSet<String>>,
}
pub fn alias_key(league: League, name: &str) -> String {
    format!("{}:{name}", league_name(league))
}
pub fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let mut rows: Vec<CatalogTeam> = serde_json::from_slice(include_bytes!(
            "../../../lib/football/domain/college-teams.generated.json"
        ))
        .expect("college catalog");
        rows.extend(
            serde_json::from_str::<Vec<CatalogTeam>>(include_str!(
                "../../../lib/football/domain/pro-teams.generated.json"
            ))
            .expect("professional catalog"),
        );
        let mut result = Catalog {
            by_id: HashMap::new(),
            owners: HashMap::new(),
        };
        for row in rows {
            let league = row.league.unwrap_or(League::Ncaaf);
            let id = format!("{}:{}", league_name(league), row.id);
            let extra: &[&str] = match (league, row.id.as_str()) {
                (League::Ncaaf, "espn:ncaaf:2390") => &["Miami (FL)"],
                (League::Nba, "espn:nba:12") => &["Los Angeles Clippers", "Los Angeles"],
                (League::Nba, "espn:nba:13") => &["LA Lakers", "LA"],
                _ => &[],
            };
            let names: HashSet<_> = row
                .aliases
                .iter()
                .map(String::as_str)
                .chain(extra.iter().copied())
                .map(normalized_name)
                .filter(|s| !s.is_empty())
                .collect();
            for name in &names {
                result
                    .owners
                    .entry(alias_key(league, name))
                    .or_default()
                    .insert(id.clone());
            }
            result.by_id.insert(id, names);
        }
        result
    })
}
pub fn aliases(game: &Game, team: &Team) -> HashSet<String> {
    let mut result = catalog()
        .by_id
        .get(&team_id(game.league, team))
        .cloned()
        .unwrap_or_default();
    for value in [&team.name, &team.short, &team.abbreviation]
        .into_iter()
        .chain(team.aliases.iter().flatten())
    {
        let name = normalized_name(value);
        if !name.is_empty() {
            result.insert(name);
        }
    }
    if game.league == League::Nhl
        && let Some(extra) = match team.id.as_deref() {
            Some("espn:nhl:21") => Some("Maple Leaf"),
            Some("espn:nhl:10") => Some("Canadeins"),
            _ => None,
        }
    {
        result.insert(normalized_name(extra));
    }
    result
}

fn clean_wrestling_title(title: &str) -> String {
    let value = normalized_text(title);
    let value = cached_regex!(r"\s+(?:watch\s+)?(?:live\s+stream|live)$")
        .unwrap()
        .replace(&value, "");
    cached_regex!(r"[^\p{L}\p{M}\p{N}]+")
        .unwrap()
        .replace_all(&value, " ")
        .trim()
        .to_string()
}
pub fn wrestling_promotion(title: &str) -> Option<League> {
    crate::wrestling::league(&clean_wrestling_title(title))
}
pub fn wrestling_show_key(league: League, title: &str) -> Option<String> {
    let value = clean_wrestling_title(title);
    let strip = |prefix: &str| {
        value
            .strip_prefix(prefix)
            .filter(|tail| tail.starts_with(|c: char| c.is_ascii_alphanumeric()))
            .map(str::to_string)
    };
    match league {
        League::Wwe => {
            if cached_regex!(r"^(?:wwe )?(?:monday night )?raw$")
                .unwrap()
                .is_match(&value)
            {
                Some("raw".into())
            } else if cached_regex!(r"^(?:wwe )?(?:friday night )?smackdown$")
                .unwrap()
                .is_match(&value)
            {
                Some("smackdown".into())
            } else if cached_regex!(r"^(?:wwe )?nxt$").unwrap().is_match(&value) {
                Some("nxt".into())
            } else if cached_regex!(r"^(?:wwe )?nxt [a-z0-9]")
                .unwrap()
                .is_match(&value)
            {
                Some(value.strip_prefix("wwe ").unwrap_or(&value).to_string())
            } else {
                strip("wwe ")
            }
        }
        League::Tna => {
            if cached_regex!(r"^(?:tna )?impact(?: wrestling)?$")
                .unwrap()
                .is_match(&value)
            {
                Some("impact".into())
            } else {
                strip("impact wrestling ").or_else(|| {
                    strip("tna ").map(|name| {
                        name.strip_prefix("impact wrestling ")
                            .unwrap_or(&name)
                            .to_string()
                    })
                })
            }
        }
        League::Aew => strip("aew ")
            .or_else(|| strip("all elite wrestling "))
            .map(|show| {
                if show == "saturday night collision" {
                    "collision".into()
                } else {
                    show
                }
            }),
        League::Wrestling => (!value.is_empty()).then_some(value),
        _ => None,
    }
}
pub fn wrestling_event_key(league: League, title: &str, kickoff: i64) -> Option<String> {
    let show = wrestling_show_key(league, title)?;
    let day = feed_calendar_day(kickoff)?;
    let date = chrono::DateTime::from_timestamp_millis(day * 86_400_000)?;
    Some(format!(
        "{}|{show}|{}",
        league_name(league),
        date.format("%Y-%m-%d")
    ))
}

pub fn combat_card_title(value: &str) -> (String, Option<String>) {
    let title = cached_regex!(r"(?i)\s+vs\s+live(?:\s+broadcast)?$")
        .unwrap()
        .replace(value.trim(), "");
    let title = cached_regex!(r"(?i)\s+(?:watch\s+)?(?:live\s+stream|live)$")
        .unwrap()
        .replace(&title, "")
        .to_string();
    if !cached_regex!(r"(?i)^ufc\b|\s+(?:vs?\.?|[-–—])\s+")
        .unwrap()
        .is_match(&title)
    {
        return (title, None);
    }
    let stage=cached_regex!(r"(?i)\s*(?:[:\-–—]\s*|\(\s*|\s+)((?:early\s+)?(?:prelims|preliminary\s+card)|main\s+card)\s*\)?$").unwrap();
    if let Some(capture) = stage.captures(&title) {
        let label = capture[1].to_lowercase();
        let segment = if label.starts_with("early") {
            "Early Prelims"
        } else if label.starts_with("main") {
            "Main Card"
        } else {
            "Prelims"
        };
        return (
            title[..capture.get(0).unwrap().start()].trim().to_string(),
            Some(segment.into()),
        );
    }
    (title, None)
}
struct Fighters {
    card: Option<String>,
    rematch: Option<String>,
    first: Vec<String>,
    second: Vec<String>,
}
fn combat_fighters(value: &str) -> Option<Fighters> {
    let (title, _) = combat_card_title(value);
    let card_re =
        cached_regex!(r"(?i)^(UFC\s+(?:Fight\s+Night|\d{1,4})|BKFC\s+\d{1,4})\s*[:\-]?\s+")
            .unwrap();
    let card = card_re.captures(&title);
    let tail = card
        .as_ref()
        .map(|capture| &title[capture.get(0).unwrap().end()..])
        .unwrap_or(&title);
    if cached_regex!(
        r"(?i)\b(?:weigh[ -]?ins?|highlights?|replays?|press conference|face[ -]?offs?|workouts?)\b"
    )
    .unwrap()
    .is_match(tail)
    {
        return None;
    }
    let pair_re =
        cached_regex!(r"(?i)^(.+?)\s+(?:vs?\.?|[-–—])\s+(.+?)(?:\s+(\d{1,2}))?$").unwrap();
    let pair = pair_re.captures(tail)?;
    let valid = cached_regex!(r"^[\p{L}\p{M}'’.-]+$").unwrap();
    let mut first: Vec<_> = pair[1].split_whitespace().collect();
    let second: Vec<_> = pair[2].split_whitespace().collect();
    if first
        .iter()
        .chain(&second)
        .any(|word| !valid.is_match(word))
    {
        return None;
    }
    if card
        .as_ref()
        .is_some_and(|capture| capture[1].to_uppercase().starts_with("BKFC"))
    {
        first = first.into_iter().rev().take(1).collect()
    }
    let name = |parts: Vec<&str>| {
        let mut words: Vec<_> = parts.into_iter().map(normalized_name).collect();
        // Several boxing listings use this spelling. Preserve it in the published player URL.
        if words == ["andre", "arlovksi"] {
            words = vec!["andrei".into(), "arlovski".into()];
        }
        words
    };
    Some(Fighters {
        card: card.as_ref().map(|capture| normalized_name(&capture[1])),
        rematch: pair.get(3).map(|word| word.as_str().to_string()),
        first: name(first),
        second: name(second),
    })
}
pub fn combat_titles_match(observed: &str, scheduled: &str) -> bool {
    let (left_title, _) = combat_card_title(observed);
    let (right_title, _) = combat_card_title(scheduled);
    let left_name = normalized_name(&left_title);
    let right_name = normalized_name(&right_title);
    if left_name == right_name {
        return true;
    }
    let contender =
        cached_regex!(r"^danawhitescontenderseries(?:season(\d{1,3}))?(?:week(\d{1,3}))?$")
            .unwrap();
    if let (Some(left), Some(right)) = (
        contender.captures(&left_name),
        contender.captures(&right_name),
    ) {
        return (left.get(1).is_none()
            || left.get(1).map(|x| x.as_str()) == right.get(1).map(|x| x.as_str()))
            && (left.get(2).is_none()
                || left.get(2).map(|x| x.as_str()) == right.get(2).map(|x| x.as_str()));
    }
    let abbrev = cached_regex!(r"(?i)^ufc\s+(\d{1,4})$").unwrap();
    let number = cached_regex!(r"(?i)^ufc\s+(\d{1,4})\b").unwrap();
    if let (Some(left), Some(right)) = (
        abbrev.captures(&left_title),
        number.captures(scheduled.trim()),
    ) {
        return left[1] == right[1];
    }
    let (Some(left), Some(right)) = (combat_fighters(observed), combat_fighters(scheduled)) else {
        return false;
    };
    if left.card.is_some() && left.card != right.card
        || left.rematch.is_some() && left.rematch != right.rematch
    {
        return false;
    }
    let same = |a: &Vec<String>, b: &Vec<String>| {
        a.concat() == b.concat()
            || a.len() == 1 && a.last() == b.last()
            || b.len() == 1 && b.last() == a.last()
    };
    same(&left.first, &right.first) && same(&left.second, &right.second)
        || same(&left.first, &right.second) && same(&left.second, &right.first)
}

pub fn race_session_in_title(title: &str, session: &str, league: League) -> bool {
    let value = title.to_lowercase();
    let sprint_qual = cached_regex!(r"sprint[\s-]*(?:qualifying|quali|q\b|shootout)")
        .unwrap()
        .is_match(&value);
    match session {
        "sprint-qualifying" => sprint_qual,
        "sprint" => !sprint_qual && cached_regex!(r"\bsprint\b").unwrap().is_match(&value),
        "qualifying" => {
            !sprint_qual
                && cached_regex!(r"\b(?:qualifying|quali)\b")
                    .unwrap()
                    .is_match(&value)
        }
        "practice" => {
            cached_regex!(r"\b(?:free\s+)?practice\b")
                .unwrap()
                .is_match(&value)
                && !cached_regex!(r"\bpractice\s*[1-4]\b|\bfp[1-4]\b")
                    .unwrap()
                    .is_match(&value)
        }
        session if session.starts_with("practice-") => {
            if !cached_regex!(r"\b(?:free\s+)?practice\b|\bfp[1-4]\b")
                .unwrap()
                .is_match(&value)
            {
                return false;
            }
            let re = cached_regex!(r"\b(?:practice\s*|fp)([1-4])\b").unwrap();
            re.captures(&value)
                .map(|capture| session == format!("practice-{}", &capture[1]))
                .unwrap_or(league == League::F1)
        }
        _ => {
            !cached_regex!(r"\b(?:practice|qualifying|quali|sprint|fp[123])\b")
                .unwrap()
                .is_match(&value)
                && (league != League::F1 || cached_regex!(r"\brace\b").unwrap().is_match(&value))
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{
        pipeline::{
            matching::{MatchMode, SourceEventEvidence, SourceEventMatcher, normalized_name},
            model::Game,
        },
        types::Observation,
    };
    use serde_json::{Value, json};
    fn inputs() -> (Value, Value, i64) {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/rust-pipeline-domain.json"
        ))
        .unwrap();
        let row = corpus["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["operation"] == "match")
            .unwrap();
        (
            row["input"]["games"][0].clone(),
            row["input"]["observation"].clone(),
            row["input"]["now"].as_i64().unwrap(),
        )
    }
    #[test]
    fn schedule_reference_fields_survive_persisted_payload_validation() {
        let (mut game, _, now) = inputs();
        assert!(crate::pipeline::model::validate_payload("game", &game).is_ok());
        game["eventRef"] = json!({"provider":"espn","league":game["league"],"id":"401700001"});
        game["sessionRef"] = json!({"provider":"espn","league":game["league"],"id":"401700002"});
        assert!(crate::pipeline::model::validate_payload("game", &game).is_ok());
        assert!(
            crate::pipeline::model::validate_payload(
                "partition",
                &json!({"games":[game],"at":now})
            )
            .is_ok()
        );
    }
    fn decision(games: Vec<Value>, observation: Value, now: i64) -> Value {
        let games: Vec<Game> = games
            .into_iter()
            .map(|g| serde_json::from_value(g).unwrap())
            .collect();
        let observation: Observation = serde_json::from_value(observation).unwrap();
        let evidence: SourceEventEvidence =
            serde_json::from_value(json!({"undated":"none","externalGameId":null})).unwrap();
        serde_json::to_value(
            SourceEventMatcher::new(&games, MatchMode::Current).match_event(
                &observation,
                &evidence,
                now,
                None,
            ),
        )
        .unwrap()
    }
    #[test]
    fn unicode_identity_preserves_letters_and_marks() {
        assert_ne!(
            normalized_name("Москва Bears"),
            normalized_name("Казань Bears")
        );
        assert_ne!(
            normalized_name("山田太郎 vs 佐藤健"),
            normalized_name("張偉 vs 李明")
        );
        assert_eq!(normalized_name("San José"), normalized_name("San Jose"));
        assert_eq!(normalized_name("A and M"), normalized_name("A&M"));
        assert_eq!(normalized_name("が"), normalized_name("か\u{3099}"));
        assert_ne!(normalized_name("का"), normalized_name("कि"));
    }
    #[test]
    fn verified_reference_resolves_unknown_names_and_rejects_contradictions() {
        let (mut g, mut o, now) = inputs();
        let reference = json!({"provider":"espn","league":g["league"],"id":"401700001"});
        g["eventRef"] = reference.clone();
        o["eventRef"] = reference;
        o["teams"] = json!(["Unmapped home label", "Unmapped away label"]);
        o["title"] = json!("Unmapped home label vs Unmapped away label");
        assert_eq!(decision(vec![g.clone()], o.clone(), now)["gameId"], g["id"]);
        o["kickoff"] = json!(o["kickoff"].as_i64().unwrap() + 86_400_000);
        assert_eq!(
            decision(vec![g.clone()], o.clone(), now)["kind"],
            "rejected"
        );
        o["kickoff"] =
            json!(crate::pipeline::model::parse_game_date(g["date"].as_str().unwrap()).unwrap());
        o["sport"] = json!("basketball");
        assert_eq!(
            decision(vec![g.clone()], o.clone(), now)["kind"],
            "rejected"
        );
        o.as_object_mut().unwrap().remove("sport");
        let mut other = g.clone();
        other["id"] = json!("other");
        other["home"]["id"] = json!("another-team");
        other["home"]["name"] = json!("Recognized Different Team");
        other["home"]["short"] = json!("Recognized Different Team");
        other["home"]["abbreviation"] = json!("RDT");
        other["home"]["aliases"] = json!([]);
        other.as_object_mut().unwrap().remove("eventRef");
        o["teams"] = json!(["Recognized Different Team", g["away"]["name"]]);
        assert_eq!(decision(vec![g, other], o, now)["kind"], "rejected");
    }
    #[test]
    fn unmapped_reference_cannot_fall_back_to_names() {
        let (g, mut o, now) = inputs();
        assert_eq!(decision(vec![g.clone()], o.clone(), now)["gameId"], g["id"]);
        o["eventRef"] = json!({"provider":"espn","league":g["league"],"id":"unmapped"});
        assert_eq!(decision(vec![g], o, now)["kind"], "rejected");
    }
    #[test]
    fn explicit_sport_restricts_generic_observations() {
        let (mut g, mut o, now) = inputs();
        o["league"] = Value::Null;
        o["sport"] = json!("football");
        assert_eq!(decision(vec![g.clone()], o.clone(), now)["gameId"], g["id"]);
        g["league"] = json!("nba");
        assert_eq!(decision(vec![g], o, now)["kind"], "rejected");
    }
    #[test]
    fn title_cannot_contradict_structured_teams() {
        let (g, mut o, now) = inputs();
        assert_eq!(decision(vec![g.clone()], o.clone(), now)["gameId"], g["id"]);
        let mut other = g.clone();
        other["id"] = json!("other");
        other["home"]["id"] = json!("another-team");
        other["home"]["name"] = json!("Recognized Different Team");
        other["home"]["short"] = json!("Recognized Different Team");
        other["home"]["abbreviation"] = json!("RDT");
        other["home"]["aliases"] = json!([]);
        o["title"] = json!(format!(
            "Recognized Different Team vs {}",
            g["away"]["name"].as_str().unwrap()
        ));
        assert_eq!(decision(vec![g, other], o, now)["kind"], "rejected");
    }
    #[test]
    fn detail_identity_rejects_changed_scope_and_reference() {
        let (_, o, _) = inputs();
        let original: Observation = serde_json::from_value(o.clone()).unwrap();
        let identity = crate::pipeline::domain::detail_identity(&original);
        assert!(crate::pipeline::domain::detail_identity_matches(
            Some(&identity),
            &original
        ));
        let mut changed = o.clone();
        changed["sport"] = json!("basketball");
        assert!(!crate::pipeline::domain::detail_identity_matches(
            Some(&identity),
            &serde_json::from_value(changed).unwrap()
        ));
        let mut changed = o;
        changed["eventRef"] = json!({"provider":"espn","league":"nfl","id":"other"});
        assert!(!crate::pipeline::domain::detail_identity_matches(
            Some(&identity),
            &serde_json::from_value(changed).unwrap()
        ));
    }
    #[test]
    fn meeting_references_keep_sessions_ambiguous_and_block_known_wrong_rounds() {
        let (g, mut o, now) = inputs();
        let at = g["date"].clone();
        let reference = json!({"provider":"espn","league":"f1","id":"meeting"});
        let race = |id: &str, round: &str, session: &str| json!({"id":id,"league":"f1","name":format!("{round} Grand Prix {session}"),"date":at,"race":{"eventId":"1","sessionId":"2","session":session,"round":round},"eventRef":reference,"sessionRef":{"provider":"espn","league":"f1","id":id},"status":"pre","lifecycle":"scheduled","detail":"Scheduled"});
        let first = race("f1-1", "Singapore", "race");
        let second = race("f1-2", "Singapore", "qualifying");
        o["league"] = json!("f1");
        o["teams"] = Value::Null;
        o["eventRef"] = reference.clone();
        o["title"] = json!("Unknown meeting");
        assert_eq!(
            decision(vec![first.clone(), second.clone()], o.clone(), now)["kind"],
            "possible"
        );
        o["title"] = json!("Singapore Grand Prix Race");
        assert_eq!(
            decision(vec![first.clone(), second], o.clone(), now)["gameId"],
            "f1-1"
        );
        let mut other = race("f1-3", "Monza", "race");
        other["eventRef"]["id"] = json!("another-meeting");
        o["title"] = json!("Monza Grand Prix Race");
        assert_eq!(decision(vec![first, other], o, now)["kind"], "rejected");
    }
    #[test]
    fn native_detail_accepts_alias_refresh_only_for_the_selected_event() {
        let rows: Vec<Value> = serde_json::from_str(include_str!(
            "../../../tests/fixtures/broad-sources/livesportpro.json"
        ))
        .unwrap();
        let mut event = rows
            .into_iter()
            .find(|r| r["title"] == "Buffalo Sabres vs Dallas Stars")
            .unwrap();
        let (_, mut o, _) = inputs();
        o["sourceId"] = json!("livesportpro");
        o["url"] = json!(format!(
            "https://api.kultsport.com/api/matches/all#{}",
            event["id"].as_str().unwrap()
        ));
        o["league"] = json!("nhl");
        o["title"] = event["title"].clone();
        o["kickoff"] = event["date"].clone();
        o["teams"] = json!(["Buffalo Sabres", "Dallas Stars"]);
        let row: Observation = serde_json::from_value(o).unwrap();
        assert!(
            crate::detail_json::livesportpro_publication(
                &serde_json::from_value(event.clone()).unwrap(),
                &row
            )
            .is_some()
        );
        event["title"] = json!("DAL vs BUF");
        event["teams"] = json!({"home":{"name":"Dallas"},"away":{"name":"Buffalo"}});
        assert!(
            crate::detail_json::livesportpro_publication(
                &serde_json::from_value(event.clone()).unwrap(),
                &row
            )
            .is_some()
        );
        event["id"] = json!("another-event");
        assert!(
            crate::detail_json::livesportpro_publication(
                &serde_json::from_value(event).unwrap(),
                &row
            )
            .is_none()
        );
    }
}
