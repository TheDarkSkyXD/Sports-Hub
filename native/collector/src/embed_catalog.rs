use crate::{
    identity::Publication,
    listing_json::{EventCatalog, NamedTeam, catalog_teams},
    time::player_id,
    types::{
        CandidateLocator, League, ListingOutcome, ListingResult, MissingPlayerReason, Observation,
        ResolvedPlayer,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub const ROCKY: &str = "https://rockyvideo.st/api/events.php?limit=1000";
pub const FREE: &str = "https://strmfree.pk/api/v1/streams";

pub fn endpoint(source: &str) -> Option<&'static str> {
    match source {
        "rockyvideo" => Some(ROCKY),
        "streamfree" => Some(FREE),
        _ => None,
    }
}

pub fn detail(url: &str) -> Option<(&'static str, &str)> {
    if let Some(path) = url.strip_prefix("https://rockyvideo.st/watch/") {
        let (id, title) = path.strip_suffix('/')?.split_once('/')?;
        return (cached_regex!(r"^[1-9][0-9]{0,11}$").unwrap().is_match(id) && valid_slug(title))
            .then_some(("rockyvideo", id));
    }
    let id = url.strip_prefix("https://strmfree.pk/player/")?;
    let (sport, key) = id.split_once('/')?;
    (matches!(
        sport,
        "basketball" | "football" | "hockey" | "baseball" | "combat"
    ) && id.len() <= 120
        && valid_slug(key))
    .then_some(("streamfree", id))
}

fn valid_slug(value: &str) -> bool {
    value.len() <= 300
        && cached_regex!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
            .unwrap()
            .is_match(value)
}

fn slug(title: &str) -> String {
    cached_regex!(r"[^a-z0-9]+")
        .unwrap()
        .replace_all(&title.to_ascii_lowercase().replace(" - ", " vs "), "-")
        .trim_matches('-')
        .to_owned()
}

fn league(name: &str, title: &str) -> Option<League> {
    Some(match name {
        "NFL" => League::Nfl,
        "NCAAF" | "College Football" => League::Ncaaf,
        "NBA" => League::Nba,
        "WNBA" => League::Wnba,
        "NHL" => League::Nhl,
        "MLB" => League::Mlb,
        "BOXING" | "Boxing" => League::Boxing,
        "UFC" => League::Ufc,
        "Wrestling" => match title.split_whitespace().next()? {
            "WWE" => League::Wwe,
            "AEW" => League::Aew,
            "TNA" => League::Tna,
            _ => return None,
        },
        "WWE" => League::Wwe,
        "AEW" => League::Aew,
        "TNA" => League::Tna,
        _ => return None,
    })
}

fn category(league: League) -> &'static str {
    match league {
        League::Nfl | League::Ncaaf => "football",
        League::Nba | League::Wnba => "basketball",
        League::Nhl => "hockey",
        League::Mlb => "baseball",
        _ => "combat",
    }
}

#[derive(Deserialize, Serialize)]
pub struct Embed {
    pub name: String,
    pub url: String,
    pub number: u32,
}

#[derive(Deserialize, Serialize)]
pub struct Event {
    pub id: String,
    pub url: String,
    title: String,
    league: League,
    teams: Option<[String; 2]>,
    kickoff: i64,
    pub embeds: Vec<Embed>,
}

impl Event {
    pub fn publication(&self) -> Publication {
        Publication {
            title: self.title.clone(),
            league: Some(self.league),
            teams: self.teams.clone(),
            kickoff: Some(self.kickoff),
            ..Default::default()
        }
    }

    fn observation(self, source: &str, at: i64) -> Observation {
        Observation {
            id: format!("{source}:{}", self.id),
            source_id: source.into(),
            url: self.url,
            title: self.title,
            league: Some(self.league),
            teams: self.teams,
            kickoff: Some(self.kickoff),
            raw_time: self.kickoff.to_string(),
            observed_at: at,
            parser_version: 3,
            ends_at: None,
            event_ref: None,
            sport: None,
            legacy_id: None,
            kickoff_lineage: None,
        }
    }
}

#[derive(Deserialize)]
struct RockyEvent {
    id: u64,
    title: String,
    league: String,
    start_timestamp: i64,
    start_utc: Option<String>,
    hd: Option<u64>,
    #[serde(default)]
    always_live: bool,
    sources: Vec<Value>,
}

#[derive(Deserialize)]
struct RockySource {
    source: String,
    embed_url: String,
    #[serde(default)]
    external_embed_allowed: bool,
}

#[derive(Deserialize)]
struct Stream {
    id: Option<String>,
    name: String,
    category: String,
    league: Option<String>,
    stream_key: String,
    match_timestamp: Option<i64>,
    team1: Option<NamedTeam>,
    team2: Option<NamedTeam>,
    iframe: Option<String>,
    #[serde(default)]
    additional_sources: Vec<Value>,
}

