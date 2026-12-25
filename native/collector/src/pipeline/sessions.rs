use super::model::{MediaDeferralReason, Recovery, Session, SessionPhase};
use super::protocol::{EndReason, PlaybackDisplay, PlaybackDisposition, Reply, playback_error};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub const SESSION_LEASE_MS: i64 = 90_000;

impl Recovery {
    pub fn new(at: i64) -> Self {
        Self {
            attempted: Vec::new(),
            cooled: BTreeMap::new(),
            failures: BTreeMap::new(),
            cycle_started_at: at,
        }
    }
    pub fn fail(&mut self, id: &str, at: i64) {
        let count = self.failures.entry(id.into()).or_default();
        *count += 1;
        let delay = 60_000i64
            .saturating_mul(1i64.checked_shl((*count - 1).min(30)).unwrap_or(i64::MAX))
            .min(600_000);
        self.cooled.insert(id.into(), at + delay);
        if !self.attempted.iter().any(|attempted| attempted == id) {
            self.attempted.push(id.into());
        }
    }
    pub fn next<'a>(
        &self,
        choices: &'a [Choice],
        at: i64,
        exclude: Option<&str>,
    ) -> Option<&'a Choice> {
        if self.attempted.len() >= 3 {
            return None;
        }
        choices
            .iter()
            .filter(|choice| {
                choice.playable
                    && Some(choice.id.as_str()) != exclude
                    && !self.attempted.contains(&choice.id)
                    && self.cooled.get(&choice.id).copied().unwrap_or(0) <= at
            })
            .min_by_key(|choice| self.failures.get(&choice.id).copied().unwrap_or(0))
    }
}

#[derive(Clone, Debug)]
pub struct Choice {
    pub id: String,
    pub owner: String,
    pub playable: bool,
    pub current: bool,
    pub visible: bool,
    pub recovery_ready: bool,
    pub summary: Value,
}

#[derive(Default)]
pub struct SessionBook {
    pub sessions: BTreeMap<String, OwnedSession>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RecoveryClaim {
    pub session_id: String,
    pub generation: u64,
    pub game_id: String,
    pub since: i64,
}

pub struct OwnedSession {
    pub value: Session,
    pub last_seen: i64,
    pub recovery: Recovery,
    pub refreshes: u8,
    pub drain_refreshes: u8,
    pub exhausted: Option<Exhausted>,
    pub request_id: Option<String>,
    pub selection: Option<String>,
    pub last_evidence: Option<(u64, i64)>,
    pub pending_retry: Option<PendingRetry>,
    pub selected_summary: Option<Value>,
    pub media_ended: bool,
    recovery_wait: Option<RecoveryWait>,
}
struct RecoveryWait {
    generation: u64,
    since: i64,
}
pub struct PendingRetry {
    pub generation: u64,
    pub until: i64,
    pub reason: MediaDeferralReason,
}
pub struct Exhausted {
    pub until: i64,
    pub known_ids: BTreeSet<String>,
}

pub struct SessionAction {
    pub reply: Reply,
    pub failed: Option<String>,
    pub evidence: Option<(String, Value)>,
}

impl SessionAction {
    fn reply(reply: Reply) -> Self {
        Self {
            reply,
            failed: None,
            evidence: None,
        }
    }
}

impl SessionBook {
    pub(super) fn recovery_claims(&self, at: i64) -> Vec<RecoveryClaim> {
        self.sessions
            .iter()
            .filter_map(|(id, owned)| {
                let wait = owned.recovery_wait.as_ref()?;
                (wait.generation == owned.value.generation
                    && at - owned.last_seen <= SESSION_LEASE_MS
                    && matches!(owned.value.phase, SessionPhase::Active { .. })
                    && !owned.media_ended)
                    .then(|| RecoveryClaim {
                        session_id: id.clone(),
                        generation: wait.generation,
                        game_id: owned.value.game_id.clone(),
                        since: wait.since,
                    })
            })
            .collect()
    }

    pub fn sweep(&mut self, deadlines: &BTreeMap<String, i64>, at: i64) {
        self.sessions.retain(|_, owned| {
            let deadline = deadlines
                .get(&owned.value.game_id)
                .copied()
                .or(owned.value.grace_ends_at());
            if let Some(grace_ends_at) = deadline {
                owned.recovery_wait = None;
                owned.value.phase = if at >= grace_ends_at {
                    SessionPhase::Closed { grace_ends_at }
                } else {
                    SessionPhase::Draining { grace_ends_at }
                };
            }
            at - owned.last_seen <= SESSION_LEASE_MS
        });
    }

