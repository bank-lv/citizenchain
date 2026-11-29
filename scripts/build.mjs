// 编译节点并通过塔塔安装器或平台工作流交付。

import {createSecureContext} from 'node:tls';
import {spawnSync} from 'node:child_process';
import {chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, relative, resolve, sep, delimiter} from 'node:path';
import {fileURLToPath} from 'node:url';
import {product} from './config.mjs';

export function developmentTLS(certificate, privateKey) {
  if (!certificate || !privateKey) throw new Error('缺少TLS证书或私钥路径');
  try {
    const options = { cert: readFileSync(certificate), key: readFileSync(privateKey), minVersion: 'TLSv1.3' };
    createSecureContext(options);
    return options;
  } catch { throw new Error('TLS证书、私钥或配对无效'); }
}

const root = realpathSync(resolve(import.meta.dirname, '..'));
// 前端及其测试从 Rust 唯一定义注入定额费；不在脚本中维护第二份金额。
const flatFeeDeclaration = readFileSync(join(root, 'runtime/primitives/src/fee_policy.rs'), 'utf8')
  .match(/^pub const FLAT_FEE: u128 = ([0-9_]+);$/mu);
if (!flatFeeDeclaration) throw new Error('缺少唯一 FLAT_FEE 定义');
export const FLAT_FEE = Number(flatFeeDeclaration[1].replaceAll('_', ''));
if (!Number.isSafeInteger(FLAT_FEE) || FLAT_FEE <= 0) throw new Error('FLAT_FEE 必须为安全正整数分');
const fail = message => { throw Error(message); };
export function inside(parent, path, allowSame = false, paths = {relative, isAbsolute, sep}) {
  const value = paths.relative(parent, path);
  return (allowSame || value !== '') && value !== '..' && !value.startsWith('..' + paths.sep) && !paths.isAbsolute(value);
}
export function checkWork(work) {
  if (!isAbsolute(work || '') || resolve(work) !== work || !inside(join(root, 'target'), work)) fail('编译输出必须属于本产品 target');
  let parent = work;
  while (!existsSync(parent)) parent = dirname(parent);
  if (realpathSync(parent) !== parent || !lstatSync(parent).isDirectory()) fail('编译输出不能经过链接');
  return work;
}
// 编译只检查平台、版本和本轮输出目录；GitHub身份由工作流核对。
function buildVersion(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(value)
      || value.split('.').some(part => BigInt(part) >= 2n ** 64n)) fail('编译版本必须是规范X.Y.Z');
  return value;
}
export function assertBuildWork(work, platform) {
  if (!product.platforms[platform] || work !== join(root, 'target/build', platform)) fail('编译平台或输出目录无效');
  return checkWork(work);
}
// 只执行真实编译工具；继承输出或捕获模块 --describe 的有界公开结果。
export async function runBuildProcess(command, args, env, cwd, {capture = false, timeout, diagnostics = false} = {}) {
  const value = spawnSync(command, args, {env, cwd, shell: false, encoding: 'utf8',
    // 本机长编译诊断走同一公开日志流，避免安装器有界stderr仅留下前段而丢失最终错误。
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : diagnostics ? ['ignore', 'inherit', 1] : 'inherit', maxBuffer: 16 * 1024 * 1024, timeout});
  if (value.error || value.status !== 0 || value.signal) {
    const error = Error(`${basename(command)} 执行失败，退出码 ${value.status}`);
    // 信号、超时或输出管道异常不能证明后代工具已停止，调用方须保留其现场。
    error.retainWork = Boolean(value.signal || value.error && value.error.code !== 'ENOENT');
    throw error;
  }
  return {stdout: value.stdout || '', stderr: value.stderr || ''};
}
export async function checkTools(env, capture) {
  if (process.versions.node !== product.tools.node) fail('Node 版本不符合产品声明');
  if (!(await capture(env.CARGO, ['--version'])).stdout.startsWith('cargo ' + product.tools.rust + ' ')) fail('Rust 版本不符合产品声明');
  if (!env.PROTOC || (await capture(env.PROTOC, ['--version'])).stdout.trim() !== 'libprotoc ' + product.tools.protoc) fail('protoc 版本不符合产品声明');
}
export function nodeTools(node = process.execPath) {
  // 控制台内置Node不含npm；复用设备上同一声明版本的完整官方Node安装。
  const nodes = [node, ...String(process.env.PATH || '').split(delimiter).filter(isAbsolute).map(bin => join(bin, process.platform === 'win32' ? 'node.exe' : 'node')),
    join(process.env.HOME || '', '.nvm/versions/node/v' + product.tools.node + '/bin/node')];
  for (const candidate of [...new Set(nodes)]) {
    if (!isAbsolute(candidate) || !existsSync(candidate)) continue;
    const bin = dirname(realpathSync(candidate));
    const path = process.platform === 'win32' ? join(bin, 'node_modules/npm/bin/npm-cli.js') : join(bin, '../lib/node_modules/npm/bin/npm-cli.js');
    if (!existsSync(path)) continue;
    const version = spawnSync(candidate, ['--version'], {encoding: 'utf8'});
    if (version.status === 0 && version.stdout.trim() === 'v' + product.tools.node) return {node: realpathSync(candidate), npm: realpathSync(path)};
  }
  fail('缺少声明版本Node ' + product.tools.node + '随附的npm');
}
export function npmCLI(node = process.execPath) { return nodeTools(node).npm; }

