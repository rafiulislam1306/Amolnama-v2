import { defineConfig } from 'vite';

export default defineConfig({
  base: process.env.VITE_BASE_PATH || '/',

  // Localhost-only by default: on a shop LAN anyone could otherwise reach
  // the dev server / HMR. Opt into LAN explicitly with `npm run dev:lan`
  // (or `preview:lan`), which passes --host 0.0.0.0 on the CLI.
  server: {
    host: '127.0.0.1',
    port: 3000,
    allowedHosts: ['localhost', '127.0.0.1'],
  },

  preview: {
    host: '127.0.0.1',
    port: 3000,
    allowedHosts: ['localhost', '127.0.0.1'],
  },

  build: {
    // Explicitly disable source maps
    sourcemap: false,

    // Optimize for broad mobile browser compatibility
    target: 'es2020',
    chunkSizeWarningLimit: 750,

    // Use esbuild for fast minification (direct devDependency; also used
    // for the console/debugger stripping below)
    minify: 'esbuild',

    // Rollup/Rolldown chunking strategy
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Isolate the PDF stack (dynamically imported by reports.js)
          // so it only downloads when a PDF is actually generated.
          if (
            id.includes('node_modules/html2pdf.js') ||
            id.includes('node_modules/jspdf') ||
            id.includes('node_modules/html2canvas')
          ) {
            return 'pdf-vendor';
          }
          // Isolate Firebase SDKs into a separate vendor chunk.
          if (id.includes('node_modules/firebase')) {
            return 'firebase-vendor';
          }
        },
      },
    },
  },

  esbuild: {
    // Automatically strip console.log and console.info in production
    // We leave console.error so critical crashes still report to the DevTools
    pure: ['console.log', 'console.info'],
    // Strip debuggers
    drop: ['debugger'],
  },
});
