import test from 'node:test';
import assert from 'node:assert/strict';
import {
	deepseekPricingAt, isDeepSeekOffPeak, nextDeepSeekOffPeakAt, minskDayKey,
	cleanQuietMinutes, cleanMaxIdeasPerProjectPerDay,
} from '../lib/analysis-schedule.js';

const at = (iso) => Date.parse(iso);
// December 2026: Tuesday 22nd, Saturday 26th, Sunday 27th.

test('DeepSeek pricing: Minsk weekday peak is 04:00–07:00 and 09:00–13:00', () => {
	for (const iso of ['2026-12-22T04:00:00+03:00', '2026-12-22T06:59:59+03:00', '2026-12-22T09:00:00+03:00', '2026-12-22T12:59:59+03:00']) {
		assert.equal(deepseekPricingAt(at(iso)).period, 'peak', iso);
		assert.equal(isDeepSeekOffPeak(at(iso)), false, iso);
	}
	for (const iso of ['2026-12-22T00:00:00+03:00', '2026-12-22T03:59:59+03:00', '2026-12-22T07:00:00+03:00', '2026-12-22T08:59:59+03:00', '2026-12-22T13:00:00+03:00', '2026-12-22T23:59:59+03:00']) {
		assert.equal(deepseekPricingAt(at(iso)).period, 'offpeak', iso);
		assert.equal(isDeepSeekOffPeak(at(iso)), true, iso);
	}
});

test('DeepSeek pricing: the whole weekend is off-peak, including UTC weekday-window hours', () => {
	for (const iso of ['2026-12-26T05:00:00+03:00', '2026-12-26T10:00:00+03:00', '2026-12-27T04:30:00+03:00', '2026-12-27T12:00:00+03:00']) {
		assert.equal(isDeepSeekOffPeak(at(iso)), true, iso);
	}
	// Monday just after midnight Minsk is still Sunday evening UTC.
	assert.equal(isDeepSeekOffPeak(at('2026-12-28T00:30:00+03:00')), true);
	assert.equal(isDeepSeekOffPeak(at('2026-12-28T04:00:00+03:00')), false);
});

test('next off-peak boundary is exact at every transition', () => {
	assert.equal(new Date(nextDeepSeekOffPeakAt(at('2026-12-22T05:15:00+03:00'))).toISOString(), '2026-12-22T04:00:00.000Z'); // 07:00 Minsk
	assert.equal(new Date(nextDeepSeekOffPeakAt(at('2026-12-22T10:30:00+03:00'))).toISOString(), '2026-12-22T10:00:00.000Z'); // 13:00 Minsk
	assert.equal(new Date(nextDeepSeekOffPeakAt(at('2026-12-22T13:00:00+03:00'))).toISOString(), '2026-12-22T10:00:00.000Z');
	const offpeak = at('2026-12-22T14:30:00+03:00');
	assert.equal(nextDeepSeekOffPeakAt(offpeak), offpeak);
});

test('daily idea counter uses the Minsk calendar day', () => {
	assert.equal(minskDayKey(at('2026-12-22T00:00:00+03:00')), '2026-12-22');
	assert.equal(minskDayKey(at('2026-12-22T23:59:59+03:00')), '2026-12-22');
	assert.equal(minskDayKey(at('2026-12-23T00:00:00+03:00')), '2026-12-23');
	// Same instant is still 22 December in Minsk despite being 21:00 UTC.
	assert.equal(minskDayKey(at('2026-12-22T21:00:00Z')), '2026-12-23');
});

test('config cleaners keep the approved defaults and bounds', () => {
	assert.equal(cleanQuietMinutes('abc'), 120);
	assert.equal(cleanQuietMinutes(-5), 1);
	assert.equal(cleanQuietMinutes(2000), 1440);
	assert.equal(cleanMaxIdeasPerProjectPerDay(undefined), 2);
	assert.equal(cleanMaxIdeasPerProjectPerDay(-1), 0);
	assert.equal(cleanMaxIdeasPerProjectPerDay(99), 10);
});
