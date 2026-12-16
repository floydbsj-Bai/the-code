import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { APPEARANCE_KEY, DESIGNS, normalizeAppearance, readAppearance, writeAppearance } from '../ui/appearance.mjs';

test('saved preference keeps familiar/dusk and falls back removed designs to familiar', () => {
  const previous = { design:'orbit', themes:{ familiar:'dark', signal:'light', orbit:'dark', quiet:'light' } };
  const migrated = normalizeAppearance(previous);
  assert.equal(migrated.design,'familiar');
  assert.equal(migrated.themes.familiar,'dark');
  assert.equal(migrated.themes.dusk,DESIGNS.dusk.theme);
  assert.equal(DESIGNS.dusk.name,'锋利暗夜');
  assert.equal(normalizeAppearance({ design: 'paper' }).design, 'familiar');
});

test('dusk modes persist independently of the other designs and do not store connection data', () => {
  let saved;
  const storage = { setItem(key,value) { assert.equal(key,APPEARANCE_KEY); saved=value; }, getItem() { return saved; } };
  assert.equal(writeAppearance(storage,{design:'dusk',themes:{dusk:'light',familiar:'dark'},apiKey:'must-not-save'}),true);
  const read = readAppearance(storage);
  assert.equal(read.design,'dusk'); assert.equal(read.themes.dusk,'light'); assert.equal(read.themes.familiar,'dark');
  assert.deepEqual(Object.keys(read).sort(),['design','themes']);
});

function luminance(hex) {
  const parts=hex.slice(1).match(/../g).map(part=>parseInt(part,16)/255).map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
  return parts.reduce((sum,n,index)=>sum+n*[.2126,.7152,.0722][index],0);
}
const contrast=(a,b)=>(Math.max(luminance(a),luminance(b))+.05)/(Math.min(luminance(a),luminance(b))+.05);
test('dusk reading text, auxiliary text and primary controls meet 4.5 contrast in both modes', () => {
  const css=fs.readFileSync(new URL('../ui/appearance-preview.css',import.meta.url),'utf8');
  const light=/\:root\[data-design=dusk\],[^{]+\{([^}]+)\}/.exec(css)?.[1];
  const dark=/\:root\[data-design=dusk\]\[data-theme=dark\],[^{]+\{([^}]+)\}/.exec(css)?.[1];
  assert.ok(light&&dark,'Both dusk palettes must exist');
  const parse=block=>Object.fromEntries([...block.matchAll(/--([\w-]+):([^;}]*)/g)].map(match=>[match[1],match[2]]));
  const base=parse(light);
  for(const [mode,tokens] of [['light',base],['dark',{...base,...parse(dark)}]]) {
    for(const text of ['text','muted']) for(const background of ['canvas','side','surface','input','context-surface','soft']) {
      assert.ok(contrast(tokens[text],tokens[background])>=4.5,`${mode} ${text}/${background}`);
    }
    for(const background of ['canvas','side','surface','input','context-surface','soft']) {
      assert.ok(contrast(tokens.faint,tokens[background])>=2.4,`${mode} faint/${background}`);
    }
    assert.ok(contrast(tokens.accent,tokens['on-accent'])>=4.5,`${mode} primary control`);
    for(const fraction of [.86,.74]) {
      const rgb=hex=>hex.slice(1).match(/../g).map(part=>parseInt(part,16));
      const a=rgb(tokens.accent), b=rgb(tokens.canvas);
      const mixed='#'+a.map((n,i)=>Math.round(n*fraction+b[i]*(1-fraction)).toString(16).padStart(2,'0')).join('');
      assert.ok(contrast(mixed,tokens['on-accent'])>=4.5,`${mode} primary interaction ${fraction}`);
    }
  }
});
