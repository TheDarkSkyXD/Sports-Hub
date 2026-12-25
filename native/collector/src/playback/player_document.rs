use napi_derive::napi;
use url::Position;

pub(super) fn clappr_ingest(value: &str) -> bool {
    cached_regex!(r"^https://embed\.st/embed/ingest/[a-zA-Z0-9_-]{1,120}/[1-9][0-9]{0,2}/#player=clappr&autoplay=true$")
        .unwrap()
        .is_match(value)
}

pub(crate) fn dated_team_player(value: &str) -> bool {
    value
        .strip_prefix("https://taifood-blog.asia/embed/")
        .is_some_and(dated_team_route)
}

pub(crate) fn dated_team_route(game: &str) -> bool {
    cached_regex!(r"^(?:nfl|cfb|cfl|nba|cbb|wnba|nhl|mlb)/(\d{4}-\d{2}-\d{2})/[a-z0-9]+-[a-z0-9]+(?:/(?:away|skycast))?(?:_540p)?$")
        .unwrap()
        .captures(game)
        .is_some_and(|parts| chrono::NaiveDate::parse_from_str(&parts[1], "%Y-%m-%d").is_ok())
}

fn offline_host(host: &str) -> bool {
    matches!(
        host,
        "fallafar.me" | "posamari.me" | "dervlin.me" | "ninguno.cc" | "lonpapil.eu"
    )
}

#[napi]
pub fn is_offline_player_frame(expected: String, value: String) -> bool {
    let Some(url) = super::public::public_url(&value, 2048) else {
        return false;
    };
    url.port().is_none()
        && url.host_str().is_some_and(offline_host)
        && matches!(
            (expected.as_str(), url.path()),
            (
                "/sd0embed/NFL",
                "/sd0embed/NFL" | "/sd0embed/american-football"
            ) | ("/sd0embed/NBA", "/sd0embed/NBA")
        )
}

#[napi]
pub fn selected_frame_url(selected: String, actual: String) -> bool {
    if selected == actual {
        return clappr_ingest(&selected) || super::public::public_url(&selected, 2048).is_some();
    }
    let Some(from) = super::public::public_url(&selected, 2048) else {
        return false;
    };
    let Some(to) = super::public::public_url(&actual, 2048) else {
        return false;
    };
    from.origin() == to.origin() || is_player_document(selected) && is_player_document(actual)
}

#[napi]
pub fn observer_frame_limit(value: String, nfl: bool) -> u32 {
    if nfl {
        return 64;
    }
    if (value.starts_with("https://embed.st/embed/")
        || value.starts_with("https://embed.sportspatrika.com/"))
        && is_player_document(value.clone())
    {
        return 64;
    }
    if cached_regex!(r"^https://(?:fxtrend|foxiy)\.st/event/ppv-[a-z0-9]+(?:-[a-z0-9]+)*-vs-[a-z0-9]+(?:-[a-z0-9]+)*/(?:core|vector|vertex|hotel)/[1-9][0-9]{0,2}$").unwrap().is_match(&value) {64} else {32}
}

#[napi]
pub fn is_player_document(value: String) -> bool {
    if clappr_ingest(&value) || dated_team_player(&value) {
        return true;
    }
    let Some(url) = super::public::public_url(&value, 2048) else {
        return false;
    };
    if url.port().is_some() || url.as_str() != value {
        return false;
    }
    // Include the query in each match. Only a few publishers put channel IDs there.
    let path = &url[Position::BeforePath..];
    let pattern = match url.host_str().unwrap_or_default() {
        "rockyvideo.st" => cached_regex!(
            r"^/(?:embed/(?:alpha|delta|echo)\.php\?id=[1-9][0-9]{0,11}|fetch/rocky\.php\?hd=[1-9][0-9]{0,5})$"
        ),
        "strmfree.st" if value.len() <= 160 => cached_regex!(
            r"^/embed/(?:basketball|football|hockey|baseball|combat)/[a-z0-9]+(?:-[a-z0-9]+)*(?:360|480|540|720|1080|2160)p(?:[1-9][0-9]?)?$"
        ),
        "embed.st" => cached_regex!(
            r"^/(?:embed/[a-z0-9-]{1,32}|embed-noads/admin)/[A-Za-z0-9_-]{1,120}/[1-9][0-9]{0,2}$"
        ),
        "gooz.aapmains.net" => cached_regex!(r"^/new-stream-embed/[0-9]{1,20}$"),
        "streame.center" => cached_regex!(
            r"^/(?:embed/ch[0-9]{1,4}|stream-east/ch[0-9]{1,4})\.php$|^/(?:embed/hls2?|stream-east/hls)\.php\?stream=[A-Za-z0-9]{1,40}$"
        ),
        "streamec.st" | "embedcenter.st" => cached_regex!(r"^/embed/ch[0-9]{1,4}\.php$"),
        "foxiy.st" | "fxtrend.st" | "ftrnd.st" => cached_regex!(
            r"^/event/[a-z0-9]+(?:-[a-z0-9]+)*(?:/(?:hotel|core|vector|vertex|foxtrot|main)/[1-9][0-9]{0,2})?$"
        ),
        "trend8.st" => cached_regex!(r"^/event/m-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]{4}$"),
        "rigiy.st" => return crate::event_policy::trend_event(&value).is_some(),
        "v2.streameast.ga" => {
            cached_regex!(r"^/[a-z0-9-]{1,32}/[a-z0-9]+(?:-[a-z0-9]+)*/[1-9][0-9]{0,3}$")
        }
        "ch.aianimalvibes.com" => cached_regex!(r"^/(?:football|cfb)/[0-9]{1,10}$"),
        "tvapp1.pk" => cached_regex!(r"^/watch/[a-zA-Z0-9-]{1,120}$"),
        "dembed.top" => cached_regex!(r"^/embed/channel[1-9][0-9]{0,3}$"),
        "imbeds.ch" | "imbed.st" => cached_regex!(r"^/embed/watch/[A-Za-z0-9-]{1,40}$"),
        "flyembed.sbs" => cached_regex!(r"^/embed/[1-9][0-9]{0,3}\.php$"),
        "mygoodtv.cfd" => cached_regex!(r"^/cast/[1-9][0-9]{0,3}\.php$"),
        "matchora.to" => cached_regex!(r"^/embed/match/[1-9][0-9]{0,9}$"),
        "topstreamsz.shop" => cached_regex!(r"^/tvplayer/stream-[1-9][0-9]{0,2}\.php$"),
        host if offline_host(host) => {
            return matches!(path, "/sd0embed/NFL" | "/sd0embed/NBA");
        }
        "in-stream.click" => cached_regex!(r"^/fslive\.php\?stream=[A-Za-z0-9_-]{1,40}$"),
        "xstream.st" => cached_regex!(r"^/fslivepro\.php\?stream=[A-Za-z0-9_-]{1,40}$"),
        "embed.sportspatrika.com" => cached_regex!(r"^/live/embed\.php\?ch=es[0-9]+$"),
        "frame.embedme.cfd" => {
            cached_regex!(r"^/frame/[a-z0-9]+(?:-[a-z0-9]+)*(?:\?source=[0-9]{1,2})?$")
        }
        "maindesign.pw" => cached_regex!(r"^/front/\?[1-9][0-9]{0,2}$"),
        "nizar.nexa.st" => cached_regex!(r"^/ch\.php\?id=[1-9][0-9]{0,3}$"),
        "www.playhaxballl.com" => cached_regex!(r"^/NflStreamEmbed\.php\?t=[0-9a-f]{32}$"),
        _ => return false,
    };
    pattern.unwrap().is_match(path)
}