    pub fn prior(
        &mut self,
        request: &str,
        game_id: &str,
        manual: bool,
        at: i64,
        choices: &[Choice],
    ) -> Option<Reply> {
        let id = self
            .sessions
            .iter()
            .find(|(_, owned)| {
                owned.request_id.as_deref() == Some(request)
                    && owned.value.game_id == game_id
                    && (owned.value.candidate_id == "manual") == manual
                    && !owned.value.is_closed()
            })
            .map(|(id, _)| id.clone())?;
        if selection_changed(self.sessions.get(&id)?, choices) {
            self.sessions.remove(&id);
            return None;
        }
        let owned = self.sessions.get_mut(&id)?;
        owned.last_seen = at;
        Some(playback_reply(owned, choices, true))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn open(
        &mut self,
        id: String,
        game_id: String,
        manual: bool,
        request_id: Option<String>,
        initial_candidate_id: Option<&str>,
        grace: Option<i64>,
        choices: &[Choice],
        at: i64,
    ) -> Reply {
        if manual && initial_candidate_id.is_some() {
            return error(400, "A manual feed cannot select a listed server.");
        }
        let choice = choices.iter().find(|choice| {
            choice.playable && initial_candidate_id.is_none_or(|id| id == choice.id)
        });
        if !manual && choice.is_none() {
            return error(
                404,
                if initial_candidate_id.is_some() {
                    "This server is no longer verified playable."
                } else {
                    "No playable server has been verified yet."
                },
            );
        }
        if self.sessions.len() >= 32 {
            let closed = self
                .sessions
                .iter()
                .filter(|(_, owned)| owned.value.is_closed())
                .min_by_key(|(_, owned)| owned.last_seen)
                .map(|(id, _)| id.clone());
            if let Some(id) = closed {
                self.sessions.remove(&id);
            }
        }
        if self.sessions.len() >= 32 {
            return playback_error(
                429,
                "Too many playback sessions.",
                PlaybackDisposition::Reopen,
            );
        }
        let session = Session {
            id: id.clone(),
            game_id,
            candidate_id: if manual {
                "manual".into()
            } else {
                choice.expect("choice checked").id.clone()
            },
            generation: 0,
            phase: grace.map_or(
                SessionPhase::Active { grace_ends_at: () },
                |grace_ends_at| SessionPhase::Draining { grace_ends_at },
            ),
        };
        let owned = OwnedSession {
            value: session,
            last_seen: at,
            recovery: Recovery::new(at),
            refreshes: 0,
            drain_refreshes: 0,
            exhausted: None,
            request_id,
            selection: choice.map(|choice| choice.owner.clone()),
            last_evidence: None,
            pending_retry: None,
            selected_summary: choice.map(|choice| choice.summary.clone()),
            media_ended: false,
            recovery_wait: None,
        };
        let reply = playback_reply(&owned, choices, true);
        self.sessions.insert(id, owned);
        reply
    }

    pub fn handle(
        &mut self,
        command: &super::protocol::Command,
        choices: &[Choice],
        at: i64,
    ) -> SessionAction {
        use super::protocol::Command;
        let session_id = match command {
            Command::Session { session_id, .. }
            | Command::Authorize { session_id, .. }
            | Command::PlaybackEvidence { session_id, .. } => session_id,
            _ => return SessionAction::reply(error(400, "Invalid playback command.")),
        };
        let Some(owned) = self.sessions.get_mut(session_id) else {
            return SessionAction::reply(playback_error(
                410,
                "Playback session ended.",
                PlaybackDisposition::Reopen,
            ));
        };
        match command {
            Command::Authorize {
                candidate_id,
                generation,
                ..
            } => {
                let valid = owned.value.candidate_id == *candidate_id
                    && owned.value.generation == *generation
                    && choices.iter().any(|choice| {
                        choice.id == *candidate_id
                            && Some(&choice.owner) == owned.selection.as_ref()
                            && choice.current
                    });
                if !valid {
                    return SessionAction::reply(playback_error(
                        410,
                        "Stream generation expired.",
                        PlaybackDisposition::Reconcile,
                    ));
                }
                owned.last_seen = at;
                return SessionAction::reply(json!({"kind":"authorized","session":owned.value}));
            }
            Command::PlaybackEvidence {
                candidate_id,
                generation,
                evidence,
                ..
            } => {
                let valid = owned.value.candidate_id != "manual"
                    && owned.value.candidate_id == *candidate_id
                    && owned.value.generation == *generation
                    && !owned.value.is_closed()
                    && choices.iter().any(|choice| {
                        choice.id == *candidate_id
                            && Some(&choice.owner) == owned.selection.as_ref()
                            && choice.current
                    });
                if !valid {
                    return SessionAction::reply(playback_error(
                        410,
                        "Stream generation expired.",
                        PlaybackDisposition::Reconcile,
                    ));
                }
                owned.recovery_wait = None;
                if owned
                    .last_evidence
                    .is_some_and(|(last_generation, last_at)| {
                        last_generation == *generation
                            && at - last_at < super::recovery_stability_ms()
                    })
                {
                    return SessionAction::reply(json!({"kind":"ok"}));
                }
                if matches!(owned.value.phase, SessionPhase::Active { .. })
                    && owned
                        .last_evidence
                        .is_some_and(|(last_generation, _)| last_generation == *generation)
                {
                    owned.refreshes = 0;
                    owned.recovery.attempted.clear();
                    owned.recovery.cycle_started_at = at;
                    owned.exhausted = None;
                }
                owned.last_evidence = Some((*generation, at));
                owned.pending_retry = None;
                return SessionAction {
                    reply: json!({"kind":"ok"}),
                    failed: None,
                    evidence: Some((candidate_id.clone(), evidence.clone())),
                };
            }
            _ => {}
        }
        let Command::Session {
            generation,
            candidate_id,
            next,
            ended,
            failure,
            retry,
            deferred,
            ..
        } = command
        else {
            unreachable!()
        };
        if owned.value.generation != *generation {
            return SessionAction::reply(playback_error(
                409,
                "Playback state changed. Refresh this stream.",
                PlaybackDisposition::Reconcile,
            ));
        }
        if owned.value.is_closed() {
            return SessionAction::reply(playback_error(
                410,
                "Playback session ended.",
                PlaybackDisposition::Ended {
                    reason: EndReason::Final,
                },
            ));
        }
        if *ended && (candidate_id.is_some() || *next || *failure || *retry || deferred.is_some()) {
            return SessionAction::reply(error(400, "Invalid ended media report."));
        }
        if selection_changed(owned, choices) {
            owned.recovery_wait = None;
            return SessionAction::reply(playback_error(
                410,
                "Stream generation expired.",
                PlaybackDisposition::Reconcile,
            ));
        }
        if *ended {
            if owned.value.candidate_id != "manual"
                && !choices.iter().any(|choice| {
                    choice.id == owned.value.candidate_id
                        && choice.current
                        && Some(&choice.owner) == owned.selection.as_ref()
                })
            {
                return SessionAction::reply(playback_error(
                    410,
                    "Stream generation expired.",
                    PlaybackDisposition::Reconcile,
                ));
            }
            if matches!(owned.value.phase, SessionPhase::Draining { .. })
                || owned.value.candidate_id == "manual"
            {
                owned.media_ended = true;
                owned.recovery_wait = None;
                return SessionAction::reply(playback_error(
                    410,
                    "The game has ended.",
                    PlaybackDisposition::Ended {
                        reason: EndReason::Media,
                    },
                ));
            }
        }
        let failure = *failure || *ended;
        if let Some(choice) = choices.iter().find(|choice| {
            choice.id == owned.value.candidate_id
                && choice.current
                && Some(&choice.owner) == owned.selection.as_ref()
        }) {
            owned.selected_summary = Some(choice.summary.clone());
        }
        if *next {
            if candidate_id.is_some()
                || failure
                || *retry
                || deferred.is_some()
                || owned.value.candidate_id == "manual"
            {
                return SessionAction::reply(error(400, "Invalid server switch."));
            }
            owned.last_seen = at;
            if let Some(choice) = switch_choice(owned, choices, at) {
                select(owned, choice, at, false);
                if matches!(owned.value.phase, SessionPhase::Draining { .. }) {
                    owned.drain_refreshes = 0;
                }
            }
            return SessionAction::reply(playback_reply(owned, choices, false));
        }
        if let Some(deferred) = deferred {
            if !retry
                || failure
                || candidate_id.is_some()
                || deferred.reason == MediaDeferralReason::Cancelled
                || deferred
                    .retry_after_ms
                    .is_some_and(|delay| !(2_000..=300_000).contains(&delay))
                || owned.value.candidate_id == "manual"
            {
                return SessionAction::reply(error(400, "Invalid automatic playback retry."));
            }
            if !choices.iter().any(|choice| {
                choice.id == owned.value.candidate_id
                    && Some(&choice.owner) == owned.selection.as_ref()
                    && choice.current
            }) {
                return SessionAction::reply(playback_error(
                    410,
                    "Stream generation expired.",
                    PlaybackDisposition::Reconcile,
                ));
            }
            if matches!(owned.value.phase, SessionPhase::Draining { .. })
                && owned.drain_refreshes >= 1
            {
                return SessionAction::reply(drain_exhausted());
            }
        }
        owned.last_seen = at;
        if failure || *retry && deferred.is_none() || candidate_id.is_some() {
            owned.pending_retry = None;
        }
        if owned.exhausted.is_none()
            && let Some(deferred) = deferred
        {
            owned.pending_retry.get_or_insert_with(|| PendingRetry {
                generation: *generation,
                until: at
                    + deferred.retry_after_ms.unwrap_or(
                        if deferred.reason == MediaDeferralReason::Capacity {
                            2_000
                        } else {
                            30_000
                        },
                    ) as i64,
                reason: deferred.reason,
            });
        }
        let automatic = if let Some(pending) = owned.pending_retry.as_ref() {
            if pending.generation != *generation {
                owned.pending_retry = None;
                None
            } else if at < pending.until {
                return SessionAction::reply(checking(owned, choices, pending.until));
            } else {
                owned.pending_retry.take().map(|pending| pending.reason)
            }
        } else {
            None
        };
        let mut failed = None;
        if matches!(owned.value.phase, SessionPhase::Active { .. })
            && owned.value.candidate_id != "manual"
            && !choices
                .iter()
                .any(|choice| choice.id == owned.value.candidate_id)
        {
            let Some(next) = choices.iter().find(|choice| choice.playable) else {
                return SessionAction::reply(checking(owned, choices, at + 1000));
            };
            select(owned, next, at, true);
            return SessionAction::reply(playback_reply(owned, choices, false));
        }
        if matches!(owned.value.phase, SessionPhase::Draining { .. }) {
            owned.exhausted = None;
            if let Some(id) = candidate_id
                .as_deref()
                .filter(|id| *id != owned.value.candidate_id)
            {
                let Some(choice) = choices
                    .iter()
                    .find(|choice| choice.id == id && choice.playable)
                else {
                    return SessionAction::reply(error(
                        404,
                        "This server is no longer verified playable.",
                    ));
                };
                select(owned, choice, at, false);
                owned.drain_refreshes = 0;
                return SessionAction::reply(playback_reply(owned, choices, false));
            }
            if failure && owned.value.candidate_id != "manual" {
                if choices.iter().any(|choice| {
                    choice.id == owned.value.candidate_id
                        && Some(&choice.owner) == owned.selection.as_ref()
                        && choice.current
                }) {
                    failed = Some(owned.value.candidate_id.clone());
                }
                if let Some(next) = choices
                    .iter()
                    .find(|choice| choice.playable && choice.id != owned.value.candidate_id)
                {
                    select(owned, next, at, false);
                    owned.drain_refreshes = 0;
                    return SessionAction {
                        reply: playback_reply(owned, choices, false),
                        failed,
                        evidence: None,
                    };
                }
            }
            if failure || *retry || automatic.is_some() {
                if owned.drain_refreshes >= 1 {
                    return SessionAction {
                        reply: drain_exhausted(),
                        failed,
                        evidence: None,
                    };
                }
                owned.drain_refreshes += 1;
                owned.value.generation += 1;
            }
            return SessionAction {
                reply: playback_reply(owned, choices, false),
                failed,
                evidence: None,
            };
        }
        if *retry && deferred.is_none() {
            owned.recovery.attempted.clear();
            owned.recovery.cycle_started_at = at;
            owned.refreshes = 0;
            owned.exhausted = None;
            if owned.value.candidate_id != "manual" {
                owned.value.generation += 1;
                wait_for_recovery(owned, choices, at);
            }
            return SessionAction::reply(playback_reply(owned, choices, false));
        }
        if owned.value.candidate_id == "manual" {
            return SessionAction::reply(playback_reply(owned, choices, false));
        }
        if candidate_id.as_deref() == Some(&owned.value.candidate_id)
            && choices.iter().any(|choice| {
                choice.id == owned.value.candidate_id
                    && choice.playable
                    && choice.current
                    && Some(&choice.owner) == owned.selection.as_ref()
            })
        {
            owned.recovery_wait = None;
        }
        if let Some(id) = candidate_id
            .as_deref()
            .filter(|id| *id != owned.value.candidate_id)
        {
            let Some(choice) = choices
                .iter()
                .find(|choice| choice.id == id && choice.playable)
            else {
                return SessionAction::reply(error(
                    404,
                    "This server is no longer verified playable.",
                ));
            };
            select(owned, choice, at, false);
            return SessionAction::reply(playback_reply(owned, choices, false));
        }
        if let Some(exhausted) = owned.exhausted.as_ref() {
            let fresh: Vec<_> = choices
                .iter()
                .filter(|choice| choice.playable || choice.current && choice.recovery_ready)
                .cloned()
                .collect();
            let eligible: Vec<_> = fresh
                .iter()
                .filter(|choice| at >= exhausted.until || !exhausted.known_ids.contains(&choice.id))
                .cloned()
                .map(|mut choice| {
                    choice.playable = true;
                    choice
                })
                .collect();
            let mut recovery = owned.recovery.clone();
            recovery.attempted.clear();
            let next = recovery
                .next(&eligible, at, Some(&owned.value.candidate_id))
                .or_else(|| {
                    if at >= exhausted.until {
                        recovery.next(&eligible, at, None)
                    } else {
                        None
                    }
                });
            if let Some(choice) = next {
                select(owned, choice, at, false);
                return SessionAction::reply(playback_reply(owned, choices, false));
            }
            if at >= exhausted.until {
                owned.exhausted = Some(exhausted_phase(&fresh, &owned.recovery, at));
            }
            return SessionAction::reply(checking(
                owned,
                choices,
                owned
                    .exhausted
                    .as_ref()
                    .expect("exhausted phase retained")
                    .until,
            ));
        }
        if automatic == Some(MediaDeferralReason::Capacity) {
            owned.value.generation += 1;
            if let Some(wait) = owned.recovery_wait.as_mut()
                && wait.generation == *generation
            {
                wait.generation = owned.value.generation;
            }
            return SessionAction::reply(playback_reply(owned, choices, false));
        }
        if failure || automatic.is_some() {
            if failure
                && choices.iter().any(|choice| {
                    choice.id == owned.value.candidate_id
                        && Some(&choice.owner) == owned.selection.as_ref()
                        && choice.current
                })
            {
                failed = Some(owned.value.candidate_id.clone());
            }
            if owned.refreshes < 1 {
                owned.refreshes += 1;
                owned.value.generation += 1;
                wait_for_recovery(owned, choices, at);
                return SessionAction {
                    reply: playback_reply(owned, choices, false),
                    failed,
                    evidence: None,
                };
            }
            owned.recovery.fail(&owned.value.candidate_id, at);
            owned.refreshes = 0;
            let next = owned
                .recovery
                .next(choices, at, Some(&owned.value.candidate_id));
            let Some(next) = next else {
                owned.exhausted = Some(exhausted_phase(choices, &owned.recovery, at));
                wait_for_recovery(owned, choices, at);
                return SessionAction {
                    reply: checking(
                        owned,
                        choices,
                        owned.exhausted.as_ref().expect("phase set").until,
                    ),
                    failed,
                    evidence: None,
                };
            };
            owned.value.candidate_id = next.id.clone();
            owned.value.generation += 1;
            owned.selection = Some(next.owner.clone());
            owned.selected_summary = Some(next.summary.clone());
            owned.recovery_wait = None;
        }
        SessionAction {
            reply: playback_reply(owned, choices, false),
            failed,
            evidence: None,
        }
    }
}

fn selection_changed(owned: &OwnedSession, choices: &[Choice]) -> bool {
    owned.value.candidate_id != "manual"
        && choices.iter().any(|choice| {
            choice.id == owned.value.candidate_id
                && (!choice.current || Some(&choice.owner) != owned.selection.as_ref())
        })
}

fn switch_choice<'a>(owned: &OwnedSession, choices: &'a [Choice], at: i64) -> Option<&'a Choice> {
    let start = choices
        .iter()
        .position(|choice| choice.id == owned.value.candidate_id)
        .map(|index| index + 1)
        .unwrap_or(0);
    choices
        .iter()
        .cycle()
        .skip(start)
        .take(choices.len())
        .find(|choice| {
            choice.id != owned.value.candidate_id
                && choice.playable
                && choice.current
                && choice.visible
                && !owned.recovery.attempted.contains(&choice.id)
                && owned.recovery.cooled.get(&choice.id).copied().unwrap_or(0) <= at
        })
}

