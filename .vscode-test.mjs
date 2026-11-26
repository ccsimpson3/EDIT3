import { defineConfig } from '@vscode/test-cli';

// Set VSCODE_TEST_EXECUTABLE to run against an installed editor (VS Code, VSCodium, Insiders)
// instead of downloading one.
const executable = process.env.VSCODE_TEST_EXECUTABLE;

export default defineConfig({
  files: 'out/test/integration/**/*.test.js',
  workspaceFolder: './test-fixtures/workspace',
  ...(executable ? { useInstallation: { fromPath: executable } } : { version: 'stable' }),
  launchArgs: ['--disable-extensions', '--disable-workspace-trust', '--disable-gpu', '--no-sandbox'],
  mocha: { ui: 'tdd', timeout: 20000 },
});
