const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');
const id = '123456789012';
const url = `https://console.aws.amazon.com/sqs/?account=${id}#/queues/test`;
const settings = {
  enabled: true,
  portalUrl: 'company.awsapps.com',
  roleName: 'Developer',
  accountMappings: [{ keyword: '', accountId: id, roleName: 'Read Only' }],
};
const harness = (options = {}) => load({ worker: true, settings, ...options });
const redirect = (h, overrides = {}, sender = {}) =>
  h.message({ type: 'REDIRECT_WITH_ACCOUNT', tabId: 1, url, accountId: id, ...overrides }, sender);

test('automatic redirect encodes destination and honors account role', async () => {
  const h = harness();
  await h.navigate(url);
  assert.equal(h.navigations.length, 1);
  const portal = new URL(h.navigations[0].url);
  const params = new URLSearchParams(portal.hash.split('?')[1]);
  assert.equal(params.get('role_name'), 'Read Only');
  assert.equal(params.get('destination'), url);
});
test('SSO return and repeated loads keep their loop guard', async () => {
  const h = harness();
  await h.navigate(url);
  await h.navigate(url);
  await h.navigate(url);
  assert.equal(h.navigations.length, 1);
  const result = await h.message({ type: 'WAS_RECENTLY_REDIRECTED' }, { tab: { id: 1, url } });
  assert.equal(result.wasRedirected, true);
});
test('guard survives worker restart and applies only to its tab and resource', async () => {
  const first = harness();
  await first.navigate(url);
  const h = harness({ session: first.sessionData });
  await h.navigate(url);
  assert.equal(h.navigations.length, 0);
  await h.navigate(url, 2);
  await h.navigate(url.replace('test', 'another'), 1);
  assert.equal(h.navigations.length, 2);
});
test('manual switch can retry during the automatic loop guard', async () => {
  const h = harness();
  await h.navigate(url);
  assert.equal((await redirect(h)).success, true);
  assert.equal(h.navigations.length, 2);
});
test('navigation failure returns an error and removes its guard', async () => {
  const h = harness({ updateError: 'Tab was closed' });
  assert.equal((await redirect(h)).error, 'Tab was closed');
  assert.equal(Object.keys(h.sessionData.redirectLog).length, 0);
});
test('disabled and unconfigured extensions reject manual redirects and hide the banner', async () => {
  for (const config of [
    { ...settings, enabled: false },
    { ...settings, portalUrl: 'evil.test' },
  ]) {
    const h = harness({ settings: config });
    assert.equal((await redirect(h)).success, false);
    assert.equal(
      (await h.message({ type: 'SHOW_CHOOSER' }, { tab: { id: 1, url } })).available,
      false,
    );
    await h.navigate(url);
    assert.equal(h.navigations.length, 0);
  }
});
test('rejects invalid destinations and account IDs', async () => {
  const h = harness();
  for (const overrides of [
    { url: 'https://example.com/' },
    { accountId: '123' },
    { tabId: null },
  ]) {
    assert.equal((await redirect(h, overrides)).success, false);
  }
  assert.equal(h.navigations.length, 0);
});
test('content script can only redirect its own tab', async () => {
  const h = harness();
  await redirect(h, { tabId: 5 }, { tab: { id: 0 } });
  assert.equal(h.navigations[0].tabId, 0);
});
test('new-tab switch records guard before opening portal and leaves the source tab alone', async () => {
  const h = harness();
  await redirect(h, { newTab: true });
  assert.equal(h.created.length, 1);
  assert.equal(h.navigations[0].tabId, h.created[0].id);
  await h.navigate(url, h.created[0].id);
  assert.equal(h.navigations.length, 1);
});
test('ambiguous links prompt even when default fallback is set', async () => {
  const h = harness({
    settings: { ...settings, fallbackBehavior: 'default', defaultAccountId: id },
  });
  const ambiguous = url + '/210987654321/';
  await h.navigate(ambiguous);
  assert.equal(h.navigations.length, 0);
  const restarted = harness({ settings, session: h.sessionData });
  const result = await restarted.message(
    { type: 'SHOW_CHOOSER' },
    { tab: { id: 1, url: ambiguous } },
  );
  assert.equal(result.pending.detection.matchSource, 'ambiguous');
});
test('Do nothing suppresses the console chooser with or without a pending match', async () => {
  const h = harness({ settings: { ...settings, fallbackBehavior: 'ignore' } });
  const ambiguous = url + '/210987654321/';
  await h.navigate(ambiguous);
  for (const pageUrl of [ambiguous, 'https://console.aws.amazon.com/s3/']) {
    const response = await h.message({ type: 'SHOW_CHOOSER' }, { tab: { id: 1, url: pageUrl } });
    assert.equal(response.available, false);
  }
  assert.equal(h.navigations.length, 0);
  assert.equal((await redirect(h)).success, true);
});
test('stale prompts from earlier pages never appear on a new page', async () => {
  const h = harness({
    session: { 'pendingPrompt:1': { originalUrl: 'https://console.aws.amazon.com/old' } },
  });
  const result = await h.message({ type: 'SHOW_CHOOSER' }, { tab: { id: 1, url } });
  assert.equal(result.pending, null);
});
test('default fallback asks about conflicting roles regardless of mapping order', async () => {
  const mappings = [
    { accountId: id, roleName: 'ReadOnly' },
    { accountId: id, roleName: 'Admin' },
  ];
  const destination = 'https://console.aws.amazon.com/s3/';
  for (const accountMappings of [mappings, [...mappings].reverse()]) {
    const h = harness({
      settings: { ...settings, accountMappings, fallbackBehavior: 'default', defaultAccountId: id },
    });
    await h.navigate(destination);
    assert.equal(h.navigations.length, 0);
    const response = await h.message(
      { type: 'SHOW_CHOOSER' },
      { tab: { id: 1, url: destination } },
    );
    assert.equal(response.pending.detection.matchSource, 'ambiguous');
  }
});

