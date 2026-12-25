use crate::{
    time::digest,
    types::{League, ListingOutcome, ListingResult, ListingSource, Observation},
};
use chrono::{DateTime, LocalResult, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc};
use chrono_tz::America::Chicago;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

const FIRST_DATE: i64 = 946_684_800_000;
const LAST_DATE: i64 = 4_102_444_800_000;
const WEEK: i64 = 7 * 86_400_000;
pub(crate) const TVAPP_CATALOG: &str = "https://tvapp1.pk/api/matches.json";

fn result(outcome: ListingOutcome, observations: Vec<Observation>) -> ListingResult {
    ListingResult {
        observations,
        outcome,
    }
}

fn invalid() -> ListingResult {
    result(ListingOutcome::ParserChanged, Vec::new())
}

fn complete(observations: Vec<Observation>) -> ListingResult {
    let outcome = if observations.is_empty() {
        ListingOutcome::Empty
    } else {
        ListingOutcome::Parsed
    };
    result(outcome, observations)
}

fn iso(millis: i64) -> Option<String> {
    Some(
        Utc.timestamp_millis_opt(millis)
            .single()?
            .to_rfc3339_opts(SecondsFormat::Millis, true),
    )
}

fn words() -> &'static Regex {
    static WORDS: OnceLock<Regex> = OnceLock::new();
    WORDS.get_or_init(|| Regex::new(r"\s+").expect("fixed whitespace expression"))
}