fn checking(owned: &OwnedSession, choices: &[Choice], until: i64) -> Reply {
    let mut reply = playback_reply(owned, choices, false);
    reply["display"] = json!(PlaybackDisplay::Checking { retry_at: until });
    reply
}
fn drain_exhausted() -> Reply {
    json!({"kind":"error","status":503,"code":"drain-exhausted","message":"This game has ended. The current stream cannot refresh again.",
        "disposition":PlaybackDisposition::Ended { reason: EndReason::Media }})
}
fn error(status: u16, message: &str) -> Reply {
    playback_error(status, message, PlaybackDisposition::Reject)
}
fn select(owned: &mut OwnedSession, choice: &Choice, at: i64, clear_failures: bool) {
    owned.recovery_wait = None;
    owned.value.candidate_id = choice.id.clone();
    owned.value.generation += 1;
    owned.selection = Some(choice.owner.clone());
    owned.selected_summary = Some(choice.summary.clone());
    owned.media_ended = false;
    owned.refreshes = 0;
    owned.exhausted = None;
    owned.pending_retry = None;
    if clear_failures {
        owned.recovery = Recovery::new(at);
    } else {
        owned.recovery.attempted.clear();
        owned.recovery.cycle_started_at = at;
    }
}
fn wait_for_recovery(owned: &mut OwnedSession, choices: &[Choice], at: i64) {
    if !matches!(owned.value.phase, SessionPhase::Active { .. })
        || owned.value.candidate_id == "manual"
        || owned.recovery.attempted.len() < 3 && switch_choice(owned, choices, at).is_some()
    {
        owned.recovery_wait = None;
        return;
    }
    owned.recovery_wait = Some(RecoveryWait {
        generation: owned.value.generation,
        since: owned.recovery_wait.as_ref().map_or(at, |wait| wait.since),
    });
}
fn exhausted_phase(choices: &[Choice], recovery: &Recovery, at: i64) -> Exhausted {
    Exhausted {
        until: choices
            .iter()
            .filter(|choice| choice.playable)
            .map(|choice| {
                recovery
                    .cooled
                    .get(&choice.id)
                    .copied()
                    .unwrap_or(at + 30_000)
                    .max(at + 1000)
            })
            .min()
            .unwrap_or(at + 30_000)
            .min(at + 30_000),
        known_ids: choices
            .iter()
            .filter(|choice| choice.playable)
            .map(|choice| choice.id.clone())
            .collect(),
    }
}
fn playback_reply(owned: &OwnedSession, choices: &[Choice], open: bool) -> Reply {
    let ownership_current = choices.iter().any(|choice| {
        choice.id == owned.value.candidate_id
            && choice.current
            && Some(&choice.owner) == owned.selection.as_ref()
    });
    let can_switch = ownership_current
        && owned.value.candidate_id != "manual"
        && !owned.value.is_closed()
        && !owned.media_ended
        && switch_choice(owned, choices, owned.last_seen).is_some();
    let selected = if selection_changed(owned, choices) {
        None
    } else {
        owned.selected_summary.as_ref()
    };
    let selectable: Vec<_> = choices
        .iter()
        .filter(|choice| choice.current && choice.visible && choice.playable)
        .map(|choice| &choice.id)
        .collect();
    let display = if owned.value.is_closed() {
        PlaybackDisplay::Ended {
            reason: EndReason::Final,
        }
    } else if owned.media_ended {
        PlaybackDisplay::Ended {
            reason: EndReason::Media,
        }
    } else if let Some(pending) = &owned.pending_retry {
        PlaybackDisplay::Checking {
            retry_at: pending.until,
        }
    } else if let Some(exhausted) = &owned.exhausted {
        PlaybackDisplay::Checking {
            retry_at: exhausted.until,
        }
    } else {
        PlaybackDisplay::Playing
    };
    let candidates: Vec<_> = choices
        .iter()
        .filter(|choice| {
            choice.current && (choice.visible || owned.value.candidate_id == "manual")
                || choice.id == owned.value.candidate_id
        })
        .map(|choice| choice.summary.clone())
        .collect();
    if open {
        json!({"kind":"playback","playback":{"session":owned.value,"candidates":candidates,"canSwitch":can_switch,
            "selected":selected,"selectableCandidateIds":selectable,"display":display}})
    } else {
        json!({"kind":"session","session":owned.value,"candidates":candidates,"canSwitch":can_switch,
            "selected":selected,"selectableCandidateIds":selectable,"display":display})
    }
}

