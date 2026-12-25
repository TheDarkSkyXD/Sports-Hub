use super::model::{DetailEvidence, Observation};
use serde::{Deserialize, Serialize};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::Arc,
};

pub(super) const ROW_LIMIT: usize = 10_000;
type Row<T> = (i64, Arc<T>);
pub type Observations = EvidenceRows<Observation>;
pub type Details = EvidenceRows<DetailEvidence>;

#[derive(Default)]
pub(super) struct DetailMatches(std::cell::RefCell<HashMap<String, CheckedPair>>);

struct CheckedPair {
    observation: std::sync::Weak<Observation>,
    detail: std::sync::Weak<DetailEvidence>,
    matches: bool,
}

impl DetailMatches {
    pub(super) fn matches(
        &self,
        observation: &Arc<Observation>,
        detail: &Arc<DetailEvidence>,
    ) -> bool {
        let mut checked = self.0.borrow_mut();
        if let Some(pair) = checked.get(&observation.id)
            && pair.observation.as_ptr() == Arc::as_ptr(observation)
            && pair.detail.as_ptr() == Arc::as_ptr(detail)
        {
            return pair.matches;
        }
        let matches = super::detail_matches(detail, observation);
        checked.insert(
            observation.id.clone(),
            CheckedPair {
                observation: Arc::downgrade(observation),
                detail: Arc::downgrade(detail),
                matches,
            },
        );
        matches
    }

    pub(super) fn prune(&mut self) {
        self.0.get_mut().retain(|_, pair| {
            pair.observation.strong_count() > 0 && pair.detail.strong_count() > 0
        });
    }
}

pub trait EvidenceRow {
    fn id(&self) -> &str;
    fn timestamp(&self) -> i64;
    fn source(&self) -> Option<&str> {
        None
    }
}

impl EvidenceRow for Observation {
    fn id(&self) -> &str {
        &self.id
    }
    fn timestamp(&self) -> i64 {
        self.observed_at
    }
    fn source(&self) -> Option<&str> {
        Some(&self.source_id)
    }
}

impl EvidenceRow for DetailEvidence {
    fn id(&self) -> &str {
        &self.observation_id
    }
    fn timestamp(&self) -> i64 {
        self.at
    }
}

// Views retain their own snapshot. A sole writer can update the ordered indexes in place.
type Order = (Reverse<i64>, i64);
#[derive(Clone)]
pub struct EvidenceRows<T> {
    rows: BTreeMap<Order, Arc<T>>,
    by_id: HashMap<String, Order>,
    by_source: HashMap<String, BTreeSet<Order>>,
    incremental: bool,
}

impl<T: EvidenceRow> Default for EvidenceRows<T> {
    fn default() -> Self {
        Self::new(Vec::new(), true)
    }
}

impl<T: EvidenceRow> EvidenceRows<T> {
    pub(super) fn new(rows: Vec<Row<T>>, incremental: bool) -> Self {
        let mut result = Self {
            rows: BTreeMap::new(),
            by_id: HashMap::with_capacity(rows.len()),
            by_source: HashMap::new(),
            incremental,
        };
        for (position, (id, row)) in rows.into_iter().enumerate() {
            // Imported views and legacy rows retain the order supplied by their reader.
            let key = if incremental {
                (Reverse(row.timestamp()), id)
            } else {
                (Reverse(0), position as i64)
            };
            result.insert(key, row);
        }
        result
    }

    fn insert(&mut self, key: Order, row: Arc<T>) {
        self.by_id.insert(row.id().to_owned(), key);
        if let Some(source) = row.source() {
            self.by_source
                .entry(source.to_owned())
                .or_default()
                .insert(key);
        }
        self.rows.insert(key, row);
    }

    fn remove(&mut self, key: Order) {
        let Some(row) = self.rows.remove(&key) else {
            return;
        };
        self.by_id.remove(row.id());
        if let Some(source) = row.source()
            && let Some(group) = self.by_source.get_mut(source)
        {
            group.remove(&key);
            if group.is_empty() {
                self.by_source.remove(source);
            }
        }
    }

    pub fn len(&self) -> usize {
        self.rows.len()
    }
    pub fn is_empty(&self) -> bool {
        self.rows.is_empty()
    }
    pub fn iter(&self) -> impl ExactSizeIterator<Item = &T> {
        self.rows.values().map(Arc::as_ref)
    }
    pub(super) fn get(&self, id: &str) -> Option<&T> {
        self.shared_get(id).map(Arc::as_ref)
    }
    pub(super) fn shared_get(&self, id: &str) -> Option<&Arc<T>> {
        self.rows.get(self.by_id.get(id)?)
    }
    #[cfg(test)]
    pub fn last(&self) -> Option<&T> {
        self.rows.last_key_value().map(|(_, row)| row.as_ref())
    }
}