#[derive(Deserialize)]
struct Alternate {
    quality: String,
    url: String,
    live: bool,
}

fn rocky_player(id: &str, name: &str, url: &str) -> bool {
    match name {
        "Alpha" | "Delta" | "Echo" => {
            url == format!(
                "https://rockyvideo.st/embed/{}.php?id={id}",
                name.to_ascii_lowercase()
            )
        }
        "Charlie" => {
            cached_regex!(r"^https://rockyvideo\.st/fetch/rocky\.php\?hd=[1-9][0-9]{0,5}$")
                .unwrap()
                .is_match(url)
        }
        _ => false,
    }
}

fn free_player(id: &str, url: &str) -> Option<u32> {
    let suffix = url
        .strip_prefix("https://strmfree.st/embed/")?
        .strip_prefix(id)?;
    match free_rendition(suffix)?.1 {
        "" => Some(1),
        number => number.parse().ok(),
    }
}

pub(crate) fn free_rendition(suffix: &str) -> Option<(&str, &str)> {
    let captures = cached_regex!(r"^((?:360|480|540|720|1080|2160)p)([1-9][0-9]?)?$")
        .unwrap()
        .captures(suffix)?;
    Some((
        captures.get(1)?.as_str(),
        captures.get(2).map_or("", |m| m.as_str()),
    ))
}

pub fn valid_locator(locator: &CandidateLocator) -> bool {
    let CandidateLocator::CatalogStream {
        source,
        event_id,
        event_url,
        source_name,
        source_id,
        stream_no,
        title,
        kickoff,
        ..
    } = locator
    else {
        return false;
    };
    if detail(event_url) != Some((source.as_str(), event_id.as_str()))
        || !(946_684_800_000..4_102_444_800_000).contains(kickoff)
        || source_id.len() > 160
    {
        return false;
    }
    match source.as_str() {
        "rockyvideo" => {
            *stream_no == 1
                && event_url.ends_with(&format!("/{}/", slug(title)))
                && rocky_player(event_id, source_name, source_id)
        }
        "streamfree" => {
            free_player(event_id, source_id) == Some(*stream_no)
                && if *stream_no == 1 {
                    source_name == "Main"
                } else {
                    matches!(source_name.as_str(), "SD" | "HD" | "FHD" | "4K")
                }
        }
        _ => false,
    }
}

fn rocky_event(row: RockyEvent) -> Option<Event> {
    let league = league(&row.league, &row.title)?;
    let kickoff = row.start_timestamp.checked_mul(1000)?;
    if row.always_live
        || row.start_utc.as_ref().is_some_and(|iso| {
            chrono::DateTime::parse_from_rfc3339(iso)
                .map(|s| s.timestamp_millis())
                .ok()
                != Some(kickoff)
        })
    {
        return None;
    }
    let id = row.id.to_string();
    let url = format!("https://rockyvideo.st/watch/{id}/{}/", slug(&row.title));
    let embeds = row
        .sources
        .into_iter()
        .filter_map(|item| {
            let s: RockySource = serde_json::from_value(item).ok()?;
            if !s.external_embed_allowed
                || !rocky_player(&id, &s.source, &s.embed_url)
                || s.source == "Charlie" && !s.embed_url.ends_with(&format!("?hd={}", row.hd?))
            {
                return None;
            }
            Some(Embed {
                name: s.source,
                url: s.embed_url,
                number: 1,
            })
        })
        .collect();
    let teams = catalog_teams(&row.title);
    Some(Event {
        id,
        url,
        title: row.title,
        league,
        teams,
        kickoff,
        embeds,
    })
}

fn free_event(row: Stream) -> Option<Event> {
    let league = league(row.league.as_deref()?, &row.name)?;
    if row.category != category(league)
        || row.id.as_ref().is_some_and(|id| id != &row.stream_key)
        || row.stream_key.contains("-vs-") && row.stream_key != slug(&row.name)
    {
        return None;
    }
    let teams = catalog_teams(&row.name);
    if let (Some(one), Some(two)) = (&row.team1, &row.team2)
        && !teams.as_ref().is_some_and(|[a, b]| {
            (a == &one.name && b == &two.name) || (a == &two.name && b == &one.name)
        })
    {
        return None;
    }
    let id = format!("{}/{}", row.category, row.stream_key);
    let url = format!("https://strmfree.pk/player/{id}");
    let kickoff = row.match_timestamp?.checked_mul(1000)?;
    let mut embeds = Vec::new();
    if let Some(player) = row.iframe
        && free_player(&id, &player) == Some(1)
    {
        embeds.push(Embed {
            name: "Main".into(),
            url: player,
            number: 1,
        });
    }
    for item in row.additional_sources {
        let Ok(other) = serde_json::from_value::<Alternate>(item) else {
            continue;
        };
        if other.live
            && matches!(other.quality.as_str(), "SD" | "HD" | "FHD" | "4K")
            && let Some(number) = free_player(&id, &other.url).filter(|n| *n > 1)
        {
            embeds.push(Embed {
                name: other.quality,
                url: other.url,
                number,
            });
        }
    }
    Some(Event {
        id,
        url,
        title: row.name,
        league,
        teams,
        kickoff,
        embeds,
    })
}

