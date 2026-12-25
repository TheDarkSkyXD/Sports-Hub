use regex::Regex;
use std::{collections::HashMap, sync::OnceLock};
use url::Url;

#[cfg(test)]
thread_local! {
    pub(crate) static UNCACHED_PATTERN_COMPILES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn compile_pattern(pattern: &str) -> Result<Regex, regex::Error> {
    #[cfg(test)]
    UNCACHED_PATTERN_COMPILES.set(UNCACHED_PATTERN_COMPILES.get() + 1);
    Regex::new(pattern)
}

macro_rules! matches_fixed {
    ($pattern:literal, $value:expr $(,)?) => {
        cached_regex!($pattern)
            .expect("fixed event URL pattern")
            .is_match($value)
    };
}

fn exact_page(value: &str) -> Option<Url> {
    let authority = value
        .strip_prefix("https://")?
        .split(&['/', '?', '#'][..])
        .next()?;
    let url = Url::parse(value).ok()?;
    (authority == url.host_str()?
        && value == url.as_str()
        && url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && value.len() <= 2000
        && !url.path().contains('%'))
    .then_some(url)
}

fn open_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (value == url.as_str()
        && url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none())
    .then_some(url)
}

fn slug_pair(value: &str) -> Option<[String; 2]> {
    let mut teams = value.split("-vs-");
    let first = teams.next()?;
    let second = teams.next()?;
    if teams.next().is_some()
        || !matches_fixed!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", first)
        || !matches_fixed!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", second)
    {
        return None;
    }
    let mut pair = [first.to_string(), second.to_string()];
    pair.sort();
    Some(pair)
}

pub(crate) fn sportsfeed_teams(event_url: &str) -> Option<[String; 2]> {
    if event_url.len() > 2000 {
        return None;
    }
    let fixture = event_url.strip_prefix("https://sportsfeed24.st/fixture/")?;
    let (home, away) = fixture.split_once("-vs-")?;
    if away.contains("-vs-") {
        return None;
    }
    let team = |name: &str| {
        let encoded = format!("name={name}");
        let (_, decoded) = url::form_urlencoded::parse(encoded.as_bytes()).next()?;
        (decoded.chars().any(char::is_alphanumeric)
            && decoded
                .chars()
                .all(|c| c.is_alphanumeric() || " -_.!'~()&".contains(c))
            && crate::listing_json::component(&decoded) == name)
            .then(|| decoded.into_owned())
    };
    Some([team(home)?, team(away)?])
}

fn published_day(day: &str, format: &str, kickoff: Option<i64>) -> bool {
    if let Some(kickoff) = kickoff {
        let Some(at) = chrono::DateTime::from_timestamp_millis(kickoff) else {
            return false;
        };
        return day == at.format(format).to_string()
            || day
                == at
                    .with_timezone(&chrono_tz::America::New_York)
                    .format(format)
                    .to_string();
    }
    if format == "%m%d" {
        chrono::NaiveDate::parse_from_str(&format!("2000{day}"), "%Y%m%d").is_ok()
    } else {
        chrono::NaiveDate::parse_from_str(day, format).is_ok()
    }
}

pub(crate) fn sportsfeed_pair(
    event_url: &str,
    server_url: &str,
    game_id: &str,
    game: Option<&crate::listing_json::SportsfeedGame>,
) -> bool {
    let (Some(names), Some(server)) = (sportsfeed_teams(event_url), open_url(server_url)) else {
        return false;
    };
    if server.fragment().is_some() || server_url.len() > 2048 {
        return false;
    }
    let mut teams = Vec::new();
    for decoded in names {
        let slug = decoded
            .to_lowercase()
            .split(|c: char| !c.is_alphanumeric())
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        if slug.is_empty() {
            return false;
        }
        teams.push(slug);
    }
    let host = server.host_str().unwrap_or_default();
    if host == "domainx.rest" {
        return server.path() == "/file/"
            && server
                .query()
                .is_some_and(|query| matches_fixed!(r"^[1-9][0-9]{0,12}$", query));
    }
    if matches!(host, "trend8.st" | "embed.st") {
        if server.query().is_some() {
            return false;
        }
        let pattern = if host == "trend8.st" {
            cached_regex!(r"^/event/ppv-([a-z0-9-]+-vs-[a-z0-9-]+)$").unwrap()
        } else {
            cached_regex!(r"^/embed/admin/ppv-([a-z0-9-]+-vs-[a-z0-9-]+)/[1-9][0-9]{0,2}$").unwrap()
        };
        let Some(found) = pattern.captures(server.path()) else {
            return false;
        };
        return published_matchup(&teams, &found[1]);
    }
    if host == "kingdome.cx" {
        return server.query().is_none()
            && matches_fixed!(r"^/new-stream-embed/web[1-9][0-9]{0,4}$", server.path())
            && game.is_none_or(|game| game.website_link.as_deref() == Some(server_url));
    }
    teams.sort();
    published_provider_pair(&teams, &server)
        || matchup_player(
            &teams,
            &server,
            game_id,
            game.and_then(|g| crate::listing_json::sportsfeed_kickoff(&g.match_date)),
        )
}

fn matchup_player(teams: &[String], server: &Url, game_id: &str, kickoff: Option<i64>) -> bool {
    let host = server.host_str().unwrap_or_default();
    if host == "hadcrak.cfd" {
        let Some(slug) = server
            .query()
            .and_then(|query| query.strip_prefix("match="))
        else {
            return false;
        };
        return server.path() == "/" && slug_pair(slug).is_some_and(|pair| pair == teams);
    }
    if server.query().is_some() {
        return false;
    }
    let path = server.path();
    let (pattern, format) = match host {
        "sportsguru.st" => {
            let Some(id) = path.strip_prefix("/watch/espn-") else {
                return false;
            };
            return matches_fixed!(r"^[1-9][0-9]{4,11}$", id)
                && matches_fixed!(r"^(?:(?:nba|wnba|nhl|mlb|ncaaf)-)?[0-9]+$", game_id)
                && game_id.rsplit('-').next() == Some(id);
        }
        "live3.totalsportek10.com" => (
            cached_regex!(r"^/(?P<teams>[a-zA-Z0-9-]+)/[1-9][0-9]{0,11}$"),
            "",
        ),
        "aurasportshd.org" => (cached_regex!(r"^/(?P<teams>[a-z0-9-]+)/$"), ""),
        "ftrend.st" => (
            cached_regex!(r"^/event/m-(?P<teams>[a-z0-9-]+)-(?P<day>[0-9]{4})t$"),
            "%m%d",
        ),
        "mackwatch.lol" => (
            cached_regex!(r"^/(?P<day>[0-9]{4}/[0-9]{2}/[0-9]{2})/(?P<teams>[a-z0-9-]+)/$"),
            "%Y/%m/%d",
        ),
        "primenetwork.cyou" | "watchnova.lol" => (
            cached_regex!(
                r"^/(?P<teams>[a-z0-9-]+)-live-stream-(?P<day>[0-9]{4}-[0-9]{2}-[0-9]{2})/$"
            ),
            "%Y-%m-%d",
        ),
        _ => return false,
    };
    let Some(found) = pattern.unwrap().captures(path) else {
        return false;
    };
    if found
        .name("day")
        .is_some_and(|day| !published_day(day.as_str(), format, kickoff))
    {
        return false;
    }
    slug_pair(&found["teams"].to_ascii_lowercase()).is_some_and(|pair| pair == teams)
}

