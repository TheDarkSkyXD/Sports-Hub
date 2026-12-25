use super::model::{
    DetailEvidence, Game, Observation, Partition, SourceAttempt, SourceEventBinding,
};
use super::observations::{Details, EvidenceRow, EvidenceRows, Observations, ROW_LIMIT};
use chrono::{Datelike, Utc};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, HashSet},
    path::Path,
    sync::Arc,
    time::Duration,
};

type Result<T> = std::result::Result<T, String>;
type CatalogPayloads = (String, Option<String>, Option<String>);
const DAY: i64 = 86_400_000;
const CHECK_RETENTION: i64 = DAY;
const DEFAULT_RETENTION: i64 = 1440;
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS partitions (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS finals (id TEXT PRIMARY KEY, payload TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS observations (id TEXT PRIMARY KEY, payload TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS source_event_bindings (source_id TEXT NOT NULL, event_id TEXT NOT NULL, url TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(source_id,event_id,url)) STRICT;
CREATE TABLE IF NOT EXISTS details (observation_id TEXT PRIMARY KEY, payload TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS working_feeds (game_id TEXT NOT NULL, candidate_id TEXT NOT NULL, identity_hash TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(game_id,candidate_id)) STRICT;
CREATE INDEX IF NOT EXISTS working_identity ON working_feeds(game_id,identity_hash);
CREATE TABLE IF NOT EXISTS feed_checks (game_id TEXT NOT NULL, identity_hash TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(game_id,identity_hash)) STRICT;
CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS source_catalogs (id TEXT PRIMARY KEY, current_payload TEXT NOT NULL, complete_payload TEXT, previous_payload TEXT) STRICT;
CREATE TABLE IF NOT EXISTS catalog_attempts (source_id TEXT NOT NULL, league TEXT NOT NULL, at INTEGER NOT NULL, outcome TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(source_id,league,at,outcome)) STRICT;
CREATE TABLE IF NOT EXISTS aliases (id TEXT PRIMARY KEY, game_id TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS alias_conflicts (id TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS diagnostics (id INTEGER PRIMARY KEY, source_id TEXT NOT NULL, at INTEGER NOT NULL, outcome TEXT NOT NULL, count INTEGER NOT NULL, error TEXT) STRICT;
CREATE TABLE IF NOT EXISTS memberships (season INTEGER PRIMARY KEY, payload TEXT NOT NULL, at INTEGER NOT NULL) STRICT;";

fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}
fn encode<T: Serialize>(value: &T) -> Result<String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}
fn decode<T: DeserializeOwned>(value: &str) -> Result<T> {
    serde_json::from_str(value).map_err(|e| e.to_string())
}
fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key].as_str().ok_or_else(|| format!("invalid-{key}"))
}
fn number(value: &Value, key: &str) -> Result<i64> {
    value[key].as_i64().ok_or_else(|| format!("invalid-{key}"))
}
fn array(value: &Value) -> Result<&[Value]> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| "invalid-array".into())
}
fn valid_payload(kind: &str, value: &Value) -> bool {
    match kind {
        "attempt" => valid_attempt(value),
        "catalog" => super::catalog::validate_stored_catalog(
            if value["catalog"].get("catalogIssues").is_some() {
                "sportsurge-v2"
            } else {
                "streameast"
            },
            value,
        )
        .is_ok(),
        _ => super::model::validate_payload(kind, value).is_ok(),
    }
}
fn require(kind: &str, value: &Value) -> Result<()> {
    if valid_payload(kind, value) {
        Ok(())
    } else {
        Err(format!("invalid-{kind}"))
    }
}
fn valid_attempt(value: &Value) -> bool {
    value["at"].is_number()
        && matches!(
            value["outcome"].as_str(),
            Some("parsed" | "empty" | "parser-changed" | "failed" | "unsupported")
        )
        && value.get("count").is_none_or(|v| v.as_u64().is_some())
        && value.get("failures").is_none_or(|v| v.as_u64().is_some())
        && value.get("nextEligibleAt").is_none_or(Value::is_number)
        && value
            .get("parserVersion")
            .is_none_or(|v| v.as_u64().is_some_and(|n| n > 0))
        && value.get("failure").is_none_or(|v| {
            <super::model::SourceFailure as serde::Deserialize>::deserialize(v).is_ok()
        })
}
fn canonical_attempt(value: &Value) -> Value {
    let mut result = serde_json::Map::new();
    for key in [
        "at",
        "outcome",
        "failure",
        "count",
        "failures",
        "nextEligibleAt",
        "parserVersion",
    ] {
        if let Some(value) = value.get(key) {
            result.insert(key.into(), value.clone());
        }
    }
    Value::Object(result)
}
#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(process: *mut std::ffi::c_void, code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        fn GetLastError() -> u32;
    }
    unsafe {
        let handle = OpenProcess(0x1000, 0, pid);
        if handle.is_null() {
            return GetLastError() == 5;
        }
        let mut code = 0;
        let queried = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        queried != 0 && code == 259
    }
}
#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    unsafe { kill(pid, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(1) }
}
#[cfg(not(any(unix, windows)))]
fn process_alive(pid: u32) -> bool {
    pid == std::process::id()
}

// Keep both winners. A corrected listing can be older than a retained browser attempt.
#[derive(Clone, Default)]
struct SourceAttempts {
    listings: serde_json::Map<String, Value>,
    catalogs: BTreeMap<String, (i64, Value)>,
    typed: Option<Arc<BTreeMap<String, SourceAttempt>>>,
}

impl SourceAttempts {
    fn listing(&mut self, id: String, value: &Value) {
        let attempt = if value.get("nextEligibleAt").is_some() {
            canonical_attempt(value)
        } else if value["outcome"] == "failed" {
            json!({"at":value["at"],"outcome":"failed","failure":super::domain::source_failure(value["error"].as_str().unwrap_or_default()),"failures":0,"nextEligibleAt":0})
        } else {
            json!({"at":value["at"],"outcome":value["outcome"],"failures":0,"nextEligibleAt":0})
        };
        self.listings.insert(id.clone(), attempt);
        self.update_typed(&id);
    }

    fn catalog(&mut self, id: &str, stored_at: i64, value: &Value) {
        // Match the persisted order. The first inserted row wins exact ties.
        if self.catalogs.get(id).is_none_or(|(prior_at, prior)| {
            (value["at"].as_f64(), stored_at) > (prior["at"].as_f64(), *prior_at)
        }) {
            self.catalogs
                .insert(id.into(), (stored_at, canonical_attempt(value)));
            self.update_typed(id);
        }
    }

    fn parse(mut attempt: Value) -> Result<SourceAttempt> {
        for key in ["at", "nextEligibleAt"] {
            if let Some(value) = attempt.get_mut(key)
                && value.is_f64()
                && let Some(number) = value.as_f64()
            {
                let rounded = number.ceil();
                if rounded >= i64::MIN as f64 && rounded <= i64::MAX as f64 {
                    *value = json!(rounded as i64);
                }
            }
        }
        serde_json::from_value(attempt).map_err(|e| e.to_string())
    }

    fn catalog_wins(listing: Option<&Value>, catalog: &Value) -> bool {
        listing.is_none_or(|prior| catalog["at"].as_f64() > prior["at"].as_f64())
    }
    fn update_typed(&mut self, id: &str) {
        let Some(rows) = &mut self.typed else { return };
        let listing = self.listings.get(id);
        let catalog = self.catalogs.get(id).map(|(_, value)| value);
        let current = catalog
            .filter(|value| Self::catalog_wins(listing, value))
            .or(listing);
        if let Some(value) = current
            && let Ok(attempt) = Self::parse(value.clone())
        {
            Arc::make_mut(rows).insert(id.to_owned(), attempt);
        } else {
            self.typed = None;
        }
    }

    fn latest(mut self) -> serde_json::Map<String, Value> {
        for (id, (_, attempt)) in self.catalogs {
            if Self::catalog_wins(self.listings.get(&id), &attempt) {
                self.listings.insert(id, attempt);
            }
        }
        self.listings
    }
}

type Snapshot<T> = RefCell<Option<(i64, T)>>;

#[derive(Clone)]
struct BindingSnapshot {
    rows: Arc<Vec<SourceEventBinding>>,
    row_ids: Arc<[i64]>,
    complete: bool,
}

impl BindingSnapshot {
    fn updated(self, mut changes: BTreeMap<i64, SourceEventBinding>) -> Option<Self> {
        if !self.complete {
            return None;
        }
        let mut rows: Vec<_> = self
            .row_ids
            .iter()
            .copied()
            .zip(Arc::unwrap_or_clone(self.rows))
            .map(|(id, prior)| (id, changes.remove(&id).unwrap_or(prior)))
            .collect();
        rows.extend(changes);
        if rows.len() > ROW_LIMIT {
            return None;
        }
        rows.sort_unstable_by_key(|(id, row)| (std::cmp::Reverse(row.observed_at), *id));
        let (ids, rows): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
        Some(Self {
            rows: Arc::new(rows),
            row_ids: ids.into(),
            complete: true,
        })
    }
}

fn retire_rows<T: EvidenceRow + Clone>(
    cache: &Snapshot<Arc<EvidenceRows<T>>>,
    ids: &HashSet<String>,
) {
    if let Some((version, current)) = cache.take()
        && let Some(rows) = current.without(ids)
    {
        cache.replace(Some((version, Arc::new(rows))));
    }
}

fn parse_observation(payload: &str) -> Result<Option<Observation>> {
    Ok(super::model::stored_observation(&decode(payload)?))
}

fn parse_detail(payload: &str) -> Result<Option<DetailEvidence>> {
    Ok(decode::<DetailEvidence>(payload)
        .ok()
        .filter(DetailEvidence::valid))
}

pub(super) struct ListingWrite<'a> {
    pub id: &'a str,
    pub attempt: &'a Value,
    pub observations: &'a [Value],
    pub bindings: &'a [Value],
}

pub struct Store {
    db: Option<Connection>,
    owner_token: String,
    previous_catalog_column: bool,
    source_attempt_cache: Snapshot<SourceAttempts>,
    sportsurge_cache: Snapshot<Arc<Value>>,
    streameast_cache: Snapshot<Arc<Value>>,
    partition_time_cache: Snapshot<BTreeMap<String, i64>>,
    partition_cache: Snapshot<BTreeMap<String, Arc<Partition>>>,
    final_cache: Snapshot<Arc<[Game]>>,
    observation_cache: Snapshot<Arc<Observations>>,
    binding_cache: Snapshot<BindingSnapshot>,
    detail_input_revision: Cell<u64>,
    detail_cache: Snapshot<Arc<Details>>,
    #[cfg(test)]
    attempt_decodes: std::cell::Cell<usize>,
    #[cfg(test)]
    detail_reads: Cell<usize>,
    #[cfg(test)]
    final_reads: Cell<usize>,
    #[cfg(test)]
    pub(super) partition_reads: Cell<usize>,
    #[cfg(test)]
    partition_time_reads: Cell<usize>,
    #[cfg(test)]
    observation_reads: Cell<usize>,
    #[cfg(test)]
    cleanup_decodes: Cell<usize>,
    #[cfg(test)]
    binding_reads: Cell<usize>,
}

