pub mod gooz;
pub mod observed;
pub mod player_document;
mod progress;
pub mod public;
mod sportsurge;
mod streamfree;
pub mod topstreamer;

use crate::{
    detail_json, listing_json,
    pipeline::domain::persistable_locator,
    types::{CandidateLocator, League},
};
use napi_derive::napi;
use scraper::{Html, Selector};
use std::sync::OnceLock;
use url::Url;

fn selected_url(
    locator: &CandidateLocator,
    stage: &str,
    body: &str,
) -> Result<String, &'static str> {
    match locator {
        CandidateLocator::Wikisport { section, player_id }
            if stage == "player"
                && matches!(section.as_str(), "0nhl" | "strm")
                && cached_regex!(r"^[0-9]{1,4}$").unwrap().is_match(player_id) =>
        {
            Ok(format!("https://wikisport.info/{section}/{player_id}.php"))
        }
        CandidateLocator::Gooz { player_id }
            if stage == "player"
                && cached_regex!(r"^[0-9]{1,20}$").unwrap().is_match(player_id) =>
        {
            Ok(format!(
                "https://gooz.aapmains.net/new-stream-embed/{player_id}"
            ))
        }
        CandidateLocator::Tvapp { .. } => {
            if !persistable_locator(locator) {
                return Err("Unsupported TVApp watch page");
            }
            match stage {
                "catalog" => Ok(listing_json::TVAPP_CATALOG.to_string()),
                _ => Err("Unsupported TVApp request"),
            }
        }
        CandidateLocator::Streamcenter {
            league,
            event_id,
            link_id,
        } => {
            let (name, sport) = listing_json::streamcenter_route(league.unwrap_or(League::Ncaaf))
                .ok_or("Unsupported StreamCenter event")?;
            let id = format!("event-espn-league-{name}-{event_id}");
            if listing_json::streamcenter_event_identity(&id).is_none()
                || !detail_json::streamcenter_link_id(link_id)
            {
                return Err("Unsupported StreamCenter event");
            }
            match stage {
                "catalog" => Ok(format!("https://streamcenter.st/api/matches/{sport}")),
                "streams" => {
                    listing_json::select_streamcenter_event(body, &id)
                        .map_err(|_| "StreamCenter event changed")?;
                    Ok(format!("https://streamcenter.st/api/stream/iframe/{id}"))
                }
                "player" => detail_json::select_streamcenter_player(
                    body,
                    &format!("https://streamcenter.st/watch/{id}"),
                    link_id,
                ),
                _ => Err("Unsupported StreamCenter request"),
            }
        }
        _ => Err("Unsupported playback catalog"),
    }
}

#[napi]
pub fn playback_url(
    locator_json: String,
    stage: String,
    body: Option<String>,
) -> napi::Result<String> {
    let locator = serde_json::from_str(&locator_json)
        .map_err(|_| napi::Error::from_reason("Invalid playback locator"))?;
    selected_url(&locator, &stage, body.as_deref().unwrap_or_default())
        .map_err(napi::Error::from_reason)
}

#[napi(object)]
pub struct PublishedFrame {
    pub stream: String,
    pub url: String,
}

#[napi]
pub fn published_frame(provider: String, html: String) -> Option<PublishedFrame> {
    let route = match provider.as_str() {
        "rockyvideo" => {
            cached_regex!(r"^https://luvas\.click/rocky/clappr\.php\?stream=([a-zA-Z0-9_-]{1,64})$")
        }
        "wikisport" => {
            cached_regex!(r"^https://in-stream\.click/fslive\.php\?stream=([A-Za-z0-9_-]{1,40})$")
        }
        "streamcenter" => cached_regex!(
            r"^(?:https:)?//streame\.center/embed/hls2?\.php\?stream=([A-Za-z0-9]{1,40})$"
        ),
        "streameast" => cached_regex!(
            r"^(?:https:)?//streame\.center/stream-east/hls\.php\?stream=([A-Za-z0-9]{1,40})$"
        ),
        _ => return None,
    }
    .ok()?;
    static FRAMES: OnceLock<Selector> = OnceLock::new();
    let document = Html::parse_document(&html);
    let selector = FRAMES.get_or_init(|| Selector::parse("iframe[src]").unwrap());
    let mut selected = document.select(selector).filter_map(|frame| {
        if provider == "rockyvideo" && frame.attr("srcdoc").is_some() {
            return None;
        }
        let src = frame.attr("src")?;
        let stream = route.captures(src)?.get(1)?.as_str().to_string();
        let url = if src.starts_with("//") {
            format!("https:{src}")
        } else {
            src.to_owned()
        };
        Some(PublishedFrame { stream, url })
    });
    let frame = selected.next()?;
    selected.next().is_none().then_some(frame)
}

