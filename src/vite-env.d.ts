/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

/** ビルドしたコミットの短い番号（vite.config.ts で埋め込む） */
declare const __APP_VERSION__: string;
/** ビルドした日時（ISO。公開した日時とほぼ同じ） */
declare const __BUILD_TIME__: string;
