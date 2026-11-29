import { defineConfig } from 'vite';

/** Bundles the service, with the app code it shares, into one file that needs only Node. */
export default defineConfig({
  // The app reads its Supabase address and key at build time; here they come from the environment when it runs, and the
  // key is the service key (which never goes near the browser build)
  define: {
    'import.meta.env.VITE_SUPABASE_URL': 'process.env.SUPABASE_URL',
    'import.meta.env.VITE_SUPABASE_ANON_KEY': 'process.env.SUPABASE_SERVICE_ROLE_KEY',
  },
  publicDir: false,
  ssr: { noExternal: true },
  build: { ssr: 'service/main.ts', outDir: 'dist-service', target: 'node24', emptyOutDir: true },
});
