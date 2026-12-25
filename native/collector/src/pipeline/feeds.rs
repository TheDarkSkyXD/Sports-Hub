use super::model::*;
use super::protocol::Token;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub const FAILED_RETRY_MS: i64 = 5 * 60_000;
pub use super::domain::INCOMPLETE_RETRY_DELAYS as INCOMPLETE_DELAYS;
pub const QUEUE_LIMIT: usize = 256;
pub const PROBE_STAGE_MS: i64 = 60_000;
// A player can appear before kickoff or while the schedule still reports a late start.
pub const KICKOFF_MARGIN_MS: i64 = 30 * 60_000;

pub fn scheduled_priority(kickoff: i64) -> std::ops::RangeInclusive<i64> {
    kickoff.saturating_sub(3_600_000)..=kickoff.saturating_add(KICKOFF_MARGIN_MS)
}

pub fn in_check_window(game: &Game, at: i64) -> bool {
    game.lifecycle == GameLifecycle::Live
        || game.lifecycle == GameLifecycle::Scheduled
            && game
                .kickoff()
                .is_some_and(|kickoff| (at..=at + KICKOFF_MARGIN_MS).contains(&kickoff))
}

pub fn in_first_check_window(game: &Game, at: i64) -> bool {
    game.lifecycle == GameLifecycle::Live
        || game.lifecycle == GameLifecycle::Scheduled
            && game
                .kickoff()
                .is_some_and(|kickoff| kickoff.abs_diff(at) <= KICKOFF_MARGIN_MS as u64)
}

pub fn pregame_until(game: &Game, at: i64) -> Option<i64> {
    let until = game.kickoff()? - KICKOFF_MARGIN_MS;
    (game.lifecycle != GameLifecycle::Live && at < until).then_some(until)
}

pub struct Pregame {
    window: i64,
    at: i64,
    uncovered: bool,
}

impl Pregame {
    pub fn new(window: i64, at: i64, uncovered: bool) -> Self {
        Self {
            window,
            at,
            uncovered,
        }
    }

    pub fn hold(&self, check: &Deferred) -> Option<i64> {
        if !incomplete(check.reason) {
            return None;
        }
        // Anchor the wait to the completed check so refreshes cannot postpone it.
        let retry = if self.uncovered {
            let delay = pregame_delay(self.window + KICKOFF_MARGIN_MS, check.since)?;
            check.since.saturating_add(delay)
        } else {
            self.window
        };
        let due = retry.max(check.until);
        (due > self.at).then_some(due)
    }
}

fn pregame_delay(kickoff: i64, since: i64) -> Option<i64> {
    let remaining = kickoff.saturating_sub(since);
    let (lead, interval) = super::domain::pregame_retry(remaining)?;
    Some((remaining - lead).clamp(INCOMPLETE_DELAYS[0], interval))
}

fn retry_delay(backoff: i64, at: i64, uncovered_kickoff: Option<i64>) -> i64 {
    uncovered_kickoff
        .and_then(|start| pregame_delay(start, at))
        .map_or(backoff, |delay| delay.min(backoff))
}

