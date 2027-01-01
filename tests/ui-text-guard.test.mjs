import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// UI text standard (Eric): professional English only, short, amounts as
// ৳ prefix (e.g. ৳0, 2/6 approved). No Banglish in staff-facing text.
// This guard scans index.html + src/**/*.js (comments stripped) for
// Banglish words and for Tk/TK currency display.
//
// Allowlisted, intentionally not renamed:
// - Catalog item names like 'GP 10 Tk Card' are data keys.
// - The AgentWise parser regex (BDT|TK|TAKA) reads report files.
// - The (vai|bhai) regex strips name suffixes when matching agents.

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const BANGLISH = [
    'ajker', 'ajke', 'kalker', 'baki', 'hobe', 'koro', 'korun', 'diye',
    'theke', 'ache', 'nei', 'nai', 'jabe', 'asbe', 'taka', 'dokan',
    'hisab', 'pathao', 'dekho', 'shob', 'ekhane', 'okhane', 'kothay',
    'kivabe', 'keno', 'valo', 'bhalo', 'ekta', 'amar', 'tomar', 'apnar',
    'kobe', 'koto', 'kemon', 'dhonnobad', 'lagbe', 'dorkar', 'somoy',
    'bikal', 'sokal', 'dupur', 'shondha', 'khub', 'onek', 'ektu', 'abar',
    'ekhon', 'tokhon', 'jodi', 'kintu', 'thik', 'bhul', 'vai', 'bhai',
    'manush', 'ghor'
];

const BANGLISH_RE = new RegExp(`\\b(${BANGLISH.join('|')})\\b`, 'gi');
const TK_RE = /\bTk\b|\bTK\b/g;

function stripComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[\s;{}])\/\/.*$/gm, '$1');
}

function stripAllowlisted(source) {
    return source
        .replace(/\b\d+ Tk Card\b/g, '')
        .replaceAll('(BDT|TK|TAKA)', '')
        .replaceAll('(vai|bhai)', '');
}

export function findUiTextViolations(source) {
    const cleaned = stripAllowlisted(stripComments(source));
    const violations = [];
    cleaned.split('\n').forEach((line, index) => {
        for (const re of [BANGLISH_RE, TK_RE]) {
            re.lastIndex = 0;
            for (const match of line.matchAll(re)) {
                violations.push({ line: index + 1, word: match[0], text: line.trim().slice(0, 120) });
            }
        }
    });
    return violations;
}

function uiFiles() {
    const files = [path.join(ROOT, 'index.html')];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js')) files.push(full);
        }
    };
    walk(path.join(ROOT, 'src'));
    return files;
}

test('ui text guard: no Banglish or Tk currency in index.html + src', () => {
    const problems = [];
    for (const file of uiFiles()) {
        const rel = path.relative(ROOT, file);
        for (const v of findUiTextViolations(fs.readFileSync(file, 'utf8'))) {
            problems.push(`${rel}:${v.line} "${v.word}" — ${v.text}`);
        }
    }
    assert.deepEqual(problems, [], `Banglish/Tk found in UI text:\n${problems.join('\n')}`);
});

test('ui text guard: detector catches Banglish/Tk, allows catalog keys and parsers', () => {
    assert.equal(findUiTextViolations('<span>Ajker ERS</span>').length, 1);
    assert.equal(findUiTextViolations('<span>Total Tk</span>').length, 1);
    assert.equal(findUiTextViolations("flash('Baki taka pathao')").length, 3);
    assert.deepEqual(findUiTextViolations("'GP 10 Tk Card'"), []);
    assert.deepEqual(findUiTextViolations(String.raw`/\b(BDT|TK|TAKA)\b/gi`), []);
    assert.deepEqual(findUiTextViolations(String.raw`/\s+(vai|bhai)$/i`), []);
    assert.deepEqual(findUiTextViolations('// 51 taka in a comment\nconst x = "ERS Today";'), []);
    assert.deepEqual(findUiTextViolations('<span>ERS Today · ৳0 · 2/6 approved</span>'), []);
});
