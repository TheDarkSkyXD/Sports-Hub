use super::public::public_url;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use napi_derive::napi;
use url::Url;

fn variant<'a>(url: &'a Url, player: &str) -> Option<&'a str> {
    if url.query().is_some() {
        return None;
    }
    let captures = cached_regex!(
        r"^/playlist/([0-9]{1,20})/([a-z0-9]{1,32}(?:\.[a-z0-9]{1,32}){0,3})/caxi(?:-low|-fhd)?$"
    )
    .ok()?
    .captures(url.path())?;
    (&captures[1] == player).then_some(captures.get(2)?.as_str())
}

fn pinned_playlist(url: &Url, player: &str) -> bool {
    match url.host_str() {
        Some("chatgpt.hereisman.net") => {
            url.query().is_none() && url.path() == format!("/playlist/{player}/load-playlist")
        }
        Some(
            "red.redirector1.space"
            | "pl.kamfir5.space"
            | "pl.goozekhar2.space"
            | "pl.playlist3.space"
            | "pl.playlist4.space"
            | "pl.playlist5.space"
            | "pl.playlist6.space",
        ) => variant(url, player).is_some(),
        _ => false,
    }
}

fn canonical(value: &str) -> Option<Url> {
    public_url(value, 2048)
        .filter(|url| url.port().is_none() && url.query().is_none() && url.as_str() == value)
}

fn playlist(reference: &str, parent: Option<&Url>, player: &str) -> Option<Url> {
    if let Some(url) = canonical(reference) {
        if pinned_playlist(&url, player) {
            return Some(url);
        }
        parent?;
        let backend = variant(&url, player)?;
        public_url(&format!("https://{backend}/"), 2048)?;
        return Some(url);
    }
    if !cached_regex!(r"^[a-zA-Z0-9./_-]+$")
        .ok()?
        .is_match(reference)
    {
        return None;
    }
    let url = parent?.join(reference).ok()?;
    (url.port().is_none() && pinned_playlist(&url, player)).then_some(url)
}