#[cfg(test)]
mod tests {
    use super::super::protocol::{Command, DeferredRetry};
    use super::*;

    fn recovery_book(choices: &[Choice]) -> SessionBook {
        let mut book = SessionBook::default();
        book.open(
            "session".into(),
            "game".into(),
            false,
            None,
            None,
            None,
            choices,
            0,
        );
        book
    }

    fn report(generation: u64, failure: bool, retry: bool) -> Command {
        Command::Session {
            session_id: "session".into(),
            generation,
            candidate_id: None,
            next: false,
            ended: false,
            failure,
            retry,
            deferred: None,
        }
    }

    #[test]
    fn recovery_claim_requires_actual_failure_without_a_usable_alternative() {
        let choices = [choice("a")];
        let mut book = recovery_book(&choices);
        book.handle(&report(0, false, false), &choices, 100);
        assert!(book.recovery_claims(100).is_empty());
        book.handle(&report(0, true, false), &choices, 200);
        assert_eq!(
            book.recovery_claims(200),
            vec![RecoveryClaim {
                session_id: "session".into(),
                generation: 1,
                game_id: "game".into(),
                since: 200,
            }]
        );
        book.handle(&report(0, true, false), &choices, 300);
        assert_eq!(book.recovery_claims(300)[0].since, 200);
        book.handle(&report(1, false, true), &choices, 400);
        assert_eq!(book.recovery_claims(400)[0].generation, 2);
        assert_eq!(book.recovery_claims(400)[0].since, 200);
        let alternatives = [choice("a"), choice("b")];
        let mut healthy = recovery_book(&alternatives);
        healthy.handle(&report(0, true, false), &alternatives, 200);
        assert!(healthy.recovery_claims(200).is_empty());
    }

