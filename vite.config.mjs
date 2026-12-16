import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.resolve(rootDir, 'ui');

// Standalone ES modules in ui/ that are imported directly by tests, desktop/main.mjs,
// and http-preview.mjs. Keep them external so they remain single-source-of-truth and
// load via relative `./<name>.mjs` in both Electron (file://) and HTTP preview.
const SHARED_UI_MODULES = new Set([
  'appearance.mjs',
  'quick-connect.mjs',
  'relay-models.mjs',
  'conversation-find.mjs',
  'messages.mjs',
  'markdown.mjs',
  'preference-command.mjs',
  'extensions.mjs',
  'draft-persistence.mjs',
  'workflow.mjs',
  'keymap.mjs',
]);

const SHARED_VENDOR_MODULES = new Set([
  'vendor/markdown-it.mjs',
  'vendor/terminal.mjs',
  'vendor/xterm.mjs',
  'vendor/addon-fit.mjs',
]);

const legacyModulesDir = path.resolve(rootDir, 'ui-src', 'lib', 'legacy-modules');

function resolveLegacyUiModule(rel) {
  if (!SHARED_UI_MODULES.has(rel)) return null;
  return path.join(legacyModulesDir, rel.replace(/\.mjs$/, '.js'));
}

function externalizeSharedUiModules() {
  return {
    name: 'the-code-externalize-ui-modules',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!source) return null;

      // Preserve pre-existing relative font/theme asset URLs in ui/assets/
      if (source.startsWith('./assets/')) {
        return { id: source, external: true };
      }

      // Direct runtime-style imports: './messages.mjs' or './vendor/terminal.mjs'
      const directMatch = /^\.\/([a-z0-9-]+\.mjs|vendor\/[a-z0-9-]+\.mjs)$/.exec(source);
      if (directMatch) {
        const rel = directMatch[1];
        const bundled = resolveLegacyUiModule(rel);
        if (bundled) return bundled;
        if (SHARED_VENDOR_MODULES.has(rel)) {
          return { id: `./${rel}`, external: true };
        }
      }

      // Alias-style imports: '@ui/messages.mjs' -> bundled from ui-src/lib/legacy-modules/*.js
      const aliasMatch = /^@ui\/([a-z0-9-]+\.mjs|vendor\/[a-z0-9-]+\.mjs)$/.exec(source);
      if (aliasMatch) {
        const rel = aliasMatch[1];
        const bundled = resolveLegacyUiModule(rel);
        if (bundled) return bundled;
        if (SHARED_VENDOR_MODULES.has(rel)) {
          return { id: `./${rel}`, external: true };
        }
      }

      // Disk-relative or absolute imports pointing into ui/*.mjs (e.g. '../../ui/messages.mjs')
      if (source.startsWith('.') || path.isAbsolute(source)) {
        const cleanImporter = importer ? importer.split('?')[0] : rootDir;
        const resolved = path.isAbsolute(source)
          ? path.normalize(source)
          : path.resolve(path.dirname(cleanImporter), source);
        const relToUi = path.relative(uiDir, resolved).split(path.sep).join('/');
        const bundled = resolveLegacyUiModule(relToUi);
        if (bundled) return bundled;
        if (SHARED_VENDOR_MODULES.has(relToUi)) {
          return { id: `./${relToUi}`, external: true };
        }
      }

      return null;
    },
  };
}

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [
    externalizeSharedUiModules(),
    preact({
      prefreshEnabled: false,
    }),
  ],
  build: {
    outDir: 'ui',
    emptyOutDir: false,
    cssCodeSplit: false,
    cssMinify: false,
    assetsInlineLimit: 0,
    sourcemap: false,
    target: 'es2022',
    modulePreload: false,
    rolldownOptions: {
      input: path.resolve(rootDir, 'ui-src/main.jsx'),
      output: {
        format: 'es',
        entryFileNames: 'app.mjs',
        chunkFileNames: '[name].mjs',
        assetFileNames: (assetInfo) => {
          const name = assetInfo.names?.[0] ?? assetInfo.name ?? '';
          return name.endsWith('.css') ? 'style.css' : 'assets/[name][extname]';
        },
      },
    },
  },
});
