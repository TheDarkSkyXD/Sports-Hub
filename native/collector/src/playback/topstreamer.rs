use super::{assignment, public::public_url};
use crate::html::{self, HtmlDoc};
use napi_derive::napi;
use serde::Deserialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use url::Url;

#[napi]
pub fn topstreamer_event(server: String, parent: String) -> Option<String> {
    let server = public_url(&server, 2048)?;
    let parent = public_url(&parent, 2048)?;
    let path = cached_regex!(r"/(?:core|vector|vertex|foxtrot|main|hotel)/[1-9][0-9]{0,2}$")
        .ok()?
        .replace(server.path(), "");
    let same_event = if crate::event_policy::nhlbite_slug(parent.as_str()).is_some() {
        crate::event_policy::valid_event_page_pair(parent.as_str(), server.as_str())
    } else {
        path == parent.path()
    };
    if !same_event {
        return None;
    }
    Some(format!("{}{path}", server.origin().ascii_serialization()))
}

#[napi]
pub fn topstreamer_frame(html: String, event: String) -> Option<String> {
    let doc = HtmlDoc::parse(&html);
    let links = doc.select(r#"link[rel="canonical"]"#);
    let [link] = links.as_slice() else {
        return None;
    };
    if link.attr("href")? != event {
        return None;
    }
    let frames = doc.select(".player-embed-wrap iframe[src]");
    let [frame] = frames.as_slice() else {
        return None;
    };
    let value = frame.attr("src")?;
    cached_regex!(r"^https://trendy48\.site/top/[a-z0-9-]{1,64}$")
        .ok()?
        .is_match(value)
        .then(|| value.to_string())
}

#[napi]
pub fn topstreamer_player(html: String, frame: String) -> Option<String> {
    let mut declarations = cached_regex!(r#"\bf\.src\s*=\s*("https://[^"\r\n]{1,512}")\s*;"#)
        .ok()?
        .captures_iter(&html);
    let value: String = serde_json::from_str(&declarations.next()?[1]).ok()?;
    if declarations.next().is_some() {
        return None;
    }
    let route =
        cached_regex!(r"^https://topstreamer\.site/iframe/[a-z0-9-]{1,32}/([a-z0-9-]{1,64})$")
            .ok()?
            .captures(&value)?;
    if frame.rsplit('/').next()? != &route[1] {
        return None;
    }
    let doc = HtmlDoc::parse(&html);
    let nodes = doc.select("noscript");
    let [node] = nodes.as_slice() else {
        return None;
    };
    let fallback = HtmlDoc::parse(&html::text(*node));
    let frames = fallback.select("iframe[src]");
    let [player] = frames.as_slice() else {
        return None;
    };
    (player.attr("src")? == value).then_some(value)
}

#[derive(Deserialize)]
struct Payload {
    name: String,
    renditions: HashMap<String, String>,
}

struct Snapshot {
    master: String,
    renditions: HashMap<String, Rendition>,
}

struct Rendition {
    playlist: String,
    segments: Vec<(String, String)>,
}

impl Snapshot {
    fn parse(body: &str, channel: &str) -> Option<Self> {
        if body.len() > 1024 * 1024 {
            return None;
        }
        let master: Map<String, Value> = assignment(
            body,
            cached_regex!(r"\b(?:var|let|const)\s+masterinf\s*=\s*").ok()?,
        )?;
        let mut data: Payload = assignment(
            body,
            cached_regex!(r"\b(?:var|let|const)\s+payload\s*=\s*").ok()?,
        )?;
        if data.name != channel
            || !(1..=16).contains(&master.len())
            || master.len() != data.renditions.len()
        {
            return None;
        }
        let mut result = Self {
            master: "#EXTM3U\n#EXT-X-VERSION:6\n".into(),
            renditions: HashMap::new(),
        };
        for (name, value) in master {
            let key = name.strip_suffix(".m3u8")?;
            let (index, id) = key.split_once('_')?;
            if id != channel
                || !(1..=2).contains(&index.len())
                || !index.bytes().all(|n| n.is_ascii_digit())
            {
                return None;
            }
            let info = value.get("inf")?.as_str()?;
            let base = public_url(value.get("subfolder")?.as_str()?, 2048)?;
            if !base.path().ends_with('/')
                || info.len() > 512
                || !cached_regex!(r#"^#EXT-X-STREAM-INF:[A-Za-z0-9,.=" -]+$"#)
                    .ok()?
                    .is_match(info)
            {
                return None;
            }
            let playlist = data.renditions.remove(key)?;
            let segments = segments(&playlist, &base)?;
            result.master.push_str(&format!("{info}\n{name}\n"));
            result
                .renditions
                .insert(name, Rendition { playlist, segments });
        }
        Some(result)
    }
}

fn segments(playlist: &str, base: &Url) -> Option<Vec<(String, String)>> {
    if playlist.len() > 256 * 1024 || !crate::hls::is_segment_playlist(playlist) {
        return None;
    }
    let mut result = Vec::new();
    let mut sequence = false;
    for line in playlist.lines().filter(|line| !line.is_empty()) {
        if line.len() > 2048 {
            return None;
        }
        if line.starts_with('#') {
            if !cached_regex!(r"^#(?:EXTM3U|EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE):[0-9]+|EXT-X-INDEPENDENT-SEGMENTS|EXT-X-DISCONTINUITY|EXT-X-ENDLIST|EXTINF:[0-9]+(?:\.[0-9]+)?,?)$").ok()?.is_match(line) { return None; }
            sequence |= line.starts_with("#EXT-X-MEDIA-SEQUENCE:");
            continue;
        }
        let url = base.join(line).ok()?;
        let checked = public_url(url.as_str(), 2048)?;
        if !checked.path().contains("/ephemeral/")
            || !checked.path().to_ascii_lowercase().ends_with(".ts")
        {
            return None;
        }
        result.push((line.to_owned(), checked.into()));
    }
    sequence.then_some(result)
}

#[derive(Default)]
struct History {
    urls: hashlink::LinkedHashMap<String, String>,
}

impl History {
    fn remember(&mut self, segments: Vec<(String, String)>) -> Option<()> {
        if segments.len() > 256
            || segments
                .iter()
                .any(|(key, url)| self.urls.get(key).is_some_and(|previous| previous != url))
        {
            return None;
        }
        for (key, url) in segments {
            self.urls.insert(key, url);
        }
        while self.urls.len() > 256 {
            self.urls.pop_front();
        }
        Some(())
    }
}

#[napi]
pub struct NativeTopstreamer {
    channel: String,
    master: String,
    variants: HashMap<String, History>,
}

#[napi]
pub fn topstreamer_snapshot(player: String, body: String) -> Option<NativeTopstreamer> {
    let channel = player.rsplit('/').next()?;
    if !cached_regex!(r"^[a-z0-9-]{1,64}$").ok()?.is_match(channel) {
        return None;
    }
    let initial = Snapshot::parse(&body, channel)?;
    let mut variants = HashMap::new();
    for (name, rendition) in initial.renditions {
        let mut history = History::default();
        history.remember(rendition.segments)?;
        variants.insert(name, history);
    }
    Some(NativeTopstreamer {
        channel: channel.to_string(),
        master: initial.master,
        variants,
    })
}

#[napi(object)]
pub struct PublishedSegment {
    pub url: String,
    pub identity: String,
}

#[napi]
impl NativeTopstreamer {
    #[napi(getter)]
    pub fn master(&self) -> &str {
        &self.master
    }

    #[napi]
    pub fn has_variant(&self, name: String) -> bool {
        self.variants.contains_key(&name)
    }

    #[napi]
    pub fn refresh(&mut self, name: String, body: String) -> Option<String> {
        let mut next = Snapshot::parse(&body, &self.channel)?;
        if next
            .renditions
            .keys()
            .any(|key| !self.variants.contains_key(key))
        {
            return None;
        }
        let rendition = next.renditions.remove(&name)?;
        self.variants.get_mut(&name)?.remember(rendition.segments)?;
        Some(rendition.playlist)
    }

    #[napi]
    pub fn media(&self, name: String, reference: String) -> Option<PublishedSegment> {
        let url = self.variants.get(&name)?.urls.get(&reference)?;
        Some(PublishedSegment {
            url: url.clone(),
            identity: format!("topstreamer:media:{:x}", Sha256::digest(url.as_bytes())),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nhlbite_uses_the_same_canonical_watch_route_as_the_dated_hockey_player() {
        let parent = "https://nhlbite.st/chicago-blackhawks-vs-ottawa-senators";
        let event = "https://ftrnd.st/event/m-chicago-blackhawks-vs-ottawa-senators-1218";
        let player = format!("{event}/main/2");
        assert_eq!(
            topstreamer_event(player.clone(), parent.into()).as_deref(),
            Some(event)
        );
        assert_eq!(
            topstreamer_event(player.clone(), parent.replace("ottawa", "other")),
            None
        );
        assert_eq!(
            topstreamer_event(player.replace("main/2", "main/0"), parent.into()),
            None
        );
        assert_eq!(
            topstreamer_event(player, parent.replace("nhlbite.st", "example.org")),
            None
        );
    }

    #[test]
    fn rolling_segments_evict_only_references_absent_from_the_latest_playlist() {
        let mut history = History::default();
        let segment = |index: usize| {
            (
                format!("{index}.ts"),
                format!("https://media.example/{index}.ts"),
            )
        };
        history.remember((0..256).map(segment).collect()).unwrap();
        history.remember(vec![segment(0), segment(256)]).unwrap();
        assert_eq!(history.urls.len(), 256);
        assert!(history.urls.contains_key("0.ts"));
        assert!(history.urls.contains_key("256.ts"));
        assert!(!history.urls.contains_key("1.ts"));
        let replacement = (
            "0.ts".to_owned(),
            "https://media.example/changed.ts".to_owned(),
        );
        assert!(history.remember(vec![segment(257), replacement]).is_none());
        assert!(!history.urls.contains_key("257.ts"));
    }
}