    #[test]
    fn recovery_claim_clears_on_proof_even_when_evidence_is_deduplicated() {
        let mut choices = [choice("a")];
        let mut book = recovery_book(&choices);
        book.handle(&report(0, true, false), &choices, 100);
        assert_eq!(book.recovery_claims(100).len(), 1);
        let evidence = Command::PlaybackEvidence {
            session_id: "session".into(),
            candidate_id: "a".into(),
            generation: 1,
            evidence: json!({"kind":"advancing-video","version":1,"startupMs":3000,"observedMs":3000,"mediaAdvanceMs":3000,"presentedFrames":4}),
        };
        assert!(book.handle(&evidence, &choices, 120).evidence.is_some());
        assert!(book.recovery_claims(120).is_empty());
        choices[0].playable = false;
        book.handle(&report(1, true, false), &choices, 150);
        assert_eq!(book.recovery_claims(150).len(), 1);
        let mut stale = evidence.clone();
        if let Command::PlaybackEvidence { generation, .. } = &mut stale {
            *generation = 0;
        }
        assert_eq!(book.handle(&stale, &choices, 175).reply["status"], 410);
        assert_eq!(book.recovery_claims(175).len(), 1);
        let action = book.handle(&evidence, &choices, 200);
        assert!(action.evidence.is_none(), "the proof stays deduplicated");
        assert!(book.recovery_claims(200).is_empty());
    }

