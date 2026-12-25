use super::*;

fn published_player(locator: &CandidateLocator) -> bool {
    match locator {
        CandidateLocator::Gooz { .. } | CandidateLocator::Streamcenter { .. } => true,
        CandidateLocator::CatalogStream {
            source,
            source_name,
            source_id,
            stream_no,
            ..
        } => {
            matches!(source.as_str(), "rockyvideo" | "streamfree")
                || source == "livesportpro"
                    && source_name == "ppv:s"
                    && *stream_no == 1
                    && crate::playback::player_document::dated_team_route(source_id)
        }
        CandidateLocator::Tvapp { source, .. } => matches!(source.as_str(), "ultra" | "nova"),
        CandidateLocator::EventPage {
            event_url,
            server_url,
            ..
        } => {
            event_url.starts_with("https://ppv.st/live/")
                && crate::playback::player_document::dated_team_player(server_url)
        }
        _ => false,
    }
}

fn needs_page_capture(locator: &CandidateLocator) -> bool {
    !published_player(locator) && domain::playback_resolution(locator) == "browser"
}

fn probe_day(game: &Game, today: i64) -> i64 {
    if game.lifecycle == GameLifecycle::Live {
        today
    } else {
        game.kickoff()
            .and_then(domain::feed_calendar_day)
            .unwrap_or(today)
            .max(today)
    }
}

struct ProbeGame {
    day: i64,
    uncovered: bool,
    in_window: bool,
}

struct ProbeOrder {
    today: i64,
    frontier: i64,
    uncovered_frontier: i64,
    games: BTreeMap<String, ProbeGame>,
    watched: BTreeSet<String>,
}

impl ProbeOrder {
    fn new(pipeline: &Pipeline, at: i64) -> Self {
        Self {
            today: domain::feed_calendar_day(at).unwrap_or(0),
            frontier: i64::MAX,
            uncovered_frontier: i64::MAX,
            games: BTreeMap::new(),
            watched: pipeline
                .sessions
                .sessions
                .values()
                .filter(|owned| {
                    !owned.value.is_closed() && at - owned.last_seen <= sessions::SESSION_LEASE_MS
                })
                .map(|owned| owned.value.game_id.clone())
                .collect(),
        }
    }

    fn add(&mut self, game: &Game, at: i64, uncovered: bool, untried: bool) {
        let day = probe_day(game, self.today);
        // An untried backup today must not block another game's first feed tomorrow.
        if untried {
            self.frontier = self.frontier.min(day);
            if uncovered {
                self.uncovered_frontier = self.uncovered_frontier.min(day);
            }
        }
        self.games.insert(
            game.id.clone(),
            ProbeGame {
                day,
                uncovered,
                in_window: if uncovered {
                    feeds::in_first_check_window(game, at)
                } else {
                    feeds::in_check_window(game, at)
                },
            },
        );
    }

    fn uncovered(&self, id: &str) -> bool {
        self.games.get(id).is_some_and(|game| game.uncovered)
    }

    fn urgent(&self, id: &str, priority: Priority) -> bool {
        self.games.get(id).is_some_and(|game| game.in_window)
            || self.watched.contains(id) && matches!(priority, Priority::Forced | Priority::Retry)
    }

    fn allows(&self, id: &str, priority: Priority) -> bool {
        matches!(priority, Priority::Forced | Priority::Recheck)
            || self.games.get(id).is_some_and(|game| {
                game.day <= self.frontier || game.uncovered && game.day <= self.uncovered_frontier
            })
            || self.urgent(id, priority)
    }
}

impl Pipeline {
    pub(super) fn verification_limit(&self) -> usize {
        if self.sessions.sessions.is_empty() {
            self.config.probe_concurrency
        } else {
            self.config
                .probe_concurrency
                .min(verification_policy().viewing_concurrency)
        }
    }

    fn recovery_probes(&self, at: i64) -> BTreeMap<String, i64> {
        let mut probes = BTreeMap::<String, i64>::new();
        let mut claims = self.sessions.recovery_claims(at);
        claims.sort_by(|a, b| {
            (a.since, &a.session_id, a.generation).cmp(&(b.since, &b.session_id, b.generation))
        });
        let mut games = BTreeSet::new();
        for claim in claims {
            if !games.insert(claim.game_id.clone()) {
                continue;
            }
            let selected = self.sessions.sessions[&claim.session_id]
                .value
                .candidate_id
                .as_str();
            let selected_retry = self
                .candidates
                .get(&claim.game_id)
                .into_iter()
                .flatten()
                .find(|candidate| candidate.id == selected && self.current_candidate(candidate, at))
                .map(|candidate| self.key(candidate))
                .filter(|key| {
                    self.feeds
                        .active
                        .values()
                        .chain(self.feeds.queue.iter())
                        .any(|job| {
                            job.key == *key
                                && matches!(job.priority, Priority::Retry | Priority::Forced)
                        })
                        || matches!(
                            self.feeds
                                .classify(key, at, self.feeds.forced.contains(key)),
                            Some((Priority::Retry | Priority::Forced, _))
                        )
                });
            let active = self
                .feeds
                .active
                .iter()
                .filter(|(_, job)| job.candidate.game_id == claim.game_id)
                .min_by_key(|(token, job)| {
                    (
                        match job.stage {
                            feeds::ProbeStage::Decoding => 0,
                            feeds::ProbeStage::Ready => 1,
                            _ => 2,
                        },
                        **token,
                    )
                })
                .map(|(_, job)| job.key.clone());
            let queued = || {
                self.feeds
                    .queue
                    .iter()
                    .find(|job| job.candidate.game_id == claim.game_id)
                    .map(|job| job.key.clone())
            };
            let due = || {
                let rows = self.candidates.get(&claim.game_id)?;
                self.ranked(rows, at, true)
                    .into_iter()
                    .find(|row| {
                        self.feeds
                            .classify(&row.key, at, self.feeds.forced.contains(&row.key))
                            .is_some()
                    })
                    .map(|row| row.key)
            };
            if let Some(key) = selected_retry.or(active).or_else(queued).or_else(due) {
                probes
                    .entry(key)
                    .and_modify(|since| *since = (*since).min(claim.since))
                    .or_insert(claim.since);
            }
        }
        probes
    }

    pub(super) fn release_probe(&mut self, token: Token, outcome: ProbeRelease, batch: &mut Batch) {
        let Some(job) = self.feeds.active.get(&token) else {
            return;
        };
        let target = json!(job.target.as_ref().expect("retained attempt owns a target"));
        self.jobs.insert(
            token,
            Job::ReleaseProbe {
                outcome,
                retry_at: None,
            },
        );
        batch
            .launch
            .push(Effect::ReleaseVerification { token, target });
        self.revision += 1;
    }

    pub(super) fn retry_probe_releases(&mut self, at: i64, batch: &mut Batch) {
        let due: Vec<_> = self
            .jobs
            .iter()
            .filter_map(|(token, job)| match job {
                Job::ReleaseProbe {
                    retry_at: Some(deadline),
                    ..
                } if *deadline <= at => Some(*token),
                _ => None,
            })
            .collect();
        for token in due {
            let Some(Job::ReleaseProbe { outcome, .. }) = self.jobs.remove(&token) else {
                continue;
            };
            self.release_probe(token, outcome, batch);
        }
    }

    fn check_capacity<'a>(
        &self,
        order: &ProbeOrder,
        limit: usize,
        active: [usize; 2],
        available: [usize; 2],
        admissions: u64,
        jobs: impl Iterator<Item = (&'a feeds::ProbeJob, bool)>,
    ) -> [usize; 2] {
        if limit == 1 && active != [0, 0] {
            return active;
        }
        if available.contains(&0) {
            return available.map(|count| count.min(limit));
        }
        let mut first = [BTreeSet::new(), BTreeSet::new()];
        let mut priority = [false; 2];
        for (job, urgent) in jobs {
            let id = &job.candidate.game_id;
            let group = usize::from(!urgent);
            if order.uncovered(id) {
                first[group].insert(id);
            }
            priority[group] |= order.watched.contains(id)
                || matches!(job.priority, Priority::Forced | Priority::Recheck);
        }
        let can_borrow = !priority[0] && first[0].is_empty() && !first[1].is_empty();
        if limit == 1 {
            let prefer_background = priority == [false, true] || can_borrow;
            let take_urgent = if prefer_background {
                admissions % 4 == 3
            } else {
                admissions.is_multiple_of(2)
            };
            return if take_urgent { [1, 0] } else { [0, 1] };
        }
        let background = (limit / 4).max(1).min(available[1]);
        let mut urgent = (limit - background).min(available[0]);
        // First feeds can borrow idle capacity without interrupting a check already running.
        if can_borrow {
            let needed = first[1].len().min(limit.saturating_sub(active[0].max(1)));
            urgent = urgent.min(limit - needed);
        } else if background > active[1] && available[0] > urgent {
            urgent = urgent.max(first[0].len().min(limit - active[1]));
        }
        [urgent, (limit - urgent).min(available[1])]
    }

    // Count one attempt per uncovered game before checking alternatives.
    fn first_checks(
        &self,
        at: i64,
        order: &ProbeOrder,
        decoding: bool,
        waiting: impl Iterator<Item = String>,
        free: usize,
        recovery: &BTreeMap<String, i64>,
    ) -> (BTreeSet<String>, Vec<Token>) {
        let mut missing: BTreeSet<_> = waiting.collect();
        if missing.is_empty() {
            return (missing, Vec::new());
        }
        let needs_first = |id: &str| {
            order
                .games
                .get(id)
                .is_some_and(|game| game.in_window && game.uncovered)
        };
        missing.retain(|id| needs_first(id));
        let mut surplus = Vec::new();
        let mut newest_unselected = None;
        let mut running = BTreeSet::new();
        for (token, job) in &self.feeds.active {
            if self.probe_cancelling(token)
                || decoding && !matches!(job.stage, feeds::ProbeStage::Decoding)
            {
                continue;
            }
            let game = job.candidate.game_id.as_str();
            missing.remove(game);
            if !decoding && (job.game_lookup || needs_first(game)) {
                continue;
            }
            let first = running.insert(game) && (!decoding || needs_first(game));
            if matches!(job.priority, Priority::Unknown | Priority::Retry)
                && !recovery.contains_key(&job.key)
                && self.feeds.protected_background.as_ref() != Some(&job.key)
                && self
                    .games
                    .iter()
                    .any(|row| row.id == game && feeds::in_check_window(row, at))
            {
                if !first {
                    surplus.push(*token);
                } else if decoding && !self.viewed(game, at) {
                    newest_unselected = Some(*token);
                }
            }
        }
        if missing.iter().any(|id| self.viewed(id, at)) {
            missing.retain(|id| self.viewed(id, at));
            if free == 0 && surplus.is_empty() && running.len() > 1 {
                surplus.extend(newest_unselected);
            }
        }
        let needed = missing.len().saturating_sub(free);
        (missing, surplus.into_iter().rev().take(needed).collect())
    }

    fn pump_ready_probes(
        &mut self,
        at: i64,
        order: &ProbeOrder,
        recovery: &BTreeMap<String, i64>,
        batch: &mut Batch,
    ) {
        if self.config.preparation_concurrency.is_none() {
            return;
        }
        let expired: Vec<_> = self
            .feeds
            .active
            .iter()
            .filter(|(token, job)| {
                matches!(self.jobs.get(token), Some(Job::ReadyProbe)) && job.deadline <= at
            })
            .map(|(token, _)| *token)
            .collect();
        for token in expired {
            self.release_probe(
                token,
                ProbeRelease::Result(
                    json!({"kind":"deferred","reason":"capacity","retryAfterMs":2000}),
                ),
                batch,
            );
        }
        let urgent = |job: &feeds::ProbeJob| {
            recovery.contains_key(&job.key) || order.urgent(&job.candidate.game_id, job.priority)
        };
        let allowed = |job: &feeds::ProbeJob| {
            recovery.contains_key(&job.key) || order.allows(&job.candidate.game_id, job.priority)
        };
        let rank = |job: &feeds::ProbeJob| match job.priority {
            Priority::Forced => 0,
            Priority::Recheck => 1,
            Priority::Retry if order.watched.contains(&job.candidate.game_id) => 2,
            _ => 3,
        };
        let limit = self.verification_limit();
        let mut running = [0usize; 2];
        let mut retiring = [0usize; 2];
        let mut ready = Vec::new();
        for (token, job) in &self.feeds.active {
            if matches!(job.stage, feeds::ProbeStage::Decoding) {
                let group = usize::from(!urgent(job));
                running[group] += 1;
                if self.probe_cancelling(token) {
                    retiring[group] += 1;
                }
            } else if matches!(self.jobs.get(token), Some(Job::ReadyProbe))
                && self.current_probe(job, at)
                && allowed(job)
            {
                ready.push((*token, usize::from(!urgent(job)), rank(job), job.queued_at));
            }
        }
        let mut available = running;
        for (_, group, _, _) in &ready {
            available[*group] += 1;
        }
        let reserved = self.check_capacity(
            order,
            limit,
            running,
            available,
            self.feeds.decode_admissions,
            self.feeds
                .active
                .values()
                .filter(|job| matches!(job.stage, feeds::ProbeStage::Decoding))
                .map(|job| (job, urgent(job)))
                .chain(
                    ready
                        .iter()
                        .map(|entry| (&self.feeds.active[&entry.0], entry.1 == 0)),
                ),
        );
        let mut cancelled = Vec::new();
        for group in 0..2 {
            let mut borrowers: Vec<_> = self
                .feeds
                .active
                .iter()
                .filter(|(token, job)| {
                    matches!(job.stage, feeds::ProbeStage::Decoding)
                        && !self.probe_cancelling(token)
                        && usize::from(!urgent(job)) == group
                })
                .map(|(token, job)| (*token, rank(job), job.queued_at))
                .collect();
            borrowers.sort_by_key(|(token, priority, queued_at)| (*priority, *queued_at, *token));
            cancelled.extend(
                borrowers
                    .into_iter()
                    .rev()
                    .take(
                        running[group]
                            .saturating_sub(reserved[group])
                            .saturating_sub(retiring[group]),
                    )
                    .map(|row| row.0),
            );
        }
        ready.sort_by_key(|(token, _, _, _)| *token);
        let (mut first, surplus) = self.first_checks(
            at,
            order,
            true,
            ready
                .iter()
                .filter(|(token, group, _, _)| {
                    *group == 0 && !recovery.contains_key(&self.feeds.active[token].key)
                })
                .map(|(token, _, _, _)| self.feeds.active[token].candidate.game_id.clone()),
            reserved[0].saturating_sub(running[0] - retiring[0]),
            recovery,
        );
        if cancelled.is_empty() {
            cancelled.extend(surplus);
        }
        for token in cancelled {
            self.cancel_probe(token, true, at, batch);
        }
        let mut decoding_games: BTreeSet<_> = self
            .feeds
            .active
            .values()
            .filter(|job| matches!(job.stage, feeds::ProbeStage::Decoding))
            .map(|job| job.candidate.game_id.clone())
            .collect();
        while !ready.is_empty() {
            if running.iter().sum::<usize>() >= limit {
                break;
            }
            let recovering = if self.feeds.decode_recovery_admissions < 3 {
                ready
                    .iter()
                    .enumerate()
                    .filter(|(_, (token, group, _, _))| {
                        let game = &self.feeds.active[token].candidate.game_id;
                        running[*group] < reserved[*group]
                            && recovery.contains_key(&self.feeds.active[token].key)
                            && !decoding_games.contains(game)
                    })
                    .min_by_key(|(_, (token, _, _, _))| {
                        (recovery[&self.feeds.active[token].key], *token)
                    })
                    .map(|(index, _)| index)
            } else {
                None
            };
            let Some(index) = recovering
                .or_else(|| {
                    ready.iter().position(|(token, group, _, _)| {
                        running[*group] < reserved[*group]
                            && first.contains(&self.feeds.active[token].candidate.game_id)
                    })
                })
                .or_else(|| {
                    ready.iter().position(|(token, group, _, _)| {
                        let job = &self.feeds.active[token];
                        let id = &job.candidate.game_id;
                        running[*group] < reserved[*group]
                            && (matches!(job.priority, Priority::Forced | Priority::Recheck)
                                || self.feeds.protected_background.as_ref() == Some(&job.key)
                                || order.uncovered(id) && !decoding_games.contains(id))
                    })
                })
                .or_else(|| {
                    ready
                        .iter()
                        .position(|(_, group, _, _)| running[*group] < reserved[*group])
                })
            else {
                break;
            };
            let (chosen_token, chosen_group, _, _) = ready[index];
            let chosen = &self.feeds.active[&chosen_token];
            let index = if recovering.is_some()
                || self.feeds.protected_background.as_ref() == Some(&chosen.key)
            {
                index
            } else {
                // Keep the game's turn. Prefer a player with motion among its equally urgent options.
                ready
                    .iter()
                    .position(|(token, group, _, _)| {
                        let other = &self.feeds.active[token];
                        *group == chosen_group
                            && other.candidate.game_id == chosen.candidate.game_id
                            && other.priority == chosen.priority
                            && other.queued_at == chosen.queued_at
                            && other.screen.is_some_and(|s| {
                                s.sample.status == crate::video_screen::ScreenStatus::Motion
                            })
                    })
                    .unwrap_or(index)
            };
            let (token, group, _, _) = ready.remove(index);
            let job = self
                .feeds
                .active
                .get_mut(&token)
                .expect("ready attempt exists");
            job.stage = feeds::ProbeStage::Decoding;
            job.active_phase = true;
            job.phase_at = at;
            job.deadline = at + feeds::PROBE_STAGE_MS;
            first.remove(&job.candidate.game_id);
            decoding_games.insert(job.candidate.game_id.clone());
            self.jobs.insert(token, Job::Probe);
            batch.launch.push(Effect::Verify {
                token,
                locator: json!(job.candidate.locator),
                target: json!(job.target.as_ref().expect("ready attempt owns a target")),
            });
            running[group] += 1;
            self.feeds.decode_admissions += 1;
            self.feeds.decode_recovery_admissions = if recovering.is_some() {
                self.feeds.decode_recovery_admissions + 1
            } else {
                0
            };
            self.revision += 1;
        }
    }

