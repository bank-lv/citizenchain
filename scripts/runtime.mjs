// 编译并核对本轮 Runtime WASM，正式产物和测试夹具共用编译流程。

import {copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
  openSync, closeSync, fstatSync, readSync, constants as fileConstants} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {zstdDecompressSync} from 'node:zlib';
import {homedir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {X509Certificate} from 'node:crypto';
import {request as httpsRequest} from 'node:https';
import * as cfg from './config.mjs';
import {checkWork, checkTools, platformCargoEnvironment, runBuildProcess} from './build.mjs';

const root = realpathSync(resolve(import.meta.dirname, '..'));
const maximumVersion = 0xffffffff;
const maximumWasm = 50 * 1024 * 1024; // 沿用 SDK 解压边界，不增加生产链业务限制。
const compressedPrefix = Buffer.from([82, 188, 83, 118, 70, 219, 142, 5]);
const fail = message => { throw Error(message); };
// 编译钩子唯一实现，只写入本轮临时输入，不修改Runtime源码。
const runtimeBuildHook = `#[cfg(feature = "std")]
fn main() { substrate_wasm_builder::WasmBuilder::build_using_defaults(); }
#[cfg(not(feature = "std"))]
fn main() {}
`;
const hash = value => typeof value === 'string' && value.length === 66 && /^0x[0-9a-f]{64}$/u.test(value);
function version(value) {
  if (!Number.isInteger(value) || value < 0 || value > maximumVersion) fail('Runtime版本必须是u32整数');
  return value;
}

export function nextRuntimeVersion(current) {
  const spec = version(current.specVersion), transaction = version(current.transactionVersion);
  if (spec === maximumVersion || transaction === maximumVersion) fail('Runtime版本加1溢出');
  return {specVersion: spec + 1, transactionVersion: transaction + 1};
}

// 本机现有RPC入口只归Runtime文件；不是新增配置项，也不交给GitHub连接。
const localRpc = 'https://127.0.0.1:9944';
const certificateName = 'rpc-certificate.hex', maximumRpcBytes = 64 * 1024;
const certificateFiles = {lstatSync, realpathSync, openSync, closeSync, fstatSync, readSync};

// 固定读取当前macOS正式节点的公开交付，不搜索开发目录、不新增环境或配置项。
function runtimeCertificateDirectory() {
  if (process.platform !== 'darwin') fail('本机公开证书取数入口仅适用于macOS正式节点');
  return join(homedir(), 'Library/Application Support/gmb');
}

function inspectCertificateAcl(path, privatePath) {
  const output = execFileSync('/bin/ls', ['-lde', path], {env: {LC_ALL: 'C'}, encoding: 'utf8',
    maxBuffer: maximumRpcBytes, timeout: 2500, stdio: ['ignore', 'pipe', 'pipe']});
  const readOnly = /^(read|list|execute|search|readattr|readextattr|readsecurity|synchronize)$/u;
  for (const line of output.trimEnd().split('\n').slice(1)) {
    const entry = /^\s*\d+: (?:user|group):.+ (allow|deny) ([a-z_,]+)$/u.exec(line);
    if (privatePath || !entry || entry[1] === 'allow' && !entry[2].split(',').every(value => readOnly.test(value))) fail('公开证书路径ACL无效');
  }
}

export function readRuntimeCertificate(directory = runtimeCertificateDirectory(), {files = certificateFiles, inspectAcl = inspectCertificateAcl} = {}) {
  if (!isAbsolute(directory) || files.realpathSync(directory) !== directory ||
      !fileConstants.O_NOFOLLOW || !fileConstants.O_NONBLOCK) fail('公开证书目录或文件系统无效');
  const uid = process.geteuid();
  for (let path = directory;; path = dirname(path)) {
    const stat = files.lstatSync(path);
    const own = path === directory;
    if (!stat.isDirectory() || ![0, uid].includes(stat.uid) || stat.mode & 0o022 ||
        own && (stat.uid !== uid || (stat.mode & 0o7777) !== 0o700)) fail('公开证书目录权限无效');
    inspectAcl(path, own);
    if (dirname(path) === path) break;
  }
  const path = join(directory, certificateName);
  const fd = files.openSync(path, fileConstants.O_RDONLY | fileConstants.O_NOFOLLOW | fileConstants.O_NONBLOCK);
  try {
    const stat = files.fstatSync(fd, {bigint: true});
    if (!stat.isFile() || stat.uid !== BigInt(uid) || (stat.mode & 0o7777n) !== 0o600n ||
        stat.nlink !== 1n || stat.size < 2n || stat.size > BigInt(maximumRpcBytes)) fail('公开证书文件权限或大小无效');
    inspectAcl(path, true);
    const bytes = Buffer.alloc(Number(stat.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = files.readSync(fd, bytes, size, bytes.length - size, size);
      if (!count) break;
      size += count;
    }
    const current = files.lstatSync(path, {bigint: true});
    if (size !== Number(stat.size) || ['dev', 'ino', 'mtimeNs', 'ctimeNs'].some(key => current[key] !== stat[key])) fail('公开证书读取期间已变化');
    const hex = bytes.subarray(0, size).toString('latin1');
    if (!/^(?:[a-f0-9]{2})+$/u.test(hex)) fail('公开证书不是DER十六进制');
    const der = Buffer.from(hex, 'hex'), certificate = new X509Certificate(der);
    if (!certificate.raw.equals(der)) fail('公开证书只能包含一张完整X.509');
    return certificate.toString();
  } finally { files.closeSync(fd); }
}

export function runtimeVersion(value) {
  if (typeof value !== 'string' || value.trim() !== value || !/^(0|[1-9][0-9]*)$/u.test(value)
      || Number(value) > maximumVersion) fail('Runtime版本必须是规范u32十进制整数');
  return value;
}

function frozenGenesis() {
  const frozen = readFileSync(join(root, 'runtime/primitives/src/genesis.rs'), 'utf8')
    .match(/pub const GENESIS_HASH:\s*\[u8;\s*32\]\s*=\s*hex_literal::hex!\("([a-f0-9]{64})"\)/u);
  if (!frozen) fail('无法读取既有冻结链身份');
  return '0x' + frozen[1];
}

// 只接收本轮读取的五个字段；Runner校验快照，不把目标减1冒充实际基线。
export function parseRuntimeBase(input, expectedGenesis = frozenGenesis()) {
  let base;
  try { base = typeof input === 'string' ? JSON.parse(input) : input; }
  catch { fail('Runtime基线不是有效JSON'); }
  if (!base || typeof base !== 'object' || Array.isArray(base)
      || Object.keys(base).sort().join(',') !== 'blockHash,genesisHash,specName,specVersion,transactionVersion'
      || !hash(expectedGenesis) || base.genesisHash !== expectedGenesis || !hash(base.blockHash)
      || base.specName !== cfg.product.id) fail('Runtime基线字段或冻结链身份不符');
  return {base, target: nextRuntimeVersion(base)};
}

// 仅生成临时编译输入。限定 VERSION 内两个数字字面量，不能替换业务代码或其它常量。
export function patchRuntimeVersion(source, target) {
  version(target.specVersion); version(target.transactionVersion);
  const declaration = /pub const VERSION:\s*RuntimeVersion\s*=\s*RuntimeVersion\s*\{[\s\S]*?\n\};/gu;
  const matches = [...source.matchAll(declaration)];
  if (matches.length !== 1) fail('Runtime VERSION声明必须唯一');
  let body = matches[0][0];
  for (const [field, value] of [['spec_version', target.specVersion], ['transaction_version', target.transactionVersion]]) {
    const pattern = new RegExp('(\\b' + field + '\\s*:\\s*)[0-9]+(\\s*,)', 'gu');
    if ([...body.matchAll(pattern)].length !== 1) fail('Runtime版本字段必须是唯一数字字面量');
    body = body.replace(pattern, (_, prefix, suffix) => prefix + value + suffix);
  }
  return source.slice(0, matches[0].index) + body + source.slice(matches[0].index + matches[0][0].length);
}

// 读取实际产物的 runtime_version 自定义段，不执行候选代码，不以文件名或Tag推断版本。
export function readRuntimeWasmVersion(input) {
  let bytes = Buffer.from(input);
  if (!bytes.length || bytes.length > maximumWasm) fail('Runtime WASM大小无效');
  if (bytes.subarray(0, 8).equals(compressedPrefix)) {
    bytes = zstdDecompressSync(bytes.subarray(8), {maxOutputLength: maximumWasm});
  }
  const sections = WebAssembly.Module.customSections(new WebAssembly.Module(bytes), 'runtime_version');
  if (sections.length !== 1) fail('WASM必须包含唯一Runtime版本段');
  bytes = Buffer.from(sections[0]);
  let at = 0;
  const take = length => {
    if (!Number.isSafeInteger(length) || length < 0 || at + length > bytes.length) fail('Runtime版本段越界');
    const value = bytes.subarray(at, at + length); at += length; return value;
  };
  const u32 = () => take(4).readUInt32LE();
  const compact = () => {
    const first = take(1)[0], mode = first & 3;
    if (mode === 0) return first >> 2;
    if (mode === 1) {
      const value = (first + take(1)[0] * 256) >>> 2;
      if (value < 64) fail('Runtime长度编码非规范'); return value;
    }
    if (mode === 2) {
      const tail = take(3), value = Math.floor((first + tail[0] * 256 + tail[1] * 65536 + tail[2] * 16777216) / 4);
      if (value < 16384) fail('Runtime长度编码非规范'); return value;
    }
    if ((first >> 2) !== 0) fail('Runtime长度超过u32');
    const value = u32(); if (value < 2 ** 30) fail('Runtime长度编码非规范'); return value;
  };
  const text = () => new TextDecoder('utf-8', {fatal: true}).decode(take(compact()));
  const specName = text(); text(); u32(); // impl_name、authoring_version保持原字节，不参与加号。
  const specVersion = u32(); u32(); // impl_version。
  take(compact() * 12); // SCALE ApisVec；自定义段通常为空，API声明另有官方段。
  const transactionVersion = u32(); take(1); // system_version。
  if (at !== bytes.length || specName !== cfg.product.id) fail('Runtime版本段或链名称不符');
  return {specName, specVersion, transactionVersion};
}

export function verifyRuntimeWasm(input, target) {
  const actual = readRuntimeWasmVersion(input);
  if (actual.specVersion !== version(target.specVersion) || actual.transactionVersion !== version(target.transactionVersion)) fail('实际WASM版本与本轮目标不符');
  return actual;
}

export async function rpcRequest(endpoint, method, params, {certificate, httpsImpl = httpsRequest} = {}) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' ||
      url.username || url.password || url.hash || url.search || !certificate) fail('Runtime RPC 需要本机回环 HTTPS 和公开证书');
  const body = JSON.stringify({jsonrpc: '2.0', id: 1, method, params});
  return new Promise((accept, reject) => {
    const request = httpsImpl(url, {method: 'POST', agent: false, ca: certificate,
      signal: AbortSignal.timeout(15000), headers: {'content-type': 'application/json'}}, async response => {
      try {
        if (response.statusCode !== 200) fail('Runtime RPC HTTP 响应无效');
        const parts = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > maximumRpcBytes) fail('Runtime RPC 响应过大');
          parts.push(chunk);
        }
        const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (value?.jsonrpc !== '2.0' || value.id !== 1 || value.error || !Object.hasOwn(value, 'result')) fail('Runtime RPC 返回错误');
        accept(value.result);
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    request.end(body);
  });
}

export async function fetchRuntimeBase(rpc, expectedGenesis) {
  if (!hash(expectedGenesis)) fail('冻结创世身份无效');
  const genesisHash = await rpc('chain_getBlockHash', [0]);
  if (genesisHash !== expectedGenesis) fail('Runtime构建连接的链身份不符');
  const blockHash = await rpc('chain_getFinalizedHead', []);
  if (!hash(blockHash)) fail('Runtime finalized区块无效');
  const value = await rpc('state_getRuntimeVersion', [blockHash]);
  if (value?.specName !== cfg.product.id) fail('链上Runtime名称不符');
  const specVersion = version(value.specVersion), transactionVersion = version(value.transactionVersion);
  return {genesisHash, blockHash, specName: value.specName, specVersion, transactionVersion};
}

// 只在本机派发前读取一次证书并固定到本轮三个RPC；导入不读文件，Runner仅消费版本基线。
export async function readRuntimeTarget(endpoint = localRpc, {request, readCertificate = readRuntimeCertificate, httpsImpl = httpsRequest} = {}) {
  const certificate = request ? undefined : readCertificate();
  const send = request || ((url, method, params) => rpcRequest(url, method, params, {certificate, httpsImpl}));
  const rpc = async(method, params) => {
    try { return await send(endpoint, method, params); }
    catch { fail('无法读取本机Runtime RPC，请确认节点运行及现有可信连接可用'); }
  };
  const base = await fetchRuntimeBase(rpc, frozenGenesis());
  return {base, target: nextRuntimeVersion(base)};
}

// 本机按钮所需的输入由产品自身准备；通用调度只转发这份数据。
export async function automationInputs({readTarget = readRuntimeTarget,
  readRevision = () => execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim()} = {}) {
  const {base, target} = await readTarget();
  return {version: String(target.specVersion), transaction_version: String(target.transactionVersion),
    runtime_base: JSON.stringify(base), source_sha: readRevision()};
}

export function assertRuntimeTarget(target, spec, transaction) {
  if (target.specVersion !== Number(runtimeVersion(spec)) || target.transactionVersion !== Number(runtimeVersion(transaction))) {
    fail('Runtime基线与候选输入不一致，禁止使用错误名称编译或发布');
  }
  return target;
}

// WASM编译使用整数双版本和固定输出目录；GitHub身份归工作流。
export function assertRuntimeWork(work, env = process.env) {
  if (env.PLATFORM !== 'wasm' || work !== join(root, 'target/build/wasm')) fail('Runtime编译平台或输出目录无效');
  runtimeVersion(env.CITIZENCHAIN_RELEASE_VERSION);
  runtimeVersion(env.CITIZENCHAIN_RUNTIME_TRANSACTION_VERSION);
  return checkWork(work);
}

// 只复制Git已跟踪的普通文件；产物、凭据、node_modules和临时现场不进入编译输入。
export function copyRuntimeSource(project, destination, files) {
  mkdirSync(destination);
  for (const name of files) {
    const path = resolve(project, name), within = relative(project, path);
    if (!within || within.startsWith('..') || isAbsolute(within) || /^(?:target|\.git|node_modules)(?:[\\/]|$)/u.test(within)
        || realpathSync(path) !== path || !lstatSync(path).isFile()) fail('Runtime编译输入不是仓库普通文件');
    const output = join(destination, within); mkdirSync(dirname(output), {recursive: true}); copyFileSync(path, output);
  }
}

function sourceVersions(source) {
  const body = source.match(/pub const VERSION:[\s\S]*?\n\};/u)?.[0];
  const read = field => version(Number(body?.match(new RegExp(field + ':\\s*([0-9]+)', 'u'))?.[1]));
  return {specVersion: read('spec_version'), transactionVersion: read('transaction_version')};
}

