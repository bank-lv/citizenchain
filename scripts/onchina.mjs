// 仅装配 Cargo 声明的宿主和模块。前端交给各工程锁定的 Vite 与 TypeScript。
import {cpSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {developmentTLS, inside, npmCLI, qrNoticePlugin, qrWasmDefinition, runBuildProcess, stageWindowsOpenSsl} from './build.mjs';

const root = resolve(import.meta.dirname, '..');
const manifest = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const requireFrom = dir => createRequire(join(dir, 'package.json'));
const load = (dir, name) => import(pathToFileURL(requireFrom(dir).resolve(name)).href);
const host = join(root, 'onchina/platformweb');

function typecheck(frontend) {
  const ts = requireFrom(frontend)('typescript');
  const files = ts.sys.readDirectory(frontend, ['.ts', '.tsx'], ['node_modules', 'build']);
  const options = ts.convertCompilerOptionsFromJson({target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler',
    strict: true, jsx: 'react-jsx', noEmit: true, skipLibCheck: true, types: ['node', 'vite/client']}, frontend);
  const compiler = ts.createCompilerHost(options.options);
  compiler.getCurrentDirectory = () => frontend;
  const errors = [...options.errors, ...ts.getPreEmitDiagnostics(ts.createProgram(files, options.options, compiler))];
  if (errors.length) throw Error(ts.formatDiagnosticsWithColorAndContext(errors, {
    getCanonicalFileName: name => name, getCurrentDirectory: () => frontend, getNewLine: () => '\n'}));
}

function moduleConfig(frontend, description) {
  const {id, version, interface_version, frontend_source, frontend_exports} = description;
  const entry = resolve(frontend, manifest(frontend).exports['./' + frontend_source]);
  if (!inside(frontend, entry) || !/^[a-z][a-z0-9_]*$/u.test(id) ||
      !frontend_exports.length || !frontend_exports.every(name => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/u.test(name))) throw Error('模块前端声明无效');
  const globals = Object.fromEntries(['react', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'antd', '@ant-design/icons', 'dayjs']
    .map(name => [name, 'OnChinaPlatform.' + name.replace(/^@/u, '').replace(/[-/]/gu, '_')]));
  const sdk = readFileSync(join(host, 'workspace/index.ts'), 'utf8');
  const mappings = new Map([...sdk.matchAll(/export \* as (\w+) from ["']([^"']+)["']/gu)]
    .filter(match => match[2].startsWith('.')).map(([, name, path]) => [resolve(host, 'workspace', path), name]));
  const pkg = manifest(host);
  for (const [name, path] of Object.entries(pkg.exports)) {
    if (typeof path !== 'string') continue;
    const binding = mappings.get(resolve(host, path).replace(/\.tsx?$/u, ''));
    if (binding) globals[pkg.name + name.slice(1)] = 'OnChinaPlatform.' + binding;
  }
  const metadata = {id, version, interface_version};
  const header = '/*onchina:' + JSON.stringify(metadata) + '*/';
  const virtual = '\0onchina-entry';
  const plugin = {name: 'onchina-module',
    resolveId(name) { if (name === 'onchina-entry') return virtual; },
    load(name) {
      if (name === virtual) return 'export {' + frontend_exports.join(',') + '} from ' + JSON.stringify(entry.replaceAll('\\', '/')) +
        '; export const __onchina=' + JSON.stringify(metadata);
    }};
  return {plugin, header, options: {external: Object.keys(globals), output: {globals,
    banner: header, footer: 'globalThis.OnChinaModules[' + JSON.stringify(id) + '] = OnChinaModule;'}}};
}

async function frontendConfig(frontend, dist, description, environment = process.env) {
  const common = {configFile: false, root: frontend, resolve: {dedupe: ['react', 'react-dom']},
    oxc: {jsx: {runtime: 'automatic'}}, build: {outDir: dist, emptyOutDir: true}};
  if (description) {
    const {plugin, options} = moduleConfig(frontend, description);
    return {...common, plugins: [plugin], build: {...common.build,
      lib: {entry: 'onchina-entry', name: 'OnChinaModule', formats: ['iife'], fileName: () => 'module.js', cssFileName: 'module'},
      rolldownOptions: options}};
  }
  return {...common, root: dirname(resolve(frontend, manifest(frontend).exports['./index.html'])), publicDir: false,
    plugins: [qrNoticePlugin()], define: {__CITIZEN_QR_WASM__: await qrWasmDefinition(environment)}};
}

export async function buildPreparedOnChina({project, platform, work, environment: env, prepareDependencies, selection}) {
  const run = (command, args, cwd = project, capture = false) => runBuildProcess(command, args, env, cwd, {capture});
  const cargo = ['--config', join(project, 'config.toml')];
  const {stdout} = await run(env.CARGO, [...cargo, 'metadata', '--locked', '--offline', '--no-deps', '--format-version', '1'], project, true);
  const targets = JSON.parse(stdout).packages.filter(pkg => pkg.metadata.onchina)
    .map(pkg => ({pkg, dir: resolve(dirname(pkg.manifest_path), pkg.metadata.onchina.frontend)}))
    .filter(({dir}) => !selection || selection === dir);
  if (!targets.length) throw Error('找不到 Cargo 声明的链上中国前端');
  if (prepareDependencies) for (const {dir} of [{dir: join(root, 'crates/scanner')}, ...targets]) {
    await run(env.NODE, [npmCLI(env.NODE), 'ci', '--install-links=false', '--offline', '--ignore-scripts'], dir);
  }
  await run(env.CARGO, [...cargo, 'build', '--locked', '--release',
    ...targets.flatMap(({pkg}) => ['-p', pkg.name, '--bin', pkg.targets.find(target => target.kind.includes('bin')).name])]);
  const frontend = join(work, 'onchina-frontend/dist'), modules = join(work, 'onchina-modules');
  const binary = name => join(env.CARGO_TARGET_DIR, 'release', name + (platform === 'windows' ? '.exe' : ''));
  for (const {pkg, dir} of targets) {
    typecheck(dir);
    const {build} = await load(dir, 'vite');
    if (pkg.name === 'onchina') {
      await build(await frontendConfig(dir, frontend, undefined, env));
      continue;
    }
    const executable = binary(pkg.name);
    const {stdout: descriptor} = await run(executable, ['--describe'], project, true);
    const description = JSON.parse(descriptor);
    if (pkg.name !== 'onchina-' + description.id || pkg.version !== description.version || manifest(dir).version !== pkg.version) throw Error('模块身份或版本不符');
    const base = join(modules, description.id), output = join(base, 'frontend');
    await build(await frontendConfig(dir, output, description));
    cpSync(executable, join(base, executable.split(/[\\/]/u).at(-1)));
    if (platform === 'windows') stageWindowsOpenSsl(base, env, [base]);
    const style = join(output, 'module.css'), {header} = moduleConfig(dir, description);
    writeFileSync(style, header + '\n' + (existsSync(style) ? readFileSync(style, 'utf8') : ''));
  }
  return {host: binary('onchina'), frontend, modules};
}

async function main(action, flag, folder) {
  const frontend = resolve(folder || '.');
  if (flag !== '--frontend' || !inside(join(root, 'onchina'), frontend)) throw Error('需要指定链上中国前端目录');
  if (action === 'typecheck') return typecheck(frontend);
  const work = join(root, 'target/build/onchina'), dist = join(work, 'onchina-frontend/dist');
  if (action === 'build' && frontend === host) {
    const {build} = await load(host, 'vite');
    return build(await frontendConfig(host, dist));
  }
  if (action === 'build') {
    mkdirSync(work, {recursive: true});
    return buildPreparedOnChina({project: root, platform: process.platform === 'win32' ? 'windows' : process.platform,
      work, environment: {...process.env, CARGO: 'cargo', NODE: process.execPath, CARGO_TARGET_DIR: join(work, 'cargo-target'), SKIP_WASM_BUILD: '1'},
      selection: frontend});
  }
  if (frontend !== host || !['dev', 'preview'].includes(action)) throw Error('不支持的前端动作');
  const vite = await load(frontend, 'vite');
  const https = developmentTLS(process.env.ONCHINA_TLS_CERT_FILE, process.env.ONCHINA_TLS_KEY_FILE);
  const config = await frontendConfig(frontend, dist);
  const server = action === 'dev' ? await vite.createServer({...config, server: {https}}) :
    await vite.preview({...config, preview: {https}});
  if (action === 'dev') await server.listen();
  server.printUrls();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(...process.argv.slice(2));
