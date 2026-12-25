use napi::bindgen_prelude::BufferSlice;
use napi_derive::napi;
use quick_m3u8::{
    HlsLine,
    config::{ParsingOptions, ParsingOptionsBuilder},
    custom_parsing::line::parse,
    tag::{
        KnownTag,
        hls::{EnumeratedString::Known, MediaType, Method, Tag},
    },
};
use serde::Serialize;
use serde_json::Value;
use std::{
    borrow::Cow,
    collections::{HashMap, VecDeque},
    sync::{Arc, OnceLock},
};

#[derive(Clone, Copy, Serialize)]
struct Range {
    start: u64,
    length: u64,
}

impl Range {
    fn new(start: u64, length: u64) -> Option<Self> {
        (length > 0 && start.checked_add(length)? <= 9_007_199_254_740_991)
            .then_some(Self { start, length })
    }
}

#[derive(Serialize)]
struct Encryption {
    uri: Arc<str>,
    iv: String,
}

#[derive(Serialize)]
struct Media<'a> {
    uri: Cow<'a, str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    range: Option<Range>,
    #[serde(skip_serializing_if = "Option::is_none")]
    encryption: Option<Encryption>,
}

#[derive(Serialize)]
struct Variant<'a> {
    uri: &'a str,
    audio: Option<Arc<str>>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Probe<'a> {
    Variants {
        variants: Vec<Variant<'a>>,
    },
    Segment {
        media: Media<'a>,
        map: Option<Arc<Media<'a>>>,
        #[serde(rename = "retryUri", skip_serializing_if = "Option::is_none")]
        retry_uri: Option<Cow<'a, str>>,
    },
    InvalidMedia,
    Unsupported,
}

enum Key {
    Clear,
    Aes { uri: Arc<str>, iv: Option<u128> },
}

impl Key {
    fn encryption(&self, sequence: u64) -> Option<Encryption> {
        match self {
            Self::Clear => None,
            Self::Aes { uri, iv } => Some(Encryption {
                uri: Arc::clone(uri),
                iv: format!("{:032x}", iv.unwrap_or(sequence as u128)),
            }),
        }
    }
}

struct Rendition {
    priority: u8,
    uri: Option<Arc<str>>,
}

fn options() -> &'static ParsingOptions {
    static OPTIONS: OnceLock<ParsingOptions> = OnceLock::new();
    OPTIONS.get_or_init(|| {
        ParsingOptionsBuilder::new()
            .with_parsing_for_media_sequence()
            .with_parsing_for_inf()
            .with_parsing_for_byterange()
            .with_parsing_for_key()
            .with_parsing_for_map()
            .with_parsing_for_gap()
            .with_parsing_for_media()
            .with_parsing_for_stream_inf()
            .build()
    })
}

fn playlist(body: &str) -> Option<&str> {
    let body = body.strip_prefix('\u{feff}').unwrap_or(body);
    (body.lines().next()? == "#EXTM3U").then_some(body)
}

pub(crate) fn is_segment_playlist(body: &str) -> bool {
    matches!(inspect(body), Some(Probe::Segment { .. }))
}

