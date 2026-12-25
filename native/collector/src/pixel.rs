use flate2::bufread::MultiGzDecoder;
use napi::{
    Env, Error, Result, Task,
    bindgen_prelude::{AsyncTask, Buffer, BufferSlice},
};
use napi_derive::napi;
use png::{BitDepth, ColorType, DecodeOptions, Decoder, Limits};
use std::io::{Cursor, Read};

const INPUT_LIMIT: usize = 16 * 1024 * 1024;
const DESKTOP_OUTPUT_LIMIT: usize = 32 * 1024 * 1024;
const PACKET_BYTES: usize = 188;
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const PIXELS: &[u8] = b"TIKTIKPX";
const RAW: &[u8] = b"TIKTIKRAW";
const GZIP: &[u8] = b"TIKTIKTSGZ";
const MAGIC: &[u8] = &[0x1f, 0x8b];

fn invalid() -> Error {
    Error::from_reason("Invalid wrapped media")
}

fn webp(bytes: &[u8]) -> bool {
    bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP")
}

#[napi]
pub fn is_wrapped_media_prefix(bytes: BufferSlice<'_>) -> bool {
    [PNG, PIXELS, RAW, GZIP, MAGIC]
        .iter()
        .any(|tag| bytes.starts_with(tag))
        || webp(&bytes)
}

fn transport_stream(data: &[u8], limit: usize) -> Result<()> {
    if data.len() > limit
        || data.len() < 3 * PACKET_BYTES
        || !data.len().is_multiple_of(PACKET_BYTES)
        || !data
            .iter()
            .step_by(PACKET_BYTES)
            .all(|value| *value == 0x47)
    {
        return Err(invalid());
    }
    Ok(())
}

fn inflate(bytes: &[u8], limit: usize) -> Result<Vec<u8>> {
    let mut media = Vec::new();
    MultiGzDecoder::new(bytes)
        .take(limit as u64 + 1)
        .read_to_end(&mut media)
        .map_err(|_| invalid())?;
    transport_stream(&media, limit)?;
    Ok(media)
}

// Only an identified envelope can carry metadata before the media.
fn payload(mut data: &[u8], envelope: bool) -> Result<Vec<u8>> {
    if envelope {
        let find = |tag: &[u8]| data.windows(tag.len()).position(|window| window == tag);
        if let Some(offset) = find(RAW).or_else(|| find(GZIP)) {
            data = &data[offset..];
        } else if !data.starts_with(MAGIC) {
            let mut start = data.len();
            while start >= PACKET_BYTES && data[start - PACKET_BYTES] == 0x47 {
                start -= PACKET_BYTES;
            }
            data = &data[start..];
        }
    }
    if let Some(raw) = data.strip_prefix(RAW) {
        data = raw;
    } else if let Some(gzip) = data.strip_prefix(GZIP) {
        return inflate(gzip, DESKTOP_OUTPUT_LIMIT);
    } else if data.starts_with(MAGIC) {
        return inflate(data, DESKTOP_OUTPUT_LIMIT);
    }
    transport_stream(data, DESKTOP_OUTPUT_LIMIT)?;
    Ok(data.to_vec())
}

fn decode_webp(bytes: &[u8]) -> Result<Vec<u8>> {
    let length = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    if length + 8 != bytes.len() {
        return Err(invalid());
    }
    let mut rest = &bytes[12..];
    let mut exif = None;
    for _ in 0..8192 {
        let header = rest.get(..8).ok_or_else(invalid)?;
        let size = u32::from_le_bytes(header[4..8].try_into().unwrap()) as usize;
        if &header[..4] == b"EXIF" && exif.is_none() {
            exif = rest.get(8..8 + size);
        }
        rest = rest.get(8 + size + (size & 1)..).ok_or_else(invalid)?;
        if rest.is_empty() {
            return payload(exif.ok_or_else(invalid)?, true);
        }
    }
    Err(invalid())
}