// 浏览器与原生使用同一协议源码；WASM只在本轮独立现场构建，读取后立即清理。
export async function qrWasmDefinition(environment = process.env) {
  const parent = join(root, 'target/build'); mkdirSync(parent, {recursive: true});
  const work = mkdtempSync(join(parent, 'qr-'));
  try {
    await runBuildProcess(environment.CARGO || join(homedir(), '.cargo/bin/cargo'), [
      'build', '--locked', '--manifest-path', join(root, 'crates/protocol/Cargo.toml'),
      '--no-default-features', '--features', 'wasm', '--target', 'wasm32-unknown-unknown', '--lib', '--release',
    ], {...environment, CARGO_TARGET_DIR: work}, root);
    const bytes = readFileSync(join(work, 'wasm32-unknown-unknown/release/qr_protocol.wasm'));
    if (!bytes.subarray(0, 8).equals(Buffer.from([0,97,115,109,1,0,0,0]))) fail('二维码WASM无效');
    return JSON.stringify(bytes.toString('base64'));
  } finally { rmSync(work, {recursive: true, force: true}); }
}

// 随浏览器产物交付同一上游许可，避免独立模块丢失传输核心声明。
export function qrNoticePlugin() {
  return {name:'citizen-qr-notice', generateBundle(){
    this.emitFile({type:'asset',fileName:'NOTICE',source:readFileSync(join(root,'crates/protocol/NOTICE'))});
  }};
}

