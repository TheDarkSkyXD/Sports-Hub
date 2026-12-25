use crate::pipeline::model::{MediaDeferralReason, MediaPhase};
use napi_derive::napi;
use serde_json::{Value, json};
use url::Url;

#[napi]
pub fn observed_media_kind(value: String, content_type: String) -> Option<&'static str> {
    let url = Url::parse(&value).ok()?;
    let mime = content_type.split(';').next()?.trim().to_ascii_lowercase();
    let extension = url
        .path()
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase());
    match mime.as_str() {
        "text/html" | "application/xhtml+xml" => None,
        "application/vnd.apple.mpegurl"
        | "application/x-mpegurl"
        | "audio/mpegurl"
        | "audio/x-mpegurl" => Some("hls"),
        "application/dash+xml" => Some("dash"),
        "video/flv" | "video/x-flv" => Some("flv"),
        "video/mp2t" | "video/mpegts" => Some("mpegts"),
        "video/mp4" | "video/webm" | "video/x-m4v" | "application/mp4" => Some("progressive"),
        "" | "application/octet-stream" | "text/plain" => match extension.as_deref()? {
            "m3u8" => Some("hls"),
            "mpd" => Some("dash"),
            _ if mime == "text/plain" => None,
            "flv" => Some("flv"),
            "ts" | "m2ts" => Some("mpegts"),
            "mp4" | "m4v" | "webm" => Some("progressive"),
            _ => None,
        },
        _ => None,
    }
}

#[napi]
pub fn offline_player_path(source: String, event: Option<String>) -> Option<&'static str> {
    let player = super::public::public_url(&source, 2048)?;
    if player.query().is_some() || player.port().is_some() {
        return None;
    }
    if let Some(event) = event {
        if !matches!(
            crate::event_policy::embedded_player(&event, &source)?,
            "dudestream" | "legacy"
        ) {
            return None;
        }
        return match player.path().split('/').nth(1)? {
            "basketball" => Some("/sd0embed/NBA"),
            "american-football" => Some("/sd0embed/NFL"),
            _ => None,
        };
    }
    let path = player.path();
    let known = match player.host_str()? {
        "vipbox.ga" => {
            cached_regex!(r"^/live/(?:nfl|ncaaf|nba)/[a-z0-9]+(?:-[a-z0-9]+)*-[1-9]\d{0,3}$")
        }
        "strikeout.im" => cached_regex!(
            r"^/(?:nfl|college-football|nba)/[1-9]\d{0,3}/[a-z0-9]+(?:-[a-z0-9]+)*-stream$"
        ),
        "www.vipboxtv.st" => {
            cached_regex!(r"^/cfb/[1-9]\d{0,3}/stream-[a-z0-9]+(?:-[a-z0-9]+)*-live$")
        }
        _ => return None,
    };
    known.unwrap().is_match(path).then_some(
        if path.starts_with("/nba/") || path.starts_with("/live/nba/") {
            "/sd0embed/NBA"
        } else {
            "/sd0embed/NFL"
        },
    )
}

#[napi(object)]
pub struct DliveEvidence {
    pub player_url: String,
    pub frame_url: String,
    pub jw_source: String,
    pub observed_url: String,
    pub loader_configured: bool,
}

#[napi]
pub fn recognized_dlive_pixel_transport(evidence: DliveEvidence) -> bool {
    if !evidence.loader_configured
        || !cached_regex!(r"^https://dlive\.sx/stream/stream-[1-9][0-9]{0,3}\.php$")
            .unwrap()
            .is_match(&evidence.player_url)
        || !evidence.frame_url.starts_with("https://dembed.top/")
        || !super::player_document::is_player_document(evidence.frame_url)
    {
        return false;
    }
    let Some(source) = super::public::public_url(&evidence.jw_source, 2048) else {
        return false;
    };
    let Some(observed) = super::public::public_url(&evidence.observed_url, 2048) else {
        return false;
    };
    source.port().is_none()
        && source.query().is_none()
        && source.path().ends_with("/index.m3u8")
        && source.origin() == observed.origin()
        && source.path() == observed.path()
        && observed
            .query()
            .is_none_or(|value| cached_regex!(r"^_=[0-9]{10,16}$").unwrap().is_match(value))
}

