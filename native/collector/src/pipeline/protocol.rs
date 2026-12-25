use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

pub type Reply = Value;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndReason {
    Final,
    Media,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum PlaybackDisplay {
    Playing,
    Checking { retry_at: i64 },
    Ended { reason: EndReason },
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum PlaybackDisposition {
    Reconcile,
    Reopen,
    Wait { retry_at: i64 },
    Ended { reason: EndReason },
    Reject,
}

pub fn playback_error(status: u16, message: &str, disposition: PlaybackDisposition) -> Reply {
    serde_json::json!({"kind":"error","status":status,"message":message,"disposition":disposition})
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeferredRetry {
    pub reason: super::model::MediaDeferralReason,
    pub phase: Option<super::model::MediaPhase>,
    pub retry_after_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    Board,
    SetRetention {
        minutes: i64,
    },
    Sources,
    RoomSources,
    WaitForFeed {
        after: u64,
    },
    SourceGames {
        source_id: String,
    },
    Snapshot {
        room: bool,
        previous: Option<u64>,
    },
    FeedLink {
        game_id: String,
        candidate_id: String,
    },
    CheckSources {
        game_ids: Vec<String>,
        #[serde(default)]
        retry: bool,
    },
    Open {
        game_id: String,
        #[serde(default)]
        manual: bool,
        request_id: Option<String>,
        initial_candidate_id: Option<String>,
    },
    Session {
        session_id: String,
        generation: u64,
        candidate_id: Option<String>,
        #[serde(default)]
        next: bool,
        #[serde(default)]
        ended: bool,
        #[serde(default)]
        failure: bool,
        #[serde(default)]
        retry: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deferred: Option<DeferredRetry>,
    },
    Close {
        session_id: String,
    },
    Authorize {
        session_id: String,
        candidate_id: String,
        generation: u64,
    },
    PlaybackEvidence {
        session_id: String,
        candidate_id: String,
        generation: u64,
        evidence: Value,
    },
    Refresh,
    SportsurgeCatalog {
        catalog: Value,
    },
    StreameastCatalog {
        catalog: Value,
    },
    CollectorPolling {
        source: String,
    },
    Stop,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct Token {
    pub id: u64,
    pub epoch: u64,
    pub health_revision: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Input {
    Command {
        request_id: u64,
        value: Command,
    },
    Start,
    Configure {
        sources: Vec<super::model::Source>,
    },
    Refresh {
        request_id: u64,
        #[serde(default)]
        force: bool,
    },
    Wake,
    Progress {
        token: Token,
        value: Value,
    },
    Complete {
        token: Token,
        result: Value,
    },
    Collected {
        results: Vec<SourceCompletion>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SourceCompletion {
    pub token: Token,
    pub result: Value,
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Effect {
    Collect {
        token: Token,
    },
    Schedule {
        token: Token,
        source: Value,
        at: i64,
    },
    Membership {
        token: Token,
        season: i64,
    },
    Listing {
        token: Token,
        sources: Vec<crate::types::ListingSource>,
        at: i64,
    },
    Detail {
        token: Token,
        game_id: String,
        observation: Value,
        at: i64,
    },
    Resolve {
        token: Token,
        game_id: String,
        observation: Value,
        body: String,
        at: i64,
    },
    Metadata {
        token: Token,
        locators: Vec<Value>,
    },
    Verify {
        token: Token,
        locator: Value,
        target: Value,
    },
    PrepareVerification {
        token: Token,
        locator: Value,
        target: Value,
    },
    ReleaseVerification {
        token: Token,
        target: Value,
    },
    Id {
        token: Token,
    },
    CloseSchedule {
        token: Token,
    },
    FlushProbes {
        token: Token,
    },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletedRequest {
    pub request_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_id: Option<u64>,
    pub value: CompletedReply,
}

#[derive(Debug)]
pub struct SourceSnapshot {
    pub(super) data: Value,
    pub(super) room_only: bool,
}

#[derive(Clone, Debug)]
pub enum CompletedReply {
    Owned(Reply),
    Sources {
        snapshot: Arc<SourceSnapshot>,
        room: bool,
    },
}

impl Serialize for CompletedReply {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Owned(value) => value.serialize(serializer),
            Self::Sources { snapshot, room } => {
                use serde::ser::SerializeStruct;
                let mut reply = serializer.serialize_struct("Reply", 2)?;
                reply.serialize_field("kind", if *room { "room-sources" } else { "sources" })?;
                if *room && !snapshot.room_only {
                    reply.serialize_field(
                        "snapshot",
                        &super::views::room_projection(&snapshot.data),
                    )?;
                } else {
                    reply.serialize_field("snapshot", &snapshot.data)?;
                }
                reply.end()
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Wake {
    pub at: i64,
    pub version: u64,
}

#[derive(Default, Debug, Serialize)]
pub struct Batch {
    pub replies: Vec<CompletedRequest>,
    pub launch: Vec<Effect>,
    pub cancel: Vec<Token>,
    pub wake: Option<Wake>,
}

pub fn error(status: u16, message: &str) -> Reply {
    serde_json::json!({"kind":"error","status":status,"message":message})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn command_fixture_preserves_camel_case() {
        let command: Command = serde_json::from_value(
            serde_json::json!({"kind":"open","gameId":"game","requestId":"request"}),
        )
        .unwrap();
        assert!(
            matches!(command,Command::Open{game_id,manual:false,request_id:Some(request),..} if game_id=="game" && request=="request")
        );
    }
}
