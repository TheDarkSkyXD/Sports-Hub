use napi_derive::napi;
use serde::Deserialize;
use url::Url;

#[derive(Deserialize)]
struct Route {
    stream_key: String,
    is_external: bool,
    server_name: String,
}

#[derive(Deserialize)]
struct Variant {
    _t: String,
    _ta: String,
    _e: i64,
    _s: String,
    _sa: String,
}

#[napi]
pub fn stream_free_playlist(
    player: String,
    page: String,
    metadata: String,
    now: i64,
) -> Option<String> {
    let route: Route = serde_json::from_str(&metadata).ok()?;
    if route.is_external || !super::player_document::is_player_document(player.clone()) {
        return None;
    }
    let path = match route.server_name.as_str() {
        "externalcdn" => "live-externalcdn",
        "origin" => "live",
        "cdn" => "live-cdn",
        _ => return None,
    };
    let (_, variant) = player
        .strip_prefix("https://strmfree.st/embed/")?
        .split_once('/')?;
    let declaration = cached_regex!(
        r"(?m)^\s*const\s+(STREAM_KEY|SOURCE_SUFFIX|QUALITY)\s*=\s*'([a-z0-9-]*)'\s*;"
    )
    .ok()?;
    let (mut key, mut quality, mut suffix) = (None, None, None);
    for captures in declaration.captures_iter(&page) {
        let field = match &captures[1] {
            "STREAM_KEY" => &mut key,
            "QUALITY" => &mut quality,
            "SOURCE_SUFFIX" => &mut suffix,
            _ => return None,
        };
        if field.replace(captures.get(2)?.as_str()).is_some() {
            return None;
        }
    }
    if key? != route.stream_key
        || crate::embed_catalog::free_rendition(variant.strip_prefix(&route.stream_key)?)?
            != (quality?, suffix?)
    {
        return None;
    }
    let mut tables = cached_regex!(r"(?m)^\s*const\s+_0x\s*=\s*(\{[^;\r\n]*\})\s*;")
        .ok()?
        .captures_iter(&page);
    let table = tables.next()?;
    if tables.next().is_some() {
        return None;
    }
    let variants: std::collections::HashMap<String, Variant> =
        serde_json::from_str(&table[1]).ok()?;
    let entry = variants.get(variant)?;
    let field = cached_regex!(r"^[A-Za-z0-9_-]{1,256}$").ok()?;
    if entry._e <= now / 1000
        || [&entry._t, &entry._ta, &entry._s, &entry._sa]
            .iter()
            .any(|v| !field.is_match(v))
    {
        return None;
    }
    let mut url = Url::parse(&format!("https://strmfree.st/{path}/{variant}/index.m3u8")).ok()?;
    url.query_pairs_mut()
        .append_pair("_t", &entry._t)
        .append_pair("_ta", &entry._ta)
        .append_pair("_e", &entry._e.to_string())
        .append_pair("_s", &entry._s)
        .append_pair("_sa", &entry._sa);
    Some(url.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn published_quality_and_alternate_must_match_the_selected_rendition() {
        let resolve = |quality: &str, suffix: &str| {
            let page = format!(
                r#"const STREAM_KEY = 'chicago-blackhawks-vs-ottawa-senators';
const QUALITY = '{quality}';
const SOURCE_SUFFIX = '{suffix}';
const _0x = {{"chicago-blackhawks-vs-ottawa-senators1080p2":{{"_e":1797617100,"_t":"t","_ta":"ta","_s":"s","_sa":"sa"}}}};"#
            );
            stream_free_playlist(
                "https://strmfree.st/embed/hockey/chicago-blackhawks-vs-ottawa-senators1080p2".into(),
                page,
                r#"{"stream_key":"chicago-blackhawks-vs-ottawa-senators","server_name":"origin","is_external":false}"#.into(),
                1_797_616_800_000,
            )
        };
        assert!(resolve("1080p", "2").is_some());
        assert_eq!(resolve("1080p2", ""), None);
        assert_eq!(resolve("1080", "p2"), None);
    }
}
