import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/** Tells the service worker every file of the app, so that it opens without internet after one visit. */
function listAppFilesInServiceWorker(): Plugin {
  let outDir = '';
  return {
    name: 'app-files-in-service-worker',
    apply: 'build',
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    closeBundle() {
      const files = ['index.html', 'manifest.webmanifest', 'assets', 'fonts', 'icons', 'places', 'huts/catalog.json'].flatMap((name) => {
        const path = join(outDir, name);
        if (/\.\w+$/.test(name)) return [path];
        return readdirSync(path, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name));
      });
      const hash = createHash('sha256');
      for (const file of files) hash.update(readFileSync(file));
      const urls = files.map((file) => './' + encodeURI(relative(outDir, file).split(sep).join('/')));

      const swPath = join(outDir, 'sw.js');
      const source = readFileSync(swPath, 'utf8');
      const filled = source
        .replace(/const APP_FILES = \[.*?\];/s, () => `const APP_FILES = ${JSON.stringify(['./', ...urls])};`)
        .replace(/const APP_VERSION = '.*?';/, `const APP_VERSION = '${hash.digest('hex').slice(0, 12)}';`);
      if (!filled.includes(urls[urls.length - 1]) || filled.includes("APP_VERSION = 'dev'")) {
        throw new Error('sw.js has no place for the list of app files');
      }
      writeFileSync(swPath, filled);
    },
  };
}

export default defineConfig({
  base: process.env.VITE_BASE_PATH || '/',
  plugins: [listAppFilesInServiceWorker()],
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1200,
  },
  test: {
    environment: 'node',
    css: true,
    include: ['src/__tests__/**/*.test.ts'],
  },
});