impl Observations {
    pub(super) fn same_listing(
        &self,
        source: &str,
        prior_at: i64,
        observed_at: i64,
        rows: &[&Observation],
    ) -> bool {
        let mut previous = self.since(source, prior_at);
        rows.iter().all(|row| {
            let Some(prior) = previous.next() else {
                return false;
            };
            if prior.observed_at != prior_at || row.observed_at != observed_at {
                return false;
            }
            let mut renewal = prior.clone();
            renewal.observed_at = observed_at;
            &renewal == *row
        }) && previous.next().is_none()
    }

    pub(super) fn shared(&self) -> impl Iterator<Item = &Arc<Observation>> {
        self.rows.values()
    }
    pub(super) fn since(
        &self,
        source: &str,
        at: i64,
    ) -> impl Iterator<Item = &Observation> + Clone {
        self.by_source
            .get(source)
            .into_iter()
            .flatten()
            .map(|key| self.rows[key].as_ref())
            .filter(move |row| row.observed_at >= at)
    }
}

impl<T: EvidenceRow + Clone> EvidenceRows<T> {
    pub(super) fn without(
        self: Arc<Self>,
        removed: &std::collections::HashSet<String>,
    ) -> Option<Self> {
        if !self.incremental || self.rows.len() == ROW_LIMIT {
            return None;
        }
        let mut current = Arc::unwrap_or_clone(self);
        for id in removed {
            if let Some(&key) = current.by_id.get(id) {
                current.remove(key);
            }
        }
        Some(current)
    }

    pub(super) fn updated(self: Arc<Self>, changes: Vec<Row<T>>) -> Option<Self> {
        if !self.incremental {
            return None;
        }
        let mut current = Arc::unwrap_or_clone(self);
        let boundary =
            (current.len() == ROW_LIMIT).then(|| *current.rows.last_key_value().unwrap().0);
        for (id, row) in changes {
            let key = (Reverse(row.timestamp()), id);
            if let Some(&previous) = current.by_id.get(row.id()) {
                // A correction behind a full window requires SQLite to fill the gap.
                if boundary.is_some_and(|end| key > end) {
                    return None;
                }
                current.remove(previous);
            }
            current.insert(key, row);
        }
        while current.len() > ROW_LIMIT {
            let key = *current.rows.last_key_value()?.0;
            current.remove(key);
        }
        Some(current)
    }
}

#[cfg(test)]
impl<T> std::ops::Index<usize> for EvidenceRows<T> {
    type Output = T;
    fn index(&self, index: usize) -> &Self::Output {
        self.rows.values().nth(index).expect("row in test snapshot")
    }
}

impl<'de, T: EvidenceRow + Deserialize<'de>> Deserialize<'de> for EvidenceRows<T> {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Vec::<T>::deserialize(deserializer).map(Self::from)
    }
}

impl<T: EvidenceRow> From<Vec<T>> for EvidenceRows<T> {
    fn from(values: Vec<T>) -> Self {
        Self::new(
            values
                .into_iter()
                .enumerate()
                .map(|(index, row)| (index as i64, Arc::new(row)))
                .collect(),
            false,
        )
    }
}

impl<T: EvidenceRow + Serialize> Serialize for EvidenceRows<T> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.iter())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Clone)]
    struct Counted(String, i64, Arc<AtomicUsize>);
    impl EvidenceRow for Counted {
        fn id(&self) -> &str {
            self.2.fetch_add(1, Ordering::Relaxed);
            &self.0
        }
        fn timestamp(&self) -> i64 {
            self.1
        }
    }

    #[test]
    fn refreshing_one_row_does_not_reindex_unchanged_history() {
        let reads = Arc::new(AtomicUsize::new(0));
        let row = |id: i64, at| (id, Arc::new(Counted(id.to_string(), at, reads.clone())));
        let rows = Arc::new(EvidenceRows::new(
            (1..=1024).map(|i| row(i, 0)).collect(),
            true,
        ));
        reads.store(0, Ordering::Relaxed);
        let rows = rows
            .updated(vec![row(55, 3), row(10, 3), row(10, 4)])
            .unwrap();
        assert_eq!(rows.len(), 1024);
        assert_eq!(
            rows.iter()
                .take(3)
                .map(|r| (r.0.as_str(), r.1))
                .collect::<Vec<_>>(),
            [("10", 4), ("55", 3), ("1", 0)]
        );
        assert!(
            reads.load(Ordering::Relaxed) < 16,
            "one correction must not reindex all 1,024 rows"
        );
    }
}
