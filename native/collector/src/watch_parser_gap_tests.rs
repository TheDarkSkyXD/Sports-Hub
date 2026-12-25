use crate::{
    detail_html::compatible_html_players,
    listing_html::parse_html,
    registry::SourceRegistry,
    resolver::{ResolveAction, ResolveFailure, Resolver},
    types::{CandidateLocator, ListingOutcome, Observation},
};
use serde_json::{Value, json};

fn registry() -> SourceRegistry {
    SourceRegistry::parse(include_str!("../../../lib/football/source-registry.json")).unwrap()
}

fn pages() -> Value {
    serde_json::from_str(include_str!(
        "../../../tests/fixtures/watch-parser-gap-pages.json"
    ))
    .unwrap()
}

fn observation(source: &str, url: &str) -> Observation {
    serde_json::from_value(
        json!({"id":format!("{source}:fixture"),"sourceId":source,"url":url,
        "title":"Florida Panthers at Buffalo Sabres","teams":["Florida Panthers","Buffalo Sabres"],
        "league":"nhl","kickoff":1791824400000_i64,"rawTime":"2026-10-12T17:00:00Z",
        "observedAt":1791824400000_i64,"parserVersion":3}),
    )
    .unwrap()
}

#[test]
fn watch_gap_ten_published_empty_schedules_are_empty() {
    let registry = registry();
    let fixture = pages();
    let results: Vec<_> = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| {
            let source = registry.get(case["sourceId"].as_str().unwrap()).unwrap();
            let result = parse_html(
                source,
                case["body"].as_str().unwrap(),
                1791824400000,
                &registry,
            )
            .unwrap();
            (source.id.clone(), result.outcome, result.observations.len())
        })
        .collect();
    assert_eq!(
        results,
        [
            "methstreams-f1",
            "crackstreams-f1",
            "buffstreams-f1",
            "methstreams-vg-f1",
            "ihdstreams-cfb",
            "ihdstreams-wnba",
            "ihdstreams-ufc",
            "ihdstreams-boxing",
            "ihdstreams-wwe",
            "streameasthd-boxing"
        ]
        .map(|id| (id.to_string(), ListingOutcome::Empty, 0))
    );
}

#[test]
fn watch_gap_missing_or_conflicting_empty_evidence_is_not_empty() {
    let registry = registry();
    let fixture = pages();
    for id in ["methstreams-f1", "ihdstreams-cfb", "streameasthd-boxing"] {
        let source = registry.get(id).unwrap();
        let result = parse_html(
            source,
            "<h1>Site maintenance</h1>",
            1791824400000,
            &registry,
        )
        .unwrap();
        assert_eq!(result.outcome, ListingOutcome::ParserChanged, "{id}");
    }
    let source = registry.get("ihdstreams-cfb").unwrap();
    let case = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["sourceId"] == source.id)
        .unwrap();
    for body in [
        case["body"]
            .as_str()
            .unwrap()
            .replace("0 EVENTS", "1 EVENTS"),
        case["body"]
            .as_str()
            .unwrap()
            .replace("CFB STREAMS", "NBA STREAMS"),
    ] {
        assert_eq!(
            parse_html(source, &body, 1791824400000, &registry)
                .unwrap()
                .outcome,
            ListingOutcome::ParserChanged
        );
    }
}

#[test]
fn watch_gap_dudestream_published_empty_archive_is_not_parser_failure() {
    let registry = registry();
    let source = registry.get("dudestream-wwe").unwrap();
    let body = include_str!("../../../tests/fixtures/watch-dudestream-empty-category.html");
    let result = parse_html(source, body, 1791824400000, &registry).unwrap();
    assert_eq!(result.outcome, ListingOutcome::Empty);
    assert_eq!(result.observations.len(), 0);
    for changed in [
        body.replace("category-wwe", "category-mma"),
        body.replace("Category: <span>WWE</span>", "Category: <span>MMA</span>"),
        body.replace("mg-posts-sec-inner", "unknown-post-area"),
    ] {
        assert_eq!(
            parse_html(source, &changed, 1791824400000, &registry)
                .unwrap()
                .outcome,
            ListingOutcome::ParserChanged
        );
    }
}