#[napi]
pub fn gooz_source_from_embed(body: String, player: String) -> Option<String> {
    let pattern = cached_regex!(r#"\b(?:const|let|var)\s+source\s*=\s*['"]([^'"]+)['"]|\batobClappr\s*\(\s*['"]([A-Za-z0-9+/=]+)['"]\s*\)"#).ok()?;
    let mut declarations = pattern.captures_iter(&body);
    let entry = declarations.next()?;
    if declarations.next().is_some() {
        return None;
    }
    let candidate = if let Some(value) = entry.get(1) {
        value.as_str().to_string()
    } else {
        let encoded = entry.get(2)?.as_str();
        String::from_utf8(
            STANDARD
                .decode(encoded)
                .or_else(|_| STANDARD_NO_PAD.decode(encoded))
                .ok()?,
        )
        .ok()?
    };
    playlist(&candidate, None, &player).map(Into::into)
}

#[napi(object)]
pub struct GoozTarget {
    pub url: String,
    pub identity: String,
    pub direct: bool,
}

impl GoozTarget {
    fn plain(url: Url) -> Self {
        Self {
            identity: url.to_string(),
            url: url.into(),
            direct: false,
        }
    }
}

fn storage_identity(url: &Url, encoded_id: &str) -> Option<String> {
    if !cached_regex!(
        r"^[a-z0-9]{1,32}\.[a-f0-9]{32}(?:\.(?:us|eu|fedramp))?\.r2\.cloudflarestorage\.com$"
    )
    .ok()?
    .is_match(url.host_str()?)
    {
        return None;
    }
    let directory: String = url::form_urlencoded::byte_serialize(encoded_id.as_bytes()).collect();
    let filename = url.path().strip_prefix(&format!("/scripts/{directory}/"))?;
    if !cached_regex!(r"^[A-Za-z0-9._-]+$").ok()?.is_match(filename) {
        return None;
    }
    let mut stable = url.clone();
    stable.set_query(None);
    let mut signature = false;
    for (name, value) in url.query_pairs() {
        if name == "X-Amz-Signature" {
            if signature || !cached_regex!(r"^[A-Fa-f0-9]{64}$").ok()?.is_match(&value) {
                return None;
            }
            signature = true;
        }
        if !cached_regex!(r"(?i)^X-Amz-(?:Signature|Date|Expires|Credential|Security-Token|Algorithm|SignedHeaders)$")
            .ok()?.is_match(&name) {
            stable.query_pairs_mut().append_pair(&name, &value);
        }
    }
    signature.then(|| stable.into())
}

fn nfl_target(wrapper: &Url) -> Option<GoozTarget> {
    let segment = cached_regex!(r"^/redirect/video-[135](segment_[a-z0-9]+)\.txt$")
        .ok()?
        .captures(wrapper.path())?;
    let mut query = wrapper.query_pairs();
    let (key, value) = query.next()?;
    if key != "path" || query.next().is_some() {
        return None;
    }
    let mut target = public_url(&value, 4096)?;
    let host = target.host_str()?;
    let parameters: &[&str] = if cached_regex!(r"^o[0-9]{6}-mp-lura-live\.fsy\.nfl\.com$")
        .ok()?
        .is_match(host)
    {
        &["token"]
    } else if cached_regex!(r"^o[0-9]{6}-mp-lura-live\.akamaized\.net$")
        .ok()?
        .is_match(host)
    {
        &["hdntl"]
    } else if cached_regex!(r"^o[0-9]{6}\.mp\.lura\.live$")
        .ok()?
        .is_match(host)
    {
        &["Expires", "KeyName", "Signature"]
    } else {
        return None;
    };
    if target.port().is_some()
        || !cached_regex!(r"^/live/ephemeral/(?:[A-Za-z0-9_-]+/)+segment_[a-z0-9]+\.ts$")
            .ok()?
            .is_match(target.path())
        || !target.path().ends_with(&format!("/{}.ts", &segment[1]))
        || target.query_pairs().count() != parameters.len()
        || !parameters
            .iter()
            .all(|p| target.query_pairs().any(|(k, v)| k == *p && !v.is_empty()))
    {
        return None;
    }
    let url = target.to_string();
    target.set_query(None);
    Some(GoozTarget {
        url,
        identity: target.into(),
        direct: true,
    })
}

#[napi]
pub fn gooz_target(
    reference: String,
    player: String,
    kind: String,
    parent: Option<String>,
) -> Option<GoozTarget> {
    if !cached_regex!(r"^[0-9]{1,20}$").ok()?.is_match(&player) {
        return None;
    }
    let parent = match parent {
        Some(value) => Some(canonical(&value)?),
        None => None,
    };
    if kind == "playlist" {
        return playlist(&reference, parent.as_ref(), &player).map(GoozTarget::plain);
    }
    if kind != "media" {
        return None;
    }
    let url = match &parent {
        Some(base) => base.join(&reference).ok()?,
        None => public_url(&reference, 8192).filter(|u| u.as_str() == reference)?,
    };
    if url.scheme() != "https"
        || url.port().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let encoded = STANDARD.encode(&player);
    if let Some(identity) = storage_identity(&url, &encoded) {
        return Some(GoozTarget {
            url: url.into(),
            identity,
            direct: false,
        });
    }
    let backend = variant(parent.as_ref()?, &player)?;
    if url.host_str() != Some(backend) {
        return None;
    }
    if let Some(file) = url.path().strip_prefix(&format!("/scripts/{encoded}/")) {
        if !cached_regex!(r"^p[0-9]{19}_[0-9]{4}\.txt$")
            .ok()?
            .is_match(file)
        {
            return None;
        }
        return canonical(&reference).map(GoozTarget::plain);
    }
    nfl_target(&url)
}
