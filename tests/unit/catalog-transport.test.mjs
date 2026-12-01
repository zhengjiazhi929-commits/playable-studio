import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogFetcher } from '../../capabilities/models/catalog-transport.mjs';

const origin = 'https://gateway.example:8443';
const env = {
  STUDIO_CATALOG_ROUTE_ORIGIN: origin,
  STUDIO_CATALOG_ROUTE_INTERFACE: 'en0',
  STUDIO_CATALOG_DOH_URL: 'https://resolver.example/dns-query',
};
const headers = { authorization: 'Bearer fixture-only' };
const signal = new AbortController().signal;
const maxBytes = 2 * 1024 * 1024;
const mock = (body, status = 200, type = 'application/json', oversized = false) => ({
  bytes: Buffer.from(body + '\n' + type + '\n' + status), oversized,
});

test('ordinary fetch remains in use unless the HTTPS origin, port and both routing settings match', () => {
  for (const url of ['https://gateway.example', origin.replace('gateway.', 'sub.gateway.'), origin.replace('https:', 'http:')])
    assert.equal(catalogFetcher(url, env, maxBytes), fetch);
  for (const key of Object.keys(env)) assert.equal(catalogFetcher(origin, { ...env, [key]: '' }, maxBytes), fetch);
  assert.equal(catalogFetcher(origin, { ...env, STUDIO_CATALOG_ROUTE_ORIGIN: origin + '/other' }, maxBytes), fetch);
});

test('unauthenticated DoH probe is reused across catalog paths with origin, TLS and destination port pinned', async () => {
  const calls = [];
  const read = catalogFetcher(origin, env, maxBytes, async (args, input, timeout) => {
    assert.equal(timeout, signal);
    calls.push({ args, input });
    if (args.includes('--doh-url')) return { bytes: Buffer.from('2001:db8::27') };
    return args.at(-1).endsWith('/v1/models') ? mock('{"models":["one"]}') : mock('ignored', 404, 'text/html');
  });
  assert.equal((await read(origin + '/models', { headers, signal })).status, 404);
  const response = await read(origin + '/v1/models', { headers, signal });
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { models: ['one'] });
  assert.equal(calls.length, 3);
  for (const { args } of calls) {
    assert.equal(args[0], '--disable');
    assert.equal(args[args.indexOf('--noproxy') + 1], '*');
    assert.equal(args[args.indexOf('--proto') + 1], '=https');
    assert.equal(args[args.indexOf('--interface') + 1], 'en0');
    assert.ok(args.includes('--no-location'));
    assert.ok(!args.includes('--insecure'));
    assert.ok(args.every(arg => !arg.includes('fixture-only')));
  }
  assert.equal(calls[0].input, undefined);
  assert.ok(!calls[0].args.includes('--header'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--doh-url') + 1], env.STUDIO_CATALOG_DOH_URL);
  for (const { args, input } of calls.slice(1)) {
    assert.ok(!args.includes('--doh-url'));
    assert.equal(args[args.indexOf('--resolve') + 1], 'gateway.example:8443:[2001:db8::27]');
    assert.ok(args.includes('@-'));
    assert.equal(input, 'Authorization: Bearer fixture-only\n');
  }
});

test('bad DNS reply, cross-origin use and insecure DoH never invoke an authenticated request', async () => {
  const inputs = [];
  const curl = async (args, input) => { inputs.push(input); return { bytes: Buffer.from('not-an-ip') }; };
  const read = catalogFetcher(origin, env, maxBytes, curl);
  await assert.rejects(read('https://elsewhere.example/v1/models', { headers, signal }));
  for (const resolver of ['http://resolver.example', 'https://user:pass@resolver.example', 'https://resolver.example/?token=test'])
    await assert.rejects(catalogFetcher(origin, { ...env, STUDIO_CATALOG_DOH_URL: resolver }, maxBytes, curl)(
      origin + '/models', { headers, signal }));
  await assert.rejects(read(origin + '/models', { headers, signal }));
  assert.deepEqual(inputs, [undefined]);
});

test('routed transport preserves upstream HTTP statuses and prevents successful oversized catalogs', async () => {
  let outcome;
  const read = catalogFetcher(origin, env, 32, async args =>
    args.includes('--doh-url') ? { bytes: Buffer.from('192.0.2.1') } : outcome);
  for (const status of [204, 301, 401, 403, 404, 405, 429, 503, 504]) {
    outcome = mock('untrusted upstream message', status);
    const response = await read(origin + '/models', { headers, signal });
    assert.equal(response.status, status);
    assert.equal(await response.text(), '');
  }
  for (const oversized of [mock('x'.repeat(33)), mock('partial', 200, 'application/json', true)]) {
    outcome = oversized;
    await assert.rejects(read(origin + '/models', { headers, signal }), e => e.status === 502 && e.message.includes('2 MB'));
  }
});
