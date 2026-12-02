import * as vscode from 'vscode';

const JS_FRAMEWORKS: ReadonlyArray<[dependency: string, label: string]> = [
  ['vitest', 'Vitest'],
  ['jest', 'Jest'],
  ['mocha', 'Mocha'],
  ['ava', 'AVA'],
  ['jasmine', 'Jasmine'],
];

/**
 * Best-effort detection of the project's test framework from manifest files near the document.
 */
export async function detectTestFramework(document: vscode.TextDocument): Promise<string | undefined> {
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (!folder) {
    return defaultForLanguage(document.languageId);
  }

  const lang = document.languageId;
  if (['javascript', 'typescript', 'javascriptreact', 'typescriptreact'].includes(lang)) {
    const pkg = await readJson(vscode.Uri.joinPath(folder.uri, 'package.json'));
    if (pkg) {
      const deps = {
        ...(pkg.dependencies as Record<string, string> | undefined),
        ...(pkg.devDependencies as Record<string, string> | undefined),
      };
      for (const [dep, label] of JS_FRAMEWORKS) {
        if (dep in deps) {
          return label;
        }
      }
      const testScript = (pkg.scripts as Record<string, string> | undefined)?.test ?? '';
      if (testScript.includes('node --test')) {
        return 'the built-in node:test runner';
      }
    }
  }

  if (lang === 'python') {
    for (const file of ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'setup.cfg', 'pytest.ini']) {
      const text = await readText(vscode.Uri.joinPath(folder.uri, file));
      if (text && /\bpytest\b/.test(text)) {
        return 'pytest';
      }
    }
    return 'unittest';
  }

  return defaultForLanguage(lang);
}

function defaultForLanguage(languageId: string): string | undefined {
  switch (languageId) {
    case 'go':
      return 'the standard testing package';
    case 'rust':
      return 'Rust #[cfg(test)] unit tests';
    case 'java':
      return 'JUnit 5';
    case 'csharp':
      return 'xUnit';
    default:
      return undefined;
  }
}

async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return undefined;
  }
}

async function readJson(uri: vscode.Uri): Promise<Record<string, unknown> | undefined> {
  const text = await readText(uri);
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