    fn can_prepare_independently(&self, candidate: &Candidate, order: &ProbeOrder) -> bool {
        self.config.preparation_concurrency.is_some()
            && order.uncovered(&candidate.game_id)
            && published_player(&candidate.locator)
            && !self
                .feeds
                .active
                .values()
                .chain(&self.feeds.queue)
                .any(|job| {
                    job.candidate.game_id == candidate.game_id
                        && published_player(&job.candidate.locator)
                })
    }

    pub(super) fn plan_probes(&mut self, at: i64, batch: &mut Batch) -> Result<(), String> {
        let before_queue: Vec<_> = self
            .feeds
            .queue
            .iter()
            .map(|job| (job.key.clone(), job.priority))
            .collect();
        let stale: Vec<_> = self
            .feeds
            .active
            .iter()
            .filter(|(token, job)| !self.probe_cancelling(token) && !self.current_probe(job, at))
            .map(|(token, _)| *token)
            .collect();
        for token in stale {
            self.cancel_probe(token, false, at, batch);
        }
        let mut groups = Vec::new();
        for game in self.games.iter().filter(|game| self.feed_game(game, at)) {
            let rows = self.candidates.get(&game.id).map_or(&[][..], Vec::as_slice);
            groups.push((game, self.ranking_inputs(rows, at, false)));
        }
        let mut queue = std::mem::take(&mut self.feeds.queue);
        queue.retain(|job| self.current_probe(job, at));
        self.feeds.queue = queue;
        let holds = self.pregame_holds(at);
        let active: BTreeSet<_> = self
            .feeds
            .active
            .values()
            .map(|job| job.key.as_str())
            .collect();
        let queued: BTreeSet<_> = self
            .feeds
            .queue
            .iter()
            .map(|job| job.key.as_str())
            .collect();
        let due = |key: &str| {
            if active.contains(key) || queued.contains(key) {
                return None;
            }
            self.feeds
                .classify_unclaimed(key, at, self.feeds.forced.contains(key))
                .filter(|(priority, _)| {
                    *priority != Priority::Retry || self.held(key, &holds).is_none()
                })
        };
        if before_queue.is_empty()
            && !groups
                .iter()
                .flat_map(|(_, rows)| rows)
                .any(|row| due(&row.key).is_some())
        {
            return Ok(());
        }
        let mut demand = self.requested_games(at);
        let recovery_probes = self.recovery_probes(at);
        let mut order = ProbeOrder::new(self, at);
        let mut grouped = Vec::new();
        for (game, mut rows) in groups {
            rows.retain(|row| self.current_route(row.candidate, &row.key, at));
            Self::sort_ranked(&mut rows);
            let uncovered = !rows.iter().any(|row| row.playable);
            if uncovered {
                rows.sort_by_cached_key(|row| needs_page_capture(&row.candidate.locator));
                if game.lifecycle == GameLifecycle::Live {
                    demand.insert(game.id.clone());
                }
            }
            let untried = rows.iter().any(|row| {
                !self.feeds.terminal.contains_key(&row.key)
                    && self
                        .feeds
                        .deferred
                        .get(&row.key)
                        .is_none_or(|entry| entry.incomplete_attempts == 0)
            });
            order.add(game, at, uncovered, untried);
            if rows.first().is_none_or(|first| {
                rows.iter()
                    .all(|row| row.candidate.source_ids == first.candidate.source_ids)
            }) {
                grouped.push((game, rows));
                continue;
            }
            let mut sources_by_key: BTreeMap<String, BTreeSet<&str>> = BTreeMap::new();
            let mut seen_sources = BTreeSet::new();
            let mut seen_keys = BTreeSet::new();
            for row in &rows {
                sources_by_key
                    .entry(row.key.clone())
                    .or_default()
                    .extend(row.candidate.source_ids.iter().map(String::as_str));
                if self.feeds.terminal.contains_key(&row.key)
                    || self.feeds.deferred.contains_key(&row.key)
                    || active.contains(row.key.as_str())
                {
                    seen_keys.insert(row.key.clone());
                }
            }
            for key in &seen_keys {
                seen_sources.extend(sources_by_key[key].iter().copied());
            }
            let mut first = Vec::new();
            let mut siblings = Vec::new();
            for row in rows {
                let sources = &sources_by_key[&row.key];
                if !seen_keys.contains(&row.key)
                    && sources.iter().any(|id| !seen_sources.contains(id))
                {
                    seen_sources.extend(sources.iter().copied());
                    seen_keys.insert(row.key.clone());
                    first.push(row);
                } else {
                    siblings.push(row);
                }
            }
            first.extend(siblings);
            grouped.push((game, first));
        }
        grouped.sort_by_cached_key(|(game, rows)| {
            (
                urgency(game, at),
                rows.iter().any(|row| row.playable),
                rows.iter()
                    .all(|row| needs_page_capture(&row.candidate.locator)),
                game.kickoff().unwrap_or(i64::MAX),
            )
        });
        let mut ordered = Vec::new();
        let maximum = grouped.iter().map(|row| row.1.len()).max().unwrap_or(0);
        for index in 0..maximum {
            for demanded in [true, false] {
                for (game, rows) in &grouped {
                    if demand.contains(&game.id) == demanded
                        && let Some(row) = rows.get(index)
                    {
                        ordered.push((*game, row));
                    }
                }
            }
        }
        let urgent = |game_id: &str, priority: Priority, key: &str| {
            recovery_probes.contains_key(key) || order.urgent(game_id, priority)
        };
        let allowed = |game_id: &str, priority: Priority, key: &str| {
            recovery_probes.contains_key(key) || order.allows(game_id, priority)
        };
        let mut ranks = BTreeMap::new();
        let mut additions = Vec::new();
        for (index, (game, row)) in ordered.into_iter().enumerate() {
            let key = row.key.as_str();
            let std::collections::btree_map::Entry::Vacant(rank) = ranks.entry(key) else {
                continue;
            };
            rank.insert(index);
            if let Some((priority, expected)) = due(key)
                && allowed(&game.id, priority, key)
            {
                additions.push((game, row.candidate, key, priority, expected));
            }
        }
        let held: Vec<_> = self
            .feeds
            .queue
            .iter()
            .enumerate()
            .filter(|(_, job)| {
                job.priority == Priority::Retry
                    && self.held(&job.key, &holds).is_some()
                    && !order.uncovered(&job.candidate.game_id)
            })
            .map(|(index, _)| index)
            .collect();
        for index in held.into_iter().rev() {
            let parked = self.feeds.queue.remove(index);
            if self.feeds.protected_background.as_ref() == Some(&parked.key) {
                self.feeds.protected_background = None;
            }
        }
        let pending_games: BTreeSet<_> = self
            .feeds
            .active
            .values()
            .chain(self.feeds.queue.iter())
            .filter(|job| allowed(&job.candidate.game_id, job.priority, &job.key))
            .map(|job| job.candidate.game_id.as_str())
            .chain(additions.iter().map(|(game, _, _, _, _)| game.id.as_str()))
            .collect();
        let demanded_games = pending_games
            .iter()
            .filter(|id| demand.contains(**id))
            .count()
            .max(1);
        let admission_limit = self
            .config
            .preparation_concurrency
            .unwrap_or(self.config.probe_concurrency);
        let demanded_limit = admission_limit.div_ceil(demanded_games).max(2);
        let background_limit = admission_limit.div_ceil(pending_games.len().max(1)).max(1);
        let urgent_games: BTreeSet<_> = self
            .feeds
            .active
            .values()
            .chain(self.feeds.queue.iter())
            .filter(|job| {
                allowed(&job.candidate.game_id, job.priority, &job.key)
                    && urgent(&job.candidate.game_id, job.priority, &job.key)
            })
            .map(|job| job.candidate.game_id.as_str())
            .chain(
                additions
                    .iter()
                    .filter(|(game, _, key, priority, _)| urgent(&game.id, *priority, key))
                    .map(|(game, _, _, _, _)| game.id.as_str()),
            )
            .collect();
        let urgent_limit = admission_limit.div_ceil(urgent_games.len().max(1)).max(2);
        additions.sort_by_key(|(_, _, key, priority, _)| {
            (
                *priority,
                if matches!(priority, Priority::Retry | Priority::Recheck) {
                    self.feeds.due_at(key)
                } else {
                    0
                },
            )
        });
        let mut reserved_retry = self.feeds.queue.iter().any(|job| {
            job.priority == Priority::Retry
                && allowed(&job.candidate.game_id, job.priority, &job.key)
        });
        for (game, candidate, key, priority, expected) in additions {
            let recovery = recovery_probes.contains_key(key);
            let fair_retry = recovery
                || priority == Priority::Retry
                    && self.feeds.unknown_admissions >= 3
                    && !reserved_retry;
            // Admit new alternatives alongside renewals. Failed routes still wait their turn.
            let admitted = self
                .feeds
                .active
                .values()
                .chain(self.feeds.queue.iter())
                .filter(|job| {
                    job.candidate.game_id == game.id
                        && (priority == Priority::Retry || job.priority != Priority::Recheck)
                        && allowed(&job.candidate.game_id, job.priority, &job.key)
                })
                .count();
            if priority != Priority::Recheck
                && admitted
                    >= if game.lifecycle == GameLifecycle::Live || recovery {
                        urgent_limit
                    } else if demand.contains(&game.id) {
                        demanded_limit
                    } else {
                        background_limit
                    }
            {
                let replacement = self.feeds.queue.iter().rposition(|job| {
                    job.candidate.game_id == game.id
                        && (fair_retry && job.priority == Priority::Unknown
                            || priority == Priority::Unknown
                                && job.priority == Priority::Retry
                                && self.feeds.unknown_admissions < 3
                                && order.uncovered(&game.id)
                                && !recovery_probes.contains_key(&job.key)
                                && self.feeds.protected_background.as_ref() != Some(&job.key)
                            || priority == Priority::Forced
                                && matches!(job.priority, Priority::Unknown | Priority::Retry))
                });
                if let Some(index) = replacement {
                    self.feeds.queue.remove(index);
                } else if !(recovery
                    || priority == Priority::Unknown
                        && self.can_prepare_independently(candidate, &order)
                    || urgent(&game.id, priority, key) && priority == Priority::Forced)
                {
                    continue;
                }
            }
            if self.feeds.queue.len() >= feeds::QUEUE_LIMIT
                && let Some(index) = self
                    .feeds
                    .queue
                    .iter()
                    .rposition(|job| !allowed(&job.candidate.game_id, job.priority, &job.key))
            {
                self.feeds.queue.remove(index);
            }
            if self.feeds.queue.len() >= feeds::QUEUE_LIMIT
                && admitted == 0
                && order.uncovered(&game.id)
                && let Some(index) = self.feeds.queue.iter().rposition(|job| {
                    matches!(job.priority, Priority::Unknown | Priority::Retry)
                        && !order.uncovered(&job.candidate.game_id)
                        && !demand.contains(&job.candidate.game_id)
                        && !recovery_probes.contains_key(&job.key)
                        && self.feeds.protected_background.as_ref() != Some(&job.key)
                })
            {
                self.feeds.queue.remove(index);
            }
            if self.feeds.queue.len() >= feeds::QUEUE_LIMIT
                && (urgent(&game.id, priority, key) || priority == Priority::Forced)
                && let Some(index) = self
                    .feeds
                    .queue
                    .iter()
                    .rposition(|job| {
                        !urgent(&job.candidate.game_id, job.priority, &job.key)
                            && job.priority != Priority::Forced
                    })
                    .or_else(|| {
                        if urgent(&game.id, priority, key) {
                            self.feeds.queue.iter().rposition(|job| {
                                !urgent(&job.candidate.game_id, job.priority, &job.key)
                            })
                        } else {
                            None
                        }
                    })
                    .or_else(|| {
                        if !urgent(&game.id, priority, key) {
                            return None;
                        }
                        self.feeds
                            .queue
                            .iter()
                            .rposition(|job| job.priority > priority)
                    })
            {
                let evicted = self.feeds.queue.remove(index);
                if evicted.priority == Priority::Forced {
                    self.feeds.forced.insert(evicted.key);
                }
            }
            if self.feeds.queue.len() >= feeds::QUEUE_LIMIT {
                let replace = if fair_retry {
                    Priority::Unknown
                } else if priority == Priority::Unknown
                    && self.feeds.urgent_admissions >= 3
                    && !self
                        .feeds
                        .queue
                        .iter()
                        .any(|job| job.priority == Priority::Unknown)
                {
                    Priority::Recheck
                } else {
                    continue;
                };
                let Some(index) = self.feeds.queue.iter().rposition(|job| {
                    job.priority == replace && !recovery_probes.contains_key(&job.key)
                }) else {
                    continue;
                };
                self.feeds.queue.remove(index);
            }
            let owner = self
                .feeds
                .terminal
                .get(key)
                .filter(|terminal| matches!(terminal.outcome, TerminalOutcome::Playable { .. }))
                .map(|terminal| terminal.owner.clone())
                .unwrap_or_else(|| self.owner(game));
            if self.feeds.enqueue(
                candidate.clone(),
                key.to_owned(),
                owner,
                priority,
                expected,
                at,
            ) {
                self.feeds.forced.remove(key);
                if priority == Priority::Retry {
                    reserved_retry = true;
                }
            }
        }
        let mut queue = std::mem::take(&mut self.feeds.queue);
        queue.sort_by_cached_key(|job| {
            (
                job.priority,
                if matches!(job.priority, Priority::Retry | Priority::Recheck) {
                    self.feeds.due_at(&job.key)
                } else {
                    0
                },
                self.games
                    .iter()
                    .find(|game| game.id == job.candidate.game_id)
                    .map_or(2, |game| urgency(game, at)),
                needs_page_capture(&job.candidate.locator),
                ranks.get(job.key.as_str()).copied().unwrap_or(usize::MAX),
            )
        });
        if before_queue
            .iter()
            .map(|(key, priority)| (key, *priority))
            .ne(queue.iter().map(|job| (&job.key, job.priority)))
        {
            self.revision += 1;
        }
        self.feeds.queue = queue;
        Ok(())
    }

    fn start_probe(
        &mut self,
        mut job: feeds::ProbeJob,
        at: i64,
        batch: &mut Batch,
    ) -> Result<(), String> {
        if job.priority != Priority::Recheck {
            self.feeds.terminal.remove(&job.key);
        }
        job.started_at = Some(at);
        job.phase_at = at;
        job.active_phase = true;
        job.deadline = at + feeds::PROBE_STAGE_MS;
        let token = self.token(job.revision);
        self.feeds.active.insert(token, job);
        self.revision += 1;
        if self.config.fixture_operations.contains("id") {
            self.jobs.insert(token, Job::ProbeId);
            batch.launch.push(Effect::Id { token });
        } else {
            self.launch_probe(token, uuid::Uuid::new_v4().to_string(), at, batch)?;
        }
        Ok(())
    }

    // Resolve one published player per uncovered game without waiting for browser work.
    fn prepare_game_players(
        &mut self,
        at: i64,
        order: &ProbeOrder,
        batch: &mut Batch,
    ) -> Result<BTreeSet<String>, String> {
        if self.config.preparation_concurrency.is_none() {
            return Ok(BTreeSet::new());
        }
        let mut resolving: BTreeSet<_> = self
            .feeds
            .active
            .values()
            .filter(|job| job.game_lookup)
            .map(|job| job.candidate.game_id.clone())
            .collect();
        let mut start = Vec::new();
        for (index, job) in self.feeds.queue.iter().enumerate() {
            let id = &job.candidate.game_id;
            if !published_player(&job.candidate.locator) || resolving.contains(id) {
                continue;
            }
            if order.uncovered(id) && order.allows(id, job.priority) && self.current_probe(job, at)
            {
                resolving.insert(id.clone());
                start.push(index);
            }
        }
        for (removed, index) in start.into_iter().enumerate() {
            let mut job = self.feeds.queue.remove(index - removed);
            job.game_lookup = true;
            self.start_probe(job, at, batch)?;
        }
        Ok(resolving)
    }

