// 提供节点前端测试共用的Vitest辅助接口。

import { defineConfig, type UserConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import {readFileSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';

// 费率与协议夹具均读取所属真源，不导入已删除的编译脚本。
const feePolicy = readFileSync(new URL('../../../runtime/primitives/src/fee_policy.rs',import.meta.url),'utf8');
const fee = /^pub const FLAT_FEE: u128 = ([0-9]+);$/m.exec(feePolicy);
if (!fee) throw Error('费率真源未声明FLAT_FEE');
const FLAT_FEE = Number(fee[1]);
const protocol = readFileSync(new URL('../../../crates/scanner/tests/qr.wasm',import.meta.url)).toString('base64');
const testRoot = process.cwd();

export default defineConfig(async (): Promise<UserConfig> => ({
  // 测试根固定为前端包，避免从仓库根启动时在根目录生成测试缓存。
  root: testRoot,
  esbuild: { jsx: 'automatic' },
  ssr: { noExternal: ['@gmb/scanner-react', 'qrcode.react'] },
  define: { FLAT_FEE: JSON.stringify(FLAT_FEE), __CITIZEN_QR_WASM__: JSON.stringify(protocol) },
  resolve: { dedupe: ['react', 'react-dom'] },
  server: { fs: { allow: [fileURLToPath(new URL('../', import.meta.url)), fileURLToPath(new URL('../../../icons', import.meta.url)), fileURLToPath(new URL('../../../crates/scanner', import.meta.url)),fileURLToPath(new URL('../../../runtime/transaction/mldsa', import.meta.url))] } },
  test: {
    environment: 'jsdom',
    // Node 25宿主的实验性WebStorage不得覆盖jsdom提供的浏览器存储。
    poolOptions: { forks: { execArgv: ['--no-experimental-webstorage'] } },
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx', 'Workspace.test.tsx'], exclude: ['tests/documents.test.tsx'], setupFiles: existsSync(resolve(testRoot,'tests/setup.ts')) ? ['tests/setup.ts'] : [], restoreMocks: true,
  },
}));
