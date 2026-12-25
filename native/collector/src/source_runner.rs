use crate::{
    Collector, CollectorState, collect_listings, detail_html,
    http::{HttpBackend, read_html_with},
    missing_reason,
    pipeline::protocol::{Batch, Effect, Input, Token},
    resolver::{ResolveAction, ResolveFailure, Resolver},
    types::{FetchFailure, Observation, ReadOutcome},
};
use futures_util::future::join_all;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
struct Reader {
    state: Arc<Mutex<CollectorState>>,
    http: HttpBackend,
}

pub(crate) struct SourceRunner {
    reader: Reader,
    requests: HashMap<u64, Request>,
}

struct Request {
    token: Token,
    task: Option<Effect>,
    cancel: CancellationToken,
    output: Arc<Mutex<Option<Output>>>,
}

impl Drop for Request {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

enum Output {
    Ready(Value),
    BrowserPage {
        row: Box<Observation>,
        failure: FetchFailure,
    },
}

impl SourceRunner {
    pub fn new(collector: &Collector) -> Self {
        Self {
            reader: Reader {
                state: collector.state.clone(),
                http: collector.http.clone(),
            },
            requests: HashMap::new(),
        }
    }

    // Keep source pages on the native side of the worker boundary. The coordinator
    // still delivers completions in order alongside schedule updates and cancellations.
    pub fn capture(&mut self, batch: &mut Batch) {
        for token in &batch.cancel {
            if let Some(request) = self.requests.get(&token.id).filter(|r| r.token == *token) {
                request.cancel.cancel();
            }
        }
        for effect in &mut batch.launch {
            let token = match effect {
                Effect::Listing { token, .. }
                | Effect::Detail { token, .. }
                | Effect::Resolve { token, .. } => *token,
                _ => continue,
            };
            let task = std::mem::replace(effect, Effect::Collect { token });
            self.requests.insert(
                token.id,
                Request {
                    token,
                    task: Some(task),
                    cancel: CancellationToken::new(),
                    output: Arc::default(),
                },
            );
        }
    }

    pub fn start<'env>(
        &mut self,
        env: &'env napi::Env,
        id: u64,
        at: Option<i64>,
    ) -> napi::Result<napi::bindgen_prelude::Object<'env>> {
        let request = self
            .requests
            .get_mut(&id)
            .ok_or_else(|| napi::Error::from_reason("Unknown source request"))?;
        let task = request
            .task
            .take()
            .ok_or_else(|| napi::Error::from_reason("Source request already started"))?;
        let reader = self.reader.clone();
        let cancel = request.cancel.clone();
        let output = request.output.clone();
        let (deferred, promise) = env.create_deferred::<Option<String>, _>()?;
        crate::runtime()?.spawn(async move {
            let result = reader.run(task, at, &cancel).await;
            let fallback = match &result {
                Output::BrowserPage { row, .. } => Some(row.url.clone()),
                Output::Ready(_) => None,
            };
            *output.lock() = Some(result);
            deferred.resolve(move |_| Ok(fallback));
        });
        Ok(promise)
    }

    pub fn finish(&mut self, input: &mut Input) {
        match input {
            Input::Complete { token, result } => self.finish_one(token, result),
            Input::Collected { results } => {
                for row in results {
                    self.finish_one(&row.token, &mut row.result);
                }
            }
            _ => {}
        }
    }

    fn finish_one(&mut self, token: &Token, result: &mut Value) {
        if self
            .requests
            .get(&token.id)
            .is_none_or(|r| r.token != *token)
        {
            return;
        }
        let request = self
            .requests
            .remove(&token.id)
            .expect("checked source request");
        if result.is_object() {
            return;
        }
        *result = match request.output.lock().take() {
            Some(Output::Ready(value)) => value,
            Some(Output::BrowserPage { row, failure }) => match result.take() {
                Value::String(body) => detail(*row, body),
                _ => failed(failure),
            },
            None => error("request-failed", 0),
        };
    }
}

fn error(message: &str, retry_after_ms: u64) -> Value {
    json!({"kind":"error", "message":message, "retryAfterMs":retry_after_ms})
}

