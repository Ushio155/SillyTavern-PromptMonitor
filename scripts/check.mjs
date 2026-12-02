#!/usr/bin/env node
/**
 * Manifest sanity check — runs in CI and locally: `node scripts/check.mjs`.
 *
 * It answers the cheapest question first: if SillyTavern installed this repo,
 * would every file its manifest points at actually exist, and would the module
 * graph resolve? It does not need a browser or a SillyTavern host.
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

function readJson(name) {
    try {
        return JSON.parse(readFileSync(path.join(root, name), 'utf8'));
    } catch (error) {
        problems.push(`${name}: ${error.message}`);
        return null;
    }
}

const manifest = readJson('manifest.json');
const pkg = readJson('package.json');

if (manifest) {
    for (const key of ['display_name', 'js', 'css', 'version']) {
        if (typeof manifest[key] !== 'string' || !manifest[key].trim()) {
            problems.push(`manifest.json: "${key}" must be a non-empty string`);
        }
    }
    for (const key of ['js', 'css']) {
        const rel = manifest[key];
        if (typeof rel === 'string' && rel.trim() && !existsSync(path.join(root, rel))) {
            problems.push(`manifest.json: "${key}" points at missing file ${rel}`);
        }
    }
    if (manifest.version && pkg?.version && manifest.version !== pkg.version) {
        problems.push(`version mismatch: manifest ${manifest.version} vs package ${pkg.version}`);
    }
}

const css = typeof manifest?.css === 'string' ? manifest.css : '';
for (const rel of ['index.js', 'src/trace.js', 'src/render.js', css].filter(Boolean)) {
    if (rel.includes('..') || path.isAbsolute(rel)) {
        problems.push(`refusing to check path outside the repo: ${rel}`);
        continue;
    }
    if (!existsSync(path.join(root, rel))) {
        problems.push(`missing file: ${rel}`);
    }
}

if (existsSync(path.join(root, 'index.js'))) {
    // The entry module only uses static relative imports; keep them resolvable.
    const source = readFileSync(path.join(root, 'index.js'), 'utf8');
    for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const spec = match[1];
        if (!existsSync(path.resolve(root, spec))) {
            problems.push(`index.js imports missing module: ${spec}`);
        }
    }
}

if (problems.length > 0) {
    console.error('check failed:');
    for (const problem of problems) {
        console.error(` - ${problem}`);
    }
    process.exit(1);
}

console.log(`ok: ${manifest.display_name} v${manifest.version} (${manifest.js} + ${manifest.css})`);
