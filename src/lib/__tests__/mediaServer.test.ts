import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMediaViewUrl,
  detectSafeImageMimeFromBuffer,
  extFromMediaMimeType,
  extractMediaPathFromUrl,
  isSupportedMealPhotoUrl,
  isValidMediaObjectPath,
  mimeTypeFromMediaPath,
} from '../mediaServer';

const GOOD = 'trainees/trainee-abc123/meal/photo_0001.jpg';

describe('media object path validation', () => {
  it('accepts well-formed owner-scoped paths', () => {
    assert.equal(isValidMediaObjectPath(GOOD), true);
    assert.equal(isValidMediaObjectPath('coaches/coach-xyz/preset/abcd1234/shot-1.webp'), true);
  });

  it('rejects traversal, absolute paths, wrong roots and bad extensions', () => {
    assert.equal(isValidMediaObjectPath(''), false);
    assert.equal(isValidMediaObjectPath('/trainees/t1x/meal/aaaa.jpg'), false);
    assert.equal(isValidMediaObjectPath('trainees/../coaches/c1x/meal/aaaa.jpg'), false);
    assert.equal(isValidMediaObjectPath('admins/a1x/meal/aaaa.jpg'), false);
    assert.equal(isValidMediaObjectPath('trainees/t1x/meal/aaaa.svg'), false);
    assert.equal(isValidMediaObjectPath('trainees/t1x/meal/aaaa.jpg.exe'), false);
    assert.equal(isValidMediaObjectPath('trainees/t1/meal/aaaa.jpg'), false, 'owner id too short');
  });
});

describe('media view URLs', () => {
  it('round-trips through buildMediaViewUrl / extractMediaPathFromUrl', () => {
    const url = buildMediaViewUrl(GOOD);
    assert.ok(url.startsWith('/api/media/view?path='));
    assert.equal(extractMediaPathFromUrl(url), GOOD);
    assert.equal(extractMediaPathFromUrl(`https://spot.example.test${url}`), GOOD);
  });

  it('refuses other endpoints and unsafe paths', () => {
    assert.equal(extractMediaPathFromUrl('/api/other?path=' + GOOD), null);
    assert.equal(extractMediaPathFromUrl('/api/media/view?path=../../etc/passwd'), null);
    assert.equal(extractMediaPathFromUrl(null), null);
    assert.equal(extractMediaPathFromUrl(undefined), null);
  });

  it('isSupportedMealPhotoUrl accepts data/http(s)/media URLs and rejects demo markers', () => {
    assert.equal(isSupportedMealPhotoUrl('data:image/png;base64,AAAA'), true);
    assert.equal(isSupportedMealPhotoUrl('https://cdn.example.test/a.jpg'), true);
    assert.equal(isSupportedMealPhotoUrl(buildMediaViewUrl(GOOD)), true);
    assert.equal(isSupportedMealPhotoUrl('something,DEMO'), false);
    assert.equal(isSupportedMealPhotoUrl('javascript:alert(1)'), false);
    assert.equal(isSupportedMealPhotoUrl(''), false);
  });
});

describe('mime helpers', () => {
  it('maps mime to extension and path to mime with jpeg default', () => {
    assert.equal(extFromMediaMimeType('image/WEBP'), 'webp');
    assert.equal(extFromMediaMimeType('image/png'), 'png');
    assert.equal(extFromMediaMimeType('image/heic'), 'heic');
    assert.equal(extFromMediaMimeType('image/heif'), 'heif');
    assert.equal(extFromMediaMimeType('application/x-unknown'), 'jpg');
    assert.equal(mimeTypeFromMediaPath('a/b.webp'), 'image/webp');
    assert.equal(mimeTypeFromMediaPath('a/b.PNG'), 'image/png');
    assert.equal(mimeTypeFromMediaPath('a/b.unknown'), 'image/jpeg');
  });
});

describe('detectSafeImageMimeFromBuffer (magic bytes)', () => {
  const pad = (head: number[]) => Buffer.concat([Buffer.from(head), Buffer.alloc(32)]);

  it('detects jpeg, png, webp, heic and heif', () => {
    assert.equal(detectSafeImageMimeFromBuffer(pad([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
    assert.equal(detectSafeImageMimeFromBuffer(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'image/png');
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
    assert.equal(detectSafeImageMimeFromBuffer(webp), 'image/webp');
    const heic = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic'), Buffer.alloc(8)]);
    assert.equal(detectSafeImageMimeFromBuffer(heic), 'image/heic');
    const heif = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypmif1'), Buffer.alloc(8)]);
    assert.equal(detectSafeImageMimeFromBuffer(heif), 'image/heif');
  });

  it('rejects SVG/HTML/XML payloads, short buffers and unknown content', () => {
    assert.equal(detectSafeImageMimeFromBuffer(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    assert.equal(detectSafeImageMimeFromBuffer(Buffer.from('<!DOCTYPE html><html></html>')), null);
    assert.equal(detectSafeImageMimeFromBuffer(Buffer.from('<?xml version="1.0"?><x/>')), null);
    assert.equal(detectSafeImageMimeFromBuffer(Buffer.from([0xff, 0xd8])), null);
    assert.equal(detectSafeImageMimeFromBuffer(Buffer.from('just some text content here')), null);
  });
});
