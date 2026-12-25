use crate::{
    identity::{Comparison, Publication, compare_publication},
    listing_json::{self, LiveSportProEvent, StreamRef},
    pipeline::domain::durable_catalog_stream,
    resolver::{self, CatalogStream},
    types::CandidateLocator,
};
use napi_derive::napi;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use url::Url;

const EVENT_CHANGED: &str = "Catalog stream event changed";
const SELECTION_CHANGED: &str = "Catalog stream selection changed";

pub(crate) fn catalog_url(locator: &CandidateLocator) -> Option<String> {
    let CandidateLocator::CatalogStream {
        source, event_url, ..
    } = locator
    else {
        return None;
    };
    if !durable_catalog_stream(locator) {
        return None;
    }
    if let Some(url) = crate::embed_catalog::endpoint(source) {
        Some(url.into())
    } else if source == "piratecat" {
        Some(event_url.clone())
    } else {
        Some(crate::livesportpro::CATALOG.into())
    }
}

pub(crate) fn valid_relay(value: &str, media: &str, now: i64) -> bool {
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    if url.as_str() != value
        || !value.starts_with("https://api.kultsport.com/api/hls/playlist.m3u8?")
        || url.fragment().is_some()
    {
        return false;
    }
    let mut fields = HashMap::new();
    for (key, value) in url.query_pairs() {
        if !matches!(key.as_ref(), "url" | "exp" | "sig" | "referer")
            || fields.insert(key, value).is_some()
        {
            return false;
        }
    }
    fields.get("url").is_some_and(|target| target == media)
        && fields.get("exp").is_some_and(|exp| {
            exp.len() == 13
                && exp.bytes().all(|b| b.is_ascii_digit())
                && exp.parse::<i64>().is_ok_and(|at| at > now)
        })
        && fields.get("sig").is_some_and(|sig| {
            cached_regex!(r"^[A-Za-z0-9_-]{20,200}$")
                .unwrap()
                .is_match(sig)
        })
        && fields
            .get("referer")
            .is_none_or(|value| value == "https://exposestrat.com/")
}

enum Players {
    Embeds {
        url: String,
        choices: Vec<crate::embed_catalog::Embed>,
    },
    Streams(Vec<StreamRef>),
    Channels {
        home: Vec<Value>,
        away: Vec<Value>,
    },
}

