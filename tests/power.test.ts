// The Mac's power source (core/power.ts): `pmset -g batt` is read into a charge and a source, and the log warns once
// at 20% and once at 10% per discharge, so a dying battery can't take AXON down unannounced again (Dec 19 2026).
import { describe, expect, test } from 'bun:test';
import { parsePmset, batteryNote, POWER_WARN, type Power } from '../server/core/power';

const BATT = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=25755747)\t51%; discharging; 9:28 remaining present: true\n";
const CHARGING = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=25755747)\t64%; charging; 1:12 remaining present: true\n";
const CHARGED = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=25755747)\t100%; charged; 0:00 remaining present: true\n";
const ESTIMATING = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=25755747)\t18%; discharging; (no estimate) present: true\n";
const DESKTOP = "Now drawing from 'AC Power'\n";

describe('parsePmset', () => {
  test('on battery: charge, state and the time left in minutes', () => {
    expect(parsePmset(BATT, 1)).toEqual({ source: 'battery', pct: 51, state: 'discharging', remainingMin: 9 * 60 + 28, asOf: 1 });
  });
  test('on the charger', () => {
    expect(parsePmset(CHARGING)).toMatchObject({ source: 'ac', pct: 64, state: 'charging', remainingMin: 72 });
    expect(parsePmset(CHARGED)).toMatchObject({ source: 'ac', pct: 100, state: 'charged', remainingMin: null });
  });
  test('no estimate yet is null, not zero', () => {
    expect(parsePmset(ESTIMATING)).toMatchObject({ source: 'battery', pct: 18, remainingMin: null });
  });
  test('no battery (a desktop Mac) or unrecognised text reads as nothing', () => {
    expect(parsePmset(DESKTOP)).toBeNull();
    expect(parsePmset('')).toBeNull();
  });
});

describe('batteryNote', () => {
  const at = (pct: number, source: Power['source'] = 'battery'): Power => ({ source, pct, state: 'discharging', remainingMin: 45, asOf: 0 });
  test('quiet above 20%, warns once at 20% and once more at 10%', () => {
    expect(batteryNote(at(POWER_WARN.lowPct + 1), 0)).toEqual({ level: 0, msg: null });
    const low = batteryNote(at(POWER_WARN.lowPct), 0);
    expect(low.level).toBe(1);
    expect(low.msg).toContain('20%');
    expect(low.msg).toContain('about 45m left');
    expect(batteryNote(at(15), 1).msg).toBeNull(); // already warned for this level
    const crit = batteryNote(at(POWER_WARN.critPct), 1);
    expect(crit.level).toBe(2);
    expect(crit.msg).toContain('10%');
    expect(batteryNote(at(3), 2).msg).toBeNull();
  });
  test('plugging in re-arms the warnings for the next discharge', () => {
    expect(batteryNote(at(8, 'ac'), 2)).toEqual({ level: 0, msg: null });
    expect(batteryNote(null, 2)).toEqual({ level: 0, msg: null });
    expect(batteryNote(at(19), 0).level).toBe(1);
  });
});
