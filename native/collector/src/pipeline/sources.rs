use super::model::*;
use super::observations::Observations;
use super::protocol::Token;
use crate::types::SourceKind;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const URGENT_DETAILS: usize = 6;
pub(super) const BACKGROUND_DETAILS: usize = 2;
pub(super) const DETAIL_CAPACITY: usize = URGENT_DETAILS + BACKGROUND_DETAILS;
pub const ACTIVE_DISCOVERY_MS: i64 = 30 * 60_000;
pub const SOURCE_REFRESH_MS: i64 = 5 * 60_000;
// Share a single publication pass across arrivals within one frame while verification is full.
pub(super) const LISTING_BURST_MS: i64 = 16;

#[derive(Clone, Copy)]
pub(super) enum ListingPublication {
    OnDemand,
    By(i64),
}

pub(super) struct DetailInputs {
    pub data_version: i64,
    pub revision: u64,
}

#[derive(Default)]
pub struct SourceBook {
    #[cfg(test)]
    pub(super) listing_checks: std::cell::Cell<usize>,
    pub projection_dirty: bool,
    pub(super) publication: Option<ListingPublication>,
    pub suppressed_candidates: BTreeSet<(String, String)>,
    pub detail_waiting: Option<Vec<(Observation, String)>>,
    pub detail_plan_at: i64,
    pub detail_plan_fresh: BTreeSet<String>,
    pub detail_plan_urgent: BTreeSet<String>,
    pub detail_plan_active: usize,
    pub detail_plan_retry_at: Option<i64>,
    pub detail_plan_urgency_at: Option<i64>,
    pub detail_plan_listing_hosts: BTreeSet<String>,
    pub(super) detail_inputs: Option<DetailInputs>,
    pub(super) detail_matches: super::observations::DetailMatches,
    pub published_detail_ids: BTreeSet<(String, String)>,
    pub(super) listing_day: Option<i64>,
    pub(super) listing_games: Vec<usize>,
    pub pending_listing_hosts: BTreeSet<String>,
    pub listings: BTreeMap<Token, Source>,
    pub details: BTreeMap<Token, (Observation, String)>,
    pub host_cooldowns: BTreeMap<String, i64>,
    pub source_times: BTreeMap<String, i64>,
    pub last_discovery: Option<i64>,
    pub detail_cursor: usize,
    pub detail_admissions: usize,
    pub forced_details: BTreeSet<String>,
}

pub(super) struct ListingPlan<'a> {
    pub games: &'a [Game],
    pub at: i64,
    pub explicit: bool,
    pub schedule: super::domain::DiscoverySchedule,
}

impl SourceBook {
    pub fn invalidate_detail_inputs(&mut self) {
        self.detail_inputs = None;
        self.detail_waiting = None;
    }

    pub(super) fn reserve_listings(
        &mut self,
        sources: &[Source],
        attempts: &BTreeMap<String, SourceAttempt>,
        observations: &Observations,
        plan: &ListingPlan<'_>,
    ) -> Vec<usize> {
        self.pending_listing_hosts.clear();
        let mut due = Vec::new();
        for (index, source) in sources.iter().enumerate() {
            let hostname = host(&source.url);
            if self.host_cooldowns.get(&hostname).copied().unwrap_or(0) <= plan.at
                && self.listing_due(source, attempts.get(&source.id), observations, plan)
            {
                self.pending_listing_hosts.insert(hostname);
                due.push(index);
            }
        }
        due
    }
    pub fn has_listing_capacity(&self) -> bool {
        self.listings.len() < 4
    }
    pub fn listing_family_available(&self, source: &Source) -> bool {
        let family = source_group(source);
        !self
            .listings
            .values()
            .any(|active| source_group(active) == family)
    }
    pub fn detail_available(&self, observation: &Observation, at: i64) -> bool {
        if self.details.len() >= DETAIL_CAPACITY
            || self.detail_admissions >= 80
            || self.host_retry_at(&observation.url) > at
        {
            return false;
        }
        let group = host(&observation.url);
        if self.pending_listing_hosts.contains(&group) {
            return false;
        }
        !self
            .listings
            .values()
            .any(|source| host(&source.url) == group)
            && self
                .details
                .values()
                .filter(|(active, _)| host(&active.url) == group)
                .count()
                < 2
            && !self
                .details
                .values()
                .any(|(active, _)| active.id == observation.id)
    }
    pub fn host_retry_at(&self, url: &str) -> i64 {
        if self.host_cooldowns.is_empty() {
            return 0;
        }
        self.host_cooldowns.get(&host(url)).copied().unwrap_or(0)
    }
    fn listing_due(
        &self,
        source: &Source,
        attempt: Option<&SourceAttempt>,
        observations: &Observations,
        plan: &ListingPlan<'_>,
    ) -> bool {
        #[cfg(test)]
        self.listing_checks.set(self.listing_checks.get() + 1);
        if matches!(
            source.kind,
            Some(SourceKind::Pending | SourceKind::BrowserCatalog)
        ) {
            return false;
        }
        let Some(attempt) = attempt else {
            return true;
        };
        if attempt.outcome != SourceOutcome::Failed
            && attempt.parser_version != Some(source.parser_version.unwrap_or(3))
        {
            return true;
        }
        if attempt.outcome == SourceOutcome::Unsupported {
            return plan.explicit;
        }
        if matches!(
            attempt.outcome,
            SourceOutcome::Parsed | SourceOutcome::Empty
        ) {
            let rows = observations.since(&source.id, attempt.at);
            let fallback;
            let leagues = if source.leagues.is_empty() {
                fallback = plan
                    .games
                    .iter()
                    .map(|game| game.league)
                    .collect::<Vec<_>>();
                &fallback
            } else {
                &source.leagues
            };
            return plan.schedule.deadline(attempt.at, rows, leagues) <= plan.at;
        }
        attempt.next_eligible_at.unwrap_or(0) <= plan.at
    }
}

pub fn host(url: &str) -> String {
    url::Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .unwrap_or_default()
}
pub fn source_group(source: &Source) -> String {
    if source.family == "unknown" {
        host(&source.url)
    } else {
        source.family.clone()
    }
}

pub fn detail_generation(observation: &Observation) -> String {
    let mut fields = vec![json!(observation.source_id), json!(observation.url)];
    let contextual = observation.teams.is_none()
        || observation
            .league
            .is_some_and(|league| is_combat_league(league) || is_wrestling_league(league));
    if contextual {
        fields.push(json!(observation.title));
        fields.push(json!(observation.league));
    }
    fields.extend([
        json!(observation.teams),
        json!(observation.kickoff),
        json!(observation.observed_at),
        json!(observation.parser_version),
    ]);
    if observation.sport.is_some() || observation.event_ref.is_some() {
        fields.extend([json!(observation.sport), json!(observation.event_ref)]);
    }
    Value::Array(fields).to_string()
}

pub fn error_message(result: &Value) -> Option<String> {
    (result["kind"] == "error").then(|| {
        result["message"]
            .as_str()
            .unwrap_or("request-failed")
            .to_owned()
    })
}

pub use super::domain::source_failure as failure;