test('default fallback keeps an unambiguous role override after reordering', async () => {
  const destination = 'https://console.aws.amazon.com/s3/';
  const mappings = [
    { accountId: '210987654321', roleName: 'Admin' },
    { accountId: id, roleName: 'ReadOnly' },
  ];
  for (const accountMappings of [mappings, [...mappings].reverse()]) {
    const h = harness({
      settings: { ...settings, accountMappings, fallbackBehavior: 'default', defaultAccountId: id },
    });
    await h.navigate(destination);
    const params = new URLSearchParams(new URL(h.navigations[0].url).hash.split('?')[1]);
    assert.equal(params.get('role_name'), 'ReadOnly');
  }
});

const signin = 'https://us-east-1.signin.aws.amazon.com';
const cliUrl =
  signin +
  '/v1/authorize?' +
  new URLSearchParams({
    client_id: 'arn:aws:signin:::devtools/cross-device',
    response_type: 'code',
    redirect_uri: signin + '/v1/sessions/confirmation',
    state: 'private-state',
  });

test('only AWS cross-device authorization with a matching callback can resume', () => {
  const { signInKind } = harness().api;
  assert.equal(signInKind(cliUrl), 'cli');
  assert.equal(signInKind('https://signin.aws.amazon.com/signin?redirect=example'), 'signin');
  for (const other of [
    cliUrl.replace('https:', 'http:'),
    cliUrl.replace('amazon.com', 'amazon.com.example.org'),
    cliUrl.replace('cross-device', 'another-client'),
    cliUrl.replace('confirmation', 'elsewhere'),
    cliUrl.replace('response_type=code', 'response_type=token'),
    cliUrl.replace('us-east-1', 'eu-west-1'),
  ])
    assert.equal(signInKind(other), null);
});

