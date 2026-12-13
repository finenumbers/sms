import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

function mpaRewriteMiddleware(
  req: { url?: string },
  _res: unknown,
  next: () => void,
): void {
  if (!req.url) return next();
  const url = req.url.split('?')[0];
  const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  if (url === '/login' || url === '/login/') {
    req.url = `/login.html${query}`;
  } else if (url === '/admin' || url === '/admin/') {
    req.url = `/admin.html${query}`;
  } else if (url === '/admin/login' || url === '/admin/login/') {
    req.url = `/admin-login.html${query}`;
  }
  next();
}

function mpaRewritePlugin(): Plugin {
  return {
    name: 'finenumbers-mpa-rewrite',
    configureServer(server) {
      server.middlewares.use(mpaRewriteMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(mpaRewriteMiddleware);
    },
  };
}

export default defineConfig({
  plugins: [mpaRewritePlugin()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/health': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        login: resolve(__dirname, 'login.html'),
        admin: resolve(__dirname, 'admin.html'),
        adminLogin: resolve(__dirname, 'admin-login.html'),
      },
    },
  },
});
