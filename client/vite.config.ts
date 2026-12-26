import net from 'node:net';
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { defineConfig, loadEnv, type Plugin } from 'vite';
import UnoCSS from 'unocss/vite';
import vue from '@vitejs/plugin-vue';
import { createBuildInfo } from '../scripts/build-info.mjs';
import { developmentFileAllow, developmentFileDeny, privateDevelopmentFiles, resolveDevelopmentHost } from './dev-server-security';

const appPackage = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf-8')
) as { version: string };
const configDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(configDirectory, '..');
const DEV_CLIENT_PORT_RANGE_SIZE = 4;

function canListenOnPort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();

    probe.once('error', () => {
      resolve(false);
    });

    probe.once('listening', () => {
      probe.close(() => resolve(true));
    });

    probe.listen({
      port,
      host,
      exclusive: true
    });
  });
}

async function resolveDevClientPort(basePort: number, host: string): Promise<number> {
  for (let offset = 0; offset < DEV_CLIENT_PORT_RANGE_SIZE; offset += 1) {
    const candidatePort = basePort + offset;
    if (await canListenOnPort(candidatePort, host)) {
      return candidatePort;
    }
  }

  throw new Error(`No available Vite client port found in range ${basePort}-${basePort + DEV_CLIENT_PORT_RANGE_SIZE - 1}.`);
}

export const SW_CACHE_VERSION_PLACEHOLDER = '__COSGALLERY_SW_CACHE_VERSION__';

export function formatSwCacheStamp(info: {
  version?: string | null;
  commit?: string | null;
  tree?: string | null;
  dirty?: boolean | null;
  builtAt?: string | null;
}): string {
  const sanitize = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, '-');
  const versionPart = info.version ? `v${sanitize(info.version)}` : 'v0';
  const commitPart = info.commit ? sanitize(info.commit.slice(0, 12)) : 'nogit';
  const treePart = info.tree ? sanitize(info.tree.slice(0, 8)) : '';
  const dirtyPart = info.dirty ? 'dirty' : '';
  const builtAtMs = info.builtAt ? Date.parse(info.builtAt) : Number.NaN;
  const timePart = Number.isFinite(builtAtMs) ? String(builtAtMs) : String(Date.now());
  return [versionPart, commitPart, treePart, dirtyPart, timePart].filter(Boolean).join('-');
}

export function stampServiceWorkerSource(
  source: string,
  info: Parameters<typeof formatSwCacheStamp>[0]
): string {
  if (!source.includes(SW_CACHE_VERSION_PLACEHOLDER)) {
    throw new Error(`Service worker template is missing placeholder ${SW_CACHE_VERSION_PLACEHOLDER}.`);
  }
  return source.replaceAll(SW_CACHE_VERSION_PLACEHOLDER, formatSwCacheStamp(info));
}

export function recoveryFileProtection(backupRoot: string): Plugin {
  return privateDevelopmentFiles([backupRoot]);
}

