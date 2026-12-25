use crate::{
    html::{HtmlDoc, attr, clean_text, select},
    types::{ListingSource, Observation, ResolvedPlayer},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{Datelike, NaiveDate, TimeZone};
use chrono_tz::America::New_York;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use url::Url;

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct PublishedPlayer {
    label: String,
    url: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct WrestlingPost {
    pub observation: Observation,
    players: Vec<PublishedPlayer>,
}

pub(crate) fn show(value: &str) -> Option<&'static str> {
    match value.trim().to_ascii_lowercase().as_str() {
        "raw" | "wwe raw" | "monday night raw" | "wwe monday night raw" => {
            Some("WWE Monday Night RAW")
        }
        "nxt" | "wwe nxt" => Some("WWE NXT"),
        "smackdown" | "wwe smackdown" | "friday night smackdown" | "wwe friday night smackdown" => {
            Some("WWE Friday Night SmackDown")
        }
        _ => None,
    }
}

fn address(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    (url.scheme() == "https"
        && value == url.as_str()
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

fn post_identity(value: &str) -> Option<(&'static str, NaiveDate)> {
    let url = address(value)?;
    if url.query().is_some() {
        return None;
    }
    let pattern = match url.host_str()? {
        "watchwrestling.re" => cached_regex!(r"^/wwe-(?P<show>raw|nxt|smackdown)-(?P<month>\d{1,2})-(?P<day>\d{1,2})-(?P<year>\d{2})-(?P<longday>\d{1,2})(?:st|nd|rd|th)-(?P<longmonth>[a-z]+)-(?P<longyear>\d{4})/$").unwrap(),
        "wrestlinglive.in" if url.path().starts_with("/watch-wwe-nxt-live-") => cached_regex!(r"^/watch-wwe-(?P<show>nxt)-live-(?P<longday>\d{1,2})-(?P<longmonth>[a-z]+)-(?P<longyear>\d{4})-full-show-(?P<month>\d{1,2})-(?P<day>\d{1,2})-(?P<year>\d{4})-online/$").unwrap(),
        "wrestlinglive.in" if url.path().starts_with("/wwe-smackdown-live-") => cached_regex!(r"^/wwe-(?P<show>smackdown)-live-(?P<month>\d{1,2})-(?P<day>\d{1,2})-(?P<year>\d{4})-(?P<longday>\d{1,2})-(?P<longmonth>[a-z]+)-(?P<longyear>\d{4})-full-show-dailymotion-and-download-mp4/$").unwrap(),
        "wrestlinglive.in" => cached_regex!(r"^/watch-wwe-(?P<show>raw|nxt|smackdown)-(?P<month>\d{1,2})-(?P<day>\d{1,2})-(?P<year>\d{4})-live-(?P<longday>\d{1,2})-(?P<longmonth>[a-z]+)-(?P<longyear>\d{4})-online-full-show/$").unwrap(),
        _ => return None,
    };
    dated_identity(pattern.captures(url.path())?)
}

fn dated_identity(found: regex::Captures<'_>) -> Option<(&'static str, NaiveDate)> {
    let year = found["year"].parse::<i32>().ok()?;
    let date = NaiveDate::from_ymd_opt(
        if year < 100 { 2000 + year } else { year },
        found["month"].parse().ok()?,
        found["day"].parse().ok()?,
    )?;
    let suffix = NaiveDate::parse_from_str(
        &format!(
            "{} {} {}",
            &found["longday"], &found["longmonth"], &found["longyear"]
        ),
        "%d %B %Y",
    )
    .ok()?;
    (date == suffix).then_some((show(&found["show"])?, date))
}

fn title_identity(title: &str) -> Option<(&'static str, NaiveDate)> {
    let pattern = if title
        .to_ascii_lowercase()
        .starts_with("watch wwe nxt live ")
    {
        cached_regex!(r"(?i)^Watch WWE (?P<show>NxT) Live (?P<longday>\d{1,2}) (?P<longmonth>[a-z]+) (?P<longyear>\d{4}) Full Show (?P<month>\d{1,2})/(?P<day>\d{1,2})/(?P<year>\d{4}) Online$").unwrap()
    } else {
        cached_regex!(r"(?i)^(?:Watch )?WWE (?P<show>Raw|NxT|Smackdown) (?:Live )?(?P<month>\d{1,2})/(?P<day>\d{1,2})/(?P<year>\d{4}|\d{2})(?: Live)?\s*(?:[–-]\s*)?(?P<longday>\d{1,2})(?:st|nd|rd|th)? (?P<longmonth>[a-z]+) (?P<longyear>\d{4})(?: Online Full Show| Full Show Dailymotion and Download Mp4)?$").unwrap()
    };
    dated_identity(pattern.captures(title)?)
}

pub(crate) fn allowed_url(value: &str) -> bool {
    matches!(
        value,
        "https://watchwrestling.re/" | "https://wrestlinglive.in/"
    ) || post_identity(value).is_some()
}

pub(crate) fn discover(source: &ListingSource, body: &str, now: i64) -> Option<Vec<String>> {
    let doc = HtmlDoc::parse(body);
    if doc.select(".entry-title").is_empty() {
        return None;
    }
    let base = Url::parse(&source.url).ok()?;
    let today = chrono::DateTime::from_timestamp_millis(now)?
        .with_timezone(&New_York)
        .date_naive();
    let mut seen = HashSet::new();
    Some(
        doc.select(".entry-title a[href]")
            .into_iter()
            .filter_map(|node| {
                let url = base.join(attr(node, "href")?).ok()?;
                if url.origin() != base.origin() {
                    return None;
                }
                let (_, date) = post_identity(url.as_str())?;
                let days = date.signed_duration_since(today).num_days();
                ((-1..=7).contains(&days) && seen.insert(url.to_string())).then(|| url.to_string())
            })
            .take(4)
            .collect(),
    )
}

pub(crate) fn valid_pair(event: &str, target: &str) -> bool {
    let Some((show, _)) = post_identity(event) else {
        return false;
    };
    let (Some(event), Some(target)) = (address(event), address(target)) else {
        return false;
    };
    match (event.host_str(), target.host_str()) {
        (Some("watchwrestling.re"), Some("blog.djt2.com")) => target.query().is_none()
            && cached_regex!(r"^/[A-Za-z0-9]{4,8}$").unwrap().is_match(target.path()),
        (Some("wrestlinglive.in"), Some("educationtime.co.in")) => {
            show == "WWE Monday Night RAW" && (target.path() == "/busy/generic.php" && target.query() == Some("tab=1_RAW")
                || target.path() == "/category/alpha.php" && target.query().is_some_and(|query|
                    cached_regex!(r"^cache=[A-Za-z0-9]{8}%26&minify=sr%26&live=ch(?:83|84|85)_(?:SD|LQ|HD)%26&meu=84-85$").unwrap().is_match(query)))
        }
        _ => false,
    }
}

fn post_observation(
    source: &ListingSource,
    url: &str,
    doc: &HtmlDoc,
    now: i64,
) -> Option<Observation> {
    let (name, date) = post_identity(url)?;
    if Url::parse(url).ok()?.origin() != Url::parse(&source.url).ok()?.origin() {
        return None;
    }
    if doc
        .select("link[rel='canonical']")
        .first()
        .and_then(|node| attr(*node, "href"))
        != Some(url)
    {
        return None;
    }
    let title = doc.select("h1").first().map(|node| clean_text(*node))?;
    if title_identity(&title) != Some((name, date)) {
        return None;
    }
    let content = *doc.select(".entry-content").first()?;
    let text = select(content, "p,h2,h3,li")
        .into_iter()
        .map(clean_text)
        .collect::<Vec<_>>()
        .join(" ");
    let clock = cached_regex!(r"(?i)\b(?:Start Time:\s*|Show Timing & Infos\.\s*)(\d{1,2})(?::([0-5]\d))?\s*(AM|PM)\s+ET\b").unwrap().captures(&text)?;
    let hour = clock[1].parse::<u32>().ok()?;
    if !(1..=12).contains(&hour) {
        return None;
    }
    let minute = clock
        .get(2)
        .map_or(Some(0), |value| value.as_str().parse::<u32>().ok())?;
    let hour = hour % 12
        + if clock[3].eq_ignore_ascii_case("PM") {
            12
        } else {
            0
        };
    let start = New_York
        .with_ymd_and_hms(date.year(), date.month(), date.day(), hour, minute, 0)
        .single()?;
    let kickoff = start.timestamp_millis();
    if kickoff < now - 86_400_000 || kickoff > now + 7 * 86_400_000 {
        return None;
    }
    for node in select(content, "a[href]") {
        let Some(countdown) = attr(node, "href").and_then(|href| Url::parse(href).ok()) else {
            continue;
        };
        if countdown.host_str() == Some("www.timeanddate.com") {
            let expected = start.format("%Y%m%dT%H%M").to_string();
            let mut times = countdown.query_pairs().filter(|(key, _)| key == "iso");
            let mut locations = countdown.query_pairs().filter(|(key, _)| key == "p0");
            let (_, time) = times.next()?;
            let (_, city) = locations.next()?;
            // Timeanddate uses 179 for New York and 263 for Washington, DC.
            if countdown.path() != "/countdown/generic"
                || times.next().is_some()
                || locations.next().is_some()
                || !matches!(city.as_ref(), "179" | "263")
                || (time != expected && expected.strip_suffix("00") != Some(time.as_ref()))
            {
                return None;
            }
        }
    }
    crate::published::observation(
        source,
        url.to_string(),
        name.to_string(),
        "wwe",
        Some(kickoff),
        now,
    )
}

pub(crate) fn parse(
    source: &ListingSource,
    url: &str,
    body: &str,
    now: i64,
) -> Option<WrestlingPost> {
    let doc = HtmlDoc::parse(body);
    let observation = post_observation(source, url, &doc, now)?;
    let content = *doc.select(".entry-content").first()?;
    let mut players = Vec::new();
    let mut seen = HashSet::new();
    let mut live = false;
    let mut group = String::new();
    for section in select(content, "p,h2,h3,h4") {
        if players.len() >= 16 {
            break;
        }
        let label = clean_text(section);
        if label.starts_with("Live Stream") || label.starts_with("If Dailymotion Live Links") {
            live = true;
            group = cached_regex!(r"^Live Stream Source ([1-3])\b")
                .unwrap()
                .captures(&label)
                .map(|found| format!("Source {} · ", &found[1]))
                .unwrap_or_default();
        } else if matches!(section.value().name(), "h2" | "h3" | "h4")
            || cached_regex!(r"(?i)^(?:replay|full show replay|download)\b")
                .unwrap()
                .is_match(&label)
        {
            live = false;
        }
        if !live {
            continue;
        }
        for anchor in select(section, "a.vision-button") {
            let target = if source.id == "watchwrestling-re" {
                let Some(mut value) = attr(anchor, "data-src").map(str::to_string) else {
                    continue;
                };
                let mut valid = true;
                for _ in 0..3 {
                    match STANDARD
                        .decode(&value)
                        .ok()
                        .and_then(|bytes| String::from_utf8(bytes).ok())
                    {
                        Some(decoded) => value = decoded,
                        None => {
                            valid = false;
                            break;
                        }
                    }
                }
                if !valid {
                    continue;
                }
                value
            } else {
                let Some(value) = attr(anchor, "href") else {
                    continue;
                };
                value.to_string()
            };
            if valid_pair(url, &target) && seen.insert(target.clone()) {
                players.push(PublishedPlayer {
                    label: format!(
                        "{} · {group}{}",
                        source.name.as_deref().unwrap_or(&source.id),
                        clean_text(anchor)
                    ),
                    url: target,
                });
            }
            if players.len() == 16 {
                break;
            }
        }
    }
    if players.is_empty() {
        return None;
    }
    Some(WrestlingPost {
        observation,
        players,
    })
}

pub(crate) fn players(
    game_id: &str,
    row: &Observation,
    post: &WrestlingPost,
) -> Vec<ResolvedPlayer> {
    if !crate::source_api::same_publication(&post.observation, row)
        || post.observation.title != row.title
    {
        return Vec::new();
    }
    post.players
        .iter()
        .filter_map(|player| {
            crate::detail_html::event_page(game_id, &row.url, &player.url, player.label.clone())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct WeeklyCapture {
        url: String,
        show: String,
        date: String,
        home: String,
        kickoff: i64,
        detail: String,
    }

    fn weekly() -> Vec<WeeklyCapture> {
        serde_json::from_str(include_str!(
            "../../../tests/fixtures/wrestlinglive-weekly-20261026.json"
        ))
        .unwrap()
    }

    #[test]
    fn weekly_routes_recognize_observed_identities_and_reject_date_disagreement() {
        for capture in weekly() {
            let date = NaiveDate::parse_from_str(&capture.date, "%Y-%m-%d").unwrap();
            assert_eq!(
                post_identity(&capture.url),
                Some((capture.show.as_str(), date)),
                "{}",
                capture.url
            );
            assert!(allowed_url(&capture.url));
            let day = date.day();
            let wrong = capture
                .url
                .replacen(&format!("-{}-2026-", day), "-19-2026-", 1);
            assert_ne!(wrong, capture.url);
            assert!(post_identity(&wrong).is_none(), "{wrong}");
            assert!(post_identity(&format!("{}?redirect=raw", capture.url)).is_none());
        }
    }

    #[test]
    fn weekly_titles_and_broadcast_clocks_recognize_publications_without_live_players() {
        let registry = crate::registry::SourceRegistry::parse(include_str!(
            "../../../lib/football/source-registry.json"
        ))
        .unwrap();
        let source = registry.get("wrestlinglive").unwrap();
        for capture in weekly() {
            let now = capture.kickoff - 3_600_000;
            assert_eq!(
                discover(source, &capture.home, now),
                Some(vec![capture.url.clone()])
            );
            let doc = HtmlDoc::parse(&capture.detail);
            let observation = post_observation(source, &capture.url, &doc, now);
            assert!(
                observation.is_some(),
                "missing captured {} identity and broadcast clock",
                capture.show
            );
            let observation = observation.unwrap();
            assert_eq!(observation.title, capture.show);
            assert_eq!(observation.kickoff, Some(capture.kickoff));
            assert!(parse(source, &capture.url, &capture.detail, now).is_none());
            for detail in [
                capture.detail.replace("8PM ET", ""),
                capture.detail.replace(
                    &format!("10/{}/2026", capture.date[8..].parse::<u32>().unwrap()),
                    "10/19/2026",
                ),
                capture
                    .detail
                    .replace("20 October 2026", "19 October 2026")
                    .replace("23 October 2026", "22 October 2026"),
                capture
                    .detail
                    .replace("WWE NxT", "WWE Raw")
                    .replace("WWE SmackDown", "WWE Raw"),
            ] {
                let detail = format!(
                    "{detail}<meta property=\"article:published_time\" content=\"2026-10-27T00:00:00Z\">"
                );
                assert!(
                    post_observation(source, &capture.url, &HtmlDoc::parse(&detail), now).is_none()
                );
            }
            assert!(
                post_observation(source, &capture.url, &doc, capture.kickoff + 86_400_001)
                    .is_none()
            );
        }
    }
}