fn normalized(value: &str) -> String {
    words().replace_all(value, " ").trim().to_string()
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct NamedTeam {
    pub name: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Teams {
    pub home: NamedTeam,
    pub away: NamedTeam,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum TvappCategory {
    AmericanFootball,
    Basketball,
    Hockey,
    Baseball,
    #[serde(other)]
    Unsupported,
}

#[derive(Deserialize)]
struct TvappMatch {
    id: String,
    title: String,
    category: TvappCategory,
    date: i64,
    teams: Option<Teams>,
}

pub(crate) fn catalog_teams(title: &str) -> Option<[String; 2]> {
    static DIVIDER: OnceLock<Regex> = OnceLock::new();
    let divider = DIVIDER
        .get_or_init(|| Regex::new(r"(?i)\s+(?:vs\.?|at|-)\s+").expect("fixed matchup expression"));
    let parts: Vec<String> = divider
        .split(title)
        .map(str::trim)
        .map(ToString::to_string)
        .collect();
    if parts.len() == 2 && parts.iter().all(|part| !part.is_empty()) {
        Some([parts[0].clone(), parts[1].clone()])
    } else {
        None
    }
}

pub(crate) fn catalog_participants(
    title: &str,
    structured: Option<[String; 2]>,
) -> Option<[String; 2]> {
    structured.or_else(|| catalog_teams(title))
}

fn add(
    rows: &mut Vec<Observation>,
    indices: &mut HashMap<String, usize>,
    row: Observation,
) -> bool {
    if let Some(index) = indices.get(&row.id) {
        let previous = &rows[*index];
        let teams_identity =
            |teams: &Option<[String; 2]>| teams.as_ref().map(|pair| pair.join("|"));
        if previous.sport != row.sport
            || previous.event_ref != row.event_ref
            || previous.league != row.league
            || previous.title != row.title
            || previous.kickoff != row.kickoff
            || previous.url != row.url
            || teams_identity(&previous.teams) != teams_identity(&row.teams)
        {
            return false;
        }
        rows[*index] = row;
    } else {
        indices.insert(row.id.clone(), rows.len());
        rows.push(row);
    }
    true
}

pub(crate) fn tvapp_slug(id: &str) -> Option<&str> {
    let slug = if id.starts_with("ppv-") || id.bytes().all(|byte| byte.is_ascii_digit()) {
        id
    } else {
        let (_, suffix) = id.rsplit_once('-')?;
        if !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        suffix
    };
    (!slug.is_empty()
        && slug.len() <= 120
        && slug
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
    .then_some(slug)
}

pub(crate) fn tvapp_batch(sources: &[ListingSource], body: &str, now: i64) -> Vec<ListingResult> {
    let Ok(input) = serde_json::from_str::<Vec<TvappMatch>>(body) else {
        return vec![invalid(); sources.len()];
    };
    sources
        .iter()
        .map(|source| tvapp_rows(source, &input, now))
        .collect()
}

fn tvapp_rows(source: &ListingSource, input: &[TvappMatch], now: i64) -> ListingResult {
    let mut observations = Vec::new();
    let mut indices = HashMap::new();
    for event in input {
        if event.id.is_empty()
            || event.title.is_empty()
            || event
                .teams
                .as_ref()
                .is_some_and(|teams| teams.home.name.is_empty() || teams.away.name.is_empty())
        {
            return invalid();
        }
        if matches!(
            (&*event.id, &*event.title, event.date),
            ("ppv-nfl-network", "NFL Network", 0)
                | ("ppv-nhl-network", "NHL Network", 0)
                | ("nflstreams_live", "NFL Streams Schedule", 0)
        ) {
            continue;
        }
        let (category, sport) = match source.id.as_str() {
            "tvapp-nba" => (TvappCategory::Basketball, crate::types::Sport::Basketball),
            "tvapp-nhl" => (TvappCategory::Hockey, crate::types::Sport::Hockey),
            "tvapp-mlb" => (TvappCategory::Baseball, crate::types::Sport::Baseball),
            _ => (
                TvappCategory::AmericanFootball,
                crate::types::Sport::Football,
            ),
        };
        if event.category != category {
            continue;
        }
        if source.id == "tvapp-nhl"
            && (event.id.starts_with("live_ncaa-women_") || event.id.starts_with("live_college_"))
        {
            continue;
        }
        if !(FIRST_DATE..LAST_DATE).contains(&event.date) {
            return invalid();
        }
        if event.date > now + WEEK {
            continue;
        }
        let title = normalized(&event.title);
        let structured = event.teams.as_ref().map(|teams| {
            [
                teams.home.name.trim().to_string(),
                teams.away.name.trim().to_string(),
            ]
        });
        let teams = catalog_participants(&title, structured);
        if teams.is_none() && catalog_teams(&title).is_none() {
            continue;
        }
        let Some(slug) = tvapp_slug(&event.id) else {
            return invalid();
        };
        let league = match source.id.as_str() {
            "tvapp-mlb" => Some(League::Mlb),
            _ => None,
        };
        let Some(raw_time) = iso(event.date) else {
            return invalid();
        };
        let row = Observation {
            id: format!("{}:{}", source.id, digest(&event.id)),
            source_id: source.id.clone(),
            url: format!("https://tvapp1.pk/watch/{slug}"),
            title,
            teams,
            league,
            kickoff: Some(event.date),
            ends_at: None,
            raw_time,
            observed_at: now,
            parser_version: 3,
            sport: Some(sport),
            event_ref: None,
            legacy_id: None,
            kickoff_lineage: None,
        };
        if !add(&mut observations, &mut indices, row) {
            return invalid();
        }
    }
    complete(observations)
}

#[derive(Deserialize)]
struct PpvCatalog {
    success: bool,
    timestamp: Option<serde_json::Value>,
    streams: Vec<PpvGroup>,
}

#[derive(Deserialize)]
struct PpvGroup {
    category: String,
    streams: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct PpvEvent {
    id: i64,
    name: String,
    tag: String,
    uri_name: String,
    starts_at: i64,
    #[serde(default)]
    ends_at: Option<serde_json::Value>,
}

fn ppv_teams(title: &str) -> Option<[String; 2]> {
    let mut pair = catalog_teams(title)?;
    if title.to_ascii_lowercase().contains(" at ") {
        pair.swap(0, 1);
    }
    Some(pair)
}

fn parse_ppv(source_id: &str, body: &str, now: i64) -> ListingResult {
    let Ok(catalog) = serde_json::from_str::<PpvCatalog>(body) else {
        return invalid();
    };
    if !catalog.success {
        return invalid();
    }
    let board = source_id == "sportsbite";
    if board
        && !catalog
            .timestamp
            .as_ref()
            .and_then(serde_json::Value::as_i64)
            .and_then(|seconds| seconds.checked_mul(1000))
            .is_some_and(|at| at > now - 30 * 60_000 && at <= now + 60_000)
    {
        return invalid();
    }
    let mut categories = HashSet::new();
    let mut observations = Vec::new();
    let mut indices = HashMap::new();
    for group in catalog.streams {
        if !matches!(
            group.category.as_str(),
            "American Football"
                | "Basketball"
                | "Ice Hockey"
                | "Baseball"
                | "Motorsports"
                | "Wrestling"
        ) {
            continue;
        }
        let wrestling_group = group.category == "Wrestling";
        if !categories.insert(group.category) {
            return invalid();
        }
        for value in group.streams {
            let Ok(event) = serde_json::from_value::<PpvEvent>(value) else {
                return invalid();
            };
            if event.id <= 0 || event.name.is_empty() {
                return invalid();
            }
            let league = match event.tag.as_str() {
                "College Football" => League::Ncaaf,
                "NFL" => League::Nfl,
                "NBA" => League::Nba,
                "WNBA" => League::Wnba,
                "NHL" => League::Nhl,
                "MLB" => League::Mlb,
                "Formula 1" => League::F1,
                "Wrestling" if wrestling_group => {
                    crate::wrestling::league(&event.name).unwrap_or(League::Wrestling)
                }
                _ => continue,
            };
            let prefix = match league {
                League::Ncaaf => "cfb",
                League::Nfl => "nfl",
                League::Nba => "nba",
                League::Wnba => "wnba",
                League::Nhl => "nhl",
                League::Mlb => "mlb",
                League::F1 => "f1",
                League::Wwe | League::Tna | League::Aew | League::Wrestling => "",
                _ => unreachable!(),
            };
            if !prefix.is_empty() && !event.uri_name.starts_with(&format!("{prefix}/")) {
                continue;
            }
            if !valid_ppv_path(&event.uri_name, league) {
                return invalid();
            }
            if event.starts_at <= 0 {
                continue;
            }
            let Some(kickoff) = event.starts_at.checked_mul(1000) else {
                return invalid();
            };
            if !(FIRST_DATE..LAST_DATE).contains(&kickoff) {
                return invalid();
            }
            if matches!(
                league,
                League::Wwe | League::Tna | League::Aew | League::Wrestling
            ) && !crate::wrestling::ppv_route(&event.uri_name, league, event.id, kickoff)
            {
                return invalid();
            }
            if kickoff > now + WEEK {
                continue;
            }
            let title = normalized(&event.name);
            let teams = if matches!(
                league,
                League::F1 | League::Wwe | League::Tna | League::Aew | League::Wrestling
            ) {
                None
            } else {
                ppv_teams(&title)
            };
            let Some(raw_time) = iso(kickoff) else {
                return invalid();
            };
            let (id, url) = if board {
                let key = format!("ppv-{}", event.id);
                (
                    format!("{source_id}:{key}"),
                    format!("https://sportsbite.org/watch/{key}"),
                )
            } else {
                (
                    format!("{source_id}:{}", event.id),
                    format!("https://ppv.st/live/{}", event.uri_name),
                )
            };
            let row = Observation {
                id,
                source_id: source_id.to_string(),
                url,
                title,
                teams,
                league: Some(league),
                kickoff: Some(kickoff),
                ends_at: event
                    .ends_at
                    .as_ref()
                    .and_then(serde_json::Value::as_i64)
                    .and_then(|end| end.checked_mul(1000))
                    .filter(|end| *end > kickoff && (FIRST_DATE..LAST_DATE).contains(end)),
                raw_time,
                observed_at: now,
                parser_version: 2,
                sport: None,
                event_ref: None,
                legacy_id: None,
                kickoff_lineage: None,
            };
            if !add(&mut observations, &mut indices, row) {
                return invalid();
            }
        }
    }
    if categories.is_empty() {
        return invalid();
    }
    complete(observations)
}

fn valid_ppv_path(path: &str, league: League) -> bool {
    static NORMAL: OnceLock<Regex> = OnceLock::new();
    static F1: OnceLock<Regex> = OnceLock::new();
    let normal = NORMAL.get_or_init(|| {
        Regex::new(r"^(?:cfb|nfl|nba|wnba|nhl|mlb)/\d{4}-\d{2}-\d{2}/[a-z0-9-]+$")
            .expect("fixed PPV route")
    });
    let f1 = F1.get_or_init(|| {
        Regex::new(r"^f1/\d{4}/[a-z0-9-]+/(?:fp[123]|sprint-q|sprint|qualifying|race)$")
            .expect("fixed F1 route")
    });
    if league == League::F1 {
        f1.is_match(path)
    } else if matches!(
        league,
        League::Wwe | League::Tna | League::Aew | League::Wrestling
    ) {
        static WRESTLING: OnceLock<Regex> = OnceLock::new();
        WRESTLING.get_or_init(|| Regex::new(r"^(?:(?:wwe|tna|aew)/\d{4}-\d{2}-\d{2}|[a-z0-9]+(?:-[a-z0-9]+)*-[1-9][0-9]{0,18})$").unwrap())
            .is_match(path)
    } else {
        normal.is_match(path)
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct StreamRef {
    pub source: String,
    pub id: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct LiveSportProEvent {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub category: String,
    pub date: i64,
    pub teams: Option<Teams>,
    pub sources: Vec<StreamRef>,
}

pub(crate) fn valid_livesportpro_event(event: &LiveSportProEvent) -> bool {
    !event.id.is_empty()
        && event.id.len() <= 160
        && !event.title.is_empty()
        && event
            .teams
            .as_ref()
            .is_none_or(|teams| !teams.home.name.is_empty() && !teams.away.name.is_empty())
        && event.sources.iter().all(|reference| {
            !reference.source.is_empty()
                && reference.source.len() <= 40
                && !reference.id.is_empty()
                && reference.id.len() <= 160
        })
}

pub(crate) fn valid_catalog_event_id(id: &str) -> bool {
    static ID: OnceLock<Regex> = OnceLock::new();
    ID.get_or_init(|| {
        Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$").expect("fixed event ID expression")
    })
    .is_match(id)
}

pub(crate) fn livesportpro_event_url(id: &str) -> String {
    format!("{}#{id}", crate::livesportpro::CATALOG)
}

enum CatalogCategory {
    League(League),
    Matchup,
    Unsupported,
}

fn normalized_category(category: &str) -> String {
    let label = category.to_ascii_lowercase().replace(['-', '_'], " ");
    let label = label.split_whitespace().collect::<Vec<_>>().join(" ");
    match label.as_str() {
        "mma" => "fight".to_string(),
        "motor sports" | "motorsports" | "f1" | "motogp" => "motor-sports".to_string(),
        _ => label,
    }
}

pub(crate) fn catalog_sport(category: &str) -> Option<crate::types::Sport> {
    use crate::types::Sport;
    match normalized_category(category).as_str() {
        "american football" | "football" => Some(Sport::Football),
        "basketball" => Some(Sport::Basketball),
        "hockey" | "ice hockey" => Some(Sport::Hockey),
        "baseball" => Some(Sport::Baseball),
        "motor-sports" => Some(Sport::Motorsport),
        "fight" | "ufc" | "boxing" => Some(Sport::Combat),
        "wrestling" => Some(Sport::Wrestling),
        _ => None,
    }
}
pub(crate) fn publication_scope(
    category: &str,
    title: &str,
) -> (Option<League>, Option<crate::types::Sport>) {
    let league = match catalog_category(category) {
        CatalogCategory::League(league) => Some(league),
        _ => catalog_league(category, title, ""),
    };
    (
        league,
        league
            .map(crate::identity::sport)
            .or_else(|| catalog_sport(category)),
    )
}

fn catalog_category(category: &str) -> CatalogCategory {
    let label = normalized_category(category);
    match label.as_str() {
        "nfl" => CatalogCategory::League(League::Nfl),
        "ncaaf" | "ncaa football" | "college football" | "ncaa division 1 football" => {
            CatalogCategory::League(League::Ncaaf)
        }
        "nba" => CatalogCategory::League(League::Nba),
        "wnba" => CatalogCategory::League(League::Wnba),
        "nhl" => CatalogCategory::League(League::Nhl),
        "mlb" => CatalogCategory::League(League::Mlb),
        "american football" | "basketball" | "hockey" | "ice hockey" | "baseball"
        | "main events" | "streams today" | "motor-sports" | "fight" | "ufc" | "boxing"
        | "wrestling" => CatalogCategory::Matchup,
        _ => CatalogCategory::Unsupported,
    }
}

pub(crate) fn catalog_league(category: &str, title: &str, id: &str) -> Option<League> {
    let category = normalized_category(category);
    let category = category.as_str();
    if matches!(category, "fight" | "ufc" | "wrestling")
        && let Some(league) = crate::wrestling::league(title)
    {
        return Some(league);
    }
    if category == "wrestling" {
        return Some(League::Wrestling);
    }
    if crate::combat::is_ufc_card_title(title) && matches!(category, "fight" | "ufc") {
        return Some(League::Ufc);
    }
    if !crate::combat::is_ufc_card_title(title)
        && (category == "boxing"
            || matches!(category, "fight" | "ufc") && crate::combat::is_boxing_card_title(title))
    {
        return Some(League::Boxing);
    }
    if category != "motor-sports" {
        return None;
    }
    static CUP: OnceLock<Regex> = OnceLock::new();
    static TRUCK: OnceLock<Regex> = OnceLock::new();
    let label = title.to_ascii_lowercase();
    let id_label = id.to_ascii_lowercase().replace('-', " ");
    let cup = CUP
        .get_or_init(|| Regex::new(r"\bnascar cup series\b").expect("fixed Cup series expression"));
    let truck = TRUCK.get_or_init(|| {
        Regex::new(r"\bnascar truck series\b").expect("fixed Truck series expression")
    });
    let cup = cup.is_match(&label) || cup.is_match(&id_label);
    let truck = truck.is_match(&label) || truck.is_match(&id_label);
    if cup || truck {
        static OTHER_SERIES: OnceLock<Regex> = OnceLock::new();
        let other_series = OTHER_SERIES.get_or_init(|| {
            Regex::new(r"\b(?:nascar xfinity series|motogp|formula 1|f1)\b")
                .expect("fixed conflicting series expression")
        });
        if other_series.is_match(&label) || other_series.is_match(&id_label) {
            return None;
        }
        return match (cup, truck) {
            (true, false) => Some(League::NascarCup),
            (false, true) => Some(League::NascarTruck),
            _ => None,
        };
    }
    static F1: OnceLock<Regex> = OnceLock::new();
    if F1
        .get_or_init(|| Regex::new(r"^(?:formula 1|f1)\b").expect("fixed F1 title expression"))
        .is_match(&label)
    {
        Some(League::F1)
    } else if label.contains("motogp") {
        Some(League::Motogp)
    } else if ["supercars", "super formula", "elms", "moto2", "moto3"]
        .iter()
        .any(|word| label.contains(word))
    {
        Some(League::Motorsport)
    } else {
        None
    }
}

impl LiveSportProEvent {
    pub(crate) fn publication(&self) -> Option<crate::identity::Publication> {
        let title = self.title.trim();
        let league = match catalog_category(&self.category) {
            CatalogCategory::League(league) => Some(league),
            _ => catalog_league(&self.category, title, &self.id),
        };
        let wrestling = matches!(
            league,
            Some(League::Wwe | League::Tna | League::Aew | League::Wrestling)
        );
        let mut row = crate::identity::Publication {
            title: title.to_owned(),
            category: (!self.category.is_empty()).then(|| self.category.clone()),
            teams: if wrestling {
                None
            } else {
                self.teams
                    .as_ref()
                    .map(|teams| [teams.home.name.clone(), teams.away.name.clone()])
            },
            league,
            sport: if wrestling {
                Some(crate::types::Sport::Wrestling)
            } else {
                catalog_sport(&self.category)
            },
            kickoff: Some(self.date),
            ..Default::default()
        };
        crate::livesportpro::identify(self, &mut row)?;
        Some(row)
    }
}

fn parse_livesportpro(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    let Ok(events) = serde_json::from_str::<Vec<LiveSportProEvent>>(body) else {
        return invalid();
    };
    let mut observations = Vec::new();
    let mut seen = HashMap::<String, (String, i64, Option<[String; 2]>)>::new();
    for event in events {
        if !valid_livesportpro_event(&event) {
            return invalid();
        }
        if event.date < FIRST_DATE || event.date > now + WEEK || !valid_catalog_event_id(&event.id)
        {
            continue;
        }
        let Some(row) = event.publication() else {
            continue;
        };
        let key = (event.title.clone(), event.date, row.teams.clone());
        if let Some(previous) = seen.get(&event.id) {
            if previous != &key {
                return invalid();
            }
            continue;
        }
        seen.insert(event.id.clone(), key);
        if matches!(
            catalog_category(&event.category),
            CatalogCategory::Unsupported
        ) && row.event_ref.is_none()
            || row.teams.is_none() && row.league.is_none()
            || matches!(
                normalized_category(&event.category).as_str(),
                "fight" | "ufc" | "boxing" | "wrestling"
            ) && row.league.is_none()
        {
            continue;
        }
        let Some(raw_time) = iso(event.date) else {
            return invalid();
        };
        observations.push(Observation {
            id: format!("{}:{}", source.id, event.id),
            source_id: source.id.clone(),
            url: livesportpro_event_url(&event.id),
            title: row.title,
            teams: row.teams,
            league: row.league,
            kickoff: row.kickoff,
            ends_at: None,
            raw_time,
            observed_at: now,
            parser_version: 1,
            sport: row.sport,
            event_ref: row.event_ref,
            legacy_id: None,
            kickoff_lineage: None,
        });
    }
    complete(observations)
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct SportsbiteStream {
    pub id: String,
    #[serde(rename = "manifest_url")]
    pub manifest_url: String,
    pub format: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct SportsbiteEvent {
    pub event_key: String,
    pub title: String,
    pub start: String,
    #[serde(rename = "kickoffMs")]
    pub kickoff_ms: i64,
    pub category: String,
    pub teams: Option<Teams>,
    pub streams: Vec<SportsbiteStream>,
}

pub(crate) fn valid_sportsbite_event(event: &SportsbiteEvent) -> bool {
    !event.title.is_empty()
        && event
            .teams
            .as_ref()
            .is_none_or(|teams| !teams.home.name.is_empty() && !teams.away.name.is_empty())
        && event
            .streams
            .iter()
            .all(|stream| url::Url::parse(&stream.manifest_url).is_ok())
}

#[derive(Deserialize)]
struct SportsbiteDay {
    date: String,
    events: Vec<serde_json::Value>,
}

#[derive(Deserialize)]
struct SportsbiteCatalog {
    scraped_at: String,
    days: Vec<SportsbiteDay>,
}

pub(crate) const SPORTSBITE_BOARD: &str = "https://sportsbite.org/api/board/streams";
pub(crate) const SPORTSBITE_MATCHES: &str = "https://sportsbite.org/api/forestgump/matches";

#[derive(Serialize, Deserialize)]
pub(crate) struct SportsbitePages {
    pub matches: String,
    pub board: String,
}

fn sportsbite_events(catalog: SportsbiteCatalog) -> Option<Vec<SportsbiteEvent>> {
    let mut events = Vec::new();
    for day in catalog.days {
        let _ = day.date;
        for mut value in day.events {
            let category = value.get("category")?.as_str()?;
            if matches!(catalog_category(category), CatalogCategory::Unsupported) {
                continue;
            }
            // The site now omits event_key and builds it from the slug unless the row links a PPV event.
            if value.get("event_key").is_none() && value.pointer("/cross_ids/ppv").is_none() {
                let slug = value.get("slug").or_else(|| value.get("slug_base"));
                let key = format!("fg-{}", slug?.as_str()?);
                value["event_key"] = key.into();
            }
            events.push(serde_json::from_value(value).ok()?);
        }
    }
    Some(events)
}

pub(crate) fn sportsbite_event_url(key: &str) -> Option<String> {
    if let Some(id) = key.strip_prefix("ppv-") {
        return id
            .parse::<i64>()
            .ok()
            .filter(|n| *n > 0 && n.to_string() == id)
            .map(|_| format!("https://sportsbite.org/watch/{key}"));
    }
    static KEY: OnceLock<Regex> = OnceLock::new();
    KEY.get_or_init(|| {
        Regex::new(r"^fg-(?:streamed-[a-z0-9]+(?:[-_][a-z0-9]+)*|[a-z0-9]+(?:-[a-z0-9]+)*)$")
            .expect("fixed SportsBite key expression")
    })
    .is_match(key)
    .then(|| format!("https://sportsbite.org/event/{key}"))
}

fn sportsbite_league(event: &SportsbiteEvent) -> Option<League> {
    if normalized_category(&event.category) != "motor-sports" {
        return catalog_league(&event.category, &event.title, &event.event_key);
    }
    let title = event.title.to_ascii_lowercase();
    static F1: OnceLock<Regex> = OnceLock::new();
    static NASCAR: OnceLock<Regex> = OnceLock::new();
    static CUP: OnceLock<Regex> = OnceLock::new();
    static TRUCK: OnceLock<Regex> = OnceLock::new();
    if F1
        .get_or_init(|| {
            Regex::new(r"^(?:f1|formula 1|singapore grand prix)\b")
                .expect("fixed F1 title expression")
        })
        .is_match(&title)
    {
        Some(League::F1)
    } else if title.contains("motogp") {
        Some(League::Motogp)
    } else if NASCAR
        .get_or_init(|| Regex::new(r"^nascar\b").expect("fixed NASCAR title expression"))
        .is_match(&title)
    {
        if CUP
            .get_or_init(|| Regex::new(r"\bcup\b").expect("fixed Cup title expression"))
            .is_match(&title)
        {
            Some(League::NascarCup)
        } else if TRUCK
            .get_or_init(|| Regex::new(r"\btruck\b").expect("fixed Truck title expression"))
            .is_match(&title)
        {
            Some(League::NascarTruck)
        } else {
            Some(League::Motorsport)
        }
    } else if ["supercars", "super formula", "elms", "moto2", "moto3"]
        .iter()
        .any(|word| title.contains(word))
    {
        Some(League::Motorsport)
    } else {
        None
    }
}

fn parse_sportsbite(body: &str, now: i64) -> ListingResult {
    let Ok(pages) = serde_json::from_str::<SportsbitePages>(body) else {
        return parse_sportsbite_page(body, now);
    };
    let mut matches = parse_sportsbite_page(&pages.matches, now);
    let board = parse_ppv("sportsbite", &pages.board, now);
    matches.observations.extend(board.observations);
    if matches.observations.is_empty()
        && (matches.outcome == ListingOutcome::ParserChanged
            || board.outcome == ListingOutcome::ParserChanged)
    {
        return invalid();
    }
    complete(matches.observations)
}

fn parse_sportsbite_page(body: &str, now: i64) -> ListingResult {
    let Ok(catalog) = serde_json::from_str::<SportsbiteCatalog>(body) else {
        return parse_ppv("sportsbite", body, now);
    };
    static SCRAPE: OnceLock<Regex> = OnceLock::new();
    if !SCRAPE
        .get_or_init(|| {
            Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
                .expect("fixed scrape time expression")
        })
        .is_match(&catalog.scraped_at)
    {
        return invalid();
    }
    let Some(scraped_at) = DateTime::parse_from_rfc3339(&catalog.scraped_at)
        .ok()
        .map(|date| date.timestamp_millis())
    else {
        return invalid();
    };
    if scraped_at > now + 60_000 || now - scraped_at >= 30 * 60_000 {
        return invalid();
    }
    let Some(events) = sportsbite_events(catalog) else {
        return invalid();
    };
    let mut observations = Vec::new();
    let mut seen = HashMap::<String, (String, i64, Option<[String; 2]>)>::new();
    for event in events {
        if !valid_sportsbite_event(&event) {
            return invalid();
        }
        let teams = event
            .teams
            .as_ref()
            .map(|teams| [teams.home.name.clone(), teams.away.name.clone()]);
        let league = match catalog_category(&event.category) {
            CatalogCategory::Unsupported => continue,
            CatalogCategory::League(league) => Some(league),
            CatalogCategory::Matchup => sportsbite_league(&event),
        };
        if teams.is_none() && league.is_none() {
            continue;
        }
        if event.kickoff_ms < FIRST_DATE || event.kickoff_ms > now + WEEK {
            continue;
        }
        let Some(url) = sportsbite_event_url(&event.event_key) else {
            return invalid();
        };
        if DateTime::parse_from_rfc3339(&event.start)
            .ok()
            .map(|date| date.timestamp_millis())
            != Some(event.kickoff_ms)
        {
            return invalid();
        }
        let key = (event.title.clone(), event.kickoff_ms, teams.clone());
        if let Some(previous) = seen.get(&event.event_key) {
            if previous != &key {
                return invalid();
            }
            continue;
        }
        seen.insert(event.event_key.clone(), key);
        observations.push(Observation {
            id: format!("sportsbite:{}", event.event_key),
            source_id: "sportsbite".to_string(),
            url,
            title: event.title,
            teams,
            league,
            kickoff: Some(event.kickoff_ms),
            ends_at: None,
            raw_time: event.start,
            observed_at: now,
            parser_version: 1,
            sport: if league.is_some_and(|l| {
                matches!(
                    l,
                    League::Wwe | League::Tna | League::Aew | League::Wrestling
                )
            }) {
                Some(crate::types::Sport::Wrestling)
            } else {
                catalog_sport(&event.category)
            },
            event_ref: None,
            legacy_id: None,
            kickoff_lineage: None,
        });
    }
    complete(observations)
}

#[derive(Deserialize)]
pub(crate) struct SwacEvent {
    pub id: String,
    title: String,
    #[serde(rename = "type")]
    event_type: String,
    live: bool,
    #[serde(rename = "freeBehavior")]
    free_behavior: String,
    description: String,
    #[serde(rename = "goLiveTime")]
    go_live_time: Option<String>,
}

pub(crate) fn swac_matchup(event: &SwacEvent) -> Option<([String; 2], i64, i64)> {
    static ID: OnceLock<Regex> = OnceLock::new();
    static TITLE: OnceLock<Regex> = OnceLock::new();
    static TIME: OnceLock<Regex> = OnceLock::new();
    if !ID
        .get_or_init(|| Regex::new(r"^[a-f0-9]{32}$").expect("fixed SWAC ID expression"))
        .is_match(&event.id)
        || event.event_type != "video"
        || !event.live
        || !matches!(event.free_behavior.as_str(), "allow" | "allow_ads")
    {
        return None;
    }
    let title = TITLE
        .get_or_init(|| {
            Regex::new(r"^Football \((\d{1,2})/(\d{1,2})/(\d{2})\) (.+?) vs (.+?)\s*$")
                .expect("fixed SWAC title expression")
        })
        .captures(&event.title)?;
    let time = TIME
        .get_or_init(|| {
            Regex::new(
                r"^([A-Za-z]+)\s+(\d{1,2}),\s+(20\d{2})\s*\|\s*(\d{1,2}):(\d{2})\s*(AM|PM)\s+CT\b",
            )
            .expect("fixed SWAC time expression")
        })
        .captures(event.description.trim())?;
    const MONTHS: [&str; 12] = [
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
    ];
    let month = MONTHS.iter().position(|value| *value == &time[1])? as u32 + 1;
    let day: u32 = time[2].parse().ok()?;
    let year: i32 = time[3].parse().ok()?;
    let hour: u32 = time[4].parse().ok()?;
    let minute: u32 = time[5].parse().ok()?;
    if title[1].parse::<u32>().ok()? != month
        || title[2].parse::<u32>().ok()? != day
        || 2000 + title[3].parse::<i32>().ok()? != year
        || !(1..=12).contains(&hour)
        || minute > 59
    {
        return None;
    }
    let hour24 = hour % 12 + if &time[6] == "PM" { 12 } else { 0 };
    let local = NaiveDate::from_ymd_opt(year, month, day)?.and_hms_opt(hour24, minute, 0)?;
    let kickoff = match Chicago.from_local_datetime(&local) {
        LocalResult::Single(date) => date.timestamp_millis(),
        _ => return None,
    };
    let preroll = DateTime::parse_from_rfc3339(event.go_live_time.as_deref()?)
        .ok()?
        .timestamp_millis();
    if preroll > kickoff || kickoff - preroll > 3_600_000 {
        return None;
    }
    Some((
        [title[4].trim().to_string(), title[5].trim().to_string()],
        kickoff,
        preroll,
    ))
}

fn parse_swac(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    let Ok(input) = serde_json::from_str::<Vec<serde_json::Value>>(body) else {
        return invalid();
    };
    let mut observations = Vec::new();
    let mut indices = HashMap::new();
    for value in input {
        let Ok(event) = serde_json::from_value::<SwacEvent>(value) else {
            continue;
        };
        let Some((teams, kickoff, _)) = swac_matchup(&event) else {
            continue;
        };
        if kickoff > now + WEEK || kickoff < now - 12 * 3_600_000 {
            continue;
        }
        let Some(raw_time) = iso(kickoff) else {
            continue;
        };
        let row = Observation {
            id: format!("{}:{}", source.id, event.id),
            source_id: source.id.clone(),
            url: crate::http::swac_program_url(&event.id),
            title: format!("{} vs {}", teams[0], teams[1]),
            teams: Some(teams),
            league: Some(League::Ncaaf),
            kickoff: Some(kickoff),
            ends_at: None,
            raw_time,
            observed_at: now,
            parser_version: 1,
            sport: None,
            event_ref: None,
            legacy_id: None,
            kickoff_lineage: None,
        };
        if !add(&mut observations, &mut indices, row) {
            return invalid();
        }
    }
    complete(observations)
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct SportsfeedLink {
    #[serde(rename = "websiteLink")]
    pub website_link: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub streamer: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct SportsfeedGame {
    #[serde(rename = "teamA")]
    pub team_a: String,
    #[serde(rename = "teamB")]
    pub team_b: String,
    #[serde(rename = "matchDate")]
    pub match_date: String,
    #[serde(rename = "sourceLink")]
    pub source_link: String,
    #[serde(rename = "streamerLinks")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub streamer_links: Option<Vec<SportsfeedLink>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub player2: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trendy: Option<String>,
    #[serde(rename = "websiteLink")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub website_link: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct SportsfeedGroup {
    #[serde(rename = "subCategoryName")]
    name: String,
    games: Vec<SportsfeedGame>,
}

#[derive(Deserialize, Serialize)]
struct SportsfeedCategory {
    #[serde(rename = "categoryName")]
    name: String,
    #[serde(rename = "subCategories")]
    groups: Vec<SportsfeedGroup>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SportsfeedInput {
    Categories(Vec<SportsfeedCategory>),
    Envelope {
        categories: Vec<SportsfeedCategory>,
        complete: bool,
    },
}

pub(crate) fn component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

pub(crate) fn sportsfeed_event_url(team_a: &str, team_b: &str) -> String {
    format!(
        "https://sportsfeed24.st/fixture/{}-vs-{}",
        component(team_a),
        component(team_b)
    )
}

pub(crate) fn sportsfeed_link_id(value: &str) -> Option<String> {
    if let Some(slug) = value.strip_prefix("https://totalsporteki.skin/") {
        // Concurrent games share the time suffix, so the matchup is part of the ID.
        static SLUG: OnceLock<Regex> = OnceLock::new();
        let pattern = SLUG.get_or_init(|| Regex::new(r"^(?:[a-z0-9]+-)+[0-9]{8,10}$").unwrap());
        return (slug.len() <= 240 && pattern.is_match(slug)).then(|| slug.to_string());
    }
    static PATH: OnceLock<Regex> = OnceLock::new();
    let url = url::Url::parse(value).ok()?;
    if url.scheme() != "https"
        || !matches!(
            url.host_str(),
            Some("totalsportek1.is" | "links.totalsportek1.is")
        )
        || url.username() != ""
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.as_str() != value
    {
        return None;
    }
    let path = PATH.get_or_init(|| {
        Regex::new(r"^/(?:game/)?[a-z0-9]+(?:-[a-z0-9]+)*/(\d{1,10})/$")
            .expect("fixed SportsFeed24 event route")
    });
    Some(path.captures(url.path())?.get(1)?.as_str().to_string())
}

pub(crate) fn sportsfeed_kickoff(value: &str) -> Option<i64> {
    static FORMAT: OnceLock<Regex> = OnceLock::new();
    if !FORMAT.get_or_init(|| Regex::new(r"^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$")
        .expect("fixed GMT expression")).is_match(value) { return None; }
    let millis = NaiveDateTime::parse_from_str(value, "%a, %d %b %Y %H:%M:%S GMT")
        .ok()?
        .and_utc()
        .timestamp_millis();
    (FIRST_DATE..LAST_DATE).contains(&millis).then_some(millis)
}

fn sportsfeed_league(category: &str, team_a: &str) -> Option<League> {
    static F1: OnceLock<Regex> = OnceLock::new();
    static NASCAR: OnceLock<Regex> = OnceLock::new();
    static CUP: OnceLock<Regex> = OnceLock::new();
    static TRUCK: OnceLock<Regex> = OnceLock::new();
    let label = category.to_ascii_lowercase();
    match label.as_str() {
        "ufc" | "mma" => Some(League::Ufc),
        "boxing" => Some(League::Boxing),
        "f1" if F1
            .get_or_init(|| Regex::new(r"(?i)^f1\b").expect("fixed F1 team expression"))
            .is_match(team_a) =>
        {
            Some(League::F1)
        }
        "f1" if NASCAR
            .get_or_init(|| Regex::new(r"(?i)^nascar\b").expect("fixed NASCAR team expression"))
            .is_match(team_a) =>
        {
            let name = team_a.to_ascii_lowercase();
            if CUP
                .get_or_init(|| Regex::new(r"\bcup\b").expect("fixed Cup team expression"))
                .is_match(&name)
            {
                Some(League::NascarCup)
            } else if TRUCK
                .get_or_init(|| Regex::new(r"\btruck\b").expect("fixed Truck team expression"))
                .is_match(&name)
            {
                Some(League::NascarTruck)
            } else {
                Some(League::Motorsport)
            }
        }
        "motogp" if team_a.to_ascii_lowercase().contains("motogp") => Some(League::Motogp),
        _ => match catalog_category(category) {
            CatalogCategory::League(league) => Some(league),
            CatalogCategory::Matchup | CatalogCategory::Unsupported => None,
        },
    }
}

fn parse_sportsfeed(body: &str, now: i64) -> ListingResult {
    let Ok(input) = serde_json::from_str::<SportsfeedInput>(body) else {
        return invalid();
    };
    let categories = match input {
        SportsfeedInput::Categories(value) => value,
        SportsfeedInput::Envelope {
            categories,
            complete,
        } => {
            let _ = complete;
            categories
        }
    };
    let mut observations = Vec::<Observation>::new();
    let mut indices = HashMap::<String, (usize, bool)>::new();
    let mut groups = categories
        .iter()
        .flat_map(|category| {
            category
                .groups
                .iter()
                .map(move |group| (&category.name, group))
        })
        .collect::<Vec<_>>();
    groups.sort_by_key(|(category, group)| !group.name.eq_ignore_ascii_case(category));
    for (category, group) in groups {
        for game in &group.games {
            if game.team_a.is_empty()
                || game.team_b.is_empty()
                || url::Url::parse(&game.source_link).is_err()
            {
                return invalid();
            }
            let Some(kickoff) = sportsfeed_kickoff(&game.match_date) else {
                continue;
            };
            let league = match catalog_category(&group.name) {
                CatalogCategory::Unsupported => continue,
                CatalogCategory::League(league) => Some(league),
                CatalogCategory::Matchup => match catalog_category(category) {
                    CatalogCategory::Unsupported => continue,
                    CatalogCategory::League(league) => Some(league),
                    CatalogCategory::Matchup => sportsfeed_league(&group.name, &game.team_a)
                        .or_else(|| sportsfeed_league(category, &game.team_a)),
                },
            };
            let Some(link_id) = sportsfeed_link_id(&game.source_link) else {
                continue;
            };
            if kickoff > now + WEEK
                || matches!(
                    game.team_b.to_ascii_lowercase().as_str(),
                    "live" | "network" | "redzone"
                ) && !matches!(
                    league,
                    Some(
                        League::F1
                            | League::NascarCup
                            | League::NascarTruck
                            | League::Motogp
                            | League::Motorsport
                            | League::Ufc
                            | League::Boxing
                    )
                )
            {
                continue;
            }
            let teams = if matches!(
                league,
                Some(
                    League::F1
                        | League::NascarCup
                        | League::NascarTruck
                        | League::Motogp
                        | League::Motorsport
                        | League::Ufc
                        | League::Boxing
                )
            ) {
                None
            } else {
                Some([game.team_a.clone(), game.team_b.clone()])
            };
            let row = Observation {
                id: format!("sportsfeed24:{link_id}"),
                source_id: "sportsfeed24".to_string(),
                url: sportsfeed_event_url(&game.team_a, &game.team_b),
                title: format!("{} vs {}", game.team_a, game.team_b),
                teams,
                league,
                kickoff: Some(kickoff),
                ends_at: None,
                raw_time: game.match_date.clone(),
                observed_at: now,
                parser_version: 1,
                sport: catalog_sport(category).or_else(|| catalog_sport(&group.name)),
                event_ref: None,
                legacy_id: None,
                kickoff_lineage: None,
            };
            let dedicated = group.name.eq_ignore_ascii_case(category);
            if let Some((index, previous_dedicated)) = indices.get_mut(&row.id) {
                let previous = &observations[*index];
                if previous.title != row.title
                    || previous.url != row.url
                    || previous.league.is_some()
                        && row.league.is_some()
                        && previous.league != row.league
                    || *previous_dedicated == dedicated
                        && previous
                            .kickoff
                            .is_none_or(|date| (date - kickoff).abs() > 3_600_000)
                {
                    return invalid();
                }
                if dedicated {
                    observations[*index] = row;
                    *previous_dedicated = true;
                }
            } else {
                indices.insert(row.id.clone(), (observations.len(), dedicated));
                observations.push(row);
            }
        }
    }
    complete(observations)
}

pub fn parse_sportsfeed_category(body: &str) -> Result<serde_json::Value, String> {
    let category: SportsfeedCategory =
        serde_json::from_str(body).map_err(|_| "parser-changed".to_string())?;
    if category
        .groups
        .iter()
        .flat_map(|group| &group.games)
        .any(|game| {
            game.team_a.is_empty()
                || game.team_b.is_empty()
                || url::Url::parse(&game.source_link).is_err()
        })
    {
        return Err("parser-changed".to_string());
    }
    serde_json::to_value(category).map_err(|_| "parser-changed".to_string())
}

#[derive(Default)]
pub(crate) struct EventCatalog {
    events: HashMap<String, Option<String>>,
}

impl EventCatalog {
    pub(crate) fn embeds(events: &[crate::embed_catalog::Event]) -> Self {
        let mut index = Self::default();
        for event in events {
            index.add(&event.id, event);
        }
        index
    }

    fn add(&mut self, id: &str, event: &impl Serialize) {
        self.events
            .entry(id.to_owned())
            .and_modify(|prior| *prior = None)
            .or_insert_with(|| serde_json::to_string(event).ok());
    }

    pub(crate) fn parse(source: &str, body: &str) -> Option<Self> {
        let mut catalog = Self::default();
        match source {
            "rockyvideo" | "streamfree" => {
                return Some(Self::embeds(&crate::embed_catalog::parse(source, body)?));
            }
            "livesportpro" => {
                for event in serde_json::from_str::<Vec<LiveSportProEvent>>(body).ok()? {
                    if !valid_livesportpro_event(&event) {
                        return None;
                    }
                    if valid_catalog_event_id(&event.id) {
                        catalog.add(&event.id, &event);
                    }
                }
            }
            SPORTSBITE_BOARD => {
                let board: PpvCatalog = serde_json::from_str(body).ok()?;
                if !board.success {
                    return None;
                }
                for entry in board.streams.into_iter().flat_map(|group| group.streams) {
                    let Some(id) = entry["id"].as_i64().filter(|id| *id > 0) else {
                        continue;
                    };
                    let key = format!("ppv-{id}");
                    if let Some(event) = sportsbite_board_event(entry, &key) {
                        catalog.add(&key, &event);
                    } else {
                        catalog.events.insert(key, None);
                    }
                }
            }
            "sportsbite" => {
                let rows = sportsbite_events(serde_json::from_str(body).ok()?)?;
                for event in rows {
                    if !valid_sportsbite_event(&event) {
                        return None;
                    }
                    catalog.add(&event.event_key, &event);
                }
            }
            "streamcenter" | "streamcenter-nba" | "streamcenter-nhl" | "streamcenter-mlb" => {
                for event in streamcenter_catalog(body).ok()? {
                    catalog.add(&event.id, &event);
                }
            }
            _ => return None,
        }
        Some(catalog)
    }

    pub(crate) fn get(&self, id: &str) -> Option<&str> {
        self.events.get(id)?.as_deref()
    }
}

fn sportsbite_board_event(entry: serde_json::Value, key: &str) -> Option<SportsbiteEvent> {
    let streams = std::iter::once(&entry)
        .chain(entry["substreams"].as_array().into_iter().flatten())
        .filter_map(|stream| {
            let id = stream["id"].as_i64().filter(|n| *n > 0)?;
            let url = stream["iframe"]
                .as_str()
                .filter(|url| url.starts_with("https://"))?;
            Some(SportsbiteStream {
                id: format!("ppv-{id}"),
                manifest_url: url.to_string(),
                format: "iframe".to_string(),
            })
        })
        .collect();
    let event: PpvEvent = serde_json::from_value(entry).ok()?;
    let kickoff_ms = event.starts_at.checked_mul(1000)?;
    let title = normalized(&event.name);
    let teams = ppv_teams(&title).map(|[home, away]| Teams {
        home: NamedTeam { name: home },
        away: NamedTeam { name: away },
    });
    Some(SportsbiteEvent {
        event_key: key.to_string(),
        title,
        start: iso(kickoff_ms)?,
        kickoff_ms,
        category: event.tag,
        teams,
        streams,
    })
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct StreamcenterMatch {
    pub id: String,
    pub title: String,
    pub category: String,
    pub date: i64,
    pub teams: Teams,
    pub sources: Vec<StreamRef>,
}

const STREAMCENTER_ROUTES: [(League, &str, &str); 5] = [
    (League::Ncaaf, "football-college-football", "streamcenter"),
    (League::Nba, "basketball-nba", "streamcenter-nba"),
    (League::Wnba, "basketball-wnba", "streamcenter-nba"),
    (League::Nhl, "hockey-nhl", "streamcenter-nhl"),
    (League::Mlb, "baseball-mlb", "streamcenter-mlb"),
];

pub(crate) fn streamcenter_route(league: League) -> Option<(&'static str, &'static str)> {
    let (_, name, _) = STREAMCENTER_ROUTES
        .into_iter()
        .find(|entry| entry.0 == league)?;
    Some((name, name.split_once('-')?.0))
}

pub(crate) fn streamcenter_event_identity(id: &str) -> Option<(League, &str, &'static str)> {
    let (name, number) = id.strip_prefix("event-espn-league-")?.rsplit_once('-')?;
    let (league, _, source) = STREAMCENTER_ROUTES
        .into_iter()
        .find(|entry| entry.1 == name)?;
    ((5..=12).contains(&number.len()) && number.bytes().all(|digit| digit.is_ascii_digit()))
        .then_some((league, number, source))
}

pub(crate) fn valid_streamcenter_match(event: &StreamcenterMatch) -> bool {
    let Some((_, category)) = streamcenter_event_identity(&event.id)
        .and_then(|(league, _, _)| streamcenter_route(league))
    else {
        return false;
    };
    let Some(title_teams) = catalog_teams(&event.title) else {
        return false;
    };
    let home = &event.teams.home.name;
    let away = &event.teams.away.name;
    event.category == category
        && (FIRST_DATE..LAST_DATE).contains(&event.date)
        && !home.is_empty()
        && home.len() <= 160
        && !away.is_empty()
        && away.len() <= 160
        && home != away
        && event.title.len() <= 400
        && (title_teams == [home.clone(), away.clone()]
            || title_teams == [away.clone(), home.clone()])
        && event.sources.len() <= 24
        && event
            .sources
            .iter()
            .filter(|group| group.source == "iframe" && group.id == event.id)
            .count()
            == 1
        && event
            .sources
            .iter()
            .map(|group| (&group.source, &group.id))
            .collect::<HashSet<_>>()
            .len()
            == event.sources.len()
}

fn streamcenter_catalog(body: &str) -> Result<Vec<StreamcenterMatch>, String> {
    let rows: Vec<serde_json::Value> = serde_json::from_str(body).map_err(|_| "parser-changed")?;
    if rows.len() > 200 {
        return Err("parser-changed".into());
    }
    let mut events = Vec::new();
    let mut ids = HashSet::new();
    for row in rows {
        let id = row
            .get("id")
            .and_then(serde_json::Value::as_str)
            .ok_or("parser-changed")?;
        if streamcenter_event_identity(id).is_none() {
            continue;
        }
        let event: StreamcenterMatch = serde_json::from_value(row).map_err(|_| "parser-changed")?;
        if !valid_streamcenter_match(&event) || !ids.insert(event.id.clone()) {
            return Err("parser-changed".into());
        }
        events.push(event);
    }
    Ok(events)
}

fn parse_streamcenter(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    let Ok(events) = streamcenter_catalog(body) else {
        return invalid();
    };
    let mut observations = Vec::new();
    for event in events {
        let Some((league, event_id, source_id)) = streamcenter_event_identity(&event.id) else {
            return invalid();
        };
        if source_id != source.id || !source.leagues.contains(&league) {
            continue;
        }
        observations.push(Observation {
            id: format!("{}:{}", source.id, event.id),
            source_id: source.id.clone(),
            url: format!("https://streamcenter.st/watch/{}", event.id),
            title: format!("{} vs {}", event.teams.home.name, event.teams.away.name),
            teams: Some([event.teams.home.name, event.teams.away.name]),
            league: Some(league),
            kickoff: Some(event.date),
            ends_at: None,
            raw_time: iso(event.date).unwrap_or_default(),
            observed_at: now,
            parser_version: 3,
            sport: None,
            event_ref: Some(crate::types::ProviderEventRef::Espn {
                league,
                id: event_id.into(),
            }),
            legacy_id: None,
            kickoff_lineage: None,
        });
    }
    complete(observations)
}

pub(crate) fn select_streamcenter_event(body: &str, id: &str) -> Result<StreamcenterMatch, String> {
    let events = streamcenter_catalog(body)?;
    let mut selected = events.into_iter().filter(|event| event.id == id);
    let event = selected.next().ok_or("parser-changed")?;
    if selected.next().is_some() {
        return Err("parser-changed".into());
    }
    Ok(event)
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct PiratecatGame {
    #[serde(deserialize_with = "piratecat_id")]
    pub id: String,
    pub home_team: String,
    pub away_team: String,
    pub game_date: String,
    pub sport_name: String,
    pub status: String,
    pub home_streams: Vec<serde_json::Value>,
    pub away_streams: Vec<serde_json::Value>,
}

fn piratecat_id<'de, D: serde::Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Id {
        Text(String),
        Number(u64),
    }
    match Id::deserialize(input)? {
        Id::Text(id) => Ok(id),
        Id::Number(id) if id <= 9_007_199_254_740_991 => Ok(id.to_string()),
        Id::Number(_) => Err(serde::de::Error::custom("unsafe numeric event ID")),
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct PiratecatSchedule {
    pub date: String,
    pub games: Vec<PiratecatGame>,
}

pub(crate) const PIRATECAT_LISTING: &str =
    "https://piratecat.store/api_schedule.php?action=get_schedule";

pub(crate) fn piratecat_event_url(date: &str) -> String {
    format!("{PIRATECAT_LISTING}&date={date}")
}

pub(crate) fn piratecat_source_dates(now: i64) -> Option<Vec<String>> {
    let window = crate::pipeline::domain::feed_window(now)?;
    let start = NaiveDate::parse_from_str(&window.days[0], "%Y-%m-%d").ok()?;
    let end = NaiveDate::parse_from_str(&window.days[1], "%Y-%m-%d")
        .ok()?
        .succ_opt()?;
    let first = Chicago
        .from_local_datetime(&start.and_hms_opt(0, 0, 0)?)
        .single()?
        .with_timezone(&chrono_tz::America::New_York)
        .date_naive();
    let last = (Chicago
        .from_local_datetime(&end.and_hms_opt(0, 0, 0)?)
        .single()?
        - chrono::Duration::milliseconds(1))
    .with_timezone(&chrono_tz::America::New_York)
    .date_naive();
    Some(
        (0..=last.signed_duration_since(first).num_days())
            .map(|offset| {
                (first + chrono::Duration::days(offset))
                    .format("%Y-%m-%d")
                    .to_string()
            })
            .collect(),
    )
}

pub(crate) fn piratecat_player_url(value: &str, key: &str) -> Option<(String, u32)> {
    let number = key.strip_prefix("ch")?.parse::<u32>().ok()?;
    if !(1..=100).contains(&number) || key != format!("ch{number:02}") {
        return None;
    }
    let absolute = if value.starts_with('/') {
        format!("https://piratecat.store{value}")
    } else {
        value.into()
    };
    if absolute.len() > 160 {
        return None;
    }
    static PLAYER: OnceLock<Regex> = OnceLock::new();
    let captures = PLAYER.get_or_init(|| Regex::new(r"^https://piratecat\.store/smartplayer\.php\?hd=[a-z0-9]+(?:-[a-z0-9]+)*=(ch[0-9]{2,3})$").unwrap()).captures(&absolute)?;
    (captures.get(1)?.as_str() == key).then_some((absolute, number))
}

pub(crate) fn piratecat_kickoff(value: &str) -> Option<i64> {
    let local = NaiveDateTime::parse_from_str(value, "%Y-%m-%d %H:%M:%S").ok()?;
    if local.format("%Y-%m-%d %H:%M:%S").to_string() != value {
        return None;
    }
    chrono_tz::America::New_York
        .from_local_datetime(&local)
        .single()
        .map(|at| at.timestamp_millis())
}

impl PiratecatGame {
    pub(crate) fn league(&self) -> Option<League> {
        match self.sport_name.as_str() {
            "NFL" => Some(League::Nfl),
            "NBA" => Some(League::Nba),
            "NHL" => Some(League::Nhl),
            "MLB" => Some(League::Mlb),
            _ => None,
        }
    }
    pub(crate) fn observation(&self, date: &str, now: i64) -> Option<Observation> {
        let league = self.league()?;
        Some(Observation {
            id: format!("piratecat:{date}:{}", self.id),
            source_id: "piratecat".into(),
            url: piratecat_event_url(date),
            title: format!("{} at {}", self.away_team, self.home_team),
            teams: Some([self.home_team.clone(), self.away_team.clone()]),
            league: Some(league),
            kickoff: Some(piratecat_kickoff(&self.game_date)?),
            ends_at: None,
            raw_time: self.game_date.clone(),
            observed_at: now,
            parser_version: 2,
            sport: Some(crate::identity::sport(league)),
            event_ref: None,
            legacy_id: None,
            kickoff_lineage: None,
        })
    }
}

pub(crate) fn piratecat_schedule(body: &str) -> Result<PiratecatSchedule, String> {
    let schedule: PiratecatSchedule = serde_json::from_str(body).map_err(|_| "parser-changed")?;
    let date =
        NaiveDate::parse_from_str(&schedule.date, "%Y-%m-%d").map_err(|_| "parser-changed")?;
    if date.format("%Y-%m-%d").to_string() != schedule.date || schedule.games.len() > 300 {
        return Err("parser-changed".into());
    }
    let mut ids = HashSet::new();
    for game in &schedule.games {
        if !(1..=20).contains(&game.id.len())
            || !game.id.bytes().all(|b| b.is_ascii_digit())
            || !ids.insert(&game.id)
            || game.home_team.trim().is_empty()
            || game.away_team.trim().is_empty()
            || game.home_team.len() > 120
            || game.away_team.len() > 120
            || !game.game_date.starts_with(&format!("{} ", schedule.date))
            || piratecat_kickoff(&game.game_date).is_none()
            || game.home_streams.len() > 100
            || game.away_streams.len() > 100
        {
            return Err("parser-changed".into());
        }
    }
    Ok(schedule)
}

fn parse_piratecat(body: &str, now: i64) -> ListingResult {
    let bodies = if let Ok(input) = serde_json::from_str::<Vec<serde_json::Value>>(body) {
        input
    } else if let Ok(input) = serde_json::from_str::<serde_json::Value>(body) {
        vec![input]
    } else {
        return invalid();
    };
    let mut dates = HashSet::new();
    let mut observations = Vec::new();
    for body in bodies {
        let Ok(schedule) = piratecat_schedule(&body.to_string()) else {
            return invalid();
        };
        if !dates.insert(schedule.date.clone()) {
            return invalid();
        }
        for event in schedule.games {
            if let Some(row) = event.observation(&schedule.date, now) {
                observations.push(row);
            }
        }
    }
    complete(observations)
}

pub fn parse_json(source: &ListingSource, body: &str, now: i64) -> Option<ListingResult> {
    if body.trim_start().starts_with('{')
        && (source.id == "nflstreams"
            || matches!(source.family.as_str(), "vipbox" | "wrestling-post"))
    {
        return Some(crate::source_api::parse_listing(source, body, now));
    }
    if source.id == "trend48" && body.trim_start().starts_with('[') {
        return Some(crate::source_api::trend_listing(source, body, now));
    }
    match source.family.as_str() {
        "streamcenter" if source.url.contains("/api/matches/") => {
            Some(parse_streamcenter(source, body, now))
        }
        "wordpress" if body.trim_start().starts_with('{') => {
            Some(crate::published::wordpress(source, body, now))
        }
        "tvapp" => tvapp_batch(std::slice::from_ref(source), body, now).pop(),
        "ppv" => Some(parse_ppv(&source.id, body, now)),
        "rockyvideo" | "streamfree" => crate::embed_catalog::parse(&source.id, body)
            .map(|events| crate::embed_catalog::into_listing(&source.id, events, now)),
        "livesportpro" => Some(parse_livesportpro(source, body, now)),
        "sportsbite" => Some(parse_sportsbite(body, now)),
        "sportsfeed24" => Some(parse_sportsfeed(body, now)),
        "piratecat" => Some(parse_piratecat(body, now)),
        "swac" => Some(parse_swac(source, body, now)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::SourceRegistry;

    #[test]
    fn source_api_catalogs_preserve_event_identity_and_ignore_post_publication_time() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/source-api-review.json"
        ))
        .unwrap();
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let source = registry.get("streamcenter").unwrap();
        let result =
            parse_json(source, &fixture["matches"].to_string(), 1_792_016_400_000).unwrap();
        assert_eq!(result.outcome, ListingOutcome::Parsed);
        let event = result
            .observations
            .iter()
            .find(|row| row.url.ends_with("401862800"))
            .unwrap();
        assert_eq!(event.kickoff, Some(1_792_107_000_000));
        assert_eq!(
            event.teams,
            Some(["UAB Blazers".into(), "East Carolina Pirates".into()])
        );
        let source = registry.get("dudestream-nba").unwrap();
        let body = serde_json::json!({"category":fixture["category"][0],"posts":fixture["posts"]});
        let result = parse_json(source, &body.to_string(), 1_792_016_400_000).unwrap();
        let post = result
            .observations
            .iter()
            .find(|row| row.url == "https://dudestream1.com/nba3/")
            .unwrap();
        assert_eq!(post.title, "Charlotte Hornets vs Boston Celtics");
        assert_eq!(post.kickoff, None);
    }

    #[test]
    fn tvapp_mixed_catalog_keeps_each_sources_category() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let body = serde_json::json!([
            {"id":"32251","title":"Grand Slam of Darts | Day 2, Session 1","category":"darts","date":1_794_747_600_000_i64,"sources":[{"source":"ultra","id":"32251"},{"source":"nova","id":"32251","urls":["https://taifood-blog.asia/embed/grand-slam-of-darts--day-2-session-1-32251"]}]},
            {"id":"32003","title":"Ole Miss Rebels vs Oklahoma Sooners","category":"american-football","date":1_794_765_600_000_i64,"sources":[{"source":"ultra","id":"32003"},{"source":"nova","id":"32003","urls":["https://taifood-blog.asia/embed/cfb/2026-11-14/miss-ou"]}]},
            {"id":"32183","title":"Indiana Pacers vs Philadelphia 76ers","category":"basketball","date":1_794_765_600_000_i64,"sources":[{"source":"ultra","id":"32183"},{"source":"nova","id":"32183","urls":["https://taifood-blog.asia/embed/nba/2026-11-15/ind-phi"]}]},
            {"id":"32226","title":"Edmonton Oilers vs Philadelphia Flyers","category":"hockey","date":1_794_789_000_000_i64,"sources":[{"source":"ultra","id":"32226"},{"source":"nova","id":"32226","urls":["https://taifood-blog.asia/embed/nhl/2026-11-15/edm-phi"]}]}
        ])
        .to_string();
        let at = 1_794_744_000_000;
        for (id, expected) in [
            (
                "tvapp",
                Some((
                    "https://tvapp1.pk/watch/32003",
                    ["Ole Miss Rebels", "Oklahoma Sooners"],
                )),
            ),
            (
                "tvapp-nba",
                Some((
                    "https://tvapp1.pk/watch/32183",
                    ["Indiana Pacers", "Philadelphia 76ers"],
                )),
            ),
            (
                "tvapp-nhl",
                Some((
                    "https://tvapp1.pk/watch/32226",
                    ["Edmonton Oilers", "Philadelphia Flyers"],
                )),
            ),
            ("tvapp-mlb", None),
        ] {
            let source = registry.get(id).unwrap();
            assert_eq!(source.url, TVAPP_CATALOG, "{id}");
            let result = parse_json(source, &body, at).unwrap();
            match expected {
                Some((url, teams)) => {
                    assert_eq!(result.outcome, ListingOutcome::Parsed, "{id}");
                    assert_eq!(result.observations.len(), 1, "{id}");
                    assert_eq!(result.observations[0].url, url);
                    assert_eq!(result.observations[0].teams, Some(teams.map(String::from)));
                }
                None => assert_eq!(result.outcome, ListingOutcome::Empty, "{id}"),
            }
        }
    }

    fn wrestling_source(id: &str, family: &str) -> ListingSource {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "url": "https://example.test/catalog",
            "family": family,
            "leagues": ["wwe", "tna"]
        }))
        .unwrap()
    }

    #[test]
    fn livesportpro_accepts_dated_teamless_wrestling() {
        let at = 1_791_590_400_000;
        let lsp_body = serde_json::json!([{
            "id":"ppv-wwe-friday-night-smackdown",
            "title":"WWE Friday Night Smackdown",
            "category":"wrestling", "date":at, "teams":null,
            "sources":[
                {"source":"ppv:s","id":"wwe/2026-10-09"},
                {"source":"sp:admin","id":"ppv-wwe-friday-night-smackdown"}
            ]
        }]);
        let lsp = parse_json(
            &wrestling_source("livesportpro", "livesportpro"),
            &lsp_body.to_string(),
            at,
        )
        .unwrap();
        assert_eq!(lsp.observations.len(), 1);
        assert_eq!(lsp.observations[0].league, Some(League::Wwe));
        assert_eq!(lsp.observations[0].teams, None);
        assert_eq!(
            lsp.observations[0].url,
            "https://api.kultsport.com/api/matches/all#ppv-wwe-friday-night-smackdown"
        );
    }

    #[test]
    fn wrestling_listing_keeps_promotions_and_excludes_undated_channels() {
        let at = 1_791_590_400_000;
        let events = serde_json::json!([
            {"id":"raw","title":"WWE Monday Night Raw","category":"fight","date":at,"sources":[]},
            {"id":"nxt","title":"NXT No Mercy","category":"wrestling","date":at,"teams":null,"sources":[]},
            {"id":"tna","title":"TNA Impact","category":"wrestling","date":at,"sources":[]},
            {"id":"aew","title":"AEW Grand Slam: Collision","category":"wrestling","date":at,"teams":{"home":{"name":"A"},"away":{"name":"B"}},"sources":[]},
            {"id":"undated","title":"WWE NXT","category":"wrestling","date":0,"sources":[]}
        ]);
        let result = parse_json(
            &wrestling_source("livesportpro", "livesportpro"),
            &events.to_string(),
            at,
        )
        .unwrap();
        let leagues = result
            .observations
            .iter()
            .map(|row| row.league)
            .collect::<Vec<_>>();
        assert_eq!(
            leagues,
            [
                Some(League::Wwe),
                Some(League::Wwe),
                Some(League::Tna),
                Some(League::Aew)
            ]
        );
        assert!(result.observations.iter().all(|row| row.teams.is_none()));
    }

    #[test]
    fn ppv_retains_only_valid_published_wrestling_end_times() {
        let at = 1_791_750_600_000;
        let mut catalog = serde_json::json!({"success":true,"streams":[{"category":"Wrestling","streams":[
            {"id":30225,"name":"TNA Bound for Glory","tag":"Wrestling","uri_name":"tna-bound-for-glory-30225",
             "starts_at":1791750600,"ends_at":1791765000}
        ]}]});
        let source = wrestling_source("ppv", "ppv");
        let result = parse_json(&source, &catalog.to_string(), at).unwrap();
        assert_eq!(
            serde_json::to_value(&result.observations[0]).unwrap()["endsAt"],
            1_791_765_000_000_i64
        );
        for end in [
            serde_json::Value::Null,
            0.into(),
            1791750600_i64.into(),
            "later".into(),
            4102444800_i64.into(),
        ] {
            catalog["streams"][0]["streams"][0]["ends_at"] = end;
            let result = parse_json(&source, &catalog.to_string(), at).unwrap();
            assert_eq!(result.outcome, ListingOutcome::Parsed);
            assert!(
                serde_json::to_value(&result.observations[0])
                    .unwrap()
                    .get("endsAt")
                    .is_none()
            );
        }
    }

    #[test]
    fn ppv_accepts_dated_promotions_in_wrestling_group() {
        let at = 1_791_590_400_000;
        let catalog = serde_json::json!({"success":true,"streams":[{"category":"Wrestling","streams":[
            {"id":29976,"name":"WWE Friday Night Smackdown","tag":"Wrestling","uri_name":"wwe/2026-10-09","starts_at":1791590400},
            {"id":29977,"name":"AEW Grand Slam: Collision","tag":"Wrestling","uri_name":"aew/2026-10-09","starts_at":1791590400},
            {"id":29978,"name":"TNA Impact","tag":"Wrestling","uri_name":"tna/2026-10-09","starts_at":1791590400},
            {"id":29979,"name":"WWE NXT","tag":"Wrestling","uri_name":"wwe/2026-10-09","starts_at":0}
        ]}]});
        let result = parse_json(&wrestling_source("ppv", "ppv"), &catalog.to_string(), at).unwrap();
        assert_eq!(result.outcome, ListingOutcome::Parsed);
        assert_eq!(result.observations.len(), 3);
        let row = &result.observations[0];
        assert_eq!(row.id, "ppv:29976");
        assert_eq!(row.url, "https://ppv.st/live/wwe/2026-10-09");
        assert_eq!(row.league, Some(League::Wwe));
        assert_eq!(row.teams, None);

        for route in ["wwe/2026-10-10", "wwe/2026-10-09/extra", "aew/2026-10-09"] {
            let mut bad = catalog.clone();
            bad["streams"][0]["streams"][0]["uri_name"] = route.into();
            let result = parse_json(&wrestling_source("ppv", "ppv"), &bad.to_string(), at).unwrap();
            assert_ne!(result.outcome, ListingOutcome::Parsed, "{route}");
        }
    }

    #[test]
    fn json_listings_match_the_frozen_collector() {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/collector-parity.json"
        ))
        .unwrap();
        let registry = SourceRegistry::parse(&golden["expected"]["registry"].to_string()).unwrap();
        for case in [
            "tvapp",
            "tvapp-empty",
            "tvapp-malformed",
            "ppv",
            "swac",
            "livesportpro",
            "sportsbite",
            "sportsfeed24",
        ] {
            let input = &golden["inputs"]["cases"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == case)
                .unwrap();
            let source = registry.get(input["sourceId"].as_str().unwrap()).unwrap();
            let expected: ListingResult =
                serde_json::from_value(golden["expected"]["listings"][case]["parsed"].clone())
                    .unwrap();
            let now = input["at"]
                .as_i64()
                .unwrap_or_else(|| golden["at"].as_i64().unwrap());
            assert_eq!(
                parse_json(source, input["body"].as_str().unwrap(), now),
                Some(expected),
                "{case}"
            );
        }
    }

    #[test]
    fn college_aliases_use_one_unique_team_owner() {
        let expected = crate::types::ExpectedMatchup {
            league: League::Ncaaf,
            teams: ["Auburn Tigers".into(), "Troy Trojans".into()],
            kickoff: None,
        };
        assert_eq!(
            crate::identity::compare_legacy_matchup(&expected, "Auburn vs Troy Trojans"),
            crate::identity::Comparison::Matches
        );
        assert_eq!(
            catalog_participants(
                "Auburn vs Troy Trojans",
                Some(["Troy Trojans".into(), "Alabama Crimson Tide".into()])
            ),
            Some(["Troy Trojans".into(), "Alabama Crimson Tide".into()])
        );
    }

    #[test]
    fn catalog_selectors_return_one_typed_event_and_reject_duplicates() {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/collector-parity.json"
        ))
        .unwrap();
        let input = golden["inputs"]["cases"].as_array().unwrap();
        let live = input
            .iter()
            .find(|item| item["id"] == "livesportpro")
            .unwrap();
        let catalog = live["body"].as_str().unwrap();
        let id = "buffalo-sabres-vs-dallas-stars-2591545";
        let selected: serde_json::Value = serde_json::from_str(
            EventCatalog::parse("livesportpro", catalog)
                .unwrap()
                .get(id)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(selected["id"], id);
        assert_eq!(selected["sources"].as_array().unwrap().len(), 3);
        assert!(selected.get("poster").is_none());
        let mut rows: Vec<serde_json::Value> = serde_json::from_str(catalog).unwrap();
        rows.push(rows[0].clone());
        assert!(
            EventCatalog::parse("livesportpro", &serde_json::to_string(&rows).unwrap())
                .unwrap()
                .get(id)
                .is_none()
        );

        let bite = input
            .iter()
            .find(|item| item["id"] == "sportsbite")
            .unwrap();
        let catalog = EventCatalog::parse("sportsbite", bite["body"].as_str().unwrap()).unwrap();
        let selected: serde_json::Value =
            serde_json::from_str(catalog.get("fg-buffalo-sabres-vs-dallas-stars").unwrap())
                .unwrap();
        assert_eq!(selected["title"], "Buffalo Sabres vs Dallas Stars");
        assert!(selected.get("poster").is_none());
        assert!(catalog.get("missing").is_none());

        let feed = input
            .iter()
            .find(|item| item["id"] == "sportsfeed24")
            .unwrap();
        let categories: Vec<serde_json::Value> =
            serde_json::from_str(feed["body"].as_str().unwrap()).unwrap();
        let selected = parse_sportsfeed_category(&categories[0].to_string()).unwrap();
        assert!(selected["categoryName"].is_string());
        assert!(selected["subCategories"].is_array());
        assert!(
            parse_sportsfeed_category(r#"{"categoryName":"NFL","subCategories":null}"#).is_err()
        );
    }
}
