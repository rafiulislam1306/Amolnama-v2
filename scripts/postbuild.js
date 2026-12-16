// Postbuild: inject the built asset list + a content hash into dist/sw.js.
//
// Hard-fails (exit 1) if dist/sw.js or either placeholder is missing, so a
// broken service worker can never silently ship with stale/no precache.
// The hash is derived ONLY from asset paths and file contents (no
// Date.now()), so identical builds produce identical service workers.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const distDir = path.join(process.cwd(), 'dist');
const swPath = path.join(distDir, 'sw.js');
const assetsDir = path.join(distDir, 'assets');

function fail(message) {
  console.error(`Postbuild failed: ${message}`);
  process.exit(1);
}

// Recursively collect files under dir, as POSIX-style paths relative to
// dist/ (e.g. "/assets/index-abc123.js"), sorted for determinism.
function collectAssets(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectAssets(full));
    } else if (entry.isFile()) {
      const rel = path.relative(distDir, full).split(path.sep).join('/');
      found.push({ full, urlPath: `/${rel}` });
    }
  }
  return found;
}

if (!fs.existsSync(swPath)) {
  fail(`service worker not found at ${swPath} (did vite build copy public/sw.js?)`);
}
if (!fs.existsSync(assetsDir)) {
  fail(`assets directory not found at ${assetsDir} (did vite build run?)`);
}

// The lazy PDF vendor chunk (~1MB) must NOT be precached: it is fetched
// (and runtime-cached by the SW) only on first PDF export (audit P1-20).
const assets = collectAssets(assetsDir)
  .filter((asset) => !/pdf-vendor/.test(asset.urlPath))
  .sort((a, b) =>
  a.urlPath < b.urlPath ? -1 : a.urlPath > b.urlPath ? 1 : 0,
);
if (assets.length === 0) {
  fail(`no files found under ${assetsDir}; refusing to ship an empty precache`);
}

// Content hash over paths + contents only: reproducible across rebuilds.
const hash = crypto.createHash('sha256');
for (const asset of assets) {
  hash.update(asset.urlPath);
  hash.update('\0');
  hash.update(fs.readFileSync(asset.full));
  hash.update('\0');
}
const buildHash = hash.digest('hex').slice(0, 12);

// JSON.stringify escapes quotes/backslashes/control chars in filenames,
// so an unusual asset name can never break out of the string literal.
const injected = assets
  .map((asset) => `, withBase(${JSON.stringify(asset.urlPath)})`)
  .join('\n  ');

let swContent = fs.readFileSync(swPath, 'utf8');

if (!swContent.includes('__BUILD_HASH__')) {
  fail('placeholder __BUILD_HASH__ not found in dist/sw.js');
}
if (!swContent.includes('// __INJECTED_ASSETS__')) {
  fail('placeholder // __INJECTED_ASSETS__ not found in dist/sw.js');
}

swContent = swContent.replaceAll('__BUILD_HASH__', buildHash);
swContent = swContent.replace('// __INJECTED_ASSETS__', injected);

fs.writeFileSync(swPath, swContent, 'utf8');
console.log(
  `Postbuild: injected ${assets.length} asset(s) into sw.js, content hash ${buildHash}`,
);
