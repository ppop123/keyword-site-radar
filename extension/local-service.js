// 在发送词表或设置之前核对本机服务所属的配对。代码和配对码分别留在源码目录与个人配置中。
const RadarLocal = (() => {
  const name = 'radar-extension-code-v1';
  const failure = () => Object.assign(new Error('请在插件设置中配对本机服务'), {pairing: true});
  async function matches(code, health) {
    if (!/^[a-f0-9]{32}$/.test(code || '') || health?.ok !== true ||
        health.app !== 'keyword-site-radar' || health.version !== chrome.runtime.getManifest().version) return false;
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
    return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2,'0')).join('') === health.extensionId;
  }
  async function inspect(origin) {
    const result = await fetch(origin + '/health', {method:'GET', cache:'no-store',
      redirect:'error', signal:AbortSignal.timeout(3500)});
    return result.ok ? result.json().catch(() => null) : null;
  }
  async function paired(health) {
    const key = (await chrome.storage.local.get(name))[name];
    return await matches(key, health) ? key : null;
  }
  async function pair(origin, code) {
    if (!await matches(code, await inspect(origin))) throw failure();
    await chrome.storage.local.set({[name]:code});
  }
  async function request(url, options) {
    const origin = new URL(url).origin;
    const code = await paired(await inspect(origin));
    if (!code) throw failure();
    const result = await fetch(url, {...options, redirect:'error',
      headers:{...options.headers,'X-Radar-Key':code}});
    if (result.status === 401) throw failure();
    return result;
  }
  return {paired, pair, request};
})();
