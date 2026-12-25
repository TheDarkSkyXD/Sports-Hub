import { cp, mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { activeCollectorAddon } from './build-rust-collector.mjs';
import { preparePlaybackWorker } from './prepare-playback-worker.mjs';

const distDir = process.argv[2] ?? '.next';
if (distDir !== '.next' && !/^\.desktop-runtime\/local-builds\/[a-f0-9-]+$/.test(distDir))
  throw new Error('Invalid desktop build directory');
const standalone = path.resolve(distDir, 'standalone');
if (await realpath(path.join(standalone, 'node_modules')).catch(() => null) === await realpath('node_modules'))
  throw new Error('This checkout links node_modules outside the standalone build. Install dependencies inside the checkout before building the local desktop server.');
const server = path.join(standalone, 'server.js');
const staticFiles = path.resolve(distDir, 'static');

await stat(server);
const addon = await activeCollectorAddon(path.resolve('.'));
const realStandalone = await realpath(standalone);
for (const relative of [path.join('.desktop-runtime', 'rust-collector-addon'), path.join('native', 'collector')]) {
  const directory = await realpath(path.join(standalone, relative)).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!directory) continue;
  if (path.relative(realStandalone, directory) !== relative)
    throw new Error('Collector staging directory leaves its standalone output');
  await rm(directory, { recursive: true, force: true });
}
const collectorDirectory = path.join(standalone, 'native', 'collector');
await mkdir(collectorDirectory, { recursive: true });
await cp(addon.binary, path.join(collectorDirectory, addon.filename));
await cp(addon.manifestFile, path.join(collectorDirectory, 'active.json'));
await cp(addon.registry, path.join(collectorDirectory, 'source-registry.json'));
await cp(path.resolve('native/collector/bridge.cjs'), path.join(collectorDirectory, 'bridge.cjs'));
const decoder = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
for (const suffix of ['', '.LICENSE', '.README']) {
  const relative = path.join('node_modules', 'ffmpeg-static', decoder + suffix);
  await cp(path.resolve(relative), path.join(standalone, relative));
}
const bootstrap = `process.env.SUNDAY_ROOM_COLLECTOR_DIR ||= require('node:path').join(__dirname, 'native', 'collector');\n`;
const launcher = `import './server.cjs';\n`;
const originalServer = await readFile(server, 'utf8');
if (distDir === '.next') {
  const moduleBootstrap = `import { dirname as collectorDirname, join as collectorJoin } from 'node:path';\nimport { fileURLToPath as collectorFileURLToPath } from 'node:url';\nprocess.env.SUNDAY_ROOM_COLLECTOR_DIR ||= collectorJoin(collectorDirname(collectorFileURLToPath(import.meta.url)), 'native', 'collector');\n`;
  const serverBody = originalServer.startsWith(bootstrap) ? originalServer.slice(bootstrap.length) : originalServer;
  if (!serverBody.startsWith(moduleBootstrap)) await writeFile(server, moduleBootstrap + serverBody);
} else {
  const commonJsServer = path.join(standalone, 'server.cjs');
  const serverBody = originalServer === launcher ? await readFile(commonJsServer, 'utf8') : originalServer;
  if (!serverBody.startsWith(bootstrap) || originalServer !== launcher)
    await writeFile(commonJsServer, serverBody.startsWith(bootstrap) ? serverBody : bootstrap + serverBody);
  if (originalServer !== launcher) await writeFile(server, launcher);
  await cp(path.resolve('package.json'), path.join(standalone, 'package.json'));
}
await stat(staticFiles);
await mkdir(path.join(standalone, distDir), { recursive: true });
await cp(staticFiles, path.join(standalone, distDir, 'static'), { recursive: true, force: true });
await preparePlaybackWorker();
await cp(path.resolve('public'), path.join(standalone, 'public'), { recursive: true, force: true });

