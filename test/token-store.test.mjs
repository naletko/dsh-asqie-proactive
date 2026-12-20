import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TokenStore, plainFileCodec, detectSafeStorageCodecSync, createMacKeychainCodec } from '../lib/token-store.js';

test('plain TokenStore: write/read/clear an owner-only file', (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-token-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const store = new TokenStore({ dir, codec: plainFileCodec() });
	assert.equal(store.read(), null);
	store.write('token-value-123');
	assert.equal(store.read(), 'token-value-123');
	assert.equal(store.describe().configured, true);
	assert.equal(store.describe().protectionKind, 'file-0600');
	store.clear();
	assert.equal(store.read(), null);
	assert.equal(fs.existsSync(store.filePath), false);
});

test('TokenStore envelope refuses a token written by another protection backend instead of returning a marker as bearer token', (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-token-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const plain = new TokenStore({ dir, codec: plainFileCodec() });
	plain.write('asq_test_secret');
	const otherCodec = { name: 'os-keychain', protection: 'other', encode: (s) => s, decode: () => 'keychain:v1:1' };
	const other = new TokenStore({ dir, codec: otherCodec });
	assert.equal(other.read(), null);
	assert.match(other.lastError, /другим хранилищем/);
	// The plain store still reads its own envelope.
	assert.equal(plain.read(), 'asq_test_secret');
});

test('OS codec is detected on this platform and round-trips without storing plaintext', (t) => {
	if (process.env.ASQIE_SKIP_OS_CODEC === '1') return;
	// macOS Keychain is a global slot keyed by service+account. A round-trip test
	// against the production service would overwrite and then DELETE the real
	// device token of the running plugin (that caused re-pairs after updates).
	// Use a throwaway service for this test only.
	const testService = process.platform === 'darwin'
		? `pro.asqie.test.${process.pid}.${Date.now()}`
		: undefined;
	const codec = process.platform === 'darwin'
		? createMacKeychainCodec({ service: testService })
		: detectSafeStorageCodecSync();
	if (!codec) return; // Linux CI or a locked-down session has no OS vault; the panel reports the file fallback.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-token-os-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const token = 'asq_test_' + 'ab12'.repeat(16);
	const store = new TokenStore({ dir, codec });
	try {
		store.write(token);
	} catch (error) {
		// A sandboxed headless session can detect the macOS Keychain binary but
		// not write an item to the user's login Keychain (UNIX EPERM). That is an
		// environment denial, not a codec round-trip failure.
		if (process.platform === 'darwin' && /Keychain/i.test(String(error?.message ?? ''))) {
			t.skip('The login Keychain is not writable from this session.');
			return;
		}
		throw error;
	}
	assert.notEqual(codec.name, 'file-0600');
	assert.equal(fs.readFileSync(store.filePath, 'utf8').includes(token), false, 'stored blob must not contain the token in plaintext');
	assert.equal(store.read(), token);
	assert.match(store.describe().protection, /DPAPI|Keychain|safeStorage|system key/i);
	store.clear();
	assert.equal(store.read(), null);
});
