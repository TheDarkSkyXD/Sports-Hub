use crate::registry::SourceRegistry;
use crate::{
    CatalogSnapshot, CollectorState,
    error::CollectorError,
    types::{FetchFailure, ListingOutcome, ListingResult, ReadOutcome},
};
use futures_util::{StreamExt, future::join_all};
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::atomic::{AtomicUsize, Ordering},
    sync::{Arc, OnceLock, Weak},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;
use url::Url;

pub const SWAC_CATALOG_URL: &str = "https://ott.gideo.video/api/legacy?cmd=getCategoryChildren&AccountID=Southwestern-Athletic-Conference&CategoryID=e1dbe7ec9a7e686b42b53ab33c3e30e4";
const SWAC_API: &str = "https://ott.gideo.video/api/legacy";
const SWAC_TENANT: &str = "Southwestern-Athletic-Conference";
const SWAC_CATEGORY: &str = "e1dbe7ec9a7e686b42b53ab33c3e30e4";

fn page_byte_limit(value: &str) -> usize {
    if Url::parse(value)
        .is_ok_and(|url| url.scheme() == "https" && url.host_str() == Some("sportsurgei.is"))
    {
        4 * 1024 * 1024
    } else {
        2 * 1024 * 1024
    }
}

fn matches(expression: &'static str, value: &str) -> bool {
    static PATTERNS: OnceLock<Mutex<HashMap<&'static str, Regex>>> = OnceLock::new();
    let cache = PATTERNS.get_or_init(|| Mutex::new(HashMap::new()));
    let compiled = cache
        .lock()
        .entry(expression)
        .or_insert_with(|| Regex::new(expression).expect("fixed discovery expression"))
        .clone();
    compiled.is_match(value)
}

pub fn swac_program_url(id: &str) -> String {
    format!("https://tv.swac.org/program-group/{SWAC_CATEGORY}/program/{id}")
}

pub fn swac_program_id(value: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    let id = url.path_segments()?.next_back()?;
    (matches(r"^[a-f0-9]{32}$", id) && value == swac_program_url(id)).then(|| id.to_string())
}

pub fn swac_api_url(command: &str, id: &str) -> Option<String> {
    if !matches(r"^[a-f0-9]{32}$", id) {
        return None;
    }
    Some(if command == "getVideoUrls" {
        format!("{SWAC_API}?cmd={command}&accountId={SWAC_TENANT}&videoId={id}")
    } else if command == "getVideo" {
        format!("{SWAC_API}?cmd={command}&AccountID={SWAC_TENANT}&VideoID={id}")
    } else {
        return None;
    })
}

pub fn allowed_discovery_url(value: &str, registry: &SourceRegistry) -> bool {
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    match host {
        "rockyvideo.st" | "strmfree.pk" => {
            matches!(
                value,
                crate::embed_catalog::ROCKY | crate::embed_catalog::FREE
            ) || crate::embed_catalog::detail(value).is_some()
        }
        "go2watch.st" | "nflstreams.org" => {
            matches!(
                value,
                "https://nflstreams.org/"
                    | crate::source_api::NFL_HOME
                    | crate::source_api::NFL_LIVE
                    | crate::source_api::NFL_SCORES
                    | crate::source_api::NFL_CATALOG
                    | crate::source_api::NFL_SCOREBOARD
            ) || crate::source_api::nfl_team_catalog_url(value)
                || crate::source_api::nfl_team_url(value)
        }
        "watchwrestling.re" | "wrestlinglive.in" => crate::wrestling_posts::allowed_url(value),
        "piratecat.store" => {
            value == crate::listing_json::PIRATECAT_LISTING
                || value
                    .strip_prefix(
                        "https://piratecat.store/api_schedule.php?action=get_schedule&date=",
                    )
                    .is_some_and(|date| {
                        chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                            .is_ok_and(|parsed| parsed.format("%Y-%m-%d").to_string() == date)
                    })
        }
        "ihdstreams.top" | "ccrackstreams.top" => {
            let category = url.path() == "/"
                || host == "ihdstreams.top" && matches!(url.path(), "/index.php" | "/category.php");
            url.fragment().is_none()
                && value == url.as_str()
                && (category
                    && matches!(
                        url.query().and_then(|query| query.strip_prefix("sport=")),
                        Some(
                            "NFL"
                                | "NBA"
                                | "NHL"
                                | "MLB"
                                | "CFB"
                                | "WNBA"
                                | "UFC"
                                | "Boxing"
                                | "WWE"
                                | "F1"
                        )
                    )
                    || url.query().is_none()
                        && matches(r"^/watch/[a-z0-9]+(?:-[a-z0-9]+)*$", url.path()))
        }
        "methstreams.ch" => {
            url.query().is_none()
                && url.fragment().is_none()
                && value == url.as_str()
                && (matches!(
                    url.path(),
                    "/update/nfl" | "/update/nba" | "/update/mlb" | "/update/ufc" | "/update/f1"
                ) || matches(r"^/game/m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}$", url.path()))
        }
        "methstreams1.st" => {
            value == url.as_str()
                && url.query().is_none()
                && url.fragment().is_none()
                && (url.path() == "/sport/nba"
                    || matches(r"^/event/m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}$", url.path()))
        }
        "buffstreams.ch" | "buffstreams.tips" => {
            url.query().is_none()
                && url.fragment().is_none()
                && (matches!(
                    url.path(),
                    "/" | "/NFL"
                        | "/CFB"
                        | "/NBA"
                        | "/NHL"
                        | "/MLB"
                        | "/MMA"
                        | "/Boxing"
                        | "/WWE"
                        | "/F1"
                ) || matches(r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*$", url.path()))
                && value == url.as_str()
        }
        "methstreams.vg" => {
            url.query().is_none()
                && url.fragment().is_none()
                && (url.path() == "/F1"
                    || matches(r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*$", url.path()))
                && value == url.as_str()
        }
        "foxtrend.fyi" => {
            matches!(
                value,
                "https://foxtrend.fyi/" | "https://foxtrend.fyi/UFC" | "https://foxtrend.fyi/F1"
            ) || value == url.as_str()
                && url.query().is_none()
                && url.fragment().is_none()
                && matches(r"^/game/[a-z0-9]+(?:-[a-z0-9]+)*$", url.path())
        }
        "foxtrend.app" => matches!(
            value,
            "https://foxtrend.app/home" | "https://foxtrend.app/Fight"
        ),
        "foxiy.st" => {
            url.query().is_none()
                && url.fragment().is_none()
                && (matches(
                    r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*-nascar-(?:cup|truck)-series-[0-9]{10}$",
                    url.path(),
                ) || matches(
                    r"^/event/(?:m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}|ppv-[a-z0-9]+(?:-[a-z0-9]+)*)$",
                    url.path(),
                ))
                && value == url.as_str()
        }
        "nhlbite.st" => {
            value == "https://nhlbite.st/" || crate::event_policy::nhlbite_slug(value).is_some()
        }
        "trendy448.st" => value == "https://trendy448.st/",
        "rigiy.st" => matches(r"^https://rigiy\.st/event/[a-z0-9]+(?:-[a-z0-9]+)*$", value),
        "trend8.st" | "iohit.st" => {
            url.query().is_none()
                && url.fragment().is_none()
                && (url.path() == "/"
                    || host == "trend8.st" && value == crate::source_api::TREND_CATALOG
                    || host == "iohit.st" && crate::event_policy::iohit_event_path(url.path())
                    || matches(r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*$", url.path())
                    || host == "iohit.st"
                        && matches(
                            r"^/category/(?:american-football|basketball|baseball|hockey|motorsport|fight|mma|boxing|wrestling)$",
                            url.path(),
                        ))
                && value == url.as_str()
        }
        "sportsurgei.is"
        | "www.sportsurge.casa"
        | "nbabitez.com"
        | "sportsurgez.st"
        | "nbabite.vg" => {
            url.query().is_none()
                && url.fragment().is_none()
                && (url.path() == "/"
                    || host == "nbabite.vg" && matches(r"^/(?:new|[1-9][0-9]{0,2})$", url.path())
                    || matches(r"^/[A-Za-z0-9-]+/[1-9][0-9]{0,11}$", url.path())
                    || host == "sportsurgei.is"
                        && matches(
                            r"^/(?:nfl|nba|nhl|mlb|formula1|motogp|ufc|boxing)$",
                            url.path(),
                        )
                    || host == "www.sportsurge.casa"
                        && matches!(
                            url.path(),
                            "/formula1-streams/" | "/motogp-streams/" | "/boxing-live-streams"
                        ))
                && value == url.as_str()
        }
        "api.kultsport.com" => {
            value == LIVESPORTPRO_CATALOG
                || matches(
                    r"^https://api\.kultsport\.com/api/matches/all#[a-zA-Z0-9_-]{1,160}$",
                    value,
                )
                || !value.to_ascii_lowercase().contains("%25")
                    && matches(
                        r"^https://api\.kultsport\.com/api/stream/[a-zA-Z0-9%:-]{1,80}/[a-zA-Z0-9%_-]{1,160}$",
                        value,
                    )
        }
        "bestfreestreaming.app" => {
            matches!(
                value,
                SPORTSFEED24_CATALOG | "https://bestfreestreaming.app/api/xrhs"
            )
        }
        "sportsfeed24.st" => crate::event_policy::sportsfeed_teams(value).is_some(),
        "totalsportek1.is" | "links.totalsportek1.is" => {
            url.query().is_none()
                && url.fragment().is_none()
                && matches(
                    r"^/(?:game/)?[a-z0-9]+(?:-[a-z0-9]+)*/[0-9]{1,10}/$",
                    url.path(),
                )
                && value == url.as_str()
        }
        "crichd.pk" | "m.crichd.pk" | "www.footystreams.pk" => {
            value == format!("https://{host}/")
                || crate::event_policy::crichd_event_slug(value).is_some()
        }
        "sportsbite.org" => {
            value == "https://sportsbite.org/matches"
                || value == crate::listing_json::SPORTSBITE_MATCHES
                || value == crate::listing_json::SPORTSBITE_BOARD
                || value
                    .strip_prefix("https://sportsbite.org/event/")
                    .or_else(|| value.strip_prefix("https://sportsbite.org/watch/"))
                    .and_then(crate::listing_json::sportsbite_event_url)
                    .as_deref()
                    == Some(value)
        }
        "ott.gideo.video" => {
            value == SWAC_CATALOG_URL
                || url
                    .query_pairs()
                    .find(|(key, _)| key == "VideoID")
                    .is_some_and(|(_, id)| {
                        matches(r"^[a-f0-9]{32}$", &id)
                            && swac_api_url("getVideo", &id).as_deref() == Some(value)
                    })
        }
        "tv.swac.org" => swac_program_id(value).is_some(),
        "tvapp1.pk" => {
            value == crate::listing_json::TVAPP_CATALOG
                || value == url.as_str()
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && matches(r"^/watch/[a-zA-Z0-9-]{1,120}$", url.path())
        }
        _ => {
            registry.contains_host(host)
                || host == "gooz.aapmains.net"
                || host == "streame.center"
                || url.query().is_none()
                    && url.fragment().is_none()
                    && match host {
                        "ppv.st" => {
                            matches(
                                r"^/live/(?:(?:wwe|tna|aew)/[0-9]{4}-[0-9]{2}-[0-9]{2}|[a-z0-9]+(?:-[a-z0-9]+)*-[1-9][0-9]{0,18})$",
                                url.path(),
                            ) || matches(
                                r"^/live/(?:cfb|nfl|nba|wnba|nhl|mlb)/[0-9]{4}-[0-9]{2}-[0-9]{2}/[a-z0-9-]+$",
                                url.path(),
                            ) || matches(
                                r"^/live/f1/[0-9]{4}/[a-z0-9-]+/(?:fp[123]|sprint-q|sprint|qualifying|race)$",
                                url.path(),
                            )
                        }
                        _ => false,
                    }
        }
    }
}

#[derive(Clone)]
pub struct PageResponse {
    pub status: u16,
    pub location: Option<String>,
    pub retry_after: Option<String>,
    pub body: Option<Vec<u8>>,
}

#[derive(Clone, Eq, Hash, PartialEq)]
pub(crate) enum RequestBody {
    Json(String),
    Form(String),
    Schedule(String),
}

impl RequestBody {
    fn text(&self) -> &str {
        match self {
            Self::Json(body) | Self::Form(body) => body,
            Self::Schedule(_) => "",
        }
    }

    fn content_type(&self) -> Option<&'static str> {
        match self {
            Self::Json(_) => Some("application/json"),
            Self::Form(_) => Some("application/x-www-form-urlencoded"),
            Self::Schedule(_) => None,
        }
    }
}

type RequestKey = (String, String, Option<RequestBody>);

use crate::livesportpro::CATALOG as LIVESPORTPRO_CATALOG;
const SPORTSFEED24_CATALOG: &str = "https://bestfreestreaming.app/api/xhr";

pub(crate) trait PageReader: Clone + Send + Sync + 'static {
    fn resources(&self) -> &Arc<RequestResources>;
    fn observation_time(&self) -> i64 {
        now_ms()
    }

    async fn request(
        &self,
        url: &str,
        body: Option<&RequestBody>,
        accept: &str,
        cancel: &CancellationToken,
    ) -> Result<PageResponse, FetchFailure> {
        if body.is_some() && !shared_catalog_url(url) {
            return self.request_with_budget(url, body, accept, cancel).await;
        }
        if cancel.is_cancelled() {
            return Err(failure("aborted"));
        }
        let resources = self.resources().clone();
        let key = (url.to_owned(), accept.to_owned(), body.cloned());
        let (mut waiter, start) = {
            let mut in_flight = resources.in_flight.lock();
            let start = !in_flight.contains_key(&key);
            let read = in_flight
                .entry(key.clone())
                .or_insert_with(|| {
                    Arc::new(InFlightRead {
                        cancel: CancellationToken::new(),
                        result: tokio::sync::watch::channel(None).0,
                        waiters: AtomicUsize::new(0),
                    })
                })
                .clone();
            read.waiters.fetch_add(1, Ordering::Relaxed);
            let receiver = read.result.subscribe();
            (
                ReadWaiter {
                    resources: resources.clone(),
                    key: key.clone(),
                    read,
                    receiver,
                },
                start,
            )
        };
        if start {
            let reader = self.clone();
            let read = waiter.read.clone();
            tokio::spawn(async move {
                let result = reader
                    .request_with_budget(&key.0, key.2.as_ref(), &key.1, &read.cancel)
                    .await;
                let mut in_flight = resources.in_flight.lock();
                if in_flight
                    .get(&key)
                    .is_some_and(|current| Arc::ptr_eq(current, &read))
                {
                    in_flight.remove(&key);
                }
                read.result.send_replace(Some(result));
            });
        }
        loop {
            if cancel.is_cancelled() {
                return Err(failure("aborted"));
            }
            if let Some(result) = waiter.receiver.borrow_and_update().clone() {
                return result;
            }
            tokio::select! {
                _ = cancel.cancelled() => return Err(failure("aborted")),
                result = waiter.receiver.changed() => result.map_err(|_| failure("fetch failed"))?,
            }
        }
    }

    fn request_with_budget(
        &self,
        url: &str,
        body: Option<&RequestBody>,
        accept: &str,
        cancel: &CancellationToken,
    ) -> impl Future<Output = Result<PageResponse, FetchFailure>> + Send {
        async move {
            let _admission = self.resources().acquire(url, cancel).await?;
            tokio::time::timeout(Duration::from_secs(10), async {
                let read = || self.request_wire(url, body, accept, cancel);
                let result = read().await;
                if let Err(error) = &result
                    && error.message == "fetch failed"
                    && error.retry_after_ms.is_none()
                    && !cancel.is_cancelled()
                    && match body {
                        None => shared_catalog_url(url),
                        Some(RequestBody::Json(_)) => url == SPORTSFEED24_CATALOG,
                        _ => false,
                    }
                {
                    return read().await;
                }
                result
            })
            .await
            .map_err(|_| failure("timed out"))?
        }
    }

    fn request_wire(
        &self,
        url: &str,
        body: Option<&RequestBody>,
        accept: &str,
        cancel: &CancellationToken,
    ) -> impl Future<Output = Result<PageResponse, FetchFailure>> + Send;
}

fn shared_catalog_url(url: &str) -> bool {
    if crate::source_api::shared_catalog_url(url) {
        return true;
    }
    if url
        .strip_prefix("https://piratecat.store/api_schedule.php?action=get_schedule&date=")
        .is_some_and(|date| {
            chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                .is_ok_and(|parsed| parsed.format("%Y-%m-%d").to_string() == date)
        })
    {
        return true;
    }
    matches!(
        url,
        LIVESPORTPRO_CATALOG
            | SPORTSFEED24_CATALOG
            | crate::embed_catalog::ROCKY
            | crate::embed_catalog::FREE
            | "https://api.ppv.st/api/streams"
            | "https://www.sportsurge.casa/"
            | "https://sportsurgez.st/"
            | "https://streamcenter.st/api/matches/football"
            | "https://streamcenter.st/api/matches/basketball"
            | "https://streamcenter.st/api/matches/hockey"
            | "https://streamcenter.st/api/matches/baseball"
    ) || url == crate::listing_json::TVAPP_CATALOG
}

struct InFlightRead {
    cancel: CancellationToken,
    result: tokio::sync::watch::Sender<Option<Result<PageResponse, FetchFailure>>>,
    waiters: AtomicUsize,
}

struct ReadWaiter {
    resources: Arc<RequestResources>,
    key: RequestKey,
    read: Arc<InFlightRead>,
    receiver: tokio::sync::watch::Receiver<Option<Result<PageResponse, FetchFailure>>>,
}

impl Drop for ReadWaiter {
    fn drop(&mut self) {
        let mut in_flight = self.resources.in_flight.lock();
        if self.read.waiters.fetch_sub(1, Ordering::Relaxed) == 1 {
            if in_flight
                .get(&self.key)
                .is_some_and(|current| Arc::ptr_eq(current, &self.read))
            {
                in_flight.remove(&self.key);
            }
            self.read.cancel.cancel();
        }
    }
}

pub(crate) struct RequestResources {
    global: Arc<Semaphore>,
    origins: Mutex<HashMap<String, Weak<Semaphore>>>,
    in_flight: Mutex<HashMap<RequestKey, Arc<InFlightRead>>>,
}

impl Default for RequestResources {
    fn default() -> Self {
        Self {
            global: Arc::new(Semaphore::new(16)),
            origins: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashMap::new()),
        }
    }
}

impl RequestResources {
    async fn acquire(
        &self,
        url: &str,
        cancel: &CancellationToken,
    ) -> Result<(OwnedSemaphorePermit, OwnedSemaphorePermit), FetchFailure> {
        let origin = Url::parse(url)
            .map_err(|_| failure("fetch failed"))?
            .origin()
            .ascii_serialization();
        let host = {
            let mut origins = self.origins.lock();
            origins.retain(|_, permits| permits.strong_count() > 0);
            match origins.get(&origin).and_then(Weak::upgrade) {
                Some(permits) => permits,
                None => {
                    let permits = Arc::new(Semaphore::new(6));
                    origins.insert(origin, Arc::downgrade(&permits));
                    permits
                }
            }
        };
        let host = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(failure("aborted")),
            permit = host.acquire_owned() => permit.map_err(|_| failure("aborted"))?,
        };
        let global = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(failure("aborted")),
            permit = self.global.clone().acquire_owned() => permit.map_err(|_| failure("aborted"))?,
        };
        Ok((host, global))
    }
}

