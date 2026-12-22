/**
 * Pure scheduling rules for background work.
 *
 * DeepSeek API pricing (checked 2026-12-22):
 * https://api-docs.deepseek.com/quick_start/pricing/
 *
 * Peak: 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday, excluding Chinese
 * public holidays. Everything else, including weekends, is off-peak and costs
 * half. Chinese holidays are deliberately NOT guessed here: on those days the
 * plugin may skip an actually-cheap window, but it never runs in an expensive
 * one. In Minsk time (UTC+3, no DST) weekday peak windows are 04:00-07:00 and
 * 09:00-13:00; the rest of the weekday and the whole weekend are cheap.
 */

export const DEFAULT_ANALYSIS_QUIET_MINUTES = 120;
export const MIN_ANALYSIS_QUIET_MINUTES = 1;
export const MAX_ANALYSIS_QUIET_MINUTES = 1440;
export const DEFAULT_MAX_IDEAS_PER_PROJECT_PER_DAY = 2;
export const MAX_IDEAS_PER_PROJECT_PER_DAY = 10;
export const ANALYSIS_TIME_ZONE = 'Europe/Minsk';
export const ANALYSIS_BACKGROUND_POLL_MS = 30_000;
export const IDEA_FAILURE_BACKOFF_MS = 15 * 60_000;
export const DEEPSEEK_OFFPEAK_SOURCE = 'https://api-docs.deepseek.com/quick_start/pricing/';

/** [start, end) minutes from 00:00 UTC. */
const DEEPSEEK_PEAK_UTC = Object.freeze([[60, 240], [360, 600]]);

function epoch(value) {
	const n = value instanceof Date ? value.getTime() : Number(value);
	return Number.isFinite(n) ? n : Date.now();
}

/**
 * @param {number|Date} value
 * @returns {{ peak: boolean, period: 'peak'|'offpeak' }}
 */
export function deepseekPricingAt(value) {
	const ms = epoch(value);
	const date = new Date(ms);
	const day = date.getUTCDay();
	const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
	const weekday = day >= 1 && day <= 5;
	const peak = weekday && DEEPSEEK_PEAK_UTC.some(([start, end]) => minute >= start && minute < end);
	return { peak, period: peak ? 'peak' : 'offpeak' };
}

export function isDeepSeekOffPeak(value) {
	return !deepseekPricingAt(value).peak;
}

/** The current instant when off-peak, otherwise the next off-peak boundary. */
export function nextDeepSeekOffPeakAt(value) {
	const ms = epoch(value);
	if (isDeepSeekOffPeak(ms)) return ms;
	const date = new Date(ms);
	const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
	const boundary = DEEPSEEK_PEAK_UTC.find(([start, end]) => minute >= start && minute < end);
	const endMinute = boundary ? boundary[1] : minute;
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), Math.floor(endMinute / 60), endMinute % 60, 0, 0);
}

let dayFormatter = null;

/** Calendar day key (YYYY-MM-DD) in Minsk, used only for the per-project daily idea cap. */
export function minskDayKey(value) {
	const ms = epoch(value);
	if (!dayFormatter) {
		dayFormatter = new Intl.DateTimeFormat('en-US', {
			timeZone: ANALYSIS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
		});
	}
	const parts = {};
	for (const part of dayFormatter.formatToParts(new Date(ms))) {
		if (part.type !== 'literal') parts[part.type] = part.value;
	}
	return `${parts.year}-${parts.month}-${parts.day}`;
}

export function cleanQuietMinutes(value, fallback = DEFAULT_ANALYSIS_QUIET_MINUTES) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(MAX_ANALYSIS_QUIET_MINUTES, Math.max(MIN_ANALYSIS_QUIET_MINUTES, Math.round(n)));
}

export function cleanMaxIdeasPerProjectPerDay(value, fallback = DEFAULT_MAX_IDEAS_PER_PROJECT_PER_DAY) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(MAX_IDEAS_PER_PROJECT_PER_DAY, Math.max(0, Math.round(n)));
}
