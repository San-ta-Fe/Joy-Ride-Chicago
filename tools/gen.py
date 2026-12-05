# Step 2: recolor the master map per line and day/night -> ../maps/map_<line>_<mode>.svg
# Needs: pip install lxml ; run geo.py first.  Run from anywhere:  python tools/gen.py
import json, math, re, copy, os
from lxml import etree
HERE = os.path.dirname(os.path.abspath(__file__)); OUT = os.path.join(HERE, '..', 'maps')
ns = '{http://www.w3.org/2000/svg}'; I = '{http://www.inkscape.org/namespaces/inkscape}'
d = json.load(open(os.path.join(HERE, 'geo.json')))

DATA = os.path.join(HERE, '..', 'data')
def stations(line):
    return [(s['x'], s['y']) for s in json.load(open(os.path.join(DATA, f'stations_{line}.json')))['stations']]
def on_stops(line, th=4):
    # stops of this line = map stops sitting on a station listed in data/stations_<line>.json
    pts = stations(line)
    return {s['i'] for s in d['stops'] if min(math.dist(s['c'], p) for p in pts) <= th}

# To add a line: add its path ids (see layer3 in the master map) and extra stop indexes.
LINES = {'red': dict(ids=['path8431', 'path3238'], hex='#C60C30', hide=[]),
         'blue': dict(ids=['path8433', 'path2453'], hex='#00A1DE', hide=['Jefferson Park']),
         'brown': dict(ids=['path3225', 'path8426'], hex='#62361B', hide=[]),
         'green': dict(ids=['path3245', 'path8424'], hex='#009B3A', hide=[]),
         'orange': dict(ids=['path3236', 'path8415'], hex='#F9461C', hide=[]),
         'purple': dict(ids=['path3229', 'path3605', 'path8419'], hex='#522398', hide=[]),
         'pink': dict(ids=['path3240', 'path8417'], hex='#E27EA6', hide=[]),
         'yellow': dict(ids=['path3227'], hex='#F9E300', hide=[], edge_day='#1E1A14')}
PAL = {'day': dict(gray='rgb(214,205,187)', soff='#F1EBDD', sofs='rgb(205,195,176)', son='#FBF7EC', sons='#1E1A14', lab='rgb(172,161,139)', edge=None, l1='#ffffff'),
       'night': dict(gray='rgb(62,55,44)', soff='#1B1712', sofs='rgb(70,62,49)', son='#F1EBDD', sons='#1B1712', lab='rgb(104,94,77)', edge='#F1EBDD', l1='rgb(40,35,28)')}

# Stations removed long term: their marker and label are hidden on every map (master-map units).
REMOVED = [dict(name='State/Lake', at=(193.2, 1011.2), label='State')]

def st(e, **kw):
    s = e.get('style', '')
    for k in kw:
        s = re.sub(r'(^|;)\s*' + k.replace('_', '-') + r':[^;]*', '', s)
    e.set('style', s.strip(';') + ';' + ';'.join(f'{k.replace("_", "-")}:{v}' for k, v in kw.items()))