#[derive(Clone)]
pub struct ReqwestTransport {
    client: reqwest::Client,
    resources: Arc<RequestResources>,
}

pub(crate) fn public_ip(address: std::net::IpAddr) -> bool {
    !address.is_multicast()
        && !iprfc::RFC6890.contains(&address)
        && match address {
            std::net::IpAddr::V4(_) => true,
            std::net::IpAddr::V6(value) => value.segments()[0] & 0xe000 == 0x2000,
        }
}

struct SystemResolver;
impl reqwest::dns::Resolve for SystemResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .collect::<Vec<_>>();
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

struct PublicResolver<R>(R);
impl<R: reqwest::dns::Resolve> reqwest::dns::Resolve for PublicResolver<R> {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let lookup = self.0.resolve(name);
        Box::pin(async move {
            let addresses = tokio::time::timeout(Duration::from_secs(3), lookup)
                .await??
                .collect::<Vec<_>>();
            if addresses.is_empty() || addresses.iter().any(|address| !public_ip(address.ip())) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "private-address",
                )
                .into());
            }
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

impl ReqwestTransport {
    pub fn new() -> Result<Self, CollectorError> {
        Self::with_resolver(SystemResolver)
    }

    fn with_resolver(
        resolver: impl reqwest::dns::Resolve + 'static,
    ) -> Result<Self, CollectorError> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .dns_resolver(Arc::new(PublicResolver(resolver)))
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|error| {
                CollectorError::InvalidState(format!("collector HTTP client unavailable: {error}"))
            })?;
        static RESOURCES: OnceLock<Arc<RequestResources>> = OnceLock::new();
        Ok(Self {
            client,
            resources: RESOURCES
                .get_or_init(|| Arc::new(RequestResources::default()))
                .clone(),
        })
    }
}

fn failure(message: impl Into<String>) -> FetchFailure {
    FetchFailure {
        message: message.into(),
        retry_after_ms: None,
    }
}

impl PageReader for ReqwestTransport {
    fn resources(&self) -> &Arc<RequestResources> {
        &self.resources
    }