async function compileWasm({work, directory, platform, environment, run, target, operation = false, accept}) {
  const source = join(directory, 'source');
  const retain = join(work, '.retain-runtime-work');
  if (existsSync(retain)) fail('Runtime工具退出未确认，保留现场');
  const env = platformCargoEnvironment(platform, work, environment);
  env.CARGO_TARGET_DIR = checkWork(resolve(environment.CARGO_TARGET_DIR || env.CARGO_TARGET_DIR));
  delete env.SKIP_WASM_BUILD;
  let copied = false;
  const invoke = async (command, args, cwd = root, options) => {
    try { return await run(command, args, env, cwd, options); }
    catch (error) {
      if (error.retainWork) writeFileSync(retain, 'Runtime工具退出未确认');
      throw error;
    }
  };
  const cargo = args => invoke(env.CARGO, ['--config', join(source, 'config.toml'), ...args], source);
  const revision = async () => (await invoke('git', ['rev-parse', 'HEAD'], root, {capture: true})).stdout.trim();
  const clean = () => invoke('git', ['diff', '--quiet', 'HEAD', '--', 'runtime', 'crates', 'Cargo.toml', 'Cargo.lock', 'config.toml']);
  try {
    await checkTools(env, (command, args) => invoke(command, args, root, {capture: true}));
    const sha = await revision();
    if (!/^[0-9a-f]{40}$/u.test(sha) || environment.CITIZENCHAIN_SOURCE_SHA && sha !== environment.CITIZENCHAIN_SOURCE_SHA) fail('Runtime源码提交不符');
    await clean();
    if (existsSync(source)) fail('Runtime源码现场已存在');
    const {stdout} = await invoke('git', ['ls-files', '-z'], root, {capture: true});
    copied = true;
    copyRuntimeSource(root, source, stdout.split('\0').filter(Boolean));
    const input = join(source, 'runtime/src/lib.rs'), hook = join(source, 'runtime/build.rs');
    const original = readFileSync(input, 'utf8');
    const expected = target ? patchRuntimeVersion(original, target) : original;
    if (target) writeFileSync(input, expected);
    writeFileSync(hook, runtimeBuildHook);
    env.CITIZENCHAIN_SOURCE_ROOT = source;
    await cargo(['build', '--locked', '--release', '-p', 'runtime', '--no-default-features', '--features', operation ? 'std,operation' : 'std']);
    const output = join(env.CARGO_TARGET_DIR, 'release/wbuild/runtime');
    const check = name => {
      const file = join(output, name);
      if (!lstatSync(file).isFile()) fail('Runtime产物不是普通文件');
      verifyRuntimeWasm(readFileSync(file), target ?? sourceVersions(original));
      return file;
    };
    if (readFileSync(input, 'utf8') !== expected || await revision() !== sha) fail('Runtime编译输入已变化');
    await clean();
    return await accept({check, cargo, env, hook, source});
  } finally {
    if (copied && !existsSync(retain)) rmSync(source, {recursive: true, force: true});
  }
}

