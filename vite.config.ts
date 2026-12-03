import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { execSync } from 'node:child_process';

/** 画面に出すバージョン（コミットの短い番号）。GitHub Actions では GITHUB_SHA、手元では git から */
function commitId(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7);
  try {
    return execSync('git rev-parse --short=7 HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

// PWA: iPhoneのホーム画面に追加してアプリとして使う（朝9時の通知にも必要）
export default defineConfig(({ command }) => ({
  define: {
    __APP_VERSION__: JSON.stringify(command === 'serve' ? `${commitId()}（開発中）` : commitId()),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      // 登録は src/main.tsx の registerSW で行う（更新時に自動で再読み込みする）
      injectRegister: false,
      // 通知を受け取るため、サービスワーカーは自前（src/sw.ts）。保存するファイルの一覧はビルド時に差し込まれる
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectManifest: { maximumFileSizeToCacheInBytes: 3 * 1024 * 1024 },
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'PR Times Watcher',
        short_name: 'PR Watcher',
        lang: 'ja',
        start_url: '/',
        display: 'standalone',
        background_color: '#ffffff',
        theme_color: '#1f2d6e',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' },
        ],
      },
    }),
  ],
}));
