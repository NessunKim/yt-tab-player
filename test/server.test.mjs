import assert from 'node:assert/strict';
import { test } from 'node:test';
import zlib from 'node:zlib';
import { parseVideoId, songDir } from '../server/library.mjs';
import { encodePng } from '../server/png.mjs';

test('유튜브 주소에서 영상 ID 를 꺼낸다', () => {
  const id = 'vODmqmS0cwM';
  for (const s of [id, `https://www.youtube.com/watch?v=${id}`, `https://www.youtube.com/watch?app=desktop&v=${id}&t=30s`, `https://youtu.be/${id}?si=abc`,
    `m.youtube.com/watch?v=${id}`, `https://music.youtube.com/watch?v=${id}&list=RD`, `https://www.youtube.com/shorts/${id}`, `  https://youtu.be/${id}  `]) {
    assert.equal(parseVideoId(s), id, s);
  }
  for (const s of ['', null, 'hello', `https://example.com/watch?v=${id}`, 'https://www.youtube.com/', 'https://www.youtube.com/watch?v=short', 'https://youtu.be/../../etc']) {
    assert.equal(parseVideoId(s), null, String(s));
  }
});

test('곡 폴더 이름으로 경로를 벗어날 수 없다', () => {
  assert.throws(() => songDir('../../..'));
  assert.throws(() => songDir('..%2F..%2Fabcd'));
});

test('PNG 인코딩', () => {
  const rgb = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 9, 9, 9]), png = encodePng(rgb, 2, 2);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 2);
  const at = png.indexOf('IDAT'), raw = zlib.inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
  assert.equal(raw.length, 2 * (1 + 6));
});
