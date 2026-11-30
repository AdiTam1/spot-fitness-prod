import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildLensOptions, classifyBackCameras, formatFactor, pickActiveLens } from '../cameraLenses';

const cam = (id: string, label: string) => ({ id, label });

describe('classifyBackCameras', () => {
  it('recognises iPhone-style English labels and ignores front and virtual multi-cams', () => {
    const cls = classifyBackCameras([
      cam('f', 'Front Camera'),
      cam('m', 'Back Camera'),
      cam('u', 'Back Ultra Wide Camera'),
      cam('t', 'Back Telephoto Camera'),
      cam('d', 'Back Dual Camera'),
      cam('3', 'Back Triple Camera'),
    ]);
    assert.equal(cls.main?.id, 'm');
    assert.equal(cls.ultra?.id, 'u');
    assert.equal(cls.tele?.cam.id, 't');
    assert.equal(cls.tele?.factor, 2);
  });

  it('recognises Hebrew labels', () => {
    const cls = classifyBackCameras([
      cam('f', 'מצלמה קדמית'),
      cam('m', 'מצלמה אחורית'),
      cam('u', 'מצלמה אחורית רחבה במיוחד'),
      cam('t', 'מצלמת טלפוטו אחורית'),
    ]);
    assert.equal(cls.main?.id, 'm');
    assert.equal(cls.ultra?.id, 'u');
    assert.equal(cls.tele?.cam.id, 't');
  });

  it('reads the tele factor from the label when present', () => {
    const cls = classifyBackCameras([cam('m', 'Back Camera'), cam('t', 'Back Telephoto 5x')]);
    assert.equal(cls.tele?.factor, 5);
  });

  it('leaves generic Android labels unclassified', () => {
    const cls = classifyBackCameras([
      cam('a', 'camera2 0, facing back'),
      cam('b', 'camera2 2, facing back'),
      cam('c', 'camera2 3, facing back'),
      cam('d', 'camera2 1, facing front'),
    ]);
    assert.equal(cls.ultra, undefined);
    assert.equal(cls.tele, undefined);
    assert.equal(cls.main?.id, 'a');
    assert.deepEqual(cls.unclassified.map((c) => c.id), ['b', 'c']);
  });
});

describe('buildLensOptions', () => {
  const iphone = [
    cam('f', 'Front Camera'),
    cam('m', 'Back Camera'),
    cam('u', 'Back Ultra Wide Camera'),
    cam('t', 'Back Telephoto Camera'),
    cam('d', 'Back Dual Camera'),
  ];

  it('offers 0.5x / 1x / 2x from labelled devices (iPhone)', () => {
    const opts = buildLensOptions({ zoom: null, cams: iphone, activeIsMain: true });
    assert.deepEqual(opts.map((o) => o.label), ['0.5×', '1×', '2×']);
    assert.deepEqual(opts.map((o) => o.deviceId), ['u', 'm', 't']);
  });

  it('uses the zoom capability for factors no device covers (Android Chrome with logical camera)', () => {
    const opts = buildLensOptions({
      zoom: { supported: true, min: 0.5, max: 8 },
      cams: [cam('a', 'camera2 0, facing back'), cam('f', 'camera2 1, facing front')],
      activeIsMain: true,
    });
    assert.deepEqual(opts.map((o) => o.label), ['0.5×', '1×', '2×']);
    assert.ok(opts.every((o) => o.zoom !== undefined && o.deviceId === undefined));
  });

  it('does not offer 0.5x by zoom when the range starts at 1', () => {
    const opts = buildLensOptions({
      zoom: { supported: true, min: 1, max: 10 },
      cams: [cam('a', 'camera2 0, facing back')],
      activeIsMain: true,
    });
    assert.deepEqual(opts.map((o) => o.label), ['1×', '2×']);
  });

  it('does not offer zoom options while the ultra-wide lens is running', () => {
    const opts = buildLensOptions({
      zoom: { supported: true, min: 1, max: 4 },
      cams: iphone.slice(0, 3),
      activeIsMain: false,
    });
    assert.deepEqual(opts.map((o) => o.label), ['0.5×', '1×']);
  });

  it('falls back to numbered lenses when several back cameras cannot be classified', () => {
    const opts = buildLensOptions({
      zoom: null,
      cams: [cam('a', 'camera2 0, facing back'), cam('b', 'camera2 2, facing back'), cam('c', 'camera2 3, facing back')],
      activeIsMain: true,
    });
    assert.deepEqual(opts.map((o) => o.label), ['עדשה 1', 'עדשה 2', 'עדשה 3']);
    assert.ok(opts.every((o) => o.numbered));
  });

  it('offers nothing for a single lens', () => {
    assert.deepEqual(
      buildLensOptions({ zoom: null, cams: [cam('m', 'Back Camera'), cam('f', 'Front Camera')], activeIsMain: true }),
      []
    );
  });
});

describe('pickActiveLens / formatFactor', () => {
  const opts = buildLensOptions({
    zoom: null,
    cams: [cam('m', 'Back Camera'), cam('u', 'Back Ultra Wide Camera'), cam('t', 'Back Telephoto Camera')],
    activeIsMain: true,
  });

  it('matches the running device, defaults to 1x', () => {
    assert.equal(pickActiveLens(opts, { deviceId: 'u' })?.label, '0.5×');
    assert.equal(pickActiveLens(opts, { deviceId: 'm' })?.label, '1×');
    assert.equal(pickActiveLens(opts, { deviceId: 'unknown' })?.label, '1×');
  });

  it('formats factors', () => {
    assert.equal(formatFactor(0.5), '0.5×');
    assert.equal(formatFactor(2), '2×');
    assert.equal(formatFactor(2.5), '2.5×');
  });
});
