import test from 'node:test';
import assert from 'node:assert/strict';
import { createWithdrawalPublicationClock } from '../app/lib/withdrawal-publication-clock.ts';

test('scheduled publication wakes the admin list once even without a withdrawal URL', () => {
  let time=1_000;
  const calls=[], notices=[];
  const watch=createWithdrawalPublicationClock((after,through) => {
    calls.push([after,through]);
    return after < 6_000 && through >= 6_000 ? ['future-brand'] : [];
  }, slug=>notices.push(slug), ()=>time);
  watch(); time=5_999; watch(); assert.deepEqual(calls,[]);
  time=6_000; watch(); watch(); time=16_001; watch();
  assert.deepEqual(calls,[[1_000,6_000],[6_000,16_001]]);
  assert.deepEqual(notices,['future-brand']);
});

test('temporary failure does not drop a scheduled transition', () => {
  let time=10_000, fail=true;
  const notices=[];
  const watch=createWithdrawalPublicationClock((after,through) => {
    assert.equal(after,10_000); if (fail) throw new Error('busy');
    return through>=16_000?['late-notice']:[];
  },slug=>notices.push(slug),()=>time);
  time=16_000; assert.throws(watch); fail=false; time=17_000; watch();
  assert.deepEqual(notices,['late-notice']);
});
