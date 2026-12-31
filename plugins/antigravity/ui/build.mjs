#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const templatePath = path.join(__dirname, 'src', 'template.html');
const entryPath = path.join(__dirname, 'src', 'app.js');
const outDir = path.resolve(__dirname, '..', 'dist');
const outPath = path.join(outDir, 'dashboard.html');

async function build() {
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    write: false,
  });

  const bundledJs = result.outputFiles[0].text;
  const template = fs.readFileSync(templatePath, 'utf8');
  const marker = '<!--__INLINE_SCRIPT__-->';
  if (!template.includes(marker)) {
    throw new Error(`template missing ${marker}`);
  }

  // Prevent accidental </script> sequence inside bundled JS from breaking inline script tag.
  const safeJs = bundledJs.replace(/<\/script/gi, '<\\/script');
  // Use function replacer so special `$&` / `$'` sequences in minified JS are never interpreted.
  const finalHtml = template.replace(marker, () => `<script>\n${safeJs}\n</script>`);

  // Verify the final extracted inline script parses cleanly as valid JavaScript.
  const scriptMatch = finalHtml.match(/<script>([\s\S]*)<\/script>/);
  if (!scriptMatch) {
    throw new Error('failed to extract inline <script> block from built HTML');
  }
  new Function(scriptMatch[1]);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outPath, finalHtml, 'utf8');

  const bytes = Buffer.byteLength(finalHtml, 'utf8');
  console.log(`Built ${outPath} (${bytes} bytes)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