fn inspect(body: &str) -> Option<Probe<'_>> {
    let body = playlist(body)?;
    let mut variants = Vec::new();
    let mut rendition = None;
    let mut tracks = HashMap::new();
    let mut sequence = 0u64;
    let mut has_sequence = false;
    let mut gap = false;
    let mut duration = false;
    let mut pending_range = None;
    let mut previous = None;
    let mut key = Key::Clear;
    let mut map = None;
    let mut recent = VecDeque::with_capacity(3);
    for line in body
        .lines()
        .skip(1)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let tag = match parse(line, options()).ok()?.parsed {
            HlsLine::KnownTag(KnownTag::Hls(tag)) => tag,
            HlsLine::UnknownTag(tag) if tag.validation_error().is_some() => return None,
            HlsLine::Uri(_) => {
                if let Some(variant) = rendition.take() {
                    variants.push((variant, line));
                    continue;
                }
                if !duration || !variants.is_empty() {
                    return None;
                }
                let range = match pending_range.take() {
                    Some((length, offset)) => {
                        let start = match offset {
                            Some(start) => start,
                            None => {
                                let (uri, end) = previous?;
                                if uri != line {
                                    return None;
                                }
                                end
                            }
                        };
                        Some(Range::new(start, length)?)
                    }
                    None => None,
                };
                previous = range.map(|span| (line, span.start + span.length));
                if !gap {
                    if recent.len() == 3 {
                        recent.pop_front();
                    }
                    recent.push_back((
                        Media {
                            uri: Cow::Borrowed(line),
                            range,
                            encryption: key.encryption(sequence),
                        },
                        map.clone(),
                    ));
                }
                sequence = sequence.checked_add(1)?;
                duration = false;
                gap = false;
                continue;
            }
            _ => continue,
        };
        match tag {
            Tag::MediaSequence(value) => {
                if has_sequence || !recent.is_empty() {
                    return None;
                }
                has_sequence = true;
                sequence = value.media_sequence();
            }
            Tag::Inf(value) => {
                if duration || !value.duration().is_finite() || value.duration() <= 0.0 {
                    return None;
                }
                duration = true;
            }
            Tag::Gap(_) => gap = true,
            Tag::Byterange(value) => {
                if pending_range.is_some() {
                    return None;
                }
                pending_range = Some((value.length(), value.offset()));
            }
            Tag::Key(value) => {
                key = match value.method() {
                    Known(Method::None) => Key::Clear,
                    Known(Method::Aes128) if value.keyformat() == "identity" => {
                        let iv = if let Some(input) = value.iv() {
                            let digits = input
                                .strip_prefix("0x")
                                .or_else(|| input.strip_prefix("0X"))?;
                            if digits.len() > 32 || !digits.bytes().all(|v| v.is_ascii_hexdigit()) {
                                return None;
                            }
                            Some(u128::from_str_radix(digits, 16).ok()?)
                        } else {
                            None
                        };
                        Key::Aes {
                            uri: Arc::from(value.uri().filter(|s| !s.is_empty())?),
                            iv,
                        }
                    }
                    _ => return Some(Probe::Unsupported),
                }
            }
            Tag::Map(value) => {
                if matches!(key, Key::Aes { iv: None, .. }) || value.uri().is_empty() {
                    return None;
                }
                let range = match value.byterange() {
                    Some(span) => Some(Range::new(span.offset, span.length)?),
                    None => None,
                };
                let uri = Cow::Owned(value.uri().to_owned());
                map = Some(Arc::new(Media {
                    uri,
                    range,
                    encryption: key.encryption(sequence),
                }));
            }
            Tag::StreamInf(value) => {
                if rendition.is_some() || !recent.is_empty() || duration {
                    return None;
                }
                let codecs = value.codecs().unwrap_or_default();
                let video = value.resolution().is_some()
                    || cached_regex!(r"(?i)avc|hev|hvc|av01|vp0[89]")
                        .unwrap()
                        .is_match(codecs);
                let audio_only = !video
                    && !codecs.is_empty()
                    && codecs.split(',').all(|codec| {
                        cached_regex!(r"(?i)^(?:mp4a|ac-3|ec-3|opus|flac|alac)(?:\.|$)")
                            .unwrap()
                            .is_match(codec.trim())
                    });
                rendition = Some((
                    video,
                    audio_only,
                    value.bandwidth(),
                    value.audio().map(str::to_owned),
                ));
            }
            Tag::Media(value) if matches!(value.media_type(), Known(MediaType::Audio)) => {
                let priority = if value.default() {
                    2
                } else {
                    u8::from(value.autoselect())
                };
                let entry = tracks.entry(value.group_id().to_string());
                entry
                    .and_modify(|track: &mut Rendition| {
                        if priority > track.priority {
                            *track = Rendition {
                                priority,
                                uri: value.uri().map(Arc::from),
                            };
                        }
                    })
                    .or_insert_with(|| Rendition {
                        priority,
                        uri: value.uri().map(Arc::from),
                    });
            }
            _ => {}
        }
    }
    if rendition.is_some() || duration || pending_range.is_some() {
        return None;
    }
    if variants.is_empty() {
        let (media, map) = recent.pop_front()?;
        let retry_uri = recent.pop_back().and_then(|(latest, init)| {
            (map.is_none()
                && init.is_none()
                && media.range.is_none()
                && latest.range.is_none()
                && media.encryption.is_none()
                && latest.encryption.is_none()
                && media.uri.split('?').next() != latest.uri.split('?').next())
            .then_some(latest.uri)
        });
        return Some(Probe::Segment {
            media,
            map,
            retry_uri,
        });
    }
    let video = variants.iter().any(|((video, ..), _)| *video);
    variants.retain(|((has_video, audio_only, ..), _)| !audio_only && (!video || *has_video));
    variants.sort_by_key(|((_, _, bandwidth, _), _)| *bandwidth);
    // The probe budget includes the master and permits at most eleven more playlists.
    Some(Probe::Variants {
        variants: variants
            .into_iter()
            .take(11)
            .map(|((_, _, _, group), uri)| Variant {
                uri,
                audio: group.and_then(|id| tracks.get(&id)?.uri.clone()),
            })
            .collect(),
    })
}

#[napi(object)]
pub struct HlsReference {
    pub uri: String,
    pub playlist: bool,
    pub sequence: Option<String>,
    pub duration: Option<f64>,
}

#[napi(object)]
pub struct HlsLayout {
    pub fragments: Vec<String>,
    pub references: Vec<HlsReference>,
}

impl HlsLayout {
    fn push(&mut self, text: &mut String, reference: HlsReference) -> Option<()> {
        if self.references.len() >= 4096 || reference.uri.is_empty() {
            return None;
        }
        self.fragments.push(std::mem::take(text));
        self.references.push(reference);
        Some(())
    }
}