// The PNG decoder checks CRCs. Limit chunk counts and reject animated or split frames.
fn image_end(bytes: &[u8]) -> Result<usize> {
    let mut rest = bytes.strip_prefix(PNG).ok_or_else(invalid)?;
    let mut data = false;
    let mut ended = false;
    for _ in 0..8192 {
        let header = rest.get(..8).ok_or_else(invalid)?;
        let length = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
        rest = rest.get(12 + length..).ok_or_else(invalid)?;
        match &header[4..] {
            b"IDAT" if !ended => data = true,
            b"IEND" if data && length == 0 => return Ok(bytes.len() - rest.len()),
            b"IHDR" if !data => {}
            b"acTL" | b"fcTL" | b"fdAT" => return Err(invalid()),
            _ if header[4].is_ascii_uppercase() => return Err(invalid()),
            _ => ended |= data,
        }
    }
    Err(invalid())
}

fn decode_png(bytes: &[u8], observed: bool) -> Result<Vec<u8>> {
    let end = image_end(bytes)?;
    if !observed && end != bytes.len() {
        return Err(invalid());
    }
    let mut options = DecodeOptions::default();
    options.set_ignore_checksums(false);
    options.set_skip_ancillary_crc_failures(false);
    options.set_ignore_text_chunk(true);
    options.set_ignore_iccp_chunk(true);
    let mut decoder = Decoder::new_with_options(Cursor::new(&bytes[..end]), options);
    decoder.set_limits(Limits { bytes: INPUT_LIMIT });
    let mut reader = decoder.read_info().map_err(|_| invalid())?;
    let info = reader.info();
    let alpha = observed && info.color_type == ColorType::Rgba;
    if info.width > 16384
        || info.height > 16384
        || info.width as usize * info.height as usize * 3 > INPUT_LIMIT
        || info.interlaced
        || (!alpha && info.color_type != ColorType::Rgb)
        || info.bit_depth != BitDepth::Eight
    {
        return Err(invalid());
    }
    let mut rgb = vec![0; reader.output_buffer_size().ok_or_else(invalid)?];
    reader.next_frame(&mut rgb).map_err(|_| invalid())?;
    reader.finish().map_err(|_| invalid())?;
    if end < bytes.len() {
        return payload(&bytes[end..], true);
    }
    if alpha {
        for i in 0..rgb.len() / 4 {
            rgb.copy_within(i * 4..i * 4 + 3, i * 3);
        }
        rgb.truncate(rgb.len() / 4 * 3);
    }
    if !rgb.starts_with(PIXELS) || rgb.len() < 14 {
        return Err(invalid());
    }
    let length = u32::from_be_bytes(rgb[8..12].try_into().unwrap()) as usize;
    let compressed = rgb.get(12..12 + length).ok_or_else(invalid)?;
    inflate(
        compressed,
        if observed {
            DESKTOP_OUTPUT_LIMIT
        } else {
            INPUT_LIMIT
        },
    )
}

pub struct PixelTask {
    bytes: Buffer,
    observed: bool,
}

impl Task for PixelTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Vec<u8>> {
        let bytes = &self.bytes;
        if bytes.len() > INPUT_LIMIT {
            return Err(invalid());
        }
        if !self.observed || bytes.starts_with(PNG) {
            decode_png(bytes, self.observed)
        } else if webp(bytes) {
            decode_webp(bytes)
        } else {
            payload(bytes, false)
        }
    }

    fn resolve(&mut self, _env: Env, data: Vec<u8>) -> Result<Buffer> {
        Ok(data.into())
    }
}

#[napi]
pub fn decode_pixel_ts(bytes: Buffer) -> AsyncTask<PixelTask> {
    AsyncTask::new(PixelTask {
        bytes,
        observed: false,
    })
}

#[napi]
pub fn decode_observed_media(bytes: Buffer) -> AsyncTask<PixelTask> {
    AsyncTask::new(PixelTask {
        bytes,
        observed: true,
    })
}
