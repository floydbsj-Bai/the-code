import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const destination = path.join(root, 'ui', 'vendor');

function replaceOnce(code, before, after) {
  const first = code.indexOf(before);
  if (first < 0 || code.indexOf(before, first + before.length) >= 0) {
    throw new Error('Pinned xterm renderer changed. Review the accessible dim patch.');
  }
  return code.slice(0, first) + after + code.slice(first + before.length);
}

// xterm's DOM renderer dims by applying 50% opacity and uses half the
// requested contrast. Measure the actual blended foreground instead and use
// the strongest fade that still meets the text contrast floor. Render the
// resulting opaque color so CSS cannot multiply the opacity a second time.
function readableDimColor(colors, background, foreground, ordinaryRatio) {
  const ratio = Math.max(4.5, ordinaryRatio - 0.5);
  const readable = colors.ensureContrastRatio(background, foreground, ordinaryRatio) ?? foreground;
  const relativeLuminance = color => {
    const channels = colors.toColorRGB(color).map(channel => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const backgroundLuminance = relativeLuminance(background);
  const contrast = color => {
    const luminance = relativeLuminance(color);
    return (Math.max(luminance, backgroundLuminance) + 0.05) / (Math.min(luminance, backgroundLuminance) + 0.05);
  };
  const mixed = alpha => colors.blend(background, colors.opacity(readable, alpha / 255));
  let lower = 128;
  let upper = 255;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (contrast(mixed(middle)) >= ratio) upper = middle;
    else lower = middle + 1;
  }
  return mixed(lower);
}

await fs.mkdir(destination, { recursive: true });
for (const [name, version, source, target] of [
  ['@xterm/xterm', '6.0.0', 'lib/xterm.mjs', 'xterm.mjs'],
  ['@xterm/addon-fit', '0.11.0', 'lib/addon-fit.mjs', 'addon-fit.mjs'],
]) {
  const dependency = path.join(root, 'node_modules', name);
  const metadata = JSON.parse(await fs.readFile(path.join(dependency, 'package.json'), 'utf8'));
  if (metadata.version !== version) throw new Error(`Expected ${name} ${version}`);
  let code = await fs.readFile(path.join(dependency, source), 'utf8');
  if (name === '@xterm/xterm') {
    let count = 0;
    code = code.replace(/([\w$.]+)\.createElement\("style"\)/g, (_match, document) => { count++; return `__baiTerminalStyle(${document})`; });
    if (count !== 3) throw new Error('xterm dynamic style sites changed; recheck CSP integration.');
    // Only xterm-created styles receive this style-only CSP nonce. No inline
    // scripts, remote resources, or message HTML are enabled by this patch.
    code = 'function __baiTerminalStyle(document) { const style = document.createElement("style"); style.nonce = "independent-terminal-style"; return style; }\n' + code;
    // Keep the actual cell background (or a selection/decoration override).
    // The original renderer prepared a half-alpha background for its old dim
    // calculation although it painted that background at full opacity.
    code = replaceOnce(code, 'switch(tt||x.isDim()&&(tt=U.multiplyOpacity(it,.5)),et)', 'switch(et)');
    code = replaceOnce(code, 'this._applyMinimumContrast(f,it,p.foreground,x,tt,Qi)',
      'this._applyMinimumContrast(f,it,x.isDim()&&fi?p.background:p.foreground,x,tt,Qi)');
    const minimumContrast = '_applyMinimumContrast(t,e,i,r,n,o){if(this._optionsService.rawOptions.minimumContrastRatio===1||$o(r.getCode()))return!1;';
    code = replaceOnce(code, minimumContrast, minimumContrast + `
      if (r.isDim()) {
        const background = n || e;
        const foreground = o || i;
        const cache = this._getContrastCache(r);
        let adjusted = cache.getColor(background.rgba, foreground.rgba);
        if (!adjusted) {
          adjusted = __baiReadableDimColor(U, background, foreground, this._optionsService.rawOptions.minimumContrastRatio);
          cache.setColor(background.rgba, foreground.rgba, adjusted);
        }
        this._addStyle(t, \`color:\${adjusted.css}\`);
        return true;
      }
    `);
    code = 'const __baiReadableDimColor = ' + readableDimColor.toString() + ';\n' + code;
  }
  await fs.writeFile(path.join(destination, target), code.replace(/\/\/# sourceMappingURL=.*$/gm, ''));
  await fs.copyFile(path.join(dependency, 'LICENSE'), path.join(destination, `${target}.LICENSE`));
}
await fs.copyFile(path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'), path.join(destination, 'xterm.css'));
await fs.writeFile(path.join(destination, 'terminal.mjs'), "export { Terminal } from './xterm.mjs';\nexport { FitAddon } from './addon-fit.mjs';\n");
process.stdout.write('Vendored xterm 6.0.0 and fit 0.11.0 with MIT licenses.\n');