fn failed(failure: FetchFailure) -> Value {
    error(&failure.message, failure.retry_after_ms.unwrap_or_default())
}

fn detail(row: Observation, body: String) -> Value {
    let enriched = detail_html::enrich_html_observation(&row, &body).unwrap_or(row);
    let mut value = json!({"observation":enriched});
    value["body"] = Value::String(body);
    value
}

impl Reader {
    async fn run(&self, task: Effect, clock: Option<i64>, cancel: &CancellationToken) -> Output {
        let result = match task {
            Effect::Listing { sources, .. } => {
                let url = &sources[0].url;
                let (body, partial) =
                    match read_html_with(&self.http, &self.state, url, cancel).await {
                        ReadOutcome::Complete(body) => (body, None),
                        ReadOutcome::Partial { body, failure } => (body, Some(failure)),
                        ReadOutcome::Failed(failure) => return Output::Ready(failed(failure)),
                    };
                let at = clock.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
                match collect_listings(&self.state, &sources, &body, at) {
                    Ok(listings) => Value::Array(
                        listings
                            .into_iter()
                            .map(|listing| {
                                let mut value = json!(listing);
                                value["at"] = json!(at);
                                if let Some(partial) = &partial {
                                    value["partial"] = json!({"failure":partial.message,
                                "retryAfterMs":partial.retry_after_ms.unwrap_or_default()});
                                }
                                value
                            })
                            .collect(),
                    ),
                    Err(message) => error(message, 0),
                }
            }
            Effect::Detail { observation, .. } => {
                let Ok(row) = serde_json::from_value::<Observation>(observation) else {
                    return Output::Ready(error("parser-changed", 0));
                };
                match read_html_with(&self.http, &self.state, &row.url, cancel).await {
                    ReadOutcome::Complete(body) => detail(row, body),
                    ReadOutcome::Failed(failure) if failure.message == "http-403" => {
                        return Output::BrowserPage {
                            row: Box::new(row),
                            failure,
                        };
                    }
                    ReadOutcome::Partial { failure, .. } | ReadOutcome::Failed(failure) => {
                        failed(failure)
                    }
                }
            }
            Effect::Resolve {
                game_id,
                observation,
                body,
                ..
            } => {
                let Ok(row) = serde_json::from_value(observation) else {
                    return Output::Ready(error("parser-changed", 0));
                };
                self.resolve(&game_id, &row, &body, cancel).await
            }
            _ => unreachable!("only source requests are captured"),
        };
        Output::Ready(result)
    }

    async fn resolve(
        &self,
        game: &str,
        row: &Observation,
        body: &str,
        cancel: &CancellationToken,
    ) -> Value {
        let registry = self.state.lock().registry.clone();
        let (mut resolver, mut action) = Resolver::for_source(game, row, body, &registry);
        let mut failures = Vec::new();
        loop {
            if cancel.is_cancelled() {
                return error("aborted", 0);
            }
            resolver.label_action(&mut action);
            match action {
                ResolveAction::Done { players } => {
                    if !players.is_empty() {
                        return json!({"players":players});
                    }
                    let reason = missing_reason(row, body);
                    return json!({"players":[], "reason":reason});
                }
                ResolveAction::Failed { error: failure } => {
                    let retry = failure
                        .read_error_id
                        .and_then(|index| failures.get(index as usize))
                        .copied()
                        .unwrap_or_default();
                    return error(&failure.message, retry);
                }
                ResolveAction::ReadBatch { requests, .. } => {
                    let pages = join_all(
                        requests
                            .iter()
                            .map(|r| read_html_with(&self.http, &self.state, &r.url, cancel)),
                    )
                    .await;
                    let replies = pages
                        .into_iter()
                        .map(|page| match page {
                            ReadOutcome::Complete(body) => Ok(body),
                            ReadOutcome::Failed(failure) | ReadOutcome::Partial { failure, .. } => {
                                let id = failures.len() as u32;
                                failures.push(failure.retry_after_ms.unwrap_or_default());
                                Err(ResolveFailure {
                                    name: "Error".into(),
                                    message: failure.message,
                                    read_error_id: Some(id),
                                })
                            }
                        })
                        .collect();
                    action = resolver.advance(replies);
                }
            }
        }
    }
}
