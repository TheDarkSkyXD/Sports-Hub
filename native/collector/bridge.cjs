const { createHash } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');

const MANIFEST = 'active.json';

function hashFile(file) {
  const hash = createHash('sha256');
  const bytes = readFileSync(/* turbopackIgnore: true */ file);
  hash.update(bytes);
  return hash.digest('hex');
}

function candidateDirectories() {
  const candidates = [];
  if (process.env.SUNDAY_ROOM_COLLECTOR_DIR) candidates.push(process.env.SUNDAY_ROOM_COLLECTOR_DIR);
  candidates.push(__dirname);
  if (process.resourcesPath) candidates.push(path.join(/* turbopackIgnore: true */ process.resourcesPath, 'native', 'collector'));
  candidates.push(path.resolve(__dirname, '..', '..', '.desktop-runtime', 'rust-collector-addon'));
  return [...new Set(candidates.map(value => path.resolve(value)))];
}

function activeDirectory() {
  const explicit = process.env.SUNDAY_ROOM_COLLECTOR_DIR;
  if (explicit) {
    if (!path.isAbsolute(explicit)) throw new Error('SUNDAY_ROOM_COLLECTOR_DIR must be absolute');
    const directory = explicit;
    if (!existsSync(/* turbopackIgnore: true */ path.join(directory, MANIFEST)))
      throw new Error(`Rust collector manifest missing: ${path.join(directory, MANIFEST)}`);
    return directory;
  }
  const directory = candidateDirectories().find(value => existsSync(/* turbopackIgnore: true */ path.join(value, MANIFEST)));
  if (!directory) throw new Error(`Rust collector addon missing; searched ${candidateDirectories().join(', ')}`);
  return directory;
}

function loadAddon() {
  const directory = activeDirectory();
  const manifestFile = path.join(directory, MANIFEST);
  let manifest;
  try { manifest = JSON.parse(readFileSync(/* turbopackIgnore: true */ manifestFile, 'utf8')); }
  catch (error) { throw new Error(`Rust collector manifest unreadable: ${manifestFile}`, { cause: error }); }
  if (manifest?.version !== 1 || !/^[a-f0-9]{64}$/.test(manifest.binarySha256) ||
      !/^[a-f0-9]{64}$/.test(manifest.registrySha256) ||
      manifest.filename !== `collector-${manifest.binarySha256}.node`)
    throw new Error(`Rust collector manifest invalid: ${manifestFile}`);
  const binary = path.join(directory, manifest.filename);
  const registry = path.join(directory, 'source-registry.json');
  for (const [file, expected] of [[binary, manifest.binarySha256], [registry, manifest.registrySha256]]) {
    if (!existsSync(/* turbopackIgnore: true */ file) || hashFile(file) !== expected)
      throw new Error(`Rust collector artifact missing or stale: ${file}`);
  }
  let addon;
  try { addon = require(/* turbopackIgnore: true */ binary); }
  catch (error) { throw new Error(`Rust collector addon failed to load: ${binary}`, { cause: error }); }
  if (typeof addon.Collector !== 'function') throw new Error(`Rust collector export missing: ${binary}`);
  return { addon, directory, registryJson: readFileSync(/* turbopackIgnore: true */ registry, 'utf8') };
}

let loaded;
function createNativeCollector(fixtureMode = false) {
  loaded ||= loadAddon();
  return new loaded.addon.Collector(loaded.registryJson, fixtureMode);
}

function createNativeStore(databasePath, ownerToken, reclaimToken) {
  loaded ||= loadAddon();
  if (typeof loaded.addon.NativeStore !== 'function') throw new Error('Rust pipeline store is missing; rebuild the native addon.');
  return new loaded.addon.NativeStore(databasePath, ownerToken, reclaimToken);
}

function createNativePipeline(databasePath, configJson) {
  loaded ||= loadAddon();
  if (typeof loaded.addon.NativePipeline !== 'function') throw new Error('Rust pipeline owner is missing; rebuild the native addon.');
  return new loaded.addon.NativePipeline(databasePath, configJson);
}

function pipelineDomain(operation, inputJson) {
  loaded ||= loadAddon();
  if (typeof loaded.addon.pipelineDomain !== 'function') throw new Error('Rust pipeline domain is missing; rebuild the native addon.');
  return loaded.addon.pipelineDomain(operation, inputJson);
}

function pipelineView(operation, inputJson) {
  loaded ||= loadAddon();
  if (typeof loaded.addon.pipelineView !== 'function') throw new Error('Rust pipeline views are missing; rebuild the native addon.');
  return loaded.addon.pipelineView(operation, inputJson);
}

function createNativeMatcher(kind, gamesJson, mode = 'current') {
  loaded ||= loadAddon();
  if (typeof loaded.addon.createNativeMatcher !== 'function') throw new Error('Rust pipeline matcher is missing; rebuild the native addon.');
  return loaded.addon.createNativeMatcher(kind, gamesJson, mode);
}

function createNativeSchedule(fixtureMode = false) {
  loaded ||= loadAddon();
  if (typeof loaded.addon.NativeSchedule !== 'function') throw new Error('Rust pipeline schedule is missing; rebuild the native addon.');
  return new loaded.addon.NativeSchedule(loaded.registryJson, fixtureMode);
}

function createPlaybackCatalog(url, body) {
  loaded ||= loadAddon();
  return new loaded.addon.NativePlaybackCatalog(url, body);
}

function playbackUrl(locatorJson, stage, body) {
  loaded ||= loadAddon();
  return loaded.addon.playbackUrl(locatorJson, stage, body);
}

function publishedFrame(provider, html) {
  loaded ||= loadAddon();
  return loaded.addon.publishedFrame(provider, html) ?? null;
}

function publishedManifest(html) {
  loaded ||= loadAddon();
  return loaded.addon.publishedManifest(html) ?? null;
}

function nativePlayback() {
  loaded ||= loadAddon();
  return loaded.addon;
}

function createDashScope(body, base) {
  loaded ||= loadAddon();
  return new loaded.addon.NativeDashScope(body, base);
}

function decodePixelTs(bytes) {
  loaded ||= loadAddon();
  return loaded.addon.decodePixelTs(bytes);
}

async function screenVideo(bytes, complete, signal, hasPlayer = false, otherVariants = false) {
  signal.throwIfAborted();
  loaded ||= loadAddon();
  const executable = path.resolve(/* turbopackIgnore: true */ loaded.directory, '..', '..', 'node_modules',
    'ffmpeg-static', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const task = new loaded.addon.NativeVideoScreen();
  const cancel = () => task.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await task.inspect(executable, bytes, complete, hasPlayer, otherVariants);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

function inspectHls(bytes) {
  loaded ||= loadAddon();
  return loaded.addon.inspectHls(bytes);
}

function mediaSignature(bytes, length, audio) {
  loaded ||= loadAddon();
  return loaded.addon.mediaSignature(bytes, length, audio);
}

function hlsLayout(body) {
  loaded ||= loadAddon();
  return loaded.addon.hlsLayout(body) ?? null;
}

function validByteRange(value) {
  loaded ||= loadAddon();
  return loaded.addon.validByteRange(value);
}

module.exports = { createNativeCollector, createNativeStore, createNativePipeline, createNativeMatcher, createNativeSchedule,
  screenVideo, inspectHls, mediaSignature, hlsLayout, validByteRange, createDashScope, decodePixelTs, nativePlayback,
  createPlaybackCatalog, playbackUrl, publishedFrame, publishedManifest, pipelineDomain, pipelineView };