    async fn request_wire(
        &self,
        url: &str,
        body: Option<&RequestBody>,
        accept: &str,
        cancel: &CancellationToken,
    ) -> Result<PageResponse, FetchFailure> {
        if cancel.is_cancelled() {
            return Err(failure("aborted"));
        }
        let request = self
            .client
            .request(
                if body.is_some() {
                    reqwest::Method::POST
                } else {
                    reqwest::Method::GET
                },
                url,
            )
            .header(reqwest::header::USER_AGENT, "SundayRoom/1.0")
            .header(reqwest::header::ACCEPT, accept);
        let request = if let Some(body) = body {
            let mut request = request.body(body.text().to_string());
            if let Some(content_type) = body.content_type() {
                request = request.header(reqwest::header::CONTENT_TYPE, content_type);
            }
            if let RequestBody::Schedule(token) = body {
                request = request.header("fetch-token", token);
            }
            request
        } else {
            request
        };
        let response = tokio::select! {
            _ = cancel.cancelled() => return Err(failure("aborted")),
            response = request.send() => response.map_err(|error| if error.is_timeout() { failure("timed out") } else { failure("fetch failed") })?,
        };
        let status = response.status().as_u16();
        let location = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        if !(200..300).contains(&status) || status == 204 {
            return Ok(PageResponse {
                status,
                location,
                retry_after,
                body: None,
            });
        }
        let mut stream = response.bytes_stream();
        let mut bytes = Vec::new();
        let byte_limit = page_byte_limit(url);
        loop {
            let part = tokio::select! {
                _ = cancel.cancelled() => return Err(failure("aborted")),
                part = stream.next() => part,
            };
            match part {
                Some(Ok(chunk)) => {
                    if bytes.len() + chunk.len() > byte_limit {
                        return Err(failure("response-too-large"));
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Some(Err(error)) => {
                    return Err(if error.is_timeout() {
                        failure("timed out")
                    } else {
                        failure("fetch failed")
                    });
                }
                None => break,
            }
        }
        Ok(PageResponse {
            status,
            location,
            retry_after,
            body: Some(bytes),
        })
    }
}

fn retry_after_ms(header: Option<&str>) -> Option<u64> {
    let header = header?;
    if header.is_empty() {
        return None;
    }
    let delay = if header.bytes().all(|byte| byte.is_ascii_digit()) {
        header.parse::<u64>().unwrap_or(86_400).saturating_mul(1000)
    } else {
        let deadline = httpdate::parse_http_date(header).ok().or_else(|| {
            chrono::DateTime::parse_from_rfc3339(header)
                .ok()
                .map(SystemTime::from)
        })?;
        deadline
            .duration_since(SystemTime::now())
            .unwrap_or_default()
            .as_millis() as u64
    };
    Some(delay.min(86_400_000))
}

async fn read_page<R: PageReader>(
    reader: &R,
    registry: &SourceRegistry,
    url: &str,
    body: Option<&RequestBody>,
    accept: &str,
    cancel: &CancellationToken,
) -> Result<String, FetchFailure> {
    let original = Url::parse(url).map_err(|_| failure("unsupported-discovery-address"))?;
    let mut current = original.clone();
    for _ in 0..=3 {
        if cancel.is_cancelled() {
            return Err(failure("aborted"));
        }
        if current.host_str() != original.host_str()
            && !(original.host_str() == Some("crichd.pk")
                && current.host_str() == Some("m.crichd.pk")
                || matches!(
                    (original.as_str(), current.as_str()),
                    ("https://foxtrend.app/home", "https://foxtrend.fyi/")
                        | ("https://foxtrend.app/Fight", "https://foxtrend.fyi/UFC")
                ))
        {
            return Err(failure("source-moved"));
        }
        if !allowed_discovery_url(current.as_str(), registry) {
            return Err(failure("unsupported-discovery-address"));
        }
        let page = reader
            .request(current.as_str(), body, accept, cancel)
            .await?;
        if (300..400).contains(&page.status) {
            let location = page
                .location
                .ok_or_else(|| failure("redirect-without-location"))?;
            let next = current
                .join(&location)
                .map_err(|_| failure("unsupported-discovery-address"))?;
            if body.is_some() && next != original {
                return Err(failure("unsupported-discovery-address"));
            }
            current = next;
            continue;
        }
        if !(200..300).contains(&page.status) {
            return Err(FetchFailure {
                message: format!("http-{}", page.status),
                retry_after_ms: retry_after_ms(page.retry_after.as_deref()),
            });
        }
        let bytes = page.body.ok_or_else(|| failure("empty-response"))?;
        if bytes.len() > page_byte_limit(current.as_str()) {
            return Err(failure("response-too-large"));
        }
        return Ok(String::from_utf8_lossy(&bytes).into_owned());
    }
    Err(failure("redirect-limit"))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn failed(error: FetchFailure) -> ReadOutcome {
    ReadOutcome::Failed(error)
}

fn error_message(message: impl Into<String>) -> ReadOutcome {
    failed(failure(message))
}

const CATALOG_TTL_MS: i64 = 30 * 60_000;

pub(crate) struct CachedEvents {
    at: i64,
    index: crate::listing_json::EventCatalog,
}

impl CachedEvents {
    fn event(&self, id: &str) -> Result<String, FetchFailure> {
        self.index
            .get(id)
            .map(str::to_owned)
            .ok_or_else(|| failure("parser-changed"))
    }
}

async fn catalog_event<R: PageReader>(
    reader: &R,
    registry: &SourceRegistry,
    state: &Arc<Mutex<CollectorState>>,
    key: &str,
    url: &str,
    id: &str,
    cancel: &CancellationToken,
) -> Result<String, FetchFailure> {
    let fresh = |snapshot: &&CachedEvents| now_ms() - snapshot.at <= CATALOG_TTL_MS;
    if let Some(snapshot) = state.lock().events.get(key).filter(fresh) {
        return snapshot.event(id);
    }
    let body = read_page(reader, registry, url, None, "application/json", cancel).await?;
    let index = crate::listing_json::EventCatalog::parse(key, &body)
        .ok_or_else(|| failure("parser-changed"))?;
    let mut state = state.lock();
    if let Some(snapshot) = state.events.get(key).filter(fresh) {
        return snapshot.event(id);
    }
    let snapshot = CachedEvents {
        at: now_ms(),
        index,
    };
    let event = snapshot.event(id);
    state.events.insert(key.to_string(), snapshot);
    event
}

fn cache_events(
    state: &Arc<Mutex<CollectorState>>,
    key: &str,
    body: &str,
    result: &ListingResult,
    at: i64,
) -> Vec<String> {
    let Some(index) = crate::listing_json::EventCatalog::parse(key, body) else {
        state.lock().events.remove(key);
        return Vec::new();
    };
    remember_events(state, key, index, result, at)
}

fn remember_events(
    state: &Arc<Mutex<CollectorState>>,
    key: &str,
    index: crate::listing_json::EventCatalog,
    result: &ListingResult,
    at: i64,
) -> Vec<String> {
    let mut state = state.lock();
    let mut changed = Vec::new();
    if let Some(previous) = state.events.get(key) {
        for row in &result.observations {
            let Some((_, id)) = row.id.split_once(':') else {
                continue;
            };
            if let Some(next) = index.get(id)
                && previous.index.get(id) != Some(next)
            {
                changed.push(row.id.clone());
            }
        }
    }
    state
        .events
        .insert(key.to_owned(), CachedEvents { at, index });
    changed
}

fn catalog_body(
    state: &Arc<Mutex<CollectorState>>,
    source_id: &str,
) -> Result<String, FetchFailure> {
    let state = state.lock();
    let snapshot = state
        .catalogs
        .get(source_id)
        .ok_or_else(|| failure("catalog-expired"))?;
    if now_ms() - snapshot.at > CATALOG_TTL_MS {
        return Err(failure("catalog-expired"));
    }
    Ok(snapshot.body.clone())
}

/// Event reads come from the catalog the listing kept. After a restart or expiry the catalog is read again here.
async fn catalog_or_read<R: PageReader>(
    reader: &R,
    registry: &SourceRegistry,
    state: &Arc<Mutex<CollectorState>>,
    source_id: &str,
    url: &str,
    cancel: &CancellationToken,
) -> Result<String, FetchFailure> {
    if let Ok(body) = catalog_body(state, source_id) {
        return Ok(body);
    }
    let body = read_page(reader, registry, url, None, "application/json", cancel).await?;
    if url.starts_with(crate::listing_json::PIRATECAT_LISTING) {
        let schedule = crate::listing_json::piratecat_schedule(&body).map_err(failure)?;
        if crate::listing_json::piratecat_event_url(&schedule.date) != url {
            return Err(failure("parser-changed"));
        }
    }
    state.lock().catalogs.insert(
        source_id.to_string(),
        CatalogSnapshot {
            body: body.clone(),
            at: now_ms(),
        },
    );
    Ok(body)
}

pub(crate) fn collect_embed_listing(
    state: &Arc<Mutex<CollectorState>>,
    source: &str,
    body: &str,
    at: i64,
) -> (ListingResult, Vec<String>) {
    let Some((listing, index)) = crate::embed_catalog::listing(source, body, at) else {
        return (
            ListingResult {
                outcome: ListingOutcome::ParserChanged,
                observations: vec![],
            },
            vec![],
        );
    };
    let changed = remember_events(state, source, index, &listing, now_ms());
    (listing, changed)
}

pub fn remember_listing(
    state: &Arc<Mutex<CollectorState>>,
    source_id: &str,
    body: &str,
    result: &ListingResult,
) -> Vec<String> {
    if !matches!(
        result.outcome,
        ListingOutcome::Parsed | ListingOutcome::Empty
    ) {
        return Vec::new();
    }
    let at = now_ms();
    match source_id {
        "livesportpro" | "streamcenter" | "streamcenter-nba" | "streamcenter-nhl"
        | "streamcenter-mlb" => return cache_events(state, source_id, body, result, at),
        "sportsbite" => {
            use crate::listing_json::{SPORTSBITE_BOARD, SportsbitePages};
            if let Ok(pages) = serde_json::from_str::<SportsbitePages>(body) {
                let mut changes = cache_events(state, source_id, &pages.matches, result, at);
                changes.extend(cache_events(
                    state,
                    SPORTSBITE_BOARD,
                    &pages.board,
                    result,
                    at,
                ));
                return changes;
            }
            let key = if result
                .observations
                .first()
                .is_some_and(|row| row.id.starts_with("sportsbite:ppv-"))
            {
                SPORTSBITE_BOARD
            } else {
                source_id
            };
            return cache_events(state, key, body, result, at);
        }
        _ => {}
    }
    let mut state = state.lock();
    if state
        .registry
        .get(source_id)
        .is_some_and(|source| source.family == "wrestling-post")
    {
        if let Ok(crate::source_api::ApiListing::WrestlingPosts { posts }) =
            serde_json::from_str(body)
        {
            state.catalogs.retain(|key,snapshot| !key.starts_with("source-api:") ||
                !matches!(serde_json::from_str::<crate::source_api::ApiDetail>(&snapshot.body),
                    Ok(crate::source_api::ApiDetail::WrestlingPost{post}) if post.observation.source_id == source_id));
            for post in posts {
                state.catalogs.insert(
                    format!("source-api:{}", post.observation.url),
                    CatalogSnapshot {
                        body: serde_json::to_string(&crate::source_api::ApiDetail::WrestlingPost {
                            post,
                        })
                        .expect("typed wrestling publication"),
                        at,
                    },
                );
            }
        }
        return Vec::new();
    }
    if let Some(source) = state.registry.get(source_id)
        && let Some(publications) = crate::source_api::publications(source, body, at)
    {
        let schedule = source.family == "vipbox";
        let mut grouped: HashMap<String, Vec<crate::source_api::Publication>> = HashMap::new();
        for publication in publications {
            grouped
                .entry(publication.observation.url.clone())
                .or_default()
                .push(publication);
        }
        state.catalogs.retain(|key, snapshot| {
            if !key.starts_with("source-api:") {
                return true;
            }
            match serde_json::from_str::<crate::source_api::ApiDetail>(&snapshot.body) {
                Ok(crate::source_api::ApiDetail::Nfl { publication }) => {
                    publication.observation.source_id != source_id
                }
                Ok(crate::source_api::ApiDetail::Schedule { publications, .. }) => !publications
                    .iter()
                    .any(|row| row.observation.source_id == source_id),
                _ => true,
            }
        });
        for (url, mut publications) in grouped {
            let detail = if schedule {
                crate::source_api::ApiDetail::Schedule {
                    publications,
                    html: String::new(),
                }
            } else {
                if publications.len() != 1 {
                    continue;
                }
                crate::source_api::ApiDetail::Nfl {
                    publication: publications.remove(0),
                }
            };
            state.catalogs.insert(
                format!("source-api:{url}"),
                CatalogSnapshot {
                    body: serde_json::to_string(&detail).expect("typed API publication"),
                    at,
                },
            );
        }
        return Vec::new();
    }
    if source_id == "piratecat" {
        let pages = serde_json::from_str::<Vec<Value>>(body).unwrap_or_else(|_| {
            serde_json::from_str(body)
                .map(|page| vec![page])
                .unwrap_or_default()
        });
        for page in pages {
            if let Ok(schedule) = crate::listing_json::piratecat_schedule(&page.to_string()) {
                state.catalogs.insert(
                    crate::listing_json::piratecat_event_url(&schedule.date),
                    CatalogSnapshot {
                        body: page.to_string(),
                        at,
                    },
                );
            }
        }
    }
    Vec::new()
}

pub(crate) async fn read_html_with<R: PageReader>(
    reader: &R,
    state: &Arc<Mutex<CollectorState>>,
    url: &str,
    cancel: &CancellationToken,
) -> ReadOutcome {
    if cancel.is_cancelled() {
        return error_message("aborted");
    }
    let registry = { state.lock().registry.clone() };
    if matches!(
        url,
        "https://trend8.st/" | "https://trendy448.st/" | crate::source_api::TREND_CATALOG
    ) {
        let prior_failure = state
            .lock()
            .catalogs
            .get("trend48-api-failure")
            .map(|snapshot| (snapshot.body.clone(), snapshot.at));
        if let Some((body, at)) = prior_failure
            && let Ok(mut error) = serde_json::from_str::<FetchFailure>(&body)
        {
            let elapsed = now_ms() - at;
            let delay = error
                .retry_after_ms
                .unwrap_or(60_000)
                .max(60_000)
                .min(i64::MAX as u64) as i64;
            if (0..delay).contains(&elapsed) {
                error.retry_after_ms = Some((delay - elapsed) as u64);
                return failed(error);
            }
        }
        let cached = state
            .lock()
            .catalogs
            .get(crate::source_api::TREND_CATALOG)
            .filter(|snapshot| (0..60_000).contains(&(now_ms() - snapshot.at)))
            .map(|snapshot| snapshot.body.clone());
        if let Some(body) = cached {
            return ReadOutcome::Complete(body);
        }
        let result = read_page(
            reader,
            &registry,
            crate::source_api::TREND_CATALOG,
            None,
            "application/json",
            cancel,
        )
        .await
        .and_then(|body| {
            if registry.get("trend48").is_none_or(|source| {
                crate::source_api::trend_listing(source, &body, now_ms()).outcome
                    == ListingOutcome::ParserChanged
            }) {
                Err(failure("parser-changed"))
            } else {
                Ok(body)
            }
        });
        let body = match result {
            Ok(body) => body,
            Err(mut error) => {
                if error.message != "aborted" {
                    error.retry_after_ms = Some(error.retry_after_ms.unwrap_or(0).max(60_000));
                    state.lock().catalogs.insert(
                        "trend48-api-failure".to_string(),
                        CatalogSnapshot {
                            body: serde_json::to_string(&error).expect("typed source failure"),
                            at: now_ms(),
                        },
                    );
                }
                return failed(error);
            }
        };
        if cancel.is_cancelled() {
            return error_message("aborted");
        }
        state.lock().catalogs.remove("trend48-api-failure");
        state.lock().catalogs.insert(
            crate::source_api::TREND_CATALOG.to_string(),
            CatalogSnapshot {
                body: body.clone(),
                at: now_ms(),
            },
        );
        return ReadOutcome::Complete(body);
    }
    let cached_api = catalog_body(state, &format!("source-api:{url}")).ok();
    if let Some(body) = cached_api {
        match serde_json::from_str::<crate::source_api::ApiDetail>(&body) {
            Ok(
                crate::source_api::ApiDetail::Nfl { .. }
                | crate::source_api::ApiDetail::WrestlingPost { .. },
            ) => return ReadOutcome::Complete(body),
            Ok(crate::source_api::ApiDetail::Schedule { publications, .. }) => {
                let html = match read_page(reader, &registry, url, None, "text/html", cancel).await
                {
                    Ok(body) => body,
                    Err(error) => return failed(error),
                };
                return ReadOutcome::Complete(
                    serde_json::to_string(&crate::source_api::ApiDetail::Schedule {
                        publications,
                        html,
                    })
                    .expect("typed schedule detail"),
                );
            }
            _ => {}
        }
    }
    if let Some(source) = registry
        .sources()
        .iter()
        .find(|source| source.family == "wrestling-post" && source.url == url)
    {
        let html = match read_page(reader, &registry, url, None, "text/html", cancel).await {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        let at = reader.observation_time();
        let Some(links) = crate::wrestling_posts::discover(source, &html, at) else {
            return error_message("parser-changed");
        };
        let mut posts = Vec::new();
        let mut errors = Vec::new();
        for link in links {
            match read_page(reader, &registry, &link, None, "text/html", cancel).await {
                Ok(body) => {
                    if let Some(post) = crate::wrestling_posts::parse(source, &link, &body, at) {
                        posts.push(post);
                    } else if !body.contains("entry-content") || !body.contains("canonical") {
                        errors.push(failure("parser-changed"));
                    }
                }
                Err(error) => errors.push(error),
            }
        }
        let body = serde_json::to_string(&crate::source_api::ApiListing::WrestlingPosts { posts })
            .expect("typed wrestling listing");
        return if errors.is_empty() {
            ReadOutcome::Complete(body)
        } else {
            ReadOutcome::Partial {
                body,
                failure: errors.remove(0),
            }
        };
    }
    if crate::wrestling_posts::allowed_url(url)
        && let Some(source) = registry
            .sources()
            .iter()
            .find(|source| source.family == "wrestling-post" && url.starts_with(&source.url))
    {
        let html = match read_page(reader, &registry, url, None, "text/html", cancel).await {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        return match crate::wrestling_posts::parse(source, url, &html, reader.observation_time()) {
            Some(post) => ReadOutcome::Complete(
                serde_json::to_string(&crate::source_api::ApiDetail::WrestlingPost { post })
                    .expect("typed wrestling detail"),
            ),
            None => ReadOutcome::Complete(html),
        };
    }
    if matches!(
        url,
        "https://buffstreams.ch/" | "https://iohit.st/" | "https://foxtrend.app/home"
    ) {
        let root = match read_page(reader, &registry, url, None, "text/html", cancel).await {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        let (base, category) = match url {
            "https://buffstreams.ch/" => (url, "https://buffstreams.ch/WWE"),
            "https://iohit.st/" => (url, "https://iohit.st/category/wrestling"),
            _ => ("https://foxtrend.fyi/", "https://foxtrend.fyi/UFC"),
        };
        let declared = crate::html::HtmlDoc::parse(&root)
            .select("a[href]")
            .iter()
            .any(|node| {
                crate::html::attr(*node, "href")
                    .and_then(|href| Url::parse(base).ok()?.join(href).ok())
                    .is_some_and(|href| href.as_str() == category)
            });
        if declared {
            return match read_page(reader, &registry, category, None, "text/html", cancel).await {
                Ok(body) => {
                    ReadOutcome::Complete(format!("{root}\n<div data-wwe-category>{body}</div>"))
                }
                Err(error) => ReadOutcome::Partial {
                    body: root,
                    failure: error,
                },
            };
        }
        return ReadOutcome::Complete(root);
    }
    if matches!(url, "https://nflstreams.org/" | crate::source_api::NFL_HOME) {
        use crate::source_api::{NFL_CATALOG, NFL_LIVE, NFL_SCOREBOARD, NFL_SCORES, NflTeams};
        let html = match read_page(reader, &registry, url, None, "text/html", cancel).await {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        let Some(teams) = crate::source_api::nfl_declarations(&html) else {
            return ReadOutcome::Complete(html);
        };
        let endpoints = match &teams {
            NflTeams::Page(_) => vec![NFL_LIVE, NFL_SCORES],
            NflTeams::Catalog(url) => vec![NFL_CATALOG, NFL_SCOREBOARD, url.as_str()],
        };
        let settled = join_all(
            endpoints
                .iter()
                .map(|url| read_page(reader, &registry, url, None, "application/json", cancel)),
        )
        .await;
        if cancel.is_cancelled() {
            return error_message("aborted");
        }
        let mut pages = Vec::new();
        for page in settled {
            match page {
                Ok(page) => pages.push(page),
                Err(error) => return failed(error),
            }
        }
        let (Ok(catalog), Ok(scoreboard)) = (
            serde_json::from_str(&pages[0]),
            serde_json::from_str(&pages[1]),
        ) else {
            return error_message("parser-changed");
        };
        let teams = match teams {
            NflTeams::Page(teams) => teams,
            NflTeams::Catalog(_) => match serde_json::from_str(&pages[2]) {
                Ok(teams) => teams,
                Err(_) => return error_message("parser-changed"),
            },
        };
        let body = serde_json::to_string(&crate::source_api::ApiListing::Nfl {
            catalog,
            teams,
            scoreboard,
        })
        .expect("typed NFL listing");
        if registry.get("nflstreams").is_none_or(|source| {
            crate::source_api::parse_listing(source, &body, now_ms()).outcome
                == ListingOutcome::ParserChanged
        }) {
            return error_message("parser-changed");
        }
        return ReadOutcome::Complete(body);
    }
    if registry
        .sources()
        .iter()
        .any(|source| source.family == "vipbox" && source.url == url)
    {
        let html = match read_page(reader, &registry, url, None, "text/html", cancel).await {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        let Some(declaration) = crate::source_api::schedule_declaration(&html) else {
            return ReadOutcome::Complete(html);
        };
        let Some(endpoint) = declaration.endpoint(url) else {
            return error_message("parser-changed");
        };
        let body = match read_page(
            reader,
            &registry,
            &endpoint,
            Some(&RequestBody::Schedule(declaration.fetck_token)),
            "application/json",
            cancel,
        )
        .await
        {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        let schedule = match crate::source_api::Schedule::parse(&body) {
            Ok(schedule) => schedule,
            Err(error) => return error_message(error),
        };
        return ReadOutcome::Complete(
            serde_json::to_string(&crate::source_api::ApiListing::Schedule {
                listing_html: html,
                schedule,
            })
            .expect("typed schedule listing"),
        );
    }
    if url == crate::listing_json::PIRATECAT_LISTING {
        let Some(mut dates) = crate::listing_json::piratecat_source_dates(now_ms()) else {
            return error_message("invalid-clock");
        };
        if let Some(previous) = dates
            .first()
            .and_then(|date| chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
            .and_then(|date| date.pred_opt())
            .map(|date| date.format("%Y-%m-%d").to_string())
        {
            let endpoint = crate::listing_json::piratecat_event_url(&previous);
            let retained_live = state
                .lock()
                .catalogs
                .get(&endpoint)
                .is_some_and(|snapshot| {
                    now_ms() - snapshot.at <= crate::pipeline::domain::GRACE_MS
                        && crate::listing_json::piratecat_schedule(&snapshot.body).is_ok_and(
                            |schedule| schedule.games.iter().any(|game| game.status == "in"),
                        )
                });
            if retained_live {
                dates.push(previous);
            }
        }
        let reads = dates.iter().map(|date| {
            let registry = registry.clone();
            async move {
                let endpoint = crate::listing_json::piratecat_event_url(date);
                let body = read_page(
                    reader,
                    &registry,
                    &endpoint,
                    None,
                    "application/json",
                    cancel,
                )
                .await?;
                let schedule = crate::listing_json::piratecat_schedule(&body).map_err(failure)?;
                if schedule.date != *date {
                    return Err(failure("parser-changed"));
                }
                Ok((endpoint, body))
            }
        });
        let settled = join_all(reads).await;
        if cancel.is_cancelled() {
            return error_message("aborted");
        }
        let mut pages = Vec::new();
        let mut errors = Vec::new();
        state.lock().catalogs.retain(|key, snapshot| {
            !key.starts_with(crate::listing_json::PIRATECAT_LISTING)
                || now_ms() - snapshot.at <= 30 * 60_000
        });
        for result in settled {
            match result {
                Ok((endpoint, body)) => {
                    state.lock().catalogs.insert(
                        endpoint,
                        CatalogSnapshot {
                            body: body.clone(),
                            at: now_ms(),
                        },
                    );
                    pages.push(serde_json::from_str::<Value>(&body).expect("validated schedule"));
                }
                Err(error) => errors.push(error),
            }
        }
        if cancel.is_cancelled() {
            return error_message("aborted");
        }
        let body = json!(pages).to_string();
        return if errors.is_empty() {
            ReadOutcome::Complete(body)
        } else if pages.is_empty() {
            failed(errors.remove(0))
        } else {
            ReadOutcome::Partial {
                body,
                failure: errors.remove(0),
            }
        };
    }
    if url.starts_with("https://piratecat.store/api_schedule.php?action=get_schedule&date=")
        && allowed_discovery_url(url, &registry)
    {
        return match catalog_or_read(reader, &registry, state, url, url, cancel).await {
            Ok(body) => ReadOutcome::Complete(body),
            Err(error) => failed(error),
        };
    }
    if let Some(slug) = crate::published::wordpress_slug(url) {
        let category_url = format!(
            "https://dudestream1.com/wp-json/wp/v2/categories?slug={slug}&_fields=id,slug,name"
        );
        let category_body = match read_page(
            reader,
            &registry,
            &category_url,
            None,
            "application/json",
            cancel,
        )
        .await
        {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        let Ok(mut categories) =
            serde_json::from_str::<Vec<crate::published::WordpressCategory>>(&category_body)
        else {
            return error_message("parser-changed");
        };
        if categories.len() != 1
            || categories[0].id <= 0
            || categories[0].slug != slug
            || categories[0].name.trim().is_empty()
        {
            return error_message("parser-changed");
        }
        let category = categories.remove(0);
        let mut posts = Vec::new();
        for page in 1..=3 {
            let endpoint = format!(
                "https://dudestream1.com/wp-json/wp/v2/posts?categories={}&per_page=100&page={page}&_fields=id,link,title,categories",
                category.id
            );
            let body = match read_page(
                reader,
                &registry,
                &endpoint,
                None,
                "application/json",
                cancel,
            )
            .await
            {
                Ok(body) => body,
                Err(error) => return failed(error),
            };
            let Ok(rows) = serde_json::from_str::<Vec<crate::published::WordpressPost>>(&body)
            else {
                return error_message("parser-changed");
            };
            let finished = rows.len() < 100;
            if rows.len() > 100 {
                return error_message("parser-changed");
            }
            posts.extend(rows);
            if !crate::published::valid_wordpress_posts(&posts, category.id) {
                return error_message("parser-changed");
            }
            if finished {
                return ReadOutcome::Complete(
                    json!(crate::published::WordpressListing { category, posts }).to_string(),
                );
            }
        }
        return error_message("listing-page-limit");
    }
    if let Some(id) = url.strip_prefix("https://streamcenter.st/watch/") {
        let Some((_, _, source_id)) = crate::listing_json::streamcenter_event_identity(id) else {
            return error_message("unsupported-discovery-address");
        };
        let Some(source) = registry.get(source_id) else {
            return error_message("unsupported-discovery-address");
        };
        let event =
            match catalog_event(reader, &registry, state, source_id, &source.url, id, cancel).await
            {
                Ok(event) => event,
                Err(error) => return failed(error),
            };
        let endpoint = format!("https://streamcenter.st/api/stream/iframe/{id}");
        let body = match read_page(
            reader,
            &registry,
            &endpoint,
            None,
            "application/json",
            cancel,
        )
        .await
        {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        let Ok(streams) = serde_json::from_str::<Value>(&body) else {
            return error_message("parser-changed");
        };
        if streams.as_array().is_none_or(|rows| rows.len() > 24) {
            return error_message("parser-changed");
        }
        return ReadOutcome::Complete(format!(r#"{{"event":{event},"streams":{streams}}}"#));
    }
    if url == SPORTSFEED24_CATALOG {
        let names = [
            "", "NFL", "NBA", "NHL", "MLB", "F1", "motogp", "UFC", "Boxing",
        ];
        let futures = names.iter().map(|name| {
            let registry = registry.clone();
            async move {
                let body = if name.is_empty() {
                    "{}".to_string()
                } else {
                    json!({"categoryName":name}).to_string()
                };
                let page = read_page(
                    reader,
                    &registry,
                    url,
                    Some(&RequestBody::Json(body)),
                    "application/json",
                    cancel,
                )
                .await?;
                crate::listing_json::parse_sportsfeed_category(&page).map_err(failure)
            }
        });
        let settled = join_all(futures).await;
        if cancel.is_cancelled() {
            return error_message("aborted");
        }
        let mut categories = Vec::new();
        let mut errors = Vec::new();
        for item in settled {
            match item {
                Ok(category) => categories.push(category),
                Err(error) => errors.push(error),
            }
        }
        let complete = errors.is_empty();
        let body = json!({"categories":categories,"complete":complete}).to_string();
        if complete {
            return ReadOutcome::Complete(body);
        }
        let retry = errors
            .iter()
            .filter_map(|error| error.retry_after_ms)
            .max()
            .unwrap_or(0);
        let selected = errors
            .iter()
            .find(|error| matches!(error.message.as_str(), "http-429" | "rate-limited"))
            .unwrap_or(&errors[0]);
        let failure = FetchFailure {
            message: selected.message.clone(),
            retry_after_ms: Some(retry),
        };
        return if categories.is_empty() {
            failed(failure)
        } else {
            ReadOutcome::Partial { body, failure }
        };
    }
    if url == crate::listing_json::SPORTSBITE_MATCHES {
        use crate::listing_json::{SPORTSBITE_BOARD, SportsbitePages};
        let (matches, board) = tokio::join!(
            biased;
            read_page(reader, &registry, url, None, "application/json", cancel),
            read_page(reader, &registry, SPORTSBITE_BOARD, None, "application/json", cancel),
        );
        if cancel.is_cancelled() {
            return error_message("aborted");
        }
        return match (matches, board) {
            (Ok(matches), Ok(board)) => ReadOutcome::Complete(
                serde_json::to_string(&SportsbitePages { matches, board })
                    .expect("catalog strings"),
            ),
            (Ok(body), Err(failure)) | (Err(failure), Ok(body)) => {
                ReadOutcome::Partial { body, failure }
            }
            (Err(first), Err(second)) => failed(if first.retry_after_ms >= second.retry_after_ms {
                first
            } else {
                second
            }),
        };
    }
    if let Some((source, id)) = crate::embed_catalog::detail(url)
        && let Some(endpoint) = crate::embed_catalog::endpoint(source)
    {
        return match catalog_event(reader, &registry, state, source, endpoint, id, cancel).await {
            Ok(body) => ReadOutcome::Complete(body),
            Err(error) => failed(error),
        };
    }
    if matches!(
        url,
        crate::embed_catalog::ROCKY | crate::embed_catalog::FREE
    ) || url == LIVESPORTPRO_CATALOG
        || url == "https://sportsbite.org/matches"
    {
        return match read_page(reader, &registry, url, None, "application/json", cancel).await {
            Ok(body) => ReadOutcome::Complete(body),
            Err(error) => failed(error),
        };
    }
    if let Some(id) = url.strip_prefix("https://api.kultsport.com/api/matches/all#") {
        return match catalog_event(
            reader,
            &registry,
            state,
            "livesportpro",
            LIVESPORTPRO_CATALOG,
            id,
            cancel,
        )
        .await
        {
            Ok(body) => ReadOutcome::Complete(body),
            Err(error) => failed(error),
        };
    }
    if let Some(id) = url
        .strip_prefix("https://sportsbite.org/event/")
        .or_else(|| url.strip_prefix("https://sportsbite.org/watch/"))
        .filter(|id| crate::listing_json::sportsbite_event_url(id).as_deref() == Some(url))
    {
        let (key, endpoint) = if id.starts_with("ppv-") {
            (
                crate::listing_json::SPORTSBITE_BOARD,
                crate::listing_json::SPORTSBITE_BOARD,
            )
        } else {
            ("sportsbite", crate::listing_json::SPORTSBITE_MATCHES)
        };
        return match catalog_event(reader, &registry, state, key, endpoint, id, cancel).await {
            Ok(body) => ReadOutcome::Complete(body),
            Err(error) => failed(error),
        };
    }
    if let Some([team_a, team_b]) = crate::event_policy::sportsfeed_teams(url) {
        let body = json!({"teamA":team_a,"teamB":team_b}).to_string();
        return match read_page(
            reader,
            &registry,
            "https://bestfreestreaming.app/api/xrhs",
            Some(&RequestBody::Json(body)),
            "application/json",
            cancel,
        )
        .await
        {
            Ok(body) => ReadOutcome::Complete(body),
            Err(error) => failed(error),
        };
    }
    if let Some(id) = swac_program_id(url) {
        let Some(api) = swac_api_url("getVideo", &id) else {
            return error_message("unsupported-discovery-address");
        };
        return match read_page(reader, &registry, &api, None, "application/json", cancel).await {
            Ok(body) => ReadOutcome::Complete(body),
            Err(error) => failed(error),
        };
    }
    if allowed_discovery_url(url, &registry)
        && Url::parse(url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_string))
            .as_deref()
            == Some("ppv.st")
    {
        let body = match read_page(
            reader,
            &registry,
            "https://api.ppv.st/api/streams",
            None,
            "application/json",
            cancel,
        )
        .await
        {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        let Ok(catalog) = serde_json::from_str::<Value>(&body) else {
            return error_message("parser-changed");
        };
        let Some(groups) = catalog.get("streams").and_then(Value::as_array) else {
            return error_message("parser-changed");
        };
        if catalog.get("success") != Some(&Value::Bool(true))
            || groups.iter().any(|group| {
                group.get("category").and_then(Value::as_str).is_none()
                    || group.get("streams").and_then(Value::as_array).is_none()
            })
        {
            return error_message("parser-changed");
        }
        let path = Url::parse(url)
            .ok()
            .map(|url| url.path().trim_start_matches("/live/").to_string())
            .unwrap_or_default();
        let categories = [
            "American Football",
            "Basketball",
            "Ice Hockey",
            "Baseball",
            "Motorsports",
            "Wrestling",
        ];
        let events: Vec<&Value> = groups
            .iter()
            .filter(|group| {
                group
                    .get("category")
                    .and_then(Value::as_str)
                    .is_some_and(|name| categories.contains(&name))
            })
            .flat_map(|group| group["streams"].as_array().into_iter().flatten())
            .filter(|event| {
                event
                    .get("id")
                    .and_then(Value::as_i64)
                    .is_some_and(|id| id > 0)
                    && event
                        .get("name")
                        .and_then(Value::as_str)
                        .is_some_and(|name| !name.is_empty())
                    && event.get("tag").and_then(Value::as_str).is_some()
                    && event.get("uri_name").and_then(Value::as_str) == Some(path.as_str())
                    && event
                        .get("starts_at")
                        .and_then(Value::as_i64)
                        .is_some_and(|at| at > 0)
            })
            .collect();
        return if events.len() == 1 {
            ReadOutcome::Complete(events[0].to_string())
        } else {
            error_message("parser-changed")
        };
    }
    if url == "https://isportsurge.ws/index6" {
        let categories = [
            "https://isportsurge.ws/nfl/livestreams3",
            "https://isportsurge.ws/cfb/livestreams2",
            "https://isportsurge.ws/nba/livestreams3",
            "https://isportsurge.ws/nhl/livestreams3",
            "https://isportsurge.ws/mlb/livestreams2",
            "https://isportsurge.ws/f1/livestreams2",
        ];
        let settled = join_all(
            categories
                .iter()
                .map(|url| read_page(reader, &registry, url, None, "text/html", cancel)),
        )
        .await;
        if cancel.is_cancelled() {
            return error_message("aborted");
        }
        let mut pages = Vec::new();
        let mut errors = Vec::new();
        for item in settled {
            match item {
                Ok(body) => {
                    let doc = crate::html::HtmlDoc::parse(&body);
                    pages.push(
                        doc.select("body")
                            .first()
                            .map(|body| body.inner_html())
                            .unwrap_or_default(),
                    );
                }
                Err(error) => errors.push(error),
            }
        }
        let body = format!("<main>{}</main>", pages.join(""));
        if errors.is_empty() {
            return ReadOutcome::Complete(body);
        }
        let retry = errors
            .iter()
            .filter_map(|error| error.retry_after_ms)
            .max()
            .unwrap_or(0);
        let selected = errors
            .iter()
            .find(|error| matches!(error.message.as_str(), "http-429" | "rate-limited"))
            .unwrap_or(&errors[0]);
        let failure = FetchFailure {
            message: selected.message.clone(),
            retry_after_ms: Some(retry),
        };
        return if pages.is_empty() {
            failed(failure)
        } else {
            ReadOutcome::Partial { body, failure }
        };
    }
    let accept = if shared_catalog_url(url) || url == SWAC_CATALOG_URL {
        "application/json"
    } else {
        "text/html"
    };
    let html = match read_page(reader, &registry, url, None, accept, cancel).await {
        Ok(body) => body,
        Err(error) => return failed(error),
    };
    if let Some(form) = crate::source_api::livetv_form(url, &html) {
        let feed = match read_page(
            reader,
            &registry,
            "https://livetv.sx/ajax/renewlinks.php",
            Some(&RequestBody::Form(form)),
            "text/html",
            cancel,
        )
        .await
        {
            Ok(body) => body,
            Err(error) => return failed(error),
        };
        if !feed.trim_start().starts_with('<') {
            return error_message("parser-changed");
        }
        return ReadOutcome::Complete(
            serde_json::to_string(&crate::source_api::ApiDetail::LiveTv { html, feed })
                .expect("typed LiveTV feed"),
        );
    }
    ReadOutcome::Complete(html)
}

fn get_method() -> String {
    "GET".to_string()
}
fn ok_status() -> u16 {
    200
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureChunk {
    pub body: String,
    #[serde(default)]
    pub delay_ms: u64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FixtureScript {
    pub url: String,
    #[serde(default)]
    pub clock_ms: Option<i64>,
    #[serde(default = "get_method")]
    pub method: String,
    #[serde(default)]
    pub request_body: Option<String>,
    #[serde(default = "ok_status")]
    pub status: u16,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub chunks: Option<Vec<FixtureChunk>>,
    #[serde(default)]
    pub delay_ms: u64,
    #[serde(default)]
    pub pending: bool,
    #[serde(default)]
    pub gate: Option<String>,
    #[serde(default)]
    pub failure: Option<FetchFailure>,
}

#[derive(Clone, serde::Serialize)]
pub struct FixtureRequest {
    pub method: String,
    pub url: String,
    pub body: Option<String>,
    pub accept: String,
}

enum FixtureReply {
    Ready(Result<PageResponse, FetchFailure>),
    Script(FixtureScript),
}

type FixtureKey = (String, String, Option<String>);
type FixtureResponses = HashMap<FixtureKey, VecDeque<FixtureReply>>;

#[derive(Clone, Default)]
pub struct FixtureTransport {
    clock_ms: Arc<Mutex<Option<i64>>>,
    resources: Arc<RequestResources>,
    responses: Arc<Mutex<FixtureResponses>>,
    requests: Arc<Mutex<Vec<FixtureRequest>>>,
    cancels: Arc<Mutex<Vec<String>>>,
    gates: Arc<Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>>,
}

impl FixtureTransport {
    pub fn release_gate(&self, gate: &str) {
        self.gates
            .lock()
            .entry(gate.to_owned())
            .or_insert_with(|| tokio::sync::watch::channel(false).0)
            .send_replace(true);
    }
    pub fn enqueue(
        &self,
        url: &str,
        body: Option<&str>,
        response: Result<PageResponse, FetchFailure>,
    ) {
        let method = if body.is_some() { "POST" } else { "GET" };
        self.responses
            .lock()
            .entry((method.into(), url.into(), body.map(str::to_string)))
            .or_default()
            .push_back(FixtureReply::Ready(response));
    }

    pub fn enqueue_script(&self, script: FixtureScript) -> Result<(), CollectorError> {
        if !matches!(script.method.as_str(), "GET" | "POST")
            || script.method == "GET" && script.request_body.is_some()
        {
            return Err(CollectorError::InvalidInput(
                "invalid fixture method".into(),
            ));
        }
        if let Some(at) = script.clock_ms {
            *self.clock_ms.lock() = Some(at);
        }
        let key = (
            script.method.clone(),
            script.url.clone(),
            script.request_body.clone(),
        );
        self.responses
            .lock()
            .entry(key)
            .or_default()
            .push_back(FixtureReply::Script(script));
        Ok(())
    }

    pub fn requests(&self) -> Vec<FixtureRequest> {
        self.requests.lock().clone()
    }
    pub fn cancels(&self) -> Vec<String> {
        self.cancels.lock().clone()
    }

    async fn pause(
        &self,
        url: &str,
        delay_ms: u64,
        cancel: &CancellationToken,
    ) -> Result<(), FetchFailure> {
        if cancel.is_cancelled() {
            self.cancels.lock().push(url.to_string());
            return Err(failure("aborted"));
        }
        if delay_ms > 0 {
            tokio::select! {
                _ = cancel.cancelled() => {
                    self.cancels.lock().push(url.to_string());
                    return Err(failure("aborted"));
                }
                _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
            }
        }
        Ok(())
    }
}

impl PageReader for FixtureTransport {
    fn observation_time(&self) -> i64 {
        self.clock_ms.lock().unwrap_or_else(now_ms)
    }
    fn resources(&self) -> &Arc<RequestResources> {
        &self.resources
    }

    async fn request_wire(
        &self,
        url: &str,
        body: Option<&RequestBody>,
        accept: &str,
        cancel: &CancellationToken,
    ) -> Result<PageResponse, FetchFailure> {
        let method = if body.is_some() { "POST" } else { "GET" };
        self.requests.lock().push(FixtureRequest {
            method: method.into(),
            url: url.into(),
            body: body.map(|body| body.text().to_string()),
            accept: accept.into(),
        });
        self.pause(url, 0, cancel).await?;
        let reply = self
            .responses
            .lock()
            .get_mut(&(
                method.into(),
                url.into(),
                body.map(|body| body.text().to_string()),
            ))
            .and_then(VecDeque::pop_front)
            .ok_or_else(|| failure("fixture-missing"))?;
        match reply {
            FixtureReply::Ready(response) => response,
            FixtureReply::Script(script) => {
                self.pause(url, script.delay_ms, cancel).await?;
                if let Some(gate) = script.gate {
                    let mut released = self
                        .gates
                        .lock()
                        .entry(gate)
                        .or_insert_with(|| tokio::sync::watch::channel(false).0)
                        .subscribe();
                    while !*released.borrow_and_update() {
                        tokio::select! {
                            _=cancel.cancelled()=>{self.cancels.lock().push(url.to_owned());return Err(failure("aborted"));},
                            result=released.changed()=>{if result.is_err(){return Err(failure("fixture-gate-closed"));}}
                        }
                    }
                }
                if script.pending {
                    cancel.cancelled().await;
                    self.cancels.lock().push(url.to_string());
                    return Err(failure("aborted"));
                }
                if let Some(error) = script.failure {
                    return Err(error);
                }
                let bytes = if let Some(chunks) = script.chunks {
                    let mut bytes = Vec::new();
                    let byte_limit = page_byte_limit(url);
                    for chunk in chunks {
                        self.pause(url, chunk.delay_ms, cancel).await?;
                        bytes.extend_from_slice(chunk.body.as_bytes());
                        if bytes.len() > byte_limit {
                            return Err(failure("response-too-large"));
                        }
                    }
                    Some(bytes)
                } else {
                    script.body.map(String::into_bytes)
                };
                let header = |key: &str| {
                    script
                        .headers
                        .iter()
                        .find(|(name, _)| name.eq_ignore_ascii_case(key))
                        .map(|(_, value)| value.clone())
                };
                Ok(PageResponse {
                    status: script.status,
                    location: header("location"),
                    retry_after: header("retry-after"),
                    body: bytes,
                })
            }
        }
    }
}

#[derive(Clone)]
pub enum HttpBackend {
    Native(ReqwestTransport),
    Fixture(Arc<FixtureTransport>),
}

impl HttpBackend {
    pub fn new(fixture_mode: bool) -> Result<Self, CollectorError> {
        if fixture_mode {
            Ok(Self::Fixture(Arc::new(FixtureTransport::default())))
        } else {
            Ok(Self::Native(ReqwestTransport::new()?))
        }
    }

    pub fn fixture(&self) -> Option<&Arc<FixtureTransport>> {
        match self {
            Self::Fixture(fixture) => Some(fixture),
            Self::Native(_) => None,
        }
    }
}

impl PageReader for HttpBackend {
    fn observation_time(&self) -> i64 {
        match self {
            Self::Native(reader) => reader.observation_time(),
            Self::Fixture(reader) => reader.observation_time(),
        }
    }
    fn resources(&self) -> &Arc<RequestResources> {
        match self {
            Self::Native(native) => native.resources(),
            Self::Fixture(fixture) => fixture.resources(),
        }
    }

    async fn request_wire(
        &self,
        url: &str,
        body: Option<&RequestBody>,
        accept: &str,
        cancel: &CancellationToken,
    ) -> Result<PageResponse, FetchFailure> {
        match self {
            Self::Native(native) => native.request_wire(url, body, accept, cancel).await,
            Self::Fixture(fixture) => fixture.request_wire(url, body, accept, cancel).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn gated_page(url: &str, gate: &str) -> FixtureScript {
        FixtureScript {
            url: url.into(),
            clock_ms: None,
            method: "GET".into(),
            request_body: None,
            status: 200,
            headers: HashMap::new(),
            body: Some("page".into()),
            chunks: None,
            delay_ms: 0,
            pending: false,
            gate: Some(gate.into()),
            failure: None,
        }
    }

    async fn wait_for_requests(transport: &FixtureTransport, count: usize) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while transport.requests().len() < count {
                tokio::task::yield_now().await;
            }
            for _ in 0..64 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn network_budget_limits_actual_origin_reads_without_blocking_other_origins() {
        let backend = Arc::new(HttpBackend::new(true).unwrap());
        let fixture = backend.fixture().unwrap();
        let cancel = CancellationToken::new();
        let mut reads = Vec::new();
        for index in 0..24 {
            let url = format!("https://busy.example/{index}");
            fixture.enqueue_script(gated_page(&url, "busy")).unwrap();
            let reader = backend.clone();
            let token = cancel.clone();
            reads.push(tokio::spawn(async move {
                reader.request(&url, None, "text/html", &token).await
            }));
        }
        wait_for_requests(fixture, 6).await;
        let reader = backend.clone();
        let token = cancel.clone();
        fixture
            .enqueue_script(gated_page("https://other.example/page", "other"))
            .unwrap();
        reads.push(tokio::spawn(async move {
            reader
                .request("https://other.example/page", None, "text/html", &token)
                .await
        }));
        wait_for_requests(fixture, 7).await;
        let requests = fixture.requests();
        cancel.cancel();
        for read in reads {
            assert_eq!(read.await.unwrap().err().unwrap().message, "aborted");
        }
        assert_eq!(
            requests
                .iter()
                .filter(|read| read.url.starts_with("https://busy.example/"))
                .count(),
            6
        );
        assert!(
            requests
                .iter()
                .any(|read| read.url == "https://other.example/page")
        );
    }

    #[tokio::test]
    async fn network_budget_limits_total_wire_reads_and_releases_cancelled_work() {
        let backend = Arc::new(HttpBackend::new(true).unwrap());
        let fixture = backend.fixture().unwrap();
        let cancel = CancellationToken::new();
        let mut reads = Vec::new();
        for index in 0..24 {
            let url = format!("https://origin{index}.example/page");
            fixture.enqueue_script(gated_page(&url, "all")).unwrap();
            let reader = backend.clone();
            let token = cancel.clone();
            reads.push(tokio::spawn(async move {
                reader.request(&url, None, "text/html", &token).await
            }));
        }
        wait_for_requests(fixture, 16).await;
        let admitted = fixture.requests().len();
        cancel.cancel();
        for read in reads {
            assert_eq!(read.await.unwrap().err().unwrap().message, "aborted");
        }
        fixture.enqueue(
            "https://fresh.example/page",
            None,
            Ok(PageResponse {
                status: 200,
                location: None,
                retry_after: None,
                body: Some(b"fresh".to_vec()),
            }),
        );
        let response = backend
            .request(
                "https://fresh.example/page",
                None,
                "text/html",
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        assert_eq!(response.body, Some(b"fresh".to_vec()));
        assert_eq!(admitted, 16);
        assert_eq!(fixture.requests().len(), 17);
    }

    #[tokio::test]
    async fn interrupted_catalog_reads_retry_only_the_missing_category_once() {
        let transport = FixtureTransport::default();
        let cancel = CancellationToken::new();
        let sportsfeed = "https://bestfreestreaming.app/api/xhr";
        let nba = RequestBody::Json(r#"{"categoryName":"NBA"}"#.into());
        let nhl = RequestBody::Json(r#"{"categoryName":"NHL"}"#.into());
        let completed = || {
            Ok(PageResponse {
                status: 200,
                body: Some(b"[]".to_vec()),
                location: None,
                retry_after: None,
            })
        };
        transport.enqueue(sportsfeed, Some(nba.text()), completed());
        transport.enqueue(sportsfeed, Some(nhl.text()), Err(failure("fetch failed")));
        transport.enqueue(sportsfeed, Some(nhl.text()), completed());
        let (a, b) = tokio::join!(
            transport.request(sportsfeed, Some(&nba), "application/json", &cancel),
            transport.request(sportsfeed, Some(&nhl), "application/json", &cancel),
        );
        assert_eq!(a.unwrap().status, 200);
        assert_eq!(b.unwrap().status, 200);
        let requests = transport.requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(
            requests
                .iter()
                .filter(|r| r.body.as_deref() == Some(nba.text()))
                .count(),
            1
        );

        let url = "https://api.kultsport.com/api/matches/all";
        for _ in 0..2 {
            transport.enqueue(url, None, Err(failure("fetch failed")));
        }
        transport.enqueue(url, None, completed());
        let result = transport
            .request(url, None, "application/json", &cancel)
            .await;
        assert_eq!(result.err().unwrap().message, "fetch failed");
        assert_eq!(transport.requests().len(), 5);
    }

    #[tokio::test]
    async fn collector_does_not_repeat_backoffs_timeouts_or_unknown_posts() {
        let transport = FixtureTransport::default();
        let cancel = CancellationToken::new();
        let url = "https://api.kultsport.com/api/matches/all";
        transport.enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 429,
                location: None,
                retry_after: Some("30".into()),
                body: None,
            }),
        );
        let page = transport
            .request(url, None, "application/json", &cancel)
            .await
            .unwrap();
        assert_eq!(page.retry_after.as_deref(), Some("30"));
        transport.enqueue(url, None, Err(failure("timed out")));
        assert_eq!(
            transport
                .request(url, None, "application/json", &cancel)
                .await
                .err()
                .unwrap()
                .message,
            "timed out"
        );
        let post = RequestBody::Form("a=1".into());
        transport.enqueue(url, Some(post.text()), Err(failure("fetch failed")));
        assert_eq!(
            transport
                .request(url, Some(&post), "application/json", &cancel)
                .await
                .err()
                .unwrap()
                .message,
            "fetch failed"
        );
        assert_eq!(transport.requests().len(), 3);
    }

    #[tokio::test]
    async fn overlapping_catalog_reads_share_only_the_in_flight_response() {
        let backend = Arc::new(HttpBackend::new(true).unwrap());
        let fixture = backend.fixture().unwrap();
        let url = "https://api.ppv.st/api/streams";
        fixture.enqueue_script(gated_page(url, "catalog")).unwrap();
        let reader = backend.clone();
        let first = tokio::spawn(async move {
            reader
                .request(url, None, "application/json", &CancellationToken::new())
                .await
        });
        wait_for_requests(fixture, 1).await;
        let reader = backend.clone();
        let second = tokio::spawn(async move {
            reader
                .request(url, None, "application/json", &CancellationToken::new())
                .await
        });
        for _ in 0..64 {
            tokio::task::yield_now().await;
        }
        fixture.release_gate("catalog");
        let first = first.await.unwrap().map(|page| page.body);
        let second = second.await.unwrap().map(|page| page.body);
        fixture.enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 200,
                location: None,
                retry_after: None,
                body: Some(b"changed".to_vec()),
            }),
        );
        let fresh = backend
            .request(url, None, "application/json", &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(first, Ok(Some(b"page".to_vec())));
        assert_eq!(second, Ok(Some(b"page".to_vec())));
        assert_eq!(fresh.body, Some(b"changed".to_vec()));
        assert_eq!(fixture.requests().len(), 2);
    }

    #[tokio::test]
    async fn a_cancelled_catalog_leader_does_not_cancel_another_waiter() {
        let backend = Arc::new(HttpBackend::new(true).unwrap());
        let fixture = backend.fixture().unwrap();
        let url = crate::listing_json::TVAPP_CATALOG;
        fixture.enqueue_script(gated_page(url, "catalog")).unwrap();
        let cancelled = CancellationToken::new();
        let token = cancelled.clone();
        let reader = backend.clone();
        let first =
            tokio::spawn(
                async move { reader.request(url, None, "application/json", &token).await },
            );
        wait_for_requests(fixture, 1).await;
        let reader = backend.clone();
        let second = tokio::spawn(async move {
            reader
                .request(url, None, "application/json", &CancellationToken::new())
                .await
        });
        for _ in 0..64 {
            tokio::task::yield_now().await;
        }
        cancelled.cancel();
        let first = first.await.unwrap().err().unwrap();
        fixture.release_gate("catalog");
        let second = second.await.unwrap().map(|page| page.body);
        assert_eq!(first.message, "aborted");
        assert_eq!(second, Ok(Some(b"page".to_vec())));
        assert_eq!(fixture.requests().len(), 1);
        assert!(fixture.cancels().is_empty());
    }

    #[tokio::test]
    async fn cancelling_every_catalog_waiter_aborts_wire_work_and_allows_a_fresh_read() {
        let backend = Arc::new(HttpBackend::new(true).unwrap());
        let fixture = backend.fixture().unwrap();
        let url = "https://api.ppv.st/api/streams";
        fixture
            .enqueue_script(gated_page(url, "cancelled"))
            .unwrap();
        let cancel = CancellationToken::new();
        let token = cancel.clone();
        let reader = backend.clone();
        let first =
            tokio::spawn(
                async move { reader.request(url, None, "application/json", &token).await },
            );
        wait_for_requests(fixture, 1).await;
        let token = cancel.clone();
        let reader = backend.clone();
        let second =
            tokio::spawn(
                async move { reader.request(url, None, "application/json", &token).await },
            );
        for _ in 0..64 {
            tokio::task::yield_now().await;
        }
        cancel.cancel();
        assert_eq!(first.await.unwrap().err().unwrap().message, "aborted");
        assert_eq!(second.await.unwrap().err().unwrap().message, "aborted");
        tokio::time::timeout(Duration::from_secs(2), async {
            while fixture.cancels().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        fixture.enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 429,
                location: None,
                retry_after: Some("5".into()),
                body: None,
            }),
        );
        let fresh = backend
            .request(url, None, "application/json", &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!((fresh.status, fresh.retry_after), (429, Some("5".into())));
        assert_eq!(fixture.requests().len(), 2);
    }

    #[tokio::test]
    async fn nested_category_reads_use_the_same_destination_budget() {
        let collector = crate::Collector::new(
            include_str!("../../../lib/football/source-registry.json").into(),
            Some(true),
        )
        .unwrap();
        let fixture = collector.http.fixture().unwrap();
        for path in [
            "nfl/livestreams3",
            "cfb/livestreams2",
            "nba/livestreams3",
            "nhl/livestreams3",
            "mlb/livestreams2",
            "f1/livestreams2",
        ] {
            let mut script = gated_page(&format!("https://isportsurge.ws/{path}"), "categories");
            script.body = Some(format!("<html><body><p>{path}</p></body></html>"));
            fixture.enqueue_script(script).unwrap();
        }
        let mut reads = Vec::new();
        for _ in 0..2 {
            let backend = collector.http.clone();
            let state = collector.state.clone();
            reads.push(tokio::spawn(async move {
                read_html_with(
                    &backend,
                    &state,
                    "https://isportsurge.ws/index6",
                    &CancellationToken::new(),
                )
                .await
            }));
        }
        wait_for_requests(fixture, 6).await;
        let extra = "https://isportsurge.ws/";
        fixture
            .enqueue_script(gated_page(extra, "categories"))
            .unwrap();
        let cancel = CancellationToken::new();
        let read = collector.http.request(extra, None, "text/html", &cancel);
        tokio::pin!(read);
        assert!(futures_util::poll!(&mut read).is_pending());
        tokio::task::yield_now().await;
        assert_eq!(fixture.requests().len(), 6);
        fixture.release_gate("categories");
        for read in reads {
            let ReadOutcome::Complete(body) = read.await.unwrap() else {
                panic!("category collection failed");
            };
            assert_eq!(
                body,
                "<main><p>nfl/livestreams3</p><p>cfb/livestreams2</p><p>nba/livestreams3</p><p>nhl/livestreams3</p><p>mlb/livestreams2</p><p>f1/livestreams2</p></main>"
            );
        }
        assert_eq!(
            read.await.unwrap().body.as_deref(),
            Some(b"page".as_slice())
        );
        assert_eq!(fixture.requests().len(), 7);
    }

    #[tokio::test]
    async fn admission_wait_does_not_consume_the_wire_deadline() {
        let backend = Arc::new(HttpBackend::new(true).unwrap());
        let url = "https://ms.buffstream.io/cfb-streams-live-26";
        let token = CancellationToken::new();
        let mut held = Vec::new();
        for _ in 0..6 {
            held.push(backend.resources().acquire(url, &token).await.unwrap());
        }
        backend.fixture().unwrap().enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 200,
                location: None,
                retry_after: None,
                body: Some(b"fresh".to_vec()),
            }),
        );
        let reader = backend.clone();
        let read = tokio::spawn(async move {
            let registry =
                SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                    .unwrap();
            read_page(
                &*reader,
                &registry,
                url,
                None,
                "text/html",
                &CancellationToken::new(),
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(10_100)).await;
        drop(held);
        assert_eq!(read.await.unwrap(), Ok("fresh".into()));
        assert_eq!(backend.fixture().unwrap().requests().len(), 1);
    }

    fn gzip(body: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(body).unwrap();
        encoder.finish().unwrap()
    }

    fn deflate(body: &[u8]) -> Vec<u8> {
        let mut encoder =
            flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(body).unwrap();
        encoder.finish().unwrap()
    }

    fn brotli(body: &[u8]) -> Vec<u8> {
        let mut compressed = Vec::new();
        {
            let mut encoder = brotli::CompressorWriter::new(&mut compressed, 4096, 4, 22);
            encoder.write_all(body).unwrap();
        }
        compressed
    }

    fn encoded_page(
        coding: &'static str,
        payload: Vec<u8>,
    ) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut block = [0_u8; 1024];
            while !request.ends_with(b"\r\n\r\n") {
                let length = socket.read(&mut block).unwrap();
                if length == 0 {
                    break;
                }
                request.extend_from_slice(&block[..length]);
            }
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Encoding: {coding}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                payload.len()
            );
            socket.write_all(header.as_bytes()).unwrap();
            let _ = socket.write_all(&payload);
            String::from_utf8(request).unwrap()
        });
        (format!("http://{address}/fixture"), server)
    }

    #[tokio::test]
    async fn native_post_requests_preserve_form_encoding_and_public_schedule_headers() {
        for (body, content_type, token) in [
            (
                RequestBody::Form("eid=572367416&lng=en".into()),
                Some("application/x-www-form-urlencoded"),
                None,
            ),
            (
                RequestBody::Schedule("fixture-public-page-token".into()),
                None,
                Some("fixture-public-page-token"),
            ),
            (
                RequestBody::Json("{}".into()),
                Some("application/json"),
                None,
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/fixture", listener.local_addr().unwrap());
            let expected_body = body.text().to_string();
            let length = expected_body.len();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut block = [0_u8; 1024];
                loop {
                    let read = socket.read(&mut block).unwrap();
                    assert!(read > 0);
                    request.extend_from_slice(&block[..read]);
                    assert!(request.len() <= 8192);
                    if let Some(end) = request.windows(4).position(|part| part == b"\r\n\r\n")
                        && request.len() >= end + 4 + length
                    {
                        break;
                    }
                }
                socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                    )
                    .unwrap();
                String::from_utf8(request).unwrap()
            });
            let reader = ReqwestTransport::new().unwrap();
            let response = reader
                .request(
                    &url,
                    Some(&body),
                    "application/json",
                    &CancellationToken::new(),
                )
                .await
                .unwrap();
            assert_eq!(response.status, 200);
            let request = server.join().unwrap();
            let (headers, actual_body) = request.split_once("\r\n\r\n").unwrap();
            assert!(headers.starts_with("POST /fixture HTTP/1.1\r\n"));
            assert_eq!(actual_body, expected_body);
            let headers = headers.to_ascii_lowercase();
            match content_type {
                Some(content_type) => {
                    assert!(headers.contains(&format!("content-type: {content_type}")))
                }
                None => assert!(!headers.contains("content-type:")),
            }
            match token {
                Some(token) => assert!(headers.contains(&format!("fetch-token: {token}"))),
                None => assert!(!headers.contains("fetch-token:")),
            }
        }
    }

    #[tokio::test]
    async fn native_transport_decodes_compressed_body_before_enforcing_page_cap() {
        let reader = ReqwestTransport::new().unwrap();
        let small = b"collector decoded page";
        for (coding, compressed) in [
            ("gzip", gzip(small)),
            ("br", brotli(small)),
            ("deflate", deflate(small)),
        ] {
            let (url, server) = encoded_page(coding, compressed);
            let page = reader
                .request(&url, None, "text/html", &CancellationToken::new())
                .await
                .unwrap();
            assert_eq!(page.body.as_deref(), Some(&small[..]), "{coding}");
            let request = server.join().unwrap().to_ascii_lowercase();
            assert!(request.contains("accept-encoding:"));
            for supported in ["gzip", "br", "deflate"] {
                assert!(
                    request.contains(supported),
                    "missing {supported} in {request}"
                );
            }
        }

        let expanded = vec![b'x'; 2 * 1024 * 1024 + 1];
        let (url, server) = encoded_page("gzip", gzip(&expanded));
        let failure = match reader
            .request(&url, None, "text/html", &CancellationToken::new())
            .await
        {
            Err(failure) => failure,
            Ok(_) => panic!("decoded oversized response was accepted"),
        };
        server.join().unwrap();
        assert_eq!(failure.message, "response-too-large");
    }

    #[test]
    fn discovery_policy_keeps_source_specific_paths() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        assert!(allowed_discovery_url(
            "https://ms.buffstream.io/cfb-streams/montana-state-live-stream",
            &registry
        ));
        assert!(allowed_discovery_url(
            "https://api.kultsport.com/api/matches/all#event_123",
            &registry
        ));
        assert!(!allowed_discovery_url(
            "https://api.kultsport.com/other",
            &registry
        ));
        for path in [
            "/formula1-streams/",
            "/motogp-streams/",
            "/boxing-live-streams",
            "/Jake-Paul-vs-Cedric-Doumbe/80761",
        ] {
            assert!(
                allowed_discovery_url(&format!("https://www.sportsurge.casa{path}"), &registry),
                "{path}"
            );
        }
        for path in [
            "/nfl",
            "/nba-streams",
            "/boxing-live-streams/",
            "/formula1-streams",
        ] {
            assert!(
                !allowed_discovery_url(&format!("https://www.sportsurge.casa{path}"), &registry),
                "{path}"
            );
        }
        assert!(!allowed_discovery_url(
            "https://sportsurge.casa/boxing-live-streams",
            &registry
        ));
        assert!(!allowed_discovery_url("https://example.com/", &registry));
        for path in [
            "/update/nfl",
            "/update/f1",
            "/game/m-buffalo-bills-vs-new-york-jets-1115",
        ] {
            assert!(
                allowed_discovery_url(&format!("https://methstreams.ch{path}"), &registry),
                "{path}"
            );
        }
        for path in [
            "/",
            "/update/soccer",
            "/game/nfl-network-m",
            "/blog/",
            "/update/nfl?x=1",
        ] {
            assert!(
                !allowed_discovery_url(&format!("https://methstreams.ch{path}"), &registry),
                "{path}"
            );
        }
        assert!(!allowed_discovery_url("https://mlbbite.org/NFL", &registry));
        assert!(allowed_discovery_url("https://foxtrend.fyi/F1", &registry));
        for retired in [
            "https://foxtrend.app/Motor-Sports",
            "https://foxtrend.fyi/F1?x=1",
            "https://foxtrend.fyi/Darts",
        ] {
            assert!(!allowed_discovery_url(retired, &registry), "{retired}");
        }
        assert!(shared_catalog_url(crate::listing_json::TVAPP_CATALOG));
        assert!(shared_catalog_url("https://www.sportsurge.casa/"));
        for allowed in [
            crate::listing_json::TVAPP_CATALOG,
            "https://tvapp1.pk/watch/32003",
        ] {
            assert!(allowed_discovery_url(allowed, &registry), "{allowed}");
        }
        for rejected in [
            "https://tvapp1.pk/api/matches.json?all=1",
            "https://tvapp1.pk/api/streams.json",
            "https://tvapp1.pk/nfl-streams",
            "https://api-backups.handleapi.win/matches/sport/american-football",
        ] {
            assert!(!allowed_discovery_url(rejected, &registry), "{rejected}");
        }
    }

    #[tokio::test]
    async fn nbabite_follows_its_numbered_catalog_landing_page() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let transport = FixtureTransport::default();
        let url = "https://nbabite.vg/";
        transport.enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 302,
                location: Some("/1".into()),
                retry_after: None,
                body: None,
            }),
        );
        transport.enqueue(
            "https://nbabite.vg/1",
            None,
            Ok(PageResponse {
                status: 200,
                location: None,
                retry_after: None,
                body: Some(b"schedule".to_vec()),
            }),
        );
        let result = read_page(
            &transport,
            &registry,
            url,
            None,
            "text/html",
            &CancellationToken::new(),
        )
        .await;
        assert_eq!(result.unwrap(), "schedule");
        for path in ["/1?target=other", "/1/other", "/account", "/00001"] {
            assert!(!allowed_discovery_url(
                &format!("https://nbabite.vg{path}"),
                &registry
            ));
        }
    }

    #[tokio::test]
    async fn event_aliases_share_only_in_flight_downloads_and_cancel_independently() {
        let transport = FixtureTransport::default();
        let url = "https://ms.buffstream.io/cfb-streams/montana-state-live-stream";
        for (gate, body) in [(Some("game"), "first"), (None, "fresh")] {
            transport
                .enqueue_script(
                    serde_json::from_value(json!({
                        "url": url, "gate": gate, "body": body
                    }))
                    .unwrap(),
                )
                .unwrap();
        }

        let first = CancellationToken::new();
        let second = CancellationToken::new();
        let (cancelled, sibling, _) = tokio::join!(
            biased;
            transport.request(url, None, "text/html", &first),
            transport.request(url, None, "text/html", &second),
            async {
                while transport.requests().is_empty() {
                    tokio::task::yield_now().await;
                }
                first.cancel();
                transport.release_gate("game");
            }
        );
        assert_eq!(cancelled.err().unwrap().message, "aborted");
        assert_eq!(transport.requests().len(), 1);
        assert_eq!(sibling.unwrap().body.as_deref(), Some(b"first".as_slice()));
        let next = transport
            .request(url, None, "text/html", &second)
            .await
            .unwrap();
        assert_eq!(next.body.as_deref(), Some(b"fresh".as_slice()));
        assert_eq!(transport.requests().len(), 2);
    }

    #[tokio::test]
    async fn cross_host_redirect_reports_a_moved_source() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let transport = FixtureTransport::default();
        let url = "https://ms.buffstream.io/cfb-streams-live-26";
        transport.enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 301,
                location: Some("https://ms.buffstream.example/cfb-streams-live-26".into()),
                retry_after: None,
                body: None,
            }),
        );
        let failure = read_page(
            &transport,
            &registry,
            url,
            None,
            "text/html",
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(failure.message, "source-moved");
        assert_eq!(
            crate::pipeline::domain::source_failure(&failure.message),
            crate::pipeline::model::SourceFailure::SourceMoved
        );
    }

    #[tokio::test]
    async fn scripted_transport_exercises_status_retry_redirect_and_body_cap() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let transport = FixtureTransport::default();
        let url = "https://ms.buffstream.io/cfb-streams-live-26";
        transport.enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 302,
                location: Some("/cfb-streams/montana-state-live-stream".into()),
                retry_after: None,
                body: None,
            }),
        );
        transport.enqueue(
            "https://ms.buffstream.io/cfb-streams/montana-state-live-stream",
            None,
            Ok(PageResponse {
                status: 200,
                location: None,
                retry_after: None,
                body: Some(b"page".to_vec()),
            }),
        );
        assert_eq!(
            read_page(
                &transport,
                &registry,
                url,
                None,
                "text/html",
                &CancellationToken::new()
            )
            .await
            .unwrap(),
            "page"
        );
        transport.enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 429,
                location: None,
                retry_after: Some("5".into()),
                body: None,
            }),
        );
        assert_eq!(
            read_page(
                &transport,
                &registry,
                url,
                None,
                "text/html",
                &CancellationToken::new()
            )
            .await
            .unwrap_err(),
            FetchFailure {
                message: "http-429".into(),
                retry_after_ms: Some(5000)
            }
        );
        transport.enqueue(
            url,
            None,
            Ok(PageResponse {
                status: 200,
                location: None,
                retry_after: None,
                body: Some(vec![b'x'; 2 * 1024 * 1024 + 1]),
            }),
        );
        assert_eq!(
            read_page(
                &transport,
                &registry,
                url,
                None,
                "text/html",
                &CancellationToken::new()
            )
            .await
            .unwrap_err()
            .message,
            "response-too-large"
        );
    }

    #[tokio::test]
    async fn sportsurgei_larger_page_budget_is_bounded_and_source_specific() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let transport = FixtureTransport::default();
        let sportsurgei = "https://sportsurgei.is/mlb";
        let normal = "https://ms.buffstream.io/cfb-streams-live-26";
        for (url, size, accepted) in [
            (sportsurgei, 2_542_815, true),
            (sportsurgei, 4 * 1024 * 1024 + 1, false),
            (normal, 2 * 1024 * 1024 + 1, false),
        ] {
            transport.enqueue(
                url,
                None,
                Ok(PageResponse {
                    status: 200,
                    location: None,
                    retry_after: None,
                    body: Some(vec![b'x'; size]),
                }),
            );
            let result = read_page(
                &transport,
                &registry,
                url,
                None,
                "text/html",
                &CancellationToken::new(),
            )
            .await;
            if accepted {
                assert_eq!(result.unwrap().len(), size);
            } else {
                assert_eq!(result.unwrap_err().message, "response-too-large");
            }
        }
    }

    #[tokio::test]
    async fn sportsurgei_chunked_fixture_uses_its_page_budget() {
        let registry =
            SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json"))
                .unwrap();
        let transport = FixtureTransport::default();
        let url = "https://sportsurgei.is/mlb";
        transport
            .enqueue_script(FixtureScript {
                url: url.into(),
                clock_ms: None,
                method: "GET".into(),
                request_body: None,
                status: 200,
                headers: HashMap::new(),
                body: None,
                chunks: Some(vec![
                    FixtureChunk {
                        body: "x".repeat(1_500_000),
                        delay_ms: 0,
                    },
                    FixtureChunk {
                        body: "y".repeat(1_042_815),
                        delay_ms: 0,
                    },
                ]),
                delay_ms: 0,
                pending: false,
                gate: None,
                failure: None,
            })
            .unwrap();
        let page = read_page(
            &transport,
            &registry,
            url,
            None,
            "text/html",
            &CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(page.len(), 2_542_815);
        assert_eq!(page.as_bytes()[1_500_000], b'y');
    }
    #[tokio::test]
    async fn native_http_rejects_private_dns_before_opening_a_socket() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let done = Arc::new(AtomicBool::new(false));
        let connections = Arc::new(AtomicUsize::new(0));
        let accept_done = done.clone();
        let accepted = connections.clone();
        let thread = std::thread::spawn(move || {
            while !accept_done.load(Ordering::Relaxed) {
                if listener.accept().is_ok() {
                    accepted.fetch_add(1, Ordering::Relaxed);
                }
                std::thread::sleep(Duration::from_millis(1));
            }
        });
        let transport = ReqwestTransport::new().unwrap();
        let result = transport
            .request(
                &format!("https://localhost:{port}/"),
                None,
                "text/html",
                &CancellationToken::new(),
            )
            .await;
        done.store(true, Ordering::Relaxed);
        thread.join().unwrap();
        assert!(result.is_err());
        assert_eq!(connections.load(Ordering::Relaxed), 0);
    }

    struct FixedDns(Vec<std::net::SocketAddr>);
    impl reqwest::dns::Resolve for FixedDns {
        fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
            let addresses = self.0.clone();
            Box::pin(async move { Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs) })
        }
    }

    struct PendingDns;
    impl reqwest::dns::Resolve for PendingDns {
        fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
            Box::pin(std::future::pending())
        }
    }

    #[tokio::test]
    async fn native_dns_validates_every_answer_and_returns_the_same_public_sockets() {
        use reqwest::dns::Resolve;
        for address in [
            "127.0.0.1",
            "10.0.0.1",
            "100.64.0.1",
            "169.254.169.254",
            "192.168.1.1",
            "198.18.0.1",
            "224.0.0.1",
            "::1",
            "::ffff:8.8.8.8",
            "::ffff:127.0.0.1",
            "fc00::1",
            "fe80::1",
            "ff02::1",
            "2001:2::1",
            "2001:20::1",
            "2001:db8::1",
            "2002:808:808::1",
            "3fff::1",
        ] {
            let ip: std::net::IpAddr = address.parse().unwrap();
            assert!(!public_ip(ip), "{address}");
            for answers in [
                vec![std::net::SocketAddr::new(ip, 0)],
                vec![
                    "8.8.8.8:0".parse().unwrap(),
                    std::net::SocketAddr::new(ip, 0),
                ],
            ] {
                assert!(
                    PublicResolver(FixedDns(answers))
                        .resolve("source.example".parse().unwrap())
                        .await
                        .is_err(),
                    "{address}"
                );
            }
        }
        let expected = vec![
            "8.8.8.8:0".parse().unwrap(),
            "[2606:4700:4700::1111]:0".parse().unwrap(),
        ];
        let resolved = PublicResolver(FixedDns(expected.clone()))
            .resolve("source.example".parse().unwrap())
            .await
            .unwrap()
            .collect::<Vec<_>>();
        assert_eq!(resolved, expected);
        assert!(
            PublicResolver(FixedDns(vec![]))
                .resolve("source.example".parse().unwrap())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn native_dns_has_a_deadline_and_request_cancellation_does_not_wait_for_dns() {
        use reqwest::dns::Resolve;
        let started = std::time::Instant::now();
        assert!(
            PublicResolver(PendingDns)
                .resolve("source.example".parse().unwrap())
                .await
                .is_err()
        );
        assert!(started.elapsed() < Duration::from_secs(4));
        let transport = ReqwestTransport::with_resolver(PendingDns).unwrap();
        let cancel = CancellationToken::new();
        let abort = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            abort.cancel();
        });
        let started = std::time::Instant::now();
        assert_eq!(
            transport
                .request("https://source.example/", None, "text/html", &cancel)
                .await
                .err()
                .unwrap()
                .message,
            "aborted"
        );
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
