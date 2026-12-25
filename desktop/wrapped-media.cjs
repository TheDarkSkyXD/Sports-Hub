const { nativePlayback } = require('../native/collector/bridge.cjs');

const MAX_INPUT_BYTES = 16 * 1024 * 1024;

function isWrappedMediaPrefix(bytes) {
  return nativePlayback().isWrappedMediaPrefix(bytes);
}

async function decodeWrappedMedia(bytes, signal) {
  signal.throwIfAborted();
  if (bytes.length > MAX_INPUT_BYTES) throw new Error('Wrapped media input exceeds limit');
  if (!isWrappedMediaPrefix(bytes)) return bytes;
  const media = await nativePlayback().decodeObservedMedia(bytes);
  signal.throwIfAborted();
  return media;
}

module.exports = { decodeWrappedMedia, isWrappedMediaPrefix, MAX_INPUT_BYTES };
