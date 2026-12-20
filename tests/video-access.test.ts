import assert from 'node:assert/strict';
import test from 'node:test';
import {videoAccessMs,videoExpired} from '../lib/criterion/video-access.ts';

test('Each publication closes at exactly 90 elapsed days even across a leap day',()=>{
  const published=Date.parse('2028-01-01T22:17:30.123Z');
  const end=published+videoAccessMs;
  assert.equal(new Date(end).toISOString(),'2028-03-31T22:17:30.123Z');
  assert.equal(videoExpired(end,end-1),false);
  assert.equal(videoExpired(end,end),true);
  assert.equal(videoExpired(end,end+1),true);
  assert.equal(videoExpired(null,end+900*videoAccessMs),false);
  assert.equal(videoExpired(Number.NaN,end),true);
});