#[napi(object)]
pub struct ObservedPlayerState {
    pub title: String,
    pub ready_state: String,
    pub has_video: bool,
    pub status: Option<String>,
    pub description: Option<String>,
    pub error_visible: Option<bool>,
    pub error_heading: Option<String>,
    pub error_description: Option<String>,
}

#[napi]
pub fn observed_player_failure(state: ObservedPlayerState) -> Option<&'static str> {
    if state.has_video || !matches!(state.ready_state.as_str(), "interactive" | "complete") {
        return None;
    }
    if state.status.as_deref() == Some("Offline")
        && matches!(
            (state.title.as_str(), state.description.as_deref()),
            (
                "Stream Player - Offline",
                Some("Stream is currently offline")
            )
        )
    {
        return Some("offline");
    }
    if state.status.as_deref() == Some("Offline")
        && state.title == "Stream is Offline"
        && state
            .description
            .as_deref()?
            .starts_with("The stream is currently offline.")
    {
        return Some("offline");
    }
    if state.ready_state == "complete"
        && state.title == "Technical Issue"
        && state.error_visible == Some(true)
        && state.error_heading.as_deref() == Some("Network Error")
        && state
            .error_description
            .as_deref()?
            .starts_with("We are having trouble connecting to the server. Please reload the page.")
    {
        return Some("player-network-error");
    }
    None
}

#[napi]
pub fn embedded_player_kind(event: String, server: String) -> Option<&'static str> {
    crate::event_policy::embedded_player(&event, &server)
}

#[napi]
pub fn observed_player_document(url: String, referer: String) -> Option<Value> {
    super::public::public_url(&referer, 2048)?;
    if super::public::public_url(&url, 2048).is_none()
        && !super::player_document::clappr_ingest(&url)
    {
        return None;
    }
    Some(json!({ "url": url, "referer": referer }))
}

#[napi]
pub fn observer_outcome(body: String) -> Option<Value> {
    let mut value = serde_json::from_str::<Value>(&body).ok()?;
    let value = value.as_object_mut()?;
    let phase: MediaPhase = serde_json::from_value(value.remove("phase")?).ok()?;
    match (value.get("kind")?.as_str()?, phase) {
        ("no-feed", MediaPhase::Activation) if value.get("reason")?.as_str()? == "offline" => {
            Some(json!({"kind":"no-feed", "phase":phase}))
        }
        (
            "incomplete",
            MediaPhase::Activation
            | MediaPhase::Capture
            | MediaPhase::Ownership
            | MediaPhase::Replay,
        ) => {
            let retry = value.get("retryAfterMs")?.as_f64()?;
            if retry.fract() != 0.0 || !(30_000.0..=120_000.0).contains(&retry) {
                return None;
            }
            let reason = serde_json::from_value(value.remove("reason").unwrap_or_default())
                .unwrap_or(MediaDeferralReason::Unverified);
            let mut outcome = json!({
                "kind":"incomplete", "phase":phase, "retryAfterMs":retry as u32, "reason":reason
            });
            let player = value.get("player").unwrap_or(&Value::Null);
            if let (Some(url), Some(referer)) = (player["url"].as_str(), player["referer"].as_str())
                && let Some(document) = observed_player_document(url.to_owned(), referer.to_owned())
            {
                outcome["player"] = document;
            }
            Some(outcome)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn observation_failures_keep_known_causes_and_bounded_retry_intervals() {
        let mut reply = json!({"kind":"incomplete","phase":"ownership","reason":"selection-changed","retryAfterMs":30000});
        assert_eq!(observer_outcome(reply.to_string()), Some(reply.clone()));
        reply["reason"] = json!("unknown");
        let decoded = observer_outcome(reply.to_string()).unwrap();
        assert_eq!(decoded["reason"], "unverified");
        reply["retryAfterMs"] = json!(120001);
        assert_eq!(observer_outcome(reply.to_string()), None);
        reply["retryAfterMs"] = json!(120000);
        reply["phase"] = json!("decode");
        assert_eq!(observer_outcome(reply.to_string()), None);
        let mut offline = json!({"kind":"no-feed","phase":"activation","reason":"offline"});
        assert!(observer_outcome(offline.to_string()).is_some());
        offline["reason"] = json!("deadline");
        assert_eq!(observer_outcome(offline.to_string()), None);
    }
}
