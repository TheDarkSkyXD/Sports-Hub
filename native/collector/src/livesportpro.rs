use crate::{
    identity::{Publication, alias_key, catalog, normalized_name, sport},
    listing_json::{LiveSportProEvent, catalog_teams, streamcenter_event_identity},
    pipeline::matching::league_name,
    types::{League, ProviderEventRef, Sport},
};
use chrono::{DateTime, Utc};
use chrono_tz::America::New_York;

pub(crate) const CATALOG: &str = "https://api.kultsport.com/api/matches/all";

fn team(league: League, label: &str) -> Option<&'static str> {
    let owners = catalog()
        .owners
        .get(&alias_key(league, &normalized_name(label)))?;
    if owners.len() != 1 {
        return None;
    }
    owners.iter().next().map(String::as_str)
}

fn feed_league(id: &str, kickoff: i64, teams: &[String; 2]) -> Option<League> {
    let captures = cached_regex!(
        r"^(nfl|cfb|nba|nhl)/([0-9]{4}-[0-9]{2}-[0-9]{2})/([a-z0-9]+)-([a-z0-9]+)(?:/(away|skycast))?(?:_540p)?$"
    ).unwrap().captures(id)?;
    let league = match &captures[1] {
        "nfl" => League::Nfl,
        "cfb" => League::Ncaaf,
        "nba" => League::Nba,
        "nhl" => League::Nhl,
        _ => return None,
    };
    let day = DateTime::<Utc>::from_timestamp_millis(kickoff)?.with_timezone(&New_York);
    if day.format("%Y-%m-%d").to_string() != captures[2] {
        return None;
    }
    let first = team(league, &captures[3])?;
    let second = team(league, &captures[4])?;
    let a = team(league, &teams[0])?;
    let b = team(league, &teams[1])?;
    (a != b && ((a == first && b == second) || (b == first && a == second))).then_some(league)
}

pub(crate) fn identify(event: &LiveSportProEvent, row: &mut Publication) -> Option<()> {
    if let Some(id) = event
        .id
        .strip_prefix("scl-")
        .filter(|id| id.starts_with("event-espn-league-"))
    {
        let (league, number, _) = streamcenter_event_identity(id)?;
        if row.sport != Some(sport(league)) || row.teams.is_none() {
            return None;
        }
        row.league = Some(league);
        row.event_ref = Some(ProviderEventRef::Espn {
            league,
            id: number.to_owned(),
        });
    } else if row.league.is_none()
        && row.teams.is_none()
        && cached_regex!(r"^ppv-[0-9]+$").unwrap().is_match(&event.id)
    {
        let teams = catalog_teams(&event.title)?;
        let league = if event.sources.is_empty() {
            let leagues: &[League] = match row.sport? {
                Sport::Football => &[League::Nfl, League::Ncaaf],
                Sport::Basketball => &[League::Nba, League::Wnba],
                Sport::Hockey => &[League::Nhl],
                Sport::Baseball => &[League::Mlb],
                _ => return None,
            };
            let mut candidates = leagues.iter().copied().filter(|league| {
                team(*league, &teams[0])
                    .zip(team(*league, &teams[1]))
                    .is_some_and(|(a, b)| a != b)
            });
            let league = candidates.next()?;
            if candidates.next().is_some() {
                return None;
            }
            league
        } else {
            event
                .sources
                .iter()
                .filter(|r| r.source == "ppv:s")
                .find_map(|r| feed_league(&r.id, event.date, &teams))?
        };
        if row.sport != Some(sport(league)) {
            return None;
        }
        row.league = Some(league);
        row.teams = Some(teams);
    }
    Some(())
}

pub(crate) fn matches_feed(id: &str, game_id: &str, row: &Publication) -> bool {
    let (Some(league), Some(at), Some(teams)) = (row.league, row.kickoff, row.teams.as_ref())
    else {
        return false;
    };
    if let Some(ProviderEventRef::Espn { id, .. }) = &row.event_ref
        && game_id != format!("{}-{id}", league_name(league))
    {
        return false;
    }
    feed_league(id, at, teams) == Some(league)
}

pub(crate) fn label(id: &str) -> String {
    let base = id.strip_suffix("_540p").unwrap_or(id);
    let camera = match base.rsplit('/').next() {
        Some("away") => "Away",
        Some("skycast") => "Skycast",
        _ => "Main",
    };
    let quality = if base == id { "" } else { " 540p" };
    format!("LiveSportPro · {camera}{quality}")
}