def make(line, mode, out):
    L = LINES[line]; P = PAL[mode]
    t = etree.parse(os.path.join(HERE, 'CTA_L_map_updated.svg')); r = t.getroot()
    lay = {g.get('id'): g for g in r.iter(ns + 'g') if g.get(I + 'groupmode') == 'layer'}
    on = on_stops(line)
    sel = []
    for p in list(lay['layer3'].iter(ns + 'path')):
        if p.get('id') in L['ids']: sel.append(p)
        else: st(p, fill='none', stroke=P['gray'] + ' !important', stroke_width='5px !important', stroke_linecap='round !important', stroke_linejoin='round !important', stroke_opacity='1', opacity='1')
    for p in sel:
        par = p.getparent()
        edge = P['edge'] or L.get('edge_day')
        if edge:
            e = copy.deepcopy(p); e.set('id', p.get('id') + 'e')
            st(e, fill='none', stroke=edge + ' !important', stroke_width='12px !important', stroke_linecap='round !important', stroke_linejoin='round !important', stroke_opacity='1', opacity='1'); par.append(e)
        st(p, fill='none', stroke=L['hex'] + ' !important', stroke_width='9px !important', stroke_linecap='round !important', stroke_linejoin='round !important', stroke_opacity='1', opacity='1'); par.remove(p); par.append(p)
    for i, e in enumerate(lay['layer4'].iter(ns + 'rect')):
        e.set('rx', '5.6'); e.set('ry', '5.6')
        if i in on: st(e, fill=P['son'] + ' !important', stroke=P['sons'] + ' !important', stroke_width='2.2px !important')
        else: st(e, fill=P['soff'] + ' !important', stroke=P['sofs'] + ' !important', stroke_width='1px !important')
    names = list(lay['layer5'].iter(ns + 'text'))
    pairs = sorted((math.dist(d['stops'][i]['c'], d['names'][j]['c']), i, j) for i in on for j in range(len(names)))
    used_s = set(); used_n = set()
    for dist, i, j in pairs:
        if dist > 40: break
        if i in used_s or j in used_n: continue
        used_s.add(i); used_n.add(j)
    for j, e in enumerate(names):
        for x in [e] + list(e.iter()): st(x, fill=P['lab'] + ' !important')  # all children (fixes black patched labels)
        if j in used_n or re.sub(r'\s+', ' ', ''.join(e.itertext())).strip() in L['hide']: st(e, display='none !important')
    for tag in ('flowRoot', 'flowPara'):
        for e in lay['layer1'].iter(ns + tag): st(e, fill=P['lab'] + ' !important')
    for e in lay['layer1'].iter(ns + 'rect'): st(e, fill=P['soff'] + ' !important', stroke=P['sofs'] + ' !important', stroke_width='1px !important')
    for k in ['layer6', 'layer8']: lay[k].set('style', (lay[k].get('style') or '') + ';display:none')
    if mode == 'night':
        for k in ['layer1', 'layer7']:
            for e in lay[k].iter():
                if (e.get('style') or '').find('stroke:#ffffff') >= 0: st(e, stroke=P['l1'] + ' !important')
    # patched labels (group updates-2026) were black in both modes -> muted label color, regular weight
    for e in r.iter(ns + 'text', ns + 'tspan', ns + 'flowPara', ns + 'flowRoot'):
        s = e.get('style') or ''
        if re.search(r'fill:\s*(#000000|#000|black)\b', s): st(e, fill=P['lab'] + ' !important', font_weight='400')
    # patched stop markers (group updates-2026) -> same look as other off-line stops
    for g in r.iter(ns + 'g'):
        if g.get('id') == 'updates-2026':
            pts = stations(line); on_c = []
            for e in g.iter(ns + 'rect'):
                c = (float(e.get('x')) + float(e.get('width')) / 2, float(e.get('y')) + float(e.get('height')) / 2)
                if min(math.dist(c, p) for p in pts) <= 4:
                    on_c.append(c); e.set('rx', '5.6'); e.set('ry', '5.6'); st(e, fill=P['son'] + ' !important', stroke=P['sons'] + ' !important', stroke_width='2.2px !important')
                else: st(e, fill=P['soff'] + ' !important', stroke=P['sofs'] + ' !important')
            for e in g.iter(ns + 'text'):   # the app draws names for this line's stops, so hide the map's own
                if on_c and min(math.dist((float(e.get('x')), float(e.get('y'))), c) for c in on_c) < 30: st(e, display='none !important')
    for rm in REMOVED:
        for i, e in enumerate(lay['layer4'].iter(ns + 'rect')):   # stop markers; positions measured by geo.py
            if math.dist(d['stops'][i]['c'], rm['at']) < 5: st(e, display='none !important')
        for j, e in enumerate(names):
            if re.sub(r'\s+', ' ', ''.join(e.itertext())).strip() == rm['label'] and math.dist(d['names'][j]['c'], rm['at']) < 30: st(e, display='none !important')
    t.write(out, xml_declaration=True, encoding='utf-8')
    return len(on), len(stations(line)), len(used_n)

if __name__ == '__main__':
    os.makedirs(OUT, exist_ok=True)
    for line in LINES:
        for mode in PAL: print(line, mode, make(line, mode, os.path.join(OUT, f'map_{line}_{mode}.svg')))