// Preserve unknown provider tags and the exact text around each quoted URI.
#[napi]
pub fn hls_layout(body: String) -> Option<HlsLayout> {
    let body = playlist(&body)?;
    let mut layout = HlsLayout {
        fragments: Vec::new(),
        references: Vec::new(),
    };
    let mut text = String::new();
    let mut variant = false;
    let mut sequence = None;
    let mut ranged = false;
    let mut duration = None;
    let mut continuous = true;
    for (i, raw) in body.split('\n').enumerate() {
        if i != 0 {
            text.push('\n');
        }
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let line = raw.trim();
        if line.is_empty() {
            text.push_str(raw);
            continue;
        }
        if !line.starts_with('#') {
            layout.push(
                &mut text,
                HlsReference {
                    uri: line.to_string(),
                    playlist: variant,
                    sequence: if ranged || variant {
                        None
                    } else {
                        sequence.map(|n: u64| n.to_string())
                    },
                    duration: duration.take(),
                },
            )?;
            if !variant && let Some(number) = &mut sequence {
                *number = number.checked_add(1)?;
            }
            variant = false;
            ranged = false;
            continue;
        }
        let tag = line.split_once(':').map_or(line, |(name, _)| name);
        match tag {
            "#EXT-X-STREAM-INF" => {
                if variant {
                    return None;
                }
                variant = true;
            }
            "#EXT-X-MEDIA-SEQUENCE" => {
                let number = line.split_once(':')?.1.trim();
                if sequence.is_some() || !number.bytes().all(|n| n.is_ascii_digit()) {
                    return None;
                }
                sequence = Some(number.parse().ok()?);
            }
            "#EXTINF" => {
                let seconds = line
                    .split_once(':')?
                    .1
                    .split(',')
                    .next()?
                    .parse::<f64>()
                    .ok()?;
                if !seconds.is_finite() || seconds <= 0.0 {
                    return None;
                }
                duration = Some(seconds);
            }
            "#EXT-X-BYTERANGE" => {
                ranged = true;
                continuous = false;
            }
            "#EXT-X-ENDLIST"
            | "#EXT-X-KEY"
            | "#EXT-X-SESSION-KEY"
            | "#EXT-X-MAP"
            | "#EXT-X-PART"
            | "#EXT-X-PART-INF"
            | "#EXT-X-PRELOAD-HINT"
            | "#EXT-X-SKIP"
            | "#EXT-X-DISCONTINUITY"
            | "#EXT-X-DISCONTINUITY-SEQUENCE" => continuous = false,
            _ => {}
        }
        let mut rest = raw;
        if line.starts_with("#EXT-X-") {
            let playlist = matches!(
                tag,
                "#EXT-X-MEDIA" | "#EXT-X-I-FRAME-STREAM-INF" | "#EXT-X-RENDITION-REPORT"
            );
            while let Some((before, value)) = rest.split_once("URI=") {
                let (uri, after) = value.strip_prefix('"')?.split_once('"')?;
                text.push_str(before);
                text.push_str("URI=\"");
                layout.push(
                    &mut text,
                    HlsReference {
                        uri: uri.to_string(),
                        playlist,
                        sequence: None,
                        duration: None,
                    },
                )?;
                text.push('"');
                rest = after;
            }
        }
        text.push_str(rest);
    }
    if variant {
        return None;
    }
    if !continuous {
        for item in &mut layout.references {
            item.duration = None;
        }
    }
    layout.fragments.push(text);
    Some(layout)
}

#[napi]
pub fn valid_byte_range(value: String) -> bool {
    let Some((first, last)) = value.strip_prefix("bytes=").and_then(|s| s.split_once('-')) else {
        return false;
    };
    let number = |s: &str| {
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse::<u64>().ok()
    };
    match (first, last) {
        ("", suffix) => number(suffix).is_some_and(|length| length > 0),
        (start, "") => number(start).is_some(),
        (start, end) => number(start)
            .zip(number(end))
            .is_some_and(|(start, end)| start <= end),
    }
}

#[napi]
pub fn inspect_hls(data: BufferSlice<'_>) -> napi::Result<Value> {
    let plan = std::str::from_utf8(data.as_ref())
        .ok()
        .and_then(inspect)
        .unwrap_or(Probe::InvalidMedia);
    serde_json::to_value(plan).map_err(|error| napi::Error::from_reason(error.to_string()))
}

#[napi]
pub fn media_signature(data: BufferSlice<'_>, length: u32, audio: bool) -> bool {
    let bytes = data.as_ref();
    if (0..188.min(bytes.len().saturating_sub(376)))
        .any(|i| bytes[i] == 0x47 && bytes[i + 188] == 0x47 && bytes[i + 376] == 0x47)
    {
        return true;
    }
    if bytes.len() >= 12 && matches!(&bytes[4..8], b"ftyp" | b"styp" | b"moof" | b"moov") {
        let size = u32::from_be_bytes(bytes[..4].try_into().unwrap());
        return (8..=length).contains(&size);
    }
    if !audio {
        return false;
    }
    let start = if bytes.starts_with(b"ID3") && bytes.len() >= 10 {
        10 + bytes[6..10]
            .iter()
            .fold(0usize, |n, value| (n << 7) | usize::from(value & 127))
    } else {
        0
    };
    bytes
        .get(start..start + 2)
        .is_some_and(|header| header[0] == 0xff && header[1] & 0xe0 == 0xe0)
}
