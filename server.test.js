const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

test('browser and API transactions, latency scenario, and invalid confirmation', { timeout: 15000 }, async t => {
  const app = spawn(process.execPath, ['server.js'], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', SLOW_HOLD_MS: '120' },
  });
  t.after(() => app.kill());
  const [stdout] = await Promise.race([
    once(app.stdout, 'data'),
    once(app, 'exit').then(([code]) => { throw new Error('Server exited: ' + code); }),
  ]);
  const base = 'http://127.0.0.1:' + /port (\d+)/.exec(String(stdout))[1];
  const post = (path, value) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const find = await fetch(base + '/api/trains');
  const trainId = (await find.json()).trains[0].id;
  const start = Date.now();
  const held = await post('/api/holds', { trainId, scenario: 'slow' });
  assert.equal(held.status, 201);
  assert.ok(Date.now() - start >= 110);
  const { holdId } = await held.json();
  const first = await (await post('/api/confirm', { holdId })).json();
  assert.match(first.reference, /^CR-[A-F0-9]{8}$/);
  assert.deepEqual(await (await post('/api/confirm', { holdId })).json(), first);
  assert.equal((await post('/api/release', { holdId })).status, 200);
  assert.equal((await post('/api/confirm', { holdId })).status, 404);
  const broken = await (await post('/api/holds', { trainId, scenario: 'missing-reference' })).json();
  const confirmation = await post('/api/confirm', { holdId: broken.holdId });
  assert.equal(confirmation.status, 200);
  assert.deepEqual(await confirmation.json(), { status: 'confirmed' });
  assert.equal((await post('/api/holds', null)).status, 400);

  assert.match(await (await fetch(base)).text(), /id="find-trains"/);
  assert.match(await (await fetch(base + '/search?scenario=normal')).text(), /id="hold-CS101"/);
  const heldPage = await (await post('/hold', { trainId, scenario: 'normal' })).text();
  assert.match(heldPage, /id="confirm-booking"/);
  const browserHoldId = /name="holdId" value="([^"]+)"/.exec(heldPage)[1];
  const confirmedPage = await (await post('/confirm', { holdId: browserHoldId })).text();
  assert.match(confirmedPage, /id="booking-reference"/);
  assert.match(confirmedPage, /id="release-booking"/);
  assert.match(await (await post('/release', { holdId: browserHoldId })).text(), /id="reservation-released"/);
});
