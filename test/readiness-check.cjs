// Isolated extension UI with fake Chrome and HTTP, no service, account or network required.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const extension = path.join(__dirname, '..', 'extension');

async function run() {
  const browser = await chromium.launch({channel: process.env.PLAYWRIGHT_CHANNEL});
  try {
    const errors = [];
    const page = await browser.newPage({viewport: {width: 320, height: 640}});
    page.setDefaultTimeout(3000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      errors.push('Unexpected network request ' + route.request().url());
      return route.abort();
    });
    async function open(saved = {}, withChrome = true) {
      await page.goto('about:blank');
      await page.setContent('<button id="open-settings">设置</button><section class="settings" id="settings" hidden></section>');
      await page.addStyleTag({path: path.join(extension, 'panel.css')});
      await page.evaluate(({saved, withChrome}) => {
        window.RadarLocal = {paired: async () => true, request: (url, opts) => window.fetch(url, opts)};
        window.API = 'http://127.0.0.1:18793';
        const entry = document.querySelector('#open-settings');
        window.PanelHold = {
          hold() {entry.hidden = true;}, release() {entry.hidden = false;}, reconcileJudgeOff() {},
          serviceReady() { fixture.syncAttempts++; },
        };
        window.TrendsPanel = { invalidateConfig() {} };
        window.fixture = {
          saved, requests: [], checked: [], syncAttempts: 0, online: false, app: 'keyword-site-radar', version: '0.3.0',
          tab: 'https://app.ahrefs.com/site-explorer/refdomains?target=private.example',
          denied: 'https://new.web.cafe/*',
          state: { v: 1, rev: 0, gateway: {enabled: true, state: 'ready', needsModel: 'test-model', keySet: true},
            typesafe: {enabled: false, state: 'disabled'}, dataforseo: {enabled: true, state: 'missing'} },
        };
        window.chrome = withChrome ? {
          runtime: { id: 'extension-test', getManifest: () => ({version: '0.3.0'}) },
          storage: {local: { get: async () => fixture.saved, set: async data => Object.assign(fixture.saved, data) }},
          permissions: { contains: async ({origins}) => {
            fixture.checked.push(origins[0]);
            if (origins[0] === 'https://sem.3ue.co/*') throw Error('unknown');
            return origins[0] !== fixture.denied;
          }},
          tabs: { query: async () => [{ url: fixture.tab }] },
        } : {};
        window.fetch = async (url, init) => {
          const route = new URL(url);
          fixture.requests.push({origin: route.origin, path: route.pathname, redirect: init.redirect, method: init.method});
          if (!fixture.online) throw Error('offline');
          const reply = data => ({ok: true, status: 200, json: async () => structuredClone(data)});
          if (route.pathname === '/health') return reply({ok: true, app: fixture.app, version: fixture.version});
          if (route.pathname === '/settings/api/state') {
            if (fixture.delayState) await new Promise(resolve => { fixture.finishState = resolve; });
            return reply(fixture.state);
          }
          if (route.pathname === '/settings/api/check') return reply({result: 'ok', models: ['test-model']});
          if (route.pathname === '/settings/api/save') {
            const { provider, enabled, rev } = JSON.parse(init.body);
            if (rev !== fixture.state.rev) return {...reply({error: 'stale'}), status: 409};
            Object.assign(fixture.state[provider], { enabled, state: enabled ? 'ready' : 'disabled' });
            fixture.state.rev++;
            return reply({ok: true, state: fixture.state});
          }
          throw Error('Unexpected request');
        };
      }, {saved, withChrome});
      await page.addScriptTag({path: path.join(extension, 'settings.js')});
      return page.evaluate(() => window.SettingsReady);
    }

    assert.equal(await open(), true, 'First run must open settings even offline');
    const setup = page.locator('[data-readiness]');
    const retry = setup.getByRole('button', {name: '重新检查'});
    await setup.getByText('python3 manage.py start').waitFor();
    await page.getByRole('button', {name: '开始使用'}).waitFor();
    assert.equal(await page.locator('form').count(), 0);
    assert.match(await setup.innerText(), /当前页.*Ahrefs/);
    assert.doesNotMatch(await setup.innerText(), /private\.example|已登录|会员有效/);
    assert.match(await setup.locator('[data-site="new.web.cafe"]').innerText(), /未允许/);
    assert.match(await setup.locator('[data-site="sem.3ue.co"]').innerText(), /未知/);
    assert.match(await setup.locator('[data-site="app.ahrefs.com"]').innerText(), /已允许/);
    assert.match(await setup.locator('[data-site="app.ahrefs.com"]').innerText(), /英文/);
    assert.match(await setup.innerText(), /会员|订阅/);
    assert.match(await setup.locator('[data-local-access]').innerText(), /已允许/);
    assert.deepEqual(await page.evaluate(() => fixture.checked.sort()), [
      'http://127.0.0.1:18793/*', 'https://app.ahrefs.com/*', 'https://new.web.cafe/*', 'https://sem.3ue.co/*',
      'https://sim.3ue.co/*', 'https://trends.google.com/*',
    ]);
    assert.equal(await page.locator('#settings').evaluate(el => el.scrollWidth > el.clientWidth), false);
    if (process.env.READINESS_SCREENSHOTS) {
      await page.screenshot({ path: path.join(process.env.READINESS_SCREENSHOTS, 'onboarding-offline.png') });
    }
    await page.evaluate(() => {fixture.denied = 'http://127.0.0.1:18793/*';});
    await retry.click();
    await setup.locator('[data-local-access]').filter({ hasText: '未允许' }).waitFor();
    assert.match(await setup.innerText(), /网站访问权限/);
    await page.evaluate(() => Object.assign(fixture, {online: true, version: '0.2.1', tab: 'https://sim.3ue.co/'}));
    await retry.click();
    await setup.getByText('python3 manage.py restart').waitFor();
    assert.match(await setup.innerText(), /当前页.*sim\.3ue\.co/i);
    assert.match(await setup.innerText(), /0\.2\.1.*0\.3\.0|0\.3\.0.*0\.2\.1/);
    assert.equal(await page.locator('form').count(), 0);
    assert.equal(await page.evaluate(() => fixture.syncAttempts), 0, 'offline or incompatible service cannot receive pending words');
    await page.evaluate(() => Object.assign(fixture, {version: '0.3.0', denied: '', tab: undefined}));
    await retry.click();
    const gateway = page.locator('[data-provider=gateway]');
    await gateway.waitFor();
    assert.equal(await page.evaluate(() => fixture.syncAttempts), 1, 'rechecking a recovered service retries pending word sync');
    assert.match(await page.locator('[data-provider=typesafe]').innerText(), /打开.*首次拉取.*增量更新.*全库核对.*自动.*TypeSafe.*费用/);
    assert.match(await setup.locator('[data-site="new.web.cafe"]').innerText(), /已允许/);
    assert.match(await setup.innerText(), /当前页.*未知/);
    assert.match(await setup.innerText(), /本机服务.*已连接/);
    assert.match(await setup.innerText(), /需求说明.*已配置/);
    assert.match(await setup.innerText(), /域名建议.*未配置/);
    assert.match(await setup.innerText(), /DataForSEO.*未配置/);
    assert.match(await setup.innerText(), /TypeSafe.*已停用/);
    assert.match(await setup.innerText(), /费用|计费/);
    assert.equal(await page.locator('form').count(), 3);
    assert.equal(await page.locator('#settings').evaluate(el => el.scrollWidth > el.clientWidth), false);
    if (process.env.READINESS_SCREENSHOTS) {
      await page.emulateMedia({colorScheme: 'dark'});
      await page.screenshot({ path: path.join(process.env.READINESS_SCREENSHOTS, 'onboarding-ready.png') });
    }
    assert.ok(await page.evaluate(() => fixture.requests.every(r =>
      r.origin === API && r.redirect === 'error' &&
      (r.path === '/health' && r.method === 'GET' || r.path === '/settings/api/state' && r.method === 'POST'))));

    const secret = gateway.locator('input[type=password]');
    assert.equal(await secret.getAttribute('placeholder'), '已设置，留空不改');
    await secret.fill('draft-secret');
    await retry.click();
    await retry.waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-readiness] button').disabled);
    assert.equal(await secret.inputValue(), 'draft-secret', 'rechecking must not discard drafts');
    await page.evaluate(() => {fixture.app = 'another-service';});
    await gateway.locator('[data-check]').click();
    await gateway.locator('[data-result][data-error]').waitFor();
    assert.ok(await page.evaluate(() => !fixture.requests.some(r => r.path.endsWith('/check'))));
    await gateway.locator('[type=submit]').click();
    await gateway.locator('[data-result][data-error]').waitFor();
    assert.ok(await page.evaluate(() => !fixture.requests.some(r => r.path.endsWith('/save'))));
    await page.evaluate(() => {fixture.app = 'keyword-site-radar';});
    await gateway.locator('[data-check]').click();
    await gateway.getByText(/可用模型 1 个/).waitFor();
    await page.evaluate(() => {fixture.state.rev++;});
    await gateway.locator('[type=submit]').click();
    await gateway.getByText('设置已在另一侧栏更改').waitFor();
    await gateway.locator('[data-reload]').click();
    await gateway.waitFor();
    assert.equal(await secret.inputValue(), '', 'explicitly reloading should clear the stale draft');
    await gateway.locator('input[type=checkbox]').uncheck();
    await gateway.locator('[type=submit]').click();
    await gateway.getByText('已保存，下次请求生效').waitFor();
    assert.match(await setup.innerText(), /需求说明.*已停用/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#settings').isHidden(), true);
    const saved = await page.evaluate(() => fixture.saved);
    assert.equal(await open(saved), false, 'Dismissal survives reopening the extension');
    assert.equal(await page.locator('#settings').isHidden(), true);
    await page.click('#open-settings');
    await setup.getByText('python3 manage.py start').waitFor();
    await page.evaluate(() => Object.assign(fixture, {online: true, delayState: true}));
    await retry.click();
    await page.waitForFunction(() => !!fixture.finishState);
    await page.locator('[data-return]').click();
    await page.evaluate(() => fixture.finishState());
    await page.waitForFunction(() => fixture.syncAttempts === 1);
    assert.equal(await page.locator('#settings').isHidden(), true, 'late recovery keeps dismissed settings closed');
    assert.equal(await open({}, false), false);
    await page.click('#open-settings');
    await setup.getByText('python3 manage.py start').waitFor();
    assert.match(await setup.locator('[data-local-access]').innerText(), /未知/);
    assert.deepEqual(errors, []);
    console.log('PASS offline onboarding, source permissions, version mismatch, provider settings, draft and credential protection, first-run dismissal');
  } finally {
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