fn sportsurge_player_paths() -> &'static HashMap<&'static str, Regex> {
    static PATHS: OnceLock<HashMap<&'static str, Regex>> = OnceLock::new();
    PATHS.get_or_init(||[
            ("alphastreams.mom", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("goalstream.cfd", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("apexztreams.xyz", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("smlbn.cyou", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("bizzstreamz.online", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("sportsworld.best", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("sportzworld.ru", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("ripplestream.cyou", r"^/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("ripplestream.lol", r"^/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("sportylive.org", r"^/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("footyicon.online", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)-live-stream-\d{4}-\d{2}-\d{2}/$"),
            ("opturspapa.xyz", r"^/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)$"),
            ("hadcrak.cyou", r"^/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)-live-stream-\d{4}-\d{2}-\d{2}/$"),
            ("wildgames.bz", r"^/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-v-[a-z0-9-]+)/$"),
            ("techydeals.store", r"^/totalsportek[1-9]\d{0,11}/(?:nhl|nba|nfl|mlb|cfb)/[1-9]\d{0,2}\.php$"),
            ("techydeals.best", r"^/totalsportek[1-9]\d{0,11}/extraplayer/[1-9]\d{0,2}\.php$"),
            ("sports247.ru", r"^/watch/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)-\d{4}-\d{2}-\d{2}$"),
            ("mjumbo.icu", r"^/\d{6}-[1-9]\d{0,2}/ch-[1-9]\d{0,2}\.html$"),
            ("topstreams.click", r"^/index\.php/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("playnex.online", r"^/index\.php/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("liveverse.online", r"^/index\.php/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("sportsstreams.online", r"^/index\.php/\d{4}/\d{2}/\d{2}/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)/$"),
            ("iohit.st", r"^/watch/(?P<matchup>[a-z0-9-]+-vs-[a-z0-9-]+)-[1-9]\d{0,11}$"),
        ].into_iter().map(|(host,pattern)|(host,compile_pattern(pattern).expect("fixed published provider route"))).collect())
}

fn sportsurge_teams(event: &Url) -> Option<[String; 2]> {
    let event_path = cached_regex!(r"^/([A-Za-z0-9-]+)/[1-9][0-9]{0,11}$").unwrap();
    let found = event_path.captures(event.path())?;
    slug_pair(&found[1].to_ascii_lowercase())
}

fn published_provider_pair(event_teams: &[String], server: &Url) -> bool {
    let host = server.host_str().unwrap_or_default();
    let query = match host {
        "goomdstea.click" => Some("ch"),
        "poscihub.ru" => Some("post"),
        "topstream.help" | "1ststreams.xyz" => Some("p"),
        _ => None,
    };
    if let Some(key) = query {
        let Some(value) = server
            .query()
            .and_then(|query| query.strip_prefix(&format!("{key}=")))
        else {
            return false;
        };
        return server.path() == (if key == "ch" { "/stream.php" } else { "/" })
            && !value.is_empty()
            && value.len() <= 13
            && !value.starts_with('0')
            && value.bytes().all(|byte| byte.is_ascii_digit());
    }
    if server.query().is_some() {
        return false;
    }
    let Some(found) = sportsurge_player_paths()
        .get(host)
        .and_then(|path| path.captures(server.path()))
    else {
        return false;
    };
    let Some(matchup) = found
        .name("matchup")
        .map(|group| group.as_str().replace("-v-", "-vs-"))
    else {
        return true;
    };
    published_matchup(event_teams, &matchup)
}

fn published_matchup(event_teams: &[String], matchup: &str) -> bool {
    let Some(server_teams) = slug_pair(matchup) else {
        return false;
    };
    let contains = |side: &str, team: &str| format!("-{side}-").contains(&format!("-{team}-"));
    contains(&server_teams[0], &event_teams[0]) && contains(&server_teams[1], &event_teams[1])
        || contains(&server_teams[0], &event_teams[1])
            && contains(&server_teams[1], &event_teams[0])
}

pub(crate) fn iohit_event_path(path: &str) -> bool {
    matches_fixed!(
        r"^/[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}-[0-9]{2}-[0-9]{2}/$",
        path
    )
}

fn published_pair(
    event_url: &str,
    server_url: &str,
    game_id: &str,
    kickoff: Option<i64>,
) -> Option<bool> {
    let (Some(event), Some(server)) = (open_url(event_url), open_url(server_url)) else {
        return None;
    };
    let host = event.host_str()?;
    if host == "iohit.st" && iohit_event_path(event.path()) {
        return Some(
            server.host_str() == Some(host)
                && event.query().is_none()
                && event.fragment().is_none()
                && server.query().is_none()
                && server.fragment().is_none()
                && server.path().strip_prefix("/embed") == Some(event.path()),
        );
    }
    if matches!(host, "sportsurgez.st" | "nbabite.vg") {
        if event.query().is_some() || event.fragment().is_some() || server.fragment().is_some() {
            return Some(false);
        }
        if matches!(
            server.host_str(),
            Some(
                "live3.totalsportek10.com"
                    | "live5.totalsportek10.com"
                    | "live6.totalsportek10.com"
            )
        ) {
            return Some(
                server.query().is_none()
                    && event.path() == server.path()
                    && matches_fixed!(r"^/[A-Za-z0-9-]+/[1-9][0-9]{0,11}$", event.path()),
            );
        }
        let Some(teams) = sportsurge_teams(&event) else {
            return Some(false);
        };
        return Some(match server.host_str() {
            Some("ripplestream.lol" | "sportylive.org" | "sports247.ru" | "bizzstreamz.online") => {
                published_provider_pair(&teams, &server)
            }
            _ => matchup_player(&teams, &server, game_id, kickoff),
        });
    }
    if !matches!(
        host,
        "iohit.st"
            | "trend8.st"
            | "foxiy.st"
            | "buffstreams.ch"
            | "sportsurgei.is"
            | "www.sportsurge.casa"
            | "nbabitez.com"
            | "dudestream1.com"
            | "methstreams.ch"
            | "ihdstreams.top"
            | "ccrackstreams.top"
    ) {
        return None;
    }
    if event.query().is_some()
        || event.fragment().is_some()
        || server.fragment().is_some_and(|fragment| {
            !matches!(fragment, "player=clappr" | "player=clappr&autoplay=true")
        })
    {
        return Some(false);
    }
    let server_host = server.host_str()?;
    let totalsportek_today = matches_fixed!(r"^live[2-6]?\.totalsportek\.today$", server_host);
    if (host, server_host) == ("sportsurgei.is", "live3.totalsportek.vg") {
        return Some(
            server.query().is_none()
                && server.fragment().is_none()
                && event.path() == server.path()
                && matches_fixed!(r"^/[A-Za-z0-9-]+/[1-9][0-9]{0,11}$", event.path()),
        );
    }
    if host == "sportsurgei.is"
        && !matches!(
            server_host,
            "live.totalsportek.vg" | "live4.totalsportek.vg"
        )
        || host == "www.sportsurge.casa" && !totalsportek_today
    {
        return Some(
            sportsurge_teams(&event).is_some_and(|teams| published_provider_pair(&teams, &server)),
        );
    }
    if server.query().is_some() {
        return Some(false);
    }
    if matches!(host, "ihdstreams.top" | "ccrackstreams.top") {
        return Some(
            server.fragment().is_none()
                && matches_fixed!(r"^/watch/[a-z0-9]+(?:-[a-z0-9]+)*$", event.path())
                && server_host == host
                && matches_fixed!(
                    r"^/embed/(?:nba|nfl|nhl|mlb|cfb|wnba|ufc|boxing|wwe|f1)/ch[1-9][0-9]{0,2}\.php$",
                    server.path(),
                ),
        );
    }
    if host == "trend8.st" && server_host == "trendy48.site" {
        return Some(
            matches_fixed!(
                r"^/event/m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}$",
                event.path(),
            ) && matches_fixed!(
                r"^/embed/[a-z0-9]{1,64}-(?:[1-9][0-9]{0,11}|[a-z]{2,3})$",
                server.path()
            ),
        );
    }
    if host == "trend8.st" && server_host == "embed.st" {
        let Some(slug) = cached_regex!(r"^/event/(ppv-[a-z0-9]+(?:-[a-z0-9]+)*)$")
            .unwrap()
            .captures(event.path())
            .map(|found| found[1].to_string())
        else {
            return Some(false);
        };
        return Some(
            cached_regex!(r"^/embed-noads/admin/(ppv-[a-z0-9]+(?:-[a-z0-9]+)*)/[1-9][0-9]{0,2}$")
                .unwrap()
                .captures(server.path())
                .is_some_and(|player| &player[1] == slug.as_str()),
        );
    }
    if host == "sportsurgei.is"
        && matches!(
            server_host,
            "live.totalsportek.vg" | "live4.totalsportek.vg"
        )
        || matches!(host, "www.sportsurge.casa" | "nbabitez.com") && totalsportek_today
    {
        return Some(
            server.fragment().is_none()
                && event.path() == server.path()
                && matches_fixed!(r"^/[A-Za-z0-9-]+/[1-9][0-9]{0,11}$", event.path()),
        );
    }
    if host == "methstreams.ch" {
        return Some(
            server_host == "foxiy.st"
                && server.query().is_none()
                && event.path().strip_prefix("/game/").is_some_and(|slug| {
                    matches_fixed!(r"^m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}$", slug)
                        && server
                            .path()
                            .strip_prefix("/event/")
                            .and_then(|path| path.strip_prefix(slug))
                            .is_some_and(|suffix| {
                                matches_fixed!(r"^/main/[1-9][0-9]{0,2}$", suffix)
                            })
                }),
        );
    }
    if matches!(server_host, "foxiy.st" | "fxtrend.st")
        && matches!(host, "foxiy.st" | "trend8.st" | "buffstreams.ch")
    {
        let path = event.path();
        if matches_fixed!(r"^/event/(?:m-|ppv-)[a-z0-9]+(?:-[a-z0-9]+)*$", path) {
            return Some(
                server.path() == path
                    || server.path().strip_prefix(path).is_some_and(|suffix| {
                        matches_fixed!(
                            r"^/(?:hotel|core|vector|vertex|foxtrot|main)/[1-9][0-9]{0,2}$",
                            suffix
                        )
                    }),
            );
        }
    }
    if host == "dudestream1.com" {
        return Some(dudestream_frame(&event, &server).is_some());
    }
    if host == "iohit.st" && server_host == "embed.st" {
        let event_slug = event.path().strip_prefix("/event/")?;
        let event_slug = cached_regex!(r"-[0-9]+$").unwrap().replace(event_slug, "");
        let Some(event_pair) = slug_pair(&event_slug) else {
            return Some(false);
        };
        if matches_fixed!(
            r"^/embed-noads/golf/[1-9][0-9]{0,11}/[1-9][0-9]{0,2}$",
            server.path(),
        ) {
            return Some(true);
        }
        let hotel=cached_regex!(r"^/embed-noads/hotel/([a-z0-9]+(?:-[a-z0-9]+)*)-(?:nba|wnba|nfl|cfb|nhl|mlb)-[0-9]{10}/[1-9][0-9]{0,2}$").unwrap();
        let admin =
            cached_regex!(r"^/embed-noads/admin/ppv-([a-z0-9]+(?:-[a-z0-9]+)*)/[1-9][0-9]{0,2}$")
                .unwrap();
        let Some(found) = hotel
            .captures(server.path())
            .or_else(|| admin.captures(server.path()))
        else {
            return Some(false);
        };
        return Some(slug_pair(&found[1]).as_ref() == Some(&event_pair));
    }
    if matches!(host, "buffstreams.ch" | "foxiy.st") {
        return None;
    }
    Some(false)
}

pub(crate) fn nhlbite_slug(url: &str) -> Option<&str> {
    url.strip_prefix("https://nhlbite.st/").filter(|slug| {
        matches_fixed!(
            r"^[a-z0-9]+(?:-[a-z0-9]+)*-vs-[a-z0-9]+(?:-[a-z0-9]+)*$",
            slug
        )
    })
}

pub(crate) fn dudestream_frame<'a>(
    page: &Url,
    player: &'a Url,
) -> Option<(crate::types::League, [&'a str; 2])> {
    use crate::types::League;
    if page.host_str()? != "dudestream1.com"
        || !matches!(player.host_str()?, "embedsports.me" | "sportsframe.me")
        || exact_page(page.as_str()).is_none()
        || exact_page(player.as_str()).is_none()
    {
        return None;
    }
    let post = cached_regex!(r"^/(cfb|nfl|nba|wnba|nhl|mlb)([0-9]{1,3})/$")
        .unwrap()
        .captures(page.path())?;
    if post[2].trim_start_matches('0').is_empty() {
        return None;
    }
    let (league, sport) = match &post[1] {
        "cfb" => (League::Ncaaf, "american-football"),
        "nfl" => (League::Nfl, "american-football"),
        "nba" => (League::Nba, "basketball"),
        "wnba" => (League::Wnba, "basketball"),
        "nhl" => (League::Nhl, "ice-hockey"),
        "mlb" => (League::Mlb, "baseball"),
        _ => return None,
    };
    let path = player
        .path()
        .strip_prefix('/')?
        .strip_prefix(sport)?
        .strip_prefix('/')?;
    let matchup = path
        .strip_suffix("-stream-1")
        .or_else(|| path.strip_suffix("-stream-2"))?;
    let (left, right) = matchup.split_once("-vs-")?;
    if right.contains("-vs-")
        || ![left, right]
            .iter()
            .all(|name| matches_fixed!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", name))
    {
        return None;
    }
    Some((league, [left, right]))
}

pub(crate) fn crichd_event_slug(url: &str) -> Option<&str> {
    url.strip_prefix("https://crichd.pk/event/")
        .or_else(|| url.strip_prefix("https://m.crichd.pk/event/"))
        .or_else(|| url.strip_prefix("https://www.footystreams.pk/events/"))
        .filter(|slug| matches_fixed!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", slug))
}

pub(crate) fn trend_event(event: &str) -> Option<([String; 2], &str)> {
    let slug = event.strip_prefix("https://rigiy.st/event/m-")?;
    let (matchup, date) = slug.rsplit_once('-')?;
    if !matches_fixed!(r"^[0-9]{4}$", date) {
        return None;
    }
    // The publisher omits the year. Accept February 29 here and check the year at kickoff.
    chrono::NaiveDate::from_ymd_opt(2000, date[..2].parse().ok()?, date[2..].parse().ok()?)?;
    Some((slug_pair(matchup)?, date))
}

fn trend_player(event: &str, server: &str) -> bool {
    use crate::types::League;
    let Some((teams, date)) = trend_event(event) else {
        return false;
    };
    let same_team = |league, team: &str, alias: &str| {
        let owners = &crate::identity::catalog().owners;
        let owner = |name: &str| {
            owners.get(&crate::identity::alias_key(
                league,
                &crate::identity::normalized_name(name),
            ))
        };
        owner(team).is_some_and(|ids| ids.len() == 1 && owner(alias) == Some(ids))
    };
    if let Some(alias) = server.strip_prefix("https://trengdft.st/top/nba-") {
        return matches_fixed!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", alias)
            && teams.iter().any(|team| same_team(League::Nba, team, alias));
    }
    if let Some(parts) = cached_regex!(
        r"^https://trengdft\.st/tai/nhl/(\d{4}-\d{2}-\d{2})/([a-z]{2,4})-([a-z]{2,4})$"
    )
    .unwrap()
    .captures(server)
    {
        return chrono::NaiveDate::parse_from_str(&parts[1], "%Y-%m-%d")
            .is_ok_and(|day| day.format("%m%d").to_string() == date)
            && [(0, 1), (1, 0)].into_iter().any(|(a, b)| {
                same_team(League::Nhl, &teams[a], &parts[2])
                    && same_team(League::Nhl, &teams[b], &parts[3])
            });
    }
    matches_fixed!(r"^https://gistero\.st/embed/[a-z0-9]{8}$", server)
}

pub(crate) fn embedded_player(event: &str, server: &str) -> Option<&'static str> {
    if event == "https://piratecat.store/" {
        return matches_fixed!(
            r"^https://piratecat\.store/smartplayer\.php\?hd=[a-z0-9]+(?:-[a-z0-9]+)*=ch(?:0[1-9]|[1-9][0-9]|100)$",
            server,
        ).then_some("piratecat");
    }
    if !valid_event_page_pair(event, server) {
        return None;
    }
    let page = exact_page(event)?;
    let player = Url::parse(server).ok()?;
    framed_source(&page, &player)
}

fn framed_source(page: &Url, player: &Url) -> Option<&'static str> {
    match page.host_str()? {
        "nflstreams.org" | "go2watch.st" => Some("nfl"),
        "ms.buffstream.io" | "streameasthd.app" => Some("legacy"),
        "dudestream1.com" => Some("dudestream"),
        "trend8.st" | "rigiy.st" => Some("trend"),
        "sportsbite.org" if player.path().starts_with("/selfhost/embed/") => Some("sportsbite"),
        _ => None,
    }
}

pub(crate) fn event_playback_route(
    event: &str,
    server: &str,
    game_id: &str,
) -> Option<&'static str> {
    if !valid_event_for_game(event, server, game_id) {
        return None;
    }
    let page = Url::parse(event).ok()?;
    let player = Url::parse(server).ok()?;
    Some(match page.host_str()? {
        "ppv.st" => "public",
        "methstreams.st" | "crackstreams.st" | "buffstreams.ch" | "buffstreams.tips"
        | "methstreams1.st" | "methstreams.vg" | "nhlbite.st"
            if matches!(
                player.host_str(),
                Some("fxtrend.st" | "foxiy.st" | "ftrnd.st")
            ) =>
        {
            "topstreamer"
        }
        _ if framed_source(&page, &player).is_some() => "embedded",
        _ => "direct",
    })
}

pub(crate) fn same_buffstream_team(a: &str, b: &str, college: bool) -> bool {
    if !college || a == b {
        return a == b;
    }
    fn letters(slug: &str) -> impl Iterator<Item = u8> + '_ {
        let rank = cached_regex!(r"^(?:stream-)?(?:[1-9]|1[0-9]|2[0-5])-").unwrap();
        let start = rank.find(slug).map_or(0, |prefix| prefix.end());
        slug[start..].bytes().filter(|byte| *byte != b'-')
    }
    letters(a).eq(letters(b))
}

pub fn valid_event_page_pair(event_url: &str, server_url: &str) -> bool {
    valid_event_for_game(event_url, server_url, "")
}

pub(crate) fn valid_event_for_game(event_url: &str, server_url: &str, game_id: &str) -> bool {
    valid_event_at(event_url, server_url, game_id, None)
}

pub(crate) fn valid_event_at(
    event_url: &str,
    server_url: &str,
    game_id: &str,
    kickoff: Option<i64>,
) -> bool {
    if event_url.starts_with("https://rigiy.st/") {
        return trend_player(event_url, server_url);
    }
    if let Some(slug) = nhlbite_slug(event_url) {
        return server_url
            .strip_prefix("https://ftrnd.st/event/m-")
            .and_then(|value| value.rsplit_once('-'))
            .is_some_and(|(teams, date)| {
                teams == slug && matches_fixed!(r"^[0-9]{4}(?:/main/[1-9][0-9]{0,2})?$", date)
            });
    }
    if event_url.starts_with("https://foxtrend.fyi/") {
        let (Some(event), Some(server)) = (exact_page(event_url), exact_page(server_url)) else {
            return false;
        };
        let Some(slug) = event
            .path()
            .strip_prefix("/game/")
            .filter(|slug| matches_fixed!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$", slug))
        else {
            return false;
        };
        return match server.host_str() {
            Some("foxiy.st") => server.path() == format!("/event/ppv-{slug}"),
            Some("ftrnd.st") => server.path() == format!("/event/{slug}"),
            _ => false,
        };
    }
    if event_url.starts_with("https://watchwrestling.re/")
        || event_url.starts_with("https://wrestlinglive.in/")
    {
        return crate::wrestling_posts::valid_pair(event_url, server_url);
    }
    if let Some(valid) = published_pair(event_url, server_url, game_id, kickoff) {
        return valid;
    }
    if event_url.starts_with("https://sportsfeed24.st/fixture/") {
        return sportsfeed_pair(event_url, server_url, game_id, None);
    }
    if event_url.starts_with("https://api.kultsport.com/api/matches/all#") {
        let (Some(event), Some(server)) = (open_url(event_url), open_url(server_url)) else {
            return false;
        };
        let live = event.host_str() == Some("api.kultsport.com")
            && event.path() == "/api/matches/all"
            && event
                .fragment()
                .is_some_and(|part| matches_fixed!(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$", part));
        return event.query().is_none()
            && server.query().is_none()
            && server.fragment().is_none()
            && live
            && (server.host_str() == Some("embed.st")
                && matches_fixed!(
                    r"^/embed/[a-z][a-z0-9-]{0,39}/[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}/[1-9][0-9]{0,2}$",
                    server.path(),
                )
                || server.host_str() == Some("embedindia.st")
                    && matches_fixed!(
                        r"^/embed/(?:nfl|cfb|nba|wnba|nhl|mlb|f1)/[a-zA-Z0-9/-]{1,150}$",
                        server.path(),
                    ));
    }

    if let Some(slug) = crichd_event_slug(event_url) {
        let prefix = if event_url.starts_with("https://www.footystreams.pk/") {
            "https://playeraio.top/alpha/"
        } else {
            "https://playerbee.top/charlie/"
        };
        return server_url
            .strip_prefix(prefix)
            .and_then(|path| path.split_once('/'))
            .is_some_and(|(name, id)| name == slug && matches_fixed!(r"^[1-9][0-9]{0,9}$", id));
    }

    if let Some(key) = event_url.strip_prefix("https://sportsbite.org/watch/") {
        return crate::listing_json::sportsbite_event_url(key).as_deref() == Some(event_url)
            && matches_fixed!(
                r"^https://sportsbite\.org/selfhost/embed/s-[0-9a-f]{20}$",
                server_url
            );
    }
    if event_url.starts_with("https://sportsbite.org/event/") {
        let (Some(event), Some(server)) = (exact_page(event_url), open_url(server_url)) else {
            return false;
        };
        let Some(event_slug) = cached_regex!(r"^/event/fg-([a-z0-9]+(?:-[a-z0-9]+)*)$")
            .unwrap()
            .captures(event.path())
            .map(|capture| capture[1].to_string())
        else {
            return false;
        };
        // The catalog lists self-hosted players under the event itself; their ids carry no matchup.
        if server.host_str() == Some("sportsbite.org")
            && server.query().is_none()
            && server.fragment().is_none()
            && matches_fixed!(r"^/selfhost/embed/s-[0-9a-f]{20}$", server.path())
        {
            return true;
        }
        let Some(server_slug) =
            cached_regex!(r"^/(?:lol-embed|rs-embed)/embed/([a-z0-9]+(?:-[a-z0-9]+)*)$")
                .unwrap()
                .captures(server.path())
                .map(|capture| capture[1].to_string())
        else {
            return false;
        };
        let sides: Vec<_> = event_slug.split("-vs-").collect();
        let published_pair = server.path().starts_with("/rs-embed/").then(||
            cached_regex!(r"^(?:nfl|nba|nhl|mlb|cfb)-streams-[1-9][0-9]{0,2}-([a-z0-9]+(?:-[a-z0-9]+)*)-(?:nfl|nba|nhl[1-9]?|mlb|espn[1-9]?)-(?:admin|temp|tedesco)$")
                .unwrap().captures(&server_slug)).flatten();
        let matchup = sides.len() == 2
            && [event_slug.clone(), format!("{}-vs-{}", sides[1], sides[0])]
                .iter()
                .any(|pair| {
                    server_slug == *pair
                        || published_pair
                            .as_ref()
                            .is_some_and(|published| &published[1] == pair.as_str())
                });
        return (!event_slug.contains("-vs-") || matchup)
            && server.host_str() == Some("sportsbite.org")
            && server.fragment().is_none()
            && server
                .query()
                .is_some_and(|query| matches_fixed!(r"^v=high&emb=[1-9][0-9]{0,5}$", query));
    }

    if crate::source_api::nfl_team_url(event_url)
        || server_url.starts_with("https://piratecat.store/")
    {
        let Some(server) = open_url(server_url) else {
            return false;
        };
        let mut pairs = server.query_pairs();
        let Some((key, value)) = pairs.next() else {
            return false;
        };
        return crate::source_api::nfl_team_url(event_url)
            && server.host_str() == Some("piratecat.store")
            && server.fragment().is_none()
            && matches!(server.path(), "/sports/player.php" | "/smartplayer.php")
            && server_url.len() <= 2000
            && pairs.next().is_none()
            && key == "hd"
            && server.query() == Some(format!("hd={value}").as_str())
            && matches_fixed!(r"^[A-Za-z0-9-]{1,20}=[A-Za-z0-9-]{1,20}$", &value)
            && value.contains('-');
    }

    if event_url.starts_with("https://livetv.sx/") || server_url.starts_with("https://livetv.sx/") {
        let (Some(event), Some(server)) = (exact_page(event_url), open_url(server_url)) else {
            return false;
        };
        let Some(id) = cached_regex!(r"^/enx/eventinfo/([1-9][0-9]{0,19})_[a-z0-9_]*/$")
            .unwrap()
            .captures(event.path())
            .map(|capture| capture[1].to_string())
        else {
            return false;
        };
        let pairs: Vec<_> = server.query_pairs().collect();
        if event.host_str() != Some("livetv.sx")
            || server.host_str() != Some("livetv.sx")
            || server.fragment().is_some()
            || server.path() != "/webplayer.php"
            || server_url.len() > 2000
            || pairs.len() != 7
        {
            return false;
        }
        let keys = ["t", "c", "lang", "eid", "lid", "ci", "si"];
        if keys
            .iter()
            .any(|key| pairs.iter().filter(|(actual, _)| actual == key).count() != 1)
        {
            return false;
        }
        let get = |key: &str| {
            pairs
                .iter()
                .find(|(actual, _)| actual == key)
                .map(|(_, value)| value.as_ref())
        };
        return get("t") == Some("ifr")
            && get("lang") == Some("en")
            && get("si") == Some("27")
            && get("eid") == Some(id.as_str())
            && get("c").is_some_and(|value| matches_fixed!(r"^[1-9][0-9]{0,19}$", value))
            && get("c") == get("lid")
            && get("ci").is_some_and(|value| matches_fixed!(r"^[1-9][0-9]{0,5}$", value));
    }

    let (Some(event), Some(server)) = (exact_page(event_url), exact_page(server_url)) else {
        return false;
    };
    match (event.host_str(), server.host_str()) {
        (
            Some("ms.buffstream.io" | "streameasthd.app"),
            Some("embedsports.me" | "sportsframe.me"),
        ) => {
            if let Some(event) = cached_regex!(
                r"^/(mma|boxing|wwe|f1|motor)-streams/([a-z0-9]+(?:-[a-z0-9]+)*)-live-stream$"
            )
            .unwrap()
            .captures(event.path())
            {
                let Some(player) = cached_regex!(
                    r"^/(boxing|motorsports)/([a-z0-9]+(?:-[a-z0-9]+)*)-stream-[12]$"
                )
                .unwrap()
                .captures(server.path()) else {
                    return false;
                };
                let event_slug = event[2].replace('-', "");
                let player_slug = player[2].replace('-', "");
                return match &event[1] {
                    "mma" | "wwe" => player[1] == *"boxing" && event_slug == player_slug,
                    "boxing" => {
                        player[1] == *"boxing"
                            && slug_pair(&player[2]).is_some_and(|names| {
                                names.iter().any(|name| name.replace('-', "") == event_slug)
                            })
                    }
                    "f1" | "motor" => {
                        player[1] == *"motorsports"
                            && (event_slug == player_slug
                                || (event[2].starts_with("f1-")
                                    || event[2].starts_with("formula-1-"))
                                    && player[2] == *"sky-sports-f1-sky-f1"
                                || event[2].starts_with("motogp-")
                                    && player[2] == *"motogp-qualifying-motogp-main-race")
                    }
                    _ => false,
                };
            }
            let team = cached_regex!(
                r"^/(nfl|cfb|nba|nhl|mlb)-streams/([a-z0-9]+(?:-[a-z0-9]+)*)-live-stream$"
            )
            .unwrap();
            let pair = cached_regex!(r"^/(american-football|basketball|ice-hockey|baseball)/([a-z0-9]+(?:-[a-z0-9]+)*)-vs-([a-z0-9]+(?:-[a-z0-9]+)*)-stream-[12]$").unwrap();
            let (Some(team), Some(pair)) =
                (team.captures(event.path()), pair.captures(server.path()))
            else {
                return false;
            };
            let sport = match &team[1] {
                "nba" => "basketball",
                "nhl" => "ice-hockey",
                "mlb" => "baseball",
                _ => "american-football",
            };
            let college = &team[1] == "cfb";
            pair[1] == *sport
                && (same_buffstream_team(&team[2], &pair[2], college)
                    || same_buffstream_team(&team[2], &pair[3], college))
        }
        (Some("mlbbox.me"), Some("mlbbox.me")) => {
            let event = cached_regex!(r"^/mlb/([a-z0-9]+(?:-[a-z0-9]+)*)-stream$").unwrap();
            let server =
                cached_regex!(r"^/([a-z0-9]+(?:-[a-z0-9]+)*)-live/mlb/stream-[1-9][0-9]{0,2}$")
                    .unwrap();
            event
                .captures(event_url.strip_prefix("https://mlbbox.me").unwrap_or(""))
                .is_some_and(|event| {
                    server
                        .captures(server_url.strip_prefix("https://mlbbox.me").unwrap_or(""))
                        .is_some_and(|server| event[1] == server[1])
                })
        }
        (Some("mlbbox.me"), Some("embedsports.me")) => {
            let matchup = cached_regex!(r"^/mlb/([a-z0-9-]+)-vs-([a-z0-9-]+)-stream$").unwrap();
            let player =
                cached_regex!(r"^/baseball/([a-z0-9-]+)-vs-([a-z0-9-]+)-stream-[12]$").unwrap();
            let (Some(matchup), Some(player)) = (
                matchup.captures(event.path()),
                player.captures(server.path()),
            ) else {
                return false;
            };
            (matchup[1] == player[1] && matchup[2] == player[2])
                || (matchup[1] == player[2] && matchup[2] == player[1])
        }
        (Some("tvapp1.pk"), _) => {
            event_url == server_url && matches_fixed!(r"^/watch/[a-zA-Z0-9-]{1,120}$", event.path())
        }
        (Some("buffstreams.tips" | "methstreams1.st"), Some("ftrnd.st")) => {
            matches_fixed!(
                r"^/event/m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}$",
                event.path()
            ) && server
                .path()
                .strip_prefix(event.path())
                .is_some_and(|suffix| matches_fixed!(r"^/main/[1-9][0-9]{0,2}$", suffix))
        }
        (Some("buffstreams.ch" | "buffstreams.tips" | "methstreams.vg"), Some("foxiy.st")) => {
            matches_fixed!(r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*$", event.path())
                && server
                    .path()
                    .strip_prefix(event.path())
                    .is_some_and(|suffix| {
                        matches_fixed!(
                            r"^-nascar-cup-series-[0-9]{10}/hotel/[1-9][0-9]{0,2}$",
                            suffix
                        )
                    })
        }
        (
            Some("methstreams.st" | "crackstreams.st"),
            Some("fxtrend.st" | "foxiy.st" | "ftrnd.st"),
        ) => {
            let path = event.path();
            let server_path = server.path();
            if server.host_str() == Some("foxiy.st")
                && matches_fixed!(r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*$", path)
                && server_path.strip_prefix(path).is_some_and(|suffix| {
                    matches_fixed!(
                        r"^-nascar-cup-series-[0-9]{10}/hotel/[1-9][0-9]{0,2}$",
                        suffix
                    )
                })
            {
                return true;
            }
            if matches_fixed!(r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*$", path) && path == server_path {
                return true;
            }
            if matches_fixed!(r"^/event/ppv-[a-z0-9]+(?:-[a-z0-9]+)*$", path)
                && server_path.strip_prefix(path).is_some_and(|suffix| {
                    matches_fixed!(r"^/(?:core|vector|vertex|hotel)/[1-9][0-9]{0,2}$", suffix)
                })
            {
                return true;
            }
            if let Some(published) = cached_regex!(
                r"^/event/ppv-([a-z0-9-]+)/(?:core|vector|vertex|hotel)/[1-9][0-9]{0,2}$"
            )
            .unwrap()
            .captures(server_path)
            {
                let event_teams = path.strip_prefix("/event/").and_then(slug_pair);
                let server_teams = slug_pair(&published[1]);
                if event_teams.is_some() && event_teams == server_teams {
                    return true;
                }
            }
            if matches_fixed!(r"^/event/m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}$", path) {
                return path == server_path
                    || server_path.strip_prefix(path).is_some_and(|suffix| {
                        matches_fixed!(
                            r"^/(?:core|vector|vertex|foxtrot|main|hotel)/[1-9][0-9]{0,2}$",
                            suffix
                        )
                    });
            }
            server.host_str() == Some("fxtrend.st")
                && matches_fixed!(r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*$", path)
                && matches_fixed!(
                    r"^/event/live_(?:cfb|nfl)_[a-z0-9]+(?:-[a-z0-9]+)*-live-streaming-[0-9]{1,20}/(?:vector|vertex|foxtrot)/[1-9][0-9]{0,2}$",
                    server_path,
                )
        }
        (Some("vipbox.ga"), Some("vipbox.ga")) => {
            let pattern =
                cached_regex!(r"^/onair/(ncaaf|nfl|nba|nhl|wwe)/([a-z0-9]+(?:-[a-z0-9]+)*)$")
                    .unwrap();
            pattern.captures(event.path()).is_some_and(|capture| {
                if &capture[1] == "wwe"
                    && crate::wrestling_posts::show(&capture[2].replace('-', " ")).is_none()
                {
                    return false;
                }
                cached_regex!(
                    r"^/live/(ncaaf|nfl|nba|nhl|wwe)/([a-z0-9]+(?:-[a-z0-9]+)*)-[1-9][0-9]{0,3}$"
                )
                .unwrap()
                .captures(server.path())
                .is_some_and(|player| player[1] == capture[1] && player[2] == capture[2])
            })
        }
        (Some("www.vipboxtv.st"), Some("www.vipboxtv.st")) => {
            let pattern = cached_regex!(r"^/cfb/([a-z0-9]+(?:-[a-z0-9]+)*)-stream-live$").unwrap();
            pattern.captures(event.path()).is_some_and(|capture| {
                cached_regex!(r"^/cfb/[1-9][0-9]{0,3}/stream-([a-z0-9]+(?:-[a-z0-9]+)*)-live$")
                    .unwrap()
                    .captures(server.path())
                    .is_some_and(|player| player[1] == capture[1])
            })
        }
        (Some("strikeout.im"), Some("strikeout.im")) => {
            let pattern = cached_regex!(
                r"^/(college-football|nfl|nba|nhl|mlb|wwe)/stream-([a-z0-9]+(?:-[a-z0-9]+)*)-live$"
            )
            .unwrap();
            pattern.captures(event.path()).is_some_and(|capture| {
                if &capture[1]=="wwe" && crate::wrestling_posts::show(&capture[2].replace('-'," ")).is_none() {return false;}
                cached_regex!(r"^/(college-football|nfl|nba|nhl|mlb|wwe)/[1-9][0-9]{0,3}/([a-z0-9]+(?:-[a-z0-9]+)*)-stream$")
                    .unwrap().captures(server.path()).is_some_and(|player|
                        player[1] == capture[1] && player[2] == capture[2])
            })
        }
        (Some("ppv.st"), Some("embedindia.st" | "taifood-blog.asia")) => {
            let path = event.path();
            if let Some(wrestling) = cached_regex!(r"^/live/((?:wwe|tna|aew)/[0-9]{4}-[0-9]{2}-[0-9]{2}|[a-z0-9]+(?:-[a-z0-9]+)*-[1-9][0-9]{0,18})$")
                .unwrap()
                .captures(path)
            {
                return server.host_str() == Some("taifood-blog.asia")
                    && server.path() == format!("/embed/{}", &wrestling[1]);
            }
            if let Some(race) = cached_regex!(r"^/live/f1/([0-9]{4})/([a-z0-9]+(?:-[a-z0-9]+)*)/(fp[123]|sprint-q|sprint|qualifying|race)$")
                .unwrap()
                .captures(path)
            {
                let direct = format!("/embed/f1/{}/{}/{}", &race[1], &race[2], &race[3]);
                if server.path() == direct {
                    return true;
                }
                let session = if race[3].starts_with("fp") {
                    format!("practice-{}", &race[3][2..])
                } else if &race[3] == "sprint-q" {
                    "sprint-qualifying".to_string()
                } else {
                    race[3].to_string()
                };
                let prefix = format!("/embed/{}-grand-prix---{session}-", &race[2]);
                return server.path().strip_prefix(prefix.as_str()).is_some_and(|number|
                    matches_fixed!(r"^[1-9][0-9]{0,9}$", number));
            }
            let pattern = cached_regex!(r"^/live/(cfb|nfl|nba|wnba|nhl|mlb)/([0-9]{4}-[0-9]{2}-[0-9]{2})/([a-z0-9]+(?:-[a-z0-9]+)*)$").unwrap();
            pattern.captures(path).is_some_and(|capture| {
                let base = format!("/embed/{}/{}/{}", &capture[1], &capture[2], &capture[3]);
                server.path() == base || server.path() == format!("{base}/skycast")
            })
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sportsbite_selfhost_players_pair_with_their_event() {
        let event = "https://sportsbite.org/event/fg-ne-det";
        let player = "https://sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a27";
        assert!(valid_event_page_pair(event, player));
        for server in [
            "https://sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a27?v=high&emb=1",
            "https://sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a2",
            "https://sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a27/1",
            "https://example.com/selfhost/embed/s-94cf26b47aea750f8a27",
            "https://sportsbite.org/247-embed/embed/tsn3?emb=101",
            "http://sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a27",
            "https://sportsbite.org:8443/selfhost/embed/s-94cf26b47aea750f8a27",
            "https://user@sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a27",
        ] {
            assert!(!valid_event_page_pair(event, server), "{server}");
        }
    }

    #[test]
    fn methstreams_games_pair_with_their_foxiy_main_feeds() {
        let event = "https://methstreams.ch/game/m-buffalo-bills-vs-new-york-jets-1115";
        let server = "https://foxiy.st/event/m-buffalo-bills-vs-new-york-jets-1115/main/1";
        assert!(valid_event_page_pair(event, server));
        for invalid in [
            server.replace("/main/1", "/main/0"),
            server.replace("/main/1", "/hotel/1"),
            server.replace("/main/1", ""),
            server.replace("buffalo-bills", "miami-dolphins"),
            server.replace("foxiy.st", "fxtrend.st"),
            format!("{server}?next=1"),
        ] {
            assert!(!valid_event_page_pair(event, &invalid), "{invalid}");
        }
        assert!(!valid_event_page_pair(
            "https://methstreams.ch/game/nfl-network-m",
            "https://foxiy.st/event/nfl-network-m"
        ));
    }

    #[test]
    fn sportsurgei_bkfc_live3_requires_the_exact_published_route() {
        let event = "https://sportsurgei.is/Jamel-Herring-vs-John-Dodson/79537";
        let server = "https://live3.totalsportek.vg/Jamel-Herring-vs-John-Dodson/79537";
        assert!(valid_event_page_pair(event, server));
        for invalid in [
            server.replace("live3.totalsportek.vg", "live3.totalsportek.vg.evil.test"),
            server.replace("/79537", "/79538"),
            server.replace(
                "Jamel-Herring-vs-John-Dodson",
                "Dmitry-Bivol-vs-Michael-Eifert",
            ),
            format!("{server}?next=1"),
            format!("{server}#player"),
            format!("{server}#player=clappr"),
            server.replace("live3.", "live2."),
            server.replace("live3.", "live5."),
            server.replace("https:", "http:"),
        ] {
            assert!(!valid_event_page_pair(event, &invalid), "{invalid}");
        }
        assert!(!valid_event_page_pair(
            &event.replace("sportsurgei.is", "nbabitez.com"),
            server
        ));
    }

    #[test]
    fn sportsurge_casa_and_nbabitez_accept_exact_totalsportek_today_routes() {
        let path = "/Boston-Celtics-vs-Dallas-Mavericks/75512";
        let server_hosts = ["live", "live2", "live3", "live4", "live5", "live6"];
        for event_host in ["www.sportsurge.casa", "nbabitez.com"] {
            let event = format!("https://{event_host}{path}");
            assert!(!valid_event_page_pair(
                &event,
                &format!("https://live7.totalsportek.today{path}")
            ));
            for server_host in server_hosts {
                let server = format!("https://{server_host}.totalsportek.today{path}");
                assert!(valid_event_page_pair(&event, &server), "{server}");
                for invalid in [
                    server.replace("/75512", "/75513"),
                    server.replace(".today", ".vg"),
                    format!("{server}?next=1"),
                    format!("{server}#player=clappr"),
                ] {
                    assert!(!valid_event_page_pair(&event, &invalid), "{invalid}");
                }
            }
        }
        assert!(!valid_event_page_pair(
            "https://www.sportsurge.casa/Viddal-Riley-vs-Seydi-Coupe/81258",
            "https://live5.totalsportek.today/Viddal-Riley-vs-Seydi-Coupe/81257"
        ));
    }

    #[test]
    fn ppv_migrated_hosts_preserve_exact_sports_and_race_routes() {
        for host in ["embedindia.st", "taifood-blog.asia"] {
            for league in ["cfb", "nfl", "nba", "wnba", "nhl", "mlb"] {
                let event = format!("https://ppv.st/live/{league}/2026-10-09/isu-byu");
                let server = format!("https://{host}/embed/{league}/2026-10-09/isu-byu");
                assert!(valid_event_page_pair(&event, &server), "{server}");
                assert!(valid_event_page_pair(&event, &format!("{server}/skycast")));
                for invalid in [
                    server.replace("isu-byu", "other-game"),
                    server.replace(league, "cfl"),
                    server.replace("2026-10-09", "2026-10-10"),
                    server.replace(host, "other.example"),
                    format!("{server}?next=other"),
                    format!("{server}#player"),
                ] {
                    assert!(!valid_event_page_pair(&event, &invalid), "{invalid}");
                }
            }
            for (session, alternate) in [
                ("fp1", "practice-1"),
                ("sprint-q", "sprint-qualifying"),
                ("race", "race"),
            ] {
                let event = format!("https://ppv.st/live/f1/2026/japan/{session}");
                assert!(valid_event_page_pair(
                    &event,
                    &format!("https://{host}/embed/f1/2026/japan/{session}")
                ));
                assert!(valid_event_page_pair(
                    &event,
                    &format!("https://{host}/embed/japan-grand-prix---{alternate}-1")
                ));
                for invalid in [
                    format!("https://{host}/embed/f1/2026/china/{session}"),
                    format!("https://{host}/embed/f1/2025/japan/{session}"),
                    format!("https://{host}/embed/japan-grand-prix---qualifying-1"),
                ] {
                    assert!(!valid_event_page_pair(&event, &invalid), "{invalid}");
                }
            }
        }
    }

    #[test]
    fn wwe_ppv_embed_requires_the_same_dated_route() {
        assert!(valid_event_page_pair(
            "https://ppv.st/live/wwe/2026-10-09",
            "https://taifood-blog.asia/embed/wwe/2026-10-09"
        ));
        for server in [
            "https://taifood-blog.asia/embed/wwe/2026-10-10",
            "https://taifood-blog.asia/embed/aew/2026-10-09",
            "https://taifood-blog.asia/embed/wwe/2026-10-09?next=other",
            "https://embedindia.st/embed/wwe/2026-10-09",
        ] {
            assert!(
                !valid_event_page_pair("https://ppv.st/live/wwe/2026-10-09", server),
                "{server}"
            );
        }
    }

    #[test]
    fn permits_a_published_buffstream_pair() {
        assert!(valid_event_page_pair(
            "https://ms.buffstream.io/cfb-streams/montana-state-live-stream",
            "https://embedsports.me/american-football/montana-state-vs-idaho-stream-1"
        ));
        assert!(!valid_event_page_pair(
            "https://ms.buffstream.io/cfb-streams/montana-state-live-stream",
            "https://embedsports.me/baseball/montana-state-vs-idaho-stream-1"
        ));
    }

    #[test]
    fn published_player_suffixes_do_not_compile_per_event_patterns() {
        let routes = [
            (
                "https://trend8.st/event/ppv-rangers-vs-canucks",
                "https://embed.st/embed-noads/admin/ppv-rangers-vs-canucks/1",
            ),
            (
                "https://foxiy.st/event/ppv-rangers-vs-canucks",
                "https://foxiy.st/event/ppv-rangers-vs-canucks/core/1",
            ),
            (
                "https://crichd.pk/event/motogp-indonesia-grand-prix",
                "https://playerbee.top/charlie/motogp-indonesia-grand-prix/2623",
            ),
            (
                "https://sportsbite.org/event/fg-buffalo-sabres-vs-dallas-stars",
                "https://sportsbite.org/rs-embed/embed/nhl-streams-3-dallas-stars-vs-buffalo-sabres-nhl3-admin?v=high&emb=89",
            ),
            (
                "https://buffstreams.ch/event/charlotte-motor-speedway-the-chase-race-bank-of-america-400",
                "https://foxiy.st/event/charlotte-motor-speedway-the-chase-race-bank-of-america-400-nascar-cup-series-1791745200/hotel/1",
            ),
            (
                "https://methstreams.st/event/charlotte-motor-speedway-the-chase-race-bank-of-america-400",
                "https://foxiy.st/event/charlotte-motor-speedway-the-chase-race-bank-of-america-400-nascar-cup-series-1791745200/hotel/1",
            ),
            (
                "https://methstreams.st/event/ppv-rangers-vs-canucks",
                "https://foxiy.st/event/ppv-rangers-vs-canucks/vector/2",
            ),
            (
                "https://crackstreams.st/event/m-detroit-lions-vs-carolina-panthers-1005",
                "https://foxiy.st/event/m-detroit-lions-vs-carolina-panthers-1005/core/1",
            ),
            (
                "https://vipbox.ga/onair/ncaaf/montana-state-vs-idaho",
                "https://vipbox.ga/live/ncaaf/montana-state-vs-idaho-2",
            ),
            (
                "https://www.vipboxtv.st/cfb/montana-state-vs-idaho-stream-live",
                "https://www.vipboxtv.st/cfb/2/stream-montana-state-vs-idaho-live",
            ),
            (
                "https://strikeout.im/college-football/stream-montana-state-vs-idaho-live",
                "https://strikeout.im/college-football/2/montana-state-vs-idaho-stream",
            ),
            (
                "https://ppv.st/live/f1/2026/japan/fp1",
                "https://embedindia.st/embed/japan-grand-prix---practice-1-1",
            ),
        ];
        for (event, server) in routes {
            assert!(valid_event_page_pair(event, server), "{event} -> {server}");
            assert!(!valid_event_page_pair(event, &format!("{server}/extra")));
            assert!(!valid_event_page_pair(&format!("{event}-other"), server));
        }
        UNCACHED_PATTERN_COMPILES.set(0);
        for _ in 0..8 {
            for (event, server) in routes {
                assert!(valid_event_page_pair(event, server));
                assert!(!valid_event_page_pair(event, &format!("{server}/extra")));
                assert!(!valid_event_page_pair(&format!("{event}-other"), server));
            }
        }
        assert_eq!(UNCACHED_PATTERN_COMPILES.get(), 0);
    }

    #[test]
    fn repeated_published_route_checks_reuse_fixed_expressions() {
        let event = "https://ppv.st/live/nhl/2026-10-09/isu-byu";
        let server = "https://embedindia.st/embed/nhl/2026-10-09/isu-byu";
        assert!(valid_event_page_pair(event, server));
        UNCACHED_PATTERN_COMPILES.set(0);
        for _ in 0..32 {
            assert!(valid_event_page_pair(event, server));
        }
        assert_eq!(UNCACHED_PATTERN_COMPILES.get(), 0);
    }
}
