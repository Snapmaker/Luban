"""Offline, absolute metric LunarTPP vector subset. Never streams commands."""
import json
import math
import sys
from collections import Counter, defaultdict
from functools import lru_cache
from pathlib import Path

from shapely.geometry import MultiLineString, Point, Polygon


@lru_cache(maxsize=6)
def sweep(lines, radius):
    # Include stationary entries, including zero-length cuts.
    return MultiLineString(lines).buffer(radius, quad_segs=96)


def analyze(file, tool, target, jog=1500):
    pos = (0., 0., 0.)
    bounds = []
    distance, seconds, plunges = Counter(), Counter(), Counter()
    cuts = defaultdict(list)
    moves = []
    last_lift = None
    feed = None
    header = None
    for line in Path(file).read_text().splitlines():
        if line.startswith(';estimated_time(s):'):
            header = float(line.split(':')[1])
        words = line.split(';')[0].split()
        if not words:
            continue
        cmd = words.pop(0)
        if cmd in ('G90', 'G21', 'M3', 'M5'):
            last_lift = None
            continue
        values = {word[0]: float(word[1:]) for word in words}
        if cmd not in ('G0', 'G1') or values.keys() - set('XYZF'):
            raise ValueError(line)
        dest = tuple(values.get(axis, pos[i]) for i, axis in enumerate('XYZ'))
        bounds.append(dest)
        dz = dest[2] - pos[2]
        if dz and dest[:2] != pos[:2]:
            raise ValueError(line)
        if cmd == 'G1':
            feed = values.get('F', feed)
        else:
            jog = values.get('F', jog)
        if cmd == 'G1' and dz < 0:
            kind = 'plunge'
            plunges[dest[2]] += 1
            if last_lift == dest:
                distance['cycles'] += 1
        elif cmd == 'G0' and dz > 0 and pos[2] < 0:
            kind = 'retract'
        elif cmd == 'G0':
            if dest[:2] != pos[:2] and min(pos[2], dest[2]) < 0:
                raise ValueError('Rapid below surface')
            kind = 'position'
        elif not dz and dest[2] < 0:
            kind = 'cut'
            cuts[dest[2]].append((pos[:2], dest[:2]))
        else:
            raise ValueError(line)
        last_lift = pos if kind == 'retract' else None
        length = math.dist(pos, dest)
        distance[kind] += length
        seconds[kind] += length * 60 / (jog if cmd == 'G0' else feed)
        moves.append((kind, pos, dest, feed if cmd == 'G1' else jog))
        pos = dest

    cycles = distance.pop('cycles', 0)
    total = sum(distance.values())
    assert set(cuts) == set(plunges)
    areas = {}
    for z, lines in cuts.items():
        covered = sweep(tuple(lines), tool / 2)
        areas[z] = dict(remaining=target.difference(covered).area,
                        overcut=covered.difference(target).area, envelope=covered.bounds)
    stats = dict(header=header, mm=distance, total=total, noncut=total-distance['cut'],
                 z=sum(abs(a[2]-b[2]) for _, a, b, _ in moves),
                 limits=[(min(v), max(v)) for v in zip(*bounds)], depths=plunges,
                 plunges=sum(plunges.values()), retracts=sum(m[0] == 'retract' for m in moves),
                 cycles=cycles, seconds=seconds, nominal=sum(seconds.values()), areas=areas)
    return stats, moves


def geometry(name, spec):
    x, y = 82.55, 87.55
    if name in ('A', 'B', 'C', 'near', 'alternate', 'firstProbe'):
        return Point(x, y).buffer(spec['width']/2, quad_segs=1024)
    result = Polygon()
    for ring in spec['contours']:
        result = result.symmetric_difference(Polygon([
            (x + u - spec['width']/2, y + spec['height']/2 - v) for u, v in ring]))
    return result


def report(directory):
    results = {}
    for meta in sorted(directory.glob('*.json')):
        spec = json.loads(meta.read_text())
        name = meta.stem
        target = geometry(name, spec)
        for variant in ('original', 'fixed', 'spiral'):
            file = directory / f'{name}-{variant}.cnc'
            if not file.exists():
                continue
            stats, moves = analyze(file, spec['tool'], target)
            results[file.stem] = stats
            assert list(stats['depths']) == [-min(i * .25, spec['depth'])
                                             for i in range(1, math.ceil(spec['depth']/.25)+1)]
            if variant == 'original':
                before, raw = stats, moves
            if variant == 'fixed':
                assert stats['areas'] == before['areas']
                expected = []
                for move in raw:
                    if move[0] == 'plunge' and expected and expected[-1][0] == 'retract' and expected[-1][1] == move[2]:
                        expected.pop()
                    else:
                        expected.append(move)
                assert moves == expected, name
            a = next(iter(stats['areas'].values()))
            print(file.stem, stats['plunges'], stats['cycles'], round(stats['nominal'], 2),
                  round(a['remaining'], 4), round(a['overcut'], 4))
    return results


if __name__ == '__main__':
    directory = Path(sys.argv[1])
    results = report(directory)
    for label, file in zip(('firstProbe', 'A'), sys.argv[2:]):
        target = Point(82.55, 87.55).buffer(15, quad_segs=1024)
        stats, moves = analyze(file, 1.5 if label == 'firstProbe' else 6.35, target)
        generated = results[label + '-original']
        assert stats['depths'] == generated['depths']
        def commands(f):
            return [s.split() for s in Path(f).read_text().splitlines() if s.startswith(('G', 'M'))]
        source, replica = commands(file), commands(directory / (label + '-replica.cnc'))
        assert source == replica
        results[label + '-reference'] = stats
        print(label, stats['header'], stats['plunges'], stats['cycles'], stats['seconds'],
              'different lines', sum(a != b for a, b in zip(source, replica)))
    (directory.parent / 'metrics.json').write_text(json.dumps(results, indent=2))
