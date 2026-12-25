use super::*;
use sources::{BACKGROUND_DETAILS, DETAIL_CAPACITY, URGENT_DETAILS};

#[cfg(test)]
thread_local! {
    static DETAIL_GAME_LOOKUPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static DETAIL_NEED_COUNTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static DETAIL_INPUT_REFRESHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static VERSION_HASHES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static DETAIL_PLAN_REBUILDS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

enum ListingPublicationState {
    Failed,
    Partial,
    Complete { at: i64, renewed: bool },
}

struct PreparedDetail {
    value: Value,
    observation: Option<Value>,
    next: i64,
    unchanged: bool,
}

struct PreparedListing {
    id: String,
    attempt: Value,
    observations: Vec<Value>,
    bindings: Vec<Value>,
    cooldown: Option<(String, i64)>,
    forced_details: Vec<String>,
    state: ListingPublicationState,
}

impl Pipeline {
    fn listing_schedule(&mut self, at: i64) -> domain::DiscoverySchedule {
        let day = domain::feed_calendar_day(at);
        if day.is_none() || self.sources.listing_day != day {
            // Scheduled games enter the feed window at Chicago midnight. Live and undated games can change eligibility within a day.
            self.sources.listing_games = self
                .games
                .iter()
                .enumerate()
                .filter(|(_, game)| {
                    game.lifecycle != GameLifecycle::Scheduled || domain::feed_eligible(game, at)
                })
                .map(|(index, _)| index)
                .collect();
            self.sources.listing_day = day;
        }
        let games = self
            .sources
            .listing_games
            .iter()
            .map(|&index| &self.games[index]);
        domain::DiscoverySchedule::with_coverage(games, at, |game| {
            self.schedule_fresh(game, at) && self.game_uncovered(game, at)
        })
    }

    pub(super) fn reserve_listing_hosts(
        &mut self,
        at: i64,
        explicit: bool,
    ) -> Result<Vec<usize>, String> {
        let schedule = self.listing_schedule(at);
        Ok(self.sources.reserve_listings(
            &self.config.sources,
            self.store.typed_source_attempts()?.as_ref(),
            self.store.observations()?.as_ref(),
            &sources::ListingPlan {
                games: &self.games,
                at,
                explicit,
                schedule,
            },
        ))
    }
    pub(super) fn live_rollover_game(&self, observation: &Observation, at: i64) -> Option<&Game> {
        if at - observation.observed_at <= domain::ACTIVE_DISCOVERY_MS
            || observation.kickoff.is_none()
            || !self
                .config
                .sources
                .iter()
                .any(|source| source.id == observation.source_id && source.family == "vipbox")
        {
            return None;
        }
        let matched = self.match_observation(observation, at, true);
        self.games.iter().find(|game| {
            matched.game_id() == Some(game.id.as_str())
                && game.lifecycle == GameLifecycle::Live
                && game.final_observed_at.is_none()
                && self.schedule_fresh(game, at)
                && game.kickoff() == observation.kickoff
        })
    }
    pub(super) fn plan_sources(
        &mut self,
        at: i64,
        explicit: bool,
        batch: &mut Batch,
    ) -> Result<(), String> {
        if !self.discovery_enabled {
            return Ok(());
        }
        let due = self.reserve_listing_hosts(at, explicit)?;
        for (position, &index) in due.iter().enumerate() {
            if !self.sources.has_listing_capacity() {
                break;
            }
            let source = &self.config.sources[index];
            if !self.sources.listing_family_available(source) {
                continue;
            }
            let indices: Vec<_> = due[position..]
                .iter()
                .copied()
                .filter(|&index| {
                    let other = &self.config.sources[index];
                    other.url == source.url && other.family == source.family
                })
                .collect();
            let sources = indices
                .iter()
                .map(|&i| self.config.sources[i].clone())
                .collect();
            let token = self.token(0);
            self.jobs.insert(token, Job::Listing { indices });
            self.sources
                .listings
                .insert(token, self.config.sources[index].clone());
            self.sources.last_discovery = Some(at);
            batch.launch.push(Effect::Listing { token, sources, at });
        }
        if self.sources.listings.is_empty() {
            self.discovery_enabled = false;
            self.sources.pending_listing_hosts.clear();
        }
        Ok(())
    }

    pub(super) fn accept_listings(
        &mut self,
        results: impl IntoIterator<Item = (usize, Value)>,
        at: i64,
    ) -> Result<(), String> {
        let schedule = self.listing_schedule(at);
        let listings = results
            .into_iter()
            .map(|(index, result)| {
                let source = self
                    .config
                    .sources
                    .get(index)
                    .ok_or("missing listing source")?;
                self.prepare_listing(source, result, at, &schedule)
            })
            .collect::<Result<Vec<_>, String>>()?;

        // A shared fetch advances all of its source scopes in the same commit.
        self.store
            .save_listing_batch(listings.iter().map(|row| store::ListingWrite {
                id: &row.id,
                attempt: &row.attempt,
                observations: &row.observations,
                bindings: &row.bindings,
            }))?;
        if !self.schedule_dirty
            && self.sessions.sessions.is_empty()
            && self.feeds.shared_attempts()
                >= self
                    .config
                    .preparation_concurrency
                    .unwrap_or(self.config.probe_concurrency)
            && !matches!(self.sources.publication, Some(ListingPublication::By(_)))
        {
            // Reads and worker completions always publish first. A changed active route also needs a timer.
            self.sources.publication = Some(if self.listing_can_wait(&listings) {
                ListingPublication::OnDemand
            } else {
                ListingPublication::By(at + sources::LISTING_BURST_MS)
            });
        }
        for listing in listings {
            self.revision += 1;
            if let Some((host, until)) = listing.cooldown {
                self.sources.host_cooldowns.insert(host, until);
            }
            match listing.state {
                ListingPublicationState::Failed => continue,
                ListingPublicationState::Partial => (),
                ListingPublicationState::Complete { at, .. } => {
                    self.sources.source_times.insert(listing.id, at);
                }
            }
            self.sources.forced_details.extend(listing.forced_details);
            self.sources.detail_admissions = 0;
            self.sources.invalidate_detail_inputs();
            self.sources.projection_dirty = true;
        }
        Ok(())
    }

    fn prepare_listing(
        &self,
        source: &Source,
        mut result: Value,
        at: i64,
        schedule: &domain::DiscoverySchedule,
    ) -> Result<PreparedListing, String> {
        let prior = self.store.typed_source_attempts()?.get(&source.id).cloned();
        let prior = prior.as_ref();
        if let Some(message) = sources::error_message(&result) {
            let delay = result["retryAfterMs"]
                .as_i64()
                .unwrap_or(0)
                .max(sources::SOURCE_REFRESH_MS);
            let failure = sources::failure(&message);
            return Ok(PreparedListing {
                id: source.id.clone(),
                attempt: json!({
                    "at":at, "outcome":"failed", "failure":failure, "count":0,
                    "failures":prior.and_then(|prior|prior.failures).unwrap_or(0)+1,
                    "parserVersion":source.parser_version.unwrap_or(3), "nextEligibleAt":at+delay
                }),
                observations: Vec::new(),
                bindings: Vec::new(),
                cooldown: (failure == SourceFailure::RateLimited)
                    .then(|| (sources::host(&source.url), at + delay)),
                forced_details: Vec::new(),
                state: ListingPublicationState::Failed,
            });
        }
        let mut cooldown = None;
        let mut observations: Vec<Observation> = serde_json::from_value(
            result
                .get_mut("observations")
                .map(Value::take)
                .unwrap_or_default(),
        )
        .map_err(|error| error.to_string())?;
        let observed_at = result["at"].as_i64().unwrap_or(at);
        let count = observations.len();
        let previous = self.store.observations()?;
        let bindings = self.store.source_event_bindings()?;
        let finished =
            matching::FinishedGameMatcher::with_preparation(Arc::clone(&self.game_preparation));
        let mut accepted = Vec::new();
        let mut accepted_observations = Vec::new();
        let mut new_bindings = Vec::new();
        for observation in &mut observations {
            if observation.kickoff.is_none()
                && let Some(prior) = previous.get(&observation.id).filter(|prior| {
                    prior.source_id == observation.source_id
                        && prior.url == observation.url
                        && prior.league == observation.league
                        && prior.sport == observation.sport
                        && prior.event_ref == observation.event_ref
                        && same_teams(prior.teams.as_ref(), observation.teams.as_ref())
                })
            {
                let result = self.match_observation(prior, at, true);
                if let Some(game) = result
                    .game_id()
                    .and_then(|id| self.games.iter().find(|game| game.id == id))
                    && prior.kickoff.is_some()
                    && game.lifecycle == GameLifecycle::Live
                    && self.schedule_fresh(game, at)
                {
                    observation.kickoff = prior.kickoff;
                    observation.raw_time = prior.raw_time.clone();
                    observation.kickoff_lineage = prior.kickoff_lineage.clone().or_else(|| {
                        Some(crate::types::KickoffLineage {
                            observed_at: prior.observed_at,
                            raw_time: prior.raw_time.clone(),
                        })
                    });
                }
            }
            if finished.finished_game_id(observation, at, None).is_some()
                || finished
                    .finished_bound_event(observation, &observation.id, &bindings)
                    .is_some()
            {
                continue;
            }
            if observation.kickoff.is_none()
                && observation.observed_at <= at + 60_000
                && at - observation.observed_at <= domain::ACTIVE_DISCOVERY_MS
                && let (Some(league), Some(teams), Some(prior)) = (
                    observation.league,
                    observation.teams.as_ref(),
                    previous.get(&observation.id).filter(|prior| {
                        prior.source_id == observation.source_id
                            && prior.url == observation.url
                            && prior.league == observation.league
                            && prior.sport == observation.sport
                            && prior.event_ref == observation.event_ref
                            && prior.kickoff.is_some()
                            && same_teams(prior.teams.as_ref(), observation.teams.as_ref())
                    }),
                )
                && let Some(game_id) = finished.finished_game_id(prior, at, None)
            {
                let binding = SourceEventBinding {
                    source_id: observation.source_id.clone(),
                    event_id: observation.id.clone(),
                    url: observation.url.clone(),
                    league,
                    teams: teams.clone(),
                    game_id,
                    observed_at: at,
                };
                if finished
                    .finished_bound_event(
                        observation,
                        &observation.id,
                        std::slice::from_ref(&binding),
                    )
                    .is_some()
                {
                    new_bindings.push(json!(binding));
                    continue;
                }
            }
            let result = self.match_observation(observation, at, false);
            if let (Some(league), Some(teams), Some(game_id)) =
                (observation.league, &observation.teams, result.game_id())
                && let Some(game) = self.games.iter().find(|game| game.id == game_id)
                && self.schedule_fresh(game, at)
                && (observation.kickoff.is_some() && game.lifecycle == GameLifecycle::Live
                    || observation.source_id == "sportsurge" && observation.kickoff.is_none())
            {
                new_bindings.push(json!(SourceEventBinding {
                    source_id: observation.source_id.clone(),
                    event_id: observation.id.clone(),
                    url: observation.url.clone(),
                    league,
                    teams: teams.clone(),
                    game_id: game_id.into(),
                    observed_at: at
                }));
            }
            accepted.push(json!({"observation":observation,"result":result}));
            accepted_observations.push(&*observation);
        }
        let outcome = result["outcome"].as_str().unwrap_or("parsed");
        let partial = result.get("partial").filter(|value| value.is_object());
        let failures = if partial.is_some() || outcome == "parser-changed" {
            prior.and_then(|prior| prior.failures).unwrap_or(0) + 1
        } else if outcome == "unsupported" {
            prior.and_then(|prior| prior.failures).unwrap_or(0)
        } else {
            0
        };
        let next = if let Some(partial) = partial {
            let next = domain::retry_deadline(
                at,
                partial["retryAfterMs"].as_i64().unwrap_or(0),
                sources::SOURCE_REFRESH_MS,
            );
            if sources::failure(partial["failure"].as_str().unwrap_or_default())
                == SourceFailure::RateLimited
            {
                cooldown = Some((sources::host(&source.url), next));
            }
            next
        } else if outcome == "unsupported" {
            9_007_199_254_740_991
        } else if outcome == "parser-changed" {
            at + sources::SOURCE_REFRESH_MS
        } else {
            let leagues = if source.leagues.is_empty() {
                self.games.iter().map(|game| game.league).collect()
            } else {
                source.leagues.clone()
            };
            schedule.deadline(observed_at, accepted_observations.iter().copied(), &leagues)
        };
        let mut attempt = json!({"at":observed_at,"outcome":if partial.is_some(){"failed"}else{outcome},"count":count,"failures":failures,"nextEligibleAt":next,"parserVersion":source.parser_version.unwrap_or(3)});
        if let Some(partial) = partial {
            attempt["failure"] = json!(sources::failure(
                partial["failure"].as_str().unwrap_or("request-failed")
            ));
        }
        let mut forced_details = Vec::new();
        let mut renewed = false;
        if partial.is_none() && matches!(outcome, "parsed" | "empty") {
            let upgraded = prior.is_some_and(|prior| {
                prior.parser_version != Some(source.parser_version.unwrap_or(3))
            });
            let changed: BTreeSet<_> = result
                .get("changedDetails")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            // Parser upgrades still queue detail retries. Only changed evidence needs to interrupt a full queue.
            if changed.is_empty()
                && outcome == "parsed"
                && count > 0
                && accepted.len() == count
                && let Some(prior) = prior
                    .filter(|p| p.outcome == SourceOutcome::Parsed && p.count == Some(count as u64))
                && observed_at >= prior.at
                && observed_at <= at + 60_000
                && at.saturating_sub(prior.at) < domain::ACTIVE_DISCOVERY_MS
            {
                renewed = previous.same_listing(
                    &source.id,
                    prior.at,
                    observed_at,
                    &accepted_observations,
                );
            }
            if upgraded || !changed.is_empty() {
                forced_details.extend(
                    accepted_observations
                        .iter()
                        .filter(|row| upgraded || changed.contains(row.id.as_str()))
                        .map(|row| row.id.clone()),
                );
            }
        }
        Ok(PreparedListing {
            id: source.id.clone(),
            attempt,
            observations: accepted,
            bindings: new_bindings,
            cooldown,
            forced_details,
            state: if partial.is_some() {
                ListingPublicationState::Partial
            } else {
                ListingPublicationState::Complete {
                    at: observed_at,
                    renewed,
                }
            },
        })
    }

    fn listing_can_wait(&self, listings: &[PreparedListing]) -> bool {
        self.sources.details.len() == DETAIL_CAPACITY
            && self.detail_occupancy(&self.sources.detail_plan_urgent)
                == (URGENT_DETAILS, BACKGROUND_DETAILS)
            && listings.iter().all(|listing| {
                matches!(
                    listing.state,
                    ListingPublicationState::Complete { renewed: true, .. }
                ) || !self
                    .feeds
                    .active
                    .values()
                    .any(|job| job.candidate.source_ids.contains(&listing.id))
                    && !self
                        .sources
                        .details
                        .values()
                        .any(|(row, _)| row.source_id == listing.id)
            })
    }

    fn detail_occupancy(&self, urgent: &BTreeSet<String>) -> (usize, usize) {
        let mut live = 0;
        let mut background = 0;
        for (token, (_, game_id)) in &self.sources.details {
            if matches!(self.jobs.get(token), Some(Job::Cancelled)) {
                continue;
            }
            if urgent.contains(game_id) {
                live += 1;
            } else {
                background += 1;
            }
        }
        (live, background)
    }

    fn reclaim_detail_capacity(
        &mut self,
        waiting: &[(Observation, String)],
        urgent: &BTreeSet<String>,
        at: i64,
        batch: &mut Batch,
    ) {
        let mut active: Vec<_> = self
            .sources
            .details
            .iter()
            .filter(|(token, _)| !matches!(self.jobs.get(token), Some(Job::Cancelled)))
            .map(|(token, (observation, game_id))| {
                (
                    *token,
                    sources::host(&observation.url),
                    urgent.contains(game_id),
                )
            })
            .collect();
        let mut hosts = std::collections::HashMap::<String, usize>::new();
        for (_, host, _) in &active {
            *hosts.entry(host.clone()).or_default() += 1;
        }
        let mut urgent_count = active.iter().filter(|(_, _, urgent)| *urgent).count();
        let mut background_count = active.len() - urgent_count;
        for lane in [true, false] {
            let reservation = if lane {
                URGENT_DETAILS
            } else {
                BACKGROUND_DETAILS
            };
            let other_reservation = DETAIL_CAPACITY - reservation;
            for (observation, game_id) in waiting {
                if urgent.contains(game_id) != lane {
                    continue;
                }
                let own_count = if lane { urgent_count } else { background_count };
                if own_count >= reservation {
                    break;
                }
                let host = sources::host(&observation.url);
                if self.sources.host_retry_at(&observation.url) > at
                    || self.sources.pending_listing_hosts.contains(&host)
                    || self
                        .sources
                        .listings
                        .values()
                        .any(|source| sources::host(&source.url) == host)
                    || self
                        .sources
                        .details
                        .values()
                        .any(|(active, _)| active.id == observation.id)
                {
                    continue;
                }
                let host_full = hosts.get(&host).copied().unwrap_or(0) >= 2;
                if host_full || urgent_count + background_count >= DETAIL_CAPACITY {
                    let other_count = if lane { background_count } else { urgent_count };
                    if other_count <= other_reservation {
                        continue;
                    }
                    let victim = active
                        .iter()
                        .enumerate()
                        .filter(|(_, (_, active_host, active_lane))| {
                            *active_lane != lane && (!host_full || active_host == &host)
                        })
                        .max_by_key(|(_, (token, _, _))| *token)
                        .map(|(index, _)| index);
                    let Some(index) = victim else { continue };
                    let (token, victim_host, victim_urgent) = active.remove(index);
                    *hosts.get_mut(&victim_host).expect("active host counted") -= 1;
                    if victim_urgent {
                        urgent_count -= 1;
                    } else {
                        background_count -= 1;
                    }
                    self.jobs.insert(token, Job::Cancelled);
                    batch.cancel.push(token);
                    self.revision += 1;
                }
                *hosts.entry(host).or_default() += 1;
                if lane {
                    urgent_count += 1;
                } else {
                    background_count += 1;
                }
            }
        }
    }

    pub(super) fn plan_details(&mut self, at: i64, batch: &mut Batch) -> Result<(), String> {
        if !self.resolution_enabled || self.sources.detail_admissions >= 80 {
            return Ok(());
        }
        let uncovered = self.uncovered_feed_games(at);
        let urgent: BTreeSet<_> = self
            .games
            .iter()
            .filter(|game| feeds::in_first_check_window(game, at) && uncovered.contains(&game.id))
            .map(|game| game.id.clone())
            .collect();
        let full = self.sources.details.len() >= DETAIL_CAPACITY;
        if full
            && (urgent.is_empty()
                || self.detail_occupancy(&urgent) == (URGENT_DETAILS, BACKGROUND_DETAILS))
        {
            return Ok(());
        }
        let data_version = self.store.data_version()?;
        let revision = self.store.detail_input_revision();
        if self.sources.detail_inputs.as_ref().is_some_and(|inputs| {
            inputs.data_version != data_version || inputs.revision != revision
        }) {
            self.sources.invalidate_detail_inputs();
        }
        let fresh: BTreeSet<_> = self
            .games
            .iter()
            .filter(|game| self.feed_game(game, at))
            .map(|game| game.id.clone())
            .collect();
        let capacity_changed = self.sources.detail_plan_active != self.sources.details.len();
        let urgent_changed = self.sources.detail_plan_urgent != urgent;
        let listing_hosts: BTreeSet<_> = self
            .sources
            .pending_listing_hosts
            .iter()
            .cloned()
            .chain(
                self.sources
                    .listings
                    .values()
                    .map(|source| sources::host(&source.url)),
            )
            .collect();
        let listing_hosts_changed = self.sources.detail_plan_listing_hosts != listing_hosts;
        let urgency_crossed = self
            .sources
            .detail_plan_urgency_at
            .is_some_and(|deadline| deadline <= at);
        let deadline_crossed =
            self.sources.detail_plan_at < at
                && (self
                    .source_wakes
                    .range((
                        std::ops::Bound::Excluded(self.sources.detail_plan_at),
                        std::ops::Bound::Included(at),
                    ))
                    .next()
                    .is_some()
                    || self.sources.host_cooldowns.values().any(|deadline| {
                        *deadline > self.sources.detail_plan_at && *deadline <= at
                    })
                    || self
                        .sources
                        .detail_plan_retry_at
                        .is_some_and(|retry_at| retry_at <= at));
        let fresh_changed = self.sources.detail_plan_fresh != fresh;
        if full
            && !capacity_changed
            && !urgent_changed
            && !listing_hosts_changed
            && !urgency_crossed
            && !deadline_crossed
            && !fresh_changed
            && self.sources.detail_inputs.is_some()
        {
            return Ok(());
        }
        if capacity_changed
            || urgent_changed
            || fresh_changed
            || listing_hosts_changed
            || urgency_crossed
            || deadline_crossed
            || at < self.sources.detail_plan_at
        {
            self.sources.detail_waiting = None;
            self.sources.detail_plan_fresh = fresh;
        }
        if self.sources.detail_waiting.is_none() {
            #[cfg(test)]
            DETAIL_PLAN_REBUILDS.set(DETAIL_PLAN_REBUILDS.get() + 1);
            let observations = self.store.observations()?;
            let details = self.store.detail_evidence()?;
            #[cfg(test)]
            if self.sources.detail_inputs.is_none() {
                DETAIL_INPUT_REFRESHES.set(DETAIL_INPUT_REFRESHES.get() + 1);
            }
            self.sources.detail_inputs = Some(sources::DetailInputs {
                data_version,
                revision,
            });
            let mut need_by_game = std::collections::HashMap::new();
            let demand = self.demand(at);
            let mut ranked = Vec::new();
            let mut next_retry_at = None;
            let sources: std::collections::HashMap<_, _> = self
                .config
                .sources
                .iter()
                .map(|source| (source.id.as_str(), source))
                .collect();
            // Ambiguous matches keep schedule order even when their candidate IDs arrive in another order.
            let fresh_games: std::collections::HashMap<_, _> = self
                .games
                .iter()
                .enumerate()
                .filter(|(_, game)| self.sources.detail_plan_fresh.contains(&game.id))
                .map(|(index, game)| (game.id.as_str(), (index, game)))
                .collect();
            for shared in observations.shared() {
                let observation = shared.as_ref();
                let Some(source) = sources.get(observation.source_id.as_str()) else {
                    continue;
                };
                let expired = matching::stale(
                    observation,
                    at,
                    self.observation_deadlines.get(&observation.id).copied(),
                );
                if source.kind == Some(crate::types::SourceKind::BrowserCatalog)
                    || expired && (source.family != "vipbox" || observation.kickoff.is_none())
                    || self.sources.host_retry_at(&observation.url) > at
                    || self.sources.details.values().any(|(active, _)| {
                        active.id == observation.id
                            && sources::detail_generation(active)
                                == sources::detail_generation(observation)
                    })
                {
                    continue;
                }
                let current = if expired {
                    None
                } else {
                    let result = self.match_observation(observation, at, false);
                    matching::detail_candidate_game_ids(&result)
                        .iter()
                        .filter_map(|id| {
                            #[cfg(test)]
                            DETAIL_GAME_LOOKUPS.set(DETAIL_GAME_LOOKUPS.get() + 1);
                            fresh_games.get(id.as_str()).copied()
                        })
                        .min_by_key(|(order, _)| *order)
                        .map(|(_, game)| game)
                };
                let Some(game) = current.or_else(|| self.live_rollover_game(observation, at))
                else {
                    continue;
                };
                let prior = details.shared_get(&observation.id);
                let deadline = prior
                    .map(|prior| {
                        let inferred_polling = (prior.polling.is_none()
                            && matches!(
                                prior.result,
                                DetailOutcome::Unresolved {
                                    reason: MissingPlayerReason::NoCompatibleMedia,
                                    ..
                                }
                            ))
                        .then(|| {
                            domain::detail_polling(
                                Some(prior),
                                observation,
                                prior.players(),
                                Some(game),
                            )
                        });
                        prior.polling.as_ref().or(inferred_polling.as_ref()).map_or(
                            prior.next_eligible_at,
                            |polling| {
                                domain::detail_deadline(
                                    prior.at,
                                    polling,
                                    Some(game),
                                    at,
                                    !prior.players().is_empty(),
                                    uncovered.contains(&game.id),
                                )
                            },
                        )
                    })
                    .unwrap_or(0);
                if prior.is_some_and(|prior| {
                    self.sources.detail_matches.matches(shared, prior)
                        && prior
                            .event
                            .as_ref()
                            .is_none_or(|event| event.game_id == game.id && event.date == game.date)
                        && deadline > at
                }) && !self.sources.forced_details.contains(&observation.id)
                {
                    next_retry_at =
                        Some(next_retry_at.map_or(deadline, |next: i64| next.min(deadline)));
                    continue;
                }
                let need = *need_by_game.entry(game.id.as_str()).or_insert_with(|| {
                    #[cfg(test)]
                    DETAIL_NEED_COUNTS.set(DETAIL_NEED_COUNTS.get() + 1);
                    self.candidates.get(&game.id).map_or(0, |rows| {
                        rows.iter()
                            .filter(|candidate| self.feeds.playable(&self.key(candidate), at))
                            .map(|candidate| self.key(candidate))
                            .collect::<BTreeSet<_>>()
                            .len()
                    }) < verification_policy().working_feeds_per_game
                });
                ranked.push((
                    !need,
                    !demand.contains(&game.id),
                    urgency(game, at),
                    game.kickoff().unwrap_or(i64::MAX),
                    if source.family == "ppv" {
                        0
                    } else if source.id == "sportsurge" {
                        1
                    } else {
                        2
                    },
                    observation.clone(),
                    game.id.clone(),
                ));
            }
            ranked.sort_by_key(|row| (row.0, row.1, row.2, row.3, row.4));
            self.sources.detail_plan_at = at;
            self.sources.detail_plan_retry_at = next_retry_at;
            self.sources.detail_plan_urgency_at = self
                .games
                .iter()
                .filter(|game| game.lifecycle == GameLifecycle::Scheduled)
                .filter_map(Game::kickoff)
                .map(feeds::scheduled_priority)
                .flat_map(|window| [*window.start(), window.end().saturating_add(1)])
                .filter(|deadline| *deadline > at)
                .min();
            self.sources.detail_plan_listing_hosts = listing_hosts;
            self.sources.detail_waiting = Some(
                ranked
                    .into_iter()
                    .map(|(_, _, _, _, _, observation, game_id)| (observation, game_id))
                    .collect(),
            );
        }
        let mut waiting = self.sources.detail_waiting.take().unwrap_or_default();
        self.reclaim_detail_capacity(&waiting, &urgent, at, batch);
        while self.sources.details.len() < DETAIL_CAPACITY
            && self.sources.detail_admissions < 80
            && !waiting.is_empty()
        {
            let split = waiting.len().min(20);
            let offset = if waiting.len() > split {
                self.sources.detail_cursor % (waiting.len() - split)
            } else {
                0
            };
            let foreground = 0..split;
            let background = (split + offset..waiting.len()).chain(split..split + offset);
            let ordered: Vec<_> = if self.sources.detail_admissions % 4 == 3 {
                background.chain(foreground).collect()
            } else {
                foreground.chain(background).collect()
            };
            let (urgent_active, background_active) = self.detail_occupancy(&urgent);
            let urgent_ready = waiting.iter().any(|(observation, game_id)| {
                urgent.contains(game_id) && self.sources.detail_available(observation, at)
            });
            let background_ready = waiting.iter().any(|(observation, game_id)| {
                !urgent.contains(game_id) && self.sources.detail_available(observation, at)
            });
            let preferred = if urgent_ready && urgent_active < URGENT_DETAILS {
                Some(true)
            } else if background_ready && background_active < BACKGROUND_DETAILS {
                Some(false)
            } else {
                None
            };
            let Some(index) = ordered.into_iter().find(|index| {
                preferred.is_none_or(|lane| urgent.contains(&waiting[*index].1) == lane)
                    && self.sources.detail_available(&waiting[*index].0, at)
            }) else {
                break;
            };
            if index >= split {
                self.sources.detail_cursor += 1;
            }
            let (observation, game_id) = waiting.remove(index);
            let token = self.token(0);
            self.sources.detail_admissions += 1;
            self.sources.forced_details.remove(&observation.id);
            self.sources
                .details
                .insert(token, (observation.clone(), game_id.clone()));
            self.jobs.insert(
                token,
                Job::Detail {
                    observation: observation.clone(),
                    game_id: game_id.clone(),
                },
            );
            batch.launch.push(Effect::Detail {
                token,
                observation: json!(observation),
                game_id,
                at,
            });
        }
        self.sources.detail_plan_active = self.sources.details.len();
        self.sources.detail_plan_urgent = urgent;
        self.sources.detail_waiting = Some(waiting);
        Ok(())
    }

    pub(super) fn accept_detail(
        &mut self,
        original: Observation,
        game_id: String,
        result: Value,
        at: i64,
    ) -> Result<(), String> {
        self.accept_details([(original, game_id, result)], at)
    }

    pub(super) fn accept_details(
        &mut self,
        results: impl IntoIterator<Item = (Observation, String, Value)>,
        at: i64,
    ) -> Result<(), String> {
        if self
            .sources
            .detail_inputs
            .as_ref()
            .is_some_and(|inputs| inputs.revision != self.store.detail_input_revision())
        {
            self.sources.invalidate_detail_inputs();
        }
        let mut rows = Vec::new();
        for (original, game_id, result) in results {
            if let Some(row) = self.prepare_detail(original, game_id, result, at)? {
                rows.push(row);
            }
        }
        if rows.is_empty() {
            return Ok(());
        }
        self.store.save_detail_rows(
            rows.iter()
                .map(|row| (&row.value, row.observation.as_ref())),
        )?;
        // Admitted rows have already left the ranking. Keep the rest in order until a retry is due.
        if self.sources.detail_plan_active == self.sources.details.len() + rows.len()
            && rows.iter().all(|row| row.unchanged)
        {
            self.sources.detail_plan_active = self.sources.details.len();
            self.sources.detail_plan_retry_at = rows
                .iter()
                .map(|row| row.next)
                .chain(self.sources.detail_plan_retry_at)
                .min();
        } else {
            self.sources.detail_waiting = None;
        }
        if let Some(inputs) = &mut self.sources.detail_inputs {
            inputs.revision = self.store.detail_input_revision();
        }
        self.revision += rows.len() as u64;
        self.sources.projection_dirty = true;
        Ok(())
    }

    fn prepare_detail(
        &mut self,
        original: Observation,
        game_id: String,
        result: Value,
        at: i64,
    ) -> Result<Option<PreparedDetail>, String> {
        let Some(current) = self.store.observation(&original.id)? else {
            return Ok(None);
        };
        if sources::detail_generation(&current) != sources::detail_generation(&original) {
            return Ok(None);
        }
        let Some(game) = self
            .games
            .iter()
            .find(|game| game.id == game_id && self.feed_game(game, at))
            .cloned()
        else {
            return Ok(None);
        };
        let prior = self.store.detail_for(&original.id)?;
        let mut observation: Observation = if result["observation"].is_object() {
            serde_json::from_value(result["observation"].clone())
                .map_err(|error| error.to_string())?
        } else {
            original.clone()
        };
        if original.sport.is_some()
            && observation.sport.is_some()
            && original.sport != observation.sport
            || original.event_ref.is_some()
                && observation.event_ref.is_some()
                && original.event_ref != observation.event_ref
        {
            return Ok(None);
        }
        observation.sport = original.sport.or(observation.sport);
        observation.event_ref = original.event_ref.clone().or(observation.event_ref);
        let generation = sources::detail_generation(&observation);
        let (detail, row) = if let Some(message) = sources::error_message(&result) {
            let failures = prior.as_ref().map_or(1, |prior| match prior.result {
                DetailOutcome::Resolved { .. } => 1,
                DetailOutcome::Unresolved { failures, .. }
                | DetailOutcome::Failed { failures, .. } => failures + 1,
            });
            let next = at
                + result["retryAfterMs"]
                    .as_i64()
                    .unwrap_or(0)
                    .max(sources::SOURCE_REFRESH_MS);
            if sources::failure(&message) == SourceFailure::RateLimited {
                self.sources
                    .host_cooldowns
                    .insert(sources::host(&original.url), next);
            }
            let identity = domain::detail_identity(&observation);
            let last_success = prior.as_ref().and_then(|prior| {
                if prior.is_resolved() && !prior.players().is_empty() {
                    prior
                        .identity
                        .as_ref()
                        .filter(|identity| {
                            domain::detail_identity_matches(Some(identity.as_str()), &observation)
                        })
                        .zip(prior.event.as_ref())
                        .map(|(identity, event)| LastDetailSuccess {
                            identity: identity.clone(),
                            at: prior.at,
                            count: prior.players().len() as u64,
                            publication: Some(Publication {
                                players: prior.players().to_vec(),
                                event: event.clone(),
                            }),
                        })
                } else {
                    prior
                        .last_success
                        .as_ref()
                        .filter(|success| {
                            domain::detail_identity_matches(Some(&success.identity), &observation)
                        })
                        .cloned()
                }
            });
            let detail = DetailEvidence {
                observation_id: original.id,
                generation,
                identity: Some(identity),
                at,
                next_eligible_at: next,
                last_success,
                polling: None,
                event: None,
                result: if message == "parser-changed" {
                    DetailOutcome::Unresolved {
                        reason: MissingPlayerReason::ParserChanged,
                        failures,
                    }
                } else {
                    DetailOutcome::Failed {
                        failure: sources::failure(&message),
                        failures,
                    }
                },
            };
            (detail, None)
        } else {
            let players: Vec<ResolvedPlayer> = serde_json::from_value(result["players"].clone())
                .map_err(|error| error.to_string())?;
            let mut players: Vec<_> = players
                .into_iter()
                .filter(|player| {
                    locator_game(&player.locator).is_none_or(|id| id == game_id)
                        && locator_event_url(&player.locator)
                            .is_none_or(|url| url == observation.url)
                })
                .collect();
            if self.live_rollover_game(&original, at).is_some()
                && observation.kickoff == original.kickoff
                && players.iter().any(|player| {
                    matches!(
                        player.locator,
                        CandidateLocator::EventPage { .. }
                            | CandidateLocator::Tvapp { .. }
                            | CandidateLocator::CatalogStream { .. }
                    )
                })
            {
                observation.observed_at = at;
            }
            let raw = self.match_observation(&observation, at, false);
            let fresh: Vec<_> = self
                .games
                .iter()
                .filter(|game| self.feed_game(game, at))
                .cloned()
                .collect();
            let matched = raw.game_id().map(str::to_owned).or_else(|| {
                domain::provisional_live_channel(&observation, &raw, &fresh, at)
                    .map(|game| game.id.clone())
            });
            if matched.as_deref().is_some_and(|id| id != game_id) {
                return Ok(None);
            }
            if matched.is_none() {
                if at - original.observed_at <= sources::ACTIVE_DISCOVERY_MS
                    && self
                        .match_observation(&original, at, false)
                        .game_id()
                        .is_some_and(|id| id != game_id)
                {
                    return Ok(None);
                }
                players.clear();
            }
            let generation = sources::detail_generation(&observation);
            let identity = domain::detail_identity(&observation);
            let polling =
                domain::detail_polling(prior.as_ref(), &observation, &players, Some(&game));
            let reason: MissingPlayerReason = serde_json::from_value(
                result
                    .get("reason")
                    .cloned()
                    .unwrap_or(json!("no-compatible-media")),
            )
            .map_err(|error| error.to_string())?;
            let pollable = !players.is_empty()
                || matches!(
                    reason,
                    MissingPlayerReason::NoCompatibleMedia
                        | MissingPlayerReason::NoPublishedPlayer
                        | MissingPlayerReason::NotYetPublished
                );
            let next = if matches!(
                reason,
                MissingPlayerReason::ParserChanged | MissingPlayerReason::ConflictingGame
            ) {
                at + sources::SOURCE_REFRESH_MS
            } else if pollable {
                domain::detail_deadline(
                    at,
                    &polling,
                    Some(&game),
                    at,
                    !players.is_empty(),
                    self.game_uncovered(&game, at),
                )
            } else {
                at + sources::ACTIVE_DISCOVERY_MS
            };
            let event = DetailEvent {
                game_id: game.id,
                date: game.date,
            };
            let last_success = if !players.is_empty() {
                Some(LastDetailSuccess {
                    identity: identity.clone(),
                    at,
                    count: players.len() as u64,
                    publication: Some(Publication {
                        players: players.clone(),
                        event: event.clone(),
                    }),
                })
            } else {
                prior
                    .as_ref()
                    .and_then(|prior| prior.last_success.as_ref())
                    .filter(|success| {
                        domain::detail_identity_matches(Some(&success.identity), &observation)
                    })
                    .map(|success| LastDetailSuccess {
                        identity: success.identity.clone(),
                        at: success.at,
                        count: success.count,
                        publication: None,
                    })
            };
            let detail = DetailEvidence {
                observation_id: observation.id.clone(),
                generation,
                identity: Some(identity),
                at,
                next_eligible_at: next,
                last_success,
                polling: pollable.then_some(polling),
                event: matched.map(|_| event),
                result: if players.is_empty() {
                    DetailOutcome::Unresolved {
                        reason,
                        failures: 0,
                    }
                } else {
                    DetailOutcome::Resolved { players }
                },
            };
            let matched = domain::resolved_live_channel_match(
                &observation,
                &raw,
                &fresh,
                Some(&detail),
                at,
                false,
            );
            (
                detail,
                Some(json!({"observation":observation,"result":matched})),
            )
        };
        Ok(Some(PreparedDetail {
            value: json!(detail),
            observation: row,
            next: detail.next_eligible_at,
            unchanged: observation == current
                && detail.next_eligible_at > at
                && !self.sources.forced_details.contains(&observation.id),
        }))
    }

    pub(super) fn project_candidates(&mut self, at: i64) -> Result<ReassignmentContext, String> {
        let reassignment = self.reassignment_context(at)?;
        let prior_detail_ids = std::mem::take(&mut self.sources.published_detail_ids);
        self.sources.projection_dirty = false;
        self.publication_deadlines.clear();
        self.catalog_evidence.clear();
        for kind in ["sportsurge-v2", "streameast"] {
            let history = self.store.catalog(kind)?;
            for key in ["current", "previous", "lastComplete"] {
                for event in history[key]["catalog"]["events"]
                    .as_array()
                    .into_iter()
                    .flatten()
                {
                    let id = format!("{kind}:{}", event["url"].as_str().unwrap_or_default());
                    self.catalog_evidence
                        .entry(id)
                        .or_insert_with(|| catalog::event_evidence(kind, event, at));
                }
            }
        }
        let observations = self.store.observations()?;
        let details = self.store.detail_evidence()?;
        let mut projected: BTreeMap<String, Vec<Candidate>> = BTreeMap::new();
        let fresh_games: Vec<_> = self
            .games
            .iter()
            .filter(|game| self.feed_game(game, at))
            .cloned()
            .collect();
        let fresh_by_id: HashMap<_, _> = fresh_games
            .iter()
            .map(|game| (game.id.as_str(), game))
            .collect();
        let uncovered = self.uncovered_from(fresh_games.iter(), at);
        self.observation_deadlines.clear();
        let schedule = domain::DiscoverySchedule::new(&fresh_games, at, &uncovered);
        let attempts = self.store.typed_source_attempts()?;
        self.source_wakes = details
            .iter()
            .map(|detail| detail.next_eligible_at)
            .chain(
                attempts
                    .values()
                    .filter_map(|attempt| attempt.next_eligible_at),
            )
            .collect();
        for source in &self.config.sources {
            let Some(attempt) = attempts.get(&source.id).filter(|attempt| {
                matches!(
                    attempt.outcome,
                    SourceOutcome::Parsed | SourceOutcome::Empty
                )
            }) else {
                continue;
            };
            let rows = observations.since(&source.id, attempt.at);
            let leagues = if source.leagues.is_empty() {
                self.games.iter().map(|game| game.league).collect()
            } else {
                source.leagues.clone()
            };
            let deadline = schedule.deadline(attempt.at, rows.clone(), &leagues)
                + domain::COLLECTION_SETTLE_MS;
            for observation in rows {
                self.observation_deadlines
                    .insert(observation.id.clone(), deadline);
            }
        }
        use crate::identity::publication_locator;
        use std::collections::HashMap;
        let mut changes = HashMap::new();
        let mut conflicts = HashMap::new();
        let mut matched = Vec::new();
        let configured: std::collections::HashSet<_> = self
            .config
            .sources
            .iter()
            .map(|source| source.id.as_str())
            .collect();
        self.sources.detail_matches.prune();
        for observation in observations.shared() {
            let Some(stored) = details.shared_get(&observation.id) else {
                continue;
            };
            let Some(effective) =
                published_detail(stored, observation, at, &self.sources.detail_matches)
            else {
                if stored.is_resolved() {
                    let owner = stored.event.as_ref().map(|event| event.game_id.as_str());
                    let corrected = stored.generation == sources::detail_generation(observation);
                    for player in stored.players() {
                        changes
                            .entry(publication_locator(&player.locator))
                            .or_insert_with(Vec::new)
                            .push((owner, corrected));
                    }
                }
                continue;
            };
            let source = observation.source_id.as_str();
            let raw_result = self.match_observation(observation, at, false);
            if stored.is_resolved() {
                match &raw_result {
                    Match::Matched { game_id } => {
                        matched.push((source, game_id.clone(), stored.players()))
                    }
                    Match::Unmatched { reason, .. } if reason == "conflicting-date" => {
                        for player in stored.players() {
                            conflicts
                                .entry(publication_locator(&player.locator))
                                .or_insert_with(Vec::new)
                                .push(source);
                        }
                    }
                    _ => {}
                }
            }
            if !configured.contains(source) {
                continue;
            }
            if attempts.get(&observation.source_id).is_some_and(|attempt| {
                matches!(
                    attempt.outcome,
                    SourceOutcome::Parsed | SourceOutcome::Empty
                ) && observation.observed_at < attempt.at
            }) {
                continue;
            }
            let detail = effective.as_ref();
            let deadline = (observation.observed_at + domain::ACTIVE_DISCOVERY_MS).max(
                self.observation_deadlines
                    .get(&observation.id)
                    .copied()
                    .unwrap_or(0),
            );
            if detail.at > at + 60_000 || at > deadline {
                continue;
            }
            let retained = matches!(stored.result, DetailOutcome::Failed { .. })
                || at - detail.at >= domain::ACTIVE_DISCOVERY_MS;
            if retained && (detail.event.is_none() || at > detail.at + 60 * 60_000) {
                continue;
            }
            let result = domain::resolved_live_channel_match(
                observation,
                &raw_result,
                &fresh_games,
                Some(detail),
                at,
                retained,
            );
            let Some(game_id) = result.game_id() else {
                continue;
            };
            let Some(&game) = fresh_by_id.get(game_id) else {
                continue;
            };
            if detail
                .event
                .as_ref()
                .is_some_and(|event| event.game_id != game.id || event.date != game.date)
            {
                continue;
            }
            for published in detail.players() {
                let mut published = published.clone();
                crate::identity::attach_expected(&mut published.locator, game);
                if locator_game(&published.locator).is_some_and(|id| id != game_id)
                    || locator_event_url(&published.locator)
                        .is_some_and(|url| url != observation.url)
                {
                    continue;
                }
                let rows = projected.entry(game_id.into()).or_default();
                let previous_rows = self.candidates.get(game_id);
                let locate = |id: &str| {
                    rows.iter()
                        .find(|candidate| candidate.id == id)
                        .or_else(|| {
                            previous_rows
                                .and_then(|rows| rows.iter().find(|candidate| candidate.id == id))
                        })
                };
                let version = || {
                    #[cfg(test)]
                    VERSION_HASHES.set(VERSION_HASHES.get() + 1);
                    let digest = Sha256::digest(json!(published.locator).to_string().as_bytes());
                    format!("{}:{}", published.id, hex::encode(&digest[..6]))
                };
                // Most player IDs never collide. Hash only if an earlier version could exist.
                let has_version =
                    rows.iter()
                        .chain(previous_rows.into_iter().flatten())
                        .any(|item| {
                            item.id.len() == published.id.len() + 13
                                && item.id.as_bytes()[published.id.len()] == b':'
                                && item.id.starts_with(&published.id)
                        });
                let mut id = has_version
                    .then(version)
                    .filter(|id| locate(id).is_some())
                    .unwrap_or_else(|| published.id.clone());
                if let Some(previous) =
                    locate(&id).filter(|previous| previous.locator != published.locator)
                {
                    if detail.at <= previous.observed_at {
                        continue;
                    }
                    let selected = self.sessions.sessions.values().any(|owned| {
                        owned.value.game_id == game_id
                            && owned.value.candidate_id == previous.id
                            && !owned.value.is_closed()
                            && at - owned.last_seen <= sessions::SESSION_LEASE_MS
                    });
                    if selected || self.retained_candidate(previous, at) {
                        id = version();
                    }
                }
                let candidate = Candidate {
                    id,
                    game_id: game_id.into(),
                    label: published.label,
                    source_ids: vec![observation.source_id.clone()],
                    observed_at: observation.observed_at.min(detail.at),
                    locator: published.locator,
                };
                self.sources
                    .suppressed_candidates
                    .remove(&(candidate.game_id.clone(), candidate.id.clone()));
                self.sources
                    .published_detail_ids
                    .insert((candidate.game_id.clone(), candidate.id.clone()));
                self.publication_deadlines.insert(
                    format!("{}:{}", observation.source_id, self.key(&candidate)),
                    deadline.min(detail.at + 60 * 60_000),
                );
                merge_candidate(rows, candidate);
            }
            if let Some(legacy_id) = &observation.legacy_id {
                self.store.alias(legacy_id, game_id)?;
            }
        }

        // Only a contested route needs corroboration from other current listings.
        let mut confirmed = HashMap::new();
        if !conflicts.is_empty() {
            for (source, game_id, players) in &matched {
                for player in *players {
                    let route = publication_locator(&player.locator);
                    if conflicts.contains_key(&route) {
                        confirmed
                            .entry(route)
                            .or_insert_with(Vec::new)
                            .push((*source, game_id.as_str()));
                    }
                }
            }
        }
        for entry in &reassignment.0 {
            self.project_browser_candidates(entry, &details, &fresh_by_id, at, &mut projected)?;
        }
        for owned in self.sessions.sessions.values() {
            if let Some(candidate) = self.candidates.get(&owned.value.game_id).and_then(|rows| {
                rows.iter()
                    .find(|candidate| candidate.id == owned.value.candidate_id)
            }) {
                if prior_detail_ids.contains(&(candidate.game_id.clone(), candidate.id.clone())) {
                    self.sources
                        .published_detail_ids
                        .insert((candidate.game_id.clone(), candidate.id.clone()));
                }
                merge_candidate(
                    projected.entry(candidate.game_id.clone()).or_default(),
                    candidate.clone(),
                );
            }
        }
        for candidate in self.candidates.values().flatten() {
            let superseded = matches!(candidate.locator, CandidateLocator::SportsurgeV2 { .. })
                && projected.get(&candidate.game_id).is_some_and(|rows| {
                    rows.iter().any(|replacement| {
                        match (&candidate.locator, &replacement.locator) {
                            (
                                CandidateLocator::SportsurgeV2 {
                                    event_id,
                                    provider_id,
                                    url,
                                    ..
                                },
                                CandidateLocator::SportsurgeV2 {
                                    event_id: new_event,
                                    provider_id: new_provider,
                                    url: new_url,
                                    expected_event: Some(_),
                                    ..
                                },
                            ) => {
                                event_id == new_event
                                    && provider_id == new_provider
                                    && url == new_url
                                    && candidate.locator != replacement.locator
                                    && (candidate.id == replacement.id
                                        || candidate
                                            .id
                                            .starts_with(&format!("{}:", replacement.id)))
                            }
                            _ => false,
                        }
                    })
                });
            let selected = self.sessions.sessions.values().any(|owned| {
                owned.value.game_id == candidate.game_id
                    && owned.value.candidate_id == candidate.id
                    && !owned.value.is_closed()
                    && at - owned.last_seen <= sessions::SESSION_LEASE_MS
            });
            let route = publication_locator(&candidate.locator);
            let change = changes.get(&route).and_then(|items| {
                items
                    .iter()
                    .filter(|(owner, _)| owner.is_none_or(|game| game == candidate.game_id))
                    .map(|(_, corrected)| *corrected)
                    .max()
            });
            let from_source = |source: &str| candidate.source_ids.iter().any(|id| id == source);
            let conflicting = locator_game(&candidate.locator).is_none()
                && conflicts
                    .get(&route)
                    .is_some_and(|sources| sources.iter().any(|source| from_source(source)))
                && prior_detail_ids.contains(&(candidate.game_id.clone(), candidate.id.clone()))
                && !confirmed.get(&route).is_some_and(|matches| {
                    matches
                        .iter()
                        .any(|(source, game)| *game == candidate.game_id && from_source(source))
                });
            if change == Some(true) && !selected {
                self.sources
                    .suppressed_candidates
                    .insert((candidate.game_id.clone(), candidate.id.clone()));
                if let Some(rows) = projected.get_mut(&candidate.game_id) {
                    rows.retain(|row| row.id != candidate.id);
                }
                continue;
            }
            if superseded || self.catalog_reassigned_in(candidate, &reassignment)? || conflicting {
                let key = self.key(candidate);
                if let Some(rows) = projected.get_mut(&candidate.game_id) {
                    rows.retain(|row| self.key(row) != key);
                }
                let hash = hex::encode(Sha256::digest(key.as_bytes()));
                self.feeds.terminal.remove(&key);
                self.feeds.invalidate(&key);
                self.feeds.decoded.remove(&key);
                self.store.remove_feed_check(&candidate.game_id, &hash)?;
                self.store
                    .replace_working_identity(&candidate.game_id, &hash, &[])?;
                self.restored_working.retain(|feed| {
                    feed.candidate.game_id != candidate.game_id || feed.identity_hash != hash
                });
                continue;
            }
            if change.is_some() {
                continue;
            }
            let identity = (candidate.game_id.clone(), candidate.id.clone());
            if self.sources.published_detail_ids.contains(&identity)
                && projected.get(&candidate.game_id).is_some_and(|rows| {
                    rows.iter().any(|row| {
                        row.id == candidate.id
                            && row.observed_at >= candidate.observed_at
                            && row.source_ids == candidate.source_ids
                            && row.locator == candidate.locator
                    })
                })
            {
                continue;
            }
            if self.retained_candidate(candidate, at) {
                if prior_detail_ids.contains(&identity) {
                    self.sources.published_detail_ids.insert(identity);
                }
                merge_candidate(
                    projected.entry(candidate.game_id.clone()).or_default(),
                    candidate.clone(),
                );
            }
        }
        // A single successful check covers every alias of that route in this game.
        let has_playable = self
            .feeds
            .terminal
            .iter()
            .any(|(key, entry)| self.feeds.playable_until(key, entry, at).is_some());
        for (game_id, rows) in &projected {
            if !has_playable || !fresh_by_id.contains_key(game_id.as_str()) {
                continue;
            }
            let mut playable = BTreeMap::<String, Vec<Candidate>>::new();
            for candidate in rows {
                let key = self.key(candidate);
                if self.feeds.playable(&key, at) {
                    playable.entry(key).or_default().push(candidate.clone());
                }
            }
            for (key, aliases) in playable {
                self.persist_working_group(game_id, &key, aliases)?;
            }
        }
        self.candidates = projected;
        Ok(reassignment)
    }
}

fn locator_event_url(locator: &CandidateLocator) -> Option<&str> {
    match locator {
        CandidateLocator::EventPage { event_url, .. }
        | CandidateLocator::Tvapp { event_url, .. }
        | CandidateLocator::CatalogStream { event_url, .. }
        | CandidateLocator::StreameastServer { event_url, .. } => Some(event_url),
        _ => None,
    }
}
fn published_detail<'a>(
    stored: &'a Arc<DetailEvidence>,
    observation: &Arc<Observation>,
    at: i64,
    checks: &observations::DetailMatches,
) -> Option<std::borrow::Cow<'a, DetailEvidence>> {
    if stored.is_resolved() {
        return checks
            .matches(observation, stored)
            .then_some(std::borrow::Cow::Borrowed(stored));
    }
    if !matches!(
        stored.result,
        DetailOutcome::Failed {
            failure: SourceFailure::Blocked
                | SourceFailure::RateLimited
                | SourceFailure::TimedOut
                | SourceFailure::NetworkUnavailable
                | SourceFailure::CollectorBusy
                | SourceFailure::UpstreamError,
            ..
        }
    ) {
        return None;
    }
    let success = stored.last_success.as_ref()?;
    let publication = success.publication.as_ref()?;
    if !domain::detail_identity_matches(Some(&success.identity), observation)
        || success.at > at + 60_000
        || at > success.at + 60 * 60_000
    {
        return None;
    }
    Some(std::borrow::Cow::Owned(DetailEvidence {
        observation_id: stored.observation_id.clone(),
        generation: stored.generation.clone(),
        at: success.at,
        next_eligible_at: stored.next_eligible_at,
        identity: Some(success.identity.clone()),
        last_success: None,
        polling: None,
        event: Some(publication.event.clone()),
        result: DetailOutcome::Resolved {
            players: publication.players.clone(),
        },
    }))
}