    pub(super) fn pump_probes(&mut self, at: i64, batch: &mut Batch) -> Result<(), String> {
        self.retry_probe_releases(at, batch);
        let verify_limit = self.verification_limit();
        let limit = self.config.preparation_concurrency.unwrap_or(verify_limit);
        if self.feeds.queue.is_empty()
            && self.feeds.active.len() <= limit.min(verify_limit)
            && !self
                .feeds
                .active
                .keys()
                .any(|token| matches!(self.jobs.get(token), Some(Job::ReadyProbe)))
        {
            return Ok(());
        }
        let recovery = self.recovery_probes(at);
        let mut order = ProbeOrder::new(self, at);
        let mut demand = self.requested_games(at);
        let mut missing = BTreeSet::new();
        let mut needing_feeds = BTreeSet::new();
        let target = verification_policy().working_feeds_per_game;
        for game in self.games.iter().filter(|game| self.feed_game(game, at)) {
            let mut working = BTreeSet::new();
            let mut untried = false;
            let has_proof = self.has_playable_check(game, at);
            for candidate in self.candidates.get(&game.id).into_iter().flatten() {
                let need_day = !untried && order.uncovered_frontier > order.today;
                if !need_day && (!has_proof || working.len() >= target) {
                    break;
                }
                let key = self.key(candidate);
                if need_day
                    && !self.feeds.terminal.contains_key(&key)
                    && self
                        .feeds
                        .deferred
                        .get(&key)
                        .is_none_or(|row| row.incomplete_attempts == 0)
                    && self.current_route(candidate, &key, at)
                {
                    untried = true;
                } else if has_proof
                    && working.len() < target
                    && self.feeds.playable(&key, at)
                    && self.current_route(candidate, &key, at)
                {
                    working.insert(key);
                }
            }
            if working.is_empty() {
                missing.insert(game.id.clone());
                if game.lifecycle == GameLifecycle::Live {
                    demand.insert(game.id.clone());
                }
            }
            if working.len() < target {
                needing_feeds.insert(game.id.clone());
            }
            order.add(game, at, working.is_empty(), untried);
        }
        self.pump_ready_probes(at, &order, &recovery, batch);
        let resolving = self.prepare_game_players(at, &order, batch)?;
        let urgent = |job: &feeds::ProbeJob| {
            recovery.contains_key(&job.key) || order.urgent(&job.candidate.game_id, job.priority)
        };
        let allowed = |job: &feeds::ProbeJob| {
            recovery.contains_key(&job.key)
                || !(published_player(&job.candidate.locator)
                    && resolving.contains(&job.candidate.game_id))
                    && order.allows(&job.candidate.game_id, job.priority)
        };
        let mut active = [0usize; 2];
        let mut pending = [0usize; 2];
        for (_, job) in self
            .feeds
            .active
            .iter()
            .filter(|(token, job)| !job.game_lookup && !self.probe_cancelling(token))
        {
            active[usize::from(!urgent(job))] += 1;
        }
        for job in self.feeds.queue.iter().filter(|job| allowed(job)) {
            pending[usize::from(!urgent(job))] += 1;
        }
        let available = [active[0] + pending[0], active[1] + pending[1]];
        let reserved = self.check_capacity(
            &order,
            limit,
            active,
            available,
            self.feeds.admissions,
            self.feeds
                .active
                .iter()
                .filter(|(token, job)| !job.game_lookup && !self.probe_cancelling(token))
                .map(|(_, job)| job)
                .chain(self.feeds.queue.iter().filter(|job| allowed(job)))
                .map(|job| (job, urgent(job))),
        );
        let mut displaced = Vec::new();
        for group in 0..2 {
            let mut borrowers: Vec<_> = self
                .feeds
                .active
                .iter()
                .filter(|(token, job)| {
                    !job.game_lookup
                        && !self.probe_cancelling(token)
                        && usize::from(!urgent(job)) == group
                })
                .map(|(token, job)| (*token, job.queued_at, job.started_at))
                .collect();
            borrowers
                .sort_by_key(|(token, queued_at, started_at)| (*queued_at, *started_at, *token));
            displaced.extend(
                borrowers
                    .into_iter()
                    .rev()
                    .take(active[group].saturating_sub(reserved[group]))
                    .map(|(token, _, _)| token),
            );
        }
        let (mut first, surplus) = self.first_checks(
            at,
            &order,
            false,
            self.feeds
                .queue
                .iter()
                .filter(|job| allowed(job) && urgent(job) && !recovery.contains_key(&job.key))
                .map(|job| job.candidate.game_id.clone()),
            reserved[0].saturating_sub(active[0]),
            &recovery,
        );
        if displaced.is_empty() {
            displaced.extend(surplus);
        }
        for token in &displaced {
            let group = usize::from(!urgent(&self.feeds.active[token]));
            active[group] -= 1;
        }
        for token in displaced {
            self.cancel_probe(token, true, at, batch);
        }
        let limit = limit.saturating_add(resolving.len());
        if self.feeds.active.len() >= limit || self.feeds.queue.is_empty() {
            return Ok(());
        }
        for job in self.feeds.active.values() {
            missing.remove(&job.candidate.game_id);
        }
        while self.feeds.active.len() < limit {
            let preferred = if first.is_empty() { &missing } else { &first };
            let needing = if first.is_empty() {
                &needing_feeds
            } else {
                &first
            };
            let Some(job) = self
                .feeds
                .next(&demand, needing, preferred, &recovery, |job| {
                    let group = usize::from(!urgent(job));
                    active[group] < reserved[group] && allowed(job)
                })
            else {
                break;
            };
            if !self.current_probe(&job, at) {
                continue;
            }
            first.remove(&job.candidate.game_id);
            missing.remove(&job.candidate.game_id);
            active[usize::from(!urgent(&job))] += 1;
            self.start_probe(job, at, batch)?;
        }
        Ok(())
    }

    pub(super) fn probe_cancelling(&self, token: &Token) -> bool {
        matches!(
            self.jobs.get(token),
            Some(Job::CancelledProbe { .. } | Job::ReleaseProbe { .. })
        )
    }

    pub(super) fn cancel_probe(&mut self, token: Token, requeue: bool, at: i64, batch: &mut Batch) {
        if let Some(Job::ReleaseProbe { outcome, .. }) = self.jobs.get_mut(&token) {
            match outcome {
                ProbeRelease::Cancelled { requeue: pending } => *pending &= requeue,
                _ => *outcome = ProbeRelease::Cancelled { requeue },
            }
            return;
        }
        if let Some(Job::CancelledProbe { requeue: pending }) = self.jobs.get_mut(&token) {
            *pending &= requeue;
            return;
        }
        let Some(job) = self.feeds.active.get(&token) else {
            return;
        };
        let key = job.key.clone();
        let prepared = self.config.preparation_concurrency.is_some()
            && matches!(
                job.stage,
                feeds::ProbeStage::Ready | feeds::ProbeStage::Decoding
            );
        if requeue {
            *self.feeds.health_revision.entry(key).or_default() += 1;
        } else {
            self.feeds.invalidate(&key);
        }
        let ready = matches!(self.jobs.get(&token), Some(Job::ReadyProbe));
        self.jobs.insert(token, Job::CancelledProbe { requeue });
        let mut unlaunched = false;
        batch.launch.retain(|effect| {
            let matched = matches!(effect,
            Effect::Verify { token: launched, .. } | Effect::PrepareVerification { token: launched, .. } | Effect::Id { token: launched }
                if *launched == token);
            unlaunched |= matched;
            !matched
        });
        if unlaunched && !prepared {
            self.jobs.remove(&token);
            self.finish_cancelled_probe(token, requeue, at);
        } else if ready || unlaunched && prepared {
            self.release_probe(token, ProbeRelease::Cancelled { requeue }, batch);
        } else {
            batch.cancel.push(token);
        }
        self.revision += 1;
    }

