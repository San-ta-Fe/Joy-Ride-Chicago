# Step 3: store the drawn track between neighbouring stations, so the app can grey out
# the track next to a skipped stop (data/skips.json).  Run after geo.py:  python tools/tracks.py
# Each line's own drawn track is used (its own lane in the Downtown zoom), else any line's.
# Adds to each station "trk": {"m": [[x,y],...]} (main map) and, for Downtown inset stations,
# "i": [[x,y],...] (inset), the track from its parent station (prev, else the station before) to it.
import json, math, os, glob
HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(os.path.join(HERE, 'geo.json')))
src = open(os.path.join(HERE, 'gen.py')).read()
LINES = eval(src[src.index('LINES = {') + 8: src.index('PAL = {')].strip())
ALL = [i for L in LINES.values() for i in L['ids']]

def simplify(pts, tol=1.2):            # Douglas-Peucker
    if len(pts) < 3: return pts
    a, b = pts[0], pts[-1]; L = math.dist(a, b) or 1e-9
    dist = lambda p: abs((b[0] - a[0]) * (a[1] - p[1]) - (a[0] - p[0]) * (b[1] - a[1])) / L
    k, m = max(((i, dist(p)) for i, p in enumerate(pts[1:-1], 1)), key=lambda t: t[1])
    return simplify(pts[:k + 1], tol)[:-1] + simplify(pts[k:], tol) if m > tol else [a, b]

def track(ids, A, B):
    best = None
    for pid in ids:
        P = d['paths'][pid]
        ia = min(range(len(P)), key=lambda k: math.dist(P[k], A)); ib = min(range(len(P)), key=lambda k: math.dist(P[k], B))
        err = math.dist(P[ia], A) + math.dist(P[ib], B)
        if best is None or err < best[0]: best = (err, P, ia, ib)
    err, P, ia, ib = best
    if err > 30 and ids is not ALL: return track(ALL, A, B)   # shared track (the Loop): try every line's paths
    if err > 30: return [list(A), list(B)]          # not on one drawn path: straight line
    seg = P[ia:ib + 1] if ia <= ib else P[ib:ia + 1][::-1]
    if math.dist(P[0], P[-1]) < 3:                   # closed loop: take the shorter way round
        alt = (P[ia:] + P[:ib + 1]) if ia > ib else (P[ia::-1] + P[:ib - 1:-1])
        ln = lambda s: sum(math.dist(s[k], s[k + 1]) for k in range(len(s) - 1))
        if ln(alt) < ln(seg): seg = alt
    return [[round(x, 1), round(y, 1)] for x, y in simplify([list(p) for p in seg])]

# whole track network (every line's drawn track, joined where tracks meet) for Loop shortcuts
import heapq
NODES, NB = [], {}
for pid in ALL:
    P = d['paths'][pid]; base = len(NODES); NODES.extend(P)
    for k in range(len(P) - 1): NB.setdefault(base + k, []).append(base + k + 1); NB.setdefault(base + k + 1, []).append(base + k)
grid = {}
for n, (x, y) in enumerate(NODES): grid.setdefault((int(x // 3), int(y // 3)), []).append(n)
for n, (x, y) in enumerate(NODES):
    gx, gy = int(x // 3), int(y // 3)
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            for m in grid.get((gx + dx, gy + dy), []):
                if m != n and math.dist(NODES[n], NODES[m]) < 2.5: NB.setdefault(n, []).append(m)
def network(A, B):
    a = min(range(len(NODES)), key=lambda n: math.dist(NODES[n], A)); b = min(range(len(NODES)), key=lambda n: math.dist(NODES[n], B))
    D, P, h = {a: 0}, {}, [(0, a)]
    while h:
        dd, u = heapq.heappop(h)
        if u == b: break
        if dd > D[u]: continue
        for v in NB.get(u, []):
            nd = dd + math.dist(NODES[u], NODES[v])
            if nd < D.get(v, 1e18): D[v] = nd; P[v] = u; heapq.heappush(h, (nd, v))
    r = [b]
    while r[-1] != a: r.append(P[r[-1]])
    pts = [list(A)] + [list(NODES[n]) for n in r[::-1]] + [list(B)]
    return [[round(x, 1), round(y, 1)] for x, y in simplify(pts)]

for f in sorted(glob.glob(os.path.join(HERE, '..', 'data', 'stations_*.json'))):
    data = json.load(open(f)); S = data['stations']; ids = LINES[data['line']]['ids']
    for i, s in enumerate(S):
        s.pop('trk', None)
        p = s.get('prev', i - 1)
        if p < 0: continue
        a, t = S[p], {}
        t['m'] = track(ids, (a.get('mx', a['x']), a.get('my', a['y'])), (s.get('mx', s['x']), s.get('my', s['y'])))
        if 'mx' in a and 'mx' in s: t['i'] = track(ids, (a['x'], a['y']), (s['x'], s['y']))
        s['trk'] = t
    # Loop shortcuts ("links"): the track the train uses, drawn in line colour over greyed bypassed track
    data.pop('linkTrk', None)
    for a_, b_, _w in data.get('links', []):
        A, B = S[a_], S[b_]
        t = {'m': network((A.get('mx', A['x']), A.get('my', A['y'])), (B.get('mx', B['x']), B.get('my', B['y'])))}
        if 'mx' in A and 'mx' in B: t['i'] = network((A['x'], A['y']), (B['x'], B['y']))
        data.setdefault('linkTrk', {})[f'{a_}-{b_}'] = t
    open(f, 'w').write(json.dumps(data, indent=1, ensure_ascii=False)); print(data['line'], 'tracks stored')
