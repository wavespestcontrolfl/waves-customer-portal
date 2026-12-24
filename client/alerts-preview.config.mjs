import { defineConfig, mergeConfig } from 'vite';
import react from '@vitejs/plugin-react';
import base from './vite.config.js';
export default defineConfig({ base: './', define: { 'process.env.NODE_ENV': '"production"' }, resolve: base.resolve,
  plugins: [react(), { name: 'rel', enforce: 'pre', transform(c, id) { if (id.endsWith('brandMarks.jsx')) return c.replaceAll('"/integrations/', '"./integrations/').replaceAll('"/waves-', '"./waves-'); } }],
  build: { copyPublicDir: false, outDir: process.env.OUT, emptyOutDir: true, cssCodeSplit: false, minify: true, lib: { entry: 'src/dev-preview/alerts-concepts-main.jsx', formats: ['iife'], name: 'AlertsConcepts', fileName: () => 'app.js', cssFileName: 'app' } } });