struct Event {
    publication: Publication,
    players: Players,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum PlayerMedia {
    StreamFree { metadata: String },
    RockyVideo,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Selection {
    Request {
        url: String,
    },
    Player {
        url: String,
        media: Option<PlayerMedia>,
    },
    Page {
        url: String,
        embedded_event: Option<&'static str>,
        direct_player: bool,
    },
    Playlist {
        url: String,
        relay: Option<String>,
    },
}

#[napi]
pub struct NativePlaybackCatalog {
    url: String,
    index: Index,
}

enum Index {
    Tvapp(resolver::TvappCatalog),
    // A duplicate ID invalidates that event without hiding unrelated games.
    Events(HashMap<String, Option<Event>>),
}

impl NativePlaybackCatalog {
    fn parse(url: String, body: &str) -> Result<Self, &'static str> {
        if url == listing_json::TVAPP_CATALOG {
            return Ok(Self {
                url,
                index: Index::Tvapp(resolver::TvappCatalog::parse(body, None)?),
            });
        }
        let mut events = HashMap::new();
        if let Some(source) = ["rockyvideo", "streamfree"]
            .into_iter()
            .find(|id| crate::embed_catalog::endpoint(id) == Some(&url))
        {
            for event in crate::embed_catalog::parse(source, body).ok_or(EVENT_CHANGED)? {
                let publication = event.publication();
                let players = Players::Embeds {
                    url: event.url,
                    choices: event.embeds,
                };
                events.insert(
                    event.id,
                    Some(Event {
                        publication,
                        players,
                    }),
                );
            }
        } else if url.starts_with(listing_json::PIRATECAT_LISTING) {
            let schedule = listing_json::piratecat_schedule(body).map_err(|_| EVENT_CHANGED)?;
            if listing_json::piratecat_event_url(&schedule.date) != url {
                return Err(EVENT_CHANGED);
            }
            for game in schedule.games {
                let Some(row) = game.observation(&schedule.date, 0) else {
                    continue;
                };
                events.insert(
                    game.id,
                    Some(Event {
                        publication: Publication::from(&row),
                        players: Players::Channels {
                            home: game.home_streams,
                            away: game.away_streams,
                        },
                    }),
                );
            }
        } else {
            let rows: Vec<LiveSportProEvent> =
                serde_json::from_str(body).map_err(|_| "Catalog stream changed")?;
            for row in rows {
                let Some(publication) = row.publication() else {
                    events.insert(row.id, None);
                    continue;
                };
                events
                    .entry(row.id)
                    .and_modify(|event| *event = None)
                    .or_insert_with(|| {
                        Some(Event {
                            publication,
                            players: Players::Streams(row.sources),
                        })
                    });
            }
        }
        Ok(Self {
            url,
            index: Index::Events(events),
        })
    }

    fn choice(
        &self,
        locator: &CandidateLocator,
        body: Option<&str>,
    ) -> Result<Selection, &'static str> {
        let events = match &self.index {
            Index::Tvapp(catalog) => {
                return Ok(Selection::Player {
                    url: resolver::tvapp_playback(locator, catalog)?,
                    media: None,
                });
            }
            Index::Events(events) => events,
        };
        let CandidateLocator::CatalogStream {
            source,
            game_id,
            event_url,
            event_id,
            source_name,
            source_id,
            stream_no,
            kickoff,
            title,
            teams,
            expected_event,
        } = locator
        else {
            return Err(EVENT_CHANGED);
        };
        if catalog_url(locator).as_deref() != Some(&self.url) {
            return Err(EVENT_CHANGED);
        }
        let event = events
            .get(event_id)
            .and_then(Option::as_ref)
            .ok_or(EVENT_CHANGED)?;
        let row = &event.publication;
        let same = match expected_event {
            Some(expected) => compare_publication(expected, row) == Comparison::Matches,
            None => &row.title == title && &row.teams == teams,
        };
        if !same || row.kickoff != Some(*kickoff) {
            return Err(EVENT_CHANGED);
        }
        match &event.players {
            Players::Embeds { url, choices } => {
                if event_url != url {
                    return Err(EVENT_CHANGED);
                }
                let selected = choices
                    .iter()
                    .find(|entry| {
                        &entry.name == source_name
                            && &entry.url == source_id
                            && entry.number == *stream_no
                    })
                    .ok_or(SELECTION_CHANGED)?;
                Ok(Selection::Player {
                    url: selected.url.clone(),
                    media: match (source.as_str(), selected.name.as_str()) {
                        ("streamfree", _) => {
                            event_id
                                .split_once('/')
                                .map(|(_, key)| PlayerMedia::StreamFree {
                                    metadata: format!("https://strmfree.st/get-stream-key/{key}"),
                                })
                        }
                        ("rockyvideo", "Charlie") => Some(PlayerMedia::RockyVideo),
                        _ => None,
                    },
                })
            }
            Players::Channels { home, away } => {
                let streams = if source_name == "home" { home } else { away };
                let key = format!("ch{stream_no:02}");
                let mut selected = streams.iter().filter(|stream| stream["key"] == key);
                let url = selected
                    .next()
                    .and_then(|stream| stream["url"].as_str())
                    .and_then(|url| listing_json::piratecat_player_url(url, &key))
                    .filter(|(url, _)| url == source_id && selected.next().is_none())
                    .ok_or(SELECTION_CHANGED)?
                    .0;
                Ok(Selection::Page {
                    url,
                    embedded_event: Some("https://piratecat.store/"),
                    direct_player: false,
                })
            }
            Players::Streams(refs) => {
                let reference = refs
                    .iter()
                    .find(|r| &r.source == source_name && &r.id == source_id)
                    .ok_or(EVENT_CHANGED)?;
                let Some(body) = body else {
                    return Ok(Selection::Request {
                        url: resolver::stream_api_url(reference).ok_or(EVENT_CHANGED)?,
                    });
                };
                let streams: Vec<Value> =
                    serde_json::from_str(body).map_err(|_| "Catalog stream players changed")?;
                if streams.len() > 100 {
                    return Err("Catalog stream players changed");
                }
                let mut selected = streams
                    .into_iter()
                    .filter_map(|value| serde_json::from_value::<CatalogStream>(value).ok())
                    .filter(|stream| {
                        stream.id == reference.id
                            && stream.stream_no == *stream_no
                            && resolver::valid_stream_source(reference, stream.source.as_deref())
                            && resolver::valid_stream_target(
                                source,
                                reference,
                                *stream_no,
                                &stream.embed_url,
                                game_id,
                                row,
                            )
                    });
                let stream = selected.next().ok_or(SELECTION_CHANGED)?;
                if selected.next().is_some() {
                    return Err(SELECTION_CHANGED);
                }
                let url = stream.embed_url;
                if url.ends_with(".m3u8") {
                    Ok(Selection::Playlist {
                        url,
                        relay: stream.relay_url,
                    })
                } else {
                    Ok(Selection::Page {
                        direct_player: crate::playback::player_document::is_player_document(
                            url.clone(),
                        ),
                        url,
                        embedded_event: None,
                    })
                }
            }
        }
    }
}

#[napi]
impl NativePlaybackCatalog {
    #[napi(constructor)]
    pub fn new(url: String, body: String) -> napi::Result<Self> {
        Self::parse(url, &body).map_err(napi::Error::from_reason)
    }

    #[napi]
    pub fn select(&self, locator_json: String, response: Option<String>) -> napi::Result<String> {
        let locator = crate::parse_json(&locator_json)?;
        let choice = self
            .choice(&locator, response.as_deref())
            .map_err(napi::Error::from_reason)?;
        crate::json_string(&choice)
    }
}
