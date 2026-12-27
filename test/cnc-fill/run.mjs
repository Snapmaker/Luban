import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = file => fs.readFileSync(path.resolve(root, file), 'utf8');
// Load the actual ES modules without booting Electron or its machine registry.
async function load(file) {
    const source = read(file).replace("import { HEAD_CNC, HEAD_LASER, HEAD_PRINTING } from '../../constants';",
        "const HEAD_CNC = 'cnc', HEAD_LASER = 'laser', HEAD_PRINTING = 'printing';");
    return (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
}
const join = await load('src/server/lib/ToolPathGenerator/joinPocketContours.js');
const Generator = await load('src/server/lib/GcodeGenerator/GcodeGenerator.js');
const engine = process.env.LUNAR || path.join(root, 'node_modules/@snapmaker/snapmaker-lunar/engine/Windows-x64/LunarTPP.exe');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fill-'));
const output = process.argv[2] || dir;
fs.mkdirSync(output, { recursive: true });
const write = (name, value) => fs.writeFileSync(path.join(output, name), value);
const ring = (r, x = r, y = r, count = 64) => Array.from({ length: count }, (_, i) => {
    const angle = 2 * Math.PI * i / count;
    return [x + r * Math.cos(angle), y + r * Math.sin(angle)];
});
const box = (w, h) => [[0, 0], [w, 0], [w, h], [0, h]];
const rounded = [[25, 15], [5, 15], [5, 5], [25, 5]].flatMap(([x, y], i) => ring(5, x, y).slice(i * 16, i * 16 + 17));
const cases = [
    ['A', 30, 30, [ring(15)], 2],
    ['B', 118, 118, [ring(59, 59, 59, 256)], 12.91],
    ['C', 108.6, 108.6, [ring(54.3, 54.3, 54.3, 256)], 15.66],
    ['small', 12, 9, [box(12, 9)]],
    ['large', 120, 90, [box(120, 90)]],
    ['rounded', 30, 20, [rounded]],
    ['concave', 30, 30, [[[0, 0], [30, 0], [30, 10], [10, 10], [10, 30], [0, 30]]]],
    ['island', 40, 40, [ring(20), ring(6, 20, 20).reverse()]],
    ['separate', 50, 20, [ring(10), ring(10, 40, 10)]],
    ['nested', 60, 60, [ring(30), ring(17, 30, 30).reverse(), ring(7, 30, 30)]],
    ['channel', 30, 6.6, [box(30, 6.6)]],
    ['near', 6.5, 6.5, [ring(3.25)]],
    ['alternate', 30, 30, [ring(15)], 0.62, 3.175, 0.8],
    ['firstProbe', 30, 30, [ring(15)], 2, 1.5]
];

for (const [name, width, height, contours, depth = 0.42, tool = 6.35, step = 1.5] of cases) {
    const settings = JSON.parse(read('test/cnc-fill/fixture.json'));
    const model = settings.data[0];
    const config = model.gcodeConfig;
    Object.assign(config, { targetDepth: depth, stepOver: step, fillDensity: 1 / step });
    Object.assign(model.transformation, { width, height });
    Object.assign(model.toolParams, { toolDiameter: tool, toolShaftDiameter: tool });
    const d = contours.map(points => 'M' + points.join(' L') + ' Z').join(' ');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><path d="${d}"/></svg>`;
    fs.writeFileSync(path.join(dir, 'circle.svg'), svg);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
    fs.rmSync(path.join(dir, 'out.json'), { force: true });
    execFileSync(engine, ['slicecnc', '-j', path.join(dir, 'settings.json'), '-l', dir, '-o', dir], { stdio: 'pipe' });
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'out.json')));
    const fixed = join(raw, config);
    const serialize = obj => new Generator().parseAsCNC(obj, config).join('\n') + '\n';
    const preserve = obj => obj.data.filter(c => c.Z === undefined);
    assert.deepEqual(preserve(raw), preserve(fixed));
    assert.deepEqual(join(fixed, config), fixed);
    assert.equal(join(raw, { ...config, enableTab: true }), raw);
    assert.equal(join(raw, { ...config, pathType: 'outline' }), raw);
    for (const change of [{ isRotate: true }, { headType: 'laser' }, { from: 'legacy' }]) {
        const other = { ...raw, ...change };
        assert.equal(join(other, config), other);
    }
    const entries = obj => obj.data.filter(c => c.G === 1 && c.Z < 0);
    assert.equal(Number(entries(fixed).at(-1)?.Z.toFixed(2)), -depth, name);
    if (name === 'A') {
        assert.equal(entries(raw).length, 632);
        assert.equal(entries(fixed).length, 128);
        assert.equal(raw.estimatedTime, 1725.918);
        for (const interruption of [{ G: 91 }, { G: 4, P: 100 }, { T: 2 }, { G: 54 }, { G: 1, Z: -0.1 }]) {
            const changed = JSON.parse(JSON.stringify(raw));
            changed.data.splice(73, 0, interruption);
            assert.equal(join(changed, config), changed);
        }
        write('reference.svg', svg);
    }
    console.log(name, entries(raw).length, entries(fixed).length, raw.estimatedTime);
    write(name + '.json', JSON.stringify({ width, height, depth, contours, tool, step, native: raw.estimatedTime, adjusted: fixed.estimatedTime }));
    write(name + '-original.cnc', serialize(raw));
    write(name + '-fixed.cnc', serialize(fixed));
    if (name === 'A' || name === 'firstProbe') {
        // Both supplied headers put the bounding-box midpoint 1 micron below nominal.
        Object.assign(model.transformation, { positionX: 82.549, positionY: 87.549 });
        fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
        fs.rmSync(path.join(dir, 'out.json'));
        execFileSync(engine, ['slicecnc', '-j', path.join(dir, 'settings.json'), '-l', dir, '-o', dir], { stdio: 'pipe' });
        const replica = JSON.parse(fs.readFileSync(path.join(dir, 'out.json')));
        write(name + '-replica.cnc', serialize(replica));
    }
}
console.log(output);
