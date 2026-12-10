import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@wall-e/shared': path.resolve(__dirname, '../../shared/src/index.ts'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Stable vendor chunk: changes rarely, so it stays cached across app deploys.
        manualChunks: {
          vendor: ['react', 'react-dom', 'react-router-dom', '@tanstack/react-query'],
          // One icons chunk instead of ~45 sub-KB chunks: request/header overhead outweighed the icons.
          icons: ['lucide-react'],
        },
      },
    },
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/auth': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
});