pub fn parse(source: &str, body: &str) -> Option<Vec<Event>> {
    #[derive(Deserialize)]
    struct Catalog {
        success: Option<bool>,
        events: Option<Vec<Value>>,
        streams: Option<Vec<Value>>,
    }

    let catalog: Catalog = serde_json::from_str(body).ok()?;
    let rows = match source {
        "rockyvideo" if catalog.success == Some(true) => catalog.events?,
        "streamfree" => catalog.streams?,
        _ => return None,
    };
    // Count IDs before decoding. Even a damaged duplicate makes that event ambiguous.
    let mut counts = HashMap::with_capacity(rows.len());
    let mut events = Vec::with_capacity(rows.len());
    let mut recognized = rows.is_empty();
    for row in rows {
        let parsed = if source == "rockyvideo" {
            if let Some(id) = row["id"].as_u64() {
                *counts.entry(id.to_string()).or_insert(0) += 1;
            }
            serde_json::from_value(row).map(rocky_event)
        } else {
            if let (Some(category), Some(key)) =
                (row["category"].as_str(), row["stream_key"].as_str())
            {
                *counts.entry(format!("{category}/{key}")).or_insert(0) += 1;
            }
            serde_json::from_value(row).map(free_event)
        };
        if let Ok(event) = parsed {
            recognized = true;
            events.extend(event);
        }
    }
    if !recognized {
        return None;
    }
    events.retain_mut(|event| {
        let mut seen = HashSet::new();
        event
            .embeds
            .retain(|player| player.url.len() <= 160 && seen.insert(player.url.clone()));
        counts.get(&event.id) == Some(&1)
            && detail(&event.url) == Some((source, event.id.as_str()))
            && !event.title.trim().is_empty()
            && event.title.len() <= 300
            && !crate::identity::non_live_title(&event.title)
            && (946_684_800_000..4_102_444_800_000).contains(&event.kickoff)
            && (category(event.league) == "combat" || event.teams.is_some())
    });
    Some(events)
}

pub fn listing(source: &str, body: &str, at: i64) -> Option<(ListingResult, EventCatalog)> {
    let events = parse(source, body)?;
    let index = EventCatalog::embeds(&events);
    Some((into_listing(source, events, at), index))
}

pub fn into_listing(source: &str, events: Vec<Event>, at: i64) -> ListingResult {
    let observations: Vec<_> = events
        .into_iter()
        .map(|event| event.observation(source, at))
        .collect();
    let outcome = if observations.is_empty() {
        ListingOutcome::Empty
    } else {
        ListingOutcome::Parsed
    };
    ListingResult {
        outcome,
        observations,
    }
}

pub fn players(
    game_id: &str,
    row: &Observation,
    body: &str,
) -> Result<Vec<ResolvedPlayer>, MissingPlayerReason> {
    let event: Event =
        serde_json::from_str(body).map_err(|_| MissingPlayerReason::ParserChanged)?;
    if row.id != format!("{}:{}", row.source_id, event.id)
        || row.url != event.url
        || row.title != event.title
        || row.teams != event.teams
        || row.kickoff != Some(event.kickoff)
        || row.league != Some(event.league)
    {
        return Err(MissingPlayerReason::ConflictingGame);
    }
    let name = if row.source_id == "rockyvideo" {
        "RockyVideo"
    } else {
        "StreamFree"
    };
    let mut players = Vec::new();
    for embed in event.embeds {
        let label = if embed.number == 1 {
            format!("{name} · {}", embed.name)
        } else {
            format!("{name} · {} {}", embed.name, embed.number)
        };
        let locator = CandidateLocator::CatalogStream {
            game_id: game_id.into(),
            source: row.source_id.clone(),
            event_url: row.url.clone(),
            event_id: event.id.clone(),
            source_name: embed.name,
            source_id: embed.url,
            stream_no: embed.number,
            kickoff: event.kickoff,
            title: row.title.clone(),
            teams: row.teams.clone(),
            expected_event: None,
        };
        if valid_locator(&locator) {
            players.push(ResolvedPlayer {
                id: player_id(
                    "catalog-stream",
                    &serde_json::to_string(&locator).expect("typed catalog player"),
                ),
                label,
                locator,
            });
        }
    }
    Ok(players)
}