    #[test]
    fn recovery_claim_clears_when_the_selected_route_is_explicitly_selected_after_verification() {
        let choices = [choice("a")];
        let mut book = recovery_book(&choices);
        book.handle(&report(0, false, true), &choices, 100);
        assert_eq!(book.recovery_claims(100).len(), 1);
        let mut selection = report(1, false, false);
        if let Command::Session { candidate_id, .. } = &mut selection {
            *candidate_id = Some("a".into());
        }
        assert_eq!(
            book.handle(&selection, &choices, 200).reply["kind"],
            "session"
        );
        assert!(book.recovery_claims(200).is_empty());
    }

    #[test]
    fn recovery_claim_survives_a_capacity_reconnect_after_actual_failure() {
        let choices = [choice("a")];
        let mut book = recovery_book(&choices);
        book.handle(&report(0, true, false), &choices, 100);
        assert_eq!(book.recovery_claims(100)[0].generation, 1);
        let mut deferred = report(1, false, true);
        if let Command::Session { deferred, .. } = &mut deferred {
            *deferred = Some(DeferredRetry {
                reason: MediaDeferralReason::Capacity,
                phase: None,
                retry_after_ms: Some(2000),
            });
        }
        book.handle(&deferred, &choices, 200);
        assert_eq!(book.recovery_claims(200)[0].since, 100);
        for at in [300, 1000, 2199] {
            let early = book.handle(&report(1, false, false), &choices, at);
            assert_eq!(early.reply["kind"], "session");
            assert_eq!(early.reply["session"]["generation"], 1);
            assert_eq!(
                early.reply["display"],
                json!({"kind":"checking","retryAt":2200})
            );
            assert_eq!(book.recovery_claims(at)[0].since, 100);
        }
        let retry = book.handle(&report(1, false, false), &choices, 2200);
        assert_eq!(retry.reply["session"]["generation"], 2);
        assert_eq!(
            book.recovery_claims(2200),
            vec![RecoveryClaim {
                session_id: "session".into(),
                generation: 2,
                game_id: "game".into(),
                since: 100,
            }]
        );
    }