const lock = JSON.parse(await readFile('package-lock.json', 'utf8'));
const packages = lock.packages;
const pending = ['node_modules/cheerio', 'node_modules/zod', 'node_modules/sharp'];
const copied = new Set();
function resolveDependency(parent, name) {
  for (let current = parent; ; current = current.slice(0, current.lastIndexOf('/node_modules/'))) {
    const nested = `${current}/node_modules/${name}`;
    if (packages[nested]) return nested;
    if (!current.includes('/node_modules/')) break;
  }
  const root = `node_modules/${name}`;
  if (packages[root]) return root;
  throw new Error(`Missing packaged worker dependency: ${name}`);
}
while (pending.length) {
  const entry = pending.pop();
  if (copied.has(entry)) continue;
  if (!entry.startsWith('node_modules/') || entry.includes('..') || !packages[entry]) throw new Error(`Invalid worker dependency: ${entry}`);
  copied.add(entry);
  const source = path.resolve(entry);
  await stat(source);
  const destination = path.join(standalone, ...entry.split('/'));
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true, force: true });
  const dependencies = { ...packages[entry].dependencies, ...packages[entry].optionalDependencies };
  for (const name of Object.keys(dependencies)) {
    const dependency = resolveDependency(entry, name);
    if (Object.hasOwn(packages[entry].optionalDependencies ?? {}, name)) {
      const installed = await stat(path.resolve(dependency)).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!installed) continue;
    }
    pending.push(dependency);
  }
}
if (distDir !== '.next') {
  const aliases = path.join(standalone, distDir, 'node_modules');
  const sourceModules = await realpath('node_modules');
  const served = await realpath(standalone);
  const bundledModules=await realpath(path.join(standalone,'node_modules'));
  async function materialize(directory) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      const alias = path.join(directory, entry.name);
      if (entry.isDirectory() && entry.name.startsWith('@')) {
        await materialize(alias);
        continue;
      }
      if (!entry.isSymbolicLink()) continue;
      const target=await realpath(alias);
      let relative=path.relative(sourceModules,target);
      if(relative.startsWith('..')||path.isAbsolute(relative))relative=path.relative(bundledModules,target);
      const parts = relative.split(path.sep);
      if (relative.startsWith('..') || path.isAbsolute(relative) ||
          !(parts.length === 1 || (parts.length === 2 && parts[0].startsWith('@'))) ||
          !copied.has(`node_modules/${parts.join('/')}`))
        throw new Error(`Unowned standalone package alias: ${alias}`);
      const owned = path.join(standalone, 'node_modules', ...parts);
      const ownedRelative = path.relative(served, await realpath(owned));
      if (ownedRelative.startsWith('..') || path.isAbsolute(ownedRelative) || !(await stat(owned)).isDirectory())
        throw new Error(`Standalone package alias lacks an owned copy: ${alias}`);
      await unlink(alias);
      await cp(owned, alias, { recursive: true });
    }
  }
  await materialize(aliases);
}
await stat(path.join(standalone, 'lib/football/runtime/worker.ts'));
await stat(path.join(standalone, 'lib/football/runtime/native-schedule.ts'));
await stat(path.join(standalone, 'lib/football/runtime/composition.ts'));
await stat(path.join(standalone, 'lib/football/source-registry.json'));
await stat(path.join(standalone, 'native/collector/bridge.cjs'));
await stat(path.join(standalone, 'native/collector/active.json'));
await stat(path.join(standalone, 'native/collector', addon.filename));
for (const name of ['catalog-stream', 'catalog-stream-policy'])
  await stat(path.join(standalone, `lib/playback/providers/${name}.ts`));
await stat(path.join(standalone, 'lib/playback/probe.ts'));
await stat(path.join(standalone, 'lib/playback/verification-policy.json'));
await stat(path.join(standalone, 'lib/sunday.ts'));
await stat(path.join(standalone, 'lib/game-timing.ts'));
console.log(`Prepared standalone worker and ${copied.size} runtime package trees.`);
