use crate::{
    event_policy::valid_event_page_pair,
    html::{HtmlDoc, attr, clean_text, select, text},
    time::{digest, parse_kickoff},
    types::{League, ListingOutcome, ListingResult, ListingSource, Observation, ProviderEventRef},
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use url::Url;

pub(crate) const TREND_CATALOG: &str = "https://trend8.st/api/matches/all";
pub(crate) const NFL_CATALOG: &str =
    "https://nflstreams.org/wp-content/uploads/arenaflex/live-games.json";
pub(crate) const NFL_SCOREBOARD: &str =
    "https://nflstreams.org/wp-content/uploads/arenaflex/scoreboard.json";
pub(crate) const NFL_HOME: &str = "https://go2watch.st/nfl/";
pub(crate) const NFL_LIVE: &str = "https://go2watch.st/api/live/nfl";
pub(crate) const NFL_SCORES: &str = "https://go2watch.st/api/scoreboard/nfl";

#[derive(Deserialize)]
struct TrendSource {
    source: String,
    id: String,
}

#[derive(Deserialize)]
struct TrendMatch {
    id: String,
    title: String,
    category: String,
    date: i64,
    watch_url: String,
    sources: Vec<TrendSource>,
}

fn slug(value: &str) -> bool {
    cached_regex!(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
        .unwrap()
        .is_match(value)
}

pub(crate) fn trend_listing(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    let parsed = (|| {
        let events: Vec<TrendMatch> = serde_json::from_str(body).ok()?;
        if events.len() > 4000 {
            return None;
        }
        let mut ids = HashSet::new();
        let mut observations = Vec::new();
        let mut invalid_ids = false;
        for event in events {
            if !slug(&event.id) {
                invalid_ids = true;
                continue;
            }
            if !ids.insert(event.id.clone())
                || !(event.watch_url == format!("https://trend8.st/event/{}", event.id)
                    || event.watch_url == format!("https://rigiy.st/event/{}", event.id))
                || event.title.trim().is_empty()
                || event.sources.is_empty()
                || event.sources.len() > 24
                || event
                    .sources
                    .iter()
                    .any(|source| source.source.is_empty() || source.id.is_empty())
            {
                return None;
            }
            if event.date <= 0 {
                continue;
            }
            if !(946_684_800_000..=4_102_444_800_000).contains(&event.date) {
                return None;
            }
            if let Some(row) = crate::published::observation(
                source,
                event.watch_url,
                event.title,
                &event.category,
                Some(event.date),
                now,
            ) {
                observations.push(row);
            }
        }
        if ids.is_empty() && invalid_ids {
            None
        } else {
            Some(observations)
        }
    })();
    listing_result(parsed)
}

fn listing_result(observations: Option<Vec<Observation>>) -> ListingResult {
    match observations {
        None => ListingResult {
            observations: Vec::new(),
            outcome: ListingOutcome::ParserChanged,
        },
        Some(observations) => ListingResult {
            outcome: if observations.is_empty() {
                ListingOutcome::Empty
            } else {
                ListingOutcome::Parsed
            },
            observations,
        },
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct NflLink {
    #[serde(alias = "URL")]
    pub url: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct NflGame {
    pub espn_id: String,
    pub home: String,
    pub away: String,
    pub kickoff_ms: i64,
    pub links: Vec<NflLink>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct NflCatalog {
    #[serde(rename = "live_games")]
    pub games: Vec<NflGame>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct NflTeam {
    pub u: String,
    pub n: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct NflScoreboard {
    pub events: Vec<NflScoreEvent>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct NflScoreEvent {
    id: String,
    date: String,
    competitions: Vec<NflCompetition>,
}

#[derive(Clone, Deserialize, Serialize)]
struct NflCompetition {
    competitors: Vec<NflCompetitor>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct NflCompetitor {
    home_away: String,
    team: NflScoreTeam,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct NflScoreTeam {
    display_name: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct ScheduleLink {
    pub player: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Schedule {
    links: HashMap<String, Vec<ScheduleLink>>,
    slugs: HashMap<String, String>,
    link_appends: HashMap<String, String>,
    link_uri: String,
    link_uri_rpcs: Vec<String>,
}

impl Schedule {
    pub(crate) fn parse(body: &str) -> Result<Self, &'static str> {
        let parsed: Self = serde_json::from_str(body).map_err(|_| "parser-changed")?;
        if parsed.links.len() > 4000
            || parsed.link_uri.len() > 300
            || parsed.link_uri_rpcs != ["|LINK_NO|", "|PARAM|", "|PARAM2|"]
            || !parsed.link_uri.starts_with('/')
            || parsed.link_uri.starts_with("//")
            || parsed
                .links
                .values()
                .any(|links| links.len() > 64 || links.iter().any(|link| link.player.is_empty()))
        {
            return Err("parser-changed");
        }
        Ok(parsed)
    }

    fn players(&self, event_id: &str, event_url: &str) -> Option<Vec<String>> {
        let slug = self.slugs.get(event_id)?;
        let append = self.link_appends.get(event_id)?;
        if !self::slug(slug) || !self::slug(append) {
            return None;
        }
        let base = Url::parse(event_url).ok()?;
        let mut players = Vec::new();
        for (index, _) in self.links.get(event_id)?.iter().enumerate() {
            let path = self
                .link_uri
                .replace("|LINK_NO|", &(index + 1).to_string())
                .replace("|PARAM|", slug)
                .replace("|PARAM2|", append);
            let player = base.join(&path).ok()?;
            if !valid_event_page_pair(event_url, player.as_str()) {
                return None;
            }
            players.push(player.to_string());
        }
        Some(players)
    }
}

#[derive(Deserialize)]
pub(crate) struct ScheduleDeclaration {
    #[serde(rename = "scheduleData")]
    schedule_data: String,
    pub fetck_token: String,
    loaded_page: String,
    #[serde(rename = "tzOffSet")]
    tz_offset: i32,
}

impl ScheduleDeclaration {
    pub(crate) fn endpoint(&self, page: &str) -> Option<String> {
        if self.loaded_page != "schedule"
            || self.tz_offset != 0
            || self.fetck_token.is_empty()
            || self.fetck_token.len() > 1024
            || self
                .fetck_token
                .bytes()
                .any(|byte| byte < 32 || byte == 127)
            || !cached_regex!(r"^[A-Za-z0-9+/]{1,80}={0,2}$")
                .unwrap()
                .is_match(&self.schedule_data)
        {
            return None;
        }
        let base = Url::parse(page).ok()?;
        if !matches!(
            base.host_str(),
            Some("vipbox.ga" | "www.vipboxtv.st" | "strikeout.im" | "mlbbox.me")
        ) {
            return None;
        }
        Some(
            base.join(&format!("/schedule/{}/", self.schedule_data))
                .ok()?
                .to_string(),
        )
    }
}

pub(crate) fn schedule_declaration(body: &str) -> Option<ScheduleDeclaration> {
    let marker = cached_regex!(r"\b(?:const|let|var)\s+siteConfig\s*=\s*").unwrap();
    let at = marker.find(body)?.end();
    serde_json::Deserializer::from_str(&body[at..])
        .into_iter()
        .next()?
        .ok()
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub(crate) enum ApiListing {
    #[serde(rename = "wrestling-posts")]
    WrestlingPosts {
        posts: Vec<crate::wrestling_posts::WrestlingPost>,
    },
    #[serde(rename = "nflstreams-api")]
    Nfl {
        catalog: NflCatalog,
        teams: Vec<NflTeam>,
        scoreboard: NflScoreboard,
    },
    #[serde(rename = "schedule-api")]
    Schedule {
        listing_html: String,
        schedule: Schedule,
    },
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Publication {
    pub observation: Observation,
    pub players: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all_fields = "camelCase")]
pub(crate) enum ApiDetail {
    #[serde(rename = "wrestling-post-detail")]
    WrestlingPost {
        post: crate::wrestling_posts::WrestlingPost,
    },
    #[serde(rename = "nflstreams-api-detail")]
    Nfl { publication: Publication },
    #[serde(rename = "schedule-api-detail")]
    Schedule {
        publications: Vec<Publication>,
        html: String,
    },
    #[serde(rename = "livetv-api-detail")]
    LiveTv { html: String, feed: String },
}

pub(crate) fn parse_listing(source: &ListingSource, body: &str, now: i64) -> ListingResult {
    if source.family == "wrestling-post" {
        return listing_result(
            serde_json::from_str::<ApiListing>(body)
                .ok()
                .and_then(|listing| match listing {
                    ApiListing::WrestlingPosts { posts } => Some(
                        posts
                            .into_iter()
                            .filter(|post| {
                                post.observation.source_id == source.id
                                    && post.observation.kickoff.is_some_and(|at| {
                                        at >= now - 86_400_000 && at <= now + 7 * 86_400_000
                                    })
                            })
                            .map(|post| {
                                let mut observation = post.observation;
                                observation.observed_at = now;
                                observation
                            })
                            .collect(),
                    ),
                    _ => None,
                }),
        );
    }
    listing_result(
        publications(source, body, now)
            .map(|rows| rows.into_iter().map(|row| row.observation).collect()),
    )
}

pub(crate) fn nfl_team_url(value: &str) -> bool {
    cached_regex!(r"^https://(?:nflstreams\.org/teams/[a-z0-9]+(?:-[a-z0-9]+)*-live/|go2watch\.st/teams/[a-z0-9]+(?:-[a-z0-9]+)*-live-stream-online)$")
        .unwrap()
        .is_match(value)
}

pub(crate) fn publications(
    source: &ListingSource,
    body: &str,
    now: i64,
) -> Option<Vec<Publication>> {
    let listing: ApiListing = serde_json::from_str(body).ok()?;
    match listing {
        ApiListing::Nfl {
            catalog,
            teams,
            scoreboard,
        } if source.id == "nflstreams" => {
            if catalog.games.len() > 256 || teams.len() > 256 || scoreboard.events.len() > 256 {
                return None;
            }
            let mut ids = HashSet::new();
            let mut result = Vec::new();
            for game in catalog.games {
                if !cached_regex!(r"^[0-9]{5,12}$")
                    .unwrap()
                    .is_match(&game.espn_id)
                    || !ids.insert(game.espn_id.clone())
                    || game.home.trim().is_empty()
                    || game.away.trim().is_empty()
                    || game.home == game.away
                    || !(946_684_800_000..=4_102_444_800_000).contains(&game.kickoff_ms)
                    || game.links.len() > 24
                {
                    return None;
                }
                let candidates: Vec<_> = teams
                    .iter()
                    .filter(|team| team.n == game.home && nfl_team_url(&team.u))
                    .collect();
                if candidates.len() != 1 {
                    continue;
                }
                let url = &candidates[0].u;
                let events: Vec<_> = scoreboard
                    .events
                    .iter()
                    .filter(|event| event.id == game.espn_id)
                    .collect();
                let kickoff = if events.is_empty() {
                    game.kickoff_ms
                } else {
                    if events.len() != 1 || events[0].competitions.len() != 1 {
                        return None;
                    }
                    let competitors = &events[0].competitions[0].competitors;
                    if competitors.len() != 2
                        || competitors
                            .iter()
                            .filter(|team| {
                                team.home_away == "home" && team.team.display_name == game.home
                            })
                            .count()
                            != 1
                        || competitors
                            .iter()
                            .filter(|team| {
                                team.home_away == "away" && team.team.display_name == game.away
                            })
                            .count()
                            != 1
                    {
                        return None;
                    }
                    let at = parse_kickoff(&events[0].date)?;
                    if at.div_euclid(86_400_000) != game.kickoff_ms.div_euclid(86_400_000) {
                        continue;
                    }
                    at
                };
                let observation = Observation {
                    id: format!("nflstreams:{}", digest(url)),
                    source_id: source.id.clone(),
                    url: url.clone(),
                    title: format!("{} vs {}", game.away, game.home),
                    teams: Some([game.away, game.home]),
                    league: Some(League::Nfl),
                    kickoff: Some(kickoff),
                    ends_at: None,
                    raw_time: kickoff.to_string(),
                    observed_at: now,
                    parser_version: 3,
                    sport: None,
                    event_ref: Some(ProviderEventRef::Espn {
                        league: League::Nfl,
                        id: game.espn_id,
                    }),
                    legacy_id: None,
                    kickoff_lineage: None,
                };
                result.push(Publication {
                    observation,
                    players: game
                        .links
                        .into_iter()
                        .filter(|link| valid_event_page_pair(url, &link.url))
                        .map(|link| link.url)
                        .collect(),
                });
            }
            Some(result)
        }
        ApiListing::Schedule {
            listing_html,
            schedule,
        } if source.family == "vipbox" => {
            let doc = HtmlDoc::parse(&listing_html);
            let base = Url::parse(&source.url).ok()?;
            let mut result = Vec::new();
            let mut ids = HashSet::new();
            for node in doc.select("[data-bs-target],[data-target-id]") {
                let Some(id) = attr(node, "data-target-id")
                    .or_else(|| attr(node, "data-bs-target").and_then(|id| id.strip_prefix('#')))
                else {
                    continue;
                };
                if !cached_regex!(r"^[1-9][0-9]{0,19}$").unwrap().is_match(id) {
                    continue;
                }
                let anchor = if attr(node, "href").is_some() {
                    node
                } else {
                    *select(node, "a[href]").first()?
                };
                let url = base.join(attr(anchor, "href")?).ok()?;
                let Some(players) = schedule.players(id, url.as_str()) else {
                    continue;
                };
                let category = schedule.link_appends.get(id)?;
                let title = attr(anchor, "title")
                    .map(str::to_string)
                    .or_else(|| select(anchor, "h2").first().map(|node| clean_text(*node)))?;
                let Some(raw) = select(node, "[content]")
                    .first()
                    .and_then(|node| attr(*node, "content"))
                else {
                    continue;
                };
                let raw = if cached_regex!(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$")
                    .unwrap()
                    .is_match(raw)
                {
                    format!("{raw}Z")
                } else {
                    raw.to_string()
                };
                let Some(kickoff) = parse_kickoff(&raw) else {
                    continue;
                };
                if !ids.insert(id.to_string()) {
                    return None;
                }
                let title = if category == "wwe" {
                    let Some(title) = crate::wrestling_posts::show(&title) else {
                        continue;
                    };
                    title.to_string()
                } else {
                    title
                };
                let Some(mut observation) = crate::published::observation(
                    source,
                    url.to_string(),
                    title,
                    category,
                    Some(kickoff),
                    now,
                ) else {
                    continue;
                };
                observation.id = format!("{}:{id}", source.id);
                observation.raw_time = raw;
                result.push(Publication {
                    observation,
                    players,
                });
            }
            Some(result)
        }
        _ => None,
    }
}

pub(crate) fn same_publication(expected: &Observation, row: &Observation) -> bool {
    expected.id == row.id
        && expected.source_id == row.source_id
        && expected.url == row.url
        && expected.kickoff == row.kickoff
        && expected.teams == row.teams
        && expected.league == row.league
        && expected.event_ref == row.event_ref
}

pub(crate) enum NflTeams {
    Page(Vec<NflTeam>),
    Catalog(String),
}

pub(crate) fn nfl_declarations(html: &str) -> Option<NflTeams> {
    let doc = HtmlDoc::parse(html);
    let team_urls: Vec<_> = doc
        .select("link[rel='preload'][href]")
        .iter()
        .filter_map(|node| attr(*node, "href"))
        .filter(|value| nfl_team_catalog_url(value))
        .collect();
    let scripts = doc
        .select("script")
        .iter()
        .map(|node| text(*node))
        .collect::<Vec<_>>()
        .join("\n");
    let normalized = scripts.replace("\\/", "/");
    if normalized.contains(r#"feed:"/api/live/nfl""#)
        && normalized.contains(r#"scoreboardUrl:"/api/scoreboard/nfl""#)
    {
        let base = Url::parse(NFL_HOME).ok()?;
        let mut seen = HashSet::new();
        let mut teams = Vec::new();
        for card in doc.select("a.single_club_item[href]") {
            let Some(title) = select(card, ".club_title").first().copied() else {
                continue;
            };
            let n = clean_text(title);
            let Ok(team) = base.join(attr(card, "href").unwrap_or_default()) else {
                continue;
            };
            if !n.is_empty()
                && team.origin() == base.origin()
                && nfl_team_url(team.as_str())
                && seen.insert((n.clone(), team.clone()))
            {
                teams.push(NflTeam { u: team.into(), n });
            }
        }
        return (!teams.is_empty()).then_some(NflTeams::Page(teams));
    }
    (team_urls.len() == 1
        && normalized.contains(NFL_CATALOG)
        && normalized.contains(NFL_SCOREBOARD))
    .then(|| NflTeams::Catalog(team_urls[0].to_string()))
}

pub(crate) fn nfl_team_catalog_url(value: &str) -> bool {
    let prefix = "https://nflstreams.org/wp-content/uploads/arenaflex/teams.json";
    value == prefix
        || value
            .strip_prefix(&format!("{prefix}?v="))
            .is_some_and(|version| {
                cached_regex!(r"^[a-zA-Z0-9-]{1,80}$")
                    .unwrap()
                    .is_match(version)
            })
}

pub(crate) fn shared_catalog_url(value: &str) -> bool {
    if matches!(
        value,
        TREND_CATALOG
            | NFL_CATALOG
            | NFL_SCOREBOARD
            | NFL_LIVE
            | NFL_SCORES
            | crate::listing_json::SPORTSBITE_MATCHES
            | crate::listing_json::SPORTSBITE_BOARD
    ) || nfl_team_catalog_url(value)
    {
        return true;
    }
    Url::parse(value).is_ok_and(|url| {
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(
                url.host_str(),
                Some("vipbox.ga" | "www.vipboxtv.st" | "strikeout.im" | "mlbbox.me")
            )
            && cached_regex!(r"^/schedule/[A-Za-z0-9+/]{1,80}={0,2}/$")
                .unwrap()
                .is_match(url.path())
    })
}

pub(crate) fn livetv_form(url: &str, html: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("livetv.sx")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return None;
    }
    let path = cached_regex!(r"^/enx/eventinfo/([1-9][0-9]{0,19})_[a-z0-9_]*/$")
        .unwrap()
        .captures(parsed.path())?;
    let calls =
        cached_regex!(r#"\brenewlinks2\(\s*([1-9][0-9]{0,19})\s*,\s*['"]en['"]\s*,\s*false\s*\)"#)
            .unwrap();
    calls
        .captures_iter(html)
        .any(|call| call[1] == path[1])
        .then(|| format!("eid={}&lng=en", &path[1]))
}
