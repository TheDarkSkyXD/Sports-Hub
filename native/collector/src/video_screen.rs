use napi::bindgen_prelude::{BufferSlice, Object};
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
};
use tokio_util::sync::CancellationToken;

const MAX_SAMPLE: usize = 2 * 1024 * 1024;
const MAX_REPORT: u64 = 32 * 1024;
static DECODERS: Semaphore = Semaphore::const_new(4);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScreenStatus {
    Motion,
    Still,
    Invalid,
    Unknown,
    Timeout,
    Busy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoScreen {
    pub status: ScreenStatus,
    pub frames: u32,
    pub span_ms: u32,
    pub bytes: u32,
    pub decode_ms: u32,
}

fn container(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(b"FLV\x01") {
        Some("flv")
    } else if data.starts_with(b"\x1a\x45\xdf\xa3") {
        Some("matroska")
    } else if matches!(data.get(4..8), Some(b"ftyp" | b"styp" | b"moov" | b"moof")) {
        Some("mov")
    } else if (0..188.min(data.len().saturating_sub(376)))
        .any(|i| data[i] == 0x47 && data[i + 188] == 0x47 && data[i + 376] == 0x47)
    {
        Some("mpegts")
    } else {
        None
    }
}

#[napi]
pub fn transport_tables_only(data: BufferSlice<'_>) -> bool {
    program_tables_only(data.as_ref())
}

fn program_tables_only(data: &[u8]) -> bool {
    if data.len() != 2 * 188 {
        return false;
    }
    let (pat, pmt) = data.split_at(188);
    // A single-program PAT followed by its PMT describes the tracks but carries no media.
    let table = |packet: &[u8], id| {
        packet[0] == 0x47
            && packet[1] & 0xe0 == 0x40
            && packet[3] & 0xf0 == 0x10
            && packet[4] == 0
            && packet[5] == id
    };
    table(pat, 0)
        && table(pmt, 2)
        && pat[1..3] == [0x40, 0]
        && pat[6..8] == [0xb0, 13]
        && pat[13..15] == pmt[8..10]
        && pat[15] & 0x1f == pmt[1] & 0x1f
        && pat[16] == pmt[2]
}

// The checksums describe small decoded luma images. Container timestamps alone also advance on a frozen player.
fn summarize(report: &[u8]) -> Option<(ScreenStatus, u32, u32)> {
    let text = std::str::from_utf8(report).ok()?;
    if !text.lines().any(|line| line == "#tb 0: 1/1000") {
        return None;
    }
    let mut first = None;
    let mut last = None;
    let mut previous = None;
    let mut changes = 0;
    let mut frames = 0;
    for line in text.lines().filter(|line| !line.starts_with('#')) {
        let mut fields = line.split(',').map(str::trim);
        let pts = fields.nth(2)?.parse::<i64>().ok()?;
        let checksum = u32::from_str_radix(fields.nth(2)?.strip_prefix("0x")?, 16).ok()?;
        if last.is_some_and(|old| pts <= old) || frames >= 128 {
            return None;
        }
        first.get_or_insert(pts);
        last = Some(pts);
        if previous.is_some_and(|old| checksum != old) {
            changes += 1;
        }
        previous = Some(checksum);
        frames += 1;
    }
    let span = u32::try_from(last?.checked_sub(first?)?).ok()?;
    let status = match (changes, frames, span) {
        (0, 12.., 1500..=3000) => ScreenStatus::Still,
        (2.., 3.., 250..=3000) => ScreenStatus::Motion,
        _ => ScreenStatus::Unknown,
    };
    Some((status, frames, span))
}

async fn decode(
    executable: &Path,
    format: &str,
    data: &[u8],
    complete: bool,
    cancel: &CancellationToken,
) -> Option<(ScreenStatus, u32, u32)> {
    let mut command = Command::new(executable);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = command
        .env_clear()
        .args([
            "-nostdin",
            "-v",
            "error",
            "-xerror",
            "-max_alloc",
            "67108864",
            "-protocol_whitelist",
            "pipe",
            "-probesize",
            "131072",
            "-analyzeduration",
            "300000",
            "-max_pixels",
            "8847360",
            "-err_detect",
            "explode",
            "-threads",
            "2",
            "-f",
            format,
            "-i",
            "pipe:0",
            "-map",
            "0:v:0",
            "-an",
            "-sn",
            "-dn",
            "-t",
            "2.1",
            "-frames:v",
            "128",
            "-filter_threads",
            "1",
            "-vf",
            "scale=32:18:flags=fast_bilinear,format=gray",
            "-fps_mode",
            "passthrough",
            "-enc_time_base",
            "1:1000",
            "-c:v",
            "rawvideo",
            "-threads",
            "1",
            "-f",
            "framecrc",
            "pipe:1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    let mut input = child.stdin.take()?;
    let mut output = child.stdout.take()?.take(MAX_REPORT);
    let mut report = Vec::with_capacity(8192);
    let write = async move {
        // FFmpeg closes stdin once it has enough frames, even if the sample is larger.
        let _ = input.write_all(data).await;
    };
    let work = async {
        let (_, read, exit) = tokio::join!(write, output.read_to_end(&mut report), child.wait());
        if read.ok()? as u64 >= MAX_REPORT || !exit.ok()?.success() && complete {
            return None;
        }
        summarize(&report)
    };
    tokio::select! {
        result = work => return result,
        _ = cancel.cancelled() => {},
        _ = tokio::time::sleep(Duration::from_millis(1200)) => {},
    }
    let _ = child.kill().await;
    Some((ScreenStatus::Timeout, 0, 0))
}

async fn screen(
    executable: &Path,
    data: &[u8],
    complete: bool,
    cancel: &CancellationToken,
) -> VideoScreen {
    let start = Instant::now();
    let mut result = VideoScreen {
        status: ScreenStatus::Unknown,
        frames: 0,
        span_ms: 0,
        bytes: data.len() as u32,
        decode_ms: 0,
    };
    if data.len() > MAX_SAMPLE || cancel.is_cancelled() {
        return result;
    }
    let Some(format) = container(data) else {
        let trimmed = data.trim_ascii_start();
        if trimmed.starts_with(b"<")
            || (complete && (program_tables_only(data) || data.iter().all(|byte| *byte == 0)))
        {
            result.status = ScreenStatus::Invalid;
        }
        return result;
    };
    let Ok(_permit) = DECODERS.try_acquire() else {
        result.status = ScreenStatus::Busy;
        return result;
    };
    if let Some((status, frames, span_ms)) =
        decode(executable, format, data, complete, cancel).await
    {
        result.status = status;
        result.frames = frames;
        result.span_ms = span_ms;
    }
    result.decode_ms = start.elapsed().as_millis().min(300_000) as u32;
    result
}

#[napi]
#[derive(Default)]
pub struct NativeVideoScreen {
    cancel: CancellationToken,
}

#[napi]
impl NativeVideoScreen {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[napi]
    pub fn cancel(&self) {
        self.cancel.cancel();
    }

    #[napi]
    pub fn inspect<'env>(
        &self,
        env: &'env napi::Env,
        executable: String,
        bytes: BufferSlice<'_>,
        complete: bool,
        has_player: bool,
        other_variants: bool,
    ) -> napi::Result<Object<'env>> {
        let path = Path::new(&executable);
        if !path.is_absolute()
            || path.file_name()
                != Some(std::ffi::OsStr::new(if cfg!(windows) {
                    "ffmpeg.exe"
                } else {
                    "ffmpeg"
                }))
        {
            return Err(napi::Error::from_reason("Invalid video decoder path"));
        }
        let runtime = crate::runtime()?;
        let (deferred, promise) = env.create_deferred::<serde_json::Value, _>()?;
        let cancel = self.cancel.clone();
        let size = bytes.len();
        let data = bytes[..size.min(MAX_SAMPLE + 1)].to_vec();
        runtime.spawn(async move {
            let result = screen(Path::new(&executable), &data, complete, &cancel).await;
            let next =
                match result.status {
                    ScreenStatus::Invalid | ScreenStatus::Still if !other_variants => {
                        if has_player { "player" } else { "defer" }
                    }
                    _ => "confirm",
                };
            deferred.resolve(move |_| {
                let mut value = serde_json::json!(result);
                value["next"] = next.into();
                Ok(value)
            });
        });
        Ok(promise)
    }
}