impl Store {
    pub fn open(
        path: impl AsRef<Path>,
        owner_token: Option<&str>,
        reclaim_token: Option<&str>,
    ) -> Result<Self> {
        let mut db = Connection::open(path).map_err(sql)?;
        db.busy_timeout(Duration::from_secs(5)).map_err(sql)?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA cache_size=-16384;
             PRAGMA mmap_size=33554432;",
        )
        .map_err(sql)?;
        let setup = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql)?;
        setup
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS owner (
                 slot INTEGER PRIMARY KEY CHECK(slot=1), token TEXT NOT NULL, pid INTEGER NOT NULL
             ) STRICT;",
            )
            .map_err(sql)?;
        let token = owner_token
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let owner: Option<(i64, String)> = setup
            .query_row("SELECT pid,token FROM owner WHERE slot=1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()
            .map_err(sql)?;
        if let Some((pid, old_token)) = owner
            && u32::try_from(pid).is_ok_and(process_alive)
            && Some(old_token.as_str()) != reclaim_token
        {
            return Err("football-writer-already-active".into());
        }
        setup.execute(
            "INSERT INTO owner VALUES (1,?,?) ON CONFLICT(slot) DO UPDATE SET token=excluded.token,pid=excluded.pid",
            params![token, std::process::id()],
        ).map_err(sql)?;
        setup.execute_batch(SCHEMA).map_err(sql)?;
        let version: i64 = setup
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(sql)?;
        if version == 0 {
            setup.execute_batch("PRAGMA user_version=1").map_err(sql)?;
        }
        setup.commit().map_err(sql)?;
        let mut store = Self {
            db: Some(db),
            owner_token: token,
            previous_catalog_column: false,
            source_attempt_cache: RefCell::new(None),
            sportsurge_cache: RefCell::new(None),
            streameast_cache: RefCell::new(None),
            partition_time_cache: RefCell::new(None),
            partition_cache: RefCell::new(None),
            final_cache: RefCell::new(None),
            observation_cache: RefCell::new(None),
            binding_cache: RefCell::new(None),
            detail_input_revision: Cell::new(0),
            detail_cache: RefCell::new(None),
            #[cfg(test)]
            attempt_decodes: std::cell::Cell::new(0),
            #[cfg(test)]
            detail_reads: Cell::new(0),
            #[cfg(test)]
            final_reads: Cell::new(0),
            #[cfg(test)]
            partition_reads: Cell::new(0),
            #[cfg(test)]
            partition_time_reads: Cell::new(0),
            #[cfg(test)]
            observation_reads: Cell::new(0),
            #[cfg(test)]
            cleanup_decodes: Cell::new(0),
            #[cfg(test)]
            binding_reads: Cell::new(0),
        };
        let previous_catalog_column = store
            .db()?
            .prepare("PRAGMA table_info(source_catalogs)")
            .map_err(sql)?
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(sql)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql)?
            .iter()
            .any(|s| s == "previous_payload");
        store.previous_catalog_column = previous_catalog_column;
        if store
            .payload(
                "SELECT payload FROM settings WHERE id='finishedGameRetentionMinutes'",
                [],
            )?
            .is_none()
        {
            store.set_finished_game_retention_minutes(DEFAULT_RETENTION)?;
        }
        Ok(store)
    }
    fn db(&self) -> Result<&Connection> {
        self.db
            .as_ref()
            .ok_or_else(|| "football-store-closed".into())
    }
    fn payload<P: rusqlite::Params>(&self, query: &str, args: P) -> Result<Option<String>> {
        self.db()?
            .query_row(query, args, |r| r.get(0))
            .optional()
            .map_err(sql)
    }
    fn rows<P: rusqlite::Params>(&self, query: &str, args: P, kind: &str) -> Result<Vec<Value>> {
        let payloads = self
            .db()?
            .prepare(query)
            .map_err(sql)?
            .query_map(args, |r| r.get::<_, String>(0))
            .map_err(sql)?
            .map(|row| row.map_err(sql))
            .collect::<Result<Vec<_>>>()?;
        let mut values = Vec::new();
        for payload in payloads {
            let value = match decode::<Value>(&payload) {
                Ok(value) => value,
                Err(_) if kind == "detail" => continue,
                Err(error) => return Err(error),
            };
            if valid_payload(kind, &value) {
                values.push(value);
            }
        }
        Ok(values)
    }
    fn read_payload<T: DeserializeOwned, P: rusqlite::Params>(
        &self,
        query: &str,
        args: P,
        kind: &str,
    ) -> Result<Option<T>> {
        let Some(payload) = self.payload(query, args)? else {
            return Ok(None);
        };
        let value: Value = decode(&payload)?;
        if !valid_payload(kind, &value) {
            return Ok(None);
        }
        serde_json::from_value(value)
            .map(Some)
            .map_err(|error| error.to_string())
    }
    fn transaction<T>(&self, operation: impl FnOnce() -> Result<T>) -> Result<T> {
        self.db()?.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
        match operation() {
            Ok(value) => {
                if let Err(e) = self.db()?.execute_batch("COMMIT") {
                    let _ = self.db()?.execute_batch("ROLLBACK");
                    return Err(sql(e));
                }
                Ok(value)
            }
            Err(error) => {
                let _ = self.db()?.execute_batch("ROLLBACK");
                Err(error)
            }
        }
    }
    pub fn close(&mut self) -> Result<()> {
        self.detail_cache.borrow_mut().take();
        self.sportsurge_cache.take();
        self.streameast_cache.take();
        if let Some(db) = self.db.take() {
            db.execute(
                "DELETE FROM owner WHERE slot=1 AND token=?",
                [&self.owner_token],
            )
            .map_err(sql)?;
            db.close().map_err(|(_, e)| sql(e))?;
        }
        Ok(())
    }
    pub fn finished_game_retention_minutes(&self) -> Result<i64> {
        let value = self
            .payload(
                "SELECT payload FROM settings WHERE id='finishedGameRetentionMinutes'",
                [],
            )?
            .map(|v| decode::<i64>(&v))
            .transpose()?
            .unwrap_or(DEFAULT_RETENTION);
        if !(5..=10080).contains(&value) {
            return Err("invalid-finished-game-retention".into());
        }
        Ok(value)
    }
    pub fn set_finished_game_retention_minutes(&self, minutes: i64) -> Result<()> {
        if !(5..=10080).contains(&minutes) {
            return Err("invalid-finished-game-retention".into());
        }
        self.partition_cache.take();
        self.final_cache.take();
        self.transaction(|| {
            self.db()?.execute("INSERT INTO settings VALUES ('finishedGameRetentionMinutes',?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",[minutes.to_string()]).map_err(sql)?;
            self.db()?.execute("UPDATE finals SET payload=json_set(payload,'$.graceEndsAt',at+?,'$.finalObservedAt',at)",[minutes*60000]).map_err(sql)?;
            let finals=self.read_finals()?;
            let partitions=self.db()?.prepare("SELECT id,payload FROM partitions").map_err(sql)?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).map_err(sql)?.collect::<std::result::Result<Vec<_>,_>>().map_err(sql)?;
            for(id,payload)in partitions {if let Ok(mut partition)=decode::<Partition>(&payload) {for game in &mut partition.games {if let Some(final_game)=finals.iter().find(|g|g.id==game.id){*game=final_game.clone();}}self.db()?.execute("UPDATE partitions SET payload=? WHERE id=?",params![encode(&partition)?,id]).map_err(sql)?;}}
            Ok(())
        })
    }
    pub fn partition(&self, id: &str) -> Result<Option<Arc<Partition>>> {
        let version = self.data_version()?;
        let mut cache = self.partition_cache.borrow_mut();
        let (saved_version, partitions) = cache.get_or_insert_with(|| (version, BTreeMap::new()));
        if *saved_version != version {
            partitions.clear();
            *saved_version = version;
        }
        if let Some(partition) = partitions.get(id) {
            return Ok(Some(Arc::clone(partition)));
        }
        #[cfg(test)]
        self.partition_reads.set(self.partition_reads.get() + 1);
        let partition = self
            .read_payload::<Partition, _>(
                "SELECT payload FROM partitions WHERE id=?",
                [id],
                "partition",
            )?
            .map(Arc::new);
        if let Some(partition) = &partition {
            partitions.insert(id.to_owned(), Arc::clone(partition));
        }
        Ok(partition)
    }
    pub fn partition_times(&self) -> Result<BTreeMap<String, i64>> {
        self.cached(&self.partition_time_cache, Self::read_partition_times)
    }
    fn read_partition_times(&self) -> Result<BTreeMap<String, i64>> {
        #[cfg(test)]
        self.partition_time_reads
            .set(self.partition_time_reads.get() + 1);
        let mut statement = self
            .db()?
            .prepare(
                r#"SELECT id,CAST(at AS REAL) FROM (
            SELECT id,CASE WHEN instr(payload,char(92))=0 AND
                instr(substr(payload,instr(payload,'"at"')+4),'"at"')=0
                THEN json_extract(payload,'$.at')
                ELSE (SELECT value FROM json_each(payload) WHERE key='at' ORDER BY id DESC LIMIT 1)
            END AS at FROM partitions WHERE json_valid(payload)
        ) WHERE typeof(at) IN ('integer','real')"#,
            )
            .map_err(sql)?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
            })
            .map_err(sql)?;
        rows.filter_map(|row| match row {
            Ok((id, at)) if at.is_finite() && at >= i64::MIN as f64 && at < i64::MAX as f64 => {
                Some(Ok((id, at.ceil() as i64)))
            }
            Ok(_) => None,
            Err(error) => Some(Err(sql(error))),
        })
        .collect()
    }
    pub fn save_partition(&self, id: &str, value: &Partition, received_at: i64) -> Result<()> {
        let changed = self.transaction(|| {
            let mut partition = value.clone();
            let mut changed = false;
            for game in &mut partition.games {
                if game.lifecycle == super::model::GameLifecycle::Final {
                    let observed = self.db()?.query_row("SELECT at FROM finals WHERE id=?", [&game.id],
                        |row| row.get::<_, i64>(0)).optional().map_err(sql)?.unwrap_or(received_at);
                    *game = super::domain::record_final(game, observed, self.finished_game_retention_minutes()?);
                    changed |= self.db()?.execute(
                        "INSERT INTO finals VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET
                         payload=excluded.payload WHERE finals.payload != excluded.payload",
                        params![game.id, encode(game)?, observed],
                    ).map_err(sql)? > 0;
                }
            }
            self.db()?.execute("INSERT INTO partitions VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                params![id, encode(&partition)?]).map_err(sql)?;
            Ok(changed)
        })?;
        if changed {
            self.final_cache.take();
        }
        if let Some((_, partitions)) = self.partition_cache.borrow_mut().as_mut() {
            partitions.remove(id);
        }
        if let Some((_, times)) = self.partition_time_cache.borrow_mut().as_mut() {
            times.insert(id.to_owned(), value.at);
        }
        Ok(())
    }
    pub fn finals(&self) -> Result<Arc<[Game]>> {
        self.cached(&self.final_cache, Self::read_finals)
    }
    fn read_finals(&self) -> Result<Arc<[Game]>> {
        #[cfg(test)]
        self.final_reads.set(self.final_reads.get() + 1);
        self.rows("SELECT payload FROM finals", [], "game")?
            .into_iter()
            .map(|v| serde_json::from_value(v).map_err(|e| e.to_string()))
            .collect()
    }
    fn write_observation(&self, observation: &Value, result: &Value) -> Result<i64> {
        require("observation", observation)?;
        self.db()?
            .prepare_cached(
                "INSERT INTO observations VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET
             payload=excluded.payload, result=excluded.result, at=excluded.at RETURNING rowid",
            )
            .map_err(sql)?
            .query_row(
                params![
                    field(observation, "id")?,
                    encode(observation)?,
                    encode(result)?,
                    number(observation, "observedAt")?
                ],
                |row| row.get(0),
            )
            .map_err(sql)
    }

    fn committed_observations(&self, changes: &[(i64, &Value)]) {
        if changes.is_empty() {
            return;
        }
        self.detail_input_revision
            .set(self.detail_input_revision.get() + changes.len() as u64);
        let Some((version, current)) = self.observation_cache.take() else {
            return;
        };
        let changed: Option<Vec<_>> = changes
            .iter()
            .map(|(id, value)| {
                let row = serde_json::from_value((*value).clone()).ok()?;
                Some((*id, Arc::new(row)))
            })
            .collect();
        if let Some(rows) = changed.and_then(|rows| current.updated(rows)) {
            self.observation_cache
                .replace(Some((version, Arc::new(rows))));
        }
    }

    fn observe_value(&self, observation: &Value, result: &Value) -> Result<()> {
        let id = self.write_observation(observation, result)?;
        self.committed_observations(&[(id, observation)]);
        Ok(())
    }
    pub fn observe(&self, observation: &Observation, result: &super::model::Match) -> Result<()> {
        self.observe_value(
            &serde_json::to_value(observation).map_err(|e| e.to_string())?,
            &serde_json::to_value(result).map_err(|e| e.to_string())?,
        )
    }
    pub fn update_observation_matches(
        &self,
        matches: &[(String, super::model::Match)],
    ) -> Result<()> {
        self.transaction(|| {
            let mut update = self
                .db()?
                .prepare("UPDATE observations SET result=?1 WHERE id=?2 AND result<>?1")
                .map_err(sql)?;
            for (id, result) in matches {
                update.execute(params![encode(result)?, id]).map_err(sql)?;
            }
            Ok(())
        })
    }
    pub fn observations(&self) -> Result<Arc<Observations>> {
        self.cached(&self.observation_cache, Self::read_observations)
    }
    fn read_observations(&self) -> Result<Arc<Observations>> {
        #[cfg(test)]
        self.observation_reads.set(self.observation_reads.get() + 1);
        self.read_evidence(
            "SELECT rowid, payload, id, at FROM observations
             WHERE rowid IN (SELECT rowid FROM observations ORDER BY at DESC, rowid ASC LIMIT ?)",
            parse_observation,
        )
    }
    fn read_evidence<T: EvidenceRow + Send + Sync>(
        &self,
        query: &str,
        parse: fn(&str) -> Result<Option<T>>,
    ) -> Result<Arc<EvidenceRows<T>>> {
        struct Record {
            row_id: i64,
            payload: String,
            id: String,
            at: i64,
        }
        // SQLite sorts only the keys. Restore timestamp order before decoding legacy rows.
        let mut records = self
            .db()?
            .prepare_cached(query)
            .map_err(sql)?
            .query_map([ROW_LIMIT as i64], |row| {
                Ok(Record {
                    row_id: row.get(0)?,
                    payload: row.get(1)?,
                    id: row.get(2)?,
                    at: row.get(3)?,
                })
            })
            .map_err(sql)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql)?;
        records.sort_unstable_by_key(|row| (std::cmp::Reverse(row.at), row.row_id));

        let decode = |batch: &[Record]| {
            let mut rows = Vec::with_capacity(batch.len());
            let mut incremental = true;
            for record in batch {
                let Some(row) = parse(&record.payload)?.filter(|row| row.id() == record.id) else {
                    incremental = false;
                    continue;
                };
                incremental &= row.timestamp() == record.at;
                rows.push((record.row_id, Arc::new(row)));
            }
            Ok::<_, String>((rows, incremental))
        };
        let (rows, incremental) = if records.len() < 768 {
            decode(&records)?
        } else {
            // The connection stays on its owner thread. Join in input order so ties and errors are deterministic.
            std::thread::scope(|scope| {
                let workers = std::thread::available_parallelism().map_or(1, |n| n.get().min(5));
                let mut chunks = records.chunks(records.len().div_ceil(workers));
                let first = chunks.next().expect("large evidence batch");
                let handles = chunks
                    .map(|chunk| {
                        let handle =
                            std::thread::Builder::new().spawn_scoped(scope, move || decode(chunk));
                        (chunk, handle)
                    })
                    .collect::<Vec<_>>();
                let (mut rows, mut complete) = decode(first)?;
                rows.reserve(records.len() - first.len());
                for (chunk, handle) in handles {
                    let (more, valid) = match handle {
                        Ok(worker) => worker.join().map_err(|_| "evidence-reader-failed")??,
                        Err(_) => decode(chunk)?,
                    };
                    rows.extend(more);
                    complete &= valid;
                }
                Ok::<_, String>((rows, complete))
            })?
        };
        Ok(Arc::new(EvidenceRows::new(rows, incremental)))
    }
    fn evidence_for<T: EvidenceRow>(
        &self,
        query: &str,
        id: &str,
        parse: fn(&str) -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        let mut statement = self.db()?.prepare_cached(query).map_err(sql)?;
        let mut cursor = statement.query([id]).map_err(sql)?;
        let Some(raw) = cursor.next().map_err(sql)? else {
            return Ok(None);
        };
        let payload = raw
            .get_ref(0)
            .map_err(sql)?
            .as_str()
            .map_err(|e| e.to_string())?;
        Ok(parse(payload)?.filter(|row| row.id() == id))
    }
    pub fn observation(&self, id: &str) -> Result<Option<Observation>> {
        self.evidence_for(
            "SELECT payload FROM observations WHERE id=?",
            id,
            parse_observation,
        )
    }
    pub fn data_version(&self) -> Result<i64> {
        self.db()?
            .query_row("PRAGMA data_version", [], |row| row.get(0))
            .map_err(sql)
    }
    pub fn detail_input_revision(&self) -> u64 {
        self.detail_input_revision.get()
    }
    fn cached<T: Clone>(
        &self,
        cache: &Snapshot<T>,
        read: impl FnOnce(&Self) -> Result<T>,
    ) -> Result<T> {
        let version = self.data_version()?;
        if let Some((cached_version, value)) = &*cache.borrow()
            && *cached_version == version
        {
            return Ok(value.clone());
        }
        let value = read(self)?;
        cache.replace(Some((version, value.clone())));
        Ok(value)
    }
    pub fn source_attempts(&self) -> Result<Value> {
        self.cached(&self.source_attempt_cache, Self::read_source_attempts)
            .map(|attempts| Value::Object(attempts.latest()))
    }
    fn read_source_attempts(&self) -> Result<SourceAttempts> {
        let mut attempts = SourceAttempts::default();
        let rows = self
            .db()?
            .prepare("SELECT id,payload FROM sources")
            .map_err(sql)?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(sql)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql)?;
        for (id, payload) in rows {
            #[cfg(test)]
            self.attempt_decodes.set(self.attempt_decodes.get() + 1);
            if let Ok(value) = decode::<Value>(&payload)
                && valid_attempt(&value)
            {
                attempts.listing(id, &value);
            }
        }
        #[derive(serde::Deserialize)]
        struct Stamp {
            at: f64,
        }

        // Newest inserts usually win. Reading backwards also lets the first insert win exact ties.
        let mut query = self
            .db()?
            .prepare("SELECT source_id,at,payload FROM catalog_attempts ORDER BY rowid DESC")
            .map_err(sql)?;
        let mut rows = query.query([]).map_err(sql)?;
        while let Some(row) = rows.next().map_err(sql)? {
            let id = row
                .get_ref(0)
                .map_err(sql)?
                .as_str()
                .map_err(|e| e.to_string())?;
            let stored_at: i64 = row.get(1).map_err(sql)?;
            let body = row
                .get_ref(2)
                .map_err(sql)?
                .as_str()
                .map_err(|e| e.to_string())?;
            if let Some((previous_at, previous)) = attempts.catalogs.get(id)
                && let Ok(stamp) = serde_json::from_str::<Stamp>(body)
                && (Some(stamp.at), stored_at) < (previous["at"].as_f64(), *previous_at)
            {
                continue;
            }
            #[cfg(test)]
            self.attempt_decodes.set(self.attempt_decodes.get() + 1);
            let Ok(value) = decode::<Value>(body) else {
                continue;
            };
            if valid_attempt(&value)
                && attempts
                    .catalogs
                    .get(id)
                    .is_none_or(|(previous_at, previous)| {
                        (value["at"].as_f64(), stored_at) >= (previous["at"].as_f64(), *previous_at)
                    })
            {
                attempts
                    .catalogs
                    .insert(id.to_owned(), (stored_at, canonical_attempt(&value)));
            }
        }
        Ok(attempts)
    }
    pub fn typed_source_attempts(&self) -> Result<Arc<BTreeMap<String, SourceAttempt>>> {
        let version = self.data_version()?;
        let mut slot = self.source_attempt_cache.borrow_mut();
        if slot.as_ref().is_none_or(|(saved, _)| *saved != version) {
            *slot = Some((version, self.read_source_attempts()?));
        }
        let (_, attempts) = slot.as_mut().expect("loaded source attempts");
        if let Some(rows) = &attempts.typed {
            return Ok(Arc::clone(rows));
        }
        let rows = attempts
            .clone()
            .latest()
            .into_iter()
            .map(|(id, value)| Ok((id, SourceAttempts::parse(value)?)))
            .collect::<Result<BTreeMap<_, _>>>()?;
        let rows = Arc::new(rows);
        attempts.typed = Some(Arc::clone(&rows));
        Ok(rows)
    }
    pub fn working_feeds(&self) -> Result<Vec<super::model::WorkingFeed>> {
        let rows = self
            .db()?
            .prepare("SELECT game_id,candidate_id,identity_hash,payload FROM working_feeds")
            .map_err(sql)?
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(sql)?
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(sql)?;
        let mut feeds = Vec::new();
        for (game, id, hash, payload) in rows {
            if let Ok(value) = decode::<Value>(&payload)
                && valid_payload("working", &value)
                && value["candidate"]["gameId"] == game
                && value["candidate"]["id"] == id
                && value["identityHash"] == hash
            {
                feeds.push(serde_json::from_value(value).map_err(|e| e.to_string())?);
                continue;
            }
            self.db()?
                .execute(
                    "DELETE FROM working_feeds WHERE game_id=? AND candidate_id=?",
                    params![game, id],
                )
                .map_err(sql)?;
        }
        Ok(feeds)
    }
    pub fn feed_checks(&self, now: i64) -> Result<Vec<super::model::FeedCheck>> {
        let rows=self.db()?.prepare("SELECT game_id,identity_hash,payload,at FROM feed_checks WHERE at > ? AND at <= ? ORDER BY at DESC LIMIT 10000").map_err(sql)?.query_map(params![now-CHECK_RETENTION,now+60000],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?))).map_err(sql)?.collect::<std::result::Result<Vec<_>,_>>().map_err(sql)?;
        Ok(rows
            .into_iter()
            .filter_map(|(game, hash, payload, at)| {
                decode::<Value>(&payload)
                    .ok()
                    .filter(|v| {
                        valid_payload("check", v)
                            && v["gameId"] == game
                            && v["identityHash"] == hash
                            && v["outcome"]["checkedAt"] == at
                    })
                    .and_then(|v| serde_json::from_value(v).ok())
            })
            .collect())
    }
    pub fn save_feed_check(&self, value: &super::model::FeedCheck) -> Result<()> {
        self.save_feed_check_value(&serde_json::to_value(value).map_err(|e| e.to_string())?)
    }
    fn save_feed_check_value(&self, value: &Value) -> Result<()> {
        require("check", value)?;
        self.transaction(|| {
        self.db()?.execute("INSERT INTO feed_checks VALUES (?,?,?,?) ON CONFLICT(game_id,identity_hash) DO UPDATE SET payload=excluded.payload,at=excluded.at",params![field(value,"gameId")?,field(value,"identityHash")?,encode(value)?,number(&value["outcome"],"checkedAt")?]).map_err(sql)?;
        if value["outcome"]["kind"]=="unavailable" {self.db()?.execute("DELETE FROM working_feeds WHERE game_id=? AND identity_hash=?",params![field(value,"gameId")?,field(value,"identityHash")?]).map_err(sql)?;}Ok(())
    })
    }
    pub fn remove_feed_check(&self, game: &str, hash: &str) -> Result<()> {
        self.db()?
            .execute(
                "DELETE FROM feed_checks WHERE game_id=? AND identity_hash=?",
                params![game, hash],
            )
            .map_err(sql)?;
        Ok(())
    }
    pub(super) fn repair_working_identities(
        &self,
        changes: &[(String, String, Vec<super::model::WorkingFeed>)],
    ) -> Result<()> {
        if changes.is_empty() {
            return Ok(());
        }
        self.transaction(|| {
            for (game, hash, feeds) in changes {
                self.replace_working_identity(game, hash, feeds)?;
            }
            Ok(())
        })
    }
    pub fn replace_working_identity(
        &self,
        game: &str,
        hash: &str,
        feeds: &[super::model::WorkingFeed],
    ) -> Result<()> {
        self.replace_working_values(
            game,
            hash,
            &feeds
                .iter()
                .map(serde_json::to_value)
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?,
        )
    }
    fn replace_working_values(&self, game: &str, hash: &str, feeds: &[Value]) -> Result<()> {
        for feed in feeds {
            require("working", feed)?;
            if feed["candidate"]["gameId"] != game || feed["identityHash"] != hash {
                return Err("working-feed-identity-mismatch".into());
            }
        }
        let mut feeds = feeds.iter().collect::<Vec<_>>();
        feeds.sort_by(|a, b| {
            a["candidate"]["id"]
                .as_str()
                .cmp(&b["candidate"]["id"].as_str())
        });
        let payloads = feeds.iter().map(encode).collect::<Result<Vec<_>>>()?;
        let db = self.db()?;
        let previous = db.prepare_cached(
            "SELECT payload FROM working_feeds WHERE game_id=? AND identity_hash=? ORDER BY candidate_id",
        ).map_err(sql)?.query_map(params![game, hash], |row| row.get::<_, String>(0))
            .map_err(sql)?.collect::<std::result::Result<Vec<_>, _>>().map_err(sql)?;
        if previous == payloads {
            return Ok(());
        }
        let replace =
            || {
                if let Some(at) = feeds.iter().filter_map(|v| v["checkedAt"].as_i64()).max() {
                    db.prepare_cached(
                        "DELETE FROM feed_checks WHERE game_id=? AND identity_hash=? AND at <= ?",
                    )
                    .map_err(sql)?
                    .execute(params![game, hash, at])
                    .map_err(sql)?;
                }
                db.prepare_cached("DELETE FROM working_feeds WHERE game_id=? AND identity_hash=?")
                    .map_err(sql)?
                    .execute(params![game, hash])
                    .map_err(sql)?;
                let mut insert = db.prepare_cached(
                "INSERT INTO working_feeds VALUES (?,?,?,?) ON CONFLICT(game_id,candidate_id)
                 DO UPDATE SET identity_hash=excluded.identity_hash,payload=excluded.payload",
            ).map_err(sql)?;
                for (feed, payload) in feeds.iter().zip(payloads) {
                    insert
                        .execute(params![
                            game,
                            field(&feed["candidate"], "id")?,
                            hash,
                            payload
                        ])
                        .map_err(sql)?;
                }
                Ok(())
            };
        if db.is_autocommit() {
            self.transaction(replace)
        } else {
            replace()
        }
    }
    pub fn remove_working_games(&self, games: &[String]) -> Result<()> {
        let mut delete = self
            .db()?
            .prepare_cached("DELETE FROM working_feeds WHERE game_id=?")
            .map_err(sql)?;
        for game in games {
            delete.execute([game]).map_err(sql)?;
        }
        Ok(())
    }
    pub fn source_event_bindings(&self) -> Result<Arc<Vec<SourceEventBinding>>> {
        self.cached(&self.binding_cache, Self::read_source_event_bindings)
            .map(|snapshot| snapshot.rows)
    }
    fn read_source_event_bindings(&self) -> Result<BindingSnapshot> {
        #[cfg(test)]
        self.binding_reads.set(self.binding_reads.get() + 1);
        let mut statement = self.db()?.prepare_cached(
            "SELECT rowid, at, payload FROM source_event_bindings ORDER BY at DESC, rowid ASC LIMIT ?",
        ).map_err(sql)?;
        let mut cursor = statement.query([ROW_LIMIT as i64]).map_err(sql)?;
        let mut rows = Vec::new();
        let mut ids = Vec::new();
        let mut complete = true;
        while let Some(raw) = cursor.next().map_err(sql)? {
            let payload = raw
                .get_ref(2)
                .map_err(sql)?
                .as_str()
                .map_err(|e| e.to_string())?;
            let value: Value = decode(payload)?;
            if !valid_payload("binding", &value) {
                complete = false;
                continue;
            }
            let row: SourceEventBinding =
                serde_json::from_value(value).map_err(|e| e.to_string())?;
            complete &= raw.get::<_, i64>(1).map_err(sql)? == row.observed_at;
            ids.push(raw.get::<_, i64>(0).map_err(sql)?);
            rows.push(row);
        }
        complete &= rows.len() < ROW_LIMIT;
        Ok(BindingSnapshot {
            rows: Arc::new(rows),
            row_ids: ids.into(),
            complete,
        })
    }
    fn write_bindings(&self, bindings: &[Value]) -> Result<BTreeMap<i64, SourceEventBinding>> {
        let mut changes = BTreeMap::new();
        if bindings.is_empty() {
            return Ok(changes);
        }
        let mut statement = self.db()?.prepare_cached(
            "INSERT INTO source_event_bindings VALUES (?,?,?,?,?)
             ON CONFLICT(source_id,event_id,url) DO UPDATE SET payload=excluded.payload,at=excluded.at
             RETURNING rowid",
        ).map_err(sql)?;
        for value in bindings {
            require("binding", value)?;
            let row: SourceEventBinding =
                serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
            let id = statement
                .query_row(
                    params![
                        row.source_id,
                        row.event_id,
                        row.url,
                        encode(value)?,
                        row.observed_at
                    ],
                    |entry| entry.get(0),
                )
                .map_err(sql)?;
            changes.insert(id, row);
        }
        Ok(changes)
    }
    fn committed_bindings(&self, changes: BTreeMap<i64, SourceEventBinding>) {
        if !changes.is_empty()
            && let Some((version, old)) = self.binding_cache.take()
            && let Some(snapshot) = old.updated(changes)
        {
            self.binding_cache.replace(Some((version, snapshot)));
        }
    }
    pub fn collection_history(&self, now: i64) -> Result<Vec<super::model::CollectionAttempt>> {
        let mut statement = self
            .db()?
            .prepare(
                "SELECT source_id, at, outcome, count FROM diagnostics
             WHERE at >= ? ORDER BY at DESC, source_id ASC, id DESC",
            )
            .map_err(sql)?;
        let mut rows = statement.query([now - DAY]).map_err(sql)?;
        let mut counts = std::collections::HashMap::new();
        let mut history = Vec::new();
        while let Some(row) = rows.next().map_err(sql)? {
            let source: String = row.get(0).map_err(sql)?;
            let seen = counts.entry(source.clone()).or_insert(0);
            if *seen == 16 {
                continue;
            }
            *seen += 1;
            let count: i64 = row.get(3).map_err(sql)?;
            let outcome: String = row.get(2).map_err(sql)?;
            let (Ok(count), Ok(outcome)) = (
                u64::try_from(count),
                serde_json::from_value(Value::String(outcome)),
            ) else {
                continue;
            };
            let (source_id, league) = source
                .rsplit_once(':')
                .and_then(|(id, league)| {
                    serde_json::from_value(json!(league))
                        .ok()
                        .map(|league| (id.to_owned(), Some(league)))
                })
                .unwrap_or((source, None));
            history.push(super::model::CollectionAttempt {
                source_id,
                league,
                at: row.get(1).map_err(sql)?,
                outcome,
                count,
            });
        }
        Ok(history)
    }
    fn record_catalog_attempts(&self, id: &str, catalog: &Value) -> Result<Vec<(i64, Value)>> {
        let mut inserted = Vec::new();
        let Some(categories) = catalog["categories"].as_object() else {
            return Err("invalid-catalog-categories".into());
        };
        for (league, category) in categories {
            let kind = field(category, "kind")?;
            if kind == "pending" {
                continue;
            }
            let at = number(category, "at")?;
            let count = if kind == "collected" {
                catalog["events"].as_array().map_or(0, |events| {
                    events
                        .iter()
                        .filter(|event| event["league"] == *league)
                        .count() as i64
                })
            } else {
                0
            };
            let partial = ["rejectedGames", "catalogIssues"].iter().any(|key| {
                catalog[key]
                    .as_array()
                    .is_some_and(|events| events.iter().any(|event| event["league"] == *league))
            });
            let reason = category["reason"].as_str();
            let outcome = if kind == "collected" {
                if partial {
                    "parser-changed"
                } else if count > 0 {
                    "parsed"
                } else {
                    "empty"
                }
            } else if reason == Some("parser-changed") {
                "parser-changed"
            } else {
                "failed"
            };
            let failure = if kind == "failed" && outcome == "failed" {
                Some(match reason {
                    Some("timeout") => "timed-out",
                    Some("blocked") => "blocked",
                    Some("rate-limited") => "rate-limited",
                    _ => "upstream-error",
                })
            } else {
                None
            };
            let prior=self.payload("SELECT payload FROM catalog_attempts WHERE source_id=? AND league=? ORDER BY at DESC LIMIT 1",params![id,league])?.and_then(|s|decode::<Value>(&s).ok()).filter(valid_attempt);
            let failures = if matches!(outcome, "parsed" | "empty") {
                0
            } else {
                prior
                    .as_ref()
                    .and_then(|v| v["failures"].as_i64())
                    .unwrap_or_default()
                    + 1
            };
            let delay = if kind == "collected" && !partial {
                if count > 0 { 1_800_000 } else { 18_000_000 }
            } else {
                300_000
            };
            let mut attempt = json!({"at":at,"outcome":outcome,"count":count,"failures":failures,"nextEligibleAt":at+delay});
            if let Some(failure) = failure {
                attempt["failure"] = json!(failure);
            }
            if kind == "failed" {
                attempt["catalogReason"] = json!(reason);
            }
            let changes = self
                .db()?
                .execute(
                    "INSERT OR IGNORE INTO catalog_attempts VALUES (?,?,?,?,?)",
                    params![id, league, at, outcome, encode(&attempt)?],
                )
                .map_err(sql)?;
            if changes > 0 {
                inserted.push((at, attempt));
                self.db()?.execute("INSERT INTO diagnostics (source_id,at,outcome,count,error) VALUES (?,?,?,?,?)",params![format!("{id}:{league}"),at,outcome,count,if kind=="failed"{reason}else{None}]).map_err(sql)?;
            }
        }
        Ok(inserted)
    }
    pub fn save_listing_attempt(
        &self,
        id: &str,
        value: &Value,
        observations: &[Value],
        bindings: &[Value],
    ) -> Result<()> {
        self.save_listing_batch([ListingWrite {
            id,
            attempt: value,
            observations,
            bindings,
        }])
    }

    pub(super) fn save_listing_batch<'a>(
        &self,
        listings: impl IntoIterator<Item = ListingWrite<'a>>,
    ) -> Result<()> {
        let mut changed = Vec::new();
        let mut assigned = BTreeMap::new();
        let mut saved = Vec::new();
        self.transaction(|| {
            let db = self.db()?;
            let mut source = db.prepare_cached(
                "INSERT INTO sources VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload"
            ).map_err(sql)?;
            let mut diagnostic = db.prepare_cached(
                "INSERT INTO diagnostics (source_id,at,outcome,count,error) VALUES (?,?,?,?,?)"
            ).map_err(sql)?;
            for ListingWrite { id, attempt, observations, bindings } in listings {
                require("attempt", attempt)?;
                let value = canonical_attempt(attempt);
                source.execute(params![id, encode(&value)?]).map_err(sql)?;
                changed.reserve(observations.len());
                for row in observations {
                    let observation = &row["observation"];
                    let row_id = self.write_observation(observation, &row["result"])?;
                    changed.push((row_id, observation));
                }
                assigned.extend(self.write_bindings(bindings)?);
                diagnostic.execute(params![
                    id, number(&value, "at")?, field(&value, "outcome")?,
                    value["count"].as_i64().unwrap_or_default(), value["failure"].as_str()
                ]).map_err(sql)?;
                saved.push((id, value));
            }
            Ok(())
        })?;
        self.committed_bindings(assigned);
        self.committed_observations(&changed);
        if let Some((_, attempts)) = self.source_attempt_cache.borrow_mut().as_mut() {
            for (id, value) in saved {
                attempts.listing(id.to_owned(), &value);
            }
        }
        Ok(())
    }
    pub fn detail_evidence(&self) -> Result<Arc<Details>> {
        self.cached(&self.detail_cache, Self::read_details)
    }
    // History includes readable legacy rows. Only a matching SQLite key can supply a game's player.
    fn detail_history(&self) -> Result<Vec<DetailEvidence>> {
        let mut statement = self
            .db()?
            .prepare_cached("SELECT payload FROM details ORDER BY at DESC, rowid ASC LIMIT ?")
            .map_err(sql)?;
        let mut cursor = statement.query([ROW_LIMIT as i64]).map_err(sql)?;
        let mut history = Vec::new();
        while let Some(raw) = cursor.next().map_err(sql)? {
            let payload = raw
                .get_ref(0)
                .map_err(sql)?
                .as_str()
                .map_err(|e| e.to_string())?;
            if let Some(detail) = parse_detail(payload)? {
                history.push(detail);
            }
        }
        Ok(history)
    }
    fn read_details(&self) -> Result<Arc<Details>> {
        #[cfg(test)]
        self.detail_reads.set(self.detail_reads.get() + 1);
        self.read_evidence(
            "SELECT rowid, payload, observation_id, at FROM details
             WHERE rowid IN (SELECT rowid FROM details ORDER BY at DESC, rowid ASC LIMIT ?)",
            parse_detail,
        )
    }
    pub fn detail_for(&self, observation_id: &str) -> Result<Option<DetailEvidence>> {
        self.evidence_for(
            "SELECT payload FROM details WHERE observation_id=?",
            observation_id,
            parse_detail,
        )
    }
    pub fn save_detail_evidence(&self, value: &Value, observation: Option<&Value>) -> Result<()> {
        self.save_detail_rows([(value, observation)])
    }

    pub(super) fn save_detail_rows<'a>(
        &self,
        rows: impl IntoIterator<Item = (&'a Value, Option<&'a Value>)>,
    ) -> Result<()> {
        let (changes, details) =
            self.transaction(|| {
                let mut changes = Vec::new();
                let mut details = Vec::new();
                let mut insert = self.db()?.prepare_cached(
                "INSERT INTO details VALUES (?,?,?) ON CONFLICT(observation_id) DO UPDATE SET
                 payload=excluded.payload, at=excluded.at RETURNING rowid"
            ).map_err(sql)?;
                for (value, observation) in rows {
                    require("detail", value)?;
                    let detail =
                        serde_json::from_value(value.clone()).map_err(|error| error.to_string())?;
                    if let Some(row) = observation {
                        let observation = &row["observation"];
                        let id = self.write_observation(observation, &row["result"])?;
                        changes.push((id, observation));
                    }
                    let rowid = insert
                        .query_row(
                            params![
                                field(value, "observationId")?,
                                encode(value)?,
                                number(value, "at")?
                            ],
                            |row| row.get(0),
                        )
                        .map_err(sql)?;
                    details.push((rowid, Arc::new(detail)));
                }
                Ok((changes, details))
            })?;
        self.committed_observations(&changes);
        self.detail_input_revision
            .set(self.detail_input_revision.get() + details.len() as u64);
        if let Some((version, current)) = self.detail_cache.take()
            && let Some(rows) = current.updated(details)
        {
            self.detail_cache.replace(Some((version, Arc::new(rows))));
        }
        Ok(())
    }
    fn catalog_payloads(&self, id: &str) -> Result<Option<CatalogPayloads>> {
        let query = if self.previous_catalog_column {
            "SELECT current_payload,complete_payload,previous_payload FROM source_catalogs WHERE id=?"
        } else {
            "SELECT current_payload,complete_payload,NULL FROM source_catalogs WHERE id=?"
        };
        self.db()?
            .query_row(query, [id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .optional()
            .map_err(sql)
    }
    fn catalog_cache(&self, id: &str) -> Result<&Snapshot<Arc<Value>>> {
        match id {
            "sportsurge-v2" => Ok(&self.sportsurge_cache),
            "streameast" => Ok(&self.streameast_cache),
            _ => Err("Unknown browser catalog".into()),
        }
    }
    pub fn catalog(&self, id: &str) -> Result<Arc<Value>> {
        self.cached(self.catalog_cache(id)?, |store| store.read_catalog(id))
    }
    fn read_catalog(&self, id: &str) -> Result<Arc<Value>> {
        let parse = |s: Option<String>| {
            s.and_then(|s| decode::<Value>(&s).ok())
                .filter(|v| super::catalog::validate_stored_catalog(id, v).is_ok())
        };
        let (current, complete, previous) = self
            .catalog_payloads(id)?
            .map(|(a, b, c)| (parse(Some(a)), parse(b), parse(c)))
            .unwrap_or_default();
        Ok(Arc::new(
            json!({"current":current,"lastComplete":complete,"previous":previous}),
        ))
    }
    pub fn save_catalog(
        &self,
        id: &str,
        value: &Value,
        observations: &[Value],
        bindings: &[Value],
    ) -> Result<()> {
        super::catalog::validate_stored_catalog(id, value)?;
        let cache = self.catalog_cache(id)?;
        let payload = encode(value)?;
        let (inserted, assigned) = self.transaction(|| {
            let old = self.catalog_payloads(id)?;
            let roll_current = if let Some((current, _, _)) = &old {
                let current: Value = decode(current)?;
                super::catalog::validate_stored_catalog(id, &current).is_ok()
                    && current["catalog"]["runId"] != value["catalog"]["runId"]
                    && current["catalog"]["state"]["kind"] != "complete"
            } else {
                false
            };
            let previous = if roll_current {
                old.as_ref().map(|row| row.0.as_str())
            } else {
                old.as_ref().and_then(|row| row.2.as_deref())
            };
            let complete = if value["catalog"]["state"]["kind"] == "complete" {
                Some(payload.as_str())
            } else {
                old.as_ref().and_then(|row| row.1.as_deref())
            };
            if self.previous_catalog_column {self.db()?.execute("INSERT INTO source_catalogs (id,current_payload,complete_payload,previous_payload) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET current_payload=excluded.current_payload,complete_payload=excluded.complete_payload,previous_payload=excluded.previous_payload",params![id,payload,complete,previous]).map_err(sql)?;}
            else {self.db()?.execute("INSERT INTO source_catalogs (id,current_payload,complete_payload) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET current_payload=excluded.current_payload,complete_payload=excluded.complete_payload",params![id,payload,complete]).map_err(sql)?;}
            let replace=id!="streameast"||!observations.is_empty()||value["catalog"]["categories"].as_object().is_some_and(|c|c.values().any(|v|v["kind"]!="pending"));
            if replace {self.db()?.execute("DELETE FROM observations WHERE json_extract(payload,'$.sourceId')=?",[id]).map_err(sql)?;
                for row in observations {let o=&row["observation"];require("observation",o)?;self.db()?.execute("INSERT INTO observations VALUES (?,?,?,?)",params![field(o,"id")?,encode(o)?,encode(&row["result"])?,number(o,"observedAt")?]).map_err(sql)?;}}
            let assigned = self.write_bindings(bindings)?;
            let inserted = self.record_catalog_attempts(id, &value["catalog"])?;
            Ok((inserted, assigned))
        })?;
        self.committed_bindings(assigned);
        cache.take();
        self.observation_cache.take();
        self.detail_input_revision
            .set(self.detail_input_revision.get() + 1);
        if let Some((_, attempts)) = self.source_attempt_cache.borrow_mut().as_mut() {
            for (at, attempt) in inserted {
                attempts.catalog(id, at, &attempt);
            }
        }
        Ok(())
    }
    pub fn membership(&self, season: i64) -> Result<Option<super::model::SeasonMembership>> {
        self.read_payload(
            "SELECT payload FROM memberships WHERE season=?",
            [season],
            "membership",
        )
    }
    pub fn save_membership(&self, value: &super::model::SeasonMembership) -> Result<()> {
        let v = serde_json::to_value(value).map_err(|e| e.to_string())?;
        self.db()?.execute("INSERT INTO memberships VALUES (?,?,?) ON CONFLICT(season) DO UPDATE SET payload=excluded.payload,at=excluded.at",params![number(&v,"season")?,encode(value)?,number(&v,"at")?]).map_err(sql)?;
        Ok(())
    }
    pub fn alias(&self, old: &str, game: &str) -> Result<()> {
        if self
            .db()?
            .query_row("SELECT id FROM alias_conflicts WHERE id=?", [old], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .map_err(sql)?
            .is_some()
        {
            return Ok(());
        }
        if self
            .db()?
            .query_row("SELECT game_id FROM aliases WHERE id=?", [old], |r| {
                r.get::<_, String>(0)
            })
            .optional()
            .map_err(sql)?
            .is_some_and(|id| id != game)
        {
            self.db()?
                .execute("DELETE FROM aliases WHERE id=?", [old])
                .map_err(sql)?;
            self.db()?
                .execute(
                    "INSERT OR IGNORE INTO alias_conflicts VALUES (?,?)",
                    params![old, Utc::now().timestamp_millis()],
                )
                .map_err(sql)?;
            return Ok(());
        }
        self.db()?
            .execute(
                "INSERT INTO aliases VALUES (?,?,?) ON CONFLICT(id) DO NOTHING",
                params![old, game, Utc::now().timestamp_millis()],
            )
            .map_err(sql)?;
        Ok(())
    }
    pub fn aliases(&self) -> Result<Value> {
        let rows = self
            .db()?
            .prepare("SELECT id,game_id FROM aliases")
            .map_err(sql)?
            .query_map([], |r| {
                Ok((r.get::<_, String>(0)?, Value::String(r.get(1)?)))
            })
            .map_err(sql)?
            .collect::<std::result::Result<serde_json::Map<_, _>, _>>()
            .map_err(sql)?;
        Ok(Value::Object(rows))
    }
    pub fn remove_final_evidence(&self, game_ids: &[String], now: i64) -> Result<()> {
        if game_ids.is_empty() {
            return Ok(());
        }
        let selected: HashSet<_> = game_ids.iter().collect();
        self.prune_final_evidence(self.finals()?, now, |game| selected.contains(&game.id))
    }

    fn prune_final_evidence(
        &self,
        all_finals: Arc<[Game]>,
        now: i64,
        select: impl Fn(&Game) -> bool,
    ) -> Result<()> {
        let finals: Vec<_> = all_finals
            .iter()
            .filter(|game| select(game) && game.grace_ends_at.is_some_and(|at| at <= now))
            .cloned()
            .collect();
        if finals.is_empty() {
            return Ok(());
        }
        let selected = super::matching::FinishedGameMatcher::new(&finals);
        let expired: HashSet<_> = finals.iter().map(|game| game.id.as_str()).collect();
        let bindings = self.source_event_bindings()?;
        let bound_events: HashSet<_> = bindings
            .iter()
            .filter(|binding| expired.contains(binding.game_id.as_str()))
            .map(|binding| (binding.source_id.as_str(), binding.event_id.as_str()))
            .collect();
        let mut matcher = None;
        let mut ids = HashSet::new();
        {
            let version = self.data_version()?;
            let snapshot = self.observation_cache.borrow();
            let cached = snapshot.as_ref().filter(|(saved, _)| *saved == version);
            let mut statement = self
                .db()?
                .prepare("SELECT id,payload,result FROM observations")
                .map_err(sql)?;
            let mut rows = statement.query([]).map_err(sql)?;
            while let Some(row) = rows.next().map_err(sql)? {
                let text = |column: usize| {
                    row.get_ref(column)
                        .map_err(sql)?
                        .as_str()
                        .map_err(|e| e.to_string())
                };
                let id = text(0)?;
                let decoded;
                let observation =
                    if let Some(observation) = cached.and_then(|(_, rows)| rows.get(id)) {
                        observation
                    } else {
                        #[cfg(test)]
                        self.cleanup_decodes.set(self.cleanup_decodes.get() + 1);
                        let Ok(value) = decode::<Observation>(text(1)?) else {
                            continue;
                        };
                        decoded = value;
                        &decoded
                    };
                let result: Value = decode(text(2)?)?;
                if result["kind"] == "matched"
                    && result["gameId"]
                        .as_str()
                        .is_some_and(|id| expired.contains(id))
                    || selected.finished_game_id(observation, now, None).is_some()
                {
                    ids.insert(id.to_owned());
                    continue;
                }
                if observation.kickoff.is_some() || bound_events.is_empty() {
                    continue;
                }
                let event =
                    cached_regex!(r"^https://v2\.sportsurge\.net/watch-(\d{1,12})-[a-z0-9]+-")
                        .unwrap()
                        .captures(&observation.url)
                        .and_then(|c| {
                            observation
                                .league
                                .as_ref()
                                .and_then(|league| serde_json::to_value(league).ok())
                                .and_then(|league| {
                                    league.as_str().map(|league| format!("{league}:{}", &c[1]))
                                })
                        });
                let event_id = event.as_deref().unwrap_or(&observation.id);
                if !bound_events.contains(&(observation.source_id.as_str(), event_id)) {
                    continue;
                }
                if matcher.is_none() {
                    let mut canonical = all_finals.to_vec();
                    let mut seen: HashSet<_> =
                        canonical.iter().map(|game| game.id.clone()).collect();
                    let mut partitions = self
                        .db()?
                        .prepare("SELECT id FROM partitions ORDER BY rowid")
                        .map_err(sql)?;
                    let partitions = partitions
                        .query_map([], |r| r.get::<_, String>(0))
                        .map_err(sql)?;
                    for id in partitions {
                        if let Some(partition) = self.partition(&id.map_err(sql)?)? {
                            canonical.extend(
                                partition
                                    .games
                                    .iter()
                                    .filter(|game| seen.insert(game.id.clone()))
                                    .cloned(),
                            );
                        }
                    }
                    matcher = Some(super::matching::FinishedGameMatcher::new(&canonical));
                }
                if matcher
                    .as_ref()
                    .and_then(|m| m.finished_bound_event(observation, event_id, &bindings))
                    .is_some_and(|id| expired.contains(id.as_str()))
                {
                    ids.insert(id.to_owned());
                }
            }
        }
        self.transaction(|| {
            self.remove_working_games(&finals.iter().map(|g| g.id.clone()).collect::<Vec<_>>())?;
            let mut details = self
                .db()?
                .prepare_cached("DELETE FROM details WHERE observation_id=?")
                .map_err(sql)?;
            let mut observations = self
                .db()?
                .prepare_cached("DELETE FROM observations WHERE id=?")
                .map_err(sql)?;
            for id in &ids {
                details.execute([id]).map_err(sql)?;
                observations.execute([id]).map_err(sql)?;
            }
            Ok(())
        })?;
        if !ids.is_empty() {
            retire_rows(&self.observation_cache, &ids);
            retire_rows(&self.detail_cache, &ids);
            self.detail_input_revision
                .set(self.detail_input_revision.get() + 1);
        }
        Ok(())
    }
    pub fn sweep(&self, now: i64) -> Result<()> {
        self.prune_final_evidence(self.finals()?, now, |_| true)?;
        let (observations, details, bindings, attempts, finals) = self.transaction(|| {
            self.db()?.execute("DELETE FROM feed_checks WHERE at <= ? OR game_id IN (SELECT id FROM finals WHERE json_extract(payload,'$.graceEndsAt') <= ?)",params![now-CHECK_RETENTION,now]).map_err(sql)?;
            self.db()?.execute_batch("DELETE FROM feed_checks WHERE rowid IN (SELECT rowid FROM feed_checks ORDER BY at DESC LIMIT -1 OFFSET 10000)").map_err(sql)?;
            let mut observations = self.db()?.execute("DELETE FROM observations WHERE at < ?", [now - 7 * DAY]).map_err(sql)?;
            let mut bindings = self.db()?.execute("DELETE FROM source_event_bindings WHERE at < ?", [now - 7 * DAY]).map_err(sql)?;
            bindings += self.db()?.execute("DELETE FROM source_event_bindings WHERE rowid IN (SELECT rowid FROM source_event_bindings ORDER BY at DESC LIMIT -1 OFFSET 10000)", []).map_err(sql)?;
            observations += self.db()?.execute("DELETE FROM observations WHERE json_extract(result,'$.gameId') IN (SELECT id FROM finals WHERE json_extract(payload,'$.graceEndsAt') <= ?)",[now]).map_err(sql)?;
            observations += self.db()?.execute("DELETE FROM observations WHERE id IN (SELECT id FROM observations ORDER BY at DESC LIMIT -1 OFFSET 10000)", []).map_err(sql)?;
            let details = self.db()?.execute("DELETE FROM details WHERE at < ? OR observation_id NOT IN (SELECT id FROM observations)",[now-7*DAY]).map_err(sql)?;
            let finals = self.db()?.execute("DELETE FROM finals WHERE at < ?", [now - 2 * 366 * DAY]).map_err(sql)?;
            for table in ["aliases","alias_conflicts"] {self.db()?.execute(&format!("DELETE FROM {table} WHERE at < ?"),[now-2*366*DAY]).map_err(sql)?;}
            self.db()?.execute("DELETE FROM diagnostics WHERE at < ?", [now - 30 * DAY]).map_err(sql)?;
            let attempts = self.db()?.execute("DELETE FROM catalog_attempts WHERE at < ?", [now - 30 * DAY]).map_err(sql)?;
            let year=chrono::DateTime::from_timestamp_millis(now).ok_or("invalid-time")?.year();
            self.db()?.execute("DELETE FROM memberships WHERE season < ?",[year-2]).map_err(sql)?;
            self.db()?.execute_batch("DELETE FROM diagnostics WHERE id IN (SELECT id FROM diagnostics ORDER BY at DESC LIMIT -1 OFFSET 10000)").map_err(sql)?;
            Ok((observations, details, bindings, attempts, finals))
        })?;
        if finals > 0 {
            self.final_cache.take();
        }
        if observations > 0 {
            self.observation_cache.take();
        }
        if details > 0 {
            self.detail_cache.borrow_mut().take();
        }
        if bindings > 0 {
            self.binding_cache.take();
        }
        if attempts > 0 {
            self.source_attempt_cache.take();
        }
        if observations + details + bindings + attempts > 0 {
            self.detail_input_revision
                .set(self.detail_input_revision.get() + 1);
        }
        Ok(())
    }
    pub fn call(&mut self, operation: &str, args: Value) -> Result<Value> {
        let args = array(&args)?;
        let get = |index: usize| {
            args.get(index)
                .ok_or_else(|| format!("missing-argument-{index}"))
        };
        let string = |index: usize| {
            get(index)?
                .as_str()
                .ok_or_else(|| format!("invalid-argument-{index}"))
        };
        let int = |index: usize| {
            get(index)?
                .as_i64()
                .ok_or_else(|| format!("invalid-argument-{index}"))
        };
        let list = |index: usize| array(get(index)?);
        let strings = |index: usize| {
            serde_json::from_value::<Vec<String>>(get(index)?.clone()).map_err(|e| e.to_string())
        };
        let output = match operation {
            "finishedGameRetentionMinutes" => json!(self.finished_game_retention_minutes()?),
            "setFinishedGameRetentionMinutes" => {
                self.set_finished_game_retention_minutes(int(0)?)?;
                Value::Null
            }
            "partition" => {
                serde_json::to_value(self.partition(string(0)?)?).map_err(|e| e.to_string())?
            }
            "savePartition" => {
                let partition: Partition =
                    serde_json::from_value(get(1)?.clone()).map_err(|e| e.to_string())?;
                self.save_partition(string(0)?, &partition, partition.at)?;
                Value::Null
            }
            "finals" => serde_json::to_value(self.finals()?.as_ref()).map_err(|e| e.to_string())?,
            "observe" => {
                self.observe_value(get(0)?, get(1)?)?;
                Value::Null
            }
            "observations" => {
                serde_json::to_value(self.observations()?.as_ref()).map_err(|e| e.to_string())?
            }
            "observation" => {
                serde_json::to_value(self.observation(string(0)?)?).map_err(|e| e.to_string())?
            }
            "sourceAttempts" => self.source_attempts()?,
            "workingFeeds" => {
                serde_json::to_value(self.working_feeds()?).map_err(|e| e.to_string())?
            }
            "feedChecks" => {
                serde_json::to_value(self.feed_checks(int(0)?)?).map_err(|e| e.to_string())?
            }
            "saveFeedCheck" => {
                self.save_feed_check_value(get(0)?)?;
                Value::Null
            }
            "removeFeedCheck" => {
                self.remove_feed_check(string(0)?, string(1)?)?;
                Value::Null
            }
            "replaceWorkingIdentity" => {
                self.replace_working_values(string(0)?, string(1)?, list(2)?)?;
                Value::Null
            }
            "removeWorkingGames" => {
                self.remove_working_games(&strings(0)?)?;
                Value::Null
            }
            "sourceEventBindings" => {
                serde_json::to_value(self.source_event_bindings()?).map_err(|e| e.to_string())?
            }
            "removeFinalEvidence" => {
                self.remove_final_evidence(&strings(0)?, int(1)?)?;
                Value::Null
            }
            "collectionHistory" => serde_json::to_value(self.collection_history(int(0)?)?)
                .map_err(|e| e.to_string())?,
            "saveListingAttempt" => {
                self.save_listing_attempt(
                    string(0)?,
                    get(1)?,
                    list(2)?,
                    args.get(3).map(array).transpose()?.unwrap_or_default(),
                )?;
                Value::Null
            }
            "detailEvidence" => {
                serde_json::to_value(self.detail_history()?).map_err(|e| e.to_string())?
            }
            "saveDetailEvidence" => {
                self.save_detail_evidence(get(0)?, args.get(1).filter(|v| !v.is_null()))?;
                Value::Null
            }
            "sportsurgeCatalog" => (*self.catalog("sportsurge-v2")?).clone(),
            "streameastCatalog" => (*self.catalog("streameast")?).clone(),
            "saveSportsurgeCatalog" => {
                self.save_catalog(
                    "sportsurge-v2",
                    get(0)?,
                    list(1)?,
                    args.get(2).map(array).transpose()?.unwrap_or_default(),
                )?;
                Value::Null
            }
            "saveStreameastCatalog" => {
                self.save_catalog("streameast", get(0)?, list(1)?, &[])?;
                Value::Null
            }
            "membership" => {
                serde_json::to_value(self.membership(int(0)?)?).map_err(|e| e.to_string())?
            }
            "saveMembership" => {
                self.save_membership(
                    &serde_json::from_value(get(0)?.clone()).map_err(|e| e.to_string())?,
                )?;
                Value::Null
            }
            "alias" => {
                self.alias(string(0)?, string(1)?)?;
                Value::Null
            }
            "aliases" => self.aliases()?,
            "sweep" => {
                self.sweep(int(0)?)?;
                Value::Null
            }
            _ => return Err(format!("unknown-store-operation:{operation}")),
        };
        Ok(output)
    }
}
impl Drop for Store {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn restoration_fixture() -> super::super::Pipeline {
        let store = Store::open(":memory:", None, None).unwrap();
        for (id, at) in [("a", 1000), ("b", 999)] {
            let observation = serde_json::from_value(json!({"id":id,"sourceId":"fixture","url":format!("https://example.com/{id}"),"title":"Published event","rawTime":"","observedAt":at,"parserVersion":3})).unwrap();
            store
                .observe(
                    &observation,
                    &super::super::model::Match::Matched {
                        game_id: "old-game".into(),
                    },
                )
                .unwrap();
        }
        super::super::Pipeline::with_store(store, r#"{"now":1000}"#).unwrap()
    }

    #[test]
    fn restoration_updates_only_changed_matches_and_preserves_observation_bytes() {
        let mut pipeline = restoration_fixture();
        let db = pipeline.store.db().unwrap();
        let expected: String = db
            .query_row("SELECT result FROM observations WHERE id='a'", [], |row| {
                row.get(0)
            })
            .unwrap();
        db.execute_batch("UPDATE observations SET payload=char(10)||payload; UPDATE observations SET result='{\"kind\":\"matched\",\"gameId\":\"old-game\"}' WHERE id='a'; CREATE TABLE updates (id TEXT); CREATE TRIGGER count_updates AFTER UPDATE ON observations BEGIN INSERT INTO updates VALUES (NEW.id); END;").unwrap();
        let before: Vec<(String, String, i64)> = db
            .prepare("SELECT id,payload,at FROM observations ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        pipeline.rebuild(1000).unwrap();
        let db = pipeline.store.db().unwrap();
        let updates: Vec<String> = db
            .prepare("SELECT id FROM updates")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert_eq!(updates, vec!["a"]);
        let after: Vec<(String, String, i64)> = db
            .prepare("SELECT id,payload,at FROM observations ORDER BY id")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert_eq!(after, before);
        assert_eq!(
            db.query_row("SELECT result FROM observations WHERE id='a'", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            expected
        );
        db.execute("DELETE FROM updates", []).unwrap();
        pipeline.rebuild(1001).unwrap();
        assert_eq!(
            pipeline
                .store
                .db()
                .unwrap()
                .query_row("SELECT count(*) FROM updates", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn restoration_rolls_back_all_matches_when_one_update_fails() {
        let mut pipeline = restoration_fixture();
        pipeline.store.db().unwrap().execute_batch("UPDATE observations SET result='{\"kind\":\"matched\",\"gameId\":\"old-game\"}'; CREATE TRIGGER reject_match BEFORE UPDATE ON observations WHEN NEW.id='b' BEGIN SELECT RAISE(FAIL,'match-write-failed'); END;").unwrap();
        assert!(
            pipeline
                .rebuild(1000)
                .unwrap_err()
                .contains("match-write-failed")
        );
        let results: Vec<String> = pipeline
            .store
            .db()
            .unwrap()
            .prepare("SELECT result FROM observations ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert_eq!(
            results,
            vec![r#"{"kind":"matched","gameId":"old-game"}"#; 2]
        );
    }

    #[test]
    fn an_event_cannot_claim_a_different_observations_player_record() {
        let store = Store::open(":memory:", None, None).unwrap();
        let wrong = r#"{"outcome":"unresolved","observationId":"other","generation":"a","at":100,"reason":"not-yet-published","failures":0,"nextEligibleAt":200}"#;
        let duplicate = wrong.replace(r#""other""#, r#""other","observationId":"twice""#);
        for (key, body) in [("first", wrong), ("twice", duplicate.as_str())] {
            store
                .db()
                .unwrap()
                .execute("INSERT INTO details VALUES (?,?,100)", params![key, body])
                .unwrap();
        }
        let observation = json!({"id":"other","sourceId":"s","url":"https://fixture.example/game",
            "title":"Away at Home","league":"nfl","teams":["Away","Home"],"kickoff":null,
            "observedAt":100,"rawTime":"","parserVersion":1});
        store
            .db()
            .unwrap()
            .execute(
                "INSERT INTO observations VALUES ('first',?,'{}',100)",
                [observation.to_string()],
            )
            .unwrap();
        assert!(store.detail_for("first").unwrap().is_none());
        assert!(store.detail_for("twice").unwrap().is_none());
        assert!(store.detail_evidence().unwrap().is_empty());
        assert!(store.observation("first").unwrap().is_none());
        assert!(store.observations().unwrap().is_empty());
    }

    #[test]
    fn retiring_a_final_keeps_unrelated_snapshots_without_reloading_the_whole_board() {
        let store = Store::open(":memory:", None, None).unwrap();
        let now = 1_790_539_850_645_i64;
        let final_game = json!({
            "id":"401872954","league":"nfl","name":"New York Jets at Detroit Lions","date":"2026-09-27T17:00Z",
            "home":{"name":"Detroit Lions","short":"Lions","abbreviation":"DET","color":"0076b6","score":"31"},
            "away":{"name":"New York Jets","short":"Jets","abbreviation":"NYJ","color":"115740","score":"24"},
            "detail":"Final","redzone":false,"status":"post","lifecycle":"final","finalObservedAt":now-300001,"graceEndsAt":now-1
        });
        store
            .db()
            .unwrap()
            .execute(
                "INSERT INTO finals VALUES('401872954',?,?)",
                params![final_game.to_string(), now],
            )
            .unwrap();
        for (id, result) in [
            ("gone", json!({"kind":"matched","gameId":"401872954"})),
            (
                "kept",
                json!({"kind":"unmatched","reason":"unknown-teams","possibleGameIds":[]}),
            ),
        ] {
            store.observe_value(&json!({"id":id,"sourceId":"fixture","url":format!("https://fixture.example/{id}"),
                "title":"Away at Home","league":"nfl","teams":["Away","Home"],"kickoff":null,
                "observedAt":now-1,"rawTime":"","parserVersion":1}),&result).unwrap();
            store
                .save_detail_evidence(
                    &json!({"observationId":id,"generation":"a","at":now-1,"nextEligibleAt":now+1,
                "outcome":"unresolved","reason":"not-yet-published","failures":0}),
                    None,
                )
                .unwrap();
        }
        let old_listings = store.observations().unwrap();
        let old_details = store.detail_evidence().unwrap();
        let revision = store.detail_input_revision();
        store
            .remove_final_evidence(&["401872954".into()], now)
            .unwrap();
        assert_eq!(
            store.cleanup_decodes.get(),
            0,
            "already decoded listings must be reused during cleanup"
        );
        assert_eq!(old_listings.len(), 2);
        assert_eq!(old_details.len(), 2);
        assert_eq!(
            store
                .observations()
                .unwrap()
                .iter()
                .map(|o| o.id.as_str())
                .collect::<Vec<_>>(),
            ["kept"]
        );
        assert!(store.detail_evidence().unwrap().get("gone").is_none());
        assert!(store.detail_evidence().unwrap().get("kept").is_some());
        assert!(store.detail_input_revision() > revision);
        assert_eq!(
            (store.observation_reads.get(), store.detail_reads.get()),
            (1, 1)
        );
    }

    #[test]
    fn detail_lookup_reads_one_current_row_and_skips_invalid_payloads() {
        let store = Store::open(":memory:", None, None).unwrap();
        let expected = json!({"outcome":"unresolved","observationId":"wanted","generation":"generation","at":100,"reason":"not-yet-published","failures":0,"nextEligibleAt":200});
        store.save_detail_evidence(&expected, None).unwrap();
        for (id, payload) in [
            ("broken", "{"),
            ("invalid", "{}"),
            ("wrong-shape", r#"{"outcome":"resolved","players":false}"#),
        ] {
            store
                .db()
                .unwrap()
                .execute(
                    "INSERT INTO details VALUES (?,?,?)",
                    params![id, payload, 1000],
                )
                .unwrap();
        }
        assert_eq!(
            serde_json::to_value(store.detail_for("wanted").unwrap()).unwrap(),
            expected
        );
        for id in [
            "missing",
            "broken",
            "invalid",
            "wrong-shape",
            "missing' OR 1=1 --",
        ] {
            assert!(store.detail_for(id).unwrap().is_none(), "{id}");
        }
        let mut updated = expected;
        updated["at"] = json!(150);
        store.save_detail_evidence(&updated, None).unwrap();
        assert_eq!(
            serde_json::to_value(store.detail_for("wanted").unwrap()).unwrap(),
            updated
        );
    }

    #[test]
    fn newer_detail_updates_reuse_unchanged_rows_and_preserve_prior_snapshots() {
        let store = Store::open(":memory:", None, None).unwrap();
        let row = |id: &str, at| json!({"outcome":"unresolved","observationId":id,"generation":"generation","at":at,"reason":"not-yet-published","failures":0,"nextEligibleAt":at+100});
        let first = row("first", 100);
        let second = row("second", 200);
        store.save_detail_evidence(&first, None).unwrap();
        store.save_detail_evidence(&second, None).unwrap();
        let prior = store.detail_evidence().unwrap();
        assert_eq!(json!(prior.as_ref()), json!([second, first]));
        let updated = row("first", 300);
        store.save_detail_evidence(&updated, None).unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([updated, second])
        );
        assert_eq!(json!(prior.as_ref()), json!([second, first]));
        assert!(std::ptr::eq(
            &prior[0],
            &store.detail_evidence().unwrap()[1]
        ));
        assert_eq!(
            store.detail_reads.get(),
            1,
            "A newer local row must not decode every unchanged detail again"
        );
        let third = row("third", 400);
        store.save_detail_evidence(&third, None).unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([third, updated, second])
        );
        assert_eq!(store.detail_reads.get(), 1);
        store
            .save_detail_evidence(&row("second", 50), None)
            .unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([third, updated, row("second", 50)])
        );
        assert_eq!(store.detail_reads.get(), 1);
        let mut tied = third.clone();
        tied["generation"] = json!("updated-at-the-same-time");
        store.save_detail_evidence(&tied, None).unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([tied, updated, row("second", 50)])
        );
        let fourth = row("fourth", 400);
        store.save_detail_evidence(&fourth, None).unwrap();
        let current = store.detail_evidence().unwrap();
        assert_eq!(
            json!(current.as_ref()),
            json!([tied, fourth, updated, row("second", 50)])
        );
        assert_eq!(store.detail_reads.get(), 1);
        assert_eq!(prior[1].at, 100);
    }

    #[test]
    fn newer_detail_updates_keep_the_persisted_row_limit() {
        let store = Store::open(":memory:", None, None).unwrap();
        store.transaction(|| {
            for at in 0..=10000 {
                let detail=json!({"outcome":"unresolved","observationId":at.to_string(),"generation":"generation","at":at,"reason":"not-yet-published","failures":0,"nextEligibleAt":at+100});
                store.db()?.execute("INSERT INTO details VALUES (?,?,?)", params![at.to_string(), detail.to_string(), at]).map_err(sql)?;
            }
            Ok(())
        }).unwrap();
        assert_eq!(store.detail_evidence().unwrap().len(), 10000);
        store.save_detail_evidence(&json!({"outcome":"unresolved","observationId":"new","generation":"generation","at":20000,"reason":"not-yet-published","failures":0,"nextEligibleAt":20100}), None).unwrap();
        let current = store.detail_evidence().unwrap();
        assert_eq!(current.len(), 10000);
        assert_eq!(current[0].observation_id, "new");
        assert_eq!(current.last().unwrap().observation_id, "2");
    }

    #[test]
    fn cleanup_preserves_current_snapshots_and_retires_old_evidence() {
        let store = Store::open(":memory:", None, None).unwrap();
        let observation: Observation = serde_json::from_value(json!({
            "id":"kept", "sourceId":"fixture", "url":"https://fixture.example/event",
            "title":"Away at Home", "league":"nfl", "teams":["Away","Home"],
            "kickoff":null, "rawTime":"", "observedAt":100, "parserVersion":1
        }))
        .unwrap();
        store
            .observe(
                &observation,
                &super::super::model::Match::Unmatched {
                    reason: "unknown-teams".into(),
                    possible_game_ids: vec![],
                },
            )
            .unwrap();
        store.save_detail_evidence(&json!({
            "outcome":"unresolved", "observationId":"kept", "generation":"generation", "at":120,
            "reason":"not-yet-published", "failures":0, "nextEligibleAt":200
        }), None).unwrap();
        let read = || {
            let rows = store.observations().unwrap();
            let details = store.detail_evidence().unwrap();
            store.source_event_bindings().unwrap();
            (
                rows.len(),
                details.len(),
                store.observation_reads.get(),
                store.detail_reads.get(),
                store.binding_reads.get(),
            )
        };
        assert_eq!(read(), (1, 1, 1, 1, 1));
        let revision = store.detail_input_revision();
        store.sweep(7 * DAY + 100).unwrap();
        assert_eq!(read(), (1, 1, 1, 1, 1));
        assert_eq!(store.detail_input_revision(), revision);
        store.sweep(7 * DAY + 101).unwrap();
        assert_eq!(read(), (0, 0, 2, 2, 1));
        assert!(store.detail_input_revision() > revision);
    }

    #[test]
    fn detail_snapshots_reuse_decoding_and_observe_local_external_and_pruned_rows() {
        let path =
            std::env::temp_dir().join(format!("detail-snapshot-{}.sqlite", uuid::Uuid::new_v4()));
        let mut store = Store::open(&path, None, None).unwrap();
        let mut detail = json!({"outcome":"unresolved","observationId":"wanted","generation":"generation","at":100,"reason":"not-yet-published","failures":0,"nextEligibleAt":200});
        store.save_detail_evidence(&detail, None).unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([detail])
        );
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([detail])
        );
        assert_eq!(
            store.detail_reads.get(),
            1,
            "Unchanged evidence must be decoded once"
        );
        let observation: Observation = serde_json::from_value(json!({"id":"listing","sourceId":"fixture","url":"https://fixture.example/event","title":"Away at Home","league":"nfl","teams":["Away","Home"],"kickoff":null,"rawTime":"","observedAt":100,"parserVersion":1})).unwrap();
        store
            .observe(
                &observation,
                &super::super::model::Match::Unmatched {
                    reason: "unknown-teams".into(),
                    possible_game_ids: vec![],
                },
            )
            .unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([detail])
        );
        assert_eq!(
            store.detail_reads.get(),
            1,
            "Listing-only writes must not decode unchanged detail rows"
        );
        detail["at"] = json!(150);
        store.save_detail_evidence(&detail, None).unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([detail])
        );
        assert_eq!(store.detail_reads.get(), 1);
        let external = Connection::open(&path).unwrap();
        external.execute_batch("BEGIN IMMEDIATE").unwrap();
        detail["at"] = json!(175);
        external
            .execute(
                "UPDATE details SET payload=?,at=175 WHERE observation_id='wanted'",
                [detail.to_string()],
            )
            .unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref())[0]["at"],
            150
        );
        external.execute_batch("COMMIT").unwrap();
        let newer = json!({"outcome":"unresolved","observationId":"newer","generation":"generation","at":200,"reason":"not-yet-published","failures":0,"nextEligibleAt":300});
        store.save_detail_evidence(&newer, None).unwrap();
        assert_eq!(
            json!(store.detail_evidence().unwrap().as_ref()),
            json!([newer, detail])
        );
        assert_eq!(store.detail_reads.get(), 2);
        store.sweep(8 * DAY).unwrap();
        assert!(store.detail_evidence().unwrap().is_empty());
        assert_eq!(store.detail_reads.get(), 3);
        drop(external);
        store.close().unwrap();
        assert!(store.detail_evidence().is_err());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn catalog_saves_preserve_raw_history_and_only_roll_valid_current_runs() {
        let store = Store::open(":memory:", None, None).unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-store.json"
        ))
        .unwrap();
        let catalogs: Vec<_> = fixture["steps"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|step| step["operation"] == "saveSportsurgeCatalog")
            .map(|step| &step["args"][0])
            .collect();
        let complete = format!(" \n{}\n ", catalogs[0]);
        let collecting = format!(" \n{}\n ", catalogs[1]);
        let old_complete = "not JSON, preserved until replaced by a complete run";
        let old_previous = r#"{"legacy":"preserved verbatim"}"#;
        let history = || {
            store.db().unwrap().query_row(
                "SELECT current_payload,complete_payload,previous_payload FROM source_catalogs WHERE id='sportsurge-v2'",
                [],
                |row| Ok((row.get::<_, String>(0)?,row.get::<_, Option<String>>(1)?,row.get::<_, Option<String>>(2)?)),
            ).unwrap()
        };
        store
            .db()
            .unwrap()
            .execute(
                "INSERT INTO source_catalogs VALUES ('sportsurge-v2',?,?,?)",
                params![complete, old_complete, old_previous],
            )
            .unwrap();
        store
            .save_catalog("sportsurge-v2", catalogs[1], &[], &[])
            .unwrap();
        assert_eq!(history().1.as_deref(), Some(old_complete));
        assert_eq!(history().2.as_deref(), Some(old_previous));

        store
            .db()
            .unwrap()
            .execute(
                "UPDATE source_catalogs SET current_payload=? WHERE id='sportsurge-v2'",
                [&collecting],
            )
            .unwrap();
        store
            .save_catalog("sportsurge-v2", catalogs[2], &[], &[])
            .unwrap();
        assert_eq!(history().1.as_deref(), Some(old_complete));
        assert_eq!(history().2.as_deref(), Some(collecting.as_str()));

        store
            .db()
            .unwrap()
            .execute(
                "UPDATE source_catalogs SET current_payload='{}' WHERE id='sportsurge-v2'",
                [],
            )
            .unwrap();
        store
            .save_catalog("sportsurge-v2", catalogs[1], &[], &[])
            .unwrap();
        assert_eq!(history().1.as_deref(), Some(old_complete));
        assert_eq!(history().2.as_deref(), Some(collecting.as_str()));

        store
            .db()
            .unwrap()
            .execute(
                "UPDATE source_catalogs SET current_payload='{' WHERE id='sportsurge-v2'",
                [],
            )
            .unwrap();
        assert!(
            store
                .save_catalog("sportsurge-v2", catalogs[1], &[], &[])
                .is_err()
        );
        assert_eq!(history().0, "{");
    }

    #[test]
    fn readers_share_catalog_history_until_a_committed_change() {
        let path = std::env::temp_dir().join(format!("catalog-{}.sqlite", uuid::Uuid::new_v4()));
        let mut store = Store::open(&path, None, None).unwrap();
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
        let catalog = || store.catalog("sportsurge-v2").unwrap();
        let empty = catalog();
        assert!(empty["current"].is_null());
        store
            .save_catalog("sportsurge-v2", first, &[], &[])
            .unwrap();
        let saved = catalog();
        assert_eq!(saved["current"], *first);
        let external = Connection::open(&path).unwrap();
        external
            .execute_batch("BEGIN; UPDATE source_catalogs SET current_payload='{}';")
            .unwrap();
        assert!(std::ptr::eq(&saved["current"], &catalog()["current"]));
        external.execute_batch("COMMIT").unwrap();
        let refreshed = catalog();
        assert!(refreshed["current"].is_null());
        assert_eq!(refreshed["lastComplete"], *first);
        assert_eq!(saved["current"], *first);
        drop(external);
        store.close().unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn binding_batches_keep_the_last_update_and_sql_order_without_reloading_history() {
        let store = Store::open(std::path::Path::new(":memory:"), None, None).unwrap();
        let event = |id: &str, game: &str, at: i64| {
            json!({"sourceId":"fixture","eventId":id,
            "url":"https://fixture.example/event","league":"nfl","gameId":game,
            "teams":["Away","Home"],"observedAt":at})
        };
        let save = |rows: &[Value]| {
            store.save_listing_attempt(
                "fixture",
                &json!({"at":200,"outcome":"parsed","count":rows.len()}),
                &[],
                rows,
            )
        };
        save(&[event("a", "old", 100), event("b", "second", 110)]).unwrap();
        let prior = store.source_event_bindings().unwrap();
        save(&[
            event("b", "stale", 120),
            event("c", "third", 120),
            event("a", "first", 120),
            event("b", "second", 120),
        ])
        .unwrap();
        let current = store.source_event_bindings().unwrap();
        assert_eq!(prior[1].game_id, "old");
        assert_eq!(
            current
                .iter()
                .map(|row| row.game_id.as_str())
                .collect::<Vec<_>>(),
            ["first", "second", "third"]
        );
        assert!(save(&[event("a", "uncommitted", 130), json!({})]).is_err());
        assert_eq!(store.source_event_bindings().unwrap(), current);
        assert_eq!(store.binding_reads.get(), 1);
        store.binding_cache.take();
        assert_eq!(store.source_event_bindings().unwrap(), current);
    }

    #[test]
    fn schedule_and_binding_reads_follow_commits_without_redecoding() {
        let path = std::env::temp_dir().join(format!("bindings-{}.sqlite", uuid::Uuid::new_v4()));
        let mut store = Store::open(&path, None, None).unwrap();
        let mut partition = Partition {
            games: vec![],
            at: 100,
            week: Some(1.0),
        };
        let mut binding = json!({"sourceId":"fixture","eventId":"event","url":"https://fixture.example/event",
            "league":"nfl","gameId":"first","teams":["Away","Home"],"observedAt":100});
        let save_binding = |row: &Value| {
            store
                .save_listing_attempt(
                    "fixture",
                    &json!({"at":100,"outcome":"parsed","count":1}),
                    &[],
                    std::slice::from_ref(row),
                )
                .unwrap()
        };
        store.save_partition("nfl", &partition, 200).unwrap();
        save_binding(&binding);
        for _ in 0..4 {
            assert_eq!(store.partition("nfl").unwrap().unwrap().week, Some(1.0));
            assert_eq!(store.source_event_bindings().unwrap()[0].game_id, "first");
        }
        assert_eq!(
            (store.partition_reads.get(), store.binding_reads.get()),
            (1, 1)
        );
        partition.week = Some(2.0);
        binding["gameId"] = json!("second");
        store.save_partition("nfl", &partition, 250).unwrap();
        save_binding(&binding);
        assert_eq!(store.partition("nfl").unwrap().unwrap().week, Some(2.0));
        assert_eq!(store.source_event_bindings().unwrap()[0].game_id, "second");

        let external = Connection::open(&path).unwrap();
        external
            .execute_batch(
                "BEGIN;
            UPDATE partitions SET payload=json_set(payload,'$.week',3);
            UPDATE source_event_bindings SET payload=json_set(payload,'$.gameId','third');
            COMMIT;",
            )
            .unwrap();
        assert_eq!(store.partition("nfl").unwrap().unwrap().week, Some(3.0));
        assert_eq!(store.source_event_bindings().unwrap()[0].game_id, "third");
        store.sweep(8 * DAY).unwrap();
        assert!(store.source_event_bindings().unwrap().is_empty());
        drop(external);
        store.close().unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn committed_listing_batches_reuse_evidence_and_match_sqlite_order() {
        let store = Store::open(":memory:", None, None).unwrap();
        let row = |id: &str, at: i64, title: &str| {
            json!({
                "observation": {"id":id, "sourceId":"fixture", "url":"https://fixture.example/game",
                    "title":title, "rawTime":"", "league":null, "teams":null, "kickoff":null,
                    "observedAt":at, "parserVersion":3},
                "result":null
            })
        };
        let save = |rows: &[Value]| {
            store.save_listing_attempt(
                "fixture",
                &json!({"at":100, "outcome":"parsed", "count":rows.len()}),
                rows,
                &[],
            )
        };
        save(&[row("older", 100, "first"), row("newer", 200, "second")]).unwrap();
        let original = store.observations().unwrap();
        save(&[row("third", 200, "new"), row("older", 200, "updated")]).unwrap();
        let corrected = store.observations().unwrap();
        assert!(save(&[row("newer", 300, "rolled back"), json!({})]).is_err());
        save(&[row("third", 150, "late"), row("third", 125, "last write")]).unwrap();
        let latest = store.observations().unwrap();
        assert_eq!(original[0].title, "second");
        assert_eq!(original[1].title, "first");
        assert_eq!(corrected[0].title, "updated");
        assert_eq!(corrected[2].title, "new");
        assert_eq!(latest[1].title, "second");
        assert_eq!(latest[2].title, "last write");
        assert_eq!(store.observation_reads.get(), 1);
        let persisted = store.read_observations().unwrap();
        assert!(latest.iter().eq(persisted.iter()));
    }

    #[test]
    fn planning_reads_committed_inputs_once_and_sees_corrections() {
        let path = std::env::temp_dir().join(format!("planning-{}.sqlite", uuid::Uuid::new_v4()));
        let mut store = Store::open(&path, None, None).unwrap();
        let mut partition = Partition {
            games: vec![],
            at: 100,
            week: None,
        };
        let mut listing = json!({"id":"event","sourceId":"fixture","url":"https://fixture.example/game",
            "title":"First","rawTime":"","league":null,"teams":null,"kickoff":null,"observedAt":100,"parserVersion":3});
        store.save_partition("nfl", &partition, 200).unwrap();
        store.observe_value(&listing, &Value::Null).unwrap();
        let first = store.observations().unwrap();
        for _ in 0..16 {
            assert_eq!(store.partition_times().unwrap()["nfl"], 100);
            assert_eq!(store.observations().unwrap()[0].title, "First");
        }
        assert_eq!(
            (
                store.partition_time_reads.get(),
                store.observation_reads.get()
            ),
            (1, 1)
        );

        listing["title"] = json!("Corrected");
        store.observe_value(&listing, &Value::Null).unwrap();
        partition.at = 150;
        store.save_partition("nfl", &partition, 300).unwrap();
        assert_eq!(first[0].title, "First");
        assert_eq!(store.observations().unwrap()[0].title, "Corrected");
        assert_eq!(store.partition_times().unwrap()["nfl"], 150);

        let external = Connection::open(&path).unwrap();
        external
            .execute_batch(
                "BEGIN;
            UPDATE observations SET payload=json_set(payload,'$.title','External');
            UPDATE partitions SET payload=json_set(payload,'$.at',175);",
            )
            .unwrap();
        assert_eq!(store.observations().unwrap()[0].title, "Corrected");
        assert_eq!(store.partition_times().unwrap()["nfl"], 150);
        external.execute_batch("COMMIT").unwrap();
        assert_eq!(store.observations().unwrap()[0].title, "External");
        assert_eq!(store.partition_times().unwrap()["nfl"], 175);
        store.sweep(8 * DAY).unwrap();
        assert!(store.observations().unwrap().is_empty());
        drop(external);
        store.close().unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn partition_times_read_current_metadata_without_decoding_games() {
        let store = Store::open(":memory:", None, None).unwrap();
        for (id, payload) in [
            ("nfl", r#"{"games":[],"at":100}"#),
            ("fbs", r#"{"games":[],"at":1,"at":200}"#),
            ("fcs", r#"{"games":[],"a\u0074":300.5}"#),
            ("invalid", r#"{"games":[],"at":"bad"}"#),
            ("broken", "{"),
        ] {
            store
                .db()
                .unwrap()
                .execute("INSERT INTO partitions VALUES (?,?)", params![id, payload])
                .unwrap();
        }
        assert_eq!(
            store.partition_times().unwrap(),
            std::collections::BTreeMap::from([
                ("nfl".into(), 100),
                ("fbs".into(), 200),
                ("fcs".into(), 301)
            ])
        );
        store
            .save_partition(
                "nfl",
                &Partition {
                    games: vec![],
                    at: 500,
                    week: None,
                },
                500,
            )
            .unwrap();
        assert_eq!(store.partition_times().unwrap()["nfl"], 500);
    }

    #[test]
    fn unchanged_schedules_reuse_finals_but_corrections_and_expiry_are_visible() {
        let path = std::env::temp_dir().join(format!("finals-{}.sqlite", uuid::Uuid::new_v4()));
        let mut store = Store::open(&path, None, None).unwrap();
        let now = 1_790_539_850_645_i64;
        let mut partition = Partition {
            at: now, week: None,
            games: vec![serde_json::from_value(json!({
                "id":"401872954","league":"nfl","name":"New York Jets at Detroit Lions","date":"2026-09-27T17:00Z",
                "home":{"name":"Detroit Lions","short":"Lions","abbreviation":"DET","color":"0076b6","score":"31"},
                "away":{"name":"New York Jets","short":"Jets","abbreviation":"NYJ","color":"115740","score":"24"},
                "detail":"Final","redzone":false,"status":"post","lifecycle":"final"
            })).unwrap()],
        };
        store.save_partition("nfl", &partition, now).unwrap();
        store.final_reads.set(0);
        for offset in 1..=8 {
            assert_eq!(store.finals().unwrap()[0].final_observed_at, Some(now));
            store
                .save_partition("nfl", &partition, now + offset)
                .unwrap();
        }
        assert_eq!(store.final_reads.get(), 1);
        partition.games[0].detail = "Final/OT".into();
        store.save_partition("nfl", &partition, now + 10).unwrap();
        assert_eq!(store.finals().unwrap()[0].detail, "Final/OT");
        store.set_finished_game_retention_minutes(17).unwrap();
        assert_eq!(
            store.finals().unwrap()[0].grace_ends_at,
            Some(now + 17 * 60_000)
        );
        Connection::open(&path)
            .unwrap()
            .execute(
                "UPDATE finals SET payload=json_set(payload,'$.detail','Final')",
                [],
            )
            .unwrap();
        assert_eq!(store.finals().unwrap()[0].detail, "Final");
        store.sweep(now + 733 * DAY).unwrap();
        assert!(store.finals().unwrap().is_empty());
        store.close().unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn stored_final_accepts_integral_float_json_timestamps() {
        let store = Store::open(":memory:", None, None).unwrap();
        let payload = r##"{"id":"401872954","league":"nfl","name":"New York Jets at Detroit Lions","date":"2026-09-27T17:00Z","home":{"name":"Detroit Lions","short":"Lions","abbreviation":"DET","color":"0076b6","score":"31"},"away":{"name":"New York Jets","short":"Jets","abbreviation":"NYJ","color":"115740","score":"24"},"detail":"Final","redzone":false,"status":"post","lifecycle":"final","finalObservedAt":1790539550644,"graceEndsAt":1790539850644.0}"##;
        store
            .db()
            .unwrap()
            .execute(
                "INSERT INTO finals VALUES ('401872954',?,1790539550644)",
                [payload],
            )
            .unwrap();
        let games = store.finals().unwrap();
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].final_observed_at, Some(1790539550644));
        assert_eq!(games[0].grace_ends_at, Some(1790539850644));
        store
            .db()
            .unwrap()
            .execute(
                "INSERT INTO partitions VALUES ('nfl',?)",
                [format!(r#"{{"games":[{payload}],"at":1790539550644}}"#)],
            )
            .unwrap();
        assert_eq!(
            store.partition("nfl").unwrap().unwrap().games,
            games.as_ref()
        );
    }

    #[test]
    fn failed_startup_repairs_leave_the_entire_saved_player_set_intact() {
        use super::super::{Pipeline, ReassignmentContext};
        let now = 1_790_539_850_645_i64;
        let mut pipeline = Pipeline::open(
            ":memory:",
            &json!({
                "now": now, "sources": [], "schedules": []
            })
            .to_string(),
        )
        .unwrap();
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-store.json"
        ))
        .unwrap();
        let mut row = fixture["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|step| step["operation"] == "replaceWorkingIdentity")
            .unwrap()["args"][2][0]
            .clone();
        let game = row["candidate"]["gameId"].as_str().unwrap().to_string();
        for key in ["a", "b"] {
            let hash = key.repeat(64);
            row["identityHash"] = json!(hash);
            row["candidate"]["id"] = json!(format!("candidate-{key}"));
            pipeline
                .store
                .replace_working_values(&game, &hash, std::slice::from_ref(&row))
                .unwrap();
        }
        pipeline.restored_working = pipeline.store.working_feeds().unwrap();
        assert_eq!(pipeline.restored_working.len(), 2);
        pipeline
            .store
            .db()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER fail_second BEFORE DELETE ON working_feeds
             WHEN OLD.candidate_id = 'candidate-b' BEGIN SELECT RAISE(ABORT,'second player'); END;",
            )
            .unwrap();
        let failure = pipeline
            .restore(now, &ReassignmentContext(Vec::new()))
            .unwrap_err();
        assert!(failure.contains("second player"), "{failure}");
        assert_eq!(pipeline.store.working_feeds().unwrap().len(), 2);

        pipeline
            .store
            .db()
            .unwrap()
            .execute_batch("DROP TRIGGER fail_second")
            .unwrap();
        pipeline.restored_working = pipeline.store.working_feeds().unwrap();
        pipeline
            .restore(now, &ReassignmentContext(Vec::new()))
            .unwrap();
        assert!(pipeline.store.working_feeds().unwrap().is_empty());
    }

    #[test]
    fn frozen_typescript_repository_contract() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/rust-pipeline-store.json"
        ))
        .unwrap();
        let mut store = Store::open(":memory:", Some("parity"), None).unwrap();
        for (index, step) in fixture["steps"].as_array().unwrap().iter().enumerate() {
            let operation = step["operation"].as_str().unwrap();
            assert_eq!(
                store.call(operation, step["args"].clone()),
                Ok(step["expected"].clone()),
                "step {index}: {operation}"
            );
        }
    }

    #[test]
    fn source_history_is_bounded_per_league_and_skips_bad_counts() {
        let mut store = Store::open(":memory:", None, None).unwrap();
        let at = DAY * 2;
        for n in 1..=18 {
            store.db().unwrap().execute(
                "INSERT INTO diagnostics (source_id,at,outcome,count) VALUES ('sportsurge-v2:nhl',?,'parsed',?)",
                params![at, n],
            ).unwrap();
        }
        for (id, time, count) in [
            ("sportsurge-v2:nba", at, 8),
            ("old", at - DAY, 4),
            ("broken", at, -1),
        ] {
            store
                .db()
                .unwrap()
                .execute(
                    "INSERT INTO diagnostics (source_id,at,outcome,count) VALUES (?,?,'parsed',?)",
                    params![id, time, count],
                )
                .unwrap();
        }
        let history = store.call("collectionHistory", json!([at])).unwrap();
        let rows = history.as_array().unwrap();
        assert_eq!(rows.len(), 18);
        assert_eq!(rows[0]["league"], "nba");
        assert_eq!(rows[1]["league"], "nhl");
        assert_eq!(rows[1]["count"], 18);
        assert_eq!(rows[16]["count"], 3);
        assert_eq!(rows[17]["sourceId"], "old");
        let later = store.call("collectionHistory", json!([at + 1])).unwrap();
        assert_eq!(later, Value::Array(rows[..17].to_vec()));
    }

    #[test]
    fn latest_source_attempt_uses_last_json_timestamp_and_stable_ties() {
        let store = Store::open(":memory:", None, None).unwrap();
        for (league, at, payload) in [
            ("nfl", 500, r#"{"at":100,"outcome":"parsed","count":1}"#),
            ("ncaaf", 100, r#"{"at":1,"at":200,"outcome":"empty"}"#),
            (
                "nba",
                900,
                r#"{"at":200,"outcome":"failed","failure":"blocked"}"#,
            ),
            ("nhl", 1000, r#"{"at":300,"outcome":"invalid"}"#),
        ] {
            store
                .db()
                .unwrap()
                .execute(
                    "INSERT INTO catalog_attempts VALUES ('source',?,?, 'parsed',?)",
                    params![league, at, payload],
                )
                .unwrap();
        }
        assert_eq!(
            store.source_attempts().unwrap()["source"],
            json!({"at":200,"outcome":"failed","failure":"blocked"})
        );
        // Same-connection writes invalidate the cache even though data_version does not change.
        store
            .save_listing_attempt(
                "source",
                &json!({"at":400,"outcome":"empty","nextEligibleAt":500}),
                &[],
                &[],
            )
            .unwrap();
        assert_eq!(store.source_attempts().unwrap()["source"]["at"], 400);
    }

    #[test]
    fn malformed_json_keeps_each_repository_read_error_contract() {
        let store = Store::open(":memory:", None, None).unwrap();
        store
            .db()
            .unwrap()
            .execute("INSERT INTO partitions VALUES ('nfl','{')", [])
            .unwrap();
        assert!(store.partition("nfl").is_err());
        store
            .db()
            .unwrap()
            .execute("INSERT INTO finals VALUES ('1','{',0)", [])
            .unwrap();
        assert!(store.finals().is_err());
        store
            .db()
            .unwrap()
            .execute("INSERT INTO observations VALUES ('1','{','{}',0)", [])
            .unwrap();
        assert!(store.observations().is_err());
        assert!(store.observation("1").is_err());
        store
            .db()
            .unwrap()
            .execute("INSERT INTO memberships VALUES (2026,'{',0)", [])
            .unwrap();
        assert!(store.membership(2026).is_err());
        store
            .db()
            .unwrap()
            .execute("INSERT INTO details VALUES ('1','{',0)", [])
            .unwrap();
        assert!(store.detail_evidence().unwrap().is_empty());
    }

    #[test]
    fn committed_listings_and_browser_checkpoints_update_only_the_affected_source() {
        let store = Store::open(":memory:", None, None).unwrap();
        store.db().unwrap().execute_batch(
            r#"INSERT INTO catalog_attempts VALUES ('fixture','nfl',100,'parsed','{"at":200,"outcome":"parsed","count":3}');
               INSERT INTO sources VALUES ('fixture','{"at":300,"outcome":"empty","nextEligibleAt":400}');"#
        ).unwrap();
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
        assert_eq!(store.source_attempts().unwrap()["fixture"]["at"], 300);
        let decoded = store.attempt_decodes.get();
        for at in [200, 150, 400] {
            store
                .save_listing_attempt(
                    "fixture",
                    &json!({
                        "at":at,"outcome":"empty","nextEligibleAt":500
                    }),
                    &[],
                    &[],
                )
                .unwrap();
            let expected = if at < 200 { "parsed" } else { "empty" };
            assert_eq!(
                store.source_attempts().unwrap()["fixture"]["outcome"],
                expected
            );
        }
        for _ in 0..2 {
            store
                .save_catalog("sportsurge-v2", first, &[], &[])
                .unwrap();
            let attempts = store.source_attempts().unwrap();
            assert!(attempts["sportsurge-v2"]["at"].is_number());
            assert_eq!(attempts["fixture"]["at"], 400);
        }
        assert_eq!(store.attempt_decodes.get(), decoded);
    }

    #[test]
    fn latest_browser_attempt_uses_payload_time_and_accepts_whole_milliseconds() {
        let store = Store::open(":memory:", None, None).unwrap();
        for (id, at, body) in [
            (
                "game",
                1,
                r#"{"at":800.0,"outcome":"parsed","count":7,"nextEligibleAt":1000.0}"#,
            ),
            ("game", 2, r#"{"at":1001,"at":100,"outcome":"empty"}"#),
            ("game", 3, r#"{"at":900,"outcome":"broken"}"#),
            ("ties", 3, r#"{"at":400,"outcome":"empty"}"#),
            ("ties", 4, r#"{"\u0061t":400,"outcome":"parsed","count":2}"#),
            ("ties", 5, r#"{"at":200,"outcome":"empty"}"#),
        ] {
            store
                .db()
                .unwrap()
                .execute(
                    "INSERT INTO catalog_attempts VALUES (?,'nfl',?,'parsed',?)",
                    params![id, at, body],
                )
                .unwrap();
        }
        store
            .db()
            .unwrap()
            .execute(
                "INSERT INTO catalog_attempts VALUES ('ties','nba',4,'parsed',?)",
                [r#"{"at":400,"outcome":"parsed","count":3}"#],
            )
            .unwrap();
        let attempts = store.typed_source_attempts().unwrap();
        assert_eq!(attempts["game"].at, 800);
        assert_eq!(attempts["game"].next_eligible_at, Some(1000));
        assert_eq!(attempts["game"].count, Some(7));
        assert_eq!(attempts["ties"].count, Some(2));
    }

    #[test]
    fn scheduling_reuses_attempts_until_a_committed_change() {
        let store = Store::open(":memory:", None, None).unwrap();
        let save = |at, rows: &[Value]| {
            store.save_listing_attempt(
                "source",
                &json!({"at":at,"outcome":"parsed","nextEligibleAt":at + 1}),
                rows,
                &[],
            )
        };
        save(101, &[]).unwrap();
        let first = store.typed_source_attempts().unwrap();
        assert_eq!(first["source"].at, 101);
        assert!(save(201, &[json!({})]).is_err());
        let second = store.typed_source_attempts().unwrap();
        assert!(
            std::ptr::eq(&first["source"], &second["source"]),
            "a failed transaction must not make every source decode its status again"
        );
        save(301, &[]).unwrap();
        let current = store.typed_source_attempts().unwrap();
        assert_eq!(current["source"].at, 301);
        assert_eq!(current["source"].next_eligible_at, Some(302));
        assert_eq!(first["source"].at, 101);
    }

    #[test]
    fn native_attempt_cache_decodes_latest_rows_once_and_observes_external_commits() {
        let path = std::env::temp_dir().join(format!(
            "sports-hub-rust-cache-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let mut store = Store::open(&path, None, None).unwrap();
        let mut external = Connection::open(&path).unwrap();
        let transaction = external.transaction().unwrap();
        for at in 0..2048 {
            transaction
                .execute(
                    "INSERT INTO catalog_attempts VALUES (?,'nfl',?,'parsed',?)",
                    params![
                        format!("source-{}", at % 4),
                        at,
                        format!(r#"{{"at":{at},"outcome":"parsed","count":{at}}}"#)
                    ],
                )
                .unwrap();
        }
        transaction.commit().unwrap();
        let expected = store.source_attempts().unwrap();
        for _ in 0..19 {
            assert_eq!(store.source_attempts().unwrap(), expected);
        }
        assert_eq!(store.attempt_decodes.get(), 4);
        external.execute_batch("BEGIN").unwrap();
        external
            .execute("UPDATE catalog_attempts SET payload='{}'", [])
            .unwrap();
        assert_eq!(store.source_attempts().unwrap(), expected);
        external.execute_batch("ROLLBACK").unwrap();
        assert_eq!(store.source_attempts().unwrap(), expected);
        assert_eq!(store.attempt_decodes.get(), 4);
        external
            .execute(
                "INSERT INTO sources VALUES ('fresh',?)",
                [r#"{"at":3000.5,"outcome":"empty","nextEligibleAt":3001.5}"#],
            )
            .unwrap();
        assert_eq!(
            store.source_attempts().unwrap()["fresh"]["at"],
            json!(3000.5)
        );
        assert_eq!(store.typed_source_attempts().unwrap()["fresh"].at, 3001);
        assert_eq!(store.attempt_decodes.get(), 9);
        store.close().unwrap();
        drop(external);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn failed_cache_setup_leaves_no_partial_tables() {
        let path =
            std::env::temp_dir().join(format!("sports-hub-setup-{}.sqlite", uuid::Uuid::new_v4()));
        let initial = Connection::open(&path).unwrap();
        initial
            .execute_batch("CREATE TABLE working_feeds (id TEXT) STRICT;")
            .unwrap();
        drop(initial);
        let error = Store::open(&path, None, None)
            .err()
            .expect("index requires game_id");
        assert!(error.contains("game_id"), "{error}");
        let after = Connection::open(&path).unwrap();
        let tables: String = after
            .query_row(
                "SELECT group_concat(name) FROM sqlite_master WHERE type='table'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        drop(after);
        std::fs::remove_file(path).unwrap();
        assert_eq!(tables, "working_feeds");
    }

    #[test]
    fn legacy_catalog_column_and_live_writer_reclaim_preserve_schema() {
        let path = std::env::temp_dir().join(format!(
            "sports-hub-rust-store-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let initial = Connection::open(&path).unwrap();
        initial.execute_batch("CREATE TABLE source_catalogs (id TEXT PRIMARY KEY,current_payload TEXT NOT NULL,complete_payload TEXT) STRICT; PRAGMA user_version=1;").unwrap();
        drop(initial);
        let mut first = Store::open(&path, Some("first"), None).unwrap();
        assert!(
            matches!(Store::open(&path,Some("second"),None),Err(e)if e=="football-writer-already-active")
        );
        let mut reclaimed = Store::open(&path, Some("second"), Some("first")).unwrap();
        first.close().unwrap();
        assert_eq!(
            reclaimed
                .db()
                .unwrap()
                .query_row("SELECT token FROM owner", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "second"
        );
        assert!(!reclaimed.previous_catalog_column);
        let catalog = json!({"receivedAt":1,"catalog":{"runId":"11111111-1111-4111-8111-111111111111","sequence":1,"startedAt":1,"state":{"kind":"complete","at":1},"categories":{"nfl":{"kind":"collected","at":1},"ncaaf":{"kind":"collected","at":1}},"events":[],"rejectedGames":[],"catalogIssues":[]}});
        reclaimed
            .save_catalog("sportsurge-v2", &catalog, &[], &[])
            .unwrap();
        let read = reclaimed.catalog("sportsurge-v2").unwrap();
        assert_eq!(read["current"], catalog);
        assert_eq!(read["previous"], Value::Null);
        assert_eq!(
            reclaimed
                .db()
                .unwrap()
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        reclaimed.close().unwrap();
        std::fs::remove_file(path).unwrap();
    }
}
