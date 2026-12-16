// Shared test harness (audit P2-23). Suites previously each re-declared
// rootDir/readSrc boilerplate; import from here instead. DOM mocks stay
// per-suite on purpose: the existing MockElement variants have divergent
// semantics (selectedIndex defaults, innerHTML parsing) and merging them
// blindly would change what those suites actually verify.
import fs from 'node:fs';
import path from 'node:path';

export const rootDir = process.cwd();

export function readSrc(...parts) {
    return fs.readFileSync(path.join(rootDir, ...parts), 'utf-8');
}

export const readIndexHtml = () => readSrc('index.html');
export const readStyleCss = () => readSrc('src', 'style.css');