#[napi]
pub fn published_manifest(html: String) -> Option<String> {
    let source = cached_regex!(r#"\bconst\s+streamUrl\s*=\s*("(?:[^"\\]|\\.)*")"#)
        .ok()?
        .captures(&html)?;
    serde_json::from_str(source.get(1)?.as_str()).ok()
}

fn signed_query(url: &Url, now: i64) -> bool {
    let mut signature = false;
    let mut expiry = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "st" if !signature
                && cached_regex!(r"^[A-Za-z0-9_-]{16,512}$")
                    .unwrap()
                    .is_match(&value) =>
            {
                signature = true
            }
            "e" if expiry.is_none() && value.bytes().all(|b| b.is_ascii_digit()) => {
                let Ok(at) = value.parse::<i64>() else {
                    return false;
                };
                expiry = Some(match value.len() {
                    10 => at * 1000,
                    13 => at,
                    _ => return false,
                });
            }
            _ => return false,
        }
    }
    signature && expiry.is_some_and(|at| at > now)
}

#[napi]
pub fn valid_signed_media(
    provider: String,
    value: String,
    stream: String,
    host: String,
    kind: String,
    now: i64,
) -> bool {
    let Ok(url) = Url::parse(&value) else {
        return false;
    };
    if url.as_str() != value
        || url.host_str() != Some(&host)
        || !value.starts_with(&format!("https://{host}/"))
        || url.fragment().is_some()
    {
        return false;
    }
    let segment = cached_regex!(r"^[0-9]{1,16}\.ts$").unwrap();
    match provider.as_str() {
        "rockyvideo"
            if cached_regex!(r"^(?:edge[123]?\.)?candyshop\.st$")
                .unwrap()
                .is_match(&host)
                && cached_regex!(r"^[a-zA-Z0-9_-]{1,64}$")
                    .unwrap()
                    .is_match(&stream) =>
        {
            let Some(file) = url.path().strip_prefix(&format!("/live3/{stream}/")) else {
                return false;
            };
            signed_query(&url, now)
                && match kind.as_str() {
                    "playlist" => file == "index.m3u8",
                    "media" => cached_regex!(r"^[0-9]{1,16}\.js$").unwrap().is_match(file),
                    _ => false,
                }
        }
        "wikisport"
            if matches!(host.as_str(), "instreams.live" | "instreams.pro")
                && cached_regex!(r"^[A-Za-z0-9_-]{1,40}$")
                    .unwrap()
                    .is_match(&stream) =>
        {
            let Some(file) = url.path().strip_prefix(&format!("/live/{stream}/")) else {
                return false;
            };
            signed_query(&url, now)
                && match kind.as_str() {
                    "playlist" => file == "index.m3u8",
                    "media" => segment.is_match(file),
                    _ => false,
                }
        }
        "edgestream"
            if cached_regex!(r"^edgestream[134567]\.pro$")
                .unwrap()
                .is_match(&host)
                && cached_regex!(r"^[A-Za-z0-9]{1,40}$")
                    .unwrap()
                    .is_match(&stream) =>
        {
            match kind.as_str() {
                "playlist" => {
                    url.path() == format!("/hls/{stream}.m3u8") && signed_query(&url, now)
                }
                "media" if url.query().is_none() => url
                    .path()
                    .strip_prefix(&format!("/hls/{stream}-"))
                    .is_some_and(|file| segment.is_match(file)),
                _ => false,
            }
        }
        _ => false,
    }
}

fn assignment<T: serde::de::DeserializeOwned>(body: &str, marker: &regex::Regex) -> Option<T> {
    let mut matches = marker.find_iter(body);
    let from = matches.next()?.end();
    if matches.next().is_some() {
        return None;
    }
    let input = &body[from..];
    let mut json = serde_json::Deserializer::from_str(input).into_iter::<T>();
    let value = json.next()?.ok()?;
    input[json.byte_offset()..]
        .trim_start()
        .starts_with(';')
        .then_some(value)
}

#[napi]
pub fn rocky_manifest(body: String, stream: String, now: i64) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct Config {
        urls: Vec<String>,
        channel: String,
        expires: i64,
    }
    let config: Config = assignment(
        &body,
        cached_regex!(r"<script>\s*const\s+CONFIG\s*=\s*").ok()?,
    )?;
    if config.channel != stream || config.urls.len() > 8 || config.expires <= now / 1000 {
        return None;
    }
    let expiry = config.expires.to_string();
    config.urls.into_iter().find(|address| {
        let Ok(url) = Url::parse(address) else {
            return false;
        };
        url.query_pairs()
            .any(|(key, value)| key == "e" && value == expiry)
            && valid_signed_media(
                "rockyvideo".into(),
                address.clone(),
                stream.clone(),
                url.host_str().unwrap_or_default().into(),
                "playlist".into(),
                now,
            )
    })
}

#[napi]
pub fn wiki_manifests(body: String, stream: String) -> Vec<String> {
    let id = assignment::<String>(&body, cached_regex!(r"\bconst\s+streamId\s*=\s*").unwrap());
    if id.as_ref() != Some(&stream) {
        return Vec::new();
    }
    assignment::<Vec<String>>(
        &body,
        cached_regex!(r"\bconst\s+streamUrls\s*=\s*").unwrap(),
    )
    .filter(|list| list.len() <= 8)
    .unwrap_or_default()
}
