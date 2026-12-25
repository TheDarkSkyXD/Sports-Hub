use crate::{
    event_policy::{same_buffstream_team, valid_event_page_pair},
    html::{HtmlDoc, attr, clean_text, inner_html, select, text, text_without_excluded},
    listing_json::catalog_teams,
    registry::SourceRegistry,
    time::{digest, parse_kickoff, player_id},
    types::{CandidateLocator, League, MissingPlayerReason, Observation, ResolvedPlayer},
};
use regex::Regex;
use scraper::ElementRef;
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};
use url::Url;

macro_rules! pattern {
    ($expression:literal, $value:expr $(,)?) => {
        cached_regex!($expression)
            .expect("fixed detail expression")
            .is_match($value)
    };
}

fn first_attr(doc: &HtmlDoc, selector: &str, name: &str) -> Option<String> {
    doc.select(selector)
        .first()
        .and_then(|node| attr(*node, name))
        .map(str::to_string)
}

fn normalized(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn identity(teams: &[String; 2]) -> String {
    let mut names = teams.clone().map(|name| normalized(&name.to_lowercase()));
    names.sort();
    names.join("|")
}

pub(crate) fn event_page(
    game_id: &str,
    event_url: &str,
    server_url: &str,
    label: String,
) -> Option<ResolvedPlayer> {
    event_page_at(game_id, event_url, server_url, label, None)
}

pub(crate) fn event_page_at(
    game_id: &str,
    event_url: &str,
    server_url: &str,
    label: String,
    kickoff: Option<i64>,
) -> Option<ResolvedPlayer> {
    if !crate::event_policy::valid_event_at(event_url, server_url, game_id, kickoff) {
        return None;
    }
    let key = serde_json::to_string(&(game_id, event_url, server_url)).expect("string identity");
    Some(ResolvedPlayer {
        id: format!("event-page:{}", digest(&key)),
        label,
        locator: CandidateLocator::EventPage {
            game_id: game_id.to_string(),
            event_url: event_url.to_string(),
            server_url: server_url.to_string(),
        },
    })
}

fn gooz_players(body: &str) -> Vec<ResolvedPlayer> {
    static NON_CONTENT: OnceLock<Regex> = OnceLock::new();
    static FRAME: OnceLock<Regex> = OnceLock::new();
    static SRC: OnceLock<Regex> = OnceLock::new();
    static SWITCH: OnceLock<Regex> = OnceLock::new();
    let visible = NON_CONTENT
        .get_or_init(|| {
            crate::compile_fixed_pattern(r"(?is)<(?:script|style)\b[^>]*>.*?</(?:script|style)\s*>")
        })
        .replace_all(body, "");
    let mut ids = Vec::<String>::new();
    let mut seen = HashSet::new();
    for frame in FRAME
        .get_or_init(|| crate::compile_fixed_pattern(r"(?is)<iframe\b[^>]*>"))
        .find_iter(&visible)
    {
        let Some(source) = SRC.get_or_init(|| crate::compile_fixed_pattern(r#"(?i)(?:^|\s)src\s*=\s*(['"])(https://gooz\.aapmains\.net/new-stream-embed/(\d+))(['"])"#)).captures(frame.as_str()) else { continue; };
        if source[1] != source[4] {
            continue;
        }
        let id = source[3].to_string();
        if seen.insert(id.clone()) {
            ids.push(id);
        }
    }
    if ids.is_empty() {
        return vec![];
    }
    for switched in SWITCH
        .get_or_init(|| crate::compile_fixed_pattern(r"changeStream\((\d+)\)"))
        .captures_iter(&visible)
    {
        let id = switched[1].to_string();
        if seen.insert(id.clone()) {
            ids.push(id);
        }
    }
    ids.into_iter()
        .enumerate()
        .map(|(index, id)| ResolvedPlayer {
            id: format!("gooz-{id}"),
            label: if index == 0 {
                "Primary".into()
            } else {
                format!("Backup {index}")
            },
            locator: CandidateLocator::Gooz { player_id: id },
        })
        .collect()
}

fn vipbox_source(row: &Observation) -> bool {
    row.source_id.starts_with("vipbox-")
        || row.source_id.starts_with("vipboxtv-")
        || row.source_id.starts_with("strikeout-")
        || row.source_id == "mlbbox-mlb"
}

fn vipbox_config(body: &str) -> String {
    let doc = HtmlDoc::parse(body);
    doc.select("script")
        .into_iter()
        .map(inner_html)
        .find(|script| pattern!(r"\bconst\s+siteConfig\s*=\s*\{", script))
        .unwrap_or_default()
}

fn vipbox_kickoff(config: &str) -> Option<(String, i64)> {
    let raw = cached_regex!(r#""event_start_ts"\s*:\s*(\d{10}(?:\d{3})?)\b"#)
        .unwrap()
        .captures(config)?
        .get(1)?
        .as_str()
        .to_string();
    Some((raw.clone(), parse_kickoff(&raw)?))
}

fn isportsurge_nascar_detail(row: &Observation, doc: &HtmlDoc) -> Option<(String, i64)> {
    let url = Url::parse(&row.url).ok()?;
    if row.teams.is_some()
        || row.url != url.as_str()
        || url.scheme() != "https"
        || url.host_str() != Some("isportsurge.ws")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path = cached_regex!(
        r"^/event/(nascar|nascar-cup-series)/([a-z0-9]+(?:-[a-z0-9]+)*)-live-streaming-links$"
    )
    .unwrap()
    .captures(url.path())?;
    let headings = doc.select("h1");
    if headings.len() != 1 {
        return None;
    }
    let title = clean_text(headings[0]);
    if normalized(&title.to_lowercase()) != normalized(&row.title.to_lowercase())
        || slug(&title) != path[2]
        || pattern!(r"(?i)\b(?:xfinity|motogp|formula\s*1|f1)\b", &title)
    {
        return None;
    }
    let cup = pattern!(r"(?i)\bnascar cup series\b", &title);
    let truck = pattern!(r"(?i)\b(?:nascar truck series|truck playoff)\b", &title);
    let expected = match (row.league, cup, truck) {
        (Some(League::NascarCup), true, false) => "nascar cup series",
        (Some(League::NascarTruck), false, true) if &path[1] == "nascar" => "nascar truck series",
        _ => return None,
    };
    let mut date: Option<(String, i64)> = None;
    let mut league = false;
    for list in doc.select("dl") {
        for pair in select(list, "dt,dd").windows(2) {
            if pair[0].value().name() != "dt" || pair[1].value().name() != "dd" {
                continue;
            }
            let label = clean_text(pair[0]);
            let value = clean_text(pair[1]);
            if label == "Date:" {
                let kickoff = parse_kickoff(&value)?;
                if date.as_ref().is_some_and(|(_, prior)| *prior != kickoff)
                    || row.kickoff.is_some_and(|prior| prior != kickoff)
                {
                    return None;
                }
                date = Some((value, kickoff));
            } else if label == "League:" {
                let value = normalized(&value.to_lowercase());
                if value != "nascar" && value != expected {
                    return None;
                }
                league = true;
            }
        }
    }
    league.then_some(date).flatten()
}

pub(crate) fn linked_kickoff(row: &Observation, doc: &HtmlDoc) -> Option<i64> {
    let cards = doc.select(".match-hero-card");
    let [card] = cards.as_slice() else {
        return None;
    };
    if let Some(teams) = &row.teams {
        let names = select(*card, ".hero-team h5");
        let [first, second] = names.as_slice() else {
            return None;
        };
        if identity(&[clean_text(*first), clean_text(*second)]) != identity(teams) {
            return None;
        }
    }
    let day = clean_text(*select(*card, ".hero-league-info small").first()?);
    let time = clean_text(*select(*card, "#timer").first()?);
    let value = format!("{day}T{time}:00Z");
    parse_kickoff(&value)
}

fn generic_enrichment(row: &Observation, body: &str) -> Observation {
    let doc = HtmlDoc::parse(body);
    if (row.url.starts_with("https://sportsurgez.st/")
        || row.url.starts_with("https://nbabite.vg/"))
        && !doc.select(".match-hero-card").is_empty()
    {
        let mut enriched = row.clone();
        if let Some(kickoff) = linked_kickoff(row, &doc) {
            enriched.kickoff = Some(kickoff);
            enriched.raw_time = kickoff.to_string();
        }
        return enriched;
    }
    if row.source_id == "sportsurge"
        && matches!(row.league, Some(League::NascarCup | League::NascarTruck))
    {
        let mut enriched = row.clone();
        if let Some((raw, kickoff)) = isportsurge_nascar_detail(row, &doc) {
            enriched.raw_time = raw;
            enriched.kickoff = Some(kickoff);
        } else {
            enriched.raw_time.clear();
            enriched.kickoff = None;
        }
        return enriched;
    }
    if vipbox_source(row)
        && first_attr(&doc, "meta[property='og:url']", "content").as_deref() == Some(&row.url)
    {
        let config = vipbox_config(body);
        if pattern!(r#""loaded_page"\s*:\s*"stream""#, &config)
            && let Some((raw, kickoff)) = vipbox_kickoff(&config)
        {
            let mut enriched = row.clone();
            enriched.raw_time = raw;
            enriched.kickoff = Some(kickoff);
            return enriched;
        }
    }
    let event_time = |selector: &str, name: &str| {
        doc.select(selector).into_iter().find_map(|node| {
            let in_link = std::iter::once(node)
                .chain(node.ancestors().filter_map(ElementRef::wrap))
                .any(|parent| parent.value().name() == "a" && attr(parent, "href").is_some());
            (!in_link)
                .then(|| attr(node, name).map(str::to_owned))
                .flatten()
        })
    };
    let time = event_time("[datetime]", "datetime")
        .or_else(|| event_time("[data-utc]", "data-utc"))
        .or_else(|| {
            let text = crate::html::text_excluding(
                *doc.select("body").first()?,
                &["a", "script", "style", "noscript"],
            );
            cached_regex!(r"(?i)\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}\s*(?:AM|PM)?\s*ET\b")
                .unwrap()
                .find(&normalized(&text))
                .map(|value| value.as_str().to_string())
        })
        .unwrap_or_else(|| row.raw_time.clone());
    let mut enriched = row.clone();
    enriched.kickoff = parse_kickoff(&time);
    enriched.raw_time = time;
    enriched
}

pub fn enrich_html_observation(row: &Observation, body: &str) -> Option<Observation> {
    if body.trim_start().starts_with('{')
        && let Ok(detail) = serde_json::from_str::<crate::source_api::ApiDetail>(body)
    {
        return Some(match detail {
            crate::source_api::ApiDetail::LiveTv { html, .. } if row.source_id == "livetv" => {
                enrich_livetv(row, &html)
            }
            _ => row.clone(),
        });
    }
    let source = row.source_id.as_str();
    if source == "livetv" {
        return Some(enrich_livetv(row, body));
    }
    if source == "nflstreams"
        || row.url.starts_with("https://ccrackstreams.top/watch/")
        || source.starts_with("buffstream-")
        || matches!(
            source,
            "streamcenter"
                | "streamcenter-nba"
                | "streamcenter-nhl"
                | "streamcenter-mlb"
                | "ppv"
                | "sportsupa"
                | "tvapp"
                | "tvapp-nba"
                | "tvapp-nhl"
                | "tvapp-mlb"
                | "swac"
                | "livesportpro"
                | "rockyvideo"
                | "streamfree"
                | "sportsbite"
                | "sportsfeed24"
                | "piratecat"
                | "buffstreams-f1"
                | "methstreams-vg-f1"
        )
    {
        return Some(row.clone());
    }
    Some(generic_enrichment(row, body))
}

fn future_reason(row: &Observation) -> MissingPlayerReason {
    if row.kickoff.is_some_and(|kickoff| kickoff > row.observed_at) {
        MissingPlayerReason::NotYetPublished
    } else {
        MissingPlayerReason::NoPublishedPlayer
    }
}

fn generic_missing(row: &Observation, body: &str) -> MissingPlayerReason {
    let source = row.source_id.as_str();
    let doc = HtmlDoc::parse(body);
    let text = normalized(
        &doc.select("body")
            .first()
            .map(|node| text_without_excluded(*node))
            .unwrap_or_default(),
    );
    if source == "livetv" {
        let has_player = doc.select("a[href]").iter().any(|node| {
            attr(*node, "href").is_some_and(|url| pattern!(r"(?i)webplayer\.php", url))
        });
        return if !has_player
            && pattern!(
                r"(?i)Live streams will be available approximately 30 minutes before the broadcast's start\.",
                &text,
            ) {
            MissingPlayerReason::NotYetPublished
        } else {
            MissingPlayerReason::NoCompatibleMedia
        };
    }
    if pattern!(
        r"(?i)(?:this |the )?stream (?:will be|is going to be) available (?:shortly|soon)|stream (?:has not|hasn't) started yet",
        &text,
    ) {
        return MissingPlayerReason::NotYetPublished;
    }
    if pattern!(r"(?i)no channels? (?:is |are )?available", &text) {
        return MissingPlayerReason::NoPublishedPlayer;
    }
    if source == "sportsurge"
        && doc.select("iframe").len() == 1
        && first_attr(&doc, "iframe", "src").as_deref()
            == Some("https://gooz.aapmains.net/new-stream-embed/")
        && doc.select("video[src],audio[src],source[src]").is_empty()
        && !pattern!(r#"\bchangeStream\s*\(\s*['"]?\d+"#, body)
    {
        return MissingPlayerReason::NoPublishedPlayer;
    }
    MissingPlayerReason::NoCompatibleMedia
}

pub fn missing_html_reason(row: &Observation, body: &str) -> Option<MissingPlayerReason> {
    if row.source_id == "buffstreams" && row.url.starts_with("https://buffstreams.tips/") {
        let doc = HtmlDoc::parse(body);
        if first_attr(&doc, "link[rel=canonical]", "href").as_deref() == Some(row.url.as_str())
            && doc.select("a.fl-row[href]").is_empty()
            && !doc.select("a.fl-row.fl-off[aria-disabled=true]").is_empty()
        {
            return Some(MissingPlayerReason::NotYetPublished);
        }
    }
    if row.url.starts_with("https://sportsurgez.st/") || row.url.starts_with("https://nbabite.vg/")
    {
        let doc = HtmlDoc::parse(body);
        if !doc.select(".match-hero-card").is_empty() {
            let Some(start) = linked_kickoff(row, &doc) else {
                return Some(MissingPlayerReason::ConflictingGame);
            };
            if row.kickoff.is_some_and(|expected| expected != start) {
                return Some(MissingPlayerReason::ConflictingGame);
            }
            if !doc
                .select("input[type=hidden][id^=linkk][value],.streams-container iframe[src]")
                .is_empty()
            {
                return Some(MissingPlayerReason::UnsupportedPlayer);
            }
            if !doc.select(".streams-container .streams-title").is_empty() {
                return Some(if start > row.observed_at {
                    MissingPlayerReason::NotYetPublished
                } else {
                    MissingPlayerReason::NoPublishedPlayer
                });
            }
        }
    }
    if row.source_id == "crichd" {
        return Some(crichd_missing(row, body));
    }
    if matches!(
        row.source_id.as_str(),
        "livetv"
            | "sportsurge"
            | "methstreams"
            | "methstreams-nba"
            | "methstreams-nhl"
            | "methstreams-mlb"
            | "methstreams-f1"
            | "methstreams-vg-f1"
            | "buffstreams-f1"
            | "crackstreams-st"
            | "crackstreams-nba"
            | "crackstreams-nhl"
            | "crackstreams-mlb"
            | "crackstreams-f1"
    ) {
        return Some(generic_missing(row, body));
    }
    Some(MissingPlayerReason::NoCompatibleMedia)
}

pub fn compatible_html_players(
    game_id: &str,
    row: &Observation,
    body: &str,
    registry: &SourceRegistry,
) -> Option<Vec<ResolvedPlayer>> {
    if registry
        .get(&row.source_id)
        .is_some_and(|source| source.family == "wrestling-post")
    {
        return Some(
            match serde_json::from_str::<crate::source_api::ApiDetail>(body) {
                Ok(crate::source_api::ApiDetail::WrestlingPost { post }) => {
                    crate::wrestling_posts::players(game_id, row, &post)
                }
                _ => Vec::new(),
            },
        );
    }
    if body.trim_start().starts_with('{')
        && (matches!(row.source_id.as_str(), "nflstreams" | "livetv") || vipbox_source(row))
    {
        return Some(api_players(game_id, row, body));
    }
    let source = row.source_id.as_str();
    let current_buffstreams = source == "buffstreams"
        && (row.url.starts_with("https://buffstreams.tips/")
            || row.url.starts_with("https://methstreams1.st/"));
    let archived_mlbbite =
        source.starts_with("mlbbite-") && row.url.starts_with("https://methstreams.ch/");
    let players = if current_buffstreams {
        channel_players(game_id, row, body)
    } else if archived_mlbbite
        || registry.get(source).is_some_and(|source| {
            matches!(
                source.family.as_str(),
                "published-events" | "linked-cards" | "microdata" | "wordpress"
            )
        })
    {
        let name = registry
            .get(source)
            .and_then(|source| source.name.as_deref())
            .unwrap_or(source);
        crate::published::players(game_id, row, body, name)
    } else if source == "sportsurge"
        && matches!(row.league, Some(League::NascarCup | League::NascarTruck))
    {
        if row.kickoff.is_some() && isportsurge_nascar_detail(row, &HtmlDoc::parse(body)).is_some()
        {
            gooz_players(body)
        } else {
            Vec::new()
        }
    } else if source == "livetv" {
        livetv_players(game_id, row, body)
    } else if source == "nflstreams" {
        nflstreams_players(game_id, row, body)
    } else if source.starts_with("buffstream-")
        || source == "crackstreams-cfb"
        || registry
            .get(source)
            .is_some_and(|source| source.family == "legacy-schedule")
    {
        buffstream_players(game_id, row, body)
    } else if source.starts_with("methstreams")
        || source.starts_with("mlbbite-")
        || source.starts_with("crackstreams")
        || source == "buffstreams-f1"
    {
        channel_players(game_id, row, body)
    } else if vipbox_source(row) {
        vipbox_players(game_id, row, body, registry)
    } else {
        gooz_players(body)
    };
    Some(players)
}

pub fn resolved_html_players(
    game_id: &str,
    row: &Observation,
    body: &str,
) -> Option<Vec<ResolvedPlayer>> {
    (row.source_id == "crichd").then(|| crichd_players(game_id, row, body))
}

fn crichd_identity(row: &Observation, doc: &HtmlDoc) -> bool {
    let Some(countdown) = doc.select(".data-countdown[data-start]").first().copied() else {
        return false;
    };
    let kickoff = attr(countdown, "data-start")
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
        .map(|at| at.timestamp_millis());
    let heading = doc
        .select("h1")
        .first()
        .map(|node| normalized(&text(*node)))
        .unwrap_or_default();
    let heading = heading
        .strip_suffix(" Live Streaming Online - Crichd")
        .or_else(|| heading.strip_suffix(" Live Streaming Online - Footy Streams"))
        .unwrap_or(&heading);
    let teams = countdown
        .parent()
        .and_then(ElementRef::wrap)
        .into_iter()
        .flat_map(|parent| select(parent, ".flex-col.items-center > div"))
        .map(|node| text(node).trim().to_string())
        .collect::<Vec<_>>();
    crate::event_policy::crichd_event_slug(&row.url).is_some()
        && kickoff == row.kickoff
        && match &row.teams {
            Some(expected) => teams.len() == 2 && teams.join("|") == expected.join("|"),
            None => heading == row.title,
        }
}

fn crichd_missing(row: &Observation, body: &str) -> MissingPlayerReason {
    let doc = HtmlDoc::parse(body);
    if doc.select("h1").is_empty() || doc.select(".data-countdown[data-start]").is_empty() {
        return MissingPlayerReason::ParserChanged;
    }
    if !crichd_identity(row, &doc) {
        return MissingPlayerReason::ConflictingGame;
    }
    if doc
        .select("a[href]")
        .iter()
        .any(|node| text(*node).trim() == "Watch")
    {
        MissingPlayerReason::UnsupportedPlayer
    } else {
        future_reason(row)
    }
}

fn crichd_players(game_id: &str, row: &Observation, body: &str) -> Vec<ResolvedPlayer> {
    let doc = HtmlDoc::parse(body);
    if !crichd_identity(row, &doc) {
        return vec![];
    }
    let mut players = Vec::new();
    let mut keys = HashMap::new();
    for anchor in doc.select("a[href]") {
        let url = attr(anchor, "href").unwrap_or("");
        if text(anchor).trim() != "Watch" || !valid_event_page_pair(&row.url, url) {
            continue;
        }
        let key =
            serde_json::to_string(&(game_id, "crichd", &row.url, url)).expect("string identity");
        let player = ResolvedPlayer {
            id: player_id("event-page", &key),
            label: format!("CricHD · Link {}", players.len() + 1),
            locator: CandidateLocator::EventPage {
                game_id: game_id.into(),
                event_url: row.url.clone(),
                server_url: url.into(),
            },
        };
        if let Some(index) = keys.get(url) {
            players[*index] = player;
        } else {
            keys.insert(url.to_string(), players.len());
            players.push(player);
        }
    }
    players
}

pub(crate) fn slug(value: &str) -> String {
    let lower = value.to_lowercase();
    let separated = cached_regex!(r"[^a-z0-9]+")
        .unwrap()
        .replace_all(&lower, "-");
    separated.trim_matches('-').to_string()
}

fn buffstream_players(game_id: &str, row: &Observation, body: &str) -> Vec<ResolvedPlayer> {
    let league = match row.league {
        Some(League::Nfl) => "NFL",
        Some(League::Ncaaf) => "CFB",
        Some(League::Nba) => "NBA",
        Some(League::Nhl) => "NHL",
        Some(League::Mlb) => "MLB",
        Some(League::Ufc) => "UFC",
        Some(League::Boxing) => "Boxing",
        Some(League::Wwe) => "WWE",
        Some(League::Tna) => "TNA",
        Some(League::Aew) => "AEW",
        Some(League::Wrestling) => "Wrestling",
        Some(League::F1) => "F1",
        Some(League::Motogp) => "MotoGP",
        Some(League::Motorsport) => "Motorsport",
        _ => return vec![],
    };
    let Ok(event_url) = Url::parse(&row.url) else {
        return vec![];
    };
    let Some(host) = event_url
        .host_str()
        .filter(|host| matches!(*host, "ms.buffstream.io" | "streameasthd.app"))
    else {
        return vec![];
    };
    let doc = HtmlDoc::parse(body);
    let canonical = first_attr(&doc, "link[rel=canonical]", "href");
    if canonical.as_deref() != Some(&row.url)
        && canonical.as_deref() != Some(&row.url.replacen("https:", "http:", 1))
    {
        return vec![];
    }
    if matches!(
        row.league,
        Some(
            League::Ufc
                | League::Boxing
                | League::Wwe
                | League::Tna
                | League::Aew
                | League::Wrestling
                | League::F1
                | League::Motogp
                | League::Motorsport
        )
    ) {
        let mut players = Vec::new();
        let mut seen = HashSet::new();
        for frame in doc.select("iframe[src]") {
            let Some(server) = attr(frame, "src") else {
                continue;
            };
            if row.league == Some(League::Boxing) {
                let Ok(url) = Url::parse(server) else {
                    continue;
                };
                let Some(found) =
                    cached_regex!(r"^/boxing/([a-z0-9]+(?:-[a-z0-9]+)*)-stream-[12]$")
                        .unwrap()
                        .captures(url.path())
                else {
                    continue;
                };
                if found[1].replace('-', "") != slug(&row.title).replace('-', "") {
                    continue;
                }
            }
            if let Some(player) = event_page(
                game_id,
                &row.url,
                server,
                format!(
                    "{} {league} · Server {}",
                    if host == "streameasthd.app" {
                        "StreamEast HD"
                    } else {
                        "Buffstream"
                    },
                    players.len() + 1
                ),
            ) && seen.insert(server)
            {
                players.push(player);
            }
        }
        return players;
    }
    let Some(teams) = row.teams.as_ref() else {
        return vec![];
    };
    if !row.url.starts_with(&format!(
        "https://{host}/{}-streams/",
        league.to_lowercase()
    )) {
        return vec![];
    }
    let college = row.league == Some(League::Ncaaf);
    let names = teams.each_ref().map(|name| slug(name));
    let same = |slug: &str, index: usize| same_buffstream_team(slug, &names[index], college);
    let mut players = Vec::new();
    let mut keys = HashMap::new();
    let number =
        cached_regex!(r"/(?:american-football|basketball|ice-hockey|baseball)/(.+)-stream-([12])$")
            .unwrap();
    for frame in doc.select("iframe[src]") {
        let server = attr(frame, "src").unwrap_or("");
        if !valid_event_page_pair(&row.url, server) {
            continue;
        }
        let Ok(url) = Url::parse(server) else {
            continue;
        };
        let Some(found) = number.captures(url.path()) else {
            continue;
        };
        let Some((left, right)) = found[1].split_once("-vs-") else {
            continue;
        };
        if !(same(left, 0) && same(right, 1) || same(left, 1) && same(right, 0)) {
            continue;
        }
        if let Some(player) = event_page(
            game_id,
            &row.url,
            server,
            format!(
                "{} {league} · Server {}",
                if host == "streameasthd.app" {
                    "StreamEast HD"
                } else {
                    "Buffstream"
                },
                &found[2]
            ),
        ) {
            if let Some(index) = keys.get(server) {
                players[*index] = player;
            } else {
                keys.insert(server.to_string(), players.len());
                players.push(player);
            }
        }
    }
    players
}

fn livetv_event_id(value: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    if value != url.as_str()
        || url.scheme() != "https"
        || url.host_str() != Some("livetv.sx")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path = cached_regex!(r"^/enx/eventinfo/([1-9]\d{0,19})_[a-z0-9_]*/$").unwrap();
    Some(path.captures(url.path())?.get(1)?.as_str().to_string())
}

fn title_teams(value: &str) -> Option<[String; 2]> {
    let delimiter = cached_regex!(r"\s*[-–—]\s*").unwrap();
    let names = delimiter.split(value).map(normalized).collect::<Vec<_>>();
    (names.len() == 2 && names.iter().all(|name| !name.is_empty()))
        .then(|| [names[0].clone(), names[1].clone()])
}

#[derive(Deserialize)]
struct LiveTeam {
    name: String,
}

#[derive(Deserialize)]
struct LiveEvent {
    #[serde(rename = "@type")]
    event_type: String,
    url: String,
    name: String,
    #[serde(rename = "startDate")]
    start_date: String,
    #[serde(rename = "broadcastOfEvent")]
    nested: LiveSport,
}

#[derive(Deserialize)]
struct LiveSport {
    #[serde(rename = "@type")]
    event_type: String,
    name: String,
    competitor: [LiveTeam; 2],
}

fn livetv_detail(row: &Observation, body: &str) -> Option<(i64, String)> {
    let event_id = livetv_event_id(&row.url)?;
    let teams = row.teams.as_ref()?;
    let doc = HtmlDoc::parse(body);
    let canonical_value = first_attr(&doc, "link[rel=canonical]", "href")?;
    let og_value = first_attr(&doc, "meta[property='og:url']", "content")?;
    let base = Url::parse(&row.url).ok()?;
    let mut canonical = base.join(&canonical_value).ok()?;
    let og = base.join(&og_value).ok()?;
    if canonical.host_str() == Some("livetv907.me") {
        if canonical.path() != og.path() {
            return None;
        }
        canonical.set_host(Some("livetv.sx")).ok()?;
    }
    if livetv_event_id(canonical.as_str()).as_deref() != Some(event_id.as_str()) || og != canonical
    {
        return None;
    }
    let mut matches = Vec::new();
    for script in doc.select("script[type='application/ld+json']") {
        let Ok(event) = serde_json::from_str::<LiveEvent>(&text(script)) else {
            continue;
        };
        if event.event_type != "BroadcastEvent"
            || event.nested.event_type != "SportsEvent"
            || event.url.is_empty()
            || event.name.is_empty()
            || event.nested.name.is_empty()
            || event
                .nested
                .competitor
                .iter()
                .any(|team| team.name.is_empty())
            || !pattern!(
                r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$",
                &event.start_date,
            )
        {
            continue;
        }
        let (Some(named), Some(nested)) =
            (title_teams(&event.name), title_teams(&event.nested.name))
        else {
            continue;
        };
        let competitor = [
            &event.nested.competitor[0].name,
            &event.nested.competitor[1].name,
        ]
        .map(|name| name.to_string());
        let Ok(event_url) = base.join(&event.url) else {
            continue;
        };
        if event_url != canonical
            || identity(&named) != identity(teams)
            || identity(&nested) != identity(teams)
            || identity(&competitor) != identity(teams)
        {
            continue;
        }
        if let Ok(date) = chrono::DateTime::parse_from_rfc3339(&event.start_date) {
            matches.push((date.timestamp_millis(), event.start_date));
        }
    }
    if matches.len() == 1 {
        matches.pop()
    } else {
        None
    }
}

fn enrich_livetv(row: &Observation, body: &str) -> Observation {
    let Some((kickoff, raw_time)) = livetv_detail(row, body) else {
        return row.clone();
    };
    let mut enriched = row.clone();
    enriched.kickoff = Some(kickoff);
    enriched.raw_time = raw_time;
    enriched
}

fn livetv_players(game_id: &str, row: &Observation, body: &str) -> Vec<ResolvedPlayer> {
    livetv_players_from(game_id, row, body, body)
}

fn livetv_players_from(
    game_id: &str,
    row: &Observation,
    body: &str,
    feed: &str,
) -> Vec<ResolvedPlayer> {
    let Some((kickoff, _)) = livetv_detail(row, body) else {
        return vec![];
    };
    if row.kickoff != Some(kickoff) {
        return vec![];
    }
    let doc = HtmlDoc::parse(feed);
    let Ok(base) = Url::parse(&row.url) else {
        return vec![];
    };
    let Some(event_id) = livetv_event_id(&row.url) else {
        return vec![];
    };
    let mut players = Vec::new();
    let mut seen = HashSet::new();
    for anchor in doc.select("a[href]") {
        let Some(url) = attr(anchor, "href").and_then(|href| base.join(href).ok()) else {
            continue;
        };
        if !valid_event_page_pair(&row.url, url.as_str()) || !seen.insert(url.to_string()) {
            continue;
        }
        let Some(id) = url
            .query_pairs()
            .find(|(name, _)| name == "c")
            .map(|(_, value)| value.to_string())
            .filter(|value| !value.is_empty())
        else {
            continue;
        };
        players.push(ResolvedPlayer {
            id: format!("livetv:{event_id}:{id}"),
            label: format!("LiveTV · Server {}", players.len() + 1),
            locator: CandidateLocator::EventPage {
                game_id: game_id.into(),
                event_url: row.url.clone(),
                server_url: url.to_string(),
            },
        });
    }
    players
}

fn nfl_team_url(value: &str, base: &str) -> Option<String> {
    let base = Url::parse(base).ok()?;
    let url = base.join(value).ok()?;
    (url.scheme() == "https"
        && url.host_str() == Some("nflstreams.org")
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && pattern!(r"^/teams/[a-z0-9]+(?:-[a-z0-9]+)*-live/$", url.path()))
    .then(|| url.to_string())
}

fn nfl_published_time(raw: &str, dates: &[String]) -> Option<i64> {
    if !pattern!(r"^\d{13}$", raw) || dates.is_empty() {
        return None;
    }
    let kickoff: i64 = raw.parse().ok()?;
    if !(1_577_836_800_000..=4_102_444_800_000).contains(&kickoff) {
        return None;
    }
    if dates.iter().any(|date| {
        !pattern!(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", date)
            || chrono::DateTime::parse_from_rfc3339(date)
                .ok()
                .map(|value| value.timestamp_millis())
                != Some(kickoff)
    }) {
        return None;
    }
    Some(kickoff)
}

fn nfl_active_detail(row: &Observation, body: &str) -> bool {
    let (Some(teams), Some(kickoff)) = (&row.teams, row.kickoff) else {
        return false;
    };
    if nfl_team_url(&row.url, &row.url).is_none() {
        return false;
    }
    let doc = HtmlDoc::parse(body);
    if first_attr(&doc, "link[rel=canonical]", "href").as_deref() != Some(&row.url)
        || first_attr(&doc, "meta[property='og:url']", "content").as_deref() != Some(&row.url)
    {
        return false;
    }
    let active = doc.select(".home__team-fixture-matche.fixture-active");
    if active.len() != 1 {
        return false;
    }
    let node = active[0];
    if attr(node, "href")
        .and_then(|href| nfl_team_url(href, &row.url))
        .as_deref()
        != Some(&row.url)
        || attr(node, "data-away-slug") != Some(slug(&teams[0]).as_str())
        || attr(node, "data-home-slug") != Some(slug(&teams[1]).as_str())
        || !attr(node, "data-espn-id").is_some_and(|id| pattern!(r"^\d{5,12}$", id))
    {
        return false;
    }
    let dates = select(node, "[datetime],[data-datetime]")
        .into_iter()
        .map(|node| {
            attr(node, "datetime")
                .or_else(|| attr(node, "data-datetime"))
                .unwrap_or("")
                .to_string()
        })
        .collect::<Vec<_>>();
    nfl_published_time(attr(node, "data-kickoff-ts").unwrap_or(""), &dates) == Some(kickoff)
}

fn nflstreams_players(game_id: &str, row: &Observation, body: &str) -> Vec<ResolvedPlayer> {
    if !nfl_active_detail(row, body) {
        return vec![];
    }
    let doc = HtmlDoc::parse(body);
    let tab = cached_regex!(r"^player([1-6])$").unwrap();
    let mut players: Vec<ResolvedPlayer> = Vec::new();
    let mut numbers: HashMap<u8, usize> = HashMap::new();
    for anchor in doc.select(".theatre1 a[data-tab]") {
        let Some(number) = attr(anchor, "data-tab")
            .and_then(|value| tab.captures(value))
            .and_then(|match_| match_[1].parse::<u8>().ok())
        else {
            continue;
        };
        if normalized(&text(anchor)) != format!("Link {number}") {
            return vec![];
        }
        let scripts = doc.select(&format!("#tab-{number} script[type='text/template']"));
        if scripts.len() != 1 {
            return vec![];
        }
        let fragment = HtmlDoc::parse(&text(scripts[0]));
        let frames = fragment.select("iframe[src]");
        if frames.len() != 1 {
            return vec![];
        }
        let server = attr(frames[0], "src").unwrap_or("");
        let Some(player) = event_page(
            game_id,
            &row.url,
            server,
            format!("NFLStreams · Link {number}"),
        ) else {
            return vec![];
        };
        if let Some(index) = numbers.get(&number) {
            if players[*index].locator != player.locator {
                return vec![];
            }
            players[*index] = player;
        } else {
            numbers.insert(number, players.len());
            players.push(player);
        }
    }
    players
}

#[derive(Deserialize)]
struct ChannelTeam {
    name: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
#[allow(dead_code)]
enum Price {
    Text(String),
    Number(f64),
}

#[derive(Deserialize)]
struct ChannelOffer {
    price: Price,
}

#[derive(Deserialize)]
struct ChannelEvent {
    #[serde(rename = "@type")]
    event_type: String,
    url: String,
    name: String,
    #[serde(rename = "startDate")]
    start_date: String,
    offers: ChannelOffer,
    sport: Option<String>,
    #[serde(rename = "homeTeam")]
    home_team: Option<ChannelTeam>,
    #[serde(rename = "awayTeam")]
    away_team: Option<ChannelTeam>,
    performer: Option<Vec<ChannelTeam>>,
}

fn valid_channel_event(event: &ChannelEvent) -> bool {
    let _ = &event.offers.price;
    event.event_type == "SportsEvent"
        && Url::parse(&event.url).is_ok()
        && match (&event.home_team, &event.away_team, &event.performer) {
            (Some(_), Some(_), _) => true,
            (None, None, Some(performer)) => performer.len() == 1,
            _ => false,
        }
}

fn nhlbite_time_matches(doc: &HtmlDoc, row: &Observation) -> bool {
    if let Some(raw) = first_attr(doc, ".ev-count[data-ts]", "data-ts") {
        return parse_kickoff(&raw) == row.kickoff;
    }
    // Once live, the countdown gives way to the event's JSON-LD start time.
    let Some([away, home]) = row.teams.as_ref() else {
        return false;
    };
    if doc.select(".ev-count.is-live").is_empty() {
        return false;
    }
    let mut found = false;
    for script in doc.select("script[type='application/ld+json']") {
        let Ok(graph) = serde_json::from_str::<serde_json::Value>(&text(script)) else {
            continue;
        };
        let Some(nodes) = graph["@graph"].as_array() else {
            continue;
        };
        for event in nodes.iter().filter(|node| node["@type"] == "SportsEvent") {
            if found
                || event["url"] != row.url
                || event["@id"] != format!("{}#event", row.url)
                || event["sport"] != "Ice Hockey"
                || event["name"] != row.title
                || event["homeTeam"]["name"] != *home
                || event["awayTeam"]["name"] != *away
                || event["startDate"]
                    .as_str()
                    .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
                    .map(|start| start.timestamp_millis())
                    != row.kickoff
            {
                return false;
            }
            found = true;
        }
    }
    found
}

fn channel_players(game_id: &str, row: &Observation, body: &str) -> Vec<ResolvedPlayer> {
    if row.source_id == "methstreams-nhl"
        && let Some(path) = crate::event_policy::nhlbite_slug(&row.url)
    {
        let doc = HtmlDoc::parse(body);
        let Some(kickoff) = row
            .kickoff
            .and_then(chrono::DateTime::from_timestamp_millis)
        else {
            return vec![];
        };
        let expected = format!("https://ftrnd.st/event/m-{path}-{}", kickoff.format("%m%d"));
        if row.league != Some(League::Nhl)
            || slug(&row.title) != path
            || catalog_teams(&row.title) != row.teams
            || first_attr(&doc, "link[rel=canonical]", "href").as_deref() != Some(&row.url)
            || !nhlbite_time_matches(&doc, row)
            || !doc
                .select("h1.ev-title")
                .iter()
                .any(|node| clean_text(*node) == format!("{} live stream", row.title))
            || !doc
                .select("a.ev-watch[href]")
                .iter()
                .any(|node| attr(*node, "href") == Some(&expected))
        {
            return vec![];
        }
        let mut feeds = Vec::new();
        let mut seen = HashSet::new();
        for link in doc.select("section.mbf a.mbf-r[href]") {
            let Some(url) = attr(link, "href") else {
                continue;
            };
            let Some(number) = url
                .strip_prefix(&expected)
                .and_then(|tail| tail.strip_prefix("/main/"))
            else {
                continue;
            };
            if seen.insert(url)
                && let Some(feed) =
                    event_page(game_id, &row.url, url, format!("NHLBite · Main {number}"))
            {
                feeds.push(feed);
            }
        }
        if feeds.is_empty() {
            feeds.extend(event_page(game_id, &row.url, &expected, "NHLBite".into()));
        }
        return feeds;
    }
    let host = match row.source_id.as_str() {
        "buffstreams"
            if row.url.starts_with("https://methstreams1.st/")
                && matches!(row.league, Some(League::Nba | League::Wnba)) =>
        {
            "methstreams1.st"
        }
        "buffstreams-f1" if row.url.starts_with("https://buffstreams.ch/") => "buffstreams.ch",
        "buffstreams" | "buffstreams-f1" => "buffstreams.tips",
        source if source.starts_with("mlbbite-") => "methstreams.st",
        "methstreams-vg-f1" if row.url.starts_with("https://methstreams.vg/") => "methstreams.vg",
        source if source.starts_with("methstreams") => "methstreams.st",
        _ => "crackstreams.st",
    };
    let Ok(event_url) = Url::parse(&row.url) else {
        return vec![];
    };
    if event_url.host_str() != Some(host)
        || row.kickoff.is_none()
        || row.teams.is_none()
            && !matches!(
                row.league,
                Some(
                    League::F1
                        | League::NascarCup
                        | League::NascarTruck
                        | League::Motogp
                        | League::Motorsport
                )
            )
            && row.source_id != "buffstreams"
    {
        return vec![];
    }
    let doc = HtmlDoc::parse(body);
    if first_attr(&doc, "link[rel=canonical]", "href").as_deref() != Some(row.url.as_str())
        || first_attr(&doc, "meta[property='og:url']", "content").as_deref()
            != Some(row.url.as_str())
    {
        return vec![];
    }
    let events = doc
        .select("script[type='application/ld+json']")
        .into_iter()
        .filter_map(|script| serde_json::from_str::<ChannelEvent>(&text(script)).ok())
        .filter(valid_channel_event)
        .collect::<Vec<_>>();
    let event = events.into_iter().find(|event| {
        if event.url != row.url
            || chrono::DateTime::parse_from_rfc3339(&event.start_date)
                .ok()
                .map(|date| date.timestamp_millis())
                != row.kickoff
        {
            return false;
        }
        match &row.teams {
            None => {
                event.name == row.title
                    && event.home_team.is_none()
                    && event.away_team.is_none()
                    && event.performer.as_ref().is_some_and(|performer| {
                        performer.len() == 1 && performer[0].name == event.name
                    })
                    && event.sport.as_deref()
                        == Some(match row.league {
                            Some(League::F1) => "Formula 1",
                            Some(League::Motogp) => "MotoGP",
                            Some(
                                League::Wwe
                                | League::Aew
                                | League::Tna
                                | League::Wrestling
                                | League::Ufc,
                            ) => "MMA",
                            Some(League::Boxing) => "Boxing",
                            Some(League::NascarCup) => "NASCAR Cup Series",
                            Some(League::NascarTruck) => "NASCAR Truck Series",
                            _ => "Motorsport",
                        })
            }
            Some(teams) => {
                let name = if row.league == Some(League::Mlb) {
                    cached_regex!(r"(?i)\s*\((?:ALDS|NLDS|ALCS|NLCS|World Series) Game \d+\)\s*$")
                        .unwrap()
                        .replace(&event.name, "")
                        .to_string()
                } else {
                    event.name.clone()
                };
                let Some(named) = catalog_teams(&name) else {
                    return false;
                };
                if identity(&named) != identity(teams) {
                    return false;
                }
                match (&event.home_team, &event.away_team, &event.performer) {
                    (Some(home), Some(away), _) => {
                        identity(&[home.name.clone(), away.name.clone()]) == identity(teams)
                    }
                    (_, _, Some(performer)) => performer
                        .first()
                        .is_some_and(|team| team.name == event.name),
                    _ => false,
                }
            }
        }
    });
    let Some(event) = event else {
        return vec![];
    };
    let mut players = Vec::new();
    let mut keys = HashMap::new();
    let (link_selector, label_selector) = if host == "buffstreams.tips" {
        ("a.fl-row[href]:not([aria-disabled=true])", ".fl-nm")
    } else {
        ("a.sl-row[href]", ".sl-nm")
    };
    for link in doc.select(link_selector) {
        let label = select(link, label_selector)
            .first()
            .map(|node| text(*node).trim().to_string())
            .unwrap_or_default();
        if label.is_empty()
            || !attr(link, "aria-label").is_some_and(|value| {
                value.starts_with(&format!("Watch {} on {label} ", event.name))
                    || host == "methstreams1.st"
                        && value == format!("Open {label} for {} in a new tab", event.name)
                    || value
                        == format!(
                            "Watch {} on {label}, opens the player in a new tab",
                            event.name
                        )
            })
        {
            continue;
        }
        let url = attr(link, "href").unwrap_or("");
        if url.starts_with("https://foxiy.st/event/")
            && let Some(relay) =
                cached_regex!(r"-nascar-cup-series-[0-9]{10}/hotel/([1-9][0-9]{0,2})$")
                    .unwrap()
                    .captures(url)
            && (row.league != Some(League::NascarCup)
                || row.teams.is_some()
                || !row.kickoff.is_some_and(|kickoff| {
                    kickoff % 1000 == 0
                        && url
                            == format!(
                                "https://foxiy.st{}-nascar-cup-series-{}/hotel/{}",
                                event_url.path(),
                                kickoff / 1000,
                                &relay[1]
                            )
                }))
        {
            continue;
        }
        let name = match row.source_id.as_str() {
            "buffstreams" | "buffstreams-f1" => "Buffstreams",
            source if source.starts_with("mlbbite-") => "MLBBite",
            "methstreams-vg-f1" => "Methstreams VG",
            source if source.starts_with("methstreams") => "Methstreams",
            _ => "Crackstreams",
        };
        if let Some(player) = event_page(game_id, &row.url, url, format!("{name} · {label}")) {
            if let Some(index) = keys.get(url) {
                players[*index] = player;
            } else {
                keys.insert(url.to_string(), players.len());
                players.push(player);
            }
        }
    }
    players
}

fn vipbox_page_teams(row: &Observation, doc: &HtmlDoc) -> Option<[String; 2]> {
    let title = doc
        .select("h1")
        .first()
        .map(|node| clean_text(*node))
        .unwrap_or_default();
    let matcher = if row.source_id.starts_with("vipbox-") {
        cached_regex!(r"(?i)^(.*?) (?:Streaming Online|live stream programme)$").unwrap()
    } else if row.source_id.starts_with("vipboxtv-") {
        cached_regex!(r"(?i)^(?:Watch (.*?) Online|Live Stream: (.*?))$").unwrap()
    } else if row.source_id.starts_with("strikeout-") {
        cached_regex!(r"(?i)^(?:Live (.*?) Streams Online|(.*?) live stream programme)$").unwrap()
    } else {
        cached_regex!(r"(?i)^MLB Live: (.*?) Online$").unwrap()
    };
    let captures = matcher.captures(&title)?;
    let matched = captures.get(1).or_else(|| captures.get(2))?.as_str();
    let matchup = if matches!(row.source_id.as_str(), "vipbox-nfl" | "strikeout-nfl") {
        matched
            .strip_prefix("MNF with Peyton and Eli-")
            .unwrap_or(matched)
    } else {
        matched
    };
    let divider = cached_regex!(r"(?i)\s+vs\.?\s+").unwrap();
    let names = divider.split(matchup).map(str::trim).collect::<Vec<_>>();
    (names.len() == 2 && names.iter().all(|name| !name.is_empty()))
        .then(|| [names[0].to_string(), names[1].to_string()])
}

fn vipbox_page_identity(row: &Observation, doc: &HtmlDoc) -> bool {
    if row.league == Some(League::Wwe)
        && matches!(row.source_id.as_str(), "vipbox-wwe" | "strikeout-wwe")
    {
        let title = doc
            .select("h1")
            .first()
            .map(|node| clean_text(*node))
            .unwrap_or_default();
        let label = title
            .strip_suffix(" live stream programme")
            .or_else(|| title.strip_suffix(" Streaming Online"))
            .or_else(|| {
                title
                    .strip_prefix("Live ")
                    .and_then(|title| title.strip_suffix(" Streams Online"))
            })
            .unwrap_or(&title);
        return row.teams.is_none()
            && crate::wrestling_posts::show(label).is_some_and(|name| name == row.title);
    }
    vipbox_page_teams(row, doc)
        .as_ref()
        .zip(row.teams.as_ref())
        .is_some_and(|(actual, expected)| identity(actual) == identity(expected))
}

fn vipbox_players(
    game_id: &str,
    row: &Observation,
    body: &str,
    registry: &SourceRegistry,
) -> Vec<ResolvedPlayer> {
    let generic = gooz_players(body);
    let doc = HtmlDoc::parse(body);
    let config = vipbox_config(body);
    let kickoff = vipbox_kickoff(&config).map(|(_, at)| at);
    if first_attr(&doc, "meta[property='og:url']", "content").as_deref() != Some(row.url.as_str())
        || !pattern!(r#""loaded_page"\s*:\s*"stream""#, &config)
        || kickoff != row.kickoff
        || !vipbox_page_identity(row, &doc)
    {
        return if row.source_id == "mlbbox-mlb" {
            vec![]
        } else {
            generic
        };
    }
    let mut pages = Vec::new();
    let mut keys = HashMap::new();
    if row.source_id == "mlbbox-mlb" {
        let embed = cached_regex!(
            r#"(?i)<iframe\b[^>]*\bsrc=['"](https://embedsports\.me/baseball/[a-z0-9-]+)['"][^>]*>"#
        )
        .unwrap();
        for textarea in doc.select("textarea") {
            let content = text(textarea);
            let Some(url) = embed.captures(&content).and_then(|match_| match_.get(1)) else {
                continue;
            };
            if let Some(player) = event_page(game_id, &row.url, url.as_str(), "MLBBox".into()) {
                if let Some(index) = keys.get(url.as_str()) {
                    pages[*index] = player;
                } else {
                    keys.insert(url.as_str().to_string(), pages.len());
                    pages.push(player);
                }
            }
        }
    }
    let Ok(base) = Url::parse(&row.url) else {
        return generic;
    };
    let name = registry
        .get(&row.source_id)
        .and_then(|source| source.name.clone())
        .unwrap_or_else(|| row.source_id.replace('-', " "));
    for node in doc.select("[data-uri],button[data-openuri]") {
        let label = clean_text(node);
        let path = attr(node, "data-uri").or_else(|| attr(node, "data-openuri"));
        let Some(url) = path.and_then(|value| base.join(value).ok()) else {
            continue;
        };
        if let Some(player) =
            event_page(game_id, &row.url, url.as_str(), format!("{name} · {label}"))
        {
            if let Some(index) = keys.get(url.as_str()) {
                pages[*index] = player;
            } else {
                keys.insert(url.to_string(), pages.len());
                pages.push(player);
            }
        }
    }
    pages.extend(generic);
    pages
}

fn api_players(game_id: &str, row: &Observation, body: &str) -> Vec<ResolvedPlayer> {
    let Ok(detail) = serde_json::from_str::<crate::source_api::ApiDetail>(body) else {
        return Vec::new();
    };
    let publication = match detail {
        crate::source_api::ApiDetail::LiveTv { html, feed } if row.source_id == "livetv" => {
            return livetv_players_from(game_id, row, &html, &feed);
        }
        crate::source_api::ApiDetail::Nfl { publication } if row.source_id == "nflstreams" => {
            let Some(crate::types::ProviderEventRef::Espn {
                league: League::Nfl,
                id,
            }) = &publication.observation.event_ref
            else {
                return Vec::new();
            };
            if game_id != id && game_id != format!("nfl-{id}") {
                return Vec::new();
            }
            publication
        }
        crate::source_api::ApiDetail::Schedule { publications, html } if vipbox_source(row) => {
            let Some(publication) = publications.into_iter().find(|publication| {
                crate::source_api::same_publication(&publication.observation, row)
                    && (row.league != Some(League::Wwe)
                        || publication.observation.title == row.title)
            }) else {
                return Vec::new();
            };
            let doc = HtmlDoc::parse(&html);
            let config = vipbox_config(&html);
            if first_attr(&doc, "meta[property='og:url']", "content").as_deref()
                != Some(row.url.as_str())
                || !pattern!(r#""loaded_page"\s*:\s*"stream""#, &config)
                || vipbox_kickoff(&config).map(|(_, at)| at) != row.kickoff
                || !vipbox_page_identity(row, &doc)
            {
                return Vec::new();
            }
            publication
        }
        _ => return Vec::new(),
    };
    if !crate::source_api::same_publication(&publication.observation, row) {
        return Vec::new();
    }
    let mut players = Vec::new();
    let mut seen = HashSet::new();
    for (index, url) in publication.players.iter().enumerate() {
        let name = if row.source_id == "nflstreams" {
            "NFLStreams"
        } else if row.source_id == "mlbbox-mlb" {
            "MLBBox"
        } else if row.source_id.starts_with("strikeout-") {
            "Strikeout"
        } else {
            "VIPBox"
        };
        let Some(player) = event_page(
            game_id,
            &row.url,
            url,
            format!("{name} · Link {}", index + 1),
        ) else {
            return Vec::new();
        };
        if seen.insert(url) {
            players.push(player);
        }
    }
    players
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_empty_upcoming_game_is_waiting_for_links() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let source = registry.get("sportsurgei").unwrap();
        let start = parse_kickoff("2026-12-18T19:30:00Z").unwrap();
        let row = crate::published::observation(
            source,
            "https://sportsurgez.st/Alabama-Crimson-Tide-vs-Cincinnati-Bearcats/82720".into(),
            "Alabama Crimson Tide vs Cincinnati Bearcats".into(),
            "cfb",
            Some(start),
            start - 10_000,
        )
        .unwrap();
        let page = r#"<div class="match-hero-card"><div class="hero-league-info">NCAA<small>2026-12-18</small></div>
            <div class="hero-team"><h5>Alabama Crimson Tide</h5></div><div id="timer">19:30</div>
            <div class="hero-team"><h5>Cincinnati Bearcats</h5></div></div>
            <div class="streams-container"><div class="streams-title">Live Streams</div></div>"#;
        assert_eq!(
            missing_html_reason(&row, page),
            Some(MissingPlayerReason::NotYetPublished)
        );
        assert_eq!(
            missing_html_reason(&row, &page.replace("Bearcats", "Huskies")),
            Some(MissingPlayerReason::ConflictingGame)
        );
        let unknown = format!(
            r#"{page}<input type="hidden" id="linkk1" value="https://example.org/player">"#
        );
        assert_eq!(
            missing_html_reason(&row, &unknown),
            Some(MissingPlayerReason::UnsupportedPlayer)
        );
    }

    #[test]
    fn linked_cards_bind_the_hero_kickoff_and_ignore_other_game_days() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let source = registry.get("sportsurgei").unwrap();
        let at = parse_kickoff("2026-12-18T16:00:00Z").unwrap();
        let row = crate::published::observation(
            source,
            "https://sportsurgez.st/Florida-Atlantic-Owls-vs-UConn-Huskies/82719".into(),
            "Florida Atlantic Owls vs UConn Huskies".into(),
            "cfb",
            None,
            at,
        )
        .unwrap();
        let body = r#"<div class="match-hero-card">
            <div class="hero-league-info">NCAA<small>2026-12-18</small></div>
            <div class="hero-team"><h5>Florida Atlantic Owls</h5></div><div id="timer">16:00</div>
            <div class="hero-team"><h5>UConn Huskies</h5></div></div>
            <input type="hidden" id="linkk1" value="https://ftrend.st/event/m-uconn-huskies-vs-florida-atlantic-owls-1218t">
            <input type="hidden" id="linkk2" value="https://ftrend.st/event/m-uconn-huskies-vs-florida-atlantic-owls-1219t">"#;
        let timed = enrich_html_observation(&row, body).unwrap();
        assert_eq!(timed.kickoff, Some(at));
        let players =
            |page: &str| crate::published::players("ncaaf-401874405", &timed, page, "Sportsurgei");
        assert_eq!(players(body).len(), 1);
        for wrong in [
            body.replace("Huskies", "Bruins"),
            body.replace("12-18", "12-17"),
        ] {
            assert!(players(&wrong).is_empty());
        }
    }

    #[test]
    fn html_details_match_the_frozen_collector() {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/collector-parity.json"
        ))
        .unwrap();
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        for case in [
            "sportsurge",
            "buffstream",
            "livetv",
            "vipbox",
            "nflstreams",
            "event",
            "motorsports",
            "crichd",
        ] {
            let input = golden["inputs"]["cases"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == case)
                .unwrap();
            let expected = &golden["expected"]["listings"][case];
            let enriched: Observation =
                serde_json::from_value(expected["enriched"].clone()).unwrap();
            let parsed: crate::types::ListingResult =
                serde_json::from_value(expected["parsed"].clone()).unwrap();
            let original = parsed
                .observations
                .iter()
                .find(|row| row.id == enriched.id)
                .unwrap();
            let body = input["detail"].as_str().unwrap();
            let game_id = input["gameId"].as_str().unwrap_or("ncaaf-1");
            assert_eq!(
                enrich_html_observation(original, body),
                Some(enriched.clone()),
                "{case} enriched"
            );
            let compatible = compatible_html_players(game_id, &enriched, body, &registry).unwrap();
            assert_eq!(
                serde_json::to_value(compatible).unwrap(),
                expected["compatible"],
                "{case} compatible"
            );
            assert_eq!(
                serde_json::to_value(missing_html_reason(&enriched, body).unwrap()).unwrap(),
                expected["missing"],
                "{case} missing"
            );
            if let Some(resolved) = resolved_html_players(game_id, &enriched, body) {
                assert_eq!(
                    serde_json::to_value(resolved).unwrap(),
                    expected["resolved"],
                    "{case} resolved"
                );
            }
        }
    }

    #[test]
    fn programme_pages_require_the_listed_matchup_and_kickoff() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        for (source, event, player) in [
            (
                "strikeout-nhl",
                "https://strikeout.im/nhl/stream-new-jersey-devils-vs-boston-bruins-live",
                "/nhl/1/new-jersey-devils-vs-boston-bruins-stream",
            ),
            (
                "vipbox-nhl",
                "https://vipbox.ga/onair/nhl/new-jersey-devils-vs-boston-bruins",
                "/live/nhl/new-jersey-devils-vs-boston-bruins-1",
            ),
        ] {
            let row: Observation = serde_json::from_value(serde_json::json!({
                "id": "devils-bruins", "sourceId": source, "url": event, "league": "nhl",
                "title": "New Jersey Devils vs. Boston Bruins", "teams": ["New Jersey Devils", "Boston Bruins"],
                "kickoff": 1797699600000i64, "rawTime": "1797699600", "observedAt": 1797594600000i64,
                "parserVersion": 2
            })).unwrap();
            let body = format!(
                r#"<meta property="og:url" content="{event}">
                <script>const siteConfig = {{"loaded_page":"stream","event_start_ts":1797699600}}</script>
                <h1><svg></svg>New Jersey Devils vs. Boston Bruins live stream programme</h1>
                <button data-uri="{player}">Stream 1</button>"#
            );
            let parse = |html: &str| vipbox_players("nhl-401892961", &row, html, &registry);
            assert_eq!(parse(&body).len(), 1, "{source}");
            assert!(parse(&body.replace("Boston Bruins", "Ottawa Senators")).is_empty());
            assert!(parse(&body.replace("1797699600", "1797613200")).is_empty());
        }
    }

    #[test]
    fn published_buffstream_and_channel_links_keep_game_identity() {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/collector-parity.json"
        ))
        .unwrap();
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let buff: Observation = serde_json::from_value(
            golden["expected"]["listings"]["buffstream"]["enriched"].clone(),
        )
        .unwrap();
        let server = "https://embedsports.me/american-football/montana-state-vs-idaho-stream-1";
        let body = format!(
            "<link rel='canonical' href='{}'><iframe src='{server}'></iframe><iframe src='{server}'></iframe>",
            buff.url
        );
        let players = compatible_html_players("ncaaf-1", &buff, &body, &registry).unwrap();
        assert_eq!(players.len(), 1);
        assert_eq!(players[0].label, "Buffstream CFB · Server 1");
        assert!(
            matches!(&players[0].locator, CandidateLocator::EventPage { server_url, .. } if server_url == server)
        );
        assert!(
            compatible_html_players(
                "ncaaf-1",
                &buff,
                &body.replace("montana-state-vs-idaho", "montana-state-vs-other"),
                &registry
            )
            .unwrap()
            .is_empty()
        );

        let channel: Observation =
            serde_json::from_value(golden["expected"]["listings"]["event"]["enriched"].clone())
                .unwrap();
        let stream = "https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005";
        let event = serde_json::json!({
            "@type":"SportsEvent", "url":channel.url, "name":channel.title,
            "startDate":"2026-10-05T00:20:00Z", "offers":{"price":0},
            "homeTeam":{"name":"Carolina Panthers"}, "awayTeam":{"name":"Detroit Lions"}
        });
        let body = format!(
            "<link rel='canonical' href='{}'><meta property='og:url' content='{}'><script type='application/ld+json'>{event}</script><a class='sl-row' href='{stream}' aria-label='Watch Detroit Lions vs Carolina Panthers on Server 1 free'><span class='sl-nm'>Server 1</span></a>",
            channel.url, channel.url
        );
        let players = compatible_html_players("nfl-1", &channel, &body, &registry).unwrap();
        assert_eq!(players.len(), 1);
        assert_eq!(players[0].label, "Crackstreams · Server 1");
        assert!(
            matches!(&players[0].locator, CandidateLocator::EventPage { server_url, .. } if server_url == stream)
        );
        assert!(
            compatible_html_players(
                "nfl-1",
                &channel,
                &body.replace("Carolina Panthers\"", "Other Team\""),
                &registry
            )
            .unwrap()
            .is_empty()
        );
    }
}