#[test]
fn watch_gap_ihd_inline_player_is_extracted_once_without_executing_script() {
    let registry = registry();
    let row = observation(
        "ihdstreams-nhl",
        "https://ihdstreams.top/watch/florida-panthers-at-buffalo-sabres",
    );
    let fixture = pages();
    let body = fixture["ihdPlayer"].as_str().unwrap();
    let players = compatible_html_players("nhl-401892485", &row, body, &registry).unwrap();
    assert_eq!(players.len(), 1);
    assert!(
        matches!(&players[0].locator,CandidateLocator::EventPage{server_url,..}
        if server_url=="https://ihdstreams.top/embed/nhl/ch1.php")
    );
    assert_eq!(
        compatible_html_players(
            "nhl-401892485",
            &row,
            &body.replace(
                "L2VtYmVkL25obC9jaDEucGhw",
                "aHR0cHM6Ly9leGFtcGxlLmNvbS9wbGF5"
            ),
            &registry
        )
        .unwrap()
        .len(),
        0
    );
}

fn lsp_fixture() -> (Observation, Value, Vec<Value>) {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/watch-livesportpro-reference.json"
    ))
    .unwrap();
    let event = fixture["event"].clone();
    let mut row = observation(
        "livesportpro",
        "https://api.kultsport.com/api/matches/all#buffalo-sabres-vs-florida-panthers-2591571",
    );
    row.title = event["title"].as_str().unwrap().to_string();
    row.kickoff = event["date"].as_i64();
    row.teams = Some([
        event["teams"]["home"]["name"].as_str().unwrap().to_string(),
        event["teams"]["away"]["name"].as_str().unwrap().to_string(),
    ]);
    (row, event, fixture["streams"].as_array().unwrap().clone())
}

#[test]
fn watch_gap_lsp_streamcenter_contract_and_siblings_are_resolved() {
    let (row, event, streams) = lsp_fixture();
    let (mut resolver, action) = Resolver::begin("nhl-401892485", &row, &event.to_string());
    assert!(matches!(
        action,
        ResolveAction::ReadBatch {
            abort_siblings_on_failure: false,
            ..
        }
    ));
    let ResolveAction::Done { players } =
        resolver.advance(streams.iter().map(|body| Ok(body.to_string())).collect())
    else {
        panic!("valid independent sources must resolve")
    };
    assert_eq!(players.len(), 6);
    assert_eq!(
        players
            .iter()
            .filter(|player| matches!(player.locator, CandidateLocator::CatalogStream { .. }))
            .count(),
        5
    );
    assert!(players.iter().any(|player|matches!(&player.locator,CandidateLocator::Streamcenter{event_id,link_id,league:Some(crate::types::League::Nhl)}
        if event_id=="401892485"&&link_id=="4f6fb9e5-00d4-40e9-b173-3994e3b88739")));
}

#[test]
fn watch_gap_lsp_failed_reference_keeps_verified_siblings() {
    let (row, event, streams) = lsp_fixture();
    let (mut resolver, _) = Resolver::begin("nhl-401892485", &row, &event.to_string());
    let mut responses: Vec<_> = streams.iter().map(|body| Ok(body.to_string())).collect();
    responses[1] = Err(ResolveFailure {
        name: "Error".into(),
        message: "http-503".into(),
        read_error_id: Some(2),
    });
    let ResolveAction::Done { players } = resolver.advance(responses) else {
        panic!("one failed reference cannot discard compatible siblings")
    };
    assert_eq!(players.len(), 5);
    let (mut resolver, _) = Resolver::begin("nhl-401892485", &row, &event.to_string());
    let mut invalid = streams;
    invalid[1][0]["id"] = "not-a-uuid".into();
    let ResolveAction::Done { players } =
        resolver.advance(invalid.iter().map(|body| Ok(body.to_string())).collect())
    else {
        panic!("invalid source must be isolated")
    };
    assert_eq!(players.len(), 5);
}

#[test]
fn watch_gap_lsp_wrong_event_is_rejected_and_all_failed_stays_failed() {
    let (row, mut event, streams) = lsp_fixture();
    event["sources"] = json!([event["sources"][1].clone()]);
    let (mut resolver, _) = Resolver::begin("nhl-401892486", &row, &event.to_string());
    match resolver.advance(vec![Ok(streams[1].to_string())]) {
        ResolveAction::Failed { .. } => {}
        ResolveAction::Done { players } => assert!(players.is_empty()),
        _ => panic!("wrong event must not resolve a Streamcenter candidate"),
    }
    let (mut resolver, _) = Resolver::begin("nhl-401892485", &row, &event.to_string());
    assert!(
        matches!(resolver.advance(vec![Err(ResolveFailure{name:"Error".into(),message:"http-503".into(),read_error_id:Some(1)})]),ResolveAction::Failed{error}if error.message=="http-503")
    );
}