test('return is bound to the portal tab and original document, even across restarts', async () => {
  const h = harness();
  const source = { url: cliUrl, documentId: 'original' };
  h.chrome.webNavigation.getFrame = async () => source;
  assert.ok((await redirect(h, { newTab: true, resumeCli: true })).success);
  assert.ok(!JSON.stringify(h.writes).includes('private-state'));
  for (const reason of ['changed', 'paused', 'expired', 'closed', 'ok']) {
    const restarted = harness({ session: h.sessionData });
    const { chrome } = restarted;
    chrome.webNavigation.getFrame = async () =>
      reason === 'closed'
        ? null
        : { ...source, documentId: reason === 'changed' ? 'different' : 'original' };
    if (reason === 'paused') restarted.localData.settings.enabled = false;
    if (reason === 'expired') restarted.sessionData['cliReturn:99'].expires = 0;
    const loads = [];
    chrome.tabs.reload = async (id) => loads.push(id);
    chrome.tabs.get = async () => ({ active: false });
    const complete = (tabId, frameId = 0) =>
      chrome.webNavigation.onCompleted.emit({ tabId, frameId, url });
    await complete(45);
    await complete(99, 1);
    assert.deepEqual(loads, []);
    await complete(99);
    await complete(99);
    assert.deepEqual(loads, reason === 'ok' ? [1] : [], reason);
  }
});

test('failed portal navigation leaves no pending CLI return', async () => {
  const h = harness({ updateError: 'Navigation failed' });
  h.chrome.webNavigation.getFrame = async () => ({ url: cliUrl, documentId: 'original' });
  assert.equal((await redirect(h, { newTab: true, resumeCli: true })).success, false);
  assert.equal(h.sessionData['cliReturn:99'], undefined);
});

test('recognizes the regional CLI redirects and final global sign-in page', () => {
  const { signInKind } = harness().api;
  for (const path of ['/v1/sessions', '/oauth']) {
    assert.equal(signInKind(cliUrl.replace('/v1/authorize', path)), 'cli');
  }
  const landing = new URL(cliUrl);
  landing.hostname = 'signin.aws.amazon.com';
  landing.pathname = '/signin';
  landing.searchParams.delete('response_type');
  landing.searchParams.set('oauth_region', 'us-east-1');
  assert.equal(signInKind(landing.href), 'cli');
  landing.searchParams.set('oauth_region', 'eu-west-1');
  assert.notEqual(signInKind(landing.href), 'cli');
});

test('automatic return requires a matching CLI request, default account and unchanged tab', async () => {
  const start = cliUrl + '&code_challenge=test';
  const landing = new URL(start);
  landing.hostname = 'signin.aws.amazon.com';
  landing.pathname = '/signin';
  landing.searchParams.delete('response_type');
  landing.searchParams.set('oauth_region', 'us-east-1');
  for (const reason of ['prompt', 'mismatch', 'paused', 'away', 'ok']) {
    const h = harness({
      settings: {
        ...settings,
        fallbackBehavior: reason === 'prompt' ? 'prompt' : 'default',
        defaultAccountId: id,
        enabled: reason !== 'paused',
      },
    });
    const before = (url) =>
      h.chrome.webNavigation.onBeforeNavigate.emit({ tabId: 1, frameId: 0, url });
    const done = (tabId, url) =>
      h.chrome.webNavigation.onCompleted.emit({ tabId, frameId: 0, url });
    await before(start);
    const page =
      reason === 'mismatch' ? landing.href.replace('private-state', 'another-state') : landing.href;
    await before(page);
    await done(1, page);
    const opens = reason === 'ok' || reason === 'away';
    assert.equal(h.created.length, opens ? 1 : 0, reason);
    if (reason === 'away') await before('https://example.org/');
    h.chrome.tabs.get = async () => ({ active: true });
    await done(99, 'https://console.aws.amazon.com/');
    await done(99, 'https://console.aws.amazon.com/');
    assert.equal(
      h.navigations.filter((n) => n.url === start).length,
      reason === 'ok' ? 1 : 0,
      reason,
    );
    assert.ok(!JSON.stringify(h.writes).includes('private-state'));
  }
});

test('WebKit can report the initial CLI URL at completion or skip the first event', async () => {
  for (const path of ['/v1/authorize', '/v1/sessions', '/oauth']) {
    const h = harness({
      settings: { ...settings, fallbackBehavior: 'default', defaultAccountId: id },
    });
    const url = cliUrl.replace('/v1/authorize', path) + '&code_challenge=test';
    const done = () => h.chrome.webNavigation.onCompleted.emit({ tabId: 1, frameId: 0, url });
    await Promise.all([done(), done()]);
    assert.equal(h.created.length, 1, path);
    assert.ok(!JSON.stringify(h.writes).includes('private-state'));
  }
});