    #[test]
    fn recovery_claim_excludes_capacity_reconnect_and_clears_on_selection_or_expiry() {
        let choices = [choice("a")];
        let mut book = recovery_book(&choices);
        let mut deferred = report(0, false, true);
        if let Command::Session { deferred, .. } = &mut deferred {
            *deferred = Some(DeferredRetry {
                reason: MediaDeferralReason::Capacity,
                phase: None,
                retry_after_ms: Some(2000),
            });
        }
        book.handle(&deferred, &choices, 100);
        assert!(book.recovery_claims(100).is_empty());
        book.handle(&report(0, false, false), &choices, 2100);
        assert!(book.recovery_claims(2100).is_empty());
        book.handle(&report(1, true, false), &choices, 2200);
        assert_eq!(book.recovery_claims(2200).len(), 1);
        assert!(book.recovery_claims(2200 + SESSION_LEASE_MS + 1).is_empty());
        book.handle(&intent(2), &[choice("a"), choice("b")], 2300);
        assert!(book.recovery_claims(2300).is_empty());
        book.handle(&report(3, true, false), &[choice("b")], 2400);
        assert_eq!(book.recovery_claims(2400).len(), 1);
        book.sweep(&BTreeMap::from([("game".into(), 2500)]), 2500);
        assert!(book.recovery_claims(2500).is_empty());
    }
    fn choice(id: &str) -> Choice {
        Choice {
            id: id.into(),
            owner: id.into(),
            playable: true,
            current: true,
            visible: true,
            recovery_ready: false,
            summary: json!({"id":id}),
        }
    }
    #[test]
    fn recovery_marks_failed_choice_and_doubles_its_cooldown() {
        let mut recovery = Recovery::new(0);
        recovery.fail("a", 1_000);
        assert_eq!(recovery.cooled.get("a"), Some(&61_000));
        recovery.fail("a", 62_000);
        assert_eq!(recovery.cooled.get("a"), Some(&182_000));
        assert_eq!(recovery.attempted.len(), 1);
    }
    #[test]
    fn recovery_limits_a_cycle_to_three_distinct_failures() {
        let mut recovery = Recovery::new(0);
        for id in ["a", "b", "c"] {
            recovery.fail(id, 0);
        }
        assert!(recovery.next(&[choice("d")], 1_000_000, None).is_none());
    }
    #[test]
    fn draining_allows_one_refresh_and_rejects_the_next() {
        let mut book = SessionBook::default();
        let choices = [choice("a")];
        book.open(
            "session".into(),
            "game".into(),
            false,
            None,
            None,
            Some(60_000),
            &choices,
            0,
        );
        let first = book.handle(
            &super::super::protocol::Command::Session {
                session_id: "session".into(),
                generation: 0,
                candidate_id: None,
                next: false,
                ended: false,
                failure: false,
                retry: true,
                deferred: None,
            },
            &choices,
            1000,
        );
        assert_eq!(first.reply["session"]["generation"], 1);
        let second = book.handle(
            &super::super::protocol::Command::Session {
                session_id: "session".into(),
                generation: 1,
                candidate_id: None,
                next: false,
                ended: false,
                failure: false,
                retry: true,
                deferred: None,
            },
            &choices,
            2000,
        );
        assert_eq!(second.reply["code"], "drain-exhausted");
    }
    #[test]
    fn authorization_rejects_a_reassigned_selection() {
        let mut book = SessionBook::default();
        let mut choices = [choice("a")];
        book.open(
            "session".into(),
            "game".into(),
            false,
            None,
            None,
            None,
            &choices,
            0,
        );
        choices[0].owner = "a-different-game-owner".into();
        let reply = book.handle(
            &super::super::protocol::Command::Authorize {
                session_id: "session".into(),
                candidate_id: "a".into(),
                generation: 0,
            },
            &choices,
            1000,
        );
        assert_eq!(reply.reply["status"], 410);
    }
    #[test]
    fn exhausted_polling_keeps_its_original_retry_deadline() {
        let mut book = SessionBook::default();
        let mut choices = [choice("a")];
        book.open(
            "session".into(),
            "game".into(),
            false,
            None,
            None,
            None,
            &choices,
            0,
        );
        let failed = |generation| super::super::protocol::Command::Session {
            session_id: "session".into(),
            generation,
            candidate_id: None,
            next: false,
            ended: false,
            failure: true,
            retry: false,
            deferred: None,
        };
        book.handle(&failed(0), &choices, 1000);
        choices[0].playable = false;
        let exhausted = book.handle(&failed(1), &choices, 2000);
        assert_eq!(exhausted.reply["kind"], "session");
        assert_eq!(exhausted.reply["session"]["generation"], 1);
        assert_eq!(
            exhausted.reply["display"],
            json!({"kind":"checking","retryAt":32_000})
        );
        let polled = book.handle(&failed(1), &choices, 10_000);
        assert_eq!(polled.reply, exhausted.reply);
    }

