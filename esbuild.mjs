import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const extensionOptions = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  minify: production,
  sourcemap: !production,
  sourcesContent: false,
  platform: 'node',
  target: 'node18',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  logLevel: 'info',
};

/** Chat webview UI (runs in the browser sandbox of a VS Code webview). */
/** @type {import('esbuild').BuildOptions} */
const webviewOptions = {
  entryPoints: ['src/webview/chat/main.ts'],
  bundle: true,
  format: 'iife',
  minify: production,
  sourcemap: !production,
  sourcesContent: false,
  platform: 'browser',
  target: 'es2020',
  outfile: 'dist/webview/chat.js',
  logLevel: 'info',
};

/** Static webview assets: stylesheet and the codicon icon font. */
function copyWebviewAssets() {
  const outDir = 'dist/webview';
  fs.mkdirSync(outDir, { recursive: true });
  const codicons = path.join('node_modules', '@vscode', 'codicons', 'dist');
  fs.copyFileSync(path.join(codicons, 'codicon.css'), path.join(outDir, 'codicon.css'));
  fs.copyFileSync(path.join(codicons, 'codicon.ttf'), path.join(outDir, 'codicon.ttf'));
  fs.copyFileSync('src/webview/chat/chat.css', path.join(outDir, 'chat.css'));
}

async function main() {
  copyWebviewAssets();
  if (watch) {
    const contexts = await Promise.all([esbuild.context(extensionOptions), esbuild.context(webviewOptions)]);
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    fs.watch('src/webview/chat/chat.css', () => copyWebviewAssets());
  } else {
    await Promise.all([esbuild.build(extensionOptions), esbuild.build(webviewOptions)]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