    pub(super) fn finish_cancelled_probe(&mut self, token: Token, requeue: bool, at: i64) {
        let Some(mut job) = self.feeds.active.remove(&token) else {
            return;
        };
        self.revision += 1;
        self.pending_probe_pump = true;
        if !requeue || self.feeds.revision(&job.key) != job.revision + 1 {
            return;
        }
        job.revision = self.feeds.revision(&job.key);
        if !self.current_probe(&job, at) {
            return;
        }
        job.started_at = None;
        job.target = None;
        job.active_phase = false;
        job.screen = None;
        job.stage = feeds::ProbeStage::Queued;
        job.game_lookup = false;
        job.phase_at = at;
        if self.feeds.protected_background.is_none() {
            self.feeds.protected_background = Some(job.key.clone());
            self.feeds.protected_after_admission = self.feeds.admissions + 1;
        }
        if self.feeds.queue.len() == feeds::QUEUE_LIMIT {
            let index = self
                .feeds
                .queue
                .iter()
                .rposition(|queued| queued.priority != Priority::Forced)
                .unwrap_or(self.feeds.queue.len() - 1);
            let evicted = self.feeds.queue.remove(index);
            if evicted.priority == Priority::Forced {
                self.feeds.forced.insert(evicted.key);
            }
        }
        self.feeds.queue.push(job);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const AT: i64 = 1_791_741_600_000;

    fn pipeline(count: usize) -> Pipeline {
        let mut pipeline = Pipeline::open(":memory:", &json!({"sources":[{"id":"source","url":"https://example.com","family":"fixture"}],"schedules":[{"id":"nfl","league":"nfl","path":"","group":null}],"now":AT,"probeConcurrency":1}).to_string()).unwrap();
        let game: Game = serde_json::from_value(json!({"id":"game","league":"nfl","name":"Away at Home","date":iso(AT),"home":{"name":"Home","short":"Home","abbreviation":"H","color":"000000","score":null},"away":{"name":"Away","short":"Away","abbreviation":"A","color":"ffffff","score":null},"redzone":false,"status":"in","lifecycle":"live","detail":"Live","partitions":["nfl"]})).unwrap();
        pipeline
            .store
            .save_partition(
                "nfl",
                &Partition {
                    games: vec![game],
                    at: AT,
                    week: None,
                },
                AT,
            )
            .unwrap();
        pipeline.rebuild(AT).unwrap();
        pipeline.candidates.insert(
            "game".into(),
            (1..=count)
                .map(|index| Candidate {
                    id: format!("candidate-{index}"),
                    game_id: "game".into(),
                    label: format!("Server {index}"),
                    source_ids: vec!["source".into()],
                    observed_at: AT,
                    locator: CandidateLocator::Streameast {
                        channel_id: index.to_string(),
                    },
                })
                .collect(),
        );
        pipeline
    }

    #[test]
    fn refreshing_coverage_skips_games_with_no_verified_route() {
        let mut pipeline = pipeline(128);
        let mut other = pipeline.candidates["game"][0].clone();
        other.game_id = "game-2".to_owned();
        let key = pipeline.key(&other);
        pipeline.feeds.terminal.insert(
            key,
            Terminal {
                owner: pipeline.owner(&pipeline.games[0]),
                outcome: TerminalOutcome::Playable {
                    checked_at: AT,
                    proof: AdvancingVideo {
                        kind: ProofKind::AdvancingVideo,
                        version: 1,
                        startup_ms: 3000,
                        observed_ms: 2100,
                        media_advance_ms: 2100,
                        presented_frames: 50,
                    },
                    timings: None,
                },
            },
        );
        pipeline.key_reads.set(0);
        assert!(pipeline.uncovered_feed_games(AT).contains("game"));
        assert_eq!(pipeline.key_reads.get(), 0);
        let key = pipeline.key(&pipeline.candidates["game"][0]);
        let proof = pipeline.feeds.terminal.values().next().unwrap().clone();
        pipeline.feeds.terminal.insert(key, proof);
        assert!(!pipeline.uncovered_feed_games(AT).contains("game"));
        assert!(
            pipeline
                .uncovered_from(
                    pipeline.games.iter(),
                    AT + verification_policy().working_recheck_ms
                )
                .contains("game")
        );
    }

    #[test]
    fn missing_coverage_shortens_listing_and_detail_refreshes_only_for_its_league() {
        let mut pipeline = pipeline(0);
        let game = &mut pipeline.games[0];
        game.status = GameStatus::Pre;
        game.lifecycle = GameLifecycle::Scheduled;
        let polling = DetailPolling {
            signature: String::new(),
            unchanged_checks: 3,
        };
        for (minutes, delay) in [(1200, 15), (360, 15), (180, 10), (90, 1)] {
            game.date = Some(iso(AT + minutes * 60_000));
            let games = std::slice::from_ref(&*game);
            let schedule =
                domain::DiscoverySchedule::new(games, AT, &BTreeSet::from([game.id.clone()]));
            let due = AT + delay * 60_000;
            assert_eq!(schedule.deadline(AT, [], &[League::Nfl]), due);
            assert_eq!(
                schedule.deadline(AT, [], &[League::Nba]),
                AT + domain::IDLE_DISCOVERY_MS
            );
            for published in [false, true] {
                assert_eq!(
                    domain::detail_deadline(AT, &polling, Some(game), AT, published, true),
                    due
                );
            }
            let covered = domain::DiscoverySchedule::new(games, AT, &BTreeSet::new());
            assert!(covered.deadline(AT, [], &[League::Nfl]) >= AT + domain::ACTIVE_DISCOVERY_MS);
            assert_eq!(
                domain::detail_deadline(AT, &polling, Some(game), AT, true, false),
                AT + domain::ACTIVE_DISCOVERY_MS
            );
        }
    }

    #[test]
    fn a_nearby_kickoff_wakes_even_a_league_with_an_uncovered_live_game() {
        let mut pipeline = pipeline(0);
        let mut later = pipeline.games[0].clone();
        later.id = "later".into();
        later.lifecycle = GameLifecycle::Scheduled;
        later.date = Some(iso(AT + domain::KICKOFF_WAKE_MS + 5_000));
        pipeline.games.push(later);
        let schedule = domain::DiscoverySchedule::new(
            &pipeline.games,
            AT,
            &BTreeSet::from(["game".to_owned()]),
        );
        assert_eq!(schedule.deadline(AT, [], &[League::Nfl]), AT + 5_000);
    }

    #[test]
    fn league_refresh_work_depends_on_the_schedule_instead_of_the_number_of_sources() {
        let mut pipeline = pipeline(128);
        for index in 0..64 {
            let mut source = pipeline.config.sources[0].clone();
            source.id = format!("listing-{index}");
            source.leagues = vec![League::Nfl];
            pipeline.store.save_listing_attempt(&source.id,
                &json!({"at":AT,"outcome":"parsed","count":1,"parserVersion":3,"nextEligibleAt":AT+60_000}),
                &[], &[]).unwrap();
            pipeline.config.sources.push(source);
        }
        pipeline.key_reads.set(0);
        domain::FEED_ELIGIBILITY_READS.set(0);
        let due = pipeline.reserve_listing_hosts(AT, false).unwrap();
        assert_eq!(due, vec![0]);
        assert_eq!(
            pipeline
                .reserve_listing_hosts(AT + 60_000, false)
                .unwrap()
                .len(),
            65
        );
        assert_eq!(pipeline.key_reads.get(), 0);
        assert_eq!(
            domain::FEED_ELIGIBILITY_READS.get(),
            2,
            "one eligibility pass per reservation"
        );
        assert_eq!(
            pipeline.reserve_listing_hosts(AT + 90_001, false).unwrap(),
            vec![0],
            "a stale schedule cannot trigger urgent refreshes"
        );
    }

    #[test]
    fn mixed_startup_times_rank_the_same_after_a_listing_reorders() {
        let mut pipeline = pipeline(5);
        let mut rows = pipeline.candidates["game"].clone();
        for (index, elapsed) in [(0, 900), (2, 100), (4, 100)] {
            let key = pipeline.key(&rows[index]);
            pipeline.feeds.decoded.insert(key, (AT, elapsed));
        }
        let order = |rows: &[Candidate], at| {
            pipeline
                .ranked(rows, at, true)
                .iter()
                .map(|row| row.candidate.id.clone())
                .collect::<Vec<_>>()
        };
        let expected = [3, 2, 5, 4, 1].map(|i| format!("candidate-{i}"));
        for _ in 0..rows.len() {
            assert_eq!(order(&rows, AT), expected);
            rows.rotate_left(1);
        }
        rows.reverse();
        assert_eq!(
            order(&rows, AT + DECODE_RANK_MS),
            [1, 2, 3, 4, 5].map(|i| format!("candidate-{i}"))
        );
    }

    #[test]
    fn planning_and_room_ranking_read_each_route_once_per_pass() {
        let mut pipeline = pipeline(128);
        pipeline.key_reads.set(0);
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        let planning = pipeline.key_reads.replace(0);
        let room = pipeline.inventory(AT, true).unwrap();
        let ranking = pipeline.key_reads.replace(0);
        assert_eq!(
            room.data["games"][0]["candidates"]
                .as_array()
                .unwrap()
                .len(),
            128
        );
        let board = pipeline.board(AT).unwrap();
        assert!(board["games"][0]["sourceUrl"].is_null());
        assert_eq!(
            (planning, ranking, pipeline.key_reads.get()),
            (128, 128, 128)
        );
    }

    #[test]
    fn restoring_checks_indexes_each_route_once_and_keeps_the_first_published_alias() {
        let mut pipeline = pipeline(128);
        let mut alias = pipeline.candidates["game"][0].clone();
        alias.id = "also-listed".into();
        pipeline.candidates.get_mut("game").unwrap().push(alias);
        let game = &pipeline.games[0];
        pipeline.restored_checks = pipeline.candidates["game"]
            .iter()
            .take(128)
            .map(|candidate| FeedCheck {
                version: 1,
                game_id: game.id.clone(),
                game_date: game.date.clone(),
                identity_hash: pipeline.hash(candidate),
                owner: pipeline.owner(game),
                outcome: FeedCheckOutcome::Incomplete {
                    checked_at: AT - 100,
                    retry_at: AT + 30000,
                    incomplete_attempts: 1,
                    reason: Some(MediaDeferralReason::Deadline),
                    phase: None,
                    timings: None,
                },
            })
            .collect();
        let mut unmatched = pipeline.restored_checks[0].clone();
        unmatched.identity_hash = "different-route".into();
        pipeline.restored_checks.push(unmatched.clone());
        let first = pipeline.key(&pipeline.candidates["game"][0]);
        pipeline.key_reads.set(0);
        pipeline
            .restore(AT, &ReassignmentContext(Vec::new()))
            .unwrap();
        assert_eq!(pipeline.feeds.deferred.len(), 128);
        assert_eq!(pipeline.feeds.deferred[&first].candidate.id, "candidate-1");
        assert_eq!(pipeline.restored_checks, [unmatched]);
        assert_eq!(pipeline.key_reads.get(), 129);
    }

    #[test]
    fn retaining_playable_choices_groups_aliases_in_linear_work() {
        let mut pipeline = pipeline(64);
        let mut alias = pipeline.candidates["game"][0].clone();
        alias.id = "second-name".into();
        pipeline.candidates.get_mut("game").unwrap().push(alias);
        for candidate in &pipeline.candidates["game"] {
            pipeline.feeds.terminal.insert(
                pipeline.key(candidate),
                Terminal {
                    owner: pipeline.owner(&pipeline.games[0]),
                    outcome: TerminalOutcome::Playable {
                        checked_at: AT,
                        proof: AdvancingVideo {
                            kind: ProofKind::AdvancingVideo,
                            version: 1,
                            startup_ms: 3000,
                            observed_ms: 2100,
                            media_advance_ms: 2100,
                            presented_frames: 50,
                        },
                        timings: None,
                    },
                },
            );
        }
        pipeline.key_reads.set(0);
        pipeline.project_candidates(AT).unwrap();
        let rows = pipeline.store.working_feeds().unwrap();
        assert_eq!(rows.len(), 65);
        let hashes: BTreeSet<_> = rows.iter().map(|feed| &feed.identity_hash).collect();
        assert_eq!(hashes.len(), 64);
        let reads = pipeline.key_reads.get();
        assert!(
            reads < 4 * rows.len(),
            "{reads} lookups for {} candidates",
            rows.len()
        );
    }

    #[test]
    fn a_future_game_only_holds_an_incomplete_check() {
        let mut pipeline = pipeline(1);
        pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
        pipeline.games[0].date = Some(iso(AT + 3_600_000));
        assert!(pipeline.pregame_holds(AT).is_empty());
        let candidate = pipeline.candidates["game"][0].clone();
        let key = pipeline.key(&candidate);
        pipeline.feeds.deferred.insert(
            key.clone(),
            feeds::Deferred {
                candidate,
                owner: pipeline.owner(&pipeline.games[0]),
                since: AT,
                until: AT + 30_000,
                incomplete_attempts: 1,
                reason: Some(MediaDeferralReason::Unverified),
                phase: None,
                timings: None,
            },
        );
        assert_eq!(
            pipeline.held(&key, &pipeline.pregame_holds(AT)),
            Some(AT + 2 * 60_000)
        );
        pipeline.feeds.deferred.get_mut(&key).unwrap().reason = Some(MediaDeferralReason::Capacity);
        assert!(pipeline.pregame_holds(AT).is_empty());
    }

    #[test]
    fn inventory_expires_at_decode_and_capacity_boundaries_without_a_revision() {
        let mut pipeline = pipeline(2);
        let rows = pipeline.candidates["game"].clone();
        let first = pipeline.key(&rows[0]);
        let second = pipeline.key(&rows[1]);
        pipeline
            .feeds
            .decoded
            .insert(first.clone(), (AT - 599_999, 900));
        pipeline.feeds.decoded.insert(second, (AT, 100));
        pipeline.feeds.deferred.insert(
            first,
            feeds::Deferred {
                candidate: rows[0].clone(),
                owner: pipeline.owner(&pipeline.games[0]),
                since: AT,
                until: AT + 2_000,
                incomplete_attempts: 0,
                reason: Some(MediaDeferralReason::Capacity),
                phase: None,
                timings: None,
            },
        );
        for (offset, leading, status) in [
            (0, "candidate-2", "checking"),
            (1, "candidate-1", "checking"),
            (2_000, "candidate-1", "unknown"),
        ] {
            let snapshot = pipeline.inventory(AT + offset, true).unwrap();
            let candidates = snapshot.data["games"][0]["candidates"].as_array().unwrap();
            assert_eq!(candidates[0]["id"], leading);
            let row = candidates
                .iter()
                .find(|row| row["id"] == "candidate-1")
                .unwrap();
            assert_eq!(row["availability"]["kind"], status);
        }
    }

    #[test]
    fn source_games_only_rank_current_players_from_the_requested_source() {
        let mut pipeline = pipeline(64);
        let mut second = pipeline.config.sources[0].clone();
        second.id = "second".into();
        pipeline.config.sources.push(second);
        pipeline.games[0].event_ref = Some(
            serde_json::from_value(json!({"provider":"espn","league":"nfl","id":"123"})).unwrap(),
        );
        let players = pipeline.candidates.get_mut("game").unwrap();
        players[0].source_ids.push("second".into());
        players[1].source_ids = vec!["second".into()];
        players[2].source_ids = vec!["second".into()];
        players[2].observed_at = AT - sources::ACTIVE_DISCOVERY_MS - 1;
        let read = |pipeline: &mut Pipeline, id: &str, at| {
            let command: Command =
                serde_json::from_value(json!({"kind":"source-games","sourceId":id})).unwrap();
            let mut batch = Batch::default();
            pipeline.command(1, command, at, &mut batch).unwrap();
            assert!(batch.launch.is_empty());
            serde_json::to_value(&batch.replies[0].value).unwrap()
        };
        pipeline.key_reads.set(0);
        let result = read(&mut pipeline, "second", AT);
        assert_eq!(
            result,
            json!({"kind":"source-games","snapshot":{
                "sourceId":"second","games":[{
                    "gameId":"game","name":"Away at Home",
                    "eventRef":{"provider":"espn","league":"nfl","id":"123"},
                    "feeds":[
                        {"candidateId":"candidate-1","label":"Server 1","availability":{"kind":"unknown"}},
                        {"candidateId":"candidate-2","label":"Server 2","availability":{"kind":"unknown"}}
                    ]
                }]
            }})
        );
        assert_eq!(pipeline.key_reads.get(), 3);
        assert_eq!(read(&mut pipeline, "missing", AT)["status"], 404);
        assert_eq!(
            read(&mut pipeline, "second", AT + 90_001)["snapshot"]["games"],
            json!([])
        );
    }

    #[test]
    fn room_replies_share_full_inventory_without_exposing_full_fields() {
        let mut pipeline = pipeline(64);
        let full = pipeline.inventory(AT, false).unwrap();
        let room = pipeline.inventory(AT + 1, true).unwrap();
        let reply = |snapshot, room| {
            serde_json::to_value(CompletedReply::Sources { snapshot, room }).unwrap()
        };
        let sources = reply(Arc::clone(&full), false);
        let projected = reply(Arc::clone(&room), true);
        assert_eq!(sources["kind"], "sources");
        assert_eq!(projected["kind"], "room-sources");
        assert_eq!(
            projected["snapshot"],
            views::room_sources(&sources["snapshot"])
        );
        assert!(sources["snapshot"].get("sources").is_some());
        assert!(projected["snapshot"].get("sources").is_none());
        assert!(
            Arc::ptr_eq(&full, &room),
            "copied the full inventory for a room read"
        );
        assert!(Arc::ptr_eq(
            &room,
            &pipeline.inventory(AT + 2, true).unwrap()
        ));
        assert!(Arc::ptr_eq(
            &full,
            &pipeline.inventory(AT + 3, false).unwrap()
        ));
    }

    #[test]
    fn room_and_inventory_reuse_the_owners_schedule() {
        let mut pipeline = pipeline(8);
        matching::alias_preparations(true);
        let room = pipeline.inventory(AT, true).unwrap();
        let full = pipeline.inventory(AT, false).unwrap();
        assert_eq!(room.data, views::room_sources(&full.data));
        assert_eq!(
            room.data["games"][0]["candidates"]
                .as_array()
                .unwrap()
                .len(),
            8
        );
        assert_eq!(matching::alias_preparations(false), 0);
    }

    fn saturated_refresh() -> Pipeline {
        let mut pipeline = pipeline(8);
        pipeline.config.preparation_concurrency = Some(2);
        for id in 1..=6 {
            pipeline.config.sources.push(
                serde_json::from_value(json!({
                    "id":format!("listing-{id}"),"family":format!("family-{id}"),
                    "url":format!("https://listing-{id}.example/games")
                }))
                .unwrap(),
            );
        }
        pipeline.discovery_enabled = true;
        let mut batch = Batch::default();
        pipeline.plan_sources(AT, false, &mut batch).unwrap();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        assert_eq!(pipeline.feeds.active.len(), 2);
        pipeline
    }

    fn empty_listing(pipeline: &mut Pipeline, at: i64) -> Batch {
        let token = *pipeline.sources.listings.keys().next().unwrap();
        pipeline
            .step(
                Input::Complete {
                    token,
                    result: json!([{"observations":[],"outcome":"empty","at":at}]),
                },
                at,
            )
            .unwrap()
    }

    #[test]
    fn saturated_listing_bursts_keep_fetching_and_wake_even_if_a_sibling_stalls() {
        let mut pipeline = saturated_refresh();
        let mut first_wake = None;
        for at in [AT, AT + 3, AT + 7] {
            let batch = empty_listing(&mut pipeline, at);
            assert!(
                batch
                    .launch
                    .iter()
                    .any(|effect| matches!(effect, Effect::Listing { .. }))
            );
            assert!(
                !batch
                    .launch
                    .iter()
                    .any(|effect| matches!(effect, Effect::FlushProbes { .. })),
                "a full verifier does not need a new queue for every response in a burst"
            );
            let deadline = batch.wake.unwrap().at;
            assert!(deadline > at && deadline <= AT + 25);
            assert_eq!(*first_wake.get_or_insert(deadline), deadline);
        }
        assert_eq!(pipeline.store.typed_source_attempts().unwrap().len(), 3);
        let due = pipeline.step(Input::Wake, first_wake.unwrap()).unwrap();
        assert!(
            due.launch
                .iter()
                .any(|effect| matches!(effect, Effect::FlushProbes { .. }))
        );
        assert_eq!(pipeline.sources.listings.len(), 4);
    }

    fn full_queues() -> Pipeline {
        let mut pipeline = saturated_refresh();
        pipeline.sources.detail_plan_urgent.insert("game".into());
        for index in 0..8 {
            let observation: Observation = serde_json::from_value(json!({
                "id":format!("detail-{index}"), "sourceId":"source", "url":"https://example.com",
                "title":"Away at Home","league":"nfl","teams":["Away","Home"],"kickoff":AT,
                "observedAt":AT,"rawTime":"","parserVersion":3
            }))
            .unwrap();
            let game_id = if index < 6 { "game" } else { "later" }.to_owned();
            let token = pipeline.token(0);
            pipeline
                .sources
                .details
                .insert(token, (observation.clone(), game_id.clone()));
            pipeline.jobs.insert(
                token,
                Job::Detail {
                    observation,
                    game_id,
                },
            );
        }
        pipeline
    }

    #[test]
    fn unchanged_listing_renewals_wait_but_active_corrections_still_wake_the_queue() {
        for (corrected, changed_detail, parser) in [
            (false, true, 3),
            (true, false, 3),
            (false, false, 3),
            (false, false, 2),
        ] {
            let mut pipeline = full_queues();
            let token = *pipeline
                .sources
                .listings
                .iter()
                .find(|(_, source)| source.id == "source")
                .unwrap()
                .0;
            let mut row = pipeline.sources.details.values().next().unwrap().0.clone();
            pipeline
                .store
                .save_listing_attempt(
                    "source",
                    &json!({"at":AT,"outcome":"parsed","parserVersion":parser,"count":1,"nextEligibleAt":AT+1}),
                    &[json!({"observation":row,"result":{"kind":"matched","gameId":"game"}})],
                    &[],
                )
                .unwrap();
            if corrected {
                row.kickoff = Some(AT + 60_000);
            }
            row.observed_at = AT + 20;
            let changes = if changed_detail {
                vec![row.id.clone()]
            } else {
                vec![]
            };
            let batch = pipeline.step(Input::Complete {
                token,
                result: json!([{"at":AT+20,"outcome":"parsed","observations":[row],"changedDetails":changes}]),
            }, AT + 20).unwrap();
            assert_eq!(
                pipeline.sources.forced_details.contains(&row.id),
                changed_detail || parser != 3
            );
            assert_eq!(pipeline.store.observation(&row.id).unwrap(), Some(row));
            assert_eq!(
                batch
                    .wake
                    .is_some_and(|wake| wake.at <= AT + 20 + sources::LISTING_BURST_MS),
                corrected || changed_detail,
                "corrected={corrected} changed_detail={changed_detail} parser={parser}"
            );
        }
    }

    #[test]
    fn occupied_queues_wait_for_a_consumer_unless_an_active_provider_changes() {
        let mut pipeline = full_queues();
        let other = *pipeline
            .sources
            .listings
            .iter()
            .find(|(_, s)| s.id != "source")
            .unwrap()
            .0;
        let batch = pipeline
            .step(
                Input::Complete {
                    token: other,
                    result: json!([{"at":AT,"outcome":"empty","observations":[]}]),
                },
                AT,
            )
            .unwrap();
        assert!(
            batch.wake.is_none_or(|wake| wake.at > AT + 100),
            "unrelated results must not wake two full queues"
        );
        assert!(
            batch
                .launch
                .iter()
                .any(|job| matches!(job, Effect::Listing { .. }))
        );
        let active = empty_listing(&mut pipeline, AT + 30);
        assert!(
            active
                .wake
                .is_some_and(|wake| wake.at <= AT + 30 + sources::LISTING_BURST_MS)
        );
        let reply = pipeline
            .step(
                Input::Command {
                    request_id: 1,
                    value: Command::RoomSources,
                },
                AT + 31,
            )
            .unwrap();
        assert!(pipeline.candidates.values().all(Vec::is_empty));
        assert_eq!(reply.replies.len(), 1);
    }

    #[test]
    fn a_read_during_a_burst_retires_withdrawn_players_before_answering() {
        let mut pipeline = saturated_refresh();
        empty_listing(&mut pipeline, AT);
        let reply = pipeline
            .step(
                Input::Command {
                    request_id: 1,
                    value: Command::Sources,
                },
                AT + 1,
            )
            .unwrap();
        assert_eq!(json!(reply.replies[0].value)["kind"], "sources");
        assert!(pipeline.candidates.values().all(Vec::is_empty));
        assert_eq!(reply.cancel.len(), 2);
    }

    #[test]
    fn busy_listing_slots_do_not_rescan_sources_for_each_prepared_feed() {
        let mut pipeline = pipeline(8);
        pipeline.config.preparation_concurrency = Some(8);
        for id in 1..=4 {
            pipeline.config.sources.push(
                serde_json::from_value(json!({
                    "id":format!("other-{id}"),"family":format!("other-{id}"),
                    "url":format!("https://other-{id}.example/list")
                }))
                .unwrap(),
            );
        }
        pipeline.discovery_enabled = true;
        let mut batch = Batch::default();
        pipeline.plan_sources(AT, false, &mut batch).unwrap();
        assert_eq!(pipeline.sources.listings.len(), 4);
        let listing = *pipeline.sources.listings.keys().next().unwrap();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        assert_eq!(tokens.len(), 8);
        let initial = pipeline.sources.listing_checks.replace(0);
        for (index, token) in tokens.into_iter().enumerate() {
            pipeline
                .step(
                    Input::Complete {
                        token,
                        result: json!({"kind":"prepared"}),
                    },
                    AT + index as i64 + 1,
                )
                .unwrap();
        }
        assert_eq!(pipeline.sources.listing_checks.get(), 0);
        assert_eq!(initial, pipeline.config.sources.len());
        let next = pipeline
            .step(
                Input::Complete {
                    token: listing,
                    result: json!({"kind":"error","message":"timeout"}),
                },
                AT + 10,
            )
            .unwrap();
        assert!(next.launch.iter().any(|effect| matches!(effect,
            Effect::Listing { sources, .. } if sources[0].id == "other-4")));
    }

    #[test]
    fn occupied_probe_slots_skip_the_admission_scan_after_balancing() {
        let mut pipeline = pipeline(128);
        let mut initial = Batch::default();
        pipeline.plan_probes(AT, &mut initial).unwrap();
        pipeline.pump_probes(AT, &mut initial).unwrap();
        assert_eq!(pipeline.feeds.active.len(), 1);
        let queued = pipeline.feeds.queue.len();
        assert!(queued > 0);

        pipeline.key_reads.set(0);
        let mut next = Batch::default();
        pipeline.pump_probes(AT + 1, &mut next).unwrap();
        assert!(next.launch.is_empty() && next.cancel.is_empty());
        assert_eq!(pipeline.feeds.queue.len(), queued);
        assert!(
            pipeline.key_reads.get() <= 2,
            "{} route checks",
            pipeline.key_reads.get()
        );
    }

    #[test]
    fn deferred_routes_only_need_one_pass_until_the_first_retry() {
        let mut pipeline = pipeline(128);
        for candidate in &pipeline.candidates["game"] {
            let key = pipeline.key(candidate);
            pipeline.feeds.deferred.insert(
                key,
                feeds::Deferred {
                    candidate: candidate.clone(),
                    owner: pipeline.owner(&pipeline.games[0]),
                    since: AT,
                    until: AT + 30_000,
                    incomplete_attempts: 1,
                    reason: Some(MediaDeferralReason::Unverified),
                    phase: None,
                    timings: None,
                },
            );
        }
        let mut batch = Batch::default();
        pipeline.key_reads.set(0);
        pipeline.plan_probes(AT + 1, &mut batch).unwrap();
        pipeline.pump_probes(AT + 1, &mut batch).unwrap();
        assert!(batch.launch.is_empty());
        assert_eq!(pipeline.next_wake(AT + 1), Some(AT + 30_000));
        assert!(
            pipeline.key_reads.get() <= 128,
            "{} keys for 128 deferred routes",
            pipeline.key_reads.get()
        );
        pipeline.plan_probes(AT + 30_000, &mut batch).unwrap();
        pipeline.pump_probes(AT + 30_000, &mut batch).unwrap();
        assert_eq!(pipeline.feeds.active.len(), 1);
    }

    #[test]
    fn unchanged_planning_reuses_exact_candidate_probe_identities() {
        let mut pipeline = pipeline(128);
        domain::PROBE_IDENTITIES.with(|count| count.set(0));
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        let first = domain::PROBE_IDENTITIES.with(|count| count.replace(0));
        pipeline.plan_probes(AT + 1, &mut Batch::default()).unwrap();
        pipeline.pump_probes(AT + 1, &mut Batch::default()).unwrap();
        let repeated = domain::PROBE_IDENTITIES.with(|count| count.replace(0));
        eprintln!("128 candidates including sort comparisons: first={first}, repeated={repeated}");
        assert_eq!(
            first, 128,
            "each candidate identity is derived only once across sorting and planning"
        );
        assert_eq!(
            repeated, 0,
            "an advancing clock does not change route identity"
        );
        let mut changed = pipeline.candidates["game"][0].clone();
        let original = pipeline.key(&changed);
        changed.locator = CandidateLocator::Streameast {
            channel_id: "replacement".into(),
        };
        assert_ne!(pipeline.key(&changed), original);
        assert_eq!(domain::PROBE_IDENTITIES.with(|count| count.replace(0)), 1);
        changed.game_id = "different-game".into();
        assert_ne!(pipeline.key(&changed), original);
        assert_eq!(domain::PROBE_IDENTITIES.with(|count| count.replace(0)), 1);
    }

    #[test]
    fn probe_key_cache_tracks_fixture_alias_changes_and_bounds_retired_routes() {
        let mut pipeline = pipeline(1);
        let mut candidate = pipeline.candidates["game"][0].clone();
        let original = pipeline.key(&candidate);
        let wire = json!(candidate.locator).to_string();
        pipeline
            .ingest_metadata(&json!({"identities":{wire.clone():"alias-one"}}))
            .unwrap();
        assert_eq!(
            pipeline.key(&candidate),
            json!(["game", "alias-one"]).to_string()
        );
        pipeline
            .ingest_metadata(&json!({"identities":{wire:"alias-two"}}))
            .unwrap();
        assert_eq!(
            pipeline.key(&candidate),
            json!(["game", "alias-two"]).to_string()
        );
        assert_ne!(pipeline.key(&candidate), original);
        for index in 0..MAX_PROBE_KEYS + 1 {
            candidate.id = format!("retired-{index}");
            pipeline.key(&candidate);
        }
        assert_eq!(pipeline.probe_keys.borrow().count, MAX_PROBE_KEYS);
        pipeline.prune_probe_keys();
        assert_eq!(pipeline.probe_keys.borrow().count, 1);
        assert_eq!(
            pipeline.key(&pipeline.candidates["game"][0]),
            json!(["game", "alias-two"]).to_string()
        );
    }

    #[test]
    fn dispatch_reads_each_route_once_to_find_coverage_and_backup_capacity() {
        let mut pipeline = competing_games(false, 4);
        let rows = pipeline.candidates.get_mut("game").unwrap();
        let working = rows.remove(0);
        for channel in 3..=128 {
            let mut row = rows[0].clone();
            row.id = format!("backup-{channel}");
            row.locator = CandidateLocator::Streameast {
                channel_id: channel.to_string(),
            };
            rows.push(row);
        }
        rows.push(working);
        let mut batch = Batch::default();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.key_reads.set(0);
        pipeline.pump_probes(AT, &mut batch).unwrap();
        assert_eq!(pipeline.feeds.active.len(), 1);
        let count = pipeline.key_reads.get();
        assert!(
            count <= 130,
            "{count} reads for 129 routes and a final identity check"
        );
    }

    #[test]
    fn a_due_first_feed_gets_preparation_before_another_games_untried_backup() {
        for (live, hours) in [(false, 4), (false, 24), (true, 24)] {
            let mut pipeline = competing_games(live, hours);
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            pipeline.pump_probes(AT, &mut batch).unwrap();
            let job = pipeline.feeds.active.values().next().unwrap();
            assert_eq!(
                job.candidate.game_id, "uncovered",
                "live={live}, hours={hours}"
            );
            assert_eq!(job.priority, Priority::Retry);
        }
    }

    #[test]
    fn a_ready_first_feed_gets_the_next_decoder_before_an_older_backup() {
        let mut pipeline = competing_games(false, 4);
        pipeline.config.preparation_concurrency = Some(2);
        let mut batch = Batch::default();
        let deferred = pipeline.feeds.deferred.values_mut().next().unwrap();
        deferred.until = AT + 1;
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        let backup = *pipeline.feeds.active.keys().next().unwrap();
        pipeline.plan_probes(AT + 1, &mut batch).unwrap();
        pipeline.pump_probes(AT + 1, &mut batch).unwrap();
        let first = *pipeline.feeds.active.keys().next_back().unwrap();
        assert_ne!(backup, first);
        for token in [backup, first] {
            pipeline
                .complete(token, json!({"kind":"prepared"}), AT + 2, &mut batch)
                .unwrap();
        }
        let mut next = Batch::default();
        pipeline.pump_probes(AT + 3, &mut next).unwrap();
        assert!(next.cancel.is_empty());
        assert!(
            matches!(next.launch.as_slice(), [Effect::Verify { token, .. }] if *token == first)
        );
        assert!(matches!(pipeline.jobs[&backup], Job::ReadyProbe));
    }

    fn confirm_first_player(pipeline: &mut Pipeline) {
        let key = pipeline.key(&pipeline.candidates["game"][0]);
        pipeline.feeds.terminal.insert(
            key,
            Terminal {
                owner: pipeline.owner(&pipeline.games[0]),
                outcome: TerminalOutcome::Playable {
                    checked_at: AT,
                    proof: AdvancingVideo {
                        kind: ProofKind::AdvancingVideo,
                        version: 1,
                        startup_ms: 3000,
                        observed_ms: 2100,
                        media_advance_ms: 2100,
                        presented_frames: 50,
                    },
                    timings: None,
                },
            },
        );
    }

    fn competing_games(live: bool, hours: i64) -> Pipeline {
        let mut pipeline = pipeline(3);
        if !live {
            pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
            pipeline.games[0].status = GameStatus::Pre;
            pipeline.games[0].date = Some(iso(AT + 3 * 3_600_000));
        }
        confirm_first_player(&mut pipeline);
        let mut game = pipeline.games[0].clone();
        game.id = "uncovered".into();
        game.lifecycle = GameLifecycle::Scheduled;
        game.status = GameStatus::Pre;
        game.date = Some(iso(AT + hours * 3_600_000));
        let mut candidate = pipeline.candidates.get_mut("game").unwrap().pop().unwrap();
        candidate.game_id = game.id.clone();
        pipeline.feeds.deferred.insert(
            pipeline.key(&candidate),
            feeds::Deferred {
                candidate: candidate.clone(),
                owner: pipeline.owner(&game),
                since: AT - 15 * 60_000,
                until: AT,
                incomplete_attempts: 1,
                reason: Some(MediaDeferralReason::Timeout),
                phase: None,
                timings: None,
            },
        );
        pipeline.candidates.insert(game.id.clone(), vec![candidate]);
        pipeline.games.push(game);
        pipeline
    }

    #[test]
    fn a_fresh_api_player_can_pass_a_queued_or_active_capture_for_the_same_game() {
        for capturing in [false, true] {
            let mut pipeline = pipeline(1);
            pipeline.config.preparation_concurrency = Some(1);
            pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
            pipeline.games[0].status = GameStatus::Pre;
            pipeline.games[0].date = Some(iso(AT + 4 * 3_600_000));
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            if capturing {
                pipeline.pump_probes(AT, &mut batch).unwrap();
            }
            let slow = pipeline.feeds.active.keys().next().copied();
            let rows = pipeline.candidates.get_mut("game").unwrap();
            for id in ["101", "102"] {
                let mut player = rows[0].clone();
                player.id = id.into();
                player.locator = CandidateLocator::Gooz {
                    player_id: id.into(),
                };
                rows.push(player);
            }
            let mut next = Batch::default();
            pipeline.plan_probes(AT + 1, &mut next).unwrap();
            pipeline.pump_probes(AT + 1, &mut next).unwrap();
            assert!(next.cancel.is_empty());
            if let Some(slow) = slow {
                assert!(matches!(pipeline.jobs[&slow], Job::PrepareProbe));
            }
            assert_eq!(
                pipeline
                    .feeds
                    .active
                    .values()
                    .filter(|job| job.game_lookup)
                    .count(),
                1
            );
            assert_eq!(pipeline.feeds.active.len(), 2);
        }
    }

    #[test]
    fn a_full_queue_of_eligible_backups_leaves_a_turn_for_an_uncovered_game() {
        let mut pipeline = competing_games(false, 4);
        pipeline.feeds.deferred.clear();
        let owner = pipeline.owner(&pipeline.games[0]);
        for i in 0..feeds::QUEUE_LIMIT {
            let mut backup = pipeline.candidates["game"][1].clone();
            backup.id = format!("backup-{i}");
            backup.locator = CandidateLocator::Streameast {
                channel_id: (i + 100).to_string(),
            };
            pipeline
                .candidates
                .get_mut("game")
                .unwrap()
                .push(backup.clone());
            let key = pipeline.key(&backup);
            assert!(pipeline.feeds.enqueue(
                backup,
                key,
                owner.clone(),
                Priority::Unknown,
                None,
                AT
            ));
        }
        let mut batch = Batch::default();
        pipeline.plan_probes(AT + 1, &mut batch).unwrap();
        assert_eq!(pipeline.feeds.queue.len(), feeds::QUEUE_LIMIT);
        pipeline.pump_probes(AT + 1, &mut batch).unwrap();
        assert_eq!(
            pipeline
                .feeds
                .active
                .values()
                .next()
                .unwrap()
                .candidate
                .game_id,
            "uncovered"
        );
    }

    #[test]
    fn a_queued_retry_returns_to_the_backup_schedule_when_another_player_works() {
        let mut pipeline = competing_games(false, 4);
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        let prior = pipeline
            .feeds
            .queue
            .iter()
            .find(|job| job.priority == Priority::Retry)
            .unwrap()
            .key
            .clone();
        let mut player = pipeline.candidates["uncovered"][0].clone();
        player.id = "fresh".into();
        player.locator = CandidateLocator::Gooz {
            player_id: "101".into(),
        };
        let mut working = pipeline.feeds.terminal.values().next().unwrap().clone();
        working.owner = pipeline.owner(&pipeline.games[1]);
        pipeline
            .feeds
            .terminal
            .insert(pipeline.key(&player), working);
        pipeline
            .candidates
            .get_mut("uncovered")
            .unwrap()
            .push(player);
        pipeline.plan_probes(AT + 1, &mut Batch::default()).unwrap();
        assert!(!pipeline.feeds.queue.iter().any(|job| job.key == prior));
        assert_eq!(
            pipeline.held(&prior, &pipeline.pregame_holds(AT + 1)),
            Some(AT + 210 * 60_000)
        );
    }

    #[test]
    fn a_new_or_replaced_player_can_run_before_an_older_queued_retry() {
        for replace in [false, true] {
            let mut pipeline = competing_games(false, 4);
            pipeline.candidates.get_mut("game").unwrap().truncate(1);
            pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
            assert_eq!(pipeline.feeds.queue[0].priority, Priority::Retry);
            let players = pipeline.candidates.get_mut("uncovered").unwrap();
            players[0].observed_at = AT + 1;
            players[0].label = "Updated label".into();
            pipeline.plan_probes(AT + 1, &mut Batch::default()).unwrap();
            assert_eq!(pipeline.feeds.queue[0].queued_at, AT);
            let players = pipeline.candidates.get_mut("uncovered").unwrap();
            let mut player = players[0].clone();
            player.locator = CandidateLocator::Gooz {
                player_id: "765".into(),
            };
            if replace {
                players.clear();
            } else {
                player.id = "new-player".into();
            }
            players.push(player.clone());
            let mut batch = Batch::default();
            pipeline.plan_probes(AT + 2, &mut batch).unwrap();
            pipeline.pump_probes(AT + 2, &mut batch).unwrap();
            let job = pipeline.feeds.active.values().next().unwrap();
            assert_eq!(job.key, pipeline.key(&player));
            assert_eq!(job.incomplete_attempts, 0);
        }
    }

    #[test]
    fn a_published_pregame_player_starts_during_a_full_capture_without_displacing_it() {
        for minutes in [15, 150] {
            check_independent_player_lookup(minutes, |index| CandidateLocator::Gooz {
                player_id: (100 + index).to_string(),
            });
            check_independent_player_lookup(minutes, |index| CandidateLocator::CatalogStream {
                game_id: "pregame".into(),
                source: "livesportpro".into(),
                event_url: format!(
                    "{}#scl-event-espn-league-hockey-nhl-401892961",
                    crate::livesportpro::CATALOG
                ),
                event_id: "scl-event-espn-league-hockey-nhl-401892961".into(),
                source_name: "ppv:s".into(),
                source_id: ["nhl/2026-12-19/bos-nj", "nhl/2026-12-19/bos-nj_540p"][index].into(),
                stream_no: 1,
                kickoff: AT + minutes * 60_000,
                title: "Boston Bruins at New Jersey Devils".into(),
                teams: Some(["Boston Bruins".into(), "New Jersey Devils".into()]),
                expected_event: None,
            });
        }
    }

    fn check_independent_player_lookup(minutes: i64, locator: impl Fn(usize) -> CandidateLocator) {
        let mut pipeline = pipeline(2);
        pipeline.config.preparation_concurrency = Some(1);
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        let capture = *pipeline.feeds.active.keys().next().unwrap();

        let mut game = pipeline.games[0].clone();
        game.id = "pregame".into();
        game.lifecycle = GameLifecycle::Scheduled;
        game.status = GameStatus::Pre;
        game.date = Some(iso(AT + minutes * 60_000));
        let mut players = pipeline.candidates["game"].clone();
        for (index, candidate) in players.iter_mut().enumerate() {
            candidate.game_id = game.id.clone();
            candidate.locator = locator(index);
        }
        pipeline.candidates.insert(game.id.clone(), players);
        pipeline.games.push(game);

        let mut batch = Batch::default();
        pipeline.plan_probes(AT + 1, &mut batch).unwrap();
        pipeline.pump_probes(AT + 1, &mut batch).unwrap();
        assert!(batch.cancel.is_empty());
        let [Effect::PrepareVerification { token, target, .. }] = batch.launch.as_slice() else {
            panic!("one lookup should start for the new game without waiting for page capture");
        };
        assert_eq!(target["gameId"], "pregame");
        let first = *token;
        pipeline
            .complete(
                first,
                json!({"kind":"prepared"}),
                AT + 2,
                &mut Batch::default(),
            )
            .unwrap();
        let mut decode = Batch::default();
        pipeline.pump_probes(AT + 2, &mut decode).unwrap();
        assert!(matches!(decode.launch.as_slice(), [Effect::Verify {token,..}] if *token == first));
        assert!(matches!(pipeline.jobs[&capture], Job::PrepareProbe));
        assert!(pipeline.game_uncovered(&pipeline.games[1], AT + 2));
        let mut repeated = Batch::default();
        pipeline.plan_probes(AT + 3, &mut repeated).unwrap();
        pipeline.pump_probes(AT + 3, &mut repeated).unwrap();
        assert!(repeated.launch.is_empty() && repeated.cancel.is_empty());
    }

    #[test]
    fn a_selected_ready_player_gets_one_decoder_after_cleanup_acknowledges() {
        let mut pipeline = pipeline(1);
        pipeline.config.probe_concurrency = 2;
        pipeline.config.preparation_concurrency = Some(4);
        for id in ["second", "third", "selected"] {
            let mut game = pipeline.games[0].clone();
            game.id = id.into();
            let mut candidate = pipeline.candidates["game"][0].clone();
            candidate.game_id = game.id.clone();
            pipeline.candidates.insert(game.id.clone(), vec![candidate]);
            pipeline.games.push(game);
        }
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        assert_eq!(tokens.len(), 4);
        for &token in &tokens {
            pipeline
                .complete(
                    token,
                    json!({"kind":"prepared"}),
                    AT + 1,
                    &mut Batch::default(),
                )
                .unwrap();
            pipeline.pump_probes(AT + 1, &mut Batch::default()).unwrap();
        }
        let selected = pipeline.feeds.active[&tokens[3]].candidate.game_id.clone();
        pipeline.feeds.demand(&[selected], AT + 2);
        let mut first = Batch::default();
        pipeline.pump_probes(AT + 2, &mut first).unwrap();
        assert_eq!(first.cancel, vec![tokens[1]]);
        let mut repeated = Batch::default();
        pipeline.pump_probes(AT + 3, &mut repeated).unwrap();
        assert!(repeated.cancel.is_empty());
        assert!(matches!(pipeline.jobs[&tokens[3]], Job::ReadyProbe));
        for offset in [4, 5] {
            pipeline
                .complete(tokens[1], Value::Null, AT + offset, &mut Batch::default())
                .unwrap();
            pipeline
                .pump_probes(AT + offset, &mut Batch::default())
                .unwrap();
        }
        assert!(matches!(pipeline.jobs[&tokens[0]], Job::Probe));
        assert!(matches!(pipeline.jobs[&tokens[3]], Job::Probe));
        assert!(matches!(pipeline.jobs[&tokens[2]], Job::ReadyProbe));
    }

    #[test]
    fn a_ready_pregame_player_gets_a_decoder_before_redundant_live_checks() {
        assert_first_player_preempts_backup(AT + 10 * 60_000);
    }

    #[test]
    fn a_first_player_keeps_priority_while_the_schedule_waits_for_live_status() {
        assert_first_player_preempts_backup(AT + 1);
        assert_first_player_preempts_backup(AT - 7 * 60_000);
    }

    fn assert_first_player_preempts_backup(kickoff: i64) {
        let mut pipeline = pipeline(4);
        pipeline.config.probe_concurrency = 3;
        pipeline.config.preparation_concurrency = Some(8);
        let mut upcoming = pipeline.games[0].clone();
        upcoming.id = "upcoming".into();
        upcoming.lifecycle = GameLifecycle::Scheduled;
        upcoming.status = GameStatus::Pre;
        upcoming.date = Some(iso(kickoff));
        let mut candidate = pipeline.candidates.get_mut("game").unwrap().pop().unwrap();
        candidate.game_id = upcoming.id.clone();
        pipeline
            .candidates
            .insert(upcoming.id.clone(), vec![candidate.clone()]);
        let mut later = upcoming.clone();
        later.id = "later".into();
        later.date = Some(iso(AT + 4 * 3_600_000));
        candidate.game_id = later.id.clone();
        pipeline
            .candidates
            .insert(later.id.clone(), vec![candidate]);
        pipeline.games.push(upcoming);
        pipeline.games.push(later);
        let mut batch = Batch::default();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        let tokens = |id: &str| {
            pipeline
                .feeds
                .active
                .iter()
                .filter_map(|(token, job)| (job.candidate.game_id == id).then_some(*token))
                .collect::<Vec<_>>()
        };
        let (live, pregame, background) = (tokens("game"), tokens("upcoming"), tokens("later"));
        for &token in [live[0], live[1], background[0]].iter() {
            pipeline
                .complete(
                    token,
                    json!({"kind":"prepared"}),
                    AT + 1,
                    &mut Batch::default(),
                )
                .unwrap();
            pipeline.pump_probes(AT + 1, &mut Batch::default()).unwrap();
        }
        pipeline
            .complete(
                pregame[0],
                json!({"kind":"prepared"}),
                AT + 2,
                &mut Batch::default(),
            )
            .unwrap();
        let mut yield_slot = Batch::default();
        pipeline.pump_probes(AT + 2, &mut yield_slot).unwrap();
        assert_eq!(yield_slot.cancel, vec![live[1]]);
        assert!(matches!(pipeline.jobs[&pregame[0]], Job::ReadyProbe));
        assert!(pipeline.game_uncovered(&pipeline.games[1], AT + 2));
        assert!(!pipeline.probe_cancelling(&live[0]));
        assert!(!pipeline.probe_cancelling(&background[0]));
        let mut pending_release = Batch::default();
        pipeline.pump_probes(AT + 3, &mut pending_release).unwrap();
        assert!(pending_release.cancel.is_empty());
        pipeline
            .complete(live[1], Value::Null, AT + 4, &mut Batch::default())
            .unwrap();
        pipeline
            .complete(live[1], Value::Null, AT + 5, &mut Batch::default())
            .unwrap();
        pipeline.pump_probes(AT + 5, &mut Batch::default()).unwrap();
        assert!(matches!(pipeline.jobs[&pregame[0]], Job::Probe));
        assert!(pipeline.game_uncovered(&pipeline.games[1], AT + 5));
    }

    #[test]
    fn staged_preparation_runs_ahead_of_decode_and_reuses_the_target() {
        let mut pipeline = pipeline(5);
        pipeline.config = serde_json::from_value(json!({"sources":[{"id":"source","url":"https://example.com","family":"fixture"}],"schedules":[{"id":"nfl","league":"nfl","path":"","group":null}],"probeConcurrency":1,"preparationConcurrency":3})).unwrap();
        let mut batch = Batch::default();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        let preparations: Vec<_> = batch
            .launch
            .iter()
            .map(|effect| json!(effect))
            .filter(|effect| effect["kind"] == "prepare-verification")
            .collect();
        assert_eq!(
            preparations.len(),
            3,
            "preparation must fill its own retained-attempt budget before decode starts"
        );
        let mut decoded = Vec::new();
        for preparation in &preparations {
            let token = serde_json::from_value(preparation["token"].clone()).unwrap();
            let mut completed = Batch::default();
            pipeline
                .complete(token, json!({"kind":"prepared"}), AT + 100, &mut completed)
                .unwrap();
            pipeline.pump_probes(AT + 100, &mut completed).unwrap();
            decoded.extend(
                completed
                    .launch
                    .iter()
                    .map(|effect| json!(effect))
                    .filter(|effect| effect["kind"] == "verify"),
            );
        }
        assert_eq!(
            decoded.len(),
            1,
            "prepared attempts must respect the separate decoder limit"
        );
        assert_eq!(decoded[0]["target"], preparations[0]["target"]);
        assert_eq!(pipeline.feeds.active.len(), 3);
        assert_eq!(
            pipeline.feeds.completed, 0,
            "preparation is not playback proof"
        );
        assert_eq!(
            pipeline
                .feeds
                .active
                .values()
                .filter(|job| !job.active_phase)
                .count(),
            2
        );
        let waiting = pipeline
            .feeds
            .active
            .values()
            .find(|job| !job.active_phase)
            .unwrap();
        let availability = pipeline
            .feeds
            .availability(&waiting.candidate, &waiting.key, AT + 100);
        assert_eq!(availability["progress"]["kind"], "deferred");
        assert_eq!(availability["progress"]["reason"], "capacity");
    }

    #[test]
    fn staged_ready_expiry_retains_capacity_until_cleanup_acknowledges() {
        let mut pipeline = pipeline(3);
        pipeline.config.preparation_concurrency = Some(2);
        let mut batch = Batch::default();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        for token in &tokens {
            pipeline
                .complete(
                    *token,
                    json!({"kind":"prepared"}),
                    AT + 100,
                    &mut Batch::default(),
                )
                .unwrap();
            pipeline
                .pump_probes(AT + 100, &mut Batch::default())
                .unwrap();
        }
        let ready = tokens[1];
        let key = pipeline.feeds.active[&ready].key.clone();
        assert_eq!(pipeline.next_wake(AT + 100), Some(AT + 60_000));
        let mut expired = Batch::default();
        pipeline.pump_probes(AT + 60_001, &mut expired).unwrap();
        assert!(expired.launch.iter().any(
            |effect| matches!(effect, Effect::ReleaseVerification { token, .. } if *token == ready)
        ));
        assert_eq!(pipeline.feeds.active.len(), 2);
        pipeline
            .complete(
                ready,
                json!({"kind":"error","message":"cleanup unavailable"}),
                AT + 60_002,
                &mut Batch::default(),
            )
            .unwrap();
        assert!(
            pipeline.feeds.active.contains_key(&ready),
            "failed cleanup must retain its resource slot"
        );
        let mut retry = Batch::default();
        pipeline.pump_probes(AT + 62_002, &mut retry).unwrap();
        assert!(retry.launch.iter().any(
            |effect| matches!(effect, Effect::ReleaseVerification { token, .. } if *token == ready)
        ));
        pipeline
            .complete(ready, Value::Null, AT + 62_003, &mut Batch::default())
            .unwrap();
        assert!(!pipeline.feeds.active.contains_key(&ready));
        assert_eq!(
            pipeline.feeds.deferred[&key].reason,
            Some(MediaDeferralReason::Capacity)
        );
        assert_eq!(pipeline.feeds.deferred[&key].incomplete_attempts, 0);
        assert!(pipeline.feeds.terminal.is_empty());
    }

    #[test]
    fn staged_prepared_future_feed_waits_for_new_today_publication() {
        let mut pipeline = pipeline(2);
        pipeline.config.preparation_concurrency = Some(2);
        pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
        pipeline.games[0].status = GameStatus::Pre;
        pipeline.games[0].date = Some(iso(AT + 86_400_000));
        let mut initial = Batch::default();
        pipeline.plan_probes(AT, &mut initial).unwrap();
        pipeline.pump_probes(AT, &mut initial).unwrap();
        let token = *pipeline.feeds.active.keys().next().unwrap();
        pipeline
            .complete(
                token,
                json!({"kind":"prepared"}),
                AT + 10,
                &mut Batch::default(),
            )
            .unwrap();
        let mut today = pipeline.games[0].clone();
        today.id = "today".into();
        today.date = Some(iso(AT));
        let mut candidate = pipeline.candidates["game"][0].clone();
        candidate.game_id = today.id.clone();
        pipeline
            .candidates
            .insert(today.id.clone(), vec![candidate]);
        pipeline.games.push(today);
        let mut next = Batch::default();
        pipeline.pump_probes(AT + 20, &mut next).unwrap();
        assert!(
            !next
                .launch
                .iter()
                .any(|effect| matches!(effect, Effect::Verify { .. })),
            "prepared future feeds cannot pass newly published today first attempts"
        );
    }

    #[test]
    fn pregame_retries_leave_time_for_video_and_respect_provider_cooldowns_after_restore() {
        for (start_in, provider_delay, retry_in) in [
            (120_000, 30_000, 60_000),
            (50_000, 30_000, 50_000),
            (120_000, 80_000, 80_000),
            (6 * 60_000, 30_000, 60_000),
            (16 * 60_000, 30_000, 60_000),
            (feeds::KICKOFF_MARGIN_MS + 60_000, 30_000, 60_000),
            (20 * 60_000, 30_000, 60_000),
            (40 * 60_000, 30_000, 2 * 60_000),
            (40 * 60_000, 4 * 60_000, 4 * 60_000),
            (90 * 60_000, 30_000, 5 * 60_000),
        ] {
            let mut pipeline = pipeline(1);
            pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
            pipeline.games[0].status = GameStatus::Pre;
            pipeline.games[0].date = Some(iso(AT + start_in));
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            pipeline.pump_probes(AT, &mut batch).unwrap();
            let (&token, job) = pipeline.feeds.active.iter_mut().next().unwrap();
            job.incomplete_attempts = 4;
            let key = job.key.clone();
            pipeline
                .complete(
                    token,
                    json!({"kind":"deferred","reason":"deadline","phase":"capture","retryAfterMs":provider_delay}),
                    AT,
                    &mut Batch::default(),
                )
                .unwrap();
            let due = AT + retry_in;
            assert_eq!(pipeline.feeds.deferred[&key].until, due);
            pipeline.feeds.deferred.clear();
            pipeline.restored_checks = pipeline.store.feed_checks(AT + 1).unwrap();
            pipeline
                .restore(AT + 1, &ReassignmentContext(Vec::new()))
                .unwrap();
            assert_eq!(pipeline.feeds.deferred[&key].until, due);
            assert_eq!(pipeline.feeds.deferred[&key].incomplete_attempts, 5);
            for now in [due - 1, due] {
                pipeline.partition_times.insert("nfl".into(), now);
                let mut batch = Batch::default();
                pipeline.plan_probes(now, &mut batch).unwrap();
                pipeline.pump_probes(now, &mut batch).unwrap();
                assert_eq!(pipeline.feeds.active.len(), usize::from(now == due));
            }
        }
    }

    #[test]
    fn a_late_missing_player_retries_before_kickoff_without_rushing_blocked_or_backup_routes() {
        for (minutes, covered, reason, delay) in [
            (2, false, "no-feed", 1),
            (25, false, "timeout", 1),
            (40, false, "upstream", 2),
            (40, false, "not-found", 2),
            (90, false, "no-feed", 5),
            (2, true, "no-feed", 5),
            (2, false, "blocked", 5),
            (2, false, "unsupported", 5),
        ] {
            let mut pipeline = pipeline(1 + usize::from(covered));
            pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
            pipeline.games[0].status = GameStatus::Pre;
            pipeline.games[0].date = Some(iso(AT + minutes * 60_000));
            if covered {
                confirm_first_player(&mut pipeline);
            }
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            pipeline.pump_probes(AT, &mut batch).unwrap();
            let (&token, job) = pipeline.feeds.active.iter().next().unwrap();
            let key = job.key.clone();
            pipeline
                .complete(
                    token,
                    json!({"kind":"unavailable","reason":reason}),
                    AT,
                    &mut batch,
                )
                .unwrap();
            let due = AT + delay * 60_000;
            assert_eq!(
                pipeline.feeds.due_at(&key),
                due,
                "{reason} with {minutes} minutes remaining"
            );
            pipeline.feeds.terminal.remove(&key);
            pipeline.restored_checks = pipeline.store.feed_checks(AT + 1).unwrap();
            pipeline
                .restore(AT + 1, &ReassignmentContext(Vec::new()))
                .unwrap();
            assert_eq!(pipeline.feeds.due_at(&key), due);
        }
    }

    #[test]
    fn a_late_broadcast_restarts_local_backoff_once_at_kickoff() {
        for already_live in [false, true] {
            let mut pipeline = pipeline(1);
            pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
            pipeline.games[0].status = GameStatus::Pre;
            pipeline.games[0].date = Some(iso(AT + 30_000));
            for (elapsed, attempts, delay) in
                [(0, 5, 30_000), (30_000, 1, 30_000), (60_000, 2, 60_000)]
            {
                let now = AT + elapsed;
                if elapsed == 30_000 && already_live {
                    pipeline.games[0].lifecycle = GameLifecycle::Live;
                    pipeline.games[0].status = GameStatus::In;
                }
                let mut batch = Batch::default();
                pipeline.plan_probes(now, &mut batch).unwrap();
                pipeline.pump_probes(now, &mut batch).unwrap();
                let (&token, job) = pipeline.feeds.active.iter_mut().next().unwrap();
                if elapsed == 0 {
                    job.incomplete_attempts = 4;
                }
                let key = job.key.clone();
                pipeline.complete(token,
                    json!({"kind":"deferred","reason":"deadline","phase":"capture","retryAfterMs":30000}),
                    now, &mut Batch::default()).unwrap();
                let deferred = &pipeline.feeds.deferred[&key];
                assert_eq!(deferred.until, now + delay);
                assert_eq!(deferred.incomplete_attempts, attempts);
            }
        }
    }

    #[test]
    fn uncovered_retries_stay_bounded_between_pregame_checkpoints_after_restore() {
        for (minutes, retry_ms) in [
            (1200, 15 * 60_000),
            (240, 90_000),
            (180, 10 * 60_000),
            (120, 90_000),
            (90, 5 * 60_000),
            (60, 90_000),
            (40, 2 * 60_000),
            (30, 90_000),
        ] {
            let mut pipeline = pipeline(1);
            let due = AT + retry_ms;
            let game = &mut pipeline.games[0];
            game.lifecycle = GameLifecycle::Scheduled;
            game.status = GameStatus::Pre;
            game.date = Some(iso(due + minutes * 60_000));
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            pipeline.pump_probes(AT, &mut batch).unwrap();
            let (&token, job) = pipeline.feeds.active.iter().next().unwrap();
            let candidate = job.candidate.clone();
            let key = job.key.clone();
            pipeline.complete(
                token,
                json!({"kind":"deferred","reason":"deadline","phase":"capture","retryAfterMs":30000}),
                AT, &mut Batch::default(),
            ).unwrap();
            pipeline.feeds.deferred.clear();
            pipeline.restored_checks = pipeline.store.feed_checks(AT + 1).unwrap();
            pipeline
                .restore(AT + 1, &ReassignmentContext(Vec::new()))
                .unwrap();
            let status =
                pipeline.availability(&candidate, &key, due - 1, &pipeline.pregame_holds(due - 1));
            assert_eq!(
                status["progress"]["retryAt"], due,
                "{minutes} minutes before kickoff"
            );
            assert_eq!(
                pipeline.next_wake(AT + 1),
                Some(due),
                "an earlier route timeout must not wake a game waiting for its checkpoint"
            );
            assert_eq!(pipeline.next_wake(due - 1), Some(due));
            for now in [due - 1, due] {
                pipeline.partition_times.insert("nfl".into(), now);
                let mut batch = Batch::default();
                pipeline.plan_probes(now, &mut batch).unwrap();
                pipeline.pump_probes(now, &mut batch).unwrap();
                assert_eq!(pipeline.feeds.active.len(), usize::from(now == due));
            }
        }
    }

    #[test]
    fn viewing_or_live_status_bypasses_the_background_pregame_wait() {
        let kickoff = AT + 3 * 3_600_000;
        for (live, retry_at, kind) in [
            (false, AT + 10 + 10 * 60_000, "scheduled"),
            (true, AT + 10 + 30_000, "deferred"),
        ] {
            let mut pipeline = pipeline(1);
            if !live {
                pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
                pipeline.games[0].status = GameStatus::Pre;
            }
            pipeline.games[0].date = Some(iso(kickoff));
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            pipeline.pump_probes(AT, &mut batch).unwrap();
            let token = *pipeline.feeds.active.keys().next().unwrap();
            let candidate = pipeline.feeds.active[&token].candidate.clone();
            let key = pipeline.feeds.active[&token].key.clone();
            pipeline
                .complete(
                    token,
                    json!({"kind":"deferred","reason":"deadline","phase":"capture","retryAfterMs":2000}),
                    AT + 10,
                    &mut Batch::default(),
                )
                .unwrap();
            let availability =
                pipeline.availability(&candidate, &key, AT + 20, &pipeline.pregame_holds(AT + 20));
            assert_eq!(availability["progress"]["kind"], kind);
            assert_eq!(availability["progress"]["retryAt"], retry_at);
            assert_eq!(availability["progress"]["reason"], "deadline");
            let due = AT + 10 + 30_000;
            let mut batch = Batch::default();
            pipeline.plan_probes(due, &mut batch).unwrap();
            pipeline.pump_probes(due, &mut batch).unwrap();
            assert_eq!(
                pipeline.feeds.active.is_empty(),
                !live,
                "only a live game retries before the pregame window"
            );
            if !live {
                pipeline.feeds.demand(&["game".into()], due);
                pipeline.plan_probes(due, &mut batch).unwrap();
                pipeline.pump_probes(due, &mut batch).unwrap();
                assert_eq!(pipeline.feeds.active.len(), 1, "an open game is not held");
            }
        }
    }

    #[test]
    fn staged_cancellation_releases_all_retained_stages_before_stop_finishes() {
        let mut pipeline = pipeline(4);
        pipeline.config.preparation_concurrency = Some(3);
        let mut initial = Batch::default();
        pipeline.plan_probes(AT, &mut initial).unwrap();
        pipeline.pump_probes(AT, &mut initial).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        for token in tokens.iter().take(2) {
            pipeline
                .complete(
                    *token,
                    json!({"kind":"prepared"}),
                    AT + 100,
                    &mut Batch::default(),
                )
                .unwrap();
            pipeline
                .pump_probes(AT + 100, &mut Batch::default())
                .unwrap();
        }
        let mut stopping = Batch::default();
        pipeline.begin_stop(&mut stopping).unwrap();
        assert!(stopping.launch.iter().any(|effect| matches!(effect, Effect::ReleaseVerification { token, .. } if *token == tokens[1])));
        assert!(stopping.cancel.contains(&tokens[0]));
        assert!(stopping.cancel.contains(&tokens[2]));
        let mut cancelled = Batch::default();
        pipeline
            .complete(
                tokens[2],
                json!({"kind":"deferred","reason":"cancelled","retryAfterMs":2000}),
                AT + 101,
                &mut cancelled,
            )
            .unwrap();
        assert!(cancelled.launch.iter().any(|effect| matches!(effect, Effect::ReleaseVerification { token, .. } if *token == tokens[2])));
        pipeline
            .complete(
                tokens[1],
                json!({"kind":"error","message":"cleanup unavailable"}),
                AT + 102,
                &mut Batch::default(),
            )
            .unwrap();
        assert_eq!(pipeline.next_wake(AT + 102), Some(AT + 2102));
        pipeline
            .complete(
                tokens[0],
                json!({"kind":"deferred","reason":"cancelled","retryAfterMs":2000}),
                AT + 103,
                &mut Batch::default(),
            )
            .unwrap();
        pipeline.finish_stop(&mut Batch::default()).unwrap();
        assert!(!pipeline.stopped);
        for token in &tokens {
            pipeline
                .complete(*token, Value::Null, AT + 2103, &mut Batch::default())
                .unwrap();
        }
        pipeline.finish_stop(&mut Batch::default()).unwrap();
        assert!(pipeline.stopped);
    }

    #[test]
    fn recovering_viewers_of_the_same_game_share_one_privileged_route() {
        let mut pipeline = pipeline(2);
        for (index, candidate) in pipeline.candidates["game"].clone().into_iter().enumerate() {
            pipeline.feeds.enqueue(
                candidate.clone(),
                pipeline.key(&candidate),
                pipeline.owner(&pipeline.games[0]),
                Priority::Retry,
                None,
                AT,
            );
            let choices = [sessions::Choice {
                id: candidate.id,
                owner: format!("owner-{index}"),
                playable: true,
                current: true,
                visible: true,
                recovery_ready: false,
                summary: json!({}),
            }];
            let session_id = format!("viewer-{index}");
            pipeline.sessions.open(
                session_id.clone(),
                "game".into(),
                false,
                None,
                None,
                None,
                &choices,
                AT,
            );
            pipeline.sessions.handle(
                &Command::Session {
                    session_id,
                    generation: 0,
                    candidate_id: None,
                    next: false,
                    ended: false,
                    failure: true,
                    retry: false,
                    deferred: None,
                },
                &choices,
                AT + index as i64,
            );
        }
        assert_eq!(pipeline.sessions.recovery_claims(AT + 1).len(), 2);
        let privileged = pipeline.recovery_probes(AT + 1);
        assert_eq!(
            privileged.len(),
            1,
            "multiple viewers must not multiply one game's recovery share"
        );
        assert!(privileged.contains_key(&pipeline.feeds.queue[0].key));
    }

    #[test]
    fn one_recovery_claim_does_not_promote_all_prepared_future_alternatives() {
        let mut pipeline = pipeline(3);
        pipeline.config.preparation_concurrency = Some(3);
        pipeline.config.probe_concurrency = 4;
        pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
        pipeline.games[0].status = GameStatus::Pre;
        pipeline.games[0].date = Some(iso(AT + 86_400_000));
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        assert_eq!(tokens.len(), 3);
        for token in &tokens {
            pipeline
                .complete(
                    *token,
                    json!({"kind":"prepared"}),
                    AT + 10,
                    &mut Batch::default(),
                )
                .unwrap();
        }
        let mut today = pipeline.games[0].clone();
        today.id = "today".into();
        today.date = Some(iso(AT));
        let mut candidate = pipeline.candidates["game"][0].clone();
        candidate.game_id = today.id.clone();
        pipeline
            .candidates
            .insert(today.id.clone(), vec![candidate]);
        pipeline.games.push(today);
        let choices = [sessions::Choice {
            id: "selected".into(),
            owner: "selected-owner".into(),
            playable: true,
            current: true,
            visible: true,
            recovery_ready: false,
            summary: json!({"id":"selected"}),
        }];
        pipeline.sessions.open(
            "viewer".into(),
            "game".into(),
            false,
            None,
            None,
            None,
            &choices,
            AT,
        );
        pipeline.sessions.handle(
            &Command::Session {
                session_id: "viewer".into(),
                generation: 0,
                candidate_id: None,
                next: false,
                ended: false,
                failure: true,
                retry: false,
                deferred: None,
            },
            &choices,
            AT + 20,
        );
        let mut next = Batch::default();
        pipeline.pump_probes(AT + 20, &mut next).unwrap();
        let decoding: Vec<_> = next
            .launch
            .iter()
            .filter_map(|effect| match effect {
                Effect::Verify { token, .. } => Some(*token),
                _ => None,
            })
            .collect();
        assert_eq!(
            decoding,
            vec![tokens[0]],
            "one viewer recovery must not bypass today's frontier for every sibling"
        );
        assert!(
            tokens
                .iter()
                .skip(1)
                .all(|token| matches!(pipeline.jobs.get(token), Some(Job::ReadyProbe)))
        );
    }

    #[test]
    fn actual_viewer_recovery_admits_an_untried_alternative_at_the_next_free_slot() {
        let mut pipeline = pipeline(6);
        pipeline.config.probe_concurrency = 4;
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        let victim = *pipeline.feeds.active.keys().next().unwrap();
        let ordinary = pipeline.candidates["game"][4].clone();
        pipeline.feeds.enqueue(
            ordinary.clone(),
            pipeline.key(&ordinary),
            pipeline.owner(&pipeline.games[0]),
            Priority::Recheck,
            None,
            AT + 1,
        );
        let mut watched = pipeline.games[0].clone();
        watched.id = "watched".into();
        pipeline.games.push(watched);
        let mut alternative = pipeline.candidates["game"][5].clone();
        alternative.game_id = "watched".into();
        pipeline
            .candidates
            .insert("watched".into(), vec![alternative]);
        let choices = [sessions::Choice {
            id: "selected".into(),
            owner: "selected-owner".into(),
            playable: true,
            current: true,
            visible: true,
            recovery_ready: false,
            summary: json!({"id":"selected"}),
        }];
        pipeline.sessions.open(
            "viewer".into(),
            "watched".into(),
            false,
            None,
            None,
            None,
            &choices,
            AT,
        );
        let failure = Command::Session {
            session_id: "viewer".into(),
            generation: 0,
            candidate_id: None,
            next: false,
            ended: false,
            failure: true,
            retry: false,
            deferred: None,
        };
        pipeline.sessions.handle(&failure, &choices, AT + 1);
        assert_eq!(pipeline.sessions.recovery_claims(AT + 1).len(), 1);
        let mut waiting = Batch::default();
        pipeline.plan_probes(AT + 1, &mut waiting).unwrap();
        pipeline.pump_probes(AT + 1, &mut waiting).unwrap();
        assert!(
            waiting.cancel.is_empty(),
            "recovery must use a free slot, not erase an admitted turn"
        );
        pipeline
            .complete(
                victim,
                json!({"kind":"unavailable","reason":"upstream"}),
                AT + 2,
                &mut Batch::default(),
            )
            .unwrap();
        let mut admitted = Batch::default();
        pipeline.pump_probes(AT + 2, &mut admitted).unwrap();
        assert_eq!(
            admitted
                .launch
                .iter()
                .filter(|effect| matches!(effect, Effect::Verify { .. }))
                .count(),
            1
        );
        assert!(
            pipeline
                .feeds
                .active
                .values()
                .any(|job| job.candidate.game_id == "watched" && job.priority == Priority::Unknown)
        );
        assert!(
            pipeline
                .feeds
                .queue
                .iter()
                .any(|job| job.key == pipeline.key(&ordinary)),
            "ordinary maintenance retains its next turn"
        );
    }

    #[test]
    fn routine_watched_priorities_do_not_cancel_an_admitted_first_attempt() {
        for priority in [Priority::Retry, Priority::Forced] {
            let mut pipeline = pipeline(6);
            pipeline.config.probe_concurrency = 4;
            pipeline.sessions.open(
                "viewer".into(),
                "game".into(),
                true,
                None,
                None,
                None,
                &[],
                AT,
            );
            let mut initial = Batch::default();
            pipeline.plan_probes(AT, &mut initial).unwrap();
            pipeline.pump_probes(AT, &mut initial).unwrap();
            assert_eq!(pipeline.feeds.active.len(), 4);
            let candidate = pipeline.candidates["game"][4].clone();
            let key = pipeline.key(&candidate);
            let owner = pipeline.owner(&pipeline.games[0]);
            pipeline
                .feeds
                .enqueue(candidate, key, owner, priority, None, AT + 1);
            let mut next = Batch::default();
            pipeline.pump_probes(AT + 1, &mut next).unwrap();
            assert!(
                next.cancel.is_empty(),
                "routine {priority:?} must wait for a free turn: {:?}",
                next.cancel
            );
            assert!(next.launch.is_empty());
        }
    }

    #[test]
    fn staged_ready_first_attempt_keeps_its_admission_turn() {
        let mut pipeline = pipeline(4);
        pipeline.config.preparation_concurrency = Some(4);
        let mut initial = Batch::default();
        pipeline.plan_probes(AT, &mut initial).unwrap();
        pipeline.pump_probes(AT, &mut initial).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        for (index, token) in tokens.iter().take(3).enumerate() {
            if index == 2 {
                pipeline.feeds.active.get_mut(token).unwrap().priority = Priority::Forced;
            }
            pipeline
                .complete(
                    *token,
                    json!({"kind":"prepared"}),
                    AT + 10,
                    &mut Batch::default(),
                )
                .unwrap();
            pipeline
                .pump_probes(AT + 10, &mut Batch::default())
                .unwrap();
        }
        pipeline
            .complete(
                tokens[0],
                json!({"kind":"unavailable","reason":"playback"}),
                AT + 20,
                &mut Batch::default(),
            )
            .unwrap();
        pipeline
            .complete(tokens[0], Value::Null, AT + 21, &mut Batch::default())
            .unwrap();
        let mut next = Batch::default();
        pipeline.pump_probes(AT + 21, &mut next).unwrap();
        let decoding: Vec<_> = next
            .launch
            .iter()
            .filter_map(|effect| match effect {
                Effect::Verify { token, .. } => Some(*token),
                _ => None,
            })
            .collect();
        assert_eq!(
            decoding,
            vec![tokens[1]],
            "new bulk priority must not repeat priority selection after a fair preparation turn"
        );
    }

    #[test]
    fn motion_cannot_override_a_reserved_background_turn() {
        let mut pipeline = pipeline(2);
        pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
        pipeline.games[0].status = GameStatus::Pre;
        pipeline.games[0].date = Some(iso(AT + 86_400_000));
        pipeline.config.preparation_concurrency = Some(2);
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        assert_eq!(tokens.len(), 2);
        let recovery = BTreeMap::from([(pipeline.feeds.active[&tokens[0]].key.clone(), AT)]);
        let motion = json!({"status":"motion","bytes":92000,"frames":30,"spanMs":980,"decodeMs":35,"elapsedMs":100});
        for (token, screen) in [(tokens[0], motion), (tokens[1], Value::Null)] {
            pipeline
                .complete(
                    token,
                    json!({"kind":"prepared","screen":screen}),
                    AT + 100,
                    &mut Batch::default(),
                )
                .unwrap();
        }
        pipeline.feeds.decode_admissions = 1;
        let mut batch = Batch::default();
        let mut order = ProbeOrder::new(&pipeline, AT + 100);
        order.add(&pipeline.games[0], AT + 100, true, true);
        pipeline.pump_ready_probes(AT + 100, &order, &recovery, &mut batch);
        assert!(
            matches!(batch.launch.as_slice(), [Effect::Verify { token, .. }] if *token == tokens[1]),
            "the background route gets the next turn even though the recovery route has motion"
        );
    }

    #[test]
    fn screened_motion_breaks_a_same_game_tie_but_only_playback_can_publish() {
        let mut pipeline = pipeline(2);
        pipeline.config.preparation_concurrency = Some(2);
        pipeline.config.probe_concurrency = 1;
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        assert_eq!(tokens.len(), 2);
        let screen = json!({"status":"motion","bytes":300000,"frames":48,"spanMs":1958,"decodeMs":39,"elapsedMs":162});
        pipeline
            .complete(
                tokens[0],
                json!({"kind":"prepared"}),
                AT + 1,
                &mut Batch::default(),
            )
            .unwrap();
        pipeline
            .complete(
                tokens[1],
                json!({"kind":"prepared","screen":screen}),
                AT + 162,
                &mut Batch::default(),
            )
            .unwrap();
        let mut batch = Batch::default();
        pipeline.pump_probes(AT + 162, &mut batch).unwrap();
        assert!(
            matches!(batch.launch.as_slice(), [Effect::Verify {token, ..}] if *token == tokens[1])
        );
        assert!(pipeline.game_uncovered(&pipeline.games[0], AT + 162));
        pipeline.complete(tokens[1], json!({
            "kind":"playable","timings":{"path":"hls","decodeMs":2120},
            "proof":{"kind":"advancing-video","version":1,"startupMs":2120,"observedMs":2100,
            "mediaAdvanceMs":2100,"presentedFrames":54}
        }), AT + 2282, &mut Batch::default()).unwrap();
        assert!(pipeline.feeds.terminal.is_empty());
        pipeline
            .complete(tokens[1], Value::Null, AT + 2283, &mut Batch::default())
            .unwrap();
        assert!(!pipeline.game_uncovered(&pipeline.games[0], AT + 2283));
        assert_eq!(pipeline.feeds.recent[0]["timings"]["screen"], screen);
        assert_eq!(pipeline.feeds.recent[0]["timings"]["decodeMs"], 2120);
        pipeline
            .pump_probes(AT + 2284, &mut Batch::default())
            .unwrap();
        assert!(matches!(pipeline.jobs[&tokens[0]], Job::Probe));
    }

    #[test]
    fn staged_decode_result_waits_for_release_before_becoming_health() {
        let mut pipeline = pipeline(1);
        pipeline.config.preparation_concurrency = Some(1);
        let mut initial = Batch::default();
        pipeline.plan_probes(AT, &mut initial).unwrap();
        pipeline.pump_probes(AT, &mut initial).unwrap();
        let token = *pipeline.feeds.active.keys().next().unwrap();
        pipeline
            .complete(
                token,
                json!({"kind":"prepared"}),
                AT + 10,
                &mut Batch::default(),
            )
            .unwrap();
        pipeline
            .pump_probes(AT + 10, &mut Batch::default())
            .unwrap();
        let mut outcome = Batch::default();
        pipeline
            .complete(
                token,
                json!({"kind":"unavailable","reason":"playback"}),
                AT + 20,
                &mut outcome,
            )
            .unwrap();
        assert!(
            pipeline.feeds.terminal.is_empty(),
            "decode result cannot release ownership before cleanup"
        );
        assert!(outcome.launch.iter().any(|effect| matches!(effect, Effect::ReleaseVerification { token: released, .. } if *released == token)));
        pipeline
            .complete(token, Value::Null, AT + 30, &mut Batch::default())
            .unwrap();
        assert_eq!(pipeline.feeds.terminal.len(), 1);
        assert!(pipeline.feeds.active.is_empty());
    }

    #[test]
    fn staged_bulk_retry_waits_for_a_free_decoder_and_its_release_ack() {
        let mut pipeline = pipeline(6);
        pipeline.config.preparation_concurrency = Some(6);
        pipeline.config.probe_concurrency = 16;
        pipeline.sessions.open(
            "viewer".into(),
            "game".into(),
            true,
            None,
            None,
            None,
            &[],
            AT,
        );
        assert_eq!(pipeline.sessions.sessions.len(), 1);
        let mut initial = Batch::default();
        pipeline.plan_probes(AT, &mut initial).unwrap();
        pipeline.pump_probes(AT, &mut initial).unwrap();
        let tokens: Vec<_> = pipeline.feeds.active.keys().copied().collect();
        assert_eq!(tokens.len(), 6, "viewing limits decoders, not preparation");
        for token in tokens.iter().take(4) {
            pipeline
                .complete(
                    *token,
                    json!({"kind":"prepared"}),
                    AT + 10,
                    &mut Batch::default(),
                )
                .unwrap();
            pipeline
                .pump_probes(AT + 10, &mut Batch::default())
                .unwrap();
        }
        let recovery = tokens[4];
        pipeline.feeds.active.get_mut(&recovery).unwrap().priority = Priority::Forced;
        pipeline
            .complete(
                recovery,
                json!({"kind":"prepared"}),
                AT + 20,
                &mut Batch::default(),
            )
            .unwrap();
        let mut reclaimed = Batch::default();
        pipeline.pump_probes(AT + 20, &mut reclaimed).unwrap();
        assert_eq!(
            reclaimed.cancel.len(),
            0,
            "bulk retry must preserve an admitted decoder turn"
        );
        assert!(
            !reclaimed
                .launch
                .iter()
                .any(|effect| matches!(effect, Effect::Verify { .. }))
        );
        let victim = tokens[0];
        pipeline
            .complete(
                victim,
                json!({"kind":"unavailable","reason":"playback"}),
                AT + 21,
                &mut Batch::default(),
            )
            .unwrap();
        let mut awaiting_cleanup = Batch::default();
        pipeline
            .pump_probes(AT + 21, &mut awaiting_cleanup)
            .unwrap();
        assert!(
            awaiting_cleanup.cancel.is_empty(),
            "a pending release still owns decoder capacity"
        );
        pipeline
            .complete(victim, Value::Null, AT + 22, &mut Batch::default())
            .unwrap();
        let mut admitted = Batch::default();
        pipeline.pump_probes(AT + 22, &mut admitted).unwrap();
        assert!(
            admitted
                .launch
                .iter()
                .any(|effect| matches!(effect, Effect::Verify { token, .. } if *token == recovery))
        );
    }

    #[test]
    fn pumping_a_published_today_frontier_does_not_start_an_older_tomorrow_job() {
        let mut pipeline = pipeline(1);
        let mut tomorrow = pipeline.games[0].clone();
        tomorrow.id = "tomorrow".into();
        tomorrow.lifecycle = GameLifecycle::Scheduled;
        tomorrow.status = GameStatus::Pre;
        tomorrow.date = Some(iso(AT + 86_400_000));
        let mut candidate = pipeline.candidates["game"][0].clone();
        candidate.game_id = "tomorrow".into();
        let key = pipeline.key(&candidate);
        let owner = pipeline.owner(&tomorrow);
        pipeline.games.push(tomorrow);
        pipeline
            .candidates
            .insert("tomorrow".into(), vec![candidate.clone()]);
        pipeline
            .feeds
            .enqueue(candidate, key, owner, Priority::Unknown, None, AT);
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        assert!(pipeline.feeds.active.is_empty());
        assert_eq!(pipeline.feeds.queue[0].candidate.game_id, "tomorrow");
    }

    #[test]
    fn a_reclaimed_route_rejects_its_old_token_after_restart() {
        let mut pipeline = pipeline(20);
        pipeline.config.probe_concurrency = 4;
        pipeline.games[0].lifecycle = GameLifecycle::Unknown;
        pipeline.games[0].status = GameStatus::Unknown;
        let mut tomorrow = pipeline.games[0].clone();
        tomorrow.id = "tomorrow".into();
        tomorrow.lifecycle = GameLifecycle::Scheduled;
        tomorrow.status = GameStatus::Pre;
        tomorrow.date = Some(iso(AT + 86_400_000));
        pipeline.games.push(tomorrow);
        let future = pipeline.candidates["game"]
            .iter()
            .cloned()
            .map(|mut row| {
                row.id = format!("future-{}", row.id);
                row.game_id = "tomorrow".into();
                row
            })
            .collect();
        pipeline.candidates.insert("tomorrow".into(), future);
        let mut batch = Batch::default();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        assert_eq!(pipeline.feeds.active.len(), 4);
        for job in pipeline.feeds.active.values_mut() {
            job.active_phase = true;
        }
        let before = pipeline.feeds.active.clone();
        pipeline.games[0].lifecycle = GameLifecycle::Live;
        pipeline.games[0].status = GameStatus::In;
        batch = Batch::default();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        assert_eq!(
            batch.cancel.len(),
            3,
            "Live admission must reclaim three borrowed future slots"
        );
        let old_token = batch.cancel[0];
        let old = &before[&old_token];
        assert_eq!(pipeline.feeds.active.len(), 4);
        assert!(pipeline.feeds.active.contains_key(&old_token));
        let result = json!({"kind":"playable","proof":{"kind":"advancing-video","version":1,
            "startupMs":3000,"observedMs":2100,"mediaAdvanceMs":2100,"presentedFrames":50}});
        for token in batch.cancel.clone() {
            pipeline
                .complete(token, result.clone(), AT, &mut batch)
                .unwrap();
        }
        let queued = pipeline
            .feeds
            .queue
            .iter()
            .find(|job| job.key == old.key)
            .unwrap();
        assert_eq!(queued.queued_at, old.queued_at);
        assert_eq!(queued.priority, old.priority);
        assert_eq!(queued.incomplete_attempts, old.incomplete_attempts);
        assert_eq!(queued.expected_checked_at, old.expected_checked_at);
        assert_eq!(pipeline.feeds.completed, 0);
        pipeline.games[0].lifecycle = GameLifecycle::Unknown;
        pipeline.games[0].status = GameStatus::Unknown;
        batch = Batch::default();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        let successor = *pipeline
            .feeds
            .active
            .iter()
            .find(|(_, job)| job.key == old.key)
            .unwrap()
            .0;
        assert_ne!(successor, old_token);
        pipeline
            .complete(old_token, result.clone(), AT, &mut batch)
            .unwrap();
        assert!(pipeline.feeds.active.contains_key(&successor));
        assert_eq!(pipeline.feeds.completed, 0);
        assert!(!pipeline.feeds.playable(&old.key, AT));
        pipeline
            .complete(successor, result, AT, &mut batch)
            .unwrap();
        assert_eq!(pipeline.feeds.completed, 1);
        assert!(pipeline.feeds.playable(&old.key, AT));
    }

    #[test]
    fn a_full_tomorrow_queue_admits_a_new_scheduled_today_first_check() {
        for preserve_forced in [false, true] {
            let mut pipeline = pipeline(1);
            pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
            pipeline.games[0].status = GameStatus::Pre;
            pipeline.games[0].date = Some(iso(AT + 3 * 3_600_000));
            let today = pipeline.candidates.remove("game").unwrap();
            let today_key = pipeline.key(&today[0]);
            let mut tomorrow = pipeline.games[0].clone();
            tomorrow.id = "tomorrow".into();
            tomorrow.date = Some(iso(AT + 86_400_000));
            let owner = pipeline.owner(&tomorrow);
            pipeline.games.push(tomorrow);
            let future: Vec<_> = (0..256)
                .map(|index| {
                    let mut candidate = today[0].clone();
                    candidate.id = format!("future-{index}");
                    candidate.game_id = "tomorrow".into();
                    candidate.locator = CandidateLocator::Streameast {
                        channel_id: (index + 1000).to_string(),
                    };
                    candidate
                })
                .collect();
            pipeline
                .candidates
                .insert("tomorrow".into(), future.clone());
            for (index, candidate) in future.into_iter().enumerate() {
                let key = pipeline.key(&candidate);
                assert!(pipeline.feeds.enqueue(
                    candidate,
                    key,
                    owner.clone(),
                    if preserve_forced && index == 255 {
                        Priority::Forced
                    } else {
                        Priority::Unknown
                    },
                    None,
                    AT - 1000,
                ));
            }
            let queued = pipeline.feeds.queue.len();
            let forced = preserve_forced.then(|| pipeline.feeds.queue.last().unwrap().clone());
            pipeline.candidates.insert("game".into(), today);
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            assert!(
                pipeline.feeds.queue.iter().any(|job| job.key == today_key),
                "A full ineligible future queue must admit the scheduled-today frontier"
            );
            assert_eq!(pipeline.feeds.queue.len(), queued);
            assert_eq!(pipeline.feeds.completed, 0);
            if let Some(forced) = forced {
                let retained = pipeline
                    .feeds
                    .queue
                    .iter()
                    .find(|job| job.key == forced.key)
                    .unwrap();
                assert_eq!(retained.priority, Priority::Forced);
                assert_eq!(retained.queued_at, forced.queued_at);
                pipeline.pump_probes(AT, &mut batch).unwrap();
                let token = *pipeline.feeds.active.keys().next().unwrap();
                assert_eq!(pipeline.feeds.active[&token].key, forced.key);
                pipeline
                    .complete(
                        token,
                        json!({"kind":"unavailable","reason":"upstream"}),
                        AT,
                        &mut batch,
                    )
                    .unwrap();
            }
            pipeline.pump_probes(AT, &mut batch).unwrap();
            assert_eq!(
                pipeline.feeds.active.values().next().unwrap().key,
                today_key
            );
            assert!(pipeline.feeds.forced.is_empty());
        }
    }

    #[test]
    fn a_due_renewal_stays_selectable_during_the_next_first_attempt_turn() {
        for renewals in [1, feeds::QUEUE_LIMIT] {
            let mut pipeline = pipeline(renewals + 1);
            pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
            pipeline.games[0].status = GameStatus::Pre;
            pipeline.games[0].date = Some(iso(AT + 3 * 3_600_000));
            let rows = &pipeline.candidates["game"];
            let working_key = pipeline.key(&rows[0]);
            let first_key = pipeline.key(&rows[renewals]);
            let owner = pipeline.owner(&pipeline.games[0]);
            let checked_at = AT - verification_policy().working_recheck_ms;
            for candidate in &rows[..renewals] {
                pipeline.feeds.terminal.insert(
                    pipeline.key(candidate),
                    Terminal {
                        owner: owner.clone(),
                        outcome: TerminalOutcome::Playable {
                            checked_at,
                            proof: AdvancingVideo {
                                kind: ProofKind::AdvancingVideo,
                                version: 1,
                                startup_ms: 3000,
                                observed_ms: 2100,
                                media_advance_ms: 2100,
                                presented_frames: 50,
                            },
                            timings: None,
                        },
                    },
                );
            }
            pipeline.feeds.urgent_admissions = 3;
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            assert!(
                pipeline.feeds.queue.iter().any(|job| job.key == first_key),
                "Renewals must leave room for untried alternatives even at capacity"
            );
            pipeline.pump_probes(AT, &mut batch).unwrap();
            assert_eq!(
                pipeline.feeds.active.values().next().unwrap().key,
                first_key
            );
            let parked = pipeline
                .feeds
                .queue
                .iter()
                .find(|job| job.key == working_key)
                .unwrap();
            assert_eq!(parked.expected_checked_at, Some(checked_at));
            assert!(pipeline.feeds.playable(&working_key, AT - 1));
            assert!(pipeline.feeds.playable(&working_key, AT));
            assert!(pipeline.feeds.playable(&working_key, AT + 59_999));
            assert!(!pipeline.feeds.playable(&working_key, AT + 60_000));
        }
    }

    #[test]
    fn a_future_blocked_game_does_not_reduce_todays_admission_capacity() {
        let mut pipeline = pipeline(3);
        pipeline.config.probe_concurrency = 2;
        pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
        pipeline.games[0].status = GameStatus::Pre;
        let mut tomorrow = pipeline.games[0].clone();
        tomorrow.id = "tomorrow".into();
        tomorrow.date = Some(iso(AT + 86_400_000));
        pipeline.games.push(tomorrow);
        let mut candidate = pipeline.candidates["game"][0].clone();
        candidate.game_id = "tomorrow".into();
        pipeline
            .candidates
            .insert("tomorrow".into(), vec![candidate]);
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        assert_eq!(
            pipeline
                .feeds
                .queue
                .iter()
                .map(|job| job.candidate.game_id.as_str())
                .collect::<Vec<_>>(),
            vec!["game", "game"]
        );
    }

    #[test]
    fn retry_reservation_counts_only_frontier_admissible_jobs() {
        for parked in [false, true] {
            let mut pipeline = pipeline(2);
            pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
            pipeline.games[0].status = GameStatus::Pre;
            pipeline.games[0].date = Some(iso(AT + 20 * 60_000));
            let today = pipeline.candidates["game"][0].clone();
            let today_key = pipeline.key(&today);
            let today_owner = pipeline.owner(&pipeline.games[0]);
            let unknown = pipeline.candidates["game"][1].clone();
            let unknown_key = pipeline.key(&unknown);
            assert!(pipeline.feeds.enqueue(
                unknown,
                unknown_key.clone(),
                today_owner.clone(),
                Priority::Unknown,
                None,
                AT
            ));
            let mut other_game = pipeline.games[0].clone();
            other_game.id = "other".into();
            other_game.date = Some(iso(AT + if parked { 86_400_000 } else { 25 * 60_000 }));
            let other_owner = pipeline.owner(&other_game);
            pipeline.games.push(other_game);
            let mut other = today.clone();
            other.id = "other-retry".into();
            other.game_id = "other".into();
            other.locator = CandidateLocator::Streameast {
                channel_id: "999".into(),
            };
            let other_key = pipeline.key(&other);
            pipeline
                .candidates
                .insert("other".into(), vec![other.clone()]);
            for (candidate, owner) in [(today, today_owner), (other.clone(), other_owner.clone())] {
                let key = pipeline.key(&candidate);
                pipeline.feeds.deferred.insert(
                    key,
                    feeds::Deferred {
                        candidate,
                        owner,
                        since: AT - 30_000,
                        until: AT,
                        incomplete_attempts: 1,
                        reason: Some(MediaDeferralReason::Timeout),
                        phase: None,
                        timings: None,
                    },
                );
            }
            assert!(pipeline.feeds.enqueue(
                other,
                other_key.clone(),
                other_owner,
                Priority::Retry,
                None,
                AT
            ));
            pipeline.feeds.unknown_admissions = 3;
            let mut batch = Batch::default();
            pipeline.plan_probes(AT, &mut batch).unwrap();
            if parked {
                assert!(
                    pipeline
                        .feeds
                        .queue
                        .iter()
                        .any(|job| job.key == today_key && job.priority == Priority::Retry),
                    "A frontier-blocked retry must not claim the current day's reserved retry turn"
                );
                assert!(pipeline.feeds.queue.iter().any(|job| job.key == other_key));
            } else {
                assert!(
                    pipeline
                        .feeds
                        .queue
                        .iter()
                        .any(|job| job.key == unknown_key && job.priority == Priority::Unknown)
                );
            }
            pipeline.pump_probes(AT, &mut batch).unwrap();
            let running = pipeline.feeds.active.values().next().unwrap();
            assert_eq!(running.key, if parked { today_key } else { other_key });
            assert_eq!(running.priority, Priority::Retry);
            assert_eq!(running.incomplete_attempts, 1);
            assert_eq!(pipeline.feeds.completed, 0);
        }
    }

    #[test]
    fn a_due_retry_reserves_a_queued_turn_when_first_checks_fill_the_game_limit() {
        let mut pipeline = pipeline(6);
        let candidate = pipeline.candidates["game"][0].clone();
        let key = pipeline.key(&candidate);
        for row in &pipeline.candidates["game"][1..3] {
            pipeline.feeds.enqueue(
                row.clone(),
                pipeline.key(row),
                pipeline.owner(&pipeline.games[0]),
                Priority::Unknown,
                None,
                AT,
            );
        }
        pipeline.feeds.deferred.insert(
            key.clone(),
            feeds::Deferred {
                candidate,
                owner: pipeline.owner(&pipeline.games[0]),
                since: AT - 30_000,
                until: AT,
                incomplete_attempts: 1,
                reason: None,
                phase: None,
                timings: None,
            },
        );
        pipeline.feeds.unknown_admissions = 3;
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        assert!(
            pipeline
                .feeds
                .queue
                .iter()
                .any(|job| job.key == key && job.priority == Priority::Retry)
        );
        assert_eq!(
            pipeline
                .feeds
                .next(
                    &BTreeSet::from(["game".into()]),
                    &BTreeSet::new(),
                    &BTreeSet::new(),
                    &BTreeMap::new(),
                    |_| true,
                )
                .unwrap()
                .key,
            key
        );
    }

    #[test]
    fn newly_published_today_first_checks_precede_queued_tomorrow_alternatives() {
        let mut pipeline = pipeline(1);
        let today = pipeline.games[0].clone();
        let mut tomorrow = today.clone();
        tomorrow.id = "tomorrow".into();
        tomorrow.lifecycle = GameLifecycle::Scheduled;
        tomorrow.status = GameStatus::Pre;
        tomorrow.date = Some(iso(AT + 86_400_000));
        let mut candidate = pipeline.candidates["game"][0].clone();
        candidate.game_id = "tomorrow".into();
        let key = pipeline.key(&candidate);
        let owner = pipeline.owner(&tomorrow);
        pipeline.games.push(tomorrow);
        pipeline
            .candidates
            .insert("tomorrow".into(), vec![candidate.clone()]);
        pipeline
            .feeds
            .enqueue(candidate, key.clone(), owner, Priority::Unknown, None, AT);
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        assert!(pipeline.feeds.queue.iter().any(|job| job.key == key));
        assert!(
            pipeline
                .feeds
                .queue
                .iter()
                .any(|job| job.candidate.game_id == "game")
        );
        pipeline.pump_probes(AT, &mut Batch::default()).unwrap();
        assert_eq!(
            pipeline
                .feeds
                .active
                .values()
                .next()
                .unwrap()
                .candidate
                .game_id,
            "game"
        );
        assert_eq!(pipeline.feeds.queue[0].key, key);
    }

    #[test]
    fn first_pregame_admission_prefers_a_published_player_to_page_capture() {
        for minutes in [10, 150] {
            check_published_player_first(minutes);
        }
    }

    fn check_published_player_first(minutes: i64) {
        let mut pipeline = pipeline(2);
        let game = &mut pipeline.games[0];
        game.lifecycle = GameLifecycle::Scheduled;
        game.status = GameStatus::Pre;
        game.date = Some(iso(AT + minutes * 60_000));
        let rows = pipeline.candidates.get_mut("game").unwrap();
        rows[0].locator = CandidateLocator::EventPage {
            game_id: game.id.clone(),
            event_url: "https://example.com/event".into(),
            server_url: "https://example.com/server".into(),
        };
        rows[1].locator = CandidateLocator::Tvapp {
            game_id: game.id.clone(),
            event_url: "https://tvapp1.pk/watch/31954".into(),
            source: "ultra".into(),
            source_id: "31954".into(),
            stream_no: 1,
            kickoff: AT + minutes * 60_000,
            title: game.name.clone(),
            teams: ["Away".into(), "Home".into()],
            expected_event: None,
        };
        let mut batch = Batch::default();
        pipeline.plan_probes(AT, &mut batch).unwrap();
        pipeline.pump_probes(AT, &mut batch).unwrap();
        assert_eq!(
            pipeline.feeds.active.values().next().unwrap().candidate.id,
            "candidate-2"
        );
    }

    #[test]
    fn a_direct_first_feed_precedes_browser_only_games_at_the_same_urgency() {
        let mut pipeline = pipeline(1);
        let mut browser_game = pipeline.games[0].clone();
        browser_game.id = "browser-game".into();
        pipeline.games.insert(0, browser_game);
        let mut browser = pipeline.candidates["game"][0].clone();
        browser.game_id = "browser-game".into();
        browser.locator = CandidateLocator::EventPage {
            game_id: "browser-game".into(),
            event_url: "https://example.com/event".into(),
            server_url: "https://example.com/server".into(),
        };
        pipeline
            .candidates
            .insert("browser-game".into(), vec![browser]);
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        assert_eq!(
            pipeline
                .feeds
                .next(
                    &pipeline.demand(AT),
                    &BTreeSet::new(),
                    &BTreeSet::new(),
                    &BTreeMap::new(),
                    |_| true,
                )
                .unwrap()
                .candidate
                .game_id,
            "game"
        );
    }

    #[test]
    fn aliases_cover_their_source_without_displacing_a_distinct_ppv_first_check() {
        let mut pipeline = pipeline(2);
        pipeline.config.probe_concurrency = 2;
        for id in ["alias", "ppv"] {
            pipeline.config.sources.push(
                serde_json::from_value(
                    json!({"id":id,"url":"https://example.com","family":"fixture"}),
                )
                .unwrap(),
            );
        }
        let mut alias = pipeline.candidates["game"][0].clone();
        alias.id = "z-alias".into();
        alias.source_ids = vec!["alias".into()];
        let mut sibling = alias.clone();
        sibling.id = "z-alias-5".into();
        sibling.locator = CandidateLocator::Streameast {
            channel_id: "5".into(),
        };
        let mut ppv = alias.clone();
        ppv.id = "z-ppv".into();
        ppv.source_ids = vec!["ppv".into()];
        ppv.locator = CandidateLocator::Streameast {
            channel_id: "9".into(),
        };
        pipeline
            .candidates
            .get_mut("game")
            .unwrap()
            .extend([alias, sibling, ppv]);
        pipeline.plan_probes(AT, &mut Batch::default()).unwrap();
        let ids: Vec<_> = pipeline
            .feeds
            .queue
            .iter()
            .map(|job| job.candidate.id.as_str())
            .collect();
        assert_eq!(ids, vec!["candidate-1", "z-ppv"]);
    }
}
