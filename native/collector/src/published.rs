use crate::{
    html::{HtmlDoc, attr, clean_text, closest, select, text},
    listing_json::catalog_teams,
    time::{digest, parse_kickoff},
    types::{League, ListingOutcome, ListingResult, ListingSource, Observation},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use url::Url;

fn league(category: &str, title: &str, path: &str) -> Option<League> {
    match category {
        "nfl" => Some(League::Nfl),
        "cfb" | "ncaaf" | "college-football" => Some(League::Ncaaf),
        "nba" | "basketball" => Some(if cached_regex!(r"(?i)\bWNBA\b").unwrap().is_match(title) {
            League::Wnba
        } else {
            League::Nba
        }),
        "wnba" => Some(League::Wnba),
        "nhl" | "hockey" | "ice-hockey" => Some(League::Nhl),
        "mlb" | "baseball" => Some(League::Mlb),
        "american-football" => None,
        "wwe" | "wrestling" => Some(crate::wrestling::league(title).unwrap_or(League::Wrestling)),
        "ufc" | "mma" | "boxing" | "fight" | "mma-boxing" => crate::listing_json::catalog_league(
            if category == "mma" || category == "mma-boxing" {
                "fight"
            } else {
                category
            },
            title,
            path,
        ),
        "f1" | "motor-sports" | "motorsport" | "motogp" => {
            crate::listing_json::catalog_league("motor-sports", title, path).or_else(|| {
                title
                    .to_ascii_lowercase()
                    .starts_with("nascar")
                    .then_some(League::Motorsport)
            })
        }
        _ => None,
    }
}

fn supported(category: &str) -> bool {
    matches!(
        category,
        "nfl"
            | "cfb"
            | "ncaaf"
            | "college-football"
            | "nba"
            | "wnba"
            | "nhl"
            | "mlb"
            | "american-football"
            | "basketball"
            | "hockey"
            | "ice-hockey"
            | "baseball"
            | "wwe"
            | "wrestling"
            | "ufc"
            | "mma"
            | "boxing"
            | "fight"
            | "mma-boxing"
            | "f1"
            | "motor-sports"
            | "motorsport"
            | "motogp"
    )
}

pub(crate) fn observation(
    source: &ListingSource,
    url: String,
    title: String,
    category: &str,
    kickoff: Option<i64>,
    now: i64,
) -> Option<Observation> {
    if !supported(category) || title.is_empty() {
        return None;
    }
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let continuous = cached_regex!(r"(?i)\b24\s*(?:/|x|-)\s*7\b")
        .unwrap()
        .is_match(&title);
    let league = if continuous {
        None
    } else {
        league(category, &title, &url)
    };
    if league.is_some_and(|league| !source.leagues.contains(&league)) {
        return None;
    }
    let teams = if continuous
        || matches!(
            league,
            Some(
                League::F1
                    | League::NascarCup
                    | League::NascarTruck
                    | League::Motogp
                    | League::Motorsport
                    | League::Ufc
                    | League::Boxing
                    | League::Wwe
                    | League::Tna
                    | League::Aew
                    | League::Wrestling
            )
        ) {
        None
    } else if league == Some(League::Wnba) {
        catalog_teams(
            &cached_regex!(r"(?i)\s*\(WNBA\b[^)]*\)\s*$")
                .unwrap()
                .replace(&title, ""),
        )
    } else {
        catalog_teams(&title)
    };
    if teams.is_none() && league.is_none() && !continuous {
        return None;
    }
    if teams.is_none()
        && matches!(
            league,
            Some(
                League::Nfl
                    | League::Ncaaf
                    | League::Nba
                    | League::Wnba
                    | League::Nhl
                    | League::Mlb
            )
        )
    {
        return None;
    }
    Some(Observation {
        id: format!("{}:{}", source.id, digest(&url)),
        source_id: source.id.clone(),
        url,
        title,
        teams,
        league,
        kickoff,
        ends_at: None,
        raw_time: kickoff.map(|at| at.to_string()).unwrap_or_default(),
        observed_at: now,
        parser_version: 3,
        sport: None,
        event_ref: None,
        legacy_id: None,
        kickoff_lineage: None,
    })
}

pub(crate) fn empty_board(doc: &HtmlDoc) -> bool {
    doc.select("#board a[href]").is_empty()
        && doc.select("#board > .empty").len() == 1
        && doc
            .select(".board-n")
            .iter()
            .any(|count| clean_text(*count) == "0 games listed")
}

fn complete(observations: Vec<Observation>, recognized: bool) -> ListingResult {
    let outcome = if !observations.is_empty() {
        ListingOutcome::Parsed
    } else if recognized {
        ListingOutcome::Empty
    } else {
        ListingOutcome::ParserChanged
    };
    ListingResult {
        observations,
        outcome,
    }
}

#[derive(Deserialize)]
struct ScheduledEvent {
    t: String,
    #[serde(rename = "pathPart")]
    path: String,
    start: i64,
}

#[derive(Deserialize)]
struct IndexedEvent {
    #[serde(rename = "t")]
    title: String,
    #[serde(rename = "u")]
    href: String,
    #[serde(rename = "g")]
    category: String,
    #[serde(rename = "w")]
    kickoff: i64,
}

fn buffstreams_event(href: &str, category: &str, title: &str, kickoff: i64) -> Option<String> {
    let start = chrono::DateTime::from_timestamp_millis(kickoff)?;
    let slug = crate::detail_html::slug(title);
    let path = format!("/event/m-{slug}-{}", start.format("%m%d"));
    if href == path {
        return Some(format!("https://buffstreams.tips{path}"));
    }
    let host = if matches!(category, "nba" | "wnba") {
        "methstreams1.st"
    } else {
        "buffstreams.tips"
    };
    (href == format!("https://{host}{path}")).then(|| href.to_owned())
}

fn buffstreams_index(source: &ListingSource, doc: &HtmlDoc, now: i64) -> Option<Vec<Observation>> {
    let scripts = doc.select("script#findIndex[type='application/json']");
    let [index] = scripts.as_slice() else {
        return None;
    };
    let items: Vec<Value> = serde_json::from_str(&text(*index)).ok()?;
    Some(
        items
            .into_iter()
            .filter_map(|item| {
                let event: IndexedEvent = serde_json::from_value(item).ok()?;
                let category = event.category.to_ascii_lowercase().replace(' ', "-");
                if !supported(&category) || event.kickoff > now.saturating_add(7 * 86_400_000) {
                    return None;
                }
                let url = buffstreams_event(&event.href, &category, &event.title, event.kickoff)?;
                observation(
                    source,
                    url,
                    event.title,
                    &category,
                    Some(event.kickoff),
                    now,
                )
            })
            .collect(),
    )
}

pub fn events(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    let doc = HtmlDoc::parse(body);
    let mut observations = Vec::new();
    let mut seen = HashSet::new();
    let foxtrend = matches!(source.id.as_str(), "foxtrend" | "foxtrend-sports");
    if foxtrend {
        let base = Url::parse("https://foxtrend.fyi/").unwrap();
        for card in doc.select("a.tf-ev[href]") {
            let Some(title) = attr(card, "title") else {
                continue;
            };
            let Some(url) = attr(card, "href").and_then(|href| base.join(href).ok()) else {
                continue;
            };
            if url.origin() != base.origin()
                || url.query().is_some()
                || url.fragment().is_some()
                || !cached_regex!(r"^/game/[a-z0-9]+(?:-[a-z0-9]+)*$")
                    .unwrap()
                    .is_match(url.path())
            {
                continue;
            }
            let category = if crate::wrestling::league(title).is_some() {
                "wrestling".to_string()
            } else {
                closest(card, "section.tf-lg")
                    .and_then(|section| {
                        select(section, ".tf-lgname")
                            .first()
                            .copied()
                            .map(clean_text)
                    })
                    .unwrap_or_default()
                    .to_lowercase()
                    .replace(' ', "-")
            };
            let kickoff = select(card, "time[datetime]")
                .first()
                .and_then(|node| attr(*node, "datetime"))
                .and_then(parse_kickoff);
            if let Some(row) = observation(
                source,
                url.to_string(),
                title.to_string(),
                &category,
                kickoff,
                now,
            ) && seen.insert(row.url.clone())
            {
                observations.push(row);
            }
        }
    }
    let methstreams = source.url.strip_prefix("https://methstreams.ch/update/");
    if let Some(category) = methstreams {
        let base = Url::parse(&source.url).expect("validated registry URL");
        for card in doc.select("section.mq-sched a.mq-game[href]") {
            let Some(url) = attr(card, "href").and_then(|href| base.join(href).ok()) else {
                continue;
            };
            if url.origin() != base.origin()
                || url.query().is_some()
                || url.fragment().is_some()
                || !cached_regex!(r"^/game/m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}$")
                    .unwrap()
                    .is_match(url.path())
            {
                continue;
            }
            let title = attr(card, "title").unwrap_or_default().to_string();
            let kickoff = select(card, "time[datetime]")
                .first()
                .and_then(|node| attr(*node, "datetime"))
                .and_then(parse_kickoff);
            if let Some(row) = observation(source, url.to_string(), title, category, kickoff, now)
                && seen.insert(row.url.clone())
            {
                observations.push(row);
            }
        }
    }
    let mut recognized = (foxtrend && !doc.select(".tf-ev,.tf-lg").is_empty())
        || methstreams.is_some() && !doc.select("section.mq-sched").is_empty();
    if source.id == "iohit" {
        let base = Url::parse(&source.url).expect("validated registry URL");
        for label in doc.select("a[href] .w-txt") {
            let Some(link) = closest(label, "a[href]") else {
                continue;
            };
            let Some(href) =
                attr(link, "href").filter(|path| crate::event_policy::iohit_event_path(path))
            else {
                continue;
            };
            let Some(category) = select(label, "small").first().copied().map(clean_text) else {
                continue;
            };
            let Some(kickoff) = select(link, ".w-when[data-ts]")
                .first()
                .and_then(|node| attr(*node, "data-ts"))
                .and_then(parse_kickoff)
            else {
                continue;
            };
            recognized = true;
            let title = clean_text(label);
            let Some(title) = title.strip_suffix(&category) else {
                continue;
            };
            if let Ok(url) = base.join(href)
                && let Some(row) = observation(
                    source,
                    url.to_string(),
                    title.trim().into(),
                    &category.to_lowercase(),
                    Some(kickoff),
                    now,
                )
                && seen.insert(row.url.clone())
            {
                observations.push(row);
            }
        }
    }
    for script in doc.select("script") {
        let script = text(script);
        let Some(raw) = script
            .split_once("var EVENTS=")
            .map(|(_, tail)| tail)
            .or_else(|| {
                script
                    .lines()
                    .find_map(|line| line.trim_start().strip_prefix("events:"))
            })
        else {
            continue;
        };
        let Some(Ok(schedule)) = serde_json::Deserializer::from_str(raw.trim_start())
            .into_iter::<Value>()
            .next()
        else {
            continue;
        };
        let Some(days) = schedule["byDate"].as_object() else {
            continue;
        };
        recognized = true;
        let watch_hosts = script
            .lines()
            .find_map(|line| line.trim_start().strip_prefix("watchBaseByCat:"))
            .and_then(|value| {
                serde_json::Deserializer::from_str(value.trim_start())
                    .into_iter::<Value>()
                    .next()?
                    .ok()
            });
        for day in days.values().filter_map(Value::as_object) {
            for (category, events) in day {
                for value in events.as_array().into_iter().flatten() {
                    let Ok(event) = serde_json::from_value::<ScheduledEvent>(value.clone()) else {
                        continue;
                    };
                    let Some(kickoff) = parse_kickoff(&event.start.to_string()) else {
                        continue;
                    };
                    if kickoff > now + 7 * 86_400_000
                        || !cached_regex!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
                            .unwrap()
                            .is_match(&event.path)
                    {
                        continue;
                    }
                    let origin = watch_hosts
                        .as_ref()
                        .and_then(|hosts| hosts[category].as_str())
                        .unwrap_or(if source.id == "trend48" {
                            "https://trend8.st/"
                        } else {
                            &source.url
                        });
                    let Ok(base) = Url::parse(origin) else {
                        continue;
                    };
                    if !matches!(
                        base.host_str(),
                        Some("trend8.st" | "rigiy.st" | "foxtrend.app" | "foxiy.st" | "fxtrend.st")
                    ) {
                        continue;
                    }
                    let Ok(url) = base.join(&format!("/event/{}", event.path)) else {
                        continue;
                    };
                    if let Some(row) = observation(
                        source,
                        url.to_string(),
                        event.t,
                        category,
                        Some(kickoff),
                        now,
                    ) && seen.insert(row.url.clone())
                    {
                        observations.push(row);
                    }
                }
            }
        }
    }
    let base = Url::parse(&source.url).expect("validated registry URL");
    let buffstreams = source.id == "buffstreams" && base.host_str() == Some("buffstreams.tips");
    for card in doc.select(
        "a.hr[data-start][href],a.ev[data-start][href],a.gm[data-start][href],a.event-card[data-href],a.gc[data-ts][href]",
    ) {
        recognized = true;
        let Some(href) = attr(card, "data-href").or_else(|| attr(card, "href")) else {
            continue;
        };
        let Ok(url) = base.join(href) else {
            continue;
        };
        if (!buffstreams && url.origin() != base.origin())
            || !cached_regex!(r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*$")
                .unwrap()
                .is_match(url.path())
        {
            continue;
        }
        let title = attr(card, "title")
            .map(str::to_string)
            .or_else(|| select(card, "h3,.ev-t,.gm-t").first().copied().map(clean_text))
            .unwrap_or_default();
        let section = closest(card, "section[id]")
            .and_then(|section| attr(section, "id"))
            .unwrap_or("");
        let category = section
            .strip_prefix("s-")
            .or_else(|| section.strip_prefix("g-lg-"))
            .or_else(|| section.strip_prefix("g-cat-"))
            .map(|value| {
                cached_regex!(r"-\d{8}$")
                    .unwrap()
                    .replace(value, "")
                    .to_string()
            })
            .unwrap_or_else(|| {
                select(card, "div > span")
                    .iter()
                    .map(|span| clean_text(*span).to_lowercase().replace(' ', "-"))
                    .find(|value| supported(value))
                    .unwrap_or_else(|| if source.id=="buffstreams" && crate::wrestling::league(&title)==Some(League::Wwe) {
                        "wwe".to_string()
                    } else {base.path().trim_matches('/').to_lowercase()})
            });
        let kickoff = attr(card, "data-start")
            .or_else(|| attr(card, "data-ts"))
            .and_then(parse_kickoff);
        let event_url = if buffstreams {
            let Some(event) = kickoff.and_then(|at| buffstreams_event(href, &category, &title, at)) else {
                continue;
            };
            event
        } else {
            url.to_string()
        };
        if let Some(mut row) = observation(source, event_url, title, &category, kickoff, now) {
            let names = select(card, ".gc-name,.nm-l,.hr-nm")
                .iter()
                .map(|name| clean_text(*name))
                .collect::<Vec<_>>();
            if names.len() == 2 {
                row.teams = Some([names[0].clone(), names[1].clone()]);
            }
            if seen.insert(row.url.clone()) {
                observations.push(row);
            }
        }
    }
    if buffstreams && let Some(index) = buffstreams_index(source, &doc, now) {
        recognized = true;
        observations.extend(index.into_iter().filter(|row| seen.insert(row.url.clone())));
    }
    complete(observations, recognized || empty_board(&doc))
}

pub fn linked_cards(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    linked_card_batch(std::slice::from_ref(source), body, now)
        .pop()
        .expect("one source")
}

pub(crate) fn linked_card_batch(
    sources: &[ListingSource],
    body: &str,
    now: i64,
) -> Vec<ListingResult> {
    let doc = HtmlDoc::parse(body);
    let Ok(base) = Url::parse(&sources[0].url) else {
        return vec![complete(Vec::new(), false); sources.len()];
    };
    let mut groups = vec![(Vec::new(), HashSet::new()); sources.len()];
    let mut recognized = false;
    let headed = !doc.select(".league-header").is_empty();
    let mut section = None;
    for card in doc.select(".league-header,a[href]") {
        if card.value().classes().any(|class| class == "league-header") {
            let name = clean_text(card).to_ascii_lowercase();
            section = if name == "ncaa" && base.host_str() == Some("sportsurgez.st") {
                Some(League::Ncaaf)
            } else {
                serde_json::from_value::<League>(Value::String(name)).ok()
            };
            continue;
        }
        let teams = select(
            card,
            ".team-name,.txt-team,[class*='text-right'] > span,[class*='text-left'] > span",
        )
        .iter()
        .map(|team| clean_text(*team))
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>();
        if teams.is_empty() || teams.len() > 2 {
            continue;
        }
        recognized = true;
        let Ok(url) = base.join(attr(card, "href").unwrap_or("")) else {
            continue;
        };
        if url.origin() != base.origin()
            || !cached_regex!(r"^/[A-Za-z0-9-]+/[1-9][0-9]{0,11}$")
                .unwrap()
                .is_match(url.path())
        {
            continue;
        }
        let title = if teams.len() == 1 || teams.get(1).is_some_and(|name| name == "Live") {
            teams[0].clone()
        } else {
            teams.join(" vs ")
        };
        let content = clean_text(card);
        let datetime = cached_regex!(r"(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})\s*(AM|PM)")
            .unwrap()
            .captures(&content);
        let kickoff = datetime.and_then(|parts| {
            let hour = parts[2].parse::<u32>().ok()? % 12 + if &parts[4] == "PM" { 12 } else { 0 };
            parse_kickoff(&format!("{}T{hour:02}:{}:00Z", &parts[1], &parts[3]))
        });
        if kickoff.is_some_and(|date| date < now - 86_400_000 || date > now + 7 * 86_400_000) {
            continue;
        }
        for (source, (observations, seen)) in sources.iter().zip(&mut groups) {
            let league = if headed {
                section.filter(|league| source.leagues.contains(league))
            } else {
                source.leagues.first().copied()
            };
            let category = match league {
                Some(League::Nba) => "nba",
                Some(League::Nfl) => "nfl",
                Some(League::Ncaaf) => "cfb",
                Some(League::Nhl) => "nhl",
                Some(League::Mlb) => "mlb",
                Some(League::F1) => "f1",
                Some(League::Motogp) => "motogp",
                Some(League::Ufc | League::Boxing) => {
                    if crate::combat::is_ufc_card_title(&title) {
                        "ufc"
                    } else {
                        "boxing"
                    }
                }
                _ => continue,
            };
            if let Some(row) = observation(
                source,
                url.to_string(),
                title.clone(),
                category,
                kickoff,
                now,
            ) && seen.insert(row.url.clone())
            {
                observations.push(row);
            }
        }
    }
    let recognized = recognized || !doc.select(".match-card,.div-main-box").is_empty();
    groups
        .into_iter()
        .map(|(rows, _)| complete(rows, recognized))
        .collect()
}

fn category_for_source(source: &ListingSource) -> &'static str {
    match source.leagues.first() {
        Some(League::Nfl) => "nfl",
        Some(League::Ncaaf) => "cfb",
        Some(League::Nba) => "nba",
        Some(League::Wnba) => "wnba",
        Some(League::Nhl) => "nhl",
        Some(League::Mlb) => "mlb",
        Some(League::F1) => "f1",
        Some(League::Motogp) => "motogp",
        Some(League::NascarCup | League::NascarTruck) => "motor-sports",
        Some(League::Ufc) => "ufc",
        Some(League::Boxing) => "boxing",
        Some(League::Wwe | League::Tna | League::Aew | League::Wrestling) => "wrestling",
        _ => "",
    }
}

#[derive(Clone, Deserialize, serde::Serialize)]
pub(crate) struct WordpressCategory {
    pub id: i64,
    pub slug: String,
    pub name: String,
}
#[derive(Clone, Deserialize, serde::Serialize)]
pub(crate) struct WordpressTitle {
    pub rendered: String,
}
#[derive(Clone, Deserialize, serde::Serialize)]
pub(crate) struct WordpressPost {
    pub id: i64,
    pub link: String,
    pub title: WordpressTitle,
    pub categories: Vec<i64>,
}
#[derive(Deserialize, serde::Serialize)]
pub(crate) struct WordpressListing {
    pub category: WordpressCategory,
    pub posts: Vec<WordpressPost>,
}

pub(crate) fn wordpress_slug(value: &str) -> Option<&str> {
    let slug = value
        .strip_prefix("https://dudestream1.com/category/")?
        .strip_suffix('/')?;
    cached_regex!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
        .unwrap()
        .is_match(slug)
        .then_some(slug)
}

pub(crate) fn valid_wordpress_posts(posts: &[WordpressPost], category: i64) -> bool {
    posts.len() <= 300
        && posts.iter().all(|post| {
            post.id > 0
                && post.categories.contains(&category)
                && post.title.rendered.len() <= 2000
                && cached_regex!(r"^https://dudestream1[.]com/[a-z0-9]+(?:-[a-z0-9]+)*/$")
                    .unwrap()
                    .is_match(&post.link)
        })
        && posts
            .iter()
            .map(|post| post.id)
            .collect::<HashSet<_>>()
            .len()
            == posts.len()
        && posts
            .iter()
            .map(|post| &post.link)
            .collect::<HashSet<_>>()
            .len()
            == posts.len()
}

pub fn wordpress(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    let Ok(input) = serde_json::from_str::<WordpressListing>(body) else {
        return complete(vec![], false);
    };
    if wordpress_slug(&source.url) != Some(input.category.slug.as_str())
        || input.category.id <= 0
        || !valid_wordpress_posts(&input.posts, input.category.id)
    {
        return complete(vec![], false);
    }
    let mut rows = Vec::new();
    for post in input.posts {
        let doc = HtmlDoc::parse(&post.title.rendered);
        let title = doc
            .select("body")
            .first()
            .copied()
            .map(clean_text)
            .unwrap_or_default();
        if let Some(row) = observation(
            source,
            post.link,
            title,
            category_for_source(source),
            None,
            now,
        ) {
            rows.push(row);
        }
    }
    complete(rows, true)
}

pub fn cards(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    let doc = HtmlDoc::parse(body);
    let base = Url::parse(&source.url).expect("validated registry URL");
    let mut rows = Vec::new();
    let sport = base
        .query_pairs()
        .find(|(key, _)| key == "sport")
        .map(|(_, value)| value.into_owned());
    let empty_archive = base.host_str() == Some("dudestream1.com")
        && base
            .path()
            .strip_prefix("/category/")
            .and_then(|path| path.strip_suffix('/'))
            .filter(|category| {
                cached_regex!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
                    .unwrap()
                    .is_match(category)
            })
            .is_some_and(|category| {
                doc.select("body.archive.category").iter().any(|body| {
                    attr(*body, "class").is_some_and(|classes| {
                        classes
                            .split_whitespace()
                            .any(|class| class == format!("category-{category}"))
                    })
                }) && doc
                    .select(".mg-breadcrumb-title h1.title")
                    .iter()
                    .any(|heading| {
                        clean_text(*heading).to_ascii_uppercase()
                            == format!("CATEGORY: {}", category.to_ascii_uppercase())
                    })
                    && doc
                        .select("#content.archive-class .mg-posts-sec-inner")
                        .iter()
                        .any(|posts| {
                            select(*posts, "article").is_empty() && clean_text(*posts).is_empty()
                        })
            });
    let mut recognized = empty_archive
        || matches!(
            base.host_str(),
            Some("ihdstreams.top" | "ccrackstreams.top")
        ) && sport.as_ref().is_some_and(|sport| {
            doc.select("main#streams").iter().any(|main| {
                select(*main, ".sec-title").iter().any(|heading| {
                    clean_text(*heading)
                        .to_ascii_uppercase()
                        .ends_with(&format!("{} STREAMS", sport.to_ascii_uppercase()))
                }) && select(*main, ".sec-count")
                    .iter()
                    .any(|count| clean_text(*count) == "0 EVENTS")
                    && select(*main, ".empty[role=status] .empty-txt")
                        .iter()
                        .any(|message| {
                            clean_text(*message)
                                .starts_with(&format!("No {sport} games right now."))
                        })
            })
        });
    for card in doc.select("article.game-card,article.hentry,article.category-schedule") {
        recognized = true;
        let anchor = select(card, "h4.entry-title a[href]")
            .first()
            .copied()
            .or_else(|| select(card, "a[href]").first().copied());
        let Some(anchor) = anchor else {
            continue;
        };
        let title = select(card, "meta[itemprop=name]")
            .first()
            .and_then(|meta| attr(*meta, "content"))
            .map(str::to_string)
            .unwrap_or_else(|| clean_text(anchor));
        let Ok(url) = base.join(attr(anchor, "href").unwrap_or("")) else {
            continue;
        };
        if url.origin() != base.origin() {
            continue;
        }
        let kickoff = select(card, "[data-event-time]")
            .first()
            .and_then(|node| attr(*node, "data-event-time"))
            .and_then(parse_kickoff);
        if base.host_str() == Some("ccrackstreams.top")
            && (kickoff.is_none()
                || url.path() != format!("/watch/{}", crate::detail_html::slug(&title))
                || url.query().is_some()
                || url.fragment().is_some()
                || !url.username().is_empty()
                || url.password().is_some())
        {
            continue;
        }
        if let Some(row) = observation(
            source,
            url.to_string(),
            title,
            category_for_source(source),
            kickoff,
            now,
        ) {
            rows.push(row);
        }
    }
    complete(rows, recognized)
}

pub fn legacy(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    let doc = HtmlDoc::parse(body);
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for anchor in doc.select("a[href]") {
        let Some(heading) = select(anchor, "h4").first().copied() else {
            continue;
        };
        let Some(url) = attr(anchor, "href").and_then(|url| Url::parse(url).ok()) else {
            continue;
        };
        if !matches!(url.host_str(),Some("ms.buffstream.io"|"streameasthd.app"|"the.buffstream.io"))
            || url.scheme()!="https" || url.query().is_some() || url.fragment().is_some()
            || !cached_regex!(r"^/(?:nfl|cfb|nba|nhl|mlb|mma|boxing|f1|motor|wwe)-streams/[a-z0-9]+(?:-[a-z0-9]+)*-live-stream$").unwrap().is_match(url.path()) {continue;}
        let title = cached_regex!(r"(?i)\s+CH\s*\d+$")
            .unwrap()
            .replace(&clean_text(heading), "")
            .to_string();
        let title = if source.id == "streameasthd-wwe" && url.path().starts_with("/wwe-streams/") {
            let label = title
                .strip_suffix(" vs Live Broadcast")
                .or_else(|| title.strip_suffix(" vs Stream Online"))
                .or_else(|| title.strip_suffix(" vs Watch Live Stream"))
                .unwrap_or(&title);
            let Some(show) = crate::wrestling_posts::show(label) else {
                continue;
            };
            show.to_owned()
        } else if url.path().starts_with("/mma-streams/aew-") && title.starts_with("AEW ") {
            title
                .strip_suffix(" vs Full Live Stream")
                .or_else(|| title.strip_suffix(" vs Catch the Stream"))
                .unwrap_or(&title)
                .to_owned()
        } else if title.contains("Watch Live Stream") || title.contains("Stream Online") {
            continue;
        } else {
            title
        };
        let kickoff = select(anchor, "p")
            .first()
            .and_then(|time| parse_kickoff(&clean_text(*time)));
        if let Some(row) = observation(
            source,
            url.to_string(),
            title,
            category_for_source(source),
            kickoff,
            now,
        ) {
            if row.teams.as_ref().is_some_and(|teams| teams[0] == teams[1]) {
                continue;
            }
            if seen.insert(row.url.clone()) {
                rows.push(row);
            }
        }
    }
    let recognized = doc
        .select("h1,h2")
        .iter()
        .any(|title| clean_text(*title).contains("Schedule"));
    complete(rows, recognized)
}

pub fn players(
    game_id: &str,
    row: &Observation,
    body: &str,
    name: &str,
) -> Vec<crate::types::ResolvedPlayer> {
    let doc = HtmlDoc::parse(body);
    let base = Url::parse(&row.url).expect("validated observation URL");
    let mut seen = HashSet::new();
    let mut players = Vec::new();
    let mut kickoff = row.kickoff;
    if base.host_str() == Some("dudestream1.com") {
        let canonical = doc.select("link[rel=canonical]");
        let headings = doc.select("h1.title.single");
        let ([link], [heading], Some(teams)) = (
            canonical.as_slice(),
            headings.as_slice(),
            row.teams.as_ref(),
        ) else {
            return players;
        };
        if attr(*link, "href") != Some(row.url.as_str()) || clean_text(*heading) != row.title {
            return players;
        }
        let mut expected = teams.each_ref().map(|name| crate::detail_html::slug(name));
        expected.sort();
        for frame in doc.select("iframe[src]") {
            let Some(src) = attr(frame, "src") else {
                continue;
            };
            let Ok(player) = Url::parse(src) else {
                continue;
            };
            let Some((league, mut actual)) = crate::event_policy::dudestream_frame(&base, &player)
            else {
                continue;
            };
            actual.sort();
            if row.league != Some(league) || actual != expected || !seen.insert(src.to_owned()) {
                continue;
            }
            let label = format!("{name} · Server {}", players.len() + 1);
            if let Some(player) = crate::detail_html::event_page(game_id, &row.url, src, label) {
                players.push(player);
            }
        }
        return players;
    }
    if matches!(base.host_str(), Some("sportsurgez.st" | "nbabite.vg"))
        && !doc.select(".match-hero-card").is_empty()
    {
        let Some(start) = crate::detail_html::linked_kickoff(row, &doc) else {
            return players;
        };
        if kickoff.is_some_and(|expected| start != expected) {
            return players;
        }
        kickoff = Some(start);
    }
    if row.source_id == "trend48" && base.host_str() == Some("rigiy.st") {
        let Some(kickoff) = row
            .kickoff
            .and_then(chrono::DateTime::from_timestamp_millis)
        else {
            return players;
        };
        if !row.url.ends_with(&format!("-{}", kickoff.format("%m%d")))
            || doc
                .select("title")
                .first()
                .is_none_or(|node| clean_text(*node) != format!("{} - Live Stream", row.title))
        {
            return players;
        }
        let frames = doc.select("iframe#streamIframe[src]");
        if let [frame] = frames.as_slice()
            && let Some(url) = attr(*frame, "src")
        {
            if let Some(path) = url.strip_prefix("https://trengdft.st/tai/nhl/")
                && !path.starts_with(&kickoff.format("%Y-%m-%d/").to_string())
            {
                return players;
            }
            return crate::detail_html::event_page(game_id, &row.url, url, name.into())
                .into_iter()
                .collect();
        }
        return players;
    }
    if row.source_id == "iohit" && crate::event_policy::iohit_event_path(base.path()) {
        if doc
            .select("link[rel=canonical]")
            .first()
            .and_then(|node| attr(*node, "href"))
            != Some(row.url.as_str())
            || doc.select("h1").first().copied().map(clean_text).as_deref()
                != Some(row.title.as_str())
            || row.kickoff.is_none()
            || doc
                .select(".w-pill[data-ts]")
                .first()
                .and_then(|node| attr(*node, "data-ts"))
                .and_then(parse_kickoff)
                != row.kickoff
        {
            return players;
        }
        for template in doc.select("textarea.w-code") {
            let embed = HtmlDoc::parse(&text(template));
            for frame in embed.select("iframe[src]") {
                if let Some(url) = attr(frame, "src")
                    && let Some(player) =
                        crate::detail_html::event_page(game_id, &row.url, url, name.into())
                {
                    return vec![player];
                }
            }
        }
        return players;
    }
    let current_ihd = base.host_str() == Some("ccrackstreams.top");
    if current_ihd {
        let canonical = doc.select("link[rel=canonical]");
        let headings = doc.select("h1.match-title");
        let times = doc.select(".match-meta time.m-sport[datetime]");
        let ([link], [title], [time]) =
            (canonical.as_slice(), headings.as_slice(), times.as_slice())
        else {
            return players;
        };
        if attr(*link, "href") != Some(&row.url)
            || clean_text(*title) != row.title
            || row.kickoff.is_none()
            || attr(*time, "datetime").and_then(parse_kickoff) != row.kickoff
        {
            return players;
        }
    }
    for node in
        doc.select("iframe[src],a[href],button[data-url],input[type=hidden][id^=linkk][value]")
    {
        if current_ihd {
            break;
        }
        let Some(raw) = attr(node, "src")
            .or_else(|| attr(node, "data-url"))
            .or_else(|| attr(node, "value"))
            .or_else(|| attr(node, "href"))
        else {
            continue;
        };
        let Ok(url) = base.join(raw) else {
            continue;
        };
        if let Some(player) = crate::detail_html::event_page_at(
            game_id,
            &row.url,
            url.as_str(),
            format!("{name} · Server {}", players.len() + 1),
            kickoff,
        ) && seen.insert(url.to_string())
        {
            players.push(player);
        }
    }
    if current_ihd
        || base.host_str() == Some("ihdstreams.top")
            && doc
                .select(".match-title")
                .iter()
                .any(|heading| clean_text(*heading) == row.title)
    {
        for script in doc.select("script:not([src])") {
            let content = text(script);
            for encoded in
                cached_regex!(r#"\bvar\s+_(?:raw|e[12])\s*=\s*"([A-Za-z0-9+/]{1,512}={0,2})""#)
                    .unwrap()
                    .captures_iter(&content)
            {
                let Some(path) = STANDARD
                    .decode(&encoded[1])
                    .ok()
                    .and_then(|bytes| String::from_utf8(bytes).ok())
                else {
                    continue;
                };
                if !path.starts_with("/embed/")
                    || current_ihd
                        && path.split('/').nth(2) != row.source_id.strip_prefix("ihdstreams-")
                {
                    continue;
                }
                let Ok(url) = base.join(&path) else {
                    continue;
                };
                if url.origin() != base.origin() {
                    continue;
                }
                if let Some(player) = crate::detail_html::event_page(
                    game_id,
                    &row.url,
                    url.as_str(),
                    format!("{name} · Server {}", players.len() + 1),
                ) && seen.insert(url.to_string())
                {
                    players.push(player);
                }
            }
        }
    }
    players
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::SourceRegistry;

    #[test]
    fn mlbbite_reads_methstreams_league_pages() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let at = 1_794_744_000_000;
        let channel = r#"<a class="mq-game" href="/game/nfl-network-m" title="NFL Network Live Channel"><span class="mq-gtime"><span class="mq-dim">24/7</span></span><span class="mq-gteams"><span class="mq-club"><span>NFL Network Live Channel</span></span></span><span class="mq-go">Watch</span></a>"#;
        let nfl = format!(
            r#"<section class="mq-sched" aria-label="NFL schedule"><div class="mq-date"><h2 class="mq-datehd">24/7</h2><div class="mq-comp"><div class="mq-games">{channel}</div></div></div><div class="mq-date"><h2 class="mq-datehd"><em>Today</em> Sunday, November 15</h2><div class="mq-comp"><div class="mq-games"><a class="mq-game" href="/game/m-nfl-redzone-1115" title="NFL RedZone"><span class="mq-gtime"><time datetime="2026-11-15T16:00:00Z" data-at="1794758400" data-mode="clock">11:00 AM ET</time></span></a><a class="mq-game" href="/game/m-buffalo-bills-vs-new-york-jets-1115" title="Buffalo Bills vs New York Jets"><span class="mq-gtime"><time datetime="2026-11-15T18:00:00Z" data-at="1794765600" data-mode="clock">1:00 PM ET</time></span><span class="mq-gteams"><span class="mq-club"><span>Buffalo Bills</span></span><i class="mq-v">vs</i><span class="mq-club"><span>New York Jets</span></span></span><span class="mq-go">Watch</span></a></div></div></div></section>"#
        );
        let mut source = registry.get("mlbbite-nfl").unwrap().clone();
        source.url = "https://methstreams.ch/update/nfl".into();
        let result = events(&source, &nfl, at);
        assert_eq!(result.outcome, ListingOutcome::Parsed);
        let rows: Vec<_> = result
            .observations
            .iter()
            .map(|row| (row.url.as_str(), row.league, row.teams.clone(), row.kickoff))
            .collect();
        assert_eq!(
            rows,
            [(
                "https://methstreams.ch/game/m-buffalo-bills-vs-new-york-jets-1115",
                Some(League::Nfl),
                Some(["Buffalo Bills".into(), "New York Jets".into()]),
                Some(1_794_765_600_000)
            )]
        );

        let rally = r#"<section class="mq-sched" aria-label="F1 schedule"><div class="mq-date"><h2 class="mq-datehd">24/7</h2><div class="mq-comp"><div class="mq-games"><a class="mq-game" href="/game/rally-tv-m" title="Rally TV Live Channel"><span class="mq-gtime"><span class="mq-dim">24/7</span></span><span class="mq-gteams"><span class="mq-club"><span>Rally TV Live Channel</span></span></span><span class="mq-go">Watch</span></a></div></div></div></section>"#;
        let updating = r#"<section class="mq-sched" aria-label="MLB schedule"><p class="mq-note">The schedule is updating right now. Try a reload in a minute.</p></section>"#;
        for (id, url, body, outcome) in [
            (
                "mlbbite-motor-sports",
                "https://methstreams.ch/update/f1",
                rally,
                ListingOutcome::Empty,
            ),
            (
                "mlbbite-mlb",
                "https://methstreams.ch/update/mlb",
                updating,
                ListingOutcome::Empty,
            ),
            (
                "mlbbite-nba",
                "https://methstreams.ch/update/nba",
                "<main><h1>NBA Streams</h1></main>",
                ListingOutcome::ParserChanged,
            ),
        ] {
            let mut source = registry.get(id).unwrap().clone();
            source.url = url.into();
            assert_eq!(events(&source, body, at).outcome, outcome, "{id}");
        }
    }

    #[test]
    fn sportsurge_casa_home_keeps_each_sources_league_section() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let card = |path: &str, left: &str, right: &str| {
            format!(
                r#"<a target="_blank" href="{path}" class="modern-match-card"><div class="match-row"><div class="team-name team-left">{left}</div><div class="match-center"><div class="match-time">Match Started</div><span class="btn-live">Live Streams</span></div><div class="team-name team-right">{right}</div></div></a>"#
            )
        };
        let header = |name: &str| {
            format!(r#"<div class="league-header"><img src="/logo.png"><span>{name}</span></div>"#)
        };
        let home = [
            card("/NFL-Redzone-vs-Live/80832", "NFL Redzone", "Live"),
            header("Boxing"),
            card(
                "/Viddal-Riley-vs-Seydi-Coupe/81258",
                "Viddal Riley",
                "Seydi Coupe",
            ),
            header("tennis"),
            card(
                "/Nitto-ATP-Finals-vs-Tennis/68393",
                "Nitto ATP Finals",
                "Tennis",
            ),
            header("nhl"),
            card("/Maple-Leaf-vs-Oilers/74479", "Maple Leaf", "Oilers"),
            header("nfl"),
            card(
                "/Detroit-Lions-vs-New-England-Patriots/69871",
                "Detroit Lions",
                "New England Patriots",
            ),
            header("NCAA"),
            card(
                "/Boise-State-Broncos-vs-Oregon-State-Beavers/78915",
                "Boise State Broncos",
                "Oregon State Beavers",
            ),
            header("nba"),
            card(
                "https://hoofoot.is/Memphis-Grizzlies-vs-Brooklyn-Nets/75504",
                "Memphis Grizzlies",
                "Brooklyn Nets",
            ),
            card(
                "/Philadelphia-76ers-vs-Indiana-Pacers/75507",
                "Philadelphia 76ers",
                "Indiana Pacers",
            ),
        ]
        .concat();
        let home = format!(
            r#"<div class="my-2"><div class="div-main-box rounded-lg overflow-hidden">{home}</div></div>"#
        );
        let at = 1_794_744_000_000;
        for (id, expected) in [
            (
                "sportsurgei",
                vec![
                    ("/Detroit-Lions-vs-New-England-Patriots/69871", League::Nfl),
                    (
                        "/Boise-State-Broncos-vs-Oregon-State-Beavers/78915",
                        League::Ncaaf,
                    ),
                ],
            ),
            (
                "sportsurgei-nba",
                vec![("/Philadelphia-76ers-vs-Indiana-Pacers/75507", League::Nba)],
            ),
            (
                "sportsurgei-nhl",
                vec![("/Maple-Leaf-vs-Oilers/74479", League::Nhl)],
            ),
            ("sportsurgei-mlb", vec![]),
            (
                "sportsurgei-ufc",
                vec![("/Viddal-Riley-vs-Seydi-Coupe/81258", League::Boxing)],
            ),
        ] {
            let source = registry.get(id).unwrap();
            assert_eq!(source.url, "https://sportsurgez.st/", "{id}");
            let result = linked_cards(source, &home, at);
            let rows: Vec<_> = result
                .observations
                .iter()
                .map(|row| {
                    (
                        row.url.trim_start_matches("https://sportsurgez.st"),
                        row.league.unwrap(),
                    )
                })
                .collect();
            assert_eq!(rows, expected, "{id}");
            if expected.is_empty() {
                assert_eq!(result.outcome, ListingOutcome::Empty, "{id}");
            }
        }
        let boxing = format!(
            r#"<div class="div-main-box">{}{}</div>"#,
            header("Boxing"),
            card(
                "/Jake-Paul-vs-Cedric-Doumbe/80761",
                "Jake Paul",
                "Cedric Doumbe"
            )
        );
        let source = registry.get("sportsurgei-boxing").unwrap();
        assert_eq!(linked_cards(source, &boxing, at).observations.len(), 1);
    }

    #[test]
    fn foxtrend_reads_its_motorsport_board() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let source = registry.get("foxtrend").unwrap();
        assert_eq!(source.url, "https://foxtrend.fyi/F1");
        let channel = r#"<section class="tf-lg"><div class="tf-lgrows"><a class="tf-ev tf-evsolo" href="https://foxiy.st/event/rally-tv-m" target="_blank" rel="noopener noreferrer" title="Rally TV Live Channel"><span class="tf-evone"><span class="tf-evnm">Rally TV Live Channel</span></span><span class="tf-evmid"><span class="tf-allday">24/7</span></span></a></div></section>"#;
        assert_eq!(
            events(source, channel, 1_794_744_000_000).outcome,
            ListingOutcome::Empty
        );
        assert_eq!(
            events(
                source,
                "<main><h1>Motorsport</h1></main>",
                1_794_744_000_000
            )
            .outcome,
            ListingOutcome::ParserChanged
        );
    }
}
