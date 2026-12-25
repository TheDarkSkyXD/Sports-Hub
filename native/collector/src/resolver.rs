use crate::{
    detail_json::{compatible_json_players, livesportpro_publication, resolved_json_players},
    listing_json::{
        LiveSportProEvent, StreamRef, TvappCategory, catalog_participants, component,
        valid_livesportpro_event,
    },
    time::{digest, player_id},
    types::{CandidateLocator, League, Observation, ResolvedPlayer},
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReadRequest {
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveFailure {
    pub name: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_error_id: Option<u32>,
}

impl ResolveFailure {
    fn parser_changed() -> Self {
        Self {
            name: "Error".into(),
            message: "parser-changed".into(),
            read_error_id: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum ResolveAction {
    ReadBatch {
        requests: Vec<ReadRequest>,
        abort_siblings_on_failure: bool,
    },
    Done {
        players: Vec<ResolvedPlayer>,
    },
    Failed {
        error: ResolveFailure,
    },
}

pub(crate) fn label_combat_players(observation: &Observation, players: &mut [ResolvedPlayer]) {
    if !matches!(observation.league, Some(League::Ufc | League::Boxing)) {
        return;
    }
    if let Some(segment) = crate::pipeline::matching::combat_card_title(&observation.title).1 {
        for player in players {
            player.label = format!("{} · {segment}", player.label);
        }
    }
}

#[derive(Clone)]
enum Stage {
    Done,
    TvappCatalog,
    LiveSportPro {
        event_id: String,
        publication: Box<crate::identity::Publication>,
        refs: Vec<StreamRef>,
        offset: usize,
    },
}

pub struct Resolver {
    game_id: String,
    observation: Observation,
    stage: Stage,
    players: Vec<ResolvedPlayer>,
    keys: HashMap<String, usize>,
    first_failure: Option<ResolveFailure>,
}

impl Resolver {
    pub(crate) fn label_action(&self, action: &mut ResolveAction) {
        if let ResolveAction::Done { players } = action {
            label_combat_players(&self.observation, players);
        }
    }
    pub(crate) fn for_source(
        game_id: &str,
        row: &Observation,
        body: &str,
        registry: &crate::registry::SourceRegistry,
    ) -> (Self, ResolveAction) {
        if matches!(
            row.source_id.as_str(),
            "tvapp"
                | "tvapp-nba"
                | "tvapp-nhl"
                | "tvapp-mlb"
                | "livesportpro"
                | "sportsbite"
                | "sportsfeed24"
        ) {
            return Self::begin(game_id, row, body);
        }
        let players = compatible_json_players(game_id, row, body)
            .or_else(|| crate::detail_html::resolved_html_players(game_id, row, body))
            .or_else(|| crate::detail_html::compatible_html_players(game_id, row, body, registry))
            .unwrap_or_default();
        (Self::new(game_id, row), ResolveAction::Done { players })
    }

    fn new(game_id: &str, observation: &Observation) -> Self {
        Self {
            game_id: game_id.into(),
            observation: observation.clone(),
            stage: Stage::Done,
            players: vec![],
            keys: HashMap::new(),
            first_failure: None,
        }
    }

    pub fn begin(game_id: &str, observation: &Observation, body: &str) -> (Self, ResolveAction) {
        let mut state = Self::new(game_id, observation);
        match observation.source_id.as_str() {
            "tvapp" | "tvapp-nba" | "tvapp-nhl" | "tvapp-mlb" => {
                let compatible =
                    compatible_json_players(game_id, observation, body).unwrap_or_default();
                if observation.teams.is_none()
                    || observation.kickoff.is_none()
                    || compatible.len() != 1
                {
                    return (state, ResolveAction::Done { players: vec![] });
                }
                state.stage = Stage::TvappCatalog;
                (
                    state,
                    ResolveAction::ReadBatch {
                        requests: vec![ReadRequest {
                            url: crate::listing_json::TVAPP_CATALOG.into(),
                        }],
                        abort_siblings_on_failure: false,
                    },
                )
            }
            "livesportpro" => {
                let Ok(event) = serde_json::from_str::<LiveSportProEvent>(body) else {
                    return (
                        state,
                        ResolveAction::Failed {
                            error: ResolveFailure::parser_changed(),
                        },
                    );
                };
                if !valid_livesportpro_event(&event) {
                    return (
                        state,
                        ResolveAction::Failed {
                            error: ResolveFailure::parser_changed(),
                        },
                    );
                }
                let Some(publication) = livesportpro_publication(&event, observation) else {
                    return (state, ResolveAction::Done { players: vec![] });
                };
                let refs = event.sources;
                if refs.len() > 24
                    || refs
                        .iter()
                        .map(|reference| format!("{}/{}", reference.source, reference.id))
                        .collect::<HashSet<_>>()
                        .len()
                        != refs.len()
                {
                    return (
                        state,
                        ResolveAction::Failed {
                            error: ResolveFailure::parser_changed(),
                        },
                    );
                }
                state.stage = Stage::LiveSportPro {
                    event_id: event.id,
                    publication: Box::new(publication),
                    refs,
                    offset: 0,
                };
                let action = state.action();
                (state, action)
            }
            _ => match resolved_json_players(game_id, observation, body) {
                Some(Ok(players)) => (state, ResolveAction::Done { players }),
                Some(Err(_)) => (
                    state,
                    ResolveAction::Failed {
                        error: ResolveFailure::parser_changed(),
                    },
                ),
                None => (
                    state,
                    ResolveAction::Done {
                        players: compatible_json_players(game_id, observation, body)
                            .unwrap_or_default(),
                    },
                ),
            },
        }
    }

    pub fn action(&self) -> ResolveAction {
        match &self.stage {
            Stage::Done => self.completed(),
            Stage::TvappCatalog => unreachable!("begin supplies the catalog URL"),
            Stage::LiveSportPro { refs, offset, .. } => {
                if *offset >= refs.len() {
                    return self.completed();
                }
                let mut requests = Vec::new();
                for reference in refs.iter().skip(*offset).take(4) {
                    let Some(url) = stream_api_url(reference) else {
                        return ResolveAction::Failed {
                            error: ResolveFailure::parser_changed(),
                        };
                    };
                    requests.push(ReadRequest { url });
                }
                ResolveAction::ReadBatch {
                    requests,
                    abort_siblings_on_failure: false,
                }
            }
        }
    }

    pub fn requires_stream_validation(&self, request_index: usize) -> Result<bool, String> {
        let (count, needs_validation) = match &self.stage {
            Stage::TvappCatalog => (1, false),
            Stage::LiveSportPro { refs, offset, .. } => {
                (refs.len().saturating_sub(*offset).min(4), true)
            }
            Stage::Done => return Err("collector resolver has no pending reads".into()),
        };
        if request_index >= count {
            return Err("collector resolver request index is out of range".into());
        }
        Ok(needs_validation)
    }

    pub fn advance(&mut self, responses: Vec<Result<String, ResolveFailure>>) -> ResolveAction {
        let stage = std::mem::replace(&mut self.stage, Stage::Done);
        let expected = match &stage {
            Stage::TvappCatalog => 1,
            Stage::LiveSportPro { refs, offset, .. } => refs.len().saturating_sub(*offset).min(4),
            Stage::Done => {
                return ResolveAction::Failed {
                    error: ResolveFailure::parser_changed(),
                };
            }
        };
        if responses.len() != expected {
            return ResolveAction::Failed {
                error: ResolveFailure::parser_changed(),
            };
        }
        if matches!(stage, Stage::TvappCatalog)
            && let Some(error) = responses
                .iter()
                .find_map(|response| response.as_ref().err())
        {
            return ResolveAction::Failed {
                error: error.clone(),
            };
        }
        let bodies: Vec<String> = responses
            .into_iter()
            .map(|response| match response {
                Ok(body) => body,
                Err(error) => {
                    self.first_failure.get_or_insert(error);
                    String::new()
                }
            })
            .collect();
        let next = match stage {
            Stage::TvappCatalog => self.catalog_response(&bodies[0]),
            Stage::LiveSportPro {
                event_id,
                publication,
                refs,
                offset,
            } => self.stream_responses(event_id, publication, refs, offset, &bodies),
            Stage::Done => unreachable!(),
        };
        match next {
            Ok(Some(stage)) => {
                self.stage = stage;
                self.action()
            }
            Ok(None) => self.completed(),
            Err(error) => ResolveAction::Failed { error },
        }
    }

    fn completed(&self) -> ResolveAction {
        if self.players.is_empty()
            && let Some(error) = &self.first_failure
        {
            ResolveAction::Failed {
                error: error.clone(),
            }
        } else {
            ResolveAction::Done {
                players: self.players.clone(),
            }
        }
    }

    fn catalog_response(&mut self, body: &str) -> Result<Option<Stage>, ResolveFailure> {
        let catalog = TvappCatalog::parse(body, Some(&self.observation.url))
            .map_err(|_| ResolveFailure::parser_changed())?;
        let Some(event) = catalog.event(&self.observation.url, |identity| {
            identity.title == self.observation.title
                && Some(identity.kickoff) == self.observation.kickoff
                && self.observation.teams.as_ref() == Some(&identity.teams)
                && crate::identity::compare_observation(&self.observation, &identity.publication())
                    == crate::identity::Comparison::Matches
        }) else {
            return Ok(None);
        };
        for reference in &event.sources {
            for stream_no in (1..=6).filter(|number| {
                tvapp_player_url(reference, *number, &self.observation.url).is_some()
            }) {
                let key = format!("{}:{}:{}", reference.source, reference.id, stream_no);
                let identity = serde_json::to_string(&(&self.game_id, &self.observation.url, &key))
                    .expect("string identity");
                self.players.push(ResolvedPlayer {
                    id: format!("tvapp:{}", digest(&identity)),
                    label: format!("TVApp · Premium {} HD", self.players.len() + 1),
                    locator: CandidateLocator::Tvapp {
                        expected_event: None,
                        game_id: self.game_id.clone(),
                        event_url: self.observation.url.clone(),
                        source: reference.source.clone(),
                        source_id: reference.id.clone(),
                        stream_no,
                        kickoff: self.observation.kickoff.expect("validated at begin"),
                        title: self.observation.title.clone(),
                        teams: self.observation.teams.clone().expect("validated at begin"),
                    },
                });
            }
        }
        Ok(None)
    }

    fn stream_responses(
        &mut self,
        event_id: String,
        publication: Box<crate::identity::Publication>,
        refs: Vec<StreamRef>,
        offset: usize,
        bodies: &[String],
    ) -> Result<Option<Stage>, ResolveFailure> {
        for (reference, body) in refs.iter().skip(offset).zip(bodies) {
            let rows: Vec<serde_json::Value> = match serde_json::from_str(body) {
                Ok(rows) => rows,
                Err(_) => {
                    self.first_failure
                        .get_or_insert_with(ResolveFailure::parser_changed);
                    continue;
                }
            };
            if rows.len() > 100 {
                self.first_failure
                    .get_or_insert_with(ResolveFailure::parser_changed);
                continue;
            }
            for value in rows {
                let Ok(row) = serde_json::from_value::<CatalogStream>(value) else {
                    self.first_failure
                        .get_or_insert_with(ResolveFailure::parser_changed);
                    continue;
                };
                if reference.source == "scl:iframe" {
                    if let Some(player) =
                        streamcenter_reference(&self.game_id, &self.observation, reference, &row)
                    {
                        if !self.keys.contains_key(&player.id) {
                            self.keys.insert(player.id.clone(), self.players.len());
                            self.players.push(player);
                        }
                    } else {
                        self.first_failure
                            .get_or_insert_with(ResolveFailure::parser_changed);
                    }
                    continue;
                }
                if !(1..=100).contains(&row.stream_no)
                    || url::Url::parse(&row.embed_url).is_err()
                    || row.id != reference.id
                    || !valid_stream_source(reference, row.source.as_deref())
                {
                    self.first_failure
                        .get_or_insert_with(ResolveFailure::parser_changed);
                    continue;
                }
                if !valid_stream_target(
                    &self.observation.source_id,
                    reference,
                    row.stream_no,
                    &row.embed_url,
                    &self.game_id,
                    &publication,
                ) {
                    continue;
                }
                let key = format!("{}:{}:{}", reference.source, reference.id, row.stream_no);
                let identity = serde_json::to_string(&(
                    &self.game_id,
                    &self.observation.source_id,
                    &event_id,
                    &reference.source,
                    &reference.id,
                    row.stream_no,
                ))
                .expect("string identity");
                let player = ResolvedPlayer {
                    id: player_id("catalog-stream", &identity),
                    label: if reference.source == "ppv:s" {
                        crate::livesportpro::label(&reference.id)
                    } else {
                        format!("LiveSportPro · {} {}", reference.source, row.stream_no)
                    },
                    locator: CandidateLocator::CatalogStream {
                        expected_event: None,
                        game_id: self.game_id.clone(),
                        source: self.observation.source_id.clone(),
                        event_url: self.observation.url.clone(),
                        event_id: event_id.clone(),
                        source_name: reference.source.clone(),
                        source_id: reference.id.clone(),
                        stream_no: row.stream_no,
                        kickoff: publication.kickoff.expect("catalog event has a date"),
                        title: publication.title.clone(),
                        teams: publication.teams.clone(),
                    },
                };
                if let Some(index) = self.keys.get(&key) {
                    self.players[*index] = player;
                } else {
                    self.keys.insert(key, self.players.len());
                    self.players.push(player);
                }
            }
        }
        let next = offset + bodies.len();
        if next >= refs.len() {
            Ok(None)
        } else {
            Ok(Some(Stage::LiveSportPro {
                event_id,
                publication,
                refs,
                offset: next,
            }))
        }
    }
}

fn streamcenter_reference(
    game_id: &str,
    observation: &Observation,
    reference: &StreamRef,
    row: &CatalogStream,
) -> Option<ResolvedPlayer> {
    let (league, event_id, _) = crate::listing_json::streamcenter_event_identity(&reference.id)?;
    let prefix = crate::pipeline::matching::league_name(league);
    if game_id != format!("{prefix}-{event_id}")
        || observation.league != Some(league)
        || row.source.as_deref() != Some("streamcenter")
        || !(1..=100).contains(&row.stream_no)
        || !cached_regex!(
            r"^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$"
        )
        .unwrap()
        .is_match(&row.id)
        || !cached_regex!(r"^https://(?:streame\.center|streamec\.st)/embed/ch[0-9]{1,4}\.php$")
            .unwrap()
            .is_match(&row.embed_url)
    {
        return None;
    }
    Some(ResolvedPlayer {
        id: format!("streamcenter-{event_id}-{}", row.id),
        label: "LiveSportPro · Streamcenter".into(),
        locator: CandidateLocator::Streamcenter {
            event_id: event_id.into(),
            link_id: row.id.clone(),
            league: Some(league),
        },
    })
}

pub fn valid_stream_response(body: &str) -> bool {
    serde_json::from_str::<Vec<serde_json::Value>>(body)
        .ok()
        .is_some_and(|rows| rows.len() <= 100)
}

pub(crate) fn valid_stream_source(reference: &StreamRef, actual: Option<&str>) -> bool {
    let expected = if reference.source == "ppv:s" {
        Some("ppv")
    } else if reference.source.starts_with("sp:") {
        Some("streamed")
    } else {
        None
    };
    expected.is_none_or(|expected| actual == Some(expected))
}

#[derive(Deserialize)]
struct TvappDetail {
    id: String,
    title: String,
    category: TvappCategory,
    date: i64,
    teams: Option<crate::listing_json::Teams>,
    sources: Vec<TvappSource>,
}

#[derive(Deserialize, Serialize)]
struct TvappSource {
    source: String,
    id: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    urls: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TvappIdentity {
    category: TvappCategory,
    watch_url: String,
    title: String,
    teams: [String; 2],
    kickoff: i64,
    sources: Vec<TvappSource>,
}

impl TvappDetail {
    fn identity(self) -> Option<TvappIdentity> {
        if self.id.is_empty()
            || self.title.is_empty()
            || self.date < 946_684_800_000
            || self.date >= 4_102_444_800_000
            || self
                .teams
                .as_ref()
                .is_some_and(|teams| teams.home.name.is_empty() || teams.away.name.is_empty())
            || self.sources.len() > 32
            || self
                .sources
                .iter()
                .any(|reference| !tvapp_reference(reference))
        {
            return None;
        }
        if self.category == TvappCategory::Unsupported {
            return None;
        }
        let title = self.title.split_whitespace().collect::<Vec<_>>().join(" ");
        let structured = self.teams.map(|teams| {
            [
                teams.home.name.trim().to_string(),
                teams.away.name.trim().to_string(),
            ]
        });
        let teams = catalog_participants(&title, structured)?;
        let slug = crate::listing_json::tvapp_slug(&self.id)?;
        Some(TvappIdentity {
            category: self.category,
            watch_url: format!("https://tvapp1.pk/watch/{slug}"),
            title,
            teams,
            kickoff: self.date,
            sources: self.sources,
        })
    }
}

impl TvappIdentity {
    fn publication(&self) -> crate::identity::Publication {
        use crate::types::Sport;
        let sport = match self.category {
            TvappCategory::AmericanFootball => Some(Sport::Football),
            TvappCategory::Basketball => Some(Sport::Basketball),
            TvappCategory::Hockey => Some(Sport::Hockey),
            TvappCategory::Baseball => Some(Sport::Baseball),
            TvappCategory::Unsupported => None,
        };
        crate::identity::Publication {
            title: self.title.clone(),
            teams: Some(self.teams.clone()),
            kickoff: Some(self.kickoff),
            sport,
            category: None,
            league: None,
            event_ref: None,
            session_ref: None,
        }
    }
}

pub(crate) fn tvapp_identity(value: serde_json::Value) -> Option<TvappIdentity> {
    serde_json::from_value::<TvappDetail>(value)
        .ok()?
        .identity()
}

pub(crate) struct TvappCatalog(HashMap<String, Vec<TvappIdentity>>);

impl TvappCatalog {
    pub(crate) fn parse(body: &str, only: Option<&str>) -> Result<Self, &'static str> {
        let rows: Vec<serde_json::Value> =
            serde_json::from_str(body).map_err(|_| "TVApp catalog changed")?;
        let mut events = HashMap::<String, Vec<TvappIdentity>>::new();
        for row in rows {
            if let Some(watch) = only
                && row["id"].as_str().and_then(crate::listing_json::tvapp_slug)
                    != watch.strip_prefix("https://tvapp1.pk/watch/")
            {
                continue;
            }
            if let Some(event) = tvapp_identity(row) {
                events
                    .entry(event.watch_url.clone())
                    .or_default()
                    .push(event);
            }
        }
        Ok(Self(events))
    }

    fn event(
        &self,
        watch: &str,
        accepts: impl Fn(&TvappIdentity) -> bool,
    ) -> Option<&TvappIdentity> {
        let mut matches = self.0.get(watch)?.iter().filter(|event| accepts(event));
        let event = matches.next()?;
        let mut seen = HashSet::new();
        (matches.next().is_none()
            && event
                .sources
                .iter()
                .all(|row| seen.insert((&row.source, &row.id))))
        .then_some(event)
    }
}

pub(crate) fn tvapp_playback(
    locator: &CandidateLocator,
    catalog: &TvappCatalog,
) -> Result<String, &'static str> {
    use crate::identity::{Comparison, compare_evidence, compare_publication};
    use crate::types::Sport;
    let CandidateLocator::Tvapp {
        game_id,
        event_url,
        title,
        teams,
        kickoff,
        source,
        source_id,
        stream_no,
        expected_event,
    } = locator
    else {
        return Err("Unsupported TVApp watch page");
    };
    let event = catalog
        .event(event_url, |row| {
            if row.kickoff != *kickoff {
                return false;
            }
            let publication = row.publication();
            if let Some(expected) = expected_event {
                return compare_publication(expected, &publication) == Comparison::Matches;
            }
            let sport = match game_id.split('-').next() {
                Some("mlb") => Sport::Baseball,
                Some("nhl") => Sport::Hockey,
                Some("nba" | "wnba") => Sport::Basketball,
                _ => Sport::Football,
            };
            row.title == *title
                && row.teams == *teams
                && compare_evidence(
                    &crate::identity::Publication {
                        sport: Some(sport),
                        ..publication.clone()
                    },
                    &publication,
                ) == Comparison::Matches
        })
        .ok_or("TVApp matchup changed")?;
    let reference = event
        .sources
        .iter()
        .find(|row| row.source == *source && row.id == *source_id)
        .ok_or("TVApp matchup changed")?;
    tvapp_player_url(reference, *stream_no, event_url).ok_or("TVApp selected stream changed")
}

fn tvapp_reference(reference: &TvappSource) -> bool {
    static SOURCE: OnceLock<Regex> = OnceLock::new();
    static ID: OnceLock<Regex> = OnceLock::new();
    SOURCE
        .get_or_init(|| Regex::new(r"^[a-z0-9-]{1,32}$").unwrap())
        .is_match(&reference.source)
        && ID
            .get_or_init(|| Regex::new(r"^[a-zA-Z0-9_-]{1,120}$").unwrap())
            .is_match(&reference.id)
}

// Ultra runs inside the watch page. Nova numbers HTTPS players in publication order.
fn tvapp_player_url(reference: &TvappSource, stream_no: u32, watch: &str) -> Option<String> {
    match reference.source.as_str() {
        "ultra" => (stream_no == 1
            && cached_regex!(r"^[0-9]{1,12}$").unwrap().is_match(&reference.id))
        .then(|| watch.to_string()),
        "nova" => reference
            .urls
            .iter()
            .filter(|url| url.starts_with("https://"))
            .take(6)
            .nth(usize::try_from(stream_no.checked_sub(1)?).ok()?)
            .filter(|url| {
                cached_regex!(r"^https://taifood-blog\.asia/embed/(?:nfl|cfb|cfl|nba|cbb|wnba|nhl|mlb)/[0-9]{4}-[0-9]{2}-[0-9]{2}/[a-z0-9]+-[a-z0-9]+$")
                    .unwrap()
                    .is_match(url)
            })
            .cloned(),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogStream {
    pub id: String,
    pub stream_no: u32,
    pub embed_url: String,
    pub source: Option<String>,
    pub relay_url: Option<String>,
}

pub(crate) fn valid_stream_reference(source: &str, id: &str) -> bool {
    static SOURCE: OnceLock<Regex> = OnceLock::new();
    static ID: OnceLock<Regex> = OnceLock::new();
    SOURCE
        .get_or_init(|| Regex::new(r"^[a-z][a-z0-9:-]{0,39}$").unwrap())
        .is_match(source)
        && ID
            .get_or_init(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_/-]{0,159}$").unwrap())
            .is_match(id)
        && !id.contains("//")
        && !id.contains("..")
}

pub(crate) fn stream_api_url(reference: &StreamRef) -> Option<String> {
    if !valid_stream_reference(&reference.source, &reference.id) {
        return None;
    }
    Some(format!(
        "https://api.kultsport.com/api/stream/{}/{}",
        component(&reference.source),
        component(&reference.id)
    ))
}

pub(crate) fn valid_stream_target(
    variant: &str,
    reference: &StreamRef,
    number: u32,
    value: &str,
    game_id: &str,
    publication: &crate::identity::Publication,
) -> bool {
    if value.starts_with("https://taifood-blog.asia/") {
        if variant != "livesportpro"
            || reference.source != "ppv:s"
            || number != 1
            || value != format!("https://taifood-blog.asia/embed/{}", reference.id)
        {
            return false;
        }
        let id = reference.id.strip_suffix("_540p").unwrap_or(&reference.id);
        return publication
            .league
            .zip(publication.kickoff)
            .is_some_and(|(league, kickoff)| {
                crate::wrestling::dated_ppv_route(id, league, kickoff)
                    || crate::livesportpro::matches_feed(&reference.id, game_id, publication)
            });
    }
    valid_stream_route(variant, reference, number, value)
}

pub(crate) fn valid_stream_route(
    variant: &str,
    reference: &StreamRef,
    number: u32,
    value: &str,
) -> bool {
    if !(1..=100).contains(&number) {
        return false;
    }
    if variant == "piratecat" {
        return matches!(reference.source.as_str(), "home" | "away")
            && reference.id == value
            && crate::listing_json::piratecat_player_url(value, &format!("ch{number:02}"))
                .is_some_and(|(url, _)| url == value);
    }
    if variant != "livesportpro" {
        return false;
    }
    let Ok(url) = url::Url::parse(value) else {
        return false;
    };
    if url.as_str() != value
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let host = url.host_str().unwrap_or_default();
    if host == "embed.st" {
        return url.path()
            == format!(
                "/embed/{}/{}/{}",
                reference
                    .source
                    .strip_prefix("sp:")
                    .unwrap_or(&reference.source),
                reference.id,
                number
            );
    }
    if host == "embedindia.st" {
        return reference.source == "ppv:s" && url.path() == format!("/embed/{}", reference.id);
    }
    if host == "taifood-blog.asia" {
        return reference.source == "ppv:s"
            && cached_regex!(r"^(?:wwe|tna|aew)/\d{4}-\d{2}-\d{2}$")
                .unwrap()
                .is_match(&reference.id)
            && url.path() == format!("/embed/{}", reference.id);
    }
    static HOST: OnceLock<Regex> = OnceLock::new();
    static PATH: OnceLock<Regex> = OnceLock::new();
    HOST.get_or_init(|| Regex::new(r"^lb\d{1,3}\.strmd\.st$").unwrap()).is_match(host)
        && PATH.get_or_init(|| Regex::new(r"^/secure/[A-Za-z0-9_-]{16,160}/(ingest|hotel)/stream/[a-zA-Z0-9_-]{1,100}/[1-9]\d{0,2}/playlist\.m3u8$").unwrap())
            .captures(url.path()).is_some_and(|matched| &matched[1] == "ingest" || reference.source == "sp:hotel")
}

#[cfg(test)]
mod tests {
    #[test]
    fn invalid_catalog_rows_cannot_drop_valid_stream_one_hundred() {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/collector-parity.json"
        ))
        .unwrap();
        let input = golden["inputs"]["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "livesportpro")
            .unwrap();
        let observation: Observation = serde_json::from_value(
            golden["expected"]["listings"]["livesportpro"]["enriched"].clone(),
        )
        .unwrap();
        let event: LiveSportProEvent =
            serde_json::from_str(input["detail"].as_str().unwrap()).unwrap();
        let (mut resolver, _) =
            Resolver::begin("401892458", &observation, input["detail"].as_str().unwrap());
        let body=serde_json::json!([
            {"id":"2123","source":"streamed","streamNo":100,"embedUrl":"https://embed.st/embed/golf/2123/100"},
            {"id":"2123","source":"streamed","streamNo":101,"embedUrl":"https://embed.st/embed/golf/2123/101"},
            {"id":"2123","source":"streamed","streamNo":"broken","embedUrl":"https://embed.st/embed/golf/2123/1"}
        ]).to_string();
        assert!(
            valid_stream_response(&body),
            "row admission belongs to the resolver, so one invalid row cannot abort valid siblings"
        );
        resolver
            .stream_responses(
                event.id.clone(),
                Box::new(event.publication().unwrap()),
                vec![StreamRef {
                    source: "sp:golf".into(),
                    id: "2123".into(),
                }],
                0,
                &[body],
            )
            .unwrap();
        assert_eq!(resolver.players.len(), 1);
        assert!(matches!(
            &resolver.players[0].locator,
            CandidateLocator::CatalogStream { stream_no: 100, .. }
        ));
    }

    fn tvapp_case() -> (serde_json::Value, Observation) {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/collector-parity.json"
        ))
        .unwrap();
        let input = golden["inputs"]["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "tvapp")
            .unwrap()
            .clone();
        let observation =
            serde_json::from_value(golden["expected"]["listings"]["tvapp"]["enriched"].clone())
                .unwrap();
        (input, observation)
    }

    #[test]
    fn tvapp_catalog_sources_become_their_published_players() {
        let (input, observation) = tvapp_case();
        let detail = input["detail"].as_str().unwrap();
        let (mut resolver, action) = Resolver::begin("ncaaf-401858472", &observation, detail);
        assert_eq!(
            action,
            ResolveAction::ReadBatch {
                requests: vec![ReadRequest {
                    url: crate::listing_json::TVAPP_CATALOG.into()
                }],
                abort_siblings_on_failure: false,
            }
        );
        let mut catalog: serde_json::Value = serde_json::from_str(
            input["reads"][crate::listing_json::TVAPP_CATALOG]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        catalog[1]["sources"][1]["urls"] = serde_json::json!([
            "http://taifood-blog.asia/embed/cfb/2026-11-14/miss-ou",
            "https://other.example/embed/cfb/2026-11-14/miss-ou",
            "https://taifood-blog.asia/embed/cfb/2026-11-14/miss-ou"
        ]);
        let ResolveAction::Done { players } = resolver.advance(vec![Ok(catalog.to_string())])
        else {
            panic!("TVApp resolves from its catalog alone");
        };
        let published: Vec<_> = players
            .iter()
            .map(|player| match &player.locator {
                CandidateLocator::Tvapp {
                    source,
                    source_id,
                    stream_no,
                    ..
                } => (
                    player.label.as_str(),
                    source.as_str(),
                    source_id.as_str(),
                    *stream_no,
                ),
                _ => panic!("TVApp players keep catalog ownership"),
            })
            .collect();
        assert_eq!(
            published,
            [
                ("TVApp · Premium 1 HD", "ultra", "32003", 1),
                ("TVApp · Premium 2 HD", "nova", "32003", 2)
            ]
        );

        catalog[1]["sources"] = serde_json::json!([
            {"source":"ultra","id":"ole-miss"},
            {"source":"nova","id":"32003","urls":["https://taifood-blog.asia/embed/grand-slam-of-darts--day-2-session-1-32251"]},
            {"source":"delta","id":"32003"}
        ]);
        let (mut resolver, _) = Resolver::begin("ncaaf-401858472", &observation, detail);
        assert_eq!(
            resolver.advance(vec![Ok(catalog.to_string())]),
            ResolveAction::Done { players: vec![] }
        );
    }
    use super::*;
    use crate::detail_json::{compatible_json_players, missing_json_reason};

    #[test]
    fn lsp_wwe_detail_resolves_ppv_and_streamed_references_without_teams() {
        let observation: Observation = serde_json::from_value(serde_json::json!({
            "id":"livesportpro:ppv-wwe-friday-night-smackdown", "sourceId":"livesportpro",
            "url":"https://api.kultsport.com/api/matches/all#ppv-wwe-friday-night-smackdown",
            "title":"WWE Friday Night Smackdown", "league":"wwe", "teams":null,
            "kickoff":1791590400000_i64, "rawTime":"2026-10-10T00:00:00.000Z",
            "observedAt":1791590400000_i64, "parserVersion":1
        }))
        .unwrap();
        let event = serde_json::json!({
            "id":"ppv-wwe-friday-night-smackdown", "title":"WWE Friday Night Smackdown",
            "category":"wrestling", "date":1791590400000_i64, "teams":null,
            "sources":[
                {"source":"ppv:s","id":"wwe/2026-10-09"},
                {"source":"sp:admin","id":"ppv-wwe-friday-night-smackdown"}
            ]
        });
        let (mut resolver, action) = Resolver::begin("wwe-1", &observation, &event.to_string());
        let ResolveAction::ReadBatch { requests, .. } = action else {
            panic!("expected detail reads")
        };
        assert_eq!(
            requests
                .iter()
                .map(|request| request.url.as_str())
                .collect::<Vec<_>>(),
            [
                "https://api.kultsport.com/api/stream/ppv%3As/wwe%2F2026-10-09",
                "https://api.kultsport.com/api/stream/sp%3Aadmin/ppv-wwe-friday-night-smackdown"
            ]
        );
        let action = resolver.advance(vec![
            Ok(serde_json::json!([{"id":"wwe/2026-10-09","source":"ppv","streamNo":1,
                "embedUrl":"https://taifood-blog.asia/embed/wwe/2026-10-09"}]).to_string()),
            Ok(serde_json::json!([{"id":"ppv-wwe-friday-night-smackdown","source":"streamed","streamNo":1,
                "embedUrl":"https://embed.st/embed/admin/ppv-wwe-friday-night-smackdown/1"}]).to_string()),
        ]);
        let ResolveAction::Done { players } = action else {
            panic!("expected resolved players")
        };
        assert_eq!(players.len(), 2);
        assert!(players.iter().all(|player| matches!(
            &player.locator,
            CandidateLocator::CatalogStream { teams: None, .. }
        )));
        let mut wrong_category = event.clone();
        wrong_category["category"] = "hockey".into();
        let (_, action) = Resolver::begin("wwe-1", &observation, &wrong_category.to_string());
        assert!(matches!(action, ResolveAction::Done { players } if players.is_empty()));
    }

    #[test]
    fn wrestling_is_lsp_ppv_only_and_must_match_the_event_date() {
        let reference = StreamRef {
            source: "ppv:s".into(),
            id: "wwe/2026-10-09".into(),
        };
        let target = "https://taifood-blog.asia/embed/wwe/2026-10-09";
        assert!(valid_stream_target(
            "livesportpro",
            &reference,
            1,
            target,
            "wwe-1",
            &crate::identity::Publication {
                league: Some(League::Wwe),
                kickoff: Some(1_791_590_400_000),
                ..Default::default()
            }
        ));
        assert!(!valid_stream_target(
            "streamed",
            &reference,
            1,
            target,
            "wwe-1",
            &crate::identity::Publication {
                league: Some(League::Wwe),
                kickoff: Some(1_791_590_400_000),
                ..Default::default()
            }
        ));
        assert!(!valid_stream_target(
            "livesportpro",
            &reference,
            1,
            target,
            "wwe-1",
            &crate::identity::Publication {
                league: Some(League::Tna),
                kickoff: Some(1_791_590_400_000),
                ..Default::default()
            }
        ));
        assert!(!valid_stream_target(
            "livesportpro",
            &reference,
            1,
            target,
            "wwe-1",
            &crate::identity::Publication {
                league: Some(League::Wwe),
                kickoff: Some(1_791_676_800_000),
                ..Default::default()
            }
        ));
        let admin = StreamRef {
            source: "sp:admin".into(),
            id: reference.id.clone(),
        };
        assert!(!valid_stream_target(
            "livesportpro",
            &admin,
            1,
            target,
            "wwe-1",
            &crate::identity::Publication {
                league: Some(League::Wwe),
                kickoff: Some(1_791_590_400_000),
                ..Default::default()
            }
        ));
        assert!(valid_stream_source(&reference, Some("ppv")));
        assert!(!valid_stream_source(&reference, Some("streamed")));
        assert!(valid_stream_source(&admin, Some("streamed")));
        assert!(!valid_stream_source(&admin, Some("admin")));
    }

    #[test]
    fn json_details_match_the_frozen_collector() {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/collector-parity.json"
        ))
        .unwrap();
        for case in [
            "tvapp",
            "ppv",
            "swac",
            "livesportpro",
            "sportsbite",
            "sportsfeed24",
        ] {
            let input = golden["inputs"]["cases"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["id"] == case)
                .unwrap();
            let expected = &golden["expected"]["listings"][case];
            let observation: Observation =
                serde_json::from_value(expected["enriched"].clone()).unwrap();
            let body = input["detail"].as_str().unwrap();
            let game_id = input["gameId"].as_str().unwrap_or("ncaaf-1");
            let compatible = compatible_json_players(game_id, &observation, body).unwrap();
            assert_eq!(
                serde_json::to_value(compatible).unwrap(),
                expected["compatible"],
                "{case} compatible"
            );
            if let Some(reason) = missing_json_reason(&observation, body) {
                assert_eq!(
                    serde_json::to_value(reason).unwrap(),
                    expected["missing"],
                    "{case} missing"
                );
            }
            let (mut resolver, mut action) = Resolver::begin(game_id, &observation, body);
            let mut steps = 0;
            loop {
                steps += 1;
                assert!(steps < 10, "{case} resolver did not settle");
                action = match action {
                    ResolveAction::ReadBatch { requests, .. } => {
                        let replies = requests
                            .iter()
                            .map(|request| {
                                let body = input["reads"][request.url.as_str()]
                                    .as_str()
                                    .or_else(|| {
                                        input["streamRows"].as_str().filter(|_| {
                                            request.url.ends_with("/golf/2123")
                                                || request.url.ends_with("sp%3Agolf/2123")
                                        })
                                    })
                                    .unwrap_or("[]");
                                Ok(body.to_string())
                            })
                            .collect();
                        resolver.advance(replies)
                    }
                    ResolveAction::Done { players } => {
                        assert_eq!(
                            serde_json::to_value(players).unwrap(),
                            expected["resolved"],
                            "{case} resolved"
                        );
                        break;
                    }
                    ResolveAction::Failed { error } => panic!("{case}: {}", error.message),
                };
            }
        }
    }

    #[test]
    fn livesportpro_starts_four_reads_and_reports_failed_read_after_settlement() {
        let golden: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/collector-parity.json"
        ))
        .unwrap();
        let input = golden["inputs"]["cases"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == "livesportpro")
            .unwrap();
        let observation: Observation = serde_json::from_value(
            golden["expected"]["listings"]["livesportpro"]["enriched"].clone(),
        )
        .unwrap();
        let mut event: serde_json::Value =
            serde_json::from_str(input["detail"].as_str().unwrap()).unwrap();
        event["sources"] = serde_json::json!([
            {"source":"admin","id":"one"}, {"source":"admin","id":"two"},
            {"source":"admin","id":"three"}, {"source":"admin","id":"four"}
        ]);
        let (mut resolver, action) = Resolver::begin("game", &observation, &event.to_string());
        let ResolveAction::ReadBatch {
            requests,
            abort_siblings_on_failure,
        } = action
        else {
            panic!("expected four reads");
        };
        assert_eq!(requests.len(), 4);
        assert!(!abort_siblings_on_failure);
        assert_eq!(resolver.requires_stream_validation(0), Ok(true));
        assert_eq!(resolver.requires_stream_validation(3), Ok(true));
        assert!(resolver.requires_stream_validation(4).is_err());
        assert!(valid_stream_response("[]"));
        assert!(valid_stream_response(
            r#"[{"id":"different","source":"other","streamNo":1,"embedUrl":"https://embed.st/embed/other/different/1"}]"#
        ));
        for malformed in ["not json", r#"{"id":"one"}"#] {
            assert!(!valid_stream_response(malformed), "{malformed}");
        }
        assert!(valid_stream_response(
            r#"[{"id":"one","streamNo":0,"embedUrl":"not-a-url"}]"#
        ));
        let error = ResolveFailure {
            name: "AbortError".into(),
            message: "cancelled".into(),
            read_error_id: Some(37),
        };
        let action = resolver.advance(vec![
            Ok("[]".into()),
            Err(error.clone()),
            Err(ResolveFailure {
                name: "TimeoutError".into(),
                message: "timed out".into(),
                read_error_id: Some(38),
            }),
            Err(error.clone()),
        ]);
        assert_eq!(action, ResolveAction::Failed { error });
        assert_eq!(
            serde_json::to_value(action).unwrap()["error"]["readErrorId"],
            37
        );
    }

    #[test]
    fn tvapp_rejects_duplicate_references() {
        let (input, observation) = tvapp_case();
        let (mut resolver, first) = Resolver::begin(
            "ncaaf-401858472",
            &observation,
            input["detail"].as_str().unwrap(),
        );
        assert!(matches!(first, ResolveAction::ReadBatch { .. }));
        assert_eq!(resolver.requires_stream_validation(0), Ok(false));
        let mut catalog: serde_json::Value = serde_json::from_str(
            input["reads"][crate::listing_json::TVAPP_CATALOG]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        let reference = catalog[1]["sources"][0].clone();
        catalog[1]["sources"] = serde_json::json!([reference.clone(), reference]);
        assert_eq!(
            resolver.advance(vec![Ok(catalog.to_string())]),
            ResolveAction::Done { players: vec![] }
        );
    }
}
