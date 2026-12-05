# Step 1: read stop, label and line positions from the master map -> tools/geo.json
# Needs: pip install playwright && playwright install chromium.  Run:  python tools/geo.py
import json, os
from playwright.sync_api import sync_playwright
HERE = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(HERE, 'gen.py')).read()
LINES = eval(src[src.index('LINES = {') + 8: src.index('PAL = {')].strip())
IDS = [i for L in LINES.values() for i in L['ids']]
svg = open(os.path.join(HERE, 'CTA_L_map_updated.svg')).read()
page = os.path.join(HERE, '_master.html')
open(page, 'w').write('<html><body style="margin:0">' + svg[svg.find('<svg'):] + '</body></html>')
JS = '''(ids) => {
 const svg=document.querySelector('svg'), inv=svg.getScreenCTM().inverse();
 const pt=(x,y)=>{const p=svg.createSVGPoint();p.x=x;p.y=y;const q=p.matrixTransform(inv);return [q.x,q.y]};
 const ctr=e=>{const b=e.getBoundingClientRect();return pt(b.x+b.width/2,b.y+b.height/2)};
 const layer=id=>[...svg.querySelectorAll('g')].find(g=>g.getAttribute('id')===id);
 const stops=[...layer('layer4').querySelectorAll('rect')].map((e,i)=>({i,c:ctr(e)}));
 const names=[...layer('layer5').querySelectorAll('text')].map((e,i)=>({i,c:ctr(e),t:e.textContent.replace(/\\s+/g,' ').trim()}));
 const paths={};
 for(const id of ids){ const p=svg.querySelector('#'+id); if(!p) continue; const L=p.getTotalLength(), m=p.getScreenCTM(), pts=[];
  for(let s=0;s<=L;s+=2){const q=p.getPointAtLength(s);const sp=svg.createSVGPoint();sp.x=q.x;sp.y=q.y;const r=sp.matrixTransform(m).matrixTransform(inv);pts.push([r.x,r.y])}
  paths[id]=pts; }
 return {stops,names,paths}; }'''
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page(viewport={'width': 800, 'height': 1400})
    pg.goto('file://' + page); pg.wait_for_timeout(500); d = pg.evaluate(JS, IDS); b.close()
os.remove(page)
json.dump(d, open(os.path.join(HERE, 'geo.json'), 'w'))
print(len(d['stops']), 'stops,', len(d['names']), 'names,', {k: len(v) for k, v in d['paths'].items()})
