import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const source = join(import.meta.dir, 'dist');
const buildDirectory = join(import.meta.dir, 'build');
const [template, css, bundle] = await Promise.all([
  Bun.file(join(source, 'index.html')).text(),
  Bun.file(join(source, 'style.css')).text(),
  Bun.build({ entrypoints: [join(source, 'app.js')], format: 'iife', target: 'browser' }),
]);

if (!bundle.success) throw new Error(bundle.logs.map(log => log.message).join('\n'));
if (bundle.outputs.length !== 1) throw new Error('Expected one JavaScript bundle.');

const styleTag = '<link rel="stylesheet" href="./style.css">';
const scriptTag = '<script type="module" src="./app.js"></script>';
if (!template.includes(styleTag) || !template.includes(scriptTag)) {
  throw new Error('Update the preview export to match the style and script tags in dist/index.html.');
}
const script = await bundle.outputs[0].text();
const html = template
  .replace(styleTag, () => '<style>' + css.replace(/<\/style/gi, '<\\/style') + '</style>')
  .replace(scriptTag, () => '<script>' + script.replace(/<\/script/gi, '<\\/script') + '</script>');

const output = join(buildDirectory, 'Location Studio.html');
await mkdir(buildDirectory, { recursive: true });
await Bun.write(output, html);
console.log(output);
