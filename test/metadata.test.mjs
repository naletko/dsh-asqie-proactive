import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const json = (name) => JSON.parse(read(name));

test('manifest: name, exports, files and DSH wiring agree', () => {
	const pkg = json('package.json');
	assert.equal(pkg.name, 'dsh-asqie-proactive');
	assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
	assert.equal(pkg.type, 'module');
	assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
	assert.equal(pkg.dsh.client.platform, 'web');
	for (const [key, value] of Object.entries(pkg.exports)) {
		if (key.includes('*')) continue;
		assert.ok(fs.existsSync(path.join(root, value)), `${key} → ${value} should exist`);
	}
	assert.ok(read('client.js').includes("id: 'dsh-asqie-proactive'"), 'client factory id must equal package name');
	assert.ok(read('cordis.patch.yml').includes("name: 'dsh-asqie-proactive'"));
	assert.ok(read('cordis.patch.yml').includes('id: asqie-proactive'));
	assert.ok(read('client.js').includes('dsh-asqie-proactive#asqie-proactive'), 'row config key must match patch row id');
});

test('icons and locale metadata are valid', () => {
	const pkg = json('package.json');
	const icon = read('icon.svg');
	assert.ok(Buffer.byteLength(icon) <= 256 * 1024);
	assert.equal((icon.match(/<svg\b/g) ?? []).length, 1);
	assert.equal((icon.match(/<\/svg>/g) ?? []).length, 1);
	assert.equal(icon.includes('<script'), false);
	assert.equal(icon.includes('foreignObject'), false);
	assert.ok(pkg.files.includes('icon.svg'));
	for (const lang of ['en', 'ru']) {
		const loc = json(`locale/${lang}.json`);
		assert.equal(typeof loc.meta.title, 'string');
		assert.ok(loc.meta.title.length > 0);
		assert.ok(loc.meta.description.length > 20);
	}
});

test('license is present and no secret-looking literal is in the source', () => {
	assert.match(read('LICENSE'), /MIT License/);
	const files = ['index.js', 'client.js', ...fs.readdirSync(path.join(root, 'lib')).filter((name) => name.endsWith('.js')).map((name) => `lib/${name}`)];
	for (const file of files) {
		const text = read(file);
		assert.equal(/asq_test_|device_token\s*[:=]\s*['"][A-Za-z0-9_-]{20,}/.test(text), false, `${file} must not contain a real-looking token literal`);
	}
});

test('contract copy is byte-identical to the authoritative answer supplied by the customer', () => {
	const source = 'H:/Telegram Downloads/PROACTIVE-AGENT-PLUGIN-CONTRACT.md';
	if (!fs.existsSync(source)) return; // other machines/CI may not have the downloads folder
	assert.equal(read('docs/PROACTIVE-AGENT-PLUGIN-CONTRACT.md'), fs.readFileSync(source, 'utf8'));
});
