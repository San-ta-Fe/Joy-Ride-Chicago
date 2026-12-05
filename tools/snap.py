# Adds main-map positions (mx, my) to stations that only exist in the Downtown inset,
# so page 2 can draw the whole route on one map.  Run after geo.py:  python tools/snap.py
import json, math, os, glob
HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(os.path.join(HERE, 'geo.json')))
src = open(os.path.join(HERE, 'gen.py')).read()
LINES = eval(src[src.index('LINES = {') + 8: src.index('PAL = {')].strip())
# inset Loop rectangle -> main-map Loop rectangle (map units)
IN = (86, 1013, 251, 1205); MAIN = (608, 745, 644, 788)
def to_main(x, y):
    return (MAIN[0] + (x - IN[0]) / (IN[2] - IN[0]) * (MAIN[2] - MAIN[0]),
            MAIN[1] + (y - IN[1]) / (IN[3] - IN[1]) * (MAIN[3] - MAIN[1]))
in_inset = lambda p: p[0] < 285 and p[1] > 955
for f in sorted(glob.glob(os.path.join(HERE, '..', 'data', 'stations_*.json'))):
    data = json.load(open(f)); line = data['line']
    pts = [p for pid in LINES[line]['ids'] for p in d['paths'][pid] if not in_inset(p)]
    n = 0
    for s in data['stations']:
        if s.get('inset') or in_inset((s['x'], s['y'])):
            g = to_main(s['x'], s['y'])
            q = min(pts, key=lambda p: math.dist(p, g))     # snap onto this line's own track
            s['mx'], s['my'] = round(q[0], 1), round(q[1], 1); n += 1
    txt = json.dumps(data, indent=1, ensure_ascii=False)
    open(f, 'w').write(txt); print(line, n, 'inset stations placed')