export default defineConfig(async ({ command, mode }) => {
  const buildInfo = createBuildInfo();
  // Both programmatic loadEnv and Vite's own envDir must ignore operator files in tests.
  const isVitest = process.env.VITEST === 'true';
  const envDir: string | false = isVitest ? false : repositoryRoot;
  const env = loadEnv(mode, envDir, '');
  const backupRoot = path.resolve(repositoryRoot, env.BACKUP_ROOT ?? 'data_backup');
  const devServerPort = Number.parseInt(env.DEV_SERVER_PORT ?? '4140', 10);
  const devClientPort = Number.parseInt(env.DEV_CLIENT_PORT ?? '4141', 10);
  const devHost = isVitest ? '127.0.0.1' : resolveDevelopmentHost(env.DEV_CLIENT_HOST);
  // The isolated browser smoke also uses VITEST=true but needs virtual:uno.css.
  const isVitestUnitRun = isVitest && mode === 'test';
  const resolvedDevClientPort = command === 'serve' && !isVitest ? await resolveDevClientPort(devClientPort, devHost) : devClientPort;
  const nodeEnvironmentTestGlobs = [
    'src/api/{companion-grants,http,local-admission,managed-creators,source-evidence}.test.ts',
    'src/stores/{auth,feed,folders,folder-stories,moments,moments-initialization,places,reels,trash,viewer}.test.ts',
    'src/utils/{admission-repreview,admission-triage,caption,cos-gallery-titles,folder-titles,justified-grid,library-navigation,scan-progress,system-health-display,video-mute}.test.ts'
  ];

  return {
    envDir,
    define: {
      __APP_VERSION__: JSON.stringify(appPackage.version),
      __BUILD_INFO__: JSON.stringify(buildInfo),
      __VUE_I18N_FULL_INSTALL__: JSON.stringify(true),
      __VUE_I18N_LEGACY_API__: JSON.stringify(false),
      __INTLIFY_PROD_DEVTOOLS__: JSON.stringify(false)
    },
    plugins: [
      {
        name: 'cosgallery-build-identity',
        generateBundle() {
          this.emitFile({
            type: 'asset',
            fileName: 'build-info.json',
            source: JSON.stringify(buildInfo, null, 2)
          });
        },
        writeBundle(outputOptions: { dir?: string }) {
          const outDir = outputOptions.dir ?? path.resolve(configDirectory, 'dist');
          const swTemplate = readFileSync(path.resolve(configDirectory, 'public', 'sw.js'), 'utf-8');
          writeFileSync(path.join(outDir, 'sw.js'), stampServiceWorkerSource(swTemplate, buildInfo), 'utf-8');
        }
      },
      privateDevelopmentFiles([
        backupRoot,
        ...['DATA_ROOT', 'GALLERY_ROOT', 'DB_DIR', 'THUMBNAILS_DIR', 'PREVIEWS_DIR']
          .map(key => path.resolve(repositoryRoot, env[key] || 'data'))
      ]),
      ...(!isVitestUnitRun ? [UnoCSS()] : []),
      vue({
        template: {
          compilerOptions: {
            isCustomElement: tag => tag.startsWith('media-')
          }
        }
      })
    ],
    resolve: {
      alias: {
        'vue-i18n': 'vue-i18n/dist/vue-i18n.esm-bundler.js'
      }
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (!id.includes('node_modules')) return undefined;
            if (/[\\/](?:vue-i18n|@intlify)[\\/]/.test(id)) return 'vendor-i18n';
            if (/[\\/](?:vue|@vue|vue-router|pinia)[\\/]/.test(id)) return 'vendor-vue';
            return undefined;
          }
        }
      }
    },
    server: {
      fs: {
        strict: true,
        allow: developmentFileAllow(configDirectory, path.resolve(repositoryRoot, 'node_modules')),
        deny: [...developmentFileDeny, `${backupRoot.replace(/\\/g, '/')}/**`]
      },
      host: devHost,
      port: resolvedDevClientPort,
      proxy: {
        '^/api(?:/|$)': `http://127.0.0.1:${devServerPort}`,
        '^/thumbnails(?:/|$)': `http://127.0.0.1:${devServerPort}`,
        '^/previews(?:/|$)': `http://127.0.0.1:${devServerPort}`
      }
    },
    preview: { host: devHost },
    test: {
      projects: [
        {
          extends: true,
          test: {
            name: 'node',
            environment: 'node',
            include: nodeEnvironmentTestGlobs,
            setupFiles: './vitest.setup.ts'
          }
        },
        {
          extends: true,
          test: {
            name: 'jsdom',
            environment: 'jsdom',
            exclude: [
              '**/node_modules/**',
              '**/dist/**',
              '**/.{idea,git,cache,output,temp}/**',
              ...nodeEnvironmentTestGlobs
            ],
            setupFiles: './vitest.setup.ts',
            css: {
              include: [/WorkMediaCard\.vue/, /WorkGalleryView\.vue/]
            }
          }
        }
      ]
    }
  };
});
