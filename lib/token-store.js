/**
 * Device token storage.
 *
 * The contract (…-CONTRACT.md §2, §11) requires the token in OS-protected
 * storage, never in ordinary config, logs or the repository. DSH Desktop runs
 * inside Electron, where safeStorage is backed by DPAPI (Windows), Keychain
 * (macOS) or the system Secret Service (Linux). We store only the encrypted
 * blob in our own state directory.
 *
 * A plain CLI Node process has no Electron safeStorage; there we fall back to
 * an owner-only (0600) file and say so in the UI. That is a documented
 * limitation of the non-Desktop runtime, not something the plugin hides.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

export const TOKEN_FILENAME = 'device-token.bin';

export function plainFileCodec() {
	return {
		name: 'file-0600',
		protection: 'owner-only file (no OS vault in this runtime)',
		encode: (token) => token,
		decode: (blob) => blob,
	};
}

/** Run Windows PowerShell EncodedCommand without showing a window. */
function powershell(script, input) {
	const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
	const result = spawnSync('powershell.exe', args, {
		input,
		encoding: 'utf8',
		windowsHide: true,
		timeout: 20000,
		maxBuffer: 128 * 1024,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`powershell.exe exited with ${result.status}`);
	return String(result.stdout ?? '').trim();
}

const DPAPI_PREFIX = 'dpapi:v1:';
const DPAPI_PROTECT = [
	"$ProgressPreference='SilentlyContinue'",
	'Add-Type -AssemblyName System.Security',
	'$plain = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()))',
	'$bytes = [Text.Encoding]::UTF8.GetBytes($plain)',
	'$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
	'[Console]::Out.Write([Convert]::ToBase64String($enc))',
].join('; ');
const DPAPI_UNPROTECT = [
	"$ProgressPreference='SilentlyContinue'",
	'Add-Type -AssemblyName System.Security',
	'$enc = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
	'$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
	'[Console]::Out.Write([Convert]::ToBase64String($bytes))',
].join('; ');

/**
 * Windows DPAPI (CurrentUser) via Windows PowerShell, whose .NET Framework
 * ships ProtectedData without any native Node addon. The token is passed on
 * stdin as base64, never in a command line, environment variable or log.
 */
export function createWindowsDpapiCodec() {
	return {
		name: 'os-dpapi',
		protection: 'Windows DPAPI, current user (ProtectedData)',
		encode: (token) => {
			const input = Buffer.from(token, 'utf8').toString('base64');
			const cipher = powershell(DPAPI_PROTECT, input);
			if (cipher === '' || /\s/.test(cipher)) throw new Error('DPAPI returned an invalid ciphertext');
			return `${DPAPI_PREFIX}${cipher}`;
		},
		decode: (blob) => {
			if (!blob.startsWith(DPAPI_PREFIX)) throw new Error('The stored token is not DPAPI-encrypted');
			const plainBase64 = powershell(DPAPI_UNPROTECT, blob.slice(DPAPI_PREFIX.length));
			return Buffer.from(plainBase64, 'base64').toString('utf8');
		},
	};
}

const KEYCHAIN_SERVICE = 'pro.asqie.active';
const KEYCHAIN_ACCOUNT = 'device-token';
const KEYCHAIN_PREFIX = 'keychain:v1:';

/**
 * macOS login Keychain through /usr/bin/security.
 *
 * The Keychain is a process-global slot keyed by service+account, unlike the
 * per-state-file envelope. Tests (and any other tooling) MUST pass their own
 * unique `service`; otherwise a round-trip test overwrites and then deletes the
 * real device token — exactly what made users re-pair after every update.
 *
 * @param {{ service?: string, account?: string }} [options]
 */
export function createMacKeychainCodec(options = {}) {
	const service = typeof options.service === 'string' && options.service !== '' ? options.service : KEYCHAIN_SERVICE;
	const account = typeof options.account === 'string' && options.account !== '' ? options.account : KEYCHAIN_ACCOUNT;
	const run = (args, input) => {
		const result = spawnSync('/usr/bin/security', args, { input, encoding: 'utf8', timeout: 20000, maxBuffer: 128 * 1024 });
		if (result.error) throw result.error;
		return result;
	};
	return {
		name: 'os-keychain',
		protection: 'macOS Keychain (login.keychain)',
		encode: (token) => {
			const result = run(['add-generic-password', '-U', '-a', account, '-s', service, '-w', token]);
			if (result.status !== 0) throw new Error('Could not store the device token in Keychain');
			return `${KEYCHAIN_PREFIX}1`;
		},
		decode: () => {
			const result = run(['find-generic-password', '-a', account, '-s', service, '-w']);
			if (result.status !== 0) throw new Error('No device token in Keychain');
			return String(result.stdout ?? '').replace(/\r?\n$/, '');
		},
		clear: () => { try { run(['delete-generic-password', '-a', account, '-s', service]); } catch { /* ignore */ } },
	};
}

function codecFromElectron(electron) {
	const safeStorage = electron?.safeStorage ?? electron?.default?.safeStorage;
	if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' || !safeStorage.isEncryptionAvailable()) return null;
	return {
		name: 'os-safeStorage',
		protection: process.platform === 'win32' ? 'DPAPI (Electron safeStorage)' : process.platform === 'darwin' ? 'Keychain (Electron safeStorage)' : 'system key store (Electron safeStorage)',
		encode: (token) => safeStorage.encryptString(token).toString('base64'),
		decode: (blob) => safeStorage.decryptString(Buffer.from(blob, 'base64')),
	};
}

/**
 * Synchronous detection used by apply(): in DSH Desktop the Host runs inside
 * Electron's main process, where createRequire(...)( 'electron') is built in.
 * In a plain Node/CLI process this fails and the caller falls back.
 */
export function detectSafeStorageCodecSync() {
	try {
		const require = createRequire(import.meta.url);
		const electron = require('electron');
		const fromElectron = codecFromElectron(electron);
		if (fromElectron) return fromElectron;
	} catch {
		// The Host process in DSH Desktop is not Electron's main process; fall through.
	}
	if (process.platform === 'win32') {
		try {
			const codec = createWindowsDpapiCodec();
			// Prove the round-trip before we promise OS protection in the UI.
			const probe = `dpapi-probe-${crypto.randomBytes(6).toString('hex')}`;
			if (codec.decode(codec.encode(probe)) === probe) return codec;
		} catch { /* fall through to owner-only file */ }
	}
	if (process.platform === 'darwin') {
		try { if (fs.existsSync('/usr/bin/security')) return createMacKeychainCodec(); } catch { /* ignore */ }
	}
	return null;
}

/**
 * Async variant kept for tests/compat; a normal Node import either fails or
 * resolves to an executable path, so this silently returns null there.
 */
export async function detectSafeStorageCodec() {
	try { return codecFromElectron(await import('electron')); } catch { return null; }
}

export class TokenStore {
	/**
	 * @param {{ dir: string, codec?: { name: string, protection: string, encode: (s:string)=>string, decode: (s:string)=>string } }} options
	 */
	constructor({ dir, codec = plainFileCodec() }) {
		this.dir = dir;
		this.filePath = path.join(dir, TOKEN_FILENAME);
		this.codec = codec;
		this.lastError = null;
	}

	describe() {
		return {
			configured: fs.existsSync(this.filePath),
			protection: this.codec.protection,
			protectionKind: this.codec.name,
		};
	}

	/** @returns {string|null} */
	read() {
		try {
			if (!fs.existsSync(this.filePath)) return null;
			const blob = fs.readFileSync(this.filePath, 'utf8').trim();
			if (!blob) return null;
			let envelope;
			try { envelope = JSON.parse(blob); } catch { envelope = null; }
			if (!envelope || typeof envelope !== 'object' || envelope.version !== 1 || typeof envelope.protection !== 'string' || typeof envelope.payload !== 'string') {
				this.lastError = 'Формат сохранённого токена не распознан — привяжите устройство заново.';
				return null;
			}
			if (envelope.protection !== this.codec.name) {
				this.lastError = `Токен сохранён другим хранилищем (${envelope.protection}); в этом запуске он недоступен — привяжите устройство заново.`;
				return null;
			}
			const token = this.codec.decode(envelope.payload);
			return typeof token === 'string' && token !== '' ? token : null;
		} catch (error) {
			this.lastError = `Не удалось прочитать сохранённый токен: ${error.message}`;
			return null;
		}
	}

	/** @param {string} token */
	write(token) {
		if (typeof token !== 'string' || token === '') throw new Error('Пустой токен устройства');
		fs.mkdirSync(this.dir, { recursive: true });
		const encoded = this.codec.encode(token);
		// A self-describing envelope: the same state dir can be shared by Desktop
		// (DPAPI/Keychain) and a CLI run (plain file). A blob from another backend
		// is refused instead of being mistaken for a bearer token.
		const envelope = JSON.stringify({ version: 1, protection: this.codec.name, payload: encoded });
		const temp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
		fs.writeFileSync(temp, envelope, { encoding: 'utf8', mode: 0o600 });
		try { fs.chmodSync(temp, 0o600); } catch { /* Windows has no POSIX mode */ }
		fs.renameSync(temp, this.filePath);
		this.lastError = null;
	}

	clear() {
		try { this.codec.clear?.(); } catch { /* ignore vault cleanup errors */ }
		try { fs.rmSync(this.filePath, { force: true }); } catch { /* ignore */ }
		this.lastError = null;
	}
}
