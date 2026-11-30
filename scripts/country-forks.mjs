// 各国源码 Fork 的检查、创建和快进同步；不修改国别配置或创世资料。
import { readFileSync, appendFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const slug = value => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value) && value.length <= 39;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);

export function validateConfig(config) {
  if (config.upstream !== 'crcfrcn/citizenchain' || config.branch !== 'main' || config.maintainer !== 'VoyagerRhett'
    || config.registry?.repository !== 'crcfrcn/cc58' || !sha(config.registry.commit) || config.registry.path !== 'cc58-registry.json'
    || !Array.isArray(config.countries) || config.countries.length !== 194) throw Error('国家 Fork 配置不完整');
  const codes = new Set(), organizations = new Set();
  for (const row of config.countries) {
    if (!/^[A-Z]{2}$/u.test(row.countryCode) || row.countryCode === 'CN' || !slug(row.organization)
      || row.repository !== 'citizenchain' || row.organization === 'crcfrcn'
      || codes.has(row.countryCode) || organizations.has(row.organization)) throw Error('国家或目标组织重复／无效');
    codes.add(row.countryCode); organizations.add(row.organization);
  }
  return config;
}

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function gh(method, path, body) {
  const args = ['api', '--method', method, path, '-H', 'X-GitHub-Api-Version: 2026-03-10'];
  if (body !== undefined) args.push('--input', '-');
  const result = spawnSync('gh', args, { encoding: 'utf8', input: body === undefined ? undefined : JSON.stringify(body), maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const status = Number(/HTTP (\d{3})/u.exec(result.stderr)?.[1] || 0);
    throw new ApiError(status, result.stderr.trim().slice(0, 300));
  }
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
}

async function request(method, path, body, token) {
  if (!token) return gh(method, path, body);
  for (let attempt = 0; ; attempt++) {
    const response = await fetch('https://api.github.com/' + path, {
      method, headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2026-03-10', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (response.ok) return data;
    const rateLimited = response.status === 429 || response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'));
    const wait = Number(response.headers.get('retry-after') || attempt + 1);
    if (attempt < 2 && wait <= 30 && (rateLimited || response.status >= 500)) { await delay(wait * 1000); continue; }
    throw new ApiError(response.status, `${method} ${path}: ${data?.message || response.statusText}`);
  }
}

function appAuthentication() {
  const id = process.env.COUNTRY_FORKS_APP_ID, key = process.env.COUNTRY_FORKS_APP_PRIVATE_KEY;
  if (!id || !key) throw Error('未配置 COUNTRY_FORKS_APP_ID 和 COUNTRY_FORKS_APP_PRIVATE_KEY');
  let cached, expires = 0;
  const jwt = () => {
    const now = Math.floor(Date.now() / 1000);
    if (!cached || now >= expires - 60) {
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
      expires = now + 480;
      const value = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iat: now - 60, exp: expires, iss: id });
      cached = value + '.' + sign('RSA-SHA256', Buffer.from(value), key).toString('base64url');
    }
    return cached;
  };
  return async country => {
    const installation = await request('GET', `repos/${country.organization}/${country.repository}/installation`, undefined, jwt());
    if (installation.account?.login?.toLowerCase() !== country.organization) throw Error('GitHub App 安装组织不符');
    const access = await request('POST', `app/installations/${installation.id}/access_tokens`, {
      repositories: [country.repository], permissions: { contents: 'write', workflows: 'write' },
    }, jwt());
    if (!access.token) throw Error('GitHub App 未返回安装令牌');
    return access.token;
  };
}

export async function syncFork(country, config, upstreamSha, api, write = false) {
  const repository = `${country.organization}/${country.repository}`;
  const info = await api('GET', `repos/${repository}`);
  if (!info.fork || info.parent?.full_name !== config.upstream || info.default_branch !== config.branch
    || info.owner?.login?.toLowerCase() !== country.organization) throw Error(`${repository} 不是配置中的直接 Fork`);
  const path = `repos/${repository}/git/ref/heads/${config.branch}`;
  const ref = await api('GET', path);
  if (ref.object.sha === upstreamSha) return { status: 'current', sha: upstreamSha };
  const comparison = await api('GET', `repos/${repository}/compare/${ref.object.sha}...${upstreamSha}`);
  if (comparison.status !== 'ahead' || comparison.behind_by !== 0) return { status: 'diverged', sha: ref.object.sha };
  if (!write) return { status: 'behind', sha: ref.object.sha };
  // force:false 让 GitHub 原子拒绝非快进更新，避免覆盖并发提交或本国改动。
  const updated = await api('PATCH', `repos/${repository}/git/refs/heads/${config.branch}`, { sha: upstreamSha, force: false });
  if (updated.object?.sha !== upstreamSha) throw Error(`${repository} 返回的同步提交不符`);
  const verified = await api('GET', path);
  if (verified.object.sha !== upstreamSha) throw Error(`${repository} 同步后提交校验失败`);
  return { status: 'synced', sha: upstreamSha };
}

async function fork(country, config, upstreamSha) {
  const member = await request('GET', `user/memberships/orgs/${country.organization}`);
  if (member.role !== 'admin' || member.state !== 'active') throw Error('当前账号不是目标组织所有者');
  const repository = `${country.organization}/${country.repository}`;
  try {
    await request('GET', `repos/${repository}`);
  } catch (error) {
    if (error.status !== 404) throw error;
    await request('POST', `repos/${config.upstream}/forks`, { organization: country.organization, name: country.repository, default_branch_only: true });
    for (let attempt = 0; attempt < 12; attempt++) {
      await delay(3000);
      try { await request('GET', `repos/${repository}`); break; } catch (pending) { if (pending.status !== 404) throw pending; }
    }
  }
  return syncFork(country, config, upstreamSha, request, true);
}

async function main([mode = 'check', selected]) {
  if (!['check', 'audit', 'fork', 'sync'].includes(mode) || selected && !/^[A-Z]{2}$/u.test(selected)) throw Error('用法：country-forks.mjs check|audit|fork|sync [国家码]');
  const config = validateConfig(JSON.parse(readFileSync(resolve(root, 'scripts/country-forks.json'), 'utf8')));
  const targets = selected ? config.countries.filter(row => row.countryCode === selected) : config.countries;
  if (!targets.length) throw Error('国家码不在目标清单中');
  if (mode === 'check') { console.log(`国家 Fork 映射有效：${config.countries.length} 个组织`); return; }
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY !== config.upstream) throw Error('仅允许在上游仓库运行同步控制器');
  if (mode === 'fork' && process.env.GITHUB_ACTIONS === 'true') throw Error('Fork 初始化仅由本机组织所有者执行');
  const useApp = mode === 'sync' && (process.env.GITHUB_ACTIONS === 'true' || process.env.COUNTRY_FORKS_APP_ID || process.env.COUNTRY_FORKS_APP_PRIVATE_KEY);
  const tokenFor = useApp ? appAuthentication() : null;
  if (!useApp && ['fork', 'sync'].includes(mode)) {
    const user = await request('GET', 'user');
    if (user.login !== config.maintainer) throw Error('当前账号不是配置中的维护者');
  }
  const upstream = await request('GET', `repos/${config.upstream}/git/ref/heads/${config.branch}`);
  const upstreamSha = upstream.object?.sha;
  if (!sha(upstreamSha)) throw Error('上游提交无效');
  const results = [];
  for (const country of targets) {
    let token;
    try {
      token = tokenFor ? await tokenFor(country) : undefined;
      const api = (method, path, body) => request(method, path, body, token);
      const result = mode === 'fork' ? await fork(country, config, upstreamSha) : await syncFork(country, config, upstreamSha, api, mode === 'sync');
      results.push({ countryCode: country.countryCode, repository: `${country.organization}/${country.repository}`, ...result });
    } catch (error) {
      results.push({ countryCode: country.countryCode, repository: `${country.organization}/${country.repository}`, status: error.status === 404 ? 'missing' : 'error', message: error.message });
    } finally {
      if (token) { try { await request('DELETE', 'installation/token', undefined, token); } catch { /* 令牌仍会自动过期。 */ } }
    }
    console.log(JSON.stringify(results.at(-1)));
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [`## 国家 Fork 同步`, `上游：\`${config.upstream}@${upstreamSha}\``, '', '| 国家 | 仓库 | 结果 |', '|---|---|---|', ...results.map(r => `| ${r.countryCode} | ${r.repository} | ${r.status} |`)];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
  if (results.some(r => !['current', 'synced'].includes(r.status))) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