/// Capacity and cancellation say nothing about the feed; every other deferral is an incomplete check.
pub fn incomplete(reason: Option<MediaDeferralReason>) -> bool {
    !matches!(
        reason,
        Some(MediaDeferralReason::Capacity | MediaDeferralReason::Cancelled)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    Forced,
    Recheck,
    Unknown,
    Retry,
}

#[derive(Clone, Debug)]
pub enum ProbeStage {
    Queued,
    Preparing,
    Ready,
    Decoding,
}

#[derive(Clone, Debug)]
pub struct ProbeJob {
    pub stage: ProbeStage,
    pub game_lookup: bool,
    pub screen: Option<ScreenTiming>,
    pub key: String,
    pub candidate: Candidate,
    pub owner: FeedOwner,
    pub priority: Priority,
    pub revision: u64,
    pub queued_at: i64,
    pub started_at: Option<i64>,
    pub phase_at: i64,
    pub active_phase: bool,
    pub incomplete_attempts: u8,
    pub expected_checked_at: Option<i64>,
    pub target: Option<VerificationTarget>,
    pub deadline: i64,
}

#[derive(Clone, Debug)]
pub enum TerminalOutcome {
    Playable {
        checked_at: i64,
        proof: AdvancingVideo,
        timings: Option<MediaTimings>,
    },
    Unavailable {
        checked_at: i64,
        retry_at: i64,
        reason: MediaFailureReason,
        phase: Option<MediaPhase>,
        timings: Option<MediaTimings>,
    },
}
#[derive(Clone, Debug)]
pub struct Terminal {
    pub owner: FeedOwner,
    pub outcome: TerminalOutcome,
}
#[derive(Clone, Debug)]
pub struct Deferred {
    pub candidate: Candidate,
    pub owner: FeedOwner,
    pub since: i64,
    pub until: i64,
    pub incomplete_attempts: u8,
    pub reason: Option<MediaDeferralReason>,
    pub phase: Option<MediaPhase>,
    pub timings: Option<MediaTimings>,
}

#[derive(Default)]
pub struct FeedBook {
    pub terminal: BTreeMap<String, Terminal>,
    pub queue: Vec<ProbeJob>,
    pub active: BTreeMap<Token, ProbeJob>,
    pub deferred: BTreeMap<String, Deferred>,
    pub health_revision: BTreeMap<String, u64>,
    pub decoded: BTreeMap<String, (i64, u32)>,
    pub check_targets: Vec<(String, i64)>,
    pub forced: BTreeSet<String>,
    pub completed: u64,
    pub recent: Vec<Value>,
    pub admissions: u64,
    pub decode_admissions: u64,
    pub decode_recovery_admissions: u8,
    pub urgent_admissions: u64,
    pub unknown_admissions: u64,
    pub background_cursor: usize,
    pub protected_background: Option<String>,
    pub protected_after_admission: u64,
}

impl FeedBook {
    pub fn shared_attempts(&self) -> usize {
        self.active.values().filter(|job| !job.game_lookup).count()
    }
    pub fn revision(&self, key: &str) -> u64 {
        *self.health_revision.get(key).unwrap_or(&0)
    }
    pub fn invalidate(&mut self, key: &str) -> Vec<Token> {
        *self.health_revision.entry(key.into()).or_default() += 1;
        self.queue.retain(|job| job.key != key);
        self.deferred.remove(key);
        self.active
            .iter()
            .filter(|(_, job)| job.key == key)
            .map(|(token, _)| *token)
            .collect()
    }
    pub fn demand(&mut self, ids: &[String], at: i64) {
        self.check_targets
            .retain(|(id, requested)| at - *requested <= 90_000 && !ids.contains(id));
        self.check_targets
            .extend(ids.iter().cloned().map(|id| (id, at)));
        if self.check_targets.len() > 16 {
            self.check_targets.drain(..self.check_targets.len() - 16);
        }
    }
    pub fn availability(&self, candidate: &Candidate, key: &str, at: i64) -> Value {
        if let Some(
            entry @ Terminal {
                outcome:
                    TerminalOutcome::Playable {
                        checked_at,
                        proof,
                        timings,
                    },
                ..
            },
        ) = self.terminal.get(key)
            && self.playable_until(key, entry, at).is_some()
        {
            let mut value = json!({"kind":"playable","checkedAt":checked_at,"proof":proof});
            if let Some(timings) = timings {
                value["timings"] = json!(timings);
            }
            return value;
        }
        if let Some(job) = self.active.values().find(|job| job.key == key) {
            if matches!(job.stage, ProbeStage::Ready) {
                return json!({"kind":"checking","progress":{"kind":"deferred","reason":"capacity","phase":"decode","since":job.phase_at,"retryAt":job.phase_at}});
            }
            return json!({"kind":"checking","progress":{"kind":if job.active_phase{"active"}else{"queued"},"since":job.phase_at}});
        }
        if let Some(job) = self.queue.iter().find(|job| job.key == key) {
            return json!({"kind":"checking","progress":{"kind":"queued","since":job.phase_at}});
        }
        if let Some(deferred) = self
            .deferred
            .get(key)
            .filter(|deferred| deferred.incomplete_attempts > 0 || deferred.until > at)
        {
            let mut progress = json!({"kind":"deferred","since":deferred.since,"retryAt":deferred.until,"retryAfterMs":deferred.until-deferred.since});
            if let Some(reason) = deferred.reason {
                progress["reason"] = json!(reason);
            }
            if let Some(phase) = deferred.phase {
                progress["phase"] = json!(phase);
            }
            if let Some(timings) = &deferred.timings {
                progress["timings"] = json!(timings);
            }
            return json!({"kind":"checking","progress":progress});
        }
        if let Some(Terminal {
            outcome:
                TerminalOutcome::Unavailable {
                    checked_at,
                    retry_at,
                    reason,
                    phase,
                    timings,
                },
            ..
        }) = self.terminal.get(key)
        {
            let mut value = json!({"kind":"unavailable","checkedAt":checked_at,"retryAt":retry_at,"reason":reason});
            if let Some(phase) = phase {
                value["phase"] = json!(phase);
            }
            if let Some(timings) = timings {
                value["timings"] = json!(timings);
            }
            return value;
        }
        let _ = candidate;
        json!({"kind":"unknown"})
    }
    pub fn playable_until(&self, key: &str, entry: &Terminal, at: i64) -> Option<i64> {
        let TerminalOutcome::Playable { checked_at, .. } = entry.outcome else {
            return None;
        };
        if checked_at > at + 60_000 {
            return None;
        }
        let due = checked_at + super::verification_policy().working_recheck_ms;
        if at < due {
            return Some(due);
        }
        // Keep admitted renewals selectable without changing the timestamp of the last proof.
        let cutoff = due + PROBE_STAGE_MS;
        (at < cutoff
            && !self.deferred.contains_key(key)
            && self.active.values().chain(&self.queue).any(|job| {
                job.key == key
                    && job.expected_checked_at == Some(checked_at)
                    && job.revision == self.revision(key)
                    && job.owner == entry.owner
            }))
        .then_some(cutoff)
    }
    pub fn playable(&self, key: &str, at: i64) -> bool {
        self.terminal
            .get(key)
            .and_then(|entry| self.playable_until(key, entry, at))
            .is_some()
    }
    pub fn classify(&self, key: &str, at: i64, force: bool) -> Option<(Priority, Option<i64>)> {
        if self.active.values().any(|job| job.key == key)
            || self.queue.iter().any(|job| job.key == key)
        {
            return None;
        }
        self.classify_unclaimed(key, at, force)
    }

    pub(super) fn classify_unclaimed(
        &self,
        key: &str,
        at: i64,
        force: bool,
    ) -> Option<(Priority, Option<i64>)> {
        if self.deferred.get(key).is_some_and(|row| row.until > at) {
            return None;
        }
        match self.terminal.get(key).map(|terminal| &terminal.outcome) {
            Some(TerminalOutcome::Playable { checked_at, .. }) => {
                (*checked_at + super::verification_policy().working_recheck_ms <= at)
                    .then_some((Priority::Recheck, Some(*checked_at)))
            }
            _ if force => Some((Priority::Forced, None)),
            Some(TerminalOutcome::Unavailable { retry_at, .. }) => {
                (*retry_at <= at).then_some((Priority::Retry, None))
            }
            None if self
                .deferred
                .get(key)
                .is_some_and(|row| row.incomplete_attempts > 0) =>
            {
                Some((Priority::Retry, None))
            }
            None => Some((Priority::Unknown, None)),
        }
    }
    pub fn due_at(&self, key: &str) -> i64 {
        match self.terminal.get(key).map(|terminal| &terminal.outcome) {
            Some(TerminalOutcome::Playable { checked_at, .. }) => {
                checked_at + super::verification_policy().working_recheck_ms
            }
            Some(TerminalOutcome::Unavailable { retry_at, .. }) => *retry_at,
            None => self.deferred.get(key).map_or(0, |deferred| deferred.until),
        }
    }
    pub fn enqueue(
        &mut self,
        candidate: Candidate,
        key: String,
        owner: FeedOwner,
        priority: Priority,
        expected_checked_at: Option<i64>,
        at: i64,
    ) -> bool {
        if self.queue.len() >= QUEUE_LIMIT {
            return false;
        }
        let incomplete_attempts = self
            .deferred
            .get(&key)
            .map_or(0, |row| row.incomplete_attempts);
        self.queue.push(ProbeJob {
            stage: ProbeStage::Queued,
            game_lookup: false,
            screen: None,
            revision: self.revision(&key),
            key,
            candidate,
            owner,
            priority,
            queued_at: at,
            started_at: None,
            phase_at: at,
            active_phase: false,
            incomplete_attempts,
            expected_checked_at,
            target: None,
            deadline: at + PROBE_STAGE_MS,
        });
        true
    }
    pub fn next(
        &mut self,
        demand: &BTreeSet<String>,
        needing_feeds: &BTreeSet<String>,
        first: &BTreeSet<String>,
        recovery: &BTreeMap<String, i64>,
        allowed: impl Fn(&ProbeJob) -> bool,
    ) -> Option<ProbeJob> {
        let background = self.admissions % 4 == 3;
        let mut eligible: Vec<_> = self
            .queue
            .iter()
            .enumerate()
            .filter(|(_, job)| allowed(job))
            .collect();
        if !background
            && !first.is_empty()
            && eligible
                .iter()
                .any(|(_, job)| first.contains(&job.candidate.game_id))
        {
            eligible.retain(|(_, job)| {
                matches!(job.priority, Priority::Forced | Priority::Recheck)
                    || first.contains(&job.candidate.game_id)
                    || demand.contains(&job.candidate.game_id)
                    || recovery.contains_key(&job.key)
                    || self.protected_background.as_ref() == Some(&job.key)
            });
        }
        let has = |priority| eligible.iter().any(|(_, job)| job.priority == priority);
        let mut priority = eligible.iter().map(|(_, job)| job.priority).min()?;
        if matches!(priority, Priority::Forced | Priority::Recheck)
            && self.urgent_admissions >= 3
            && (has(Priority::Unknown) || has(Priority::Retry))
        {
            priority = Priority::Unknown;
        }
        if priority == Priority::Unknown
            && ((self.unknown_admissions >= 3 && has(Priority::Retry)) || !has(Priority::Unknown))
        {
            priority = Priority::Retry;
        }
        let recovering = if self.urgent_admissions < 3 && !recovery.is_empty() {
            eligible
                .iter()
                .filter_map(|(index, job)| {
                    recovery
                        .get(&job.key)
                        .map(|since| (*since, &job.key, *index))
                })
                .min()
                .map(|(_, _, index)| index)
        } else {
            None
        };
        let protected = self
            .protected_background
            .as_ref()
            .filter(|_| self.admissions >= self.protected_after_admission);
        let index = recovering.or_else(|| {
            eligible
                .iter()
                .filter(|(_, job)| job.priority == priority)
                .min_by_key(|(_, job)| {
                    let game = &job.candidate.game_id;
                    (
                        protected != Some(&job.key),
                        !background && !needing_feeds.contains(game),
                        demand.contains(game) == background,
                    )
                })
                .map(|(index, _)| *index)
        })?;
        let job = self.queue.remove(index);
        if recovering.is_some() || matches!(job.priority, Priority::Forced | Priority::Recheck) {
            self.urgent_admissions += 1;
        } else {
            self.urgent_admissions = 0;
            self.unknown_admissions = if job.priority == Priority::Unknown {
                self.unknown_admissions + 1
            } else {
                0
            };
        }
        self.admissions += 1;
        if !demand.is_empty() && !demand.contains(&job.candidate.game_id) {
            self.background_cursor += 1;
        }
        Some(job)
    }
    pub fn accept(
        &mut self,
        job: &ProbeJob,
        mut result: MediaCheckResult,
        at: i64,
        uncovered_kickoff: Option<i64>,
    ) -> Option<FeedCheckOutcome> {
        if job.revision != self.revision(&job.key) {
            return None;
        }
        if self.protected_background.as_deref() == Some(&job.key) {
            self.protected_background = None;
        }
        if let Some(screen) = job.screen {
            let timings = match &mut result {
                MediaCheckResult::Playable { timings, .. }
                | MediaCheckResult::Unavailable { timings, .. }
                | MediaCheckResult::Deferred { timings, .. } => timings,
            };
            timings.get_or_insert_default().screen = Some(screen);
        }
        self.completed += 1;
        let mut recent = json!({"candidateId":job.candidate.id,"gameId":job.candidate.game_id,"checkedAt":at,"queueMs":(job.started_at.unwrap_or(at)-job.queued_at).max(0),"activeMs":(at-job.started_at.unwrap_or(at)).max(0)});
        match &result {
            MediaCheckResult::Unavailable { phase, timings, .. }
            | MediaCheckResult::Deferred { phase, timings, .. } => {
                if let Some(phase) = phase {
                    recent["phase"] = json!(phase);
                }
                if let Some(timings) = timings {
                    recent["timings"] = json!(timings);
                }
            }
            MediaCheckResult::Playable { .. } => {}
        }
        let persisted = match result {
            MediaCheckResult::Playable { proof, timings } => {
                recent["outcome"] = json!("playable");
                if let Some(timings) = &timings {
                    recent["timings"] = json!(timings);
                    // Resolution already includes capture. Screening and queue time are not part of a viewer's startup.
                    if let (Some(resolve), Some(decode)) =
                        (timings.resolution_ms, timings.decode_ms)
                    {
                        self.decoded
                            .insert(job.key.clone(), (at, resolve.saturating_add(decode)));
                    }
                }
                self.terminal.insert(
                    job.key.clone(),
                    Terminal {
                        owner: job.owner.clone(),
                        outcome: TerminalOutcome::Playable {
                            checked_at: at,
                            proof,
                            timings,
                        },
                    },
                );
                self.deferred.remove(&job.key);
                None
            }
            MediaCheckResult::Unavailable {
                reason,
                phase,
                timings,
            } => {
                recent["outcome"] = json!("unavailable");
                recent["reason"] = json!(reason);
                let retry_at = at + retry_delay(FAILED_RETRY_MS, at, uncovered_kickoff);
                self.terminal.insert(
                    job.key.clone(),
                    Terminal {
                        owner: job.owner.clone(),
                        outcome: TerminalOutcome::Unavailable {
                            checked_at: at,
                            retry_at,
                            reason,
                            phase,
                            timings: timings.clone(),
                        },
                    },
                );
                self.deferred.remove(&job.key);
                Some(FeedCheckOutcome::Unavailable {
                    checked_at: at,
                    retry_at,
                    reason,
                    phase,
                    timings,
                })
            }
            MediaCheckResult::Deferred {
                retry_after_ms,
                reason,
                phase,
                timings,
            } => {
                let resource = !incomplete(reason);
                let crossed_kickoff = uncovered_kickoff.is_some_and(|start| {
                    start <= at
                        && self
                            .deferred
                            .get(&job.key)
                            .is_some_and(|last| last.since < start)
                });
                let previous = if crossed_kickoff {
                    0
                } else {
                    job.incomplete_attempts
                };
                let attempts = previous.saturating_add(u8::from(!resource)).min(5);
                let provider = (retry_after_ms.min(300_000) as i64).max(2000);
                let delay = if resource {
                    provider
                } else {
                    let backoff = INCOMPLETE_DELAYS[usize::from(attempts - 1)];
                    provider
                        .max(retry_delay(backoff, at, uncovered_kickoff))
                        .max(if reason == Some(MediaDeferralReason::UnrecognizedPlayer) {
                            300_000
                        } else {
                            0
                        })
                };
                recent["outcome"] = json!("deferred");
                recent["retryAfterMs"] = json!(retry_after_ms);
                if let Some(reason) = reason {
                    recent["reason"] = json!(reason);
                }
                self.deferred.insert(
                    job.key.clone(),
                    Deferred {
                        candidate: job.candidate.clone(),
                        owner: job.owner.clone(),
                        since: at,
                        until: at + delay,
                        incomplete_attempts: attempts,
                        reason,
                        phase,
                        timings: timings.clone(),
                    },
                );
                (!resource).then_some(FeedCheckOutcome::Incomplete {
                    checked_at: at,
                    retry_at: at + delay,
                    incomplete_attempts: attempts,
                    reason,
                    phase,
                    timings,
                })
            }
        };
        self.recent.insert(0, recent);
        self.recent.truncate(32);
        persisted
    }
    pub fn next_deadline(&self, at: i64, holds: &BTreeMap<&str, Pregame>) -> Option<i64> {
        self.deferred
            .values()
            .map(|row| {
                holds
                    .get(row.candidate.game_id.as_str())
                    .and_then(|pregame| pregame.hold(row))
                    .unwrap_or(row.until)
            })
            .chain(
                self.terminal
                    .values()
                    .map(|terminal| match terminal.outcome {
                        TerminalOutcome::Playable { checked_at, .. } => {
                            checked_at + super::verification_policy().working_recheck_ms
                        }
                        TerminalOutcome::Unavailable { retry_at, .. } => retry_at,
                    }),
            )
            .filter(|deadline| *deadline > at)
            .min()
    }
    pub fn checks(&self, limit: usize) -> Value {
        json!({"limit":limit,"active":self.active.len(),"queued":self.queue.len(),"completed":self.completed,"recent":self.recent})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unsupported_player_waits_for_background_reinspection_and_retains_diagnostics() {
        let mut book = FeedBook::default();
        let job = job();
        book.accept(
            &job,
            MediaCheckResult::Deferred {
                retry_after_ms: 30_000,
                reason: Some(MediaDeferralReason::UnrecognizedPlayer),
                phase: Some(MediaPhase::Ownership),
                timings: Some(MediaTimings {
                    capture_ms: Some(20_000),
                    ..Default::default()
                }),
            },
            10_000,
            None,
        );
        assert_eq!(book.deferred[&job.key].until, 310_000);
        assert_eq!(book.recent[0]["phase"], "ownership");
        assert_eq!(book.recent[0]["timings"]["captureMs"], 20_000);
        assert_eq!(book.classify(&job.key, 40_000, false), None);
        assert_eq!(
            book.classify(&job.key, 310_000, false),
            Some((Priority::Retry, None))
        );
        assert_eq!(
            book.classify("a-different-published-route", 40_000, false),
            Some((Priority::Unknown, None))
        );
    }
    #[test]
    fn capacity_does_not_create_a_completed_check() {
        let mut book = FeedBook::default();
        let job = job();
        let outcome = book.accept(
            &job,
            MediaCheckResult::Deferred {
                retry_after_ms: 2000,
                reason: Some(MediaDeferralReason::Capacity),
                phase: None,
                timings: None,
            },
            10_000,
            None,
        );
        assert!(outcome.is_none());
        assert_eq!(
            book.availability(&job.candidate, &job.key, 10_000),
            json!({"kind":"checking","progress":{"kind":"deferred","since":10000,"retryAt":12000,"retryAfterMs":2000,"reason":"capacity"}})
        );
    }
    fn job() -> ProbeJob {
        ProbeJob {
            stage: ProbeStage::Queued,
            game_lookup: false,
            screen: None,
            key: "route".into(),
            candidate: Candidate {
                id: "candidate".into(),
                game_id: "game".into(),
                label: "Feed".into(),
                source_ids: vec!["source".into()],
                observed_at: 0,
                locator: CandidateLocator::Streameast {
                    channel_id: "1".into(),
                },
            },
            owner: FeedOwner::Matchup {
                league: League::Nfl,
                home: TeamIdentity {
                    id: Some("home".into()),
                    name: "Home".into(),
                },
                away: TeamIdentity {
                    id: Some("away".into()),
                    name: "Away".into(),
                },
                partition_ids: vec!["nfl".into()],
            },
            priority: Priority::Unknown,
            revision: 0,
            queued_at: 0,
            started_at: Some(0),
            phase_at: 0,
            active_phase: true,
            incomplete_attempts: 0,
            expected_checked_at: None,
            target: None,
            deadline: 60_000,
        }
    }
    #[test]
    fn incomplete_results_preserve_an_exponential_retry_count() {
        let mut book = FeedBook::default();
        let mut job = job();
        let first = book.accept(
            &job,
            MediaCheckResult::Deferred {
                retry_after_ms: 2000,
                reason: Some(MediaDeferralReason::Unverified),
                phase: Some(MediaPhase::Decode),
                timings: None,
            },
            10_000,
            None,
        );
        assert!(matches!(
            first,
            Some(FeedCheckOutcome::Incomplete {
                retry_at: 40000,
                incomplete_attempts: 1,
                ..
            })
        ));
        job.incomplete_attempts = 1;
        let second = book.accept(
            &job,
            MediaCheckResult::Deferred {
                retry_after_ms: 2000,
                reason: Some(MediaDeferralReason::Timeout),
                phase: None,
                timings: None,
            },
            40_000,
            None,
        );
        assert!(matches!(
            second,
            Some(FeedCheckOutcome::Incomplete {
                retry_at: 100000,
                incomplete_attempts: 2,
                ..
            })
        ));
    }
    #[test]
    fn a_forced_request_does_not_bypass_a_new_active_attempt_deferral() {
        let mut book = FeedBook::default();
        let job = job();
        book.accept(
            &job,
            MediaCheckResult::Deferred {
                retry_after_ms: 2000,
                reason: Some(MediaDeferralReason::Unverified),
                phase: None,
                timings: None,
            },
            10_000,
            None,
        );
        assert!(book.classify(&job.key, 10_000, true).is_none());
        assert_eq!(
            book.classify(&job.key, 40_000, true),
            Some((Priority::Forced, None))
        );
    }
    #[test]
    fn invalidated_jobs_cannot_publish_terminal_health() {
        let mut book = FeedBook::default();
        let job = job();
        book.invalidate(&job.key);
        assert!(
            book.accept(
                &job,
                MediaCheckResult::Unavailable {
                    reason: MediaFailureReason::Upstream,
                    phase: None,
                    timings: None
                },
                10_000,
                None,
            )
            .is_none()
        );
        assert_eq!(
            book.availability(&job.candidate, &job.key, 10_000),
            json!({"kind":"unknown"})
        );
        assert_eq!(book.completed, 0);
    }

    #[test]
    fn recovery_can_use_untried_alternatives_without_starving_ordinary_turns() {
        let mut book = FeedBook::default();
        let mut ordinary = job();
        ordinary.key = "ordinary".into();
        let mut maintenance = job();
        maintenance.key = "maintenance".into();
        maintenance.priority = Priority::Recheck;
        book.queue = vec![ordinary, maintenance];
        let recovery: BTreeMap<_, _> = (0..4)
            .map(|index| (format!("recovery-{index}"), index))
            .collect();
        for key in recovery.keys().rev() {
            let mut alternative = job();
            alternative.key = key.clone();
            book.queue.push(alternative);
        }
        let mut selected = Vec::new();
        for _ in 0..4 {
            selected.push(
                book.next(
                    &BTreeSet::new(),
                    &BTreeSet::new(),
                    &BTreeSet::new(),
                    &recovery,
                    |_| true,
                )
                .unwrap()
                .key,
            );
        }
        assert_eq!(
            selected,
            ["recovery-0", "recovery-1", "recovery-2", "ordinary"]
        );
    }

    #[test]
    fn a_reserved_retry_turn_keeps_watched_recovery_even_on_a_background_turn() {
        let mut book = FeedBook {
            admissions: 3,
            unknown_admissions: 3,
            ..FeedBook::default()
        };
        let mut background = job();
        background.key = "background".into();
        background.candidate.game_id = "background".into();
        background.priority = Priority::Retry;
        let mut watched = job();
        watched.key = "watched".into();
        watched.candidate.game_id = "watched".into();
        watched.priority = Priority::Retry;
        book.queue = vec![background, watched];
        assert_eq!(
            book.next(
                &BTreeSet::from(["watched".into()]),
                &BTreeSet::new(),
                &BTreeSet::new(),
                &BTreeMap::from([("watched".into(), 0)]),
                |_| true,
            )
            .unwrap()
            .key,
            "watched"
        );
    }

    #[test]
    fn a_game_below_the_working_feed_target_precedes_a_covered_viewer_game() {
        let mut book = FeedBook::default();
        let mut covered = job();
        covered.candidate.game_id = "covered".into();
        covered.key = "covered".into();
        let mut needing = job();
        needing.candidate.game_id = "needing".into();
        needing.key = "needing".into();
        book.queue = vec![covered, needing];
        assert_eq!(
            book.next(
                &BTreeSet::from(["covered".into()]),
                &BTreeSet::from(["needing".into()]),
                &BTreeSet::new(),
                &BTreeMap::new(),
                |_| true,
            )
            .unwrap()
            .key,
            "needing"
        );
    }
}
