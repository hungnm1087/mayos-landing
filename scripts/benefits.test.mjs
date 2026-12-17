import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const {JSDOM}=await import('jsdom').catch(()=>import('../../lamay-web/node_modules/jsdom/lib/api.js'));
const html=readFileSync(new URL('../mayos/loi-ich/index.html',import.meta.url),'utf8');
function page({url='https://by.lamayhotel.com/mayos/loi-ich/',saved=null}={}){
  const dom=new JSDOM(html,{url,runScripts:'outside-only'});
  const w=dom.window; w.matchMedia=query=>({matches:query.includes('prefers-reduced-motion'),addEventListener(){}});
  if(saved)w.localStorage.setItem('mayos-lang',saved);
  for(const script of w.document.querySelectorAll('script:not([src])'))w.eval(script.textContent);
  return dom;
}
const out=(d,k)=>d.querySelector(`[data-out="${k}"]`).textContent;
const millions=s=>s.split('–').map(x=>parseFloat(x.replace(/[^\d,.]/g,'').replace(',','.')));

test('language: Vietnamese default, shared preference, every string translated',()=>{
  for(const [o,e] of [[{},'vi'],[{saved:'en'},'en'],[{url:'https://by.lamayhotel.com/mayos/loi-ich/?lang=en'},'en']]){
    const dom=page(o);assert.equal(dom.window.document.documentElement.lang,e);dom.window.close();
  }
  const dom=page(),w=dom.window,d=w.document;
  assert.equal(w.__miss.length,0,[...w.__miss].join(" | "));
  d.querySelector('[data-lang="en"]').click();
  assert.equal(d.documentElement.lang,'en');
  assert.match(d.querySelector('h2').innerHTML,/<em>One<\/em>/);
  assert.match(out(d,'total'),/^VND [\d.]+M – [\d.]+M$/);
  assert.match(d.querySelector('#bars li span').textContent,/OTA guests/);
  d.querySelector('[data-lang="vi"]').click();
  assert.match(out(d,'total'),/tr ₫$/);
  dom.window.close();
});

test('sample hotel numbers stay conservative and consistent with the hero',()=>{
  const dom=page(),d=dom.window.document;
  const [lo,hi]=millions(out(d,'total'));
  assert.ok(lo>15&&lo<30&&hi>lo&&hi<45,`total ${lo}-${hi}`);
  const [rl,rh]=out(d,'heroRev').match(/\d+/g).map(Number),[sl,sh]=millions(out(d,'sumRev'));
  assert.equal(rl,Math.round(sl));assert.equal(rh,Math.round(sh));
  assert.equal(out(d,'soft'),'—');
  assert.equal(d.querySelectorAll('#bars li').length,8);
  dom.window.close();
});

test('calculator reacts to inputs, scales with size, resets',()=>{
  const dom=page(),w=dom.window,d=w.document,f=d.getElementById('calc');
  const before=millions(out(d,'total'))[0];
  f.elements.rooms.value=120;f.elements.rooms.dispatchEvent(new w.Event('input',{bubbles:true}));
  const after=millions(out(d,'total'))[0];
  assert.ok(after>before*3,`${before} -> ${after}`);
  assert.match(f.querySelector('[data-o="rooms"]').textContent,/120 phòng/);
  f.elements.soft.value=3000000;f.elements.soft.dispatchEvent(new w.Event('input',{bubbles:true}));
  assert.equal(out(d,'soft'),'3,0 tr');assert.equal(d.querySelectorAll('#bars li').length,9);
  f.elements.ota.value=0;f.elements.ota.dispatchEvent(new w.Event('input',{bubbles:true}));
  assert.equal(out(d,'direct'),'0,0 tr – 0,0 tr');
  d.getElementById('reset').click();
  assert.equal(millions(out(d,'total'))[0],before);
  dom.window.close();
});

test('no guarantees, no private figures, links resolve',()=>{
  const dom=page(),d=dom.window.document,text=d.body.textContent;
  assert.doesNotMatch(text,/đảm bảo|cam kết 100|không bao giờ|guarantee(?!d? of results)/i);
  assert.doesNotMatch(html,/1\.500|1,500|Claude/);
  const ids=[...d.querySelectorAll('[id]')].map(e=>e.id);assert.equal(new Set(ids).size,ids.length);
  for(const a of d.querySelectorAll('a[href^="#"]'))assert.ok(d.querySelector(a.getAttribute('href')),a.outerHTML);
  for(const l of d.querySelectorAll('label[for]'))assert.ok(d.getElementById(l.htmlFor),l.htmlFor);
  dom.window.close();
});