    #[test]
    fn missing_choice_wait_retains_the_session_without_inventing_a_deferral() {
        let mut book = recovery_book(&[choice("a")]);
        let waiting = book.handle(&report(0, false, false), &[], 1000);
        assert_eq!(waiting.reply["kind"], "session");
        assert_eq!(waiting.reply["session"]["candidateId"], "a");
        assert_eq!(waiting.reply["session"]["generation"], 0);
        assert_eq!(waiting.reply["selected"], json!({"id":"a"}));
        assert_eq!(waiting.reply["candidates"], json!([]));
        assert_eq!(
            waiting.reply["display"],
            json!({"kind":"checking","retryAt":2000})
        );
        assert!(waiting.failed.is_none());
        let owned = &book.sessions["session"];
        assert!(owned.pending_retry.is_none());
        assert!(owned.exhausted.is_none());
        assert!(owned.recovery.failures.is_empty());
        assert!(book.recovery_claims(1000).is_empty());
        let restored = book.handle(&report(0, false, false), &[choice("a")], 1500);
        assert_eq!(restored.reply["session"]["generation"], 0);
        assert_eq!(restored.reply["display"], json!({"kind":"playing"}));
        let switched = book.handle(&report(0, false, false), &[choice("b")], 1600);
        assert_eq!(switched.reply["session"]["candidateId"], "b");
        assert_eq!(switched.reply["session"]["generation"], 1);
    }
    fn intent(generation: u64) -> super::super::protocol::Command {
        super::super::protocol::Command::Session {
            session_id: "session".into(),
            generation,
            candidate_id: None,
            next: true,
            ended: false,
            failure: false,
            retry: false,
            deferred: None,
        }
    }
    #[test]
    fn manual_next_respects_attempts_and_cooldowns_without_using_recovery_rank() {
        let mut book = SessionBook::default();
        let choices = [choice("a"), choice("b"), choice("c")];
        book.open(
            "session".into(),
            "game".into(),
            false,
            None,
            None,
            None,
            &choices,
            0,
        );
        let owned = book.sessions.get_mut("session").unwrap();
        owned.recovery.cooled.insert("b".into(), 10_000);
        assert_eq!(
            book.handle(&intent(0), &choices, 1000).reply["session"]["candidateId"],
            "c"
        );
        let owned = book.sessions.get_mut("session").unwrap();
        owned.recovery.attempted.push("a".into());
        assert!(
            !playback_reply(owned, &choices, false)["canSwitch"]
                .as_bool()
                .unwrap()
        );
        assert_eq!(
            book.handle(&intent(1), &choices, 2000).reply["session"]["generation"],
            1
        );
        assert_eq!(
            book.handle(&intent(1), &choices, 10_000).reply["session"]["candidateId"],
            "b"
        );
    }
    #[test]
    fn stale_selection_has_no_switch_capability_and_cannot_mutate_ownership() {
        let mut book = SessionBook::default();
        let mut choices = [choice("a"), choice("b")];
        book.open(
            "session".into(),
            "game".into(),
            false,
            None,
            None,
            None,
            &choices,
            0,
        );
        choices[0].owner = "replacement-owner".into();
        let reply = playback_reply(book.sessions.get("session").unwrap(), &choices, false);
        assert_eq!(reply["canSwitch"], false);
        assert_eq!(reply["selected"], Value::Null);
        assert_eq!(book.handle(&intent(0), &choices, 1000).reply["status"], 410);
        assert_eq!(book.sessions["session"].value.generation, 0);
    }
    #[test]
    fn retained_selected_summary_keeps_actual_availability_and_expired_grace_is_terminal() {
        let mut book = SessionBook::default();
        let mut choices = [choice("a")];
        choices[0].summary = json!({"id":"a","availability":{"kind":"playable","checkedAt":100}});
        book.open(
            "session".into(),
            "game".into(),
            false,
            None,
            None,
            Some(5000),
            &choices,
            0,
        );
        let retained = playback_reply(book.sessions.get("session").unwrap(), &[], false);
        assert_eq!(retained["selected"], choices[0].summary);
        book.sweep(&BTreeMap::new(), 5000);
        let reply = book.handle(&intent(0), &choices, 5000).reply;
        assert_eq!(
            reply["disposition"],
            json!({"kind":"ended","reason":"final"})
        );
        assert_eq!(book.sessions["session"].value.generation, 0);
    }
    #[test]
    fn reopening_a_deferred_session_projects_its_original_deadline() {
        let mut book = SessionBook::default();
        let choices = [choice("a")];
        book.open(
            "session".into(),
            "game".into(),
            false,
            Some("request".into()),
            None,
            None,
            &choices,
            0,
        );
        book.sessions.get_mut("session").unwrap().pending_retry = Some(PendingRetry {
            generation: 0,
            until: 3000,
            reason: MediaDeferralReason::Capacity,
        });
        let reply = book
            .prior("request", "game", false, 1000, &choices)
            .unwrap();
        assert_eq!(
            reply["playback"]["display"],
            json!({"kind":"checking","retryAt":3000})
        );
        assert_eq!(reply["playback"]["session"]["generation"], 0);
    }
}
