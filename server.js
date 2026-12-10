const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const trains = [
  { id: 'CS101', name: 'Coastline Express', departure: '09:15', arrival: '10:40' },
  { id: 'CS205', name: 'Harbour Limited', departure: '11:30', arrival: '13:05' },
];
const scenarios = ['normal', 'slow', 'missing-reference'];
const holds = new Map();
const ttl = 5 * 60_000;
const slowMs = Number(process.env.SLOW_HOLD_MS || 3200);
const css = readFileSync(join(__dirname, 'public', 'style.css'));
const steps = ['Search', 'Select train', 'Hold seat', 'Confirm'];

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}
function write(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type + '; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}
const json = (res, status, body) => write(res, status, 'application/json', JSON.stringify(body));
const field = (name, value) => `<input type="hidden" name="${name}" value="${value}">`;
const form = (url, fields, id, label) => `<form method="post" action="${url}">${fields}<button id="${id}">${label}</button></form>`;

function page(res, step, title, content, scenario = 'normal', status = 200) {
  const progress = steps.map((label, index) => `<li${index === step ? ' aria-current="step"' : ''}>${label}</li>`).join('');
  write(res, status, 'text/html', `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | Coastline Rail</title>
    <link rel="stylesheet" href="/style.css"></head><body><header><a href="/">Coastline Rail</a><span>Synthetic monitoring lab</span></header>
    <main><div class="route"><span>Harbour Central</span><span class="rail" aria-hidden="true"></span><span>Bay Junction</span></div>
    <ol aria-label="Booking progress">${progress}</ol><section><h1>${title}</h1>${content}</section>
    <footer>Fictional routes and reservations. Scenario <strong>${scenario}</strong>.</footer></main></body></html>`);
}

async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= 4096) chunks.push(chunk);
  }
  if (size > 4096) throw httpError(413, 'Request body is too large.');
  const raw = Buffer.concat(chunks).toString();
  if (req.headers['content-type']?.startsWith('application/json')) {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'Expected a JSON object.');
    return parsed;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}
function prune() {
  const now = Date.now();
  for (const [id, hold] of holds) if (hold.expires <= now) holds.delete(id);
}
async function holdSeat(trainId, scenario) {
  const train = trains.find(train => train.id === trainId);
  if (!train || !scenarios.includes(scenario)) throw httpError(400, 'Choose a valid train and scenario.');
  if (scenario === 'slow') await delay(slowMs);
  prune();
  if (holds.size >= 500) throw httpError(503, 'The lab is busy. Try again shortly.');
  const id = randomUUID();
  const hold = { id, trainId, scenario, expires: Date.now() + ttl };
  holds.set(id, hold);
  return hold;
}
function getHold(id) {
  prune();
  const hold = holds.get(id);
  if (!hold) throw httpError(404, 'This reservation has expired or is unavailable.');
  return hold;
}
function confirm(id) {
  const hold = getHold(id);
  hold.confirmed = true;
  hold.reference ??= 'CR-' + hold.id.slice(0, 8).toUpperCase();
  return { status: 'confirmed', ...(hold.scenario !== 'missing-reference' && { reference: hold.reference }) };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const route = req.method + ' ' + path;
  const scenario = url.searchParams.get('scenario') ?? 'normal';
  const isApi = path.startsWith('/api/');
  try {
    switch (route) {
      case 'GET /health': return json(res, 200, { status: 'ok' });
      case 'GET /style.css': return write(res, 200, 'text/css', css);
      case 'GET /':
        if (!scenarios.includes(scenario)) throw httpError(400, 'Unknown scenario.');
        return page(res, 0, 'Find your train', `<p>Choose a scenario, then find a departure for this fictional route.</p>
          <form action="/search"><label for="scenario">Lab scenario</label><select id="scenario" name="scenario">
          ${scenarios.map((value, i) => `<option value="${value}"${value === scenario ? ' selected' : ''}>${['Normal booking','Slow seat hold','Missing booking reference'][i]}</option>`).join('')}
          </select><button id="find-trains">Find trains</button></form>`, scenario);
      case 'GET /search':
        if (!scenarios.includes(scenario)) throw httpError(400, 'Unknown scenario.');
        return page(res, 1, 'Choose a departure', `<div class="departures">${trains.map(train =>
          `<article><div><h2>${train.name}</h2><p>${train.departure} – ${train.arrival}</p></div>
          ${form('/hold', field('trainId', train.id) + field('scenario', scenario), 'hold-' + train.id, 'Hold a seat')}</article>`
        ).join('')}</div>`, scenario);
      case 'GET /api/trains': return json(res, 200, { trains });
      case 'POST /hold':
      case 'POST /api/holds': {
        const input = await body(req);
        const hold = await holdSeat(input.trainId, input.scenario ?? 'normal');
        if (isApi) return json(res, 201, { holdId: hold.id, trainId: hold.trainId });
        return page(res, 2, 'Seat held', '<p>Seat A12 is held for five minutes.</p>' +
          form('/confirm', field('holdId', hold.id), 'confirm-booking', 'Confirm booking'), hold.scenario);
      }
      case 'POST /confirm':
      case 'POST /api/confirm': {
        const input = await body(req);
        const hold = getHold(input.holdId);
        const result = confirm(hold.id);
        if (isApi) return json(res, 200, result);
        return page(res, 3, 'Reservation confirmed', `<div class="receipt">${result.reference
          ? `<p>Booking reference <strong id="booking-reference">${result.reference}</strong></p>`
          : '<p>The response contains no booking reference.</p>'}</div>` +
          form('/release', field('holdId', hold.id), 'release-booking', 'Release test reservation'), hold.scenario);
      }
      case 'POST /release':
      case 'POST /api/release': {
        const input = await body(req);
        if (typeof input.holdId !== 'string') throw httpError(400, 'A reservation ID is required.');
        holds.delete(input.holdId);
        return isApi ? json(res, 200, { status: 'released' })
          : page(res, 3, 'Reservation released', '<p id="reservation-released">Your test seat is available again.</p><a href="/">Start another booking</a>');
      }
      default: throw httpError(404, 'Route not found.');
    }
  } catch (error) {
    if (res.destroyed) return;
    const status = error.status || (error instanceof SyntaxError ? 400 : 500);
    if (status === 500) console.error(error);
    const message = status >= 500 ? 'Try again shortly.' : (
      error instanceof SyntaxError ? 'Invalid JSON request.' : error.message
    );
    if (isApi) return json(res, status, { error: message });
    page(res, 0, 'Unable to continue', `<p>${message}</p><a href="/">Start over</a>`, 'normal', status);
  }
});
server.listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1',
  () => console.log('Train booking ready on port ' + server.address().port));