export function platformCargoEnvironment(platform, work, environment) {
  const env = {...environment, NODE: environment.NODE || process.execPath, CARGO: environment.CARGO || 'cargo', CARGO_INCREMENTAL: '1',
    CARGO_TARGET_DIR: join(work, 'cargo-target'), CITIZENCHAIN_SOURCE_ROOT: root, CITIZENCHAIN_WORK_DIR: work,
    CITIZENCHAIN_BUILD_PLATFORM: platform};
  for (const key of Object.keys(env)) if (key.startsWith('APPLE_') || /(?:^|_)(?:TOKEN|PASSWORD|PRIVATE_KEY|SECRET)$/u.test(key) || ['GH_TOKEN', 'GITHUB_TOKEN', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_TEST_CONTEXT', 'WASM_FILE', 'DOCS_RS', 'SKIP_WASM_BUILD'].includes(key) || /^SKIP_.+_WASM_BUILD$/u.test(key)) delete env[key];
  // 节点/模块不构建WASM，SDK依赖的WASM构建保持关闭。
  env.SKIP_WASM_BUILD = '1';
  // rust-lang/rust#157750：macOS 27 会拒绝 Rust 剥离调试信息后未对齐的过程宏 dylib。
  if (platform === 'macos') env.CARGO_PROFILE_RELEASE_STRIP = 'none';
  if(platform==='windows'){
    const searchPath=environment.PATH||environment.Path;
    for(const key of Object.keys(env))if(key.toUpperCase()==='PATH')delete env[key];
    env.PATH=(isAbsolute(env.OPENSSL_DIR||'')?join(env.OPENSSL_DIR,'bin')+delimiter:'')+searchPath;
  }
  return env;
}
export function stageWindowsOpenSsl(_resources, env, directories) {
  if(!isAbsolute(env.CITIZENCHAIN_VC_CRT_DIR||'')||!existsSync(join(env.CITIZENCHAIN_VC_CRT_DIR,'vcruntime140.dll')))fail('缺少官方x64可再分发CRT');
  for(const name of readdirSync(env.CITIZENCHAIN_VC_CRT_DIR).filter(name=>name.endsWith('.dll')))for(const directory of directories)copyFileSync(join(env.CITIZENCHAIN_VC_CRT_DIR,name),join(directory,name));
  if (!isAbsolute(env.OPENSSL_DIR || '')) fail('缺少 Windows OpenSSL 开发库');
  for (const name of ['libssl-3-x64.dll', 'libcrypto-3-x64.dll']) {
    const source = join(env.OPENSSL_DIR, 'bin', name), bytes = readFileSync(source), at = bytes.length >= 64 ? bytes.readUInt32LE(60) : -1;
    if (bytes.toString('ascii', 0, 2) !== 'MZ' || at < 0 || at > bytes.length - 24 || bytes.readUInt32LE(at) !== 0x4550 || bytes.readUInt16LE(at + 4) !== 0x8664) fail('OpenSSL DLL 架构无效');
    for (const directory of directories) copyFileSync(source, join(directory, name));
  }
}
// Node 25.2.1 的目录 cpSync 即使启用 dereference 仍会保留部分 dylib 链接。
// 显式解析官方 PostgreSQL 产物内的链接并复制文件，禁止越界与目录循环。
export function stagePostgresResources(source, destination) {
  const sourceRoot = realpathSync(source);
  function copy(path, output, ancestors = new Set()) {
    const resolved = realpathSync(path);
    if (!inside(sourceRoot, resolved, true)) fail('PostgreSQL运行资源链接越界');
    const info = lstatSync(resolved);
    if (info.isDirectory()) {
      if (ancestors.has(resolved)) fail('PostgreSQL运行资源存在目录循环');
      const parents = new Set([...ancestors, resolved]);
      mkdirSync(output, {recursive: true});
      for (const name of readdirSync(resolved)) copy(join(resolved, name), join(output, name), parents);
    } else if (info.isFile()) {
      copyFileSync(resolved, output);
    } else fail('PostgreSQL运行资源必须是普通文件或目录');
  }
  for (const name of ['bin', 'lib', 'share']) copy(join(sourceRoot, name), join(destination, name));
}
// Homebrew保留上游版本并附加发行标识；只接受完整版本，不能以19匹配19.0。
export function postgresVersion(output) {
  return /^postgres \(PostgreSQL\) (\d+\.\d+(?:\.\d+)?)(?: \(Homebrew\))?$/u.exec(output.trim())?.[1];
}
// 本机安装与macOS Workflow共用资源准备；已有准确版本优先，缺件才访问原官方来源。
export async function preparePostgres(work, environment, {run = runBuildProcess, candidates, cache = join(root, 'target/cache/macos', 'postgresql-' + product.tools.postgres)} = {}) {
  const version = product.tools.postgres;
  const invoke = (file, args, cwd = work) => run(file, args, environment, cwd, {capture: true});
  const complete = path => ['bin/postgres', 'bin/initdb', 'bin/pg_config', 'lib', 'share/postgresql/postgres.bki', 'COPYRIGHT'].every(name => existsSync(join(path, name)));
  const matches = async path => {
    if (!complete(path) || postgresVersion((await invoke(join(path, 'bin/postgres'), ['--version'])).stdout) !== version) return false;
    // 同版本还须可独立搬迁：模块和正文目录不能继续指向Homebrew等外部安装。
    const base = realpathSync(path);
    const directories = (await invoke(join(path, 'bin/pg_config'), ['--bindir', '--pkglibdir', '--sharedir'])).stdout.trim().split(/\r?\n/u);
    return directories.length === 3 && directories.every(directory => isAbsolute(directory) && existsSync(directory) && inside(base, realpathSync(directory)));
  };
  if (environment.CITIZENCHAIN_PG_DIST) {
    const specified = environment.CITIZENCHAIN_PG_DIST;
    if (!isAbsolute(specified) || !await matches(specified)) fail('指定PostgreSQL目录不完整、版本不符或不可独立搬迁');
    return realpathSync(specified);
  }
  const installed = candidates ?? [
    ...String(environment.PATH || '').split(delimiter).filter(isAbsolute).map(bin => dirname(bin)),
    '/opt/homebrew/opt/postgresql@' + version.split('.')[0],
    '/usr/local/opt/postgresql@' + version.split('.')[0],
  ];
  for (const path of [...new Set([...installed, cache])]) {
    if (await matches(path)) { process.stderr.write('复用PostgreSQL ' + version + '：' + path + '\n'); return realpathSync(path); }
  }
  if (existsSync(cache)) fail('PostgreSQL缓存已存在但不可复用，请检查后重试');
  mkdirSync(dirname(cache), {recursive: true});
  const lock = cache + '.lock';
  mkdirSync(lock); // 同一产品缓存只允许一个准备者，不能覆盖其它活动任务。
  let scratch;
  try {
    scratch = mkdtempSync(join(work, 'postgres-'));
    const archive = cache + '.tar.bz2';
    if (!existsSync(archive)) {
      const partial = join(scratch, 'postgres.tar.bz2');
      await invoke('/usr/bin/curl', ['--fail', '--location', '--proto', '=https', '--proto-redir', '=https', '--output', partial,
        'https://ftp.postgresql.org/pub/source/v' + version + '/postgresql-' + version + '.tar.bz2']);
      renameSync(partial, archive);
    }
    await invoke('/usr/bin/tar', ['-xjf', archive, '-C', scratch]);
    const source = join(scratch, 'postgresql-' + version), distribution = join(scratch, 'dist');
    // 固定资源目录，不让上游按临时路径中的postgres字样改变安装布局。
    await invoke(join(source, 'configure'), ['--prefix=' + distribution, '--datadir=' + join(distribution, 'share/postgresql'), '--without-readline', '--without-icu', '--without-zlib', '--with-openssl'], source);
    await invoke('/usr/bin/make', ['-j4'], source);
    await invoke('/usr/bin/make', ['install'], source);
    copyFileSync(join(source, 'COPYRIGHT'), join(distribution, 'COPYRIGHT'));
    // PostgreSQL 19的initdb也链接libpq；搬迁前修正本分发内部的临时安装路径。
    if (process.platform === 'darwin') await relocatePostgresLibraries(distribution, invoke);
    if (!await matches(distribution)) fail('新准备的PostgreSQL不完整或版本不符');
    if (existsSync(cache)) fail('PostgreSQL缓存已存在但不可复用，请检查后重试');
    renameSync(distribution, cache);
    return cache;
  } finally { if (scratch) rmSync(scratch, {recursive: true, force: true}); rmSync(lock, {recursive: true}); }
}
async function machO(file, invoke) {
  const bytes = readFileSync(file);
  if (bytes.length < 4 || ![0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(bytes.readUInt32LE())) return;
  const id = (await invoke('/usr/bin/otool', ['-D', file])).stdout.trim().split('\n')[1];
  const links = (await invoke('/usr/bin/otool', ['-L', file])).stdout.split('\n').slice(1)
    .flatMap(line => /^\s+(.+?) \(compatibility version /u.exec(line)?.slice(1) || [])
    .filter(link => link !== id);
  return {id, links, bytes};
}

async function relocatePostgresLibraries(distribution, invoke) {
  for (const file of walk(distribution)) {
    const binary = await machO(file, invoke);
    if (!binary) continue;
    const links = binary.links.filter(path => inside(distribution, path) && isAbsolute(path));
    for (const path of links) {
      if (!existsSync(path) || !inside(distribution, realpathSync(path))) fail('PostgreSQL内部动态库缺失或越界');
      await invoke('/usr/bin/install_name_tool', ['-change', path, '@loader_path/' + relative(dirname(file), path), file]);
    }
    const changeId = binary.id?.startsWith(distribution + sep);
    if (changeId) await invoke('/usr/bin/install_name_tool', ['-id', '@loader_path/' + basename(file), file]);
    if (changeId || links.length) await invoke('/usr/bin/codesign', ['--force', '--sign', '-', file]);
  }
}
function walk(path) {
  return readdirSync(path).flatMap(name => {
    const file = join(path, name), info = lstatSync(file);
    if (info.isSymbolicLink()) fail('打包运行资源不能带链接');
    return info.isDirectory() ? walk(file) : [file];
  });
}
function oneBundle(path, extension) {
  const files = readdirSync(path).filter(name => name.endsWith(extension));
  if (files.length !== 1) fail('本平台必须生成唯一完整安装包');
  return join(path, files[0]);
}
// 安装包必需的动态库按实际链接修正，仅处理本轮运行资源，不建立工具库存。
export async function macLibraries(resources, executable, env) {
  const shared = join(resources, 'postgres/macos/lib'), modules = join(resources, 'onchina-bin/modules'), queue = [...walk(resources), executable];
  const processed = new Set(), originals = new Map(), originalIds = new Map(), sources = new Map(), binaries = [];
  while (queue.length) {
    const file = queue.shift();
    if (processed.has(file)) continue;
    processed.add(file);
    const binary = await machO(file, (command, args) => runBuildProcess(command, args, env, root, {capture: true}));
    if (!binary) continue;
    const {id: ownId, links, bytes} = binary;
    const module = inside(modules, file) ? join(modules, relative(modules, file).split(sep)[0]) : undefined;
    const library = module ? join(module, 'lib') : shared;
    mkdirSync(library, {recursive: true});
    if (inside(library, file)) originals.set(file, bytes);
    if (file !== executable) binaries.push(file);
    if (!originalIds.has(file)) originalIds.set(file, ownId);
    for (const dependency of links) {
      if (dependency.startsWith('/usr/lib/') || dependency.startsWith('/System/Library/')) continue;
      let source = dependency;
      if (dependency.startsWith('@loader_path/')) {
        const resolved = resolve(dirname(file), dependency.slice(13));
        if (existsSync(resolved)) {
          if (!module || inside(module, resolved)) continue;
          source = resolved;
        } else {
          // 新复制的官方库仍可能引用原目录中的相邻库，按实际原件递归收齐后再改本轮副本。
          const original = sources.get(file);
          if (!original) fail('随包动态库缺失：' + file + ' -> ' + dependency);
          source = resolve(dirname(original), dependency.slice(13));
        }
      }
      const destination = join(library, basename(source));
      if (isAbsolute(source) && !existsSync(source) && existsSync(destination)) {
        // 原始分发搬迁后，内部库仍可带旧绝对安装名；只接受实际安装名完全相同的本分发库。
        if (!originalIds.has(destination)) originalIds.set(destination, (await runBuildProcess('/usr/bin/otool', ['-D', destination], env, root, {capture: true})).stdout.trim().split('\n')[1]);
        if (originalIds.get(destination) === dependency) source = destination;
      }
      if (!isAbsolute(source) || !existsSync(source)) fail('动态库来源无法明确定位：' + file + ' -> ' + dependency);
      if (!existsSync(destination)) {
        const original = realpathSync(source);
        copyFileSync(original, destination); sources.set(destination, original);
      } else if (realpathSync(source) !== realpathSync(destination) && sources.get(destination) !== realpathSync(source) && !(originals.get(destination) || readFileSync(destination)).equals(originals.get(realpathSync(source)) || readFileSync(realpathSync(source)))) fail('随包动态库重名冲突');
      queue.push(destination);
      const reference = file === executable ? '@executable_path/../Resources/postgres/macos/lib/' + basename(destination) : '@loader_path/' + relative(dirname(file), destination);
      await runBuildProcess('/usr/bin/install_name_tool', ['-change', dependency, reference, file], env, root, {capture: true});
    }
    if (ownId) await runBuildProcess('/usr/bin/install_name_tool', ['-id', '@loader_path/' + basename(file), file], env, root, {capture: true});
  }
  return binaries;
}
// 产品交付资源目标与自身权限；主App由通用签名器最后处理。
export function appleSigning(files, resources) {
  return [...files.map(file => ({path: 'Contents/Resources/' + relative(resources, file).split(sep).join('/'), entitlements: null})),
    {path: '.', entitlements: join(root, 'node/Entitlements.plist')}];
}
// 本机资源改写加载路径后必须重新临时签名；正式身份仍由安装器负责。
export async function signLocalResources(files, env, run = runBuildProcess) {
  for (const file of files) await run('/usr/bin/codesign', ['--force', '--sign', '-', file], env, root, {capture: true});
}
async function signResources(files, work, env) {
  const certificate = join(work, 'certificate.p12'), keychain = join(work, 'signing.keychain-db');
  if (!env.APPLE_CERTIFICATE || !env.APPLE_CERTIFICATE_PASSWORD) fail('缺少 Developer ID 签名材料');
  writeFileSync(certificate, Buffer.from(env.APPLE_CERTIFICATE, 'base64'), {mode: 0o600, flag: 'wx'});
  const security = args => runBuildProcess('/usr/bin/security', args, env, root, {capture: true});
  try {
    await security(['create-keychain', '-p', env.APPLE_CERTIFICATE_PASSWORD, keychain]);
    await security(['unlock-keychain', '-p', env.APPLE_CERTIFICATE_PASSWORD, keychain]);
    await security(['import', certificate, '-k', keychain, '-P', env.APPLE_CERTIFICATE_PASSWORD, '-T', '/usr/bin/codesign']);
    await security(['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', env.APPLE_CERTIFICATE_PASSWORD, keychain]);
    for (const file of files) await runBuildProcess('/usr/bin/codesign', ['--force', '--timestamp', '--options', 'runtime', '--keychain', keychain, '--sign', env.APPLE_SIGNING_IDENTITY, file], env, root, {capture: true});
  } finally {
    rmSync(certificate, {force: true});
    if (existsSync(keychain)) await security(['delete-keychain', keychain]);
  }
}

const installerSources = join(root, 'node/desktop/installer');

async function macSigningTeam(run) {
  const plist = join(root, 'node/Entitlements.plist');
  const team = (await run('/usr/bin/plutil', ['-extract', 'com\\.apple\\.developer\\.team-identifier', 'raw', '-o', '-', plist], {capture: true})).stdout.trim();
  if (!/^[A-Z0-9]{10}$/u.test(team)) fail('公民链签名团队无效');
  return team;
}

async function writeMacInstaller(app, identifier, title, version, run, team, payload) {
  const contents = join(app, 'Contents');
  mkdirSync(join(contents, 'MacOS'), {recursive: true});
  mkdirSync(join(contents, 'Resources'));
  copyFileSync(join(root, 'icons/icon.icns'), join(contents, 'Resources/icon.icns'));
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${identifier}</string>
<key>CFBundleExecutable</key><string>citizenchain-install</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleName</key><string>${title}</string>
<key>CFBundleDisplayName</key><string>${title}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleVersion</key><string>${version}</string>
<key>LSMinimumSystemVersion</key><string>11.0</string>
<key>CFBundleIconFile</key><string>icon.icns</string>
</dict></plist>`);
  // 编译器将同一签名团队写入安装器，生成文件不进入安装包。
  const scratch = mkdtempSync(join(dirname(app), 'installer-signing-'));
  try {
    const signing = join(scratch, 'Signing.swift');
    writeFileSync(signing, `enum InstallerSigning {
  static let team = ${JSON.stringify(team)}
  static let version = ${JSON.stringify(version)}
}\n`);
    const linker = [];
    if (payload) {
      if (basename(payload) !== 'citizenchain.app') fail('公民链内置应用名称不符');
      const archive = join(scratch, 'payload.tar');
      await run('/usr/bin/tar', ['-cf', archive, '-C', dirname(payload), basename(payload)]);
      for (const [section, file] of [['__cc_payload', archive], ['__cc_icon', join(root, 'icons/icon.icns')]]) {
        for (const arg of ['-sectcreate', '__DATA_CONST', section, file]) linker.push('-Xlinker', arg);
      }
    }
    await run('/usr/bin/xcrun', ['swiftc', '-O', '-target', 'arm64-apple-macos11.0',
      join(installerSources, 'macos.swift'), signing, ...linker, '-o', join(contents, 'MacOS/citizenchain-install')]);
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
}

async function stageMacInstaller(resources, version, run, team) {
  const helper = join(resources, 'installer/安装公民链.app');
  await writeMacInstaller(helper, 'macOS.citizenappchain.installer', '安装公民链', version, run, team);
  for (const locale of ['en', 'zh-Hans']) {
    const folder = join(resources, locale + '.lproj');
    mkdirSync(folder);
    copyFileSync(join(installerSources, 'InfoPlist.strings'), join(folder, 'InfoPlist.strings'));
  }
  return helper;
}

async function stageLinuxInstaller(resources, run) {
  const directory = join(resources, 'installer');
  mkdirSync(directory);
  const flags = (await run('pkg-config', ['--cflags', '--libs', 'gtk+-3.0'], {capture: true})).stdout.trim().split(/\s+/u);
  await run('cc', ['-O2', '-Wall', '-Wextra', join(installerSources, 'linux.c'),
    '-o', join(directory, 'citizenchain-install'), ...flags]);
  copyFileSync(join(root, 'icons/128x128.png'), join(directory, 'icon.png'));
  return directory;
}

async function macInstallerBundle(app, artifact, version, run, sign, team) {
  const installer = join(artifact, product.platforms.macos.output);
  const identifier = 'macOS.citizenappchain.installpackage';
  await writeMacInstaller(installer, identifier, product.title, version, run, team, app);
  await sign(installer);
  const requirement = '=anchor apple generic and identifier "' + identifier + '" and certificate leaf[subject.OU] = "' + team + '"';
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', requirement, installer]);
  return installer;
}

async function stageResources({platform, work, local, env, run}) {
  const {buildPreparedOnChina} = await import('./onchina.mjs');
  const modules = await buildPreparedOnChina({project: root, platform, work, environment: env, prepareDependencies: local});
  const resources = join(work, 'resources'), host = join(resources, 'onchina-bin');
  mkdirSync(host, {recursive: true});
  copyFileSync(join(root, 'crates/protocol/NOTICE'), join(resources, 'NOTICE'));
  copyFileSync(modules.host, join(host, basename(modules.host)));
  cpSync(modules.modules, join(host, 'modules'), {recursive: true});
  cpSync(modules.frontend, join(resources, 'onchina-frontend/dist'), {recursive: true});
  const windows = platform === 'windows', linux = platform.startsWith('linux-');
  const pg = join(resources, 'postgres', linux ? 'linux' : platform);
  const source = env.CITIZENCHAIN_PG_DIST, executable = name => windows ? name + '.exe' : name;
  if (!isAbsolute(source || '') || postgresVersion((await run(join(source, 'bin', executable('postgres')), ['--version'], {capture: true})).stdout) !== product.tools.postgres) fail('缺少正确版本的 PostgreSQL');
  stagePostgresResources(source, pg);
  for (const name of ['COPYRIGHT', 'LICENSE', 'license.txt']) {
    if (existsSync(join(source, name))) copyFileSync(join(source, name), join(pg, name));
  }
  if (windows) stageWindowsOpenSsl(resources, env, [resources, host, join(pg, 'bin')]);
  else for (const file of walk(resources)) chmodSync(file, lstatSync(file).mode & 0o111 ? 0o755 : 0o644);
  if (linux) {
    await stageLinuxInstaller(resources, run);
    for (const file of walk(pg)) {
      if (readFileSync(file).subarray(0, 4).equals(Buffer.from([127, 69, 76, 70]))) {
        await run('patchelf', ['--set-rpath', '$ORIGIN:$ORIGIN/..:$ORIGIN/../lib', file], {capture: true});
      }
    }
  }
  return {resources, pg, executable, modules: readdirSync(modules.modules)};
}

export async function buildPlatform(platform, {work = join(root, 'target/build', platform), local = false, environment = process.env, consume} = {}) {
  const declared = product.platforms[platform];
  if (!declared || platform === 'wasm' || process.platform !== declared.host || process.arch !== declared.arch) fail('必须在声明对应的原生平台编译');
  if (local) checkWork(work); else assertBuildWork(work, platform);
  mkdirSync(work, {recursive: true});
  const artifact = join(work, 'artifact');
  mkdirSync(artifact);
  const env = platformCargoEnvironment(platform, work, environment);
  const version = buildVersion(env.CITIZENCHAIN_RELEASE_VERSION);
  env.TAURI_CONFIG = JSON.stringify({...JSON.parse(env.TAURI_CONFIG || '{}'), version});
  const run = (command, args, options) => runBuildProcess(command, args, env, root, options);
  await checkTools(env, (command, args) => run(command, args, {capture: true}));
  const {resources, pg, executable, modules} = await stageResources({platform, work, local, env, run});
  env.CITIZENCHAIN_FRONTEND_DIST = join(work, 'node-frontend');
  const frontend = join(root, 'node/frontend');
  await runBuildProcess(env.NODE, [npmCLI(env.NODE), 'run', 'build'], env, frontend);
  const config = {version, build: {beforeBuildCommand: null, frontendDist: env.CITIZENCHAIN_FRONTEND_DIST},
    bundle: {resources: {[resources + sep]: '', [join(root, 'icons') + sep]: 'icons/', [join(root, 'onchina/platform/codes/china.sqlite')]: 'china.sqlite'}}};
  if (platform === 'windows') Object.assign(config, {productName: product.title, mainBinaryName: 'citizenchain'});
  const mac = platform === 'macos', team = mac ? await macSigningTeam(run) : undefined;
  const signingEnv = {...env, ...Object.fromEntries(Object.entries(environment).filter(([key]) => key.startsWith('APPLE_')))};
  if (mac && !local) {
    const {APPLE_PROFILE_BASE64, APPLE_SIGNING_IDENTITY, APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID} = signingEnv;
    if (!APPLE_PROFILE_BASE64 || !APPLE_SIGNING_IDENTITY || !APPLE_ID || !APPLE_PASSWORD || APPLE_TEAM_ID !== team) fail('缺少匹配的 macOS 签名、公证输入');
    const profile = join(work, 'embedded.provisionprofile');
    writeFileSync(profile, Buffer.from(APPLE_PROFILE_BASE64, 'base64'), {mode: 0o600, flag: 'wx'});
    config.bundle.macOS = {files: {'embedded.provisionprofile': profile}, hardenedRuntime: true, signingIdentity: APPLE_SIGNING_IDENTITY};
  }
  const tauri = (args, toolEnv = env) => runBuildProcess(env.NODE,
    [join(frontend, 'node_modules/@tauri-apps/cli/tauri.js'), ...args, '--config', JSON.stringify(config), '--ci',
      ...(args[0] === 'build' ? ['--', '--locked', '--config', join(root, 'config.toml')] : [])], toolEnv, join(root, 'node'), {diagnostics: local});
  await tauri(['build', '--no-bundle']);
  let signing;
  if (mac) {
    const files = await macLibraries(resources, join(env.CARGO_TARGET_DIR, 'release/citizenchain'), env);
    files.push(await stageMacInstaller(resources, version, run, team));
    signing = appleSigning(files, resources);
    if (local) {
      await signLocalResources(files, env);
      config.bundle.macOS = {hardenedRuntime: true, signingIdentity: null};
    } else {
      await signResources(files, work, signingEnv);
      rmSync(join(env.CARGO_TARGET_DIR, 'release/incremental'), {recursive: true, force: true});
    }
  }
  const probe = join(work, 'pg-probe');
  await runBuildProcess(join(pg, 'bin', executable('initdb')),
    ['-D', probe, '-U', 'citizenchain', '--auth-local=trust', '--auth-host=trust', '--encoding=UTF8', '--no-locale'],
    {...env, LC_ALL: 'C', LANG: 'C'}, root);
  for (const file of ['PG_VERSION', 'postgresql.conf']) if (!lstatSync(join(probe, file)).isFile()) fail('PostgreSQL初始化产物缺失');
  await tauri(['bundle', '--bundles', declared.bundle], mac && !local ? signingEnv : env);
  const bundle = oneBundle(join(env.CARGO_TARGET_DIR, 'release/bundle', mac ? 'macos' : declared.bundle), declared.extension);
  if (local) return consume({schema: 1, product_id: product.id, platform, work, artifact: bundle, tools: {}, signing});
  if (mac) {
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
    const {stderr} = await run('/usr/bin/codesign', ['-dv', '--verbose=4', bundle], {capture: true});
    if (!stderr.includes('Authority=' + signingEnv.APPLE_SIGNING_IDENTITY) || !stderr.includes('TeamIdentifier=' + team) || !/^Timestamp=/mu.test(stderr)) fail('App 签名身份、团队或时间戳不符');
    await run('/usr/bin/xcrun', ['stapler', 'validate', bundle]);
    await macInstallerBundle(bundle, artifact, version, run, file => signResources([file], work, signingEnv), team);
  } else {
    if (platform.startsWith('linux-')) {
      const architecture = (await run('dpkg-deb', ['--field', bundle, 'Architecture'], {capture: true})).stdout.trim();
      if (architecture !== (platform === 'linux-arm' ? 'arm64' : 'amd64')) fail('DEB 架构不符');
      const installed = join(work, 'installed');
      await run('dpkg-deb', ['--extract', bundle, installed]);
      const files = ['onchina-bin/onchina', 'onchina-frontend/dist/index.html', 'postgres/linux/bin/initdb', 'postgres/linux/bin/postgres', 'china.sqlite'];
      for (const id of modules) for (const file of ['onchina-' + id, 'frontend/module.js', 'frontend/module.css']) files.push(join('onchina-bin/modules', id, file));
      for (const file of files) if (!lstatSync(join(installed, 'usr/lib/citizenchain', file)).isFile()) fail('DEB 运行资源缺失：' + file);
    }
    const info = lstatSync(bundle);
    if (!info.isFile() || !info.size) fail('安装包为空或不是普通文件');
    copyFileSync(bundle, join(artifact, declared.output));
  }
  console.log('完整编译产物：' + artifact);
}

async function compileMac() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') fail('本机编译只支持 ARM64 macOS');
  const shared = join(homedir(), 'tataku'), parent = checkWork(join(root, 'target/build'));
  const developer = join(shared, 'Xcode.app/Contents/Developer');
  const clang = join(developer, 'Toolchains/XcodeDefault.xctoolchain/usr/lib');
  const openssl = join(shared, 'libraries/openssl'), tool = nodeTools(join(shared, 'bin/node'));
  const env = {...process.env, NODE: tool.node, CARGO: 'cargo', RUSTUP_TOOLCHAIN: product.tools.rust,
    CARGO_HOME: join(shared, 'rust/cargo'), RUSTUP_HOME: join(shared, 'rust/rustup'),
    DEVELOPER_DIR: developer, LIBCLANG_PATH: clang, DYLD_FALLBACK_LIBRARY_PATH: clang + ':/usr/lib',
    CARGO_NET_OFFLINE: 'true', GIT_ALLOW_PROTOCOL: 'file', PROTOC: process.env.PROTOC || 'protoc',
    CPPFLAGS: '-I' + join(openssl, 'include'), LDFLAGS: '-L' + join(openssl, 'lib'),
    PATH: [join(shared, 'bin'), '/opt/homebrew/bin', process.env.PATH].join(delimiter)};
  mkdirSync(parent, {recursive: true});
  const work = mkdtempSync(join(parent, 'local-'));
  let retain = false;
  try {
    env.CITIZENCHAIN_RELEASE_VERSION = JSON.parse(readFileSync(join(root, 'node/tauri.conf.json'), 'utf8')).version;
    env.CITIZENCHAIN_PG_DIST = await preparePostgres(work, env);
    await runBuildProcess(tool.node, [tool.npm, 'ci', '--install-links=false', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], env, join(root, 'node/frontend'));
    await buildPlatform('macos', {work, local: true, environment: env, async consume(receipt) {
      console.log('TATA_COMPILE ' + JSON.stringify(receipt));
      for await (const chunk of process.stdin) if (chunk.length) fail('编译消费通道只接受EOF');
    }});
  } catch (error) {
    retain = error.retainWork || process.env.CITIZENCHAIN_RETAIN_FAILED_BUILD === '1';
    throw error;
  } finally {
    if (!retain) rmSync(work, {recursive: true, force: true});
  }
}

async function main(args) {
  if (args.length === 2 && args[1] === 'macos') {
    if (args[0] === 'compile') return compileMac();
    if (args[0] === 'postgres') {
      console.log('CITIZENCHAIN_PG_DIST=' + await preparePostgres(process.env.RUNNER_TEMP || root, process.env));
      return;
    }
  }
  if (args.length === 1) return buildPlatform(args[0]);
  fail('用法：build.mjs compile macos | postgres macos | <平台>');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
