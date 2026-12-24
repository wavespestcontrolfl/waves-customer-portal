import { defineConfig } from 'vite'; import react from '@vitejs/plugin-react';
export default defineConfig({ base: './', plugins:[react()], build:{ copyPublicDir:false, outDir:process.env.OUT, emptyOutDir:true, assetsInlineLimit:1e8, cssCodeSplit:false, modulePreload:false, rollupOptions:{input:'staff-roster-mock.html', output:{inlineDynamicImports:true}}}});