#[cfg(test)]
mod admission_tests {
    use super::*;

    fn detail_fixture(path: impl AsRef<std::path::Path>) -> (Pipeline, Observation, i64) {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let input = &fixtures["cases"][0]["input"];
        let at = input["at"].as_i64().unwrap();
        let mut pipeline = Pipeline::open(path, &json!({"now":at,"sources":input["sources"],"schedules":[{"id":"nfl","league":"nfl","path":"nfl","group":null}]}).to_string()).unwrap();
        pipeline
            .store
            .save_partition(
                "nfl",
                &Partition {
                    games: serde_json::from_value(input["games"].clone()).unwrap(),
                    at,
                    week: None,
                },
                at,
            )
            .unwrap();
        pipeline.rebuild(at).unwrap();
        let observation: Observation =
            serde_json::from_value(input["observations"][0].clone()).unwrap();
        pipeline
            .store
            .observe(
                &observation,
                &Match::Matched {
                    game_id: "100".into(),
                },
            )
            .unwrap();
        pipeline.resolution_enabled = true;
        (pipeline, observation, at)
    }

    #[test]
    fn a_schedule_rebuild_assigns_events_without_materializing_public_catalogs() {
        let (mut pipeline, _, at) = detail_fixture(":memory:");
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-store.json"
        ))
        .unwrap();
        let first = &fixture["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["operation"] == "saveSportsurgeCatalog")
            .unwrap()["args"][0];
        let mut stored = first.clone();
        stored["catalog"]["categories"]["nfl"]["at"] = json!(at);
        stored["catalog"]["events"] = json!([{
            "id":"nfl:1","url":"https://v2.sportsurge.net/watch-1-nfl-away-home/",
            "league":"nfl","title":"Away vs Home","teams":["Away","Home"],"sourceStatus":"live",
            "kickoff": at,"advertisedLinkCount":0,"detail":{"kind":"pending"}
        }]);
        pipeline
            .store
            .save_catalog("sportsurge-v2", &stored, &[], &[])
            .unwrap();
        pipeline.config.sources[0].id = "sportsurge-v2".into();
        catalog::VIEW_BUILDS.set(0);
        pipeline.rebuild(at).unwrap();
        let context = pipeline.reassignment_context(at).unwrap();
        assert_eq!(
            context.0[0].assignments.values().next(),
            Some(&BTreeSet::from(["100".into()]))
        );
        assert_eq!(catalog::VIEW_BUILDS.get(), 0);
    }

    #[test]
    fn publishing_more_listings_does_not_repeat_game_eligibility_checks() {
        let (mut pipeline, observation, at) = detail_fixture(":memory:");
        let matched = Match::Matched {
            game_id: "100".into(),
        };
        for i in 1..=64 {
            let mut row = observation.clone();
            row.id = format!("event-{i}");
            pipeline.store.observe(&row, &matched).unwrap();
            pipeline
                .accept_detail(
                    row,
                    "100".into(),
                    json!({"players":[{
                        "id":format!("free-{i}"),"label":format!("Free {i}"),
                        "locator":{"provider":"gooz","playerId":i.to_string()}
                    }]}),
                    at,
                )
                .unwrap();
        }
        domain::FEED_ELIGIBILITY_READS.set(0);
        pipeline.project_candidates(at).unwrap();
        assert_eq!(pipeline.candidates["100"].len(), 64);
        let reads = domain::FEED_ELIGIBILITY_READS.get();
        assert!(
            reads <= 2,
            "checked eligibility {reads} times for a single game"
        );
    }

    #[test]
    fn publishing_a_resolved_detail_checks_its_identity_once() {
        let (mut pipeline, observation, at) = detail_fixture(":memory:");
        pipeline
            .accept_detail(
                observation,
                "100".into(),
                json!({"players":[{
                    "id":"free-1","label":"Free 1","locator":{"provider":"gooz","playerId":"12"}
                }]}),
                at,
            )
            .unwrap();
        DETAIL_MATCHES.set(0);
        pipeline.project_candidates(at).unwrap();
        assert_eq!(pipeline.candidates["100"][0].id, "free-1");
        assert_eq!(DETAIL_MATCHES.get(), 1);
    }

    #[test]
    fn only_revalidate_players_when_the_listing_or_detail_changes() {
        let (mut pipeline, mut observation, at) = detail_fixture(":memory:");
        let players = json!({"players":[{"id":"free-1","label":"Free 1","locator":{"provider":"gooz","playerId":"12"}}]});
        pipeline
            .accept_detail(observation.clone(), "100".into(), players.clone(), at)
            .unwrap();
        DETAIL_MATCHES.set(0);
        pipeline.project_candidates(at).unwrap();
        let mut other = observation.clone();
        other.id = "second".into();
        let matched = Match::Matched {
            game_id: "100".into(),
        };
        pipeline.store.observe(&other, &matched).unwrap();
        pipeline.project_candidates(at + 1).unwrap();
        assert_eq!(pipeline.candidates["100"][0].id, "free-1");
        assert_eq!(
            DETAIL_MATCHES.get(),
            1,
            "unchanged rows across two committed snapshots"
        );

        observation.title.push_str(" corrected");
        pipeline.store.observe(&observation, &matched).unwrap();
        pipeline.project_candidates(at + 2).unwrap();
        assert!(pipeline.candidates.get("100").is_none_or(Vec::is_empty));
        assert_eq!(DETAIL_MATCHES.get(), 2);
        pipeline
            .accept_detail(observation, "100".into(), players, at + 3)
            .unwrap();
        pipeline.project_candidates(at + 3).unwrap();
        assert_eq!(pipeline.candidates["100"][0].id, "free-1");
        assert_eq!(DETAIL_MATCHES.get(), 3);
    }

    #[test]
    fn unchanged_players_skip_version_hashing_and_keep_previously_versioned_ids() {
        let (mut pipeline, observation, at) = detail_fixture(":memory:");
        pipeline
            .accept_detail(
                observation,
                "100".into(),
                json!({"players":[{
                    "id":"free-1","label":"Free 1","locator":{"provider":"gooz","playerId":"12"}
                }]}),
                at,
            )
            .unwrap();
        pipeline.project_candidates(at).unwrap();
        pipeline.key_reads.set(0);
        VERSION_HASHES.set(0);
        pipeline.project_candidates(at + 1).unwrap();
        assert_eq!(pipeline.candidates["100"][0].id, "free-1");
        assert_eq!((VERSION_HASHES.get(), pipeline.key_reads.get()), (0, 1));

        let key = pipeline.key(&pipeline.candidates["100"][0]);
        pipeline.feeds.terminal.insert(
            key,
            Terminal {
                owner: pipeline.owner(&pipeline.games[0]),
                outcome: TerminalOutcome::Unavailable {
                    checked_at: at,
                    retry_at: at + 60_000,
                    reason: MediaFailureReason::Upstream,
                    phase: None,
                    timings: None,
                },
            },
        );
        pipeline.key_reads.set(0);
        pipeline.project_candidates(at + 1).unwrap();
        assert_eq!(
            pipeline.key_reads.get(),
            1,
            "only the publication deadline needs a key"
        );
        assert_eq!(pipeline.candidates["100"].len(), 1);

        let candidate = &mut pipeline.candidates.get_mut("100").unwrap()[0];
        let digest = hex::encode(Sha256::digest(
            json!(candidate.locator).to_string().as_bytes(),
        ));
        let version = format!("free-1:{}", &digest[..12]);
        candidate.id = version.clone();
        pipeline.project_candidates(at + 2).unwrap();
        assert_eq!(pipeline.candidates["100"][0].id, version);
    }

    #[test]
    fn a_listing_correction_cannot_drop_another_games_player_with_the_same_id() {
        let (mut pipeline, mut observation, at) = detail_fixture(":memory:");
        pipeline
            .accept_detail(
                observation.clone(),
                "100".into(),
                json!({"players":[{
                    "id":"free-1","label":"Free 1","locator":{"provider":"gooz","playerId":"12"}
                }]}),
                at,
            )
            .unwrap();
        pipeline.project_candidates(at).unwrap();
        let mut other = pipeline.games[0].clone();
        other.id = "101".into();
        let mut second = pipeline.candidates["100"][0].clone();
        second.game_id = other.id.clone();
        second.locator = CandidateLocator::Gooz {
            player_id: "45".into(),
        };
        pipeline.feeds.terminal.insert(
            pipeline.key(&second),
            Terminal {
                owner: pipeline.owner(&other),
                outcome: TerminalOutcome::Playable {
                    checked_at: at,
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
        pipeline
            .candidates
            .insert(other.id.clone(), vec![second.clone()]);
        pipeline.games.push(other);

        observation.title = "Corrected matchup".into();
        observation.observed_at += 1;
        pipeline
            .store
            .observe(
                &observation,
                &Match::Matched {
                    game_id: "100".into(),
                },
            )
            .unwrap();
        pipeline.project_candidates(at + 1).unwrap();
        assert!(pipeline.candidates.get("100").is_none_or(Vec::is_empty));
        assert_eq!(pipeline.candidates.get("101"), Some(&vec![second]));
    }

    fn detail_ids(batch: &Batch) -> Vec<&str> {
        batch
            .launch
            .iter()
            .filter_map(|effect| match effect {
                Effect::Detail { observation, .. } => observation["id"].as_str(),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn expired_listing_history_skips_matching_but_extended_deadlines_still_admit_details() {
        let (mut pipeline, mut observation, at) = detail_fixture(":memory:");
        observation.observed_at = at - 30 * 60_000 - 1;
        for n in 0..32 {
            observation.id = format!("old:{n}");
            pipeline
                .store
                .observe(
                    &observation,
                    &Match::Matched {
                        game_id: "100".into(),
                    },
                )
                .unwrap();
        }
        pipeline.observation_deadlines.insert("old:7".into(), at);
        matching::EVENT_MATCHES.set(0);
        let mut batch = Batch::default();
        pipeline.plan_details(at, &mut batch).unwrap();
        let mut launched = detail_ids(&batch);
        launched.sort_unstable();
        assert_eq!(launched, ["fixture:100", "old:7"]);
        assert_eq!(matching::EVENT_MATCHES.get(), 2);
    }

    #[test]
    fn advancing_clock_reuses_detail_ranking_until_a_deadline_crosses() {
        let (mut pipeline, _, at) = detail_fixture(":memory:");
        pipeline
            .sources
            .pending_listing_hosts
            .insert("fixture.example".into());
        DETAIL_PLAN_REBUILDS.set(0);
        pipeline
            .plan_details(at + 1, &mut Batch::default())
            .unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 1);
        pipeline
            .plan_details(at + 2, &mut Batch::default())
            .unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 1);
        pipeline.source_wakes.insert(at + 3);
        pipeline
            .plan_details(at + 3, &mut Batch::default())
            .unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 2);
        pipeline.sources.pending_listing_hosts.clear();
        let mut unblocked = Batch::default();
        pipeline.plan_details(at + 4, &mut unblocked).unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 3);
        assert_eq!(detail_ids(&unblocked), ["fixture:100"]);
    }

    #[test]
    fn host_cooldown_crossing_admits_waiting_detail() {
        let (mut pipeline, _, at) = detail_fixture(":memory:");
        pipeline
            .sources
            .host_cooldowns
            .insert("fixture.example".into(), at + 3);
        DETAIL_PLAN_REBUILDS.set(0);
        let mut blocked = Batch::default();
        pipeline.plan_details(at + 1, &mut blocked).unwrap();
        assert!(detail_ids(&blocked).is_empty());
        pipeline
            .plan_details(at + 2, &mut Batch::default())
            .unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 1);
        let mut due = Batch::default();
        pipeline.plan_details(at + 3, &mut due).unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 2);
        assert_eq!(detail_ids(&due), ["fixture:100"]);
    }

    #[test]
    fn approaching_kickoff_rebuilds_detail_priority_once() {
        let (mut pipeline, _, at) = detail_fixture(":memory:");
        pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
        pipeline.games[0].date = Some(iso(at + 3_600_005));
        pipeline
            .sources
            .pending_listing_hosts
            .insert("fixture.example".into());
        DETAIL_PLAN_REBUILDS.set(0);
        pipeline
            .plan_details(at + 1, &mut Batch::default())
            .unwrap();
        pipeline
            .plan_details(at + 4, &mut Batch::default())
            .unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 1);
        pipeline
            .plan_details(at + 5, &mut Batch::default())
            .unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 2);
    }

    #[test]
    fn detail_priority_waits_for_live_status_but_expires_for_a_stale_start() {
        let (mut pipeline, _, at) = detail_fixture(":memory:");
        pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
        pipeline.games[0].status = GameStatus::Pre;
        pipeline.games[0].date = Some(iso(at - 30 * 60_000 + 5));
        pipeline
            .sources
            .pending_listing_hosts
            .insert("fixture.example".into());
        DETAIL_PLAN_REBUILDS.set(0);
        for now in [at, at + 5] {
            pipeline.plan_details(now, &mut Batch::default()).unwrap();
            assert_eq!(urgency(&pipeline.games[0], now), 1);
            assert!(feeds::in_first_check_window(&pipeline.games[0], now));
        }
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 1);
        pipeline
            .plan_details(at + 6, &mut Batch::default())
            .unwrap();
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 2);
        assert_eq!(urgency(&pipeline.games[0], at + 6), 2);
        assert!(!feeds::in_first_check_window(&pipeline.games[0], at + 6));
    }

    #[test]
    fn a_shared_listing_response_publishes_all_scopes_or_none() {
        let (mut pipeline, mut row, at) = detail_fixture(":memory:");
        let mut sibling = pipeline.config.sources[0].clone();
        sibling.id = "second".into();
        pipeline.config.sources.push(sibling);
        let mut run = |pipeline: &mut Pipeline, outcome: &str| {
            pipeline.discovery_enabled = true;
            let mut batch = Batch::default();
            pipeline.plan_sources(at, false, &mut batch).unwrap();
            let [Effect::Listing { token, sources, .. }] = batch.launch.as_slice() else {
                panic!("expected one fetch");
            };
            assert_eq!(sources.len(), 2);
            row.observed_at = at + 1;
            pipeline.complete(
                *token,
                json!([
                    {"at":at+1,"outcome":"parsed","observations":[row]},
                    {"at":at+1,"outcome":outcome,"observations":[]}
                ]),
                at + 1,
                &mut Batch::default(),
            )
        };
        let revision = pipeline.revision;
        let prior = pipeline.store.observations().unwrap();
        assert_eq!(
            run(&mut pipeline, "invalid").unwrap_err(),
            "invalid-attempt"
        );
        assert_eq!(pipeline.store.source_attempts().unwrap(), json!({}));
        assert!(
            pipeline
                .store
                .collection_history(at + 1)
                .unwrap()
                .is_empty()
        );
        assert_eq!(pipeline.store.observations().unwrap()[0], prior[0]);
        assert!(pipeline.sources.source_times.is_empty());
        assert_eq!(pipeline.revision, revision);

        run(&mut pipeline, "empty").unwrap();
        assert_eq!(pipeline.store.typed_source_attempts().unwrap().len(), 2);
        assert_eq!(pipeline.store.collection_history(at + 1).unwrap().len(), 2);
        assert_eq!(
            pipeline.store.observations().unwrap()[0].observed_at,
            at + 1
        );
        assert_eq!(pipeline.revision, revision + 2);
    }

    #[test]
    fn a_catalog_change_wakes_an_unchanged_match_before_its_detail_retry() {
        let (mut pipeline, mut observation, at) = detail_fixture(":memory:");
        pipeline
            .accept_detail(
                observation.clone(),
                "100".into(),
                json!({
                    "observation": observation, "players": [], "reason": "not-yet-published",
                }),
                at + 1,
            )
            .unwrap();
        observation.observed_at = at + 2;
        let listing = json!({"outcome":"parsed", "observations":[observation], "at":at + 2});
        pipeline
            .accept_listings([(0, listing.clone())], at + 2)
            .unwrap();
        let mut waiting = Batch::default();
        pipeline.plan_details(at + 2, &mut waiting).unwrap();
        assert!(detail_ids(&waiting).is_empty());

        let mut changed = listing;
        changed["changedDetails"] = json!(["fixture:100", "unrelated:101"]);
        pipeline.accept_listings([(0, changed)], at + 3).unwrap();
        let mut published = Batch::default();
        pipeline.plan_details(at + 3, &mut published).unwrap();
        assert_eq!(detail_ids(&published), ["fixture:100"]);
        assert!(pipeline.sources.forced_details.is_empty());
    }

    #[test]
    fn cached_detail_inputs_preserve_retry_and_schedule_freshness_boundaries() {
        let (mut pipeline, _, at) = detail_fixture(":memory:");
        DETAIL_INPUT_REFRESHES.set(0);
        let mut first = Batch::default();
        pipeline.plan_details(at + 1, &mut first).unwrap();
        assert_eq!(detail_ids(&first), ["fixture:100"]);
        let token = *pipeline.sources.details.keys().next().unwrap();
        pipeline
            .complete(
                token,
                json!({"kind":"error","message":"timed out"}),
                at + 2,
                &mut Batch::default(),
            )
            .unwrap();
        let retry_at = at + 300_002;
        let mut stale = Batch::default();
        pipeline.plan_details(retry_at, &mut stale).unwrap();
        assert!(detail_ids(&stale).is_empty());
        pipeline.partition_times.insert("nfl".into(), retry_at);
        let mut before = Batch::default();
        pipeline.plan_details(retry_at - 1, &mut before).unwrap();
        assert!(detail_ids(&before).is_empty());
        let mut due = Batch::default();
        pipeline.plan_details(retry_at, &mut due).unwrap();
        assert_eq!(detail_ids(&due), ["fixture:100"]);
        assert_eq!(DETAIL_INPUT_REFRESHES.get(), 1);
    }

    #[test]
    fn external_observation_and_detail_commits_refresh_cached_inputs() {
        let path = std::env::temp_dir().join(format!(
            "sports-hub-detail-inputs-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let (mut pipeline, observation, at) = detail_fixture(&path);
        pipeline
            .sources
            .pending_listing_hosts
            .insert("fixture.example".into());
        DETAIL_INPUT_REFRESHES.set(0);
        let mut blocked = Batch::default();
        pipeline.plan_details(at + 1, &mut blocked).unwrap();
        assert!(blocked.launch.is_empty());
        let connection = rusqlite::Connection::open(&path).unwrap();
        let mut next = observation.clone();
        next.id = "fixture:second".into();
        next.url = "https://fixture.example/second".into();
        let detail = DetailEvidence {
            observation_id: observation.id.clone(),
            generation: sources::detail_generation(&observation),
            at: at + 1,
            next_eligible_at: at + 300_001,
            identity: None,
            last_success: None,
            polling: None,
            event: None,
            result: DetailOutcome::Failed {
                failure: SourceFailure::TimedOut,
                failures: 1,
            },
        };
        connection
            .execute(
                "INSERT INTO observations VALUES (?,?,?,?)",
                rusqlite::params![
                    next.id,
                    serde_json::to_string(&next).unwrap(),
                    r#"{"gameId":"100","kind":"matched"}"#,
                    at
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO details VALUES (?,?,?)",
                rusqlite::params![
                    observation.id,
                    serde_json::to_string(&detail).unwrap(),
                    at + 1
                ],
            )
            .unwrap();
        pipeline.sources.pending_listing_hosts.clear();
        let mut resumed = Batch::default();
        pipeline.plan_details(at + 2, &mut resumed).unwrap();
        assert_eq!(detail_ids(&resumed), ["fixture:second"]);
        assert_eq!(DETAIL_INPUT_REFRESHES.get(), 2);
        drop(connection);
        drop(pipeline);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn attached_store_observations_refresh_cached_detail_inputs() {
        let (mut pipeline, mut observation, at) = detail_fixture(":memory:");
        pipeline
            .sources
            .pending_listing_hosts
            .insert("fixture.example".into());
        let mut blocked = Batch::default();
        pipeline.plan_details(at + 1, &mut blocked).unwrap();
        assert!(blocked.launch.is_empty());
        observation.id = "fixture:second".into();
        observation.url = "https://fixture.example/second".into();
        pipeline
            .store
            .observe(
                &observation,
                &Match::Matched {
                    game_id: "100".into(),
                },
            )
            .unwrap();
        pipeline.sources.pending_listing_hosts.clear();
        let mut resumed = Batch::default();
        pipeline.plan_details(at + 2, &mut resumed).unwrap();
        assert_eq!(detail_ids(&resumed), ["fixture:100", "fixture:second"]);
    }

    #[test]
    fn detail_completions_preserve_prior_attached_store_changes() {
        let (mut pipeline, mut observation, at) = detail_fixture(":memory:");
        let mut first = Batch::default();
        pipeline.plan_details(at + 1, &mut first).unwrap();
        assert_eq!(detail_ids(&first), ["fixture:100"]);
        observation.id = "fixture:second".into();
        observation.url = "https://fixture.example/second".into();
        pipeline
            .store
            .observe(
                &observation,
                &Match::Matched {
                    game_id: "100".into(),
                },
            )
            .unwrap();
        let token = *pipeline.sources.details.keys().next().unwrap();
        pipeline
            .complete(
                token,
                json!({"kind":"error","message":"timed out"}),
                at + 2,
                &mut Batch::default(),
            )
            .unwrap();
        let mut resumed = Batch::default();
        pipeline.plan_details(at + 3, &mut resumed).unwrap();
        assert_eq!(detail_ids(&resumed), ["fixture:second"]);
    }

    #[test]
    fn attached_store_pruning_does_not_reacquire_deleted_observations() {
        let (mut pipeline, _, at) = detail_fixture(":memory:");
        let mut first = Batch::default();
        pipeline.plan_details(at + 1, &mut first).unwrap();
        assert_eq!(detail_ids(&first), ["fixture:100"]);
        pipeline.sources.details.clear();
        pipeline.jobs.clear();
        pipeline.store.sweep(at + 8 * 86_400_000).unwrap();
        let mut resumed = Batch::default();
        pipeline.plan_details(at + 2, &mut resumed).unwrap();
        assert!(detail_ids(&resumed).is_empty());
    }

    #[test]
    fn simultaneous_player_results_commit_once_and_keep_each_outcome() {
        let (mut pipeline, mut other, at) = detail_fixture(":memory:");
        other.id = "fixture:offline".into();
        other.url = "https://fixture.example/offline".into();
        pipeline
            .store
            .observe(
                &other,
                &Match::Matched {
                    game_id: "100".into(),
                },
            )
            .unwrap();
        let mut first = Batch::default();
        pipeline.plan_details(at, &mut first).unwrap();
        let details: Vec<_> = first
            .launch
            .into_iter()
            .filter_map(|effect| {
                let Effect::Detail {
                    token, observation, ..
                } = effect
                else {
                    return None;
                };
                Some(json!({"token":token, "result":{"observation":observation,"body":""}}))
            })
            .collect();
        let step = serde_json::from_value(json!({"kind":"collected","results":details})).unwrap();
        let resolve = pipeline.step(step, at).unwrap();
        let mut rows = Vec::new();
        for effect in resolve.launch {
            if let Effect::Resolve {
                token, observation, ..
            } = effect
            {
                let result = if observation["id"] == other.id {
                    json!({"kind":"error","message":"timed out"})
                } else {
                    json!({"players":[{"id":"one","label":"Feed","locator":{"provider":"gooz","playerId":"100"}}]})
                };
                rows.push(json!({"token":token,"result":result}));
            }
        }
        assert_eq!(rows.len(), 2);
        rows.push(rows[0].clone());
        let step = serde_json::from_value(json!({"kind":"collected","results":rows})).unwrap();
        let revision = pipeline.store.detail_input_revision();
        let before = pipeline.store.detail_evidence().unwrap();
        pipeline.step(step, at).unwrap();
        assert!(before.get("fixture:100").is_none());
        let after = pipeline.store.detail_evidence().unwrap();
        assert_eq!(after.get("fixture:100").unwrap().players().len(), 1);
        assert!(matches!(
            after.get(&other.id).unwrap().result,
            DetailOutcome::Failed { .. }
        ));
        assert_eq!(
            pipeline
                .store
                .detail_for("fixture:100")
                .unwrap()
                .unwrap()
                .players()
                .len(),
            1
        );
        assert!(pipeline.sources.details.is_empty());
        assert_eq!(pipeline.store.detail_input_revision(), revision + 3);
    }

    #[test]
    fn a_burst_of_players_drains_one_ranking_and_reopens_at_the_first_retry() {
        let (mut pipeline, original, at) = detail_fixture(":memory:");
        for n in 1..12 {
            let mut row = original.clone();
            row.id = format!("fixture:extra-{n}");
            row.url = format!("https://fixture.example/{n}");
            pipeline
                .store
                .observe(
                    &row,
                    &Match::Matched {
                        game_id: "100".into(),
                    },
                )
                .unwrap();
        }
        DETAIL_PLAN_REBUILDS.set(0);
        let mut seen = BTreeSet::new();
        let mut batch = Batch::default();
        pipeline.plan_details(at, &mut batch).unwrap();
        while let Some((&token, (observation, _))) = pipeline.sources.details.first_key_value() {
            let id = observation.id.clone();
            assert!(seen.insert(id.clone()), "retried {id} before its deadline");
            let response = json!({"observation": observation, "body":""});
            pipeline
                .complete(token, response, at, &mut Batch::default())
                .unwrap();
            let resolved = pipeline
                .sources
                .details
                .iter()
                .find(|(_, (row, _))| row.id == id)
                .map(|(token, _)| *token)
                .unwrap();
            pipeline.complete(resolved, json!({"players":[{"id":id,"label":"Feed","locator":{"provider":"gooz","playerId":"100"}}]}),
                at, &mut Batch::default()).unwrap();
            pipeline.plan_details(at, &mut batch).unwrap();
        }
        assert_eq!(seen.len(), 12);
        assert_eq!(DETAIL_PLAN_REBUILDS.get(), 1);
        let due = pipeline
            .store
            .detail_for(&original.id)
            .unwrap()
            .unwrap()
            .next_eligible_at;
        assert_eq!(due, at + domain::UNCOVERED_DISCOVERY_MS);
        let mut retry = Batch::default();
        pipeline.plan_details(due - 1, &mut retry).unwrap();
        assert!(detail_ids(&retry).is_empty());
        pipeline.plan_details(due, &mut retry).unwrap();
        assert!(detail_ids(&retry).contains(&original.id.as_str()));
    }

    #[test]
    fn advancing_detail_completions_reuse_inputs_without_changing_admission() {
        let (mut pipeline, original, at) = detail_fixture(":memory:");
        for id in [
            "fixture:100",
            "fixture:second",
            "fixture:third",
            "fixture:fourth",
        ] {
            let mut observation = original.clone();
            observation.id = id.into();
            observation.url = format!("https://fixture.example/{id}");
            pipeline
                .store
                .observe(
                    &observation,
                    &Match::Matched {
                        game_id: "100".into(),
                    },
                )
                .unwrap();
        }
        DETAIL_INPUT_REFRESHES.set(0);
        let mut first = Batch::default();
        pipeline.plan_details(at + 1, &mut first).unwrap();
        assert_eq!(detail_ids(&first), ["fixture:100", "fixture:second"]);
        // Only the store and this temporary read should own each history between completions.
        assert_eq!(
            Arc::strong_count(&pipeline.store.observations().unwrap()),
            2
        );
        assert_eq!(
            Arc::strong_count(&pipeline.store.detail_evidence().unwrap()),
            2
        );
        let token = *pipeline.sources.details.keys().next().unwrap();
        pipeline
            .complete(
                token,
                json!({"kind":"error","message":"timed out"}),
                at + 2,
                &mut Batch::default(),
            )
            .unwrap();
        let mut next = Batch::default();
        pipeline.plan_details(at + 3, &mut next).unwrap();
        assert_eq!(detail_ids(&next), ["fixture:third"]);
        assert_eq!(DETAIL_INPUT_REFRESHES.get(), 1);
    }

    #[test]
    fn ambiguous_conflicting_game_results_persist_until_the_retry_deadline() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let input = &fixtures["cases"][0]["input"];
        let at = input["at"].as_i64().unwrap();
        let mut games: Vec<Game> = serde_json::from_value(input["games"].clone()).unwrap();
        let mut sibling = games[0].clone();
        sibling.id = "101".into();
        games.push(sibling);
        let mut observation: Observation =
            serde_json::from_value(input["observations"][0].clone()).unwrap();
        observation.kickoff = None;
        let mut pipeline = Pipeline::open(":memory:", &json!({"now":at,"sources":input["sources"],"schedules":[{"id":"nfl","league":"nfl","path":"nfl","group":null}]}).to_string()).unwrap();
        pipeline
            .store
            .save_partition(
                "nfl",
                &Partition {
                    games,
                    at,
                    week: None,
                },
                at,
            )
            .unwrap();
        pipeline.rebuild(at).unwrap();
        let matched = pipeline.match_observation(&observation, at, false);
        assert!(matched.game_id().is_none());
        assert_eq!(
            matching::detail_candidate_game_ids(&matched),
            ["100", "101"]
        );
        pipeline.store.observe(&observation, &matched).unwrap();
        pipeline.resolution_enabled = true;
        let mut batch = Batch::default();
        pipeline.plan_details(at, &mut batch).unwrap();
        let token = batch
            .launch
            .iter()
            .find_map(|effect| match effect {
                Effect::Detail { token, .. } => Some(*token),
                _ => None,
            })
            .unwrap();
        let completed = pipeline
            .step(
                Input::Complete {
                    token,
                    result: json!({"observation":observation,"body":""}),
                },
                at + 1,
            )
            .unwrap();
        let detail = pipeline
            .store
            .detail_for(&observation.id)
            .unwrap()
            .expect("negative enrichment must be retained");
        assert!(matches!(
            detail.result,
            DetailOutcome::Unresolved {
                reason: MissingPlayerReason::ConflictingGame,
                ..
            }
        ));
        assert_eq!(detail.at, at + 1);
        assert_eq!(detail.next_eligible_at, at + 1 + 300_000);
        assert!(detail.event.is_none());
        assert!(
            !completed
                .launch
                .iter()
                .any(|effect| matches!(effect, Effect::Detail { .. }))
        );
        for effect in completed.launch {
            if let Effect::FlushProbes { token } = effect {
                pipeline
                    .step(
                        Input::Complete {
                            token,
                            result: Value::Null,
                        },
                        at + 2,
                    )
                    .unwrap();
            }
        }
        pipeline
            .store
            .save_partition(
                "nfl",
                &Partition {
                    games: pipeline.games.clone(),
                    at: at + 300_000,
                    week: None,
                },
                at + 300_000,
            )
            .unwrap();
        let before = pipeline.step(Input::Wake, at + 300_000).unwrap();
        assert!(
            !before
                .launch
                .iter()
                .any(|effect| matches!(effect, Effect::Detail { .. }))
        );
        let due = pipeline.step(Input::Wake, at + 300_001).unwrap();
        assert_eq!(
            due.launch
                .iter()
                .filter(|effect| matches!(effect, Effect::Detail { .. }))
                .count(),
            1
        );
    }

    #[test]
    fn detail_results_cannot_overwrite_an_observation_reassigned_to_another_game() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let input = &fixtures["cases"][0]["input"];
        let at = input["at"].as_i64().unwrap();
        let original: Observation =
            serde_json::from_value(input["observations"][0].clone()).unwrap();
        for enrichment_matches_new_owner in [true, false] {
            let mut games = input["games"].as_array().unwrap().clone();
            let mut reassigned = games[0].clone();
            reassigned["id"] = json!("101");
            games[0]["name"] = json!("North at South");
            for (side, name) in [("away", "North"), ("home", "South")] {
                for field in ["name", "short", "abbreviation"] {
                    games[0][side][field] = json!(name);
                }
            }
            games.push(reassigned);
            let mut pipeline = Pipeline::open(":memory:", &json!({"now":at,"sources":input["sources"],"schedules":[{"id":"nfl","league":"nfl","path":"nfl","group":null}]}).to_string()).unwrap();
            pipeline
                .store
                .save_partition(
                    "nfl",
                    &Partition {
                        games: serde_json::from_value(json!(games)).unwrap(),
                        at,
                        week: None,
                    },
                    at,
                )
                .unwrap();
            pipeline.rebuild(at).unwrap();
            let matched = pipeline.match_observation(&original, at, false);
            assert_eq!(matched.game_id(), Some("101"));
            pipeline.store.observe(&original, &matched).unwrap();
            let mut enriched = serde_json::to_value(&original).unwrap();
            if !enrichment_matches_new_owner {
                enriched["title"] = json!("East at West");
                enriched["teams"] = json!(["East", "West"]);
            }
            let enriched: Observation = serde_json::from_value(enriched).unwrap();
            assert_eq!(
                pipeline.match_observation(&enriched, at, false).game_id(),
                enrichment_matches_new_owner.then_some("101")
            );
            pipeline
                .accept_detail(
                    original.clone(),
                    "100".into(),
                    json!({"observation":enriched,"players":[],"reason":"conflicting-game"}),
                    at + 1,
                )
                .unwrap();
            assert!(
                pipeline.store.detail_for(&original.id).unwrap().is_none(),
                "a completion for game 100 must not replace game 101's observation"
            );
            assert_eq!(
                pipeline.store.observation(&original.id).unwrap(),
                Some(original.clone())
            );
        }
    }

    #[test]
    fn sibling_details_share_the_games_working_feed_count() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let input = &fixtures["cases"][0]["input"];
        let at = input["at"].as_i64().unwrap();
        let mut pipeline = Pipeline::open(":memory:", &json!({"now":at,"sources":input["sources"],"schedules":[{"id":"nfl","league":"nfl","path":"nfl","group":null}]}).to_string()).unwrap();
        pipeline
            .store
            .save_partition(
                "nfl",
                &Partition {
                    games: serde_json::from_value(input["games"].clone()).unwrap(),
                    at,
                    week: None,
                },
                at,
            )
            .unwrap();
        pipeline.rebuild(at).unwrap();
        let mut observation: Observation =
            serde_json::from_value(input["observations"][0].clone()).unwrap();
        pipeline
            .store
            .observe(
                &observation,
                &Match::Matched {
                    game_id: "100".into(),
                },
            )
            .unwrap();
        observation.id = "fixture:second".into();
        observation.url = "https://fixture.example/second".into();
        pipeline
            .store
            .observe(
                &observation,
                &Match::Matched {
                    game_id: "100".into(),
                },
            )
            .unwrap();
        pipeline.resolution_enabled = true;
        observation.id = "fixture:other-league".into();
        observation.league = Some(League::Nba);
        let unrelated = pipeline.match_observation(&observation, at, false);
        assert!(matching::detail_candidate_game_ids(&unrelated).is_empty());
        pipeline.store.observe(&observation, &unrelated).unwrap();

        DETAIL_GAME_LOOKUPS.set(0);
        DETAIL_NEED_COUNTS.set(0);
        let mut batch = Batch::default();
        pipeline.plan_details(at + 1, &mut batch).unwrap();
        let mut ids: Vec<_> = batch
            .launch
            .iter()
            .filter_map(|effect| match effect {
                Effect::Detail { observation, .. } => observation["id"].as_str(),
                _ => None,
            })
            .collect();
        ids.sort();
        assert_eq!(ids, ["fixture:100", "fixture:second"]);
        assert_eq!(DETAIL_NEED_COUNTS.get(), 1);
        assert_eq!(DETAIL_GAME_LOOKUPS.get(), 2);
    }

    #[test]
    fn repeated_listings_skip_future_games_until_midnight_or_a_schedule_change() {
        let (mut pipeline, _, at) = detail_fixture(":memory:");
        let day = 86_400_000;
        let mut game = pipeline.games[0].clone();
        game.lifecycle = GameLifecycle::Scheduled;
        game.status = GameStatus::Pre;
        game.date = Some(iso(at + 2 * day));
        let save = |pipeline: &mut Pipeline, game: &Game, at| {
            pipeline
                .store
                .save_partition(
                    "nfl",
                    &Partition {
                        games: vec![game.clone()],
                        at,
                        week: None,
                    },
                    at,
                )
                .unwrap();
            pipeline.rebuild(at).unwrap();
            assert_eq!(pipeline.games.len(), 1);
        };
        let delay = |pipeline: &mut Pipeline, now| {
            pipeline
                .listing_schedule(now)
                .deadline(now, [], &[League::Nfl])
                - now
        };
        save(&mut pipeline, &game, at);
        assert_eq!(delay(&mut pipeline, at), domain::IDLE_DISCOVERY_MS);
        domain::FEED_ELIGIBILITY_READS.set(0);
        assert_eq!(delay(&mut pipeline, at + 1), domain::IDLE_DISCOVERY_MS);
        assert_eq!(domain::FEED_ELIGIBILITY_READS.get(), 0);
        assert_eq!(delay(&mut pipeline, at + day), domain::ACTIVE_DISCOVERY_MS);
        game.lifecycle = GameLifecycle::Live;
        game.status = GameStatus::In;
        save(&mut pipeline, &game, at + day + 1);
        assert_eq!(
            delay(&mut pipeline, at + day + 1),
            domain::UNCOVERED_DISCOVERY_MS
        );
    }

    #[test]
    fn opening_the_pregame_window_reclaims_a_detail_slot_before_selection() {
        let (mut pipeline, observation, at) = detail_fixture(":memory:");
        pipeline.games[0].lifecycle = GameLifecycle::Scheduled;
        pipeline.games[0].status = GameStatus::Pre;
        pipeline.games[0].date = Some(iso(at + feeds::KICKOFF_MARGIN_MS + 1));
        for index in 0..DETAIL_CAPACITY {
            let token = pipeline.token(0);
            let mut row = observation.clone();
            row.id = format!("active-{index}");
            row.url = format!("https://background-{index}.example/game");
            pipeline
                .sources
                .details
                .insert(token, (row, "later".into()));
        }
        let mut before = Batch::default();
        pipeline.plan_details(at, &mut before).unwrap();
        assert!(before.cancel.is_empty());
        assert_eq!(pipeline.next_wake(at), Some(at + 1));
        let mut pregame = Batch::default();
        pipeline.plan_details(at + 1, &mut pregame).unwrap();
        assert_eq!(pregame.cancel.len(), 1);
        pipeline.sources.details.remove(&pregame.cancel[0]);
        pipeline.plan_details(at + 2, &mut pregame).unwrap();
        assert_eq!(detail_ids(&pregame), vec![observation.id]);
    }

    #[test]
    fn full_and_balanced_detail_slots_skip_ranking_until_a_slot_opens() {
        let (mut pipeline, observation, at) = detail_fixture(":memory:");
        for index in 0..8 {
            let token = pipeline.token(0);
            let mut row = observation.clone();
            row.id = format!("active-{index}");
            let game_id = if index < 6 { "100" } else { "later" };
            pipeline
                .sources
                .details
                .insert(token, (row, game_id.into()));
        }
        assert!(pipeline.uncovered_feed_games(at).contains("100"));
        DETAIL_INPUT_REFRESHES.set(0);
        let mut batch = Batch::default();
        pipeline.plan_details(at, &mut batch).unwrap();
        assert!(batch.launch.is_empty() && batch.cancel.is_empty());
        assert_eq!(DETAIL_INPUT_REFRESHES.get(), 0);
        pipeline.sources.details.pop_first();
        pipeline.plan_details(at + 1, &mut batch).unwrap();
        assert_eq!(DETAIL_INPUT_REFRESHES.get(), 1);
    }

    #[test]
    fn blocked_detail_admission_preserves_pending_work_without_reading_the_store() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-views.json"
        ))
        .unwrap();
        let observation: Observation =
            serde_json::from_value(fixtures["cases"][0]["input"]["observations"][0].clone())
                .unwrap();
        for (active, admitted) in [(8, 0), (0, 80)] {
            let mut pipeline = Pipeline::open(":memory:", r#"{"now":100000}"#).unwrap();
            pipeline.resolution_enabled = true;
            pipeline.sources.detail_plan_at = 100_000;
            pipeline.sources.detail_waiting = Some(vec![(observation.clone(), "game".into())]);
            pipeline.sources.detail_admissions = admitted;
            for index in 0..active {
                pipeline.sources.details.insert(
                    Token {
                        id: index,
                        epoch: 0,
                        health_revision: 0,
                    },
                    (observation.clone(), "game".into()),
                );
            }
            pipeline.store.close().unwrap();
            let mut batch = Batch::default();
            assert_eq!(pipeline.plan_details(100_001, &mut batch), Ok(()));
            assert!(batch.launch.is_empty());
            assert_eq!(pipeline.sources.details.len(), active as usize);
            assert_eq!(pipeline.sources.detail_waiting.as_ref().unwrap().len(), 1);
            assert_eq!(pipeline.sources.detail_plan_at, 100_000);
        }
    }
}
