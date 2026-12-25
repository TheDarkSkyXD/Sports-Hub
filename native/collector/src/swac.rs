use crate::listing_json::{SwacEvent, swac_matchup};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) fn event(body: &str) -> Option<Value> {
    let event: SwacEvent = serde_json::from_str(body).ok()?;
    let (teams, kickoff, go_live_at) = swac_matchup(&event)?;
    Some(json!({ "eventId":event.id, "teams":teams, "kickoff":kickoff, "goLiveAt":go_live_at }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Media {
    video_id: String,
    urls: Vec<MediaUrl>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MediaUrl {
    stream_format: String,
    url: String,
}

#[derive(Deserialize)]
struct Asset {
    url: String,
    beg: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaScope {
    url: String,
    asset: String,
    channel: String,
}

pub(crate) fn media(event_id: &str, kickoff: i64, body: &str) -> Result<MediaScope, &'static str> {
    let response: Media = serde_json::from_str(body).map_err(|_| "SWAC event media changed")?;
    if response.video_id != event_id {
        return Err("SWAC event media changed");
    }
    response.urls.into_iter().find_map(|media| {
        if media.stream_format != "hls" {
            return None;
        }
        let asset = media.url.strip_prefix("https://live-vod.gideo.video/livedvr/")?
            .strip_suffix("/master.m3u8")?;
        let bytes = URL_SAFE_NO_PAD.decode(asset).ok()?;
        let dvr: Asset = serde_json::from_slice(&bytes).ok()?;
        if dvr.beg.checked_mul(1000) != Some(kickoff) {
            return None;
        }
        let channel = cached_regex!(r"^https://live\.gideo\.video/brutus/(swac-live[0-9]{1,2})/index-[0-9]+-[0-9]+\.m3u8$")
            .unwrap().captures(&dvr.url)?.get(1)?.as_str();
        Some(MediaScope { asset: asset.to_string(), channel: channel.to_string(), url: media.url })
    }).ok_or("SWAC event did not publish supported HLS")
}

pub(crate) fn permitted(url: &str, asset: &str, channel: &str, kind: &str) -> bool {
    match kind {
        "playlist" => url
            .strip_prefix(&format!("https://live-vod.gideo.video/livedvr/{asset}/"))
            .is_some_and(|file| {
                file == "master.m3u8" || cached_regex!(r"^[0-9]{1,2}$").unwrap().is_match(file)
            }),
        "media" => url
            .strip_prefix(&format!("https://live.gideo.video/brutus/{channel}/"))
            .is_some_and(|file| {
                cached_regex!(
                    r"^tracks-v[0-9]+a[0-9]+/dvr-[0-9]{4}/(?:[0-9]{2}/){4}[0-9]{2}-[0-9]+\.ts$"
                )
                .unwrap()
                .is_match(file)
            }),
        _ => false,
    }
}
