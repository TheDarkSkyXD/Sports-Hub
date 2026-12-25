use crate::html::{self, HtmlDoc};
use napi_derive::napi;
use url::Url;

pub(crate) fn public_url(value: &str, max: usize) -> Option<url::Url> {
    let authority = value
        .strip_prefix("https://")?
        .split(['/', '?', '#'])
        .next()?;
    let url = url::Url::parse(value).ok()?;
    let host = url.host_str()?;
    let host_port = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.into(),
    };
    if !authority.eq_ignore_ascii_case(&host_port)
        || value.bytes().any(|ch| ch.is_ascii_control())
        || url.as_str().len() > max
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some_and(|port| port != 8443)
        || url.fragment().is_some()
        || host.ends_with('.')
        || !matches!(url.host(), Some(url::Host::Domain(_)))
        || !host.contains('.')
        || cached_regex!(r"(?:^|\.)(?:localhost|local|internal)$")
            .unwrap()
            .is_match(host)
    {
        return None;
    }
    Some(url)
}

#[napi]
pub fn public_playback_url(value: String, max: u32) -> Option<String> {
    public_url(&value, max as usize).map(Into::into)
}

#[napi]
pub fn is_public_address(value: String) -> bool {
    value.parse().is_ok_and(crate::http::public_ip)
}

#[napi]
pub fn published_video(body: String, page: String) -> Option<String> {
    let doc = HtmlDoc::parse(&body);
    let videos = doc.select("#player video, .player video");
    let [video] = videos.as_slice() else {
        return None;
    };
    let mut sources = video.attr("src").into_iter().chain(
        html::select(*video, "source[src]")
            .into_iter()
            .filter_map(|node| node.attr("src")),
    );
    let source = sources.next()?;
    if sources.next().is_some() {
        return None;
    }
    let url = Url::parse(&page).ok()?.join(source).ok()?;
    if !url.path().to_ascii_lowercase().ends_with(".m3u8") {
        return None;
    }
    public_url(url.as_str(), 2048).map(Into::into)
}

fn sequence_namespace(playlist: &Url, segment: &Url) -> Option<String> {
    if playlist.origin() != segment.origin() || playlist.port().is_some()
        || playlist.query().is_some() || segment.query().is_some()
        || !cached_regex!(r"^lb[1-9][0-9]{0,2}\.strmd\.st$").ok()?.is_match(playlist.host_str()?)
        || !cached_regex!(r"^/secure/[A-Za-z0-9_-]{32}/ingest/stream/[A-Za-z0-9_-]{1,120}/[1-9][0-9]{0,2}/playlist\.m3u8$").ok()?.is_match(playlist.path()) {
        return None;
    }
    let group = cached_regex!(r"^(/b/[a-f0-9]{8}/m/)[A-Za-z0-9_-]{128}\.ts$")
        .ok()?
        .captures(segment.path())?;
    serde_json::to_string(&[
        "strmd",
        playlist.as_str(),
        &segment.origin().ascii_serialization(),
        &group[1],
    ])
    .ok()
}

fn media_identity(url: &Url, media: bool) -> String {
    if media
        && url.host_str() == Some("hls.hockey.do")
        && url.port().is_none()
        && url
            .path()
            .split('/')
            .nth(1)
            .is_some_and(|team| team.len() == 12)
        && cached_regex!(r"(?i)^/[a-z]+-[a-z]+/[a-z0-9]{32}/[1-9][0-9]*\.ts$")
            .unwrap()
            .is_match(url.path())
        && cached_regex!(r"^(?:e=[0-9]{10}&st=[A-Za-z0-9_-]{22}|st=[A-Za-z0-9_-]{22}&e=[0-9]{10})$")
            .unwrap()
            .is_match(url.query().unwrap_or_default())
    {
        return format!("https://hls.hockey.do{}", url.path());
    }
    url.to_string()
}

#[napi(object)]
pub struct PublicMedia {
    pub url: String,
    pub identity: String,
    pub hls_sequence_namespace: Option<String>,
}

#[napi]
pub fn public_media(
    base: String,
    reference: Option<String>,
    media: bool,
    playlist: bool,
) -> Option<PublicMedia> {
    let parent = public_url(&base, 8192)?;
    let url = match reference {
        Some(reference) => {
            let mut child = parent.join(&reference).ok()?;
            // Player fragments are local bookkeeping and never reach the server.
            child.set_fragment(None);
            public_url(child.as_str(), 2048)?
        }
        None => parent.clone(),
    };
    let hls_sequence_namespace = if playlist && media {
        sequence_namespace(&parent, &url)
    } else {
        None
    };
    Some(PublicMedia {
        identity: media_identity(&url, media),
        url: url.into(),
        hls_sequence_namespace,
    })
}
