import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import esbuild from 'esbuild';

const prod = process.argv.includes('--production') || process.env.NODE_ENV === 'production';
const outdir = path.resolve('dist');
fs.mkdirSync(outdir, { recursive: true });

await esbuild.build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  external: [
    'obsidian',
    'electron',
    '@codemirror/autocomplete',
    '@codemirror/collab',
    '@codemirror/commands',
    '@codemirror/language',
    '@codemirror/lint',
    '@codemirror/search',
    '@codemirror/state',
    '@codemirror/view',
    '@lezer/common',
    '@lezer/highlight',
    '@lezer/lr',
    ...builtinModules,
    ...builtinModules.map((mod) => `node:${mod}`),
  ],
  format: 'cjs',
  target: 'es2022',
  logLevel: 'info',
  sourcemap: prod ? false : 'inline',
  treeShaking: true,
  outfile: path.join(outdir, 'main.js'),
});

fs.copyFileSync(path.resolve('manifest.json'), path.join(outdir, 'manifest.json'));
fs.copyFileSync(path.resolve('styles.css'), path.join(outdir, 'styles.css'));