const ST_EMPTY_BOARD: &str = r#"<main class="wrap"><h1 class="ttl teal">MLB Streams and Schedule</h1>
<div class="board-bar"><span class="board-day">Upcoming</span><span class="board-n">0 games listed</span></div>
<div class="board" id="board">
<div class="empty"><strong>No upcoming MLB events right now.</strong> A fixture appears here once a broadcast for it is confirmed. The other 10 sports are in the bar above.</div>
<div class="search-empty" id="searchEmpty">No games match that search.</div>
</div></main>"#;

#[test]
fn watch_gap_st_empty_board_is_empty() {
    let registry = registry();
    for id in [
        "methstreams-mlb",
        "crackstreams-mlb",
        "methstreams-fight",
        "crackstreams-fight",
    ] {
        let source = registry.get(id).unwrap();
        let parse = |body: &str| {
            parse_html(source, body, 1794744000000, &registry)
                .unwrap()
                .outcome
        };
        assert_eq!(parse(ST_EMPTY_BOARD), ListingOutcome::Empty, "{id}");
        for changed in [
            ST_EMPTY_BOARD.replace("0 games listed", "3 games listed"),
            ST_EMPTY_BOARD.replace(r#"class="empty""#, r#"class="notice""#),
        ] {
            assert_eq!(parse(&changed), ListingOutcome::ParserChanged, "{id}");
        }
    }
}

#[test]
fn watch_gap_st_hockey_reads_category_sections() {
    let registry = registry();
    let body = r#"<section class="lg" id="g-247"><div class="lg-rows"><a class="ev ev-plain" href="/event/nhl-network-m" title="NHL Network Live Channel"><span class="ev-t">NHL Network Live Channel</span><span class="ev-mid"><span class="ev-chip">24/7</span></span></a></div></section>
<section class="lg" id="g-cat-nhl-20261115"><div class="lg-rows"><a class="ev ev-plain" href="/event/m-edmonton-oilers-vs-philadelphia-flyers-1116" title="Edmonton Oilers vs Philadelphia Flyers" data-start="1794789000"><span class="ev-ic"><img src="/logos/nhl.svg" alt="NHL"></span><span class="ev-t">Edmonton Oilers vs Philadelphia Flyers</span><span class="ev-mid"><time class="ko" datetime="2026-11-16T00:30:00Z" data-utc="2026-11-16T00:30:00Z">00:30 UTC</time></span><span class="ev-w"><span>Watch</span><i>&rarr;</i></span></a></div></section>"#;
    for id in ["methstreams-nhl", "crackstreams-nhl"] {
        let result = parse_html(registry.get(id).unwrap(), body, 1794744000000, &registry).unwrap();
        assert_eq!(result.outcome, ListingOutcome::Parsed, "{id}");
        assert_eq!(result.observations.len(), 1, "{id}");
        let row = &result.observations[0];
        assert_eq!(row.league, Some(crate::types::League::Nhl));
        assert_eq!(
            row.teams,
            Some(["Edmonton Oilers".into(), "Philadelphia Flyers".into()])
        );
        assert_eq!(row.kickoff, Some(1794789000000));
    }
}

#[test]
fn watch_gap_buffstreams_reskinned_motorsports_page_is_read() {
    let registry = registry();
    let source = registry.get("buffstreams-f1").unwrap();
    let channel = r#"<section class="cg" id="g-247"><div class="cg-rows"><a class="gm gm-plain" href="/event/rally-tv-m" title="Rally TV Live Channel"><span class="gm-t">Rally TV Live Channel</span><span class="gm-mid"><span class="gm-chip">24/7</span></span></a></div></section>"#;
    let empty =
        format!(r#"<h1 class="tab-h1">F1 Streams: Yesterday, Today and Tomorrow</h1>{channel}"#);
    let parse = |body: &str| parse_html(source, body, 1794744000000, &registry).unwrap();
    assert_eq!(parse(&empty).outcome, ListingOutcome::Empty);
    assert_eq!(
        parse(&empty.replace("gm-chip", "gm-tag")).outcome,
        ListingOutcome::ParserChanged
    );
    let race = format!(
        r#"{empty}<section class="cg" id="g-cat-f1-20261121"><a class="gm gm-plain" href="/event/las-vegas-grand-prix" title="Las Vegas Grand Prix" data-start="1795748400"><span class="gm-t">Las Vegas Grand Prix</span></a></section>"#
    );
    let result = parse(&race);
    assert_eq!(result.outcome, ListingOutcome::Parsed);
    assert_eq!(
        result.observations[0].league,
        Some(crate::types::League::F1)
    );
}
