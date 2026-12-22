import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	StateStore, freshState, ANALYSIS_ENGINE_VERSION,
} from '../lib/store.js';

function tempState(t, state) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asqie-state-migration-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'state.json');
	fs.writeFileSync(file, JSON.stringify(state), 'utf8');
	return file;
}

test('old state: approved scheduler defaults are added and pre-update activity cannot produce ideas', (t) => {
	const old = freshState();
	// Simulate a file written by 0.4.x: no new config keys, no projectAnalysis,
	// no scheduler engine marker, only the old global timer fields.
	delete old.config.analysisQuietMinutes;
	delete old.config.analysisOffPeakOnly;
	delete old.config.ideasEnabled;
	delete old.config.maxIdeasPerProjectPerDay;
	old.config.analyzeEveryMinutes = 15;
	old.config.maxProposalsPerAnalysis = 3;
	delete old.projectAnalysis;
	delete old.ideaCandidates;
	old.analysis = { lastRunAt: '2026-12-22T09:32:05.640Z', lastError: null, lastSummary: null, nextRunAt: 0 };
	old.recentProposals = [{ id: 'old-idea', title: 'Старая идея', createdAt: '2026-12-22T08:00:00Z' }];
	const file = tempState(t, old);
	const before = Date.now();
	const store = new StateStore(file);
	const loaded = store.read();
	const after = Date.now();
	assert.equal(loaded.config.analysisQuietMinutes, 120);
	assert.equal(loaded.config.analysisOffPeakOnly, true);
	assert.equal(loaded.config.ideasEnabled, true);
	assert.equal(loaded.config.maxIdeasPerProjectPerDay, 2);
	assert.deepEqual(loaded.projectAnalysis, {});
	assert.deepEqual(loaded.ideaCandidates, []);
	assert.equal(loaded.analysis.engineVersion, ANALYSIS_ENGINE_VERSION);
	assert.ok(loaded.analysis.ideaMinActivityAt >= before && loaded.analysis.ideaMinActivityAt <= after);
	assert.equal(loaded.recentProposals.length, 1, 'old compact proposal titles are kept for the first migration pass');

	// Persisted migration boundary survives the next restart (not recomputed).
	store.save();
	const again = new StateStore(file).read();
	assert.equal(again.analysis.ideaMinActivityAt, loaded.analysis.ideaMinActivityAt);
	assert.equal(again.analysis.engineVersion, ANALYSIS_ENGINE_VERSION);
});

test('state already touched by the first 0.5.0 build is migrated once more to suppress old ideas', (t) => {
	const touched = freshState();
	touched.analysis = {
		lastRunAt: '2026-12-22T09:32:05.640Z', lastError: null, lastSummary: null, nextRunAt: null,
		engineVersion: 2, ideaMinActivityAt: 0, lastIdeaAt: null, lastIdeaError: null, lastIdeaReview: null,
	};
	const file = tempState(t, touched);
	const before = Date.now();
	const loaded = new StateStore(file).read();
	assert.equal(loaded.analysis.engineVersion, ANALYSIS_ENGINE_VERSION);
	assert.ok(loaded.analysis.ideaMinActivityAt >= before);
});

test('fresh state uses the approved defaults and does not suppress ideas', () => {
	const fresh = freshState();
	assert.equal(fresh.config.analysisQuietMinutes, 120);
	assert.equal(fresh.config.analysisOffPeakOnly, true);
	assert.equal(fresh.config.ideasEnabled, true);
	assert.equal(fresh.config.maxIdeasPerProjectPerDay, 2);
	assert.equal(fresh.analysis.engineVersion, ANALYSIS_ENGINE_VERSION);
	assert.equal(fresh.analysis.ideaMinActivityAt, 0);
	assert.deepEqual(fresh.projectAnalysis, {});
	assert.deepEqual(fresh.ideaCandidates, []);
});
