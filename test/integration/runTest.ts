import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '../../../');
  const extensionTestsPath = path.resolve(__dirname, './index');

  await runTests({
    extensionDevelopmentPath,
    extensionTestsPath,
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console -- CLI entry point reports failures on stderr.
  console.error('Failed to run VS Code integration tests:', err);
  process.exit(1);
});
