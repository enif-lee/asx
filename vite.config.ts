import { defineConfig, type UserConfig } from 'vite';
import { builtinModules } from 'node:module';

const nodeBuiltins = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
];

function nodeBuild(entry: string, fileName: string): UserConfig {
  return {
    publicDir: false,
    build: {
      ssr: true,
      target: 'node20',
      outDir: 'dist',
      emptyOutDir: false,
      minify: true,
      sourcemap: false,
      rollupOptions: {
        input: entry,
        external: nodeBuiltins,
        output: {
          format: 'es',
          entryFileNames: fileName,
          codeSplitting: false,
        },
      },
    },
    ssr: {
      target: 'node',
      noExternal: true,
    },
  };
}

export default defineConfig(({ mode }) => {
  if (mode === 'cli') return nodeBuild('src/cli.ts', 'cli.js');
  return nodeBuild('src/gateway/bin.ts', 'asx-gateway.mjs');
});
