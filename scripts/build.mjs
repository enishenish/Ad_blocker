import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { generateIcons } from './generateIcons.mjs';
import { buildDnrRules, validateDnrRules } from '../src/rules/networkDomains.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const distDir = path.resolve(rootDir, 'dist');

async function buildSingleEntry({ entry, format, fileName, globalName }) {
  await build({
    configFile: false,
    publicDir: false,
    root: rootDir,
    build: {
      outDir: distDir,
      emptyOutDir: false,
      target: 'es2022',
      lib: {
        entry: path.resolve(rootDir, entry),
        formats: [format],
        ...(globalName ? { name: globalName } : {}),
        fileName: () => fileName,
      },
      ...(format === 'es'
        ? {
            rollupOptions: {
              output: {
                codeSplitting: false,
              },
            },
          }
        : {}),
    },
  });
}

async function main() {
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  // 1. Popup UI build (standard HTML/TS/CSS bundle)
  await build({
    configFile: false,
    publicDir: false,
    root: path.resolve(rootDir, 'src/popup'),
    base: './',
    build: {
      outDir: path.resolve(distDir, 'popup'),
      emptyOutDir: true,
      target: 'es2022',
    },
  });

  // 1b. Blocked-logs detail page build (standard HTML/TS/CSS bundle)
  await build({
    configFile: false,
    publicDir: false,
    root: path.resolve(rootDir, 'src/logs'),
    base: './',
    build: {
      outDir: path.resolve(distDir, 'logs'),
      emptyOutDir: true,
      target: 'es2022',
    },
  });

  // 2. Background Service Worker build (self-contained ESM)
  await buildSingleEntry({
    entry: 'src/background/index.ts',
    format: 'es',
    fileName: 'background.js',
  });

  // 3. Content Script build (single IIFE bundle with zero ES module imports)
  await buildSingleEntry({
    entry: 'src/content/index.ts',
    format: 'iife',
    fileName: 'content.js',
    globalName: 'SimpleAdBlockerContent',
  });

  // 4. Sync version from package.json into dist/manifest.json
  const pkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, 'package.json'), 'utf8'));
  if (typeof pkg.version !== 'string' || !/^\d+(\.\d+){0,3}$/.test(pkg.version)) {
    throw new Error(`Invalid Chrome extension version in package.json: ${String(pkg.version)}`);
  }
  const manifest = JSON.parse(
    fs.readFileSync(path.resolve(rootDir, 'public/manifest.json'), 'utf8'),
  );
  manifest.version = pkg.version;
  fs.writeFileSync(
    path.resolve(distDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );

  // 5. Generate & validate DNR rules JSON
  const rules = buildDnrRules();
  validateDnrRules(rules);
  const rulesOutDir = path.resolve(distDir, 'rules');
  fs.mkdirSync(rulesOutDir, { recursive: true });
  const rulesPath = path.resolve(rulesOutDir, 'ad_rules.json');
  fs.writeFileSync(rulesPath, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');

  // 6. Generate PNG icons
  generateIcons(path.resolve(distDir, 'icons'));

  // 7. Post-build verification
  const contentJs = fs.readFileSync(path.resolve(distDir, 'content.js'), 'utf8');
  if (/^\s*import\s/m.test(contentJs) || /\bimport\s+[\w*{]/.test(contentJs)) {
    throw new Error('Build invariant violated: dist/content.js contains ES module import statements.');
  }

  const parsedRules = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
  if (!Array.isArray(parsedRules) || parsedRules.length === 0) {
    throw new Error('Build invariant violated: dist/rules/ad_rules.json is not a valid non-empty array.');
  }

  const logsHtmlPath = path.resolve(distDir, 'logs/index.html');
  if (!fs.existsSync(logsHtmlPath)) {
    throw new Error('Build invariant violated: dist/logs/index.html is missing.');
  }

  console.log(
    `Built Simple AdBlocker v${pkg.version} successfully (${parsedRules.length} DNR rules) -> ${distDir}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