export async function prepareTestRuntime({platform, work, runtimeBase, environment = process.env, run = runBuildProcess}) {
  const declared = cfg.product.platforms[platform];
  if (!declared || platform === 'wasm' || process.platform !== declared.host || process.arch !== declared.arch) fail('测试Runtime构建宿主不符');
  checkWork(work);
  const target = runtimeBase === undefined ? undefined : parseRuntimeBase(runtimeBase).target;
  const directory = join(work, 'runtime');
  mkdirSync(directory);
  try {
    return await compileWasm({work, directory, platform, environment, run, target, accept({check}) {
      const wasm = check('runtime.wasm'), output = join(directory, 'runtime.wasm');
      copyFileSync(wasm, output);
      return output;
    }});
  } catch (error) {
    if (!existsSync(join(work, '.retain-runtime-work'))) rmSync(directory, {recursive: true, force: true});
    throw error;
  }
}

async function build(action) {
  if (!['build', 'build-operation'].includes(action)) fail('Runtime入口仅接受build或build-operation');
  const platform = 'wasm', work = join(root, 'target/build/wasm');
  assertRuntimeWork(work);
  const {host, arch, files} = cfg.product.platforms[platform];
  if (process.platform !== host || process.arch !== arch) fail('Runtime构建宿主不符');
  const environment = process.env;
  const {target} = parseRuntimeBase(environment.CITIZENCHAIN_RUNTIME_BASE);
  assertRuntimeTarget(target, environment.CITIZENCHAIN_RELEASE_VERSION, environment.CITIZENCHAIN_RUNTIME_TRANSACTION_VERSION);
  const artifact = join(work, 'artifact'), lock = join(work, '.runtime-lock');
  mkdirSync(work, {recursive: true});
  mkdirSync(lock);
  try {
    if (existsSync(artifact)) fail('Runtime产物已存在');
    await compileWasm({work, directory: work, platform, environment, run: runBuildProcess, target,
      operation: action === 'build-operation', async accept({check, cargo, env, hook, source}) {
        const outputs = files.map(check);
        copyFileSync(join(root, 'runtime/build.rs'), hook);
        env.WASM_FILE = outputs[files.indexOf('runtime.wasm')];
        env.SKIP_WASM_BUILD = '1';
        env.CITIZENCHAIN_SOURCE_ROOT = root;
        const {version} = JSON.parse(readFileSync(join(source, 'node/tauri.conf.json'), 'utf8'));
        env.CITIZENCHAIN_RELEASE_VERSION = version;
        env.TAURI_CONFIG = JSON.stringify({version, build: {beforeBuildCommand: null, frontendDist: join(source, 'node/frontend')}});
        await cargo(['clean', '--release', '--locked', '-p', 'revive-dev-runtime', '-p', 'substrate-test-runtime', '-p', 'frame-storage-access-test-runtime']);
        await cargo(['test', '--locked', '--release', '-p', 'node', '--lib', '--features', 'runtime-tests', 'ethereum::tests::', '--', '--test-threads=1']);
        delete env.SKIP_WASM_BUILD;
        await cargo(['test', '--locked', '--release', '-p', 'sc-consensus-grandpa', '--lib']);
        mkdirSync(artifact);
        for (const [index, name] of files.entries()) copyFileSync(outputs[index], join(artifact, name));
      }});
    console.log('完整Runtime产物：' + artifact);
  } finally {
    if (!existsSync(join(work, '.retain-runtime-work'))) rmSync(lock, {recursive: true, force: true});
  }
}

export function cleanWork(env = process.env) {
  const work = join(root, 'target/build/wasm');
  assertRuntimeWork(work, env);
  if (env.CITIZENCHAIN_WORK_DIR !== work || ['.runtime-lock', '.retain-runtime-work'].some(name => existsSync(join(work, name)))) fail('Runtime现场正在使用或身份不符');
  rmSync(work, {recursive: true, force: true});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) fail('Runtime只接受一个动作参数');
  build(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
