use super::public::public_url;
use crate::{
    html::{self, HtmlDoc},
    identity::{self, Comparison, EventIdentity, Publication},
    types::{CandidateLocator, ExpectedMatchup},
};
use chrono::{DateTime, NaiveDate, Utc};
use napi_derive::napi;
use std::collections::HashMap;
use url::Url;

fn event_day(time: &str) -> Option<NaiveDate> {
    DateTime::parse_from_rfc3339(time)
        .ok()
        .map(|at| at.with_timezone(&Utc).date_naive())
        .or_else(|| NaiveDate::parse_from_str(time.get(..10)?, "%Y-%m-%d").ok())
}

fn single_frame(document: &HtmlDoc, base: &str) -> Option<Url> {
    let frames = document.select("iframe[src]");
    let [frame] = frames.as_slice() else {
        return None;
    };
    let src = frame.attr("src").filter(|s| !s.is_empty())?;
    let target = Url::parse(base).ok()?.join(src).ok()?;
    public_url(target.as_str(), 2048)
}

fn embedded_matchup(document: &HtmlDoc, parent: &str, server: &Url) -> Option<String> {
    let page = Url::parse(parent).ok()?;
    let (league, [away, home]) = crate::event_policy::dudestream_frame(&page, server)?;
    if league != crate::types::League::Ncaaf {
        return None;
    }
    let canonical = document.select(r#"link[rel="canonical"]"#);
    let [link] = canonical.as_slice() else {
        return None;
    };
    if link.attr("href")? != parent {
        return None;
    }
    Some(format!("{away} vs {home}").replace('-', " "))
}

#[napi(object)]
pub struct SportsurgeStep {
    pub frame: Option<String>,
    pub conflict: Option<String>,
    pub embedded_parent: Option<String>,
}

#[napi]
pub struct NativeSportsurgePages {
    event: Option<EventIdentity>,
    matchup: Option<ExpectedMatchup>,
    day: Option<NaiveDate>,
    dudestream: bool,
    embedded: Option<(String, String)>,
    conflicts: HashMap<String, String>,
}

impl NativeSportsurgePages {
    fn compare(&self, title: &str) -> Comparison {
        if let Some(event) = &self.event {
            identity::compare_publication(
                event,
                &Publication {
                    title: title.to_owned(),
                    ..Default::default()
                },
            )
        } else if let Some(expected) = &self.matchup {
            identity::compare_legacy_matchup(expected, title)
        } else {
            Comparison::Unknown
        }
    }

    fn check(&self, document: &HtmlDoc) -> (bool, Option<&'static str>) {
        let mut confirmed = false;
        let wrong_day = |time: &str| {
            self.day
                .is_some_and(|day| event_day(time).is_some_and(|d| d != day))
        };
        for field in ["title", "h1"] {
            let Some(node) = document.select(field).first().copied() else {
                continue;
            };
            let title = html::text(node);
            match self.compare(title.trim()) {
                Comparison::Conflicting => return (false, Some("matchup")),
                Comparison::Matches => confirmed = true,
                Comparison::Unknown => {}
            }
            if cached_regex!(r"\b[0-9]{4}-[0-9]{2}-[0-9]{2}\b")
                .unwrap()
                .find_iter(&title)
                .any(|date| wrong_day(date.as_str()))
            {
                return (false, Some("event date"));
            }
        }
        if document
            .select("time[datetime]")
            .into_iter()
            .filter_map(|node| node.attr("datetime"))
            .any(wrong_day)
        {
            return (false, Some("event date"));
        }
        (confirmed, None)
    }
}

#[napi]
impl NativeSportsurgePages {
    #[napi(constructor)]
    pub fn new(locator: String) -> napi::Result<Self> {
        let Ok(CandidateLocator::SportsurgeV2 {
            url,
            expected_matchup: matchup,
            expected_event: event,
            ..
        }) = serde_json::from_str(&locator)
        else {
            return Err(napi::Error::from_reason("Invalid Sportsurge event"));
        };
        let day = event
            .as_ref()
            .map(|e| e.kickoff)
            .unwrap_or_else(|| matchup.as_ref().and_then(|m| m.kickoff))
            .and_then(DateTime::<Utc>::from_timestamp_millis)
            .map(|at| at.date_naive());
        let dudestream = cached_regex!(r"^https://dudestream1\.com/[a-z0-9]{7,32}$")
            .unwrap()
            .is_match(&url);
        Ok(Self {
            event,
            matchup,
            day,
            dudestream,
            embedded: None,
            conflicts: HashMap::new(),
        })
    }

    #[napi]
    pub fn inspect(&mut self, url: String, html: String, entry: bool) -> SportsurgeStep {
        let doc = HtmlDoc::parse(&html);
        let (confirmed, mut conflict) = self.check(&doc);
        let frame = single_frame(&doc, &url);
        if entry
            && self.dudestream
            && let Some(server) = &frame
            && let Some(teams) = embedded_matchup(&doc, &url, server)
        {
            match self.compare(&teams) {
                Comparison::Conflicting => conflict = Some("matchup"),
                Comparison::Matches if confirmed => {
                    self.embedded = Some((url.clone(), server.to_string()))
                }
                _ => {}
            }
        }
        let embedded = self.embedded.as_ref().filter(|(_, server)| *server == url);
        if let Some(reason) = conflict {
            self.conflicts.insert(url, reason.to_owned());
        }
        // An unselected child may be unrelated to the player the page ultimately opens.
        SportsurgeStep {
            frame: frame.map(Into::into),
            conflict: conflict
                .filter(|_| entry || embedded.is_some())
                .map(str::to_owned),
            embedded_parent: embedded
                .filter(|_| confirmed)
                .map(|(parent, _)| parent.clone()),
        }
    }

    #[napi]
    pub fn conflict(&self, url: String) -> Option<String> {
        self.conflicts.get(&url).cloned()
    }
}
