use crate::pipeline::model::{AdvancingVideo, ProofKind};
use napi_derive::napi;
use serde_json::Value;

const MAX_GAP_MS: i64 = 6_000;
const STALL_MS: i64 = 15_000;
const OBSERVATION_MS: i64 = 2_000;

#[napi(object)]
pub struct VideoSample {
    pub time: f64,
    pub frames: f64,
    pub width: f64,
    pub height: f64,
    pub playing: bool,
}

#[napi(object)]
pub struct VideoUpdate {
    pub advanced: bool,
    pub stalled: bool,
    pub proof: Option<Value>,
}

#[derive(Clone, Copy)]
struct Frame {
    at: i64,
    time: f64,
    frames: u32,
}

impl Frame {
    fn read(at: i64, sample: &VideoSample) -> Option<Self> {
        (sample.time.is_finite()
            && sample.time >= 0.0
            && sample.frames.fract() == 0.0
            && (0.0..=u32::MAX as f64).contains(&sample.frames))
        .then_some(Self {
            at,
            time: sample.time,
            frames: sample.frames as u32,
        })
    }

    fn advanced(self, previous: Self) -> bool {
        self.time > previous.time && self.frames > previous.frames
    }

    fn follows(self, previous: Self) -> bool {
        let elapsed = self.at - previous.at;
        (1..=MAX_GAP_MS).contains(&elapsed)
            && self.advanced(previous)
            && (self.time - previous.time) * 1000.0 <= elapsed as f64 * 1.5 + 500.0
    }
}

struct Viewer {
    sampled_at: i64,
    progress_at: i64,
    last: Option<Frame>,
}

#[napi]
pub struct NativeVideoProgress {
    started_at: i64,
    startup_ms: Option<u32>,
    first: Option<Frame>,
    previous: Option<Frame>,
    next_proof: i64,
    confirm_recovery: bool,
    viewer: Option<Viewer>,
}

#[napi]
impl NativeVideoProgress {
    #[napi(constructor)]
    pub fn new(started_at: i64, confirm_recovery: bool) -> Self {
        Self {
            started_at,
            confirm_recovery,
            startup_ms: None,
            first: None,
            previous: None,
            next_proof: started_at,
            viewer: None,
        }
    }

    #[napi]
    pub fn sample(
        &mut self,
        now: i64,
        changed: bool,
        watching: bool,
        video: Option<VideoSample>,
    ) -> VideoUpdate {
        let measured = video.as_ref().and_then(|v| Frame::read(now, v));
        let playing = measured.filter(|f| {
            f.frames > 0
                && video.as_ref().is_some_and(|v| {
                    v.playing
                        && v.width > 0.0
                        && v.height > 0.0
                        && v.width.is_finite()
                        && v.height.is_finite()
                })
        });
        let advanced = !changed
            && playing
                .zip(self.previous)
                .is_some_and(|(next, last)| next.follows(last));
        // Missing samples and frame changes break the chain, even if the next timestamp looks plausible.
        if !advanced {
            self.first = playing;
        }
        self.previous = playing;
        let proof = playing.and_then(|frame| self.prove(frame));
        let stalled = self.stalled(now, watching, measured);
        VideoUpdate {
            advanced,
            stalled,
            proof: proof.map(|p| serde_json::to_value(p).expect("video proof")),
        }
    }
}

impl NativeVideoProgress {
    fn prove(&mut self, frame: Frame) -> Option<AdvancingVideo> {
        if frame.at < self.next_proof - OBSERVATION_MS {
            self.first = None;
            return None;
        }
        let first = *self.first.get_or_insert(frame);
        if frame.at < self.next_proof
            || frame.at - first.at < OBSERVATION_MS
            || frame.time - first.time < 2.0
        {
            return None;
        }
        let proof = AdvancingVideo {
            kind: ProofKind::AdvancingVideo,
            version: 1,
            startup_ms: self
                .startup_ms
                .or_else(|| u32::try_from(frame.at - self.started_at).ok())?,
            observed_ms: u32::try_from(frame.at - first.at).ok()?,
            media_advance_ms: ((frame.time - first.time) * 1000.0).round() as u32,
            presented_frames: frame.frames - first.frames + 1,
        };
        if !proof.valid() {
            return None;
        }
        let interval = if self.confirm_recovery && self.startup_ms.is_none() {
            crate::pipeline::recovery_stability_ms() + OBSERVATION_MS
        } else {
            crate::pipeline::viewer_renewal_ms()
        };
        self.startup_ms = Some(proof.startup_ms);
        self.next_proof = frame.at + interval;
        self.first = None;
        Some(proof)
    }

    fn stalled(&mut self, now: i64, watching: bool, measured: Option<Frame>) -> bool {
        if !watching || self.startup_ms.is_none() {
            self.viewer = None;
            return false;
        }
        let viewer = self.viewer.get_or_insert(Viewer {
            sampled_at: now,
            progress_at: now,
            last: measured,
        });
        if !(0..=MAX_GAP_MS).contains(&(now - viewer.sampled_at))
            || measured
                .zip(viewer.last)
                .is_some_and(|(next, last)| next.advanced(last))
        {
            viewer.progress_at = now;
        }
        viewer.sampled_at = now;
        if measured.is_some() {
            viewer.last = measured;
        }
        now - viewer.progress_at >= STALL_MS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuous_playback_renews_from_recent_frames_without_ignoring_stalls() {
        let mut progress = NativeVideoProgress::new(0, false);
        let mut proofs = Vec::new();
        let sample = |second: i64| {
            Some(VideoSample {
                time: second as f64,
                frames: (second * 30 + 1) as f64,
                width: 640.0,
                height: 360.0,
                playing: true,
            })
        };
        for second in 0..=1800 {
            let update = progress.sample(second * 1000, false, true, sample(second));
            assert!(!update.stalled);
            if let Some(proof) = update.proof {
                proofs.push((second, proof["observedMs"].as_i64().unwrap()));
            }
        }
        assert_eq!(proofs, [(2, 2000), (1792, 2000)]);
        for second in 1801..=1815 {
            let update = progress.sample(second * 1000, false, true, sample(1800));
            assert_eq!(update.stalled, second == 1815);
        }
    }
}
