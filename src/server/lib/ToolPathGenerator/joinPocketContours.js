// LunarTPP emits a separate plunge, cut and lift for each polygon edge.
// Recognize only complete closed runs in a single freshly sliced Fill model.
function hasWords(command, words) {
    return command && Object.keys(command).length === words.length
        && Object.keys(command).every(key => words.includes(key) && Number.isFinite(command[key]));
}

function isPlanar(command, g, feed) {
    if (!command || command.G !== g || command.F !== feed) {
        return false;
    }
    const prefix = feed === undefined ? 'G' : 'GF';
    return ['X', 'Y', 'XY'].some(axes => hasWords(command, prefix + axes));
}

export default function joinPocketContours(path, config) {
    const { data } = path;
    const { safetyHeight, plungeSpeed, workSpeed, jogSpeed } = config;
    if (path.from !== 'LubanEngine' || path.headType !== 'cnc' || path.mode !== 'vector'
        || path.isRotate !== false || config.pathType !== 'pocket' || config.enableTab
        || ![safetyHeight, plungeSpeed, workSpeed, jogSpeed].every(value => Number.isFinite(value) && value > 0)
        || !Array.isArray(data)) {
        return path;
    }

    const start = data.findIndex(command => command.M === 3);
    if (start < 5 || !data.slice(0, start - 5).every(command => Object.keys(command).join() === 'C')
        || !hasWords(data[start - 5], 'G') || data[start - 5].G !== 90
        || !hasWords(data[start - 4], 'G') || data[start - 4].G !== 21
        || !hasWords(data[start - 3], 'GZF') || data[start - 3].G !== 0 || data[start - 3].F !== jogSpeed
        || !hasWords(data[start - 2], 'GXY') || data[start - 2].G !== 0
        || !hasWords(data[start - 1], 'GZ') || data[start - 1].G !== 0 || data[start - 1].Z !== safetyHeight
        || !hasWords(data[start], 'MP')) {
        return path;
    }

    const result = data.slice(0, start + 1);
    let savedSeconds = 0;
    let x = data[start - 2].X;
    let y = data[start - 2].Y;
    let i = start + 1;
    while (i < data.length && data[i].M !== 5) {
        if (isPlanar(data[i], 0)) {
            x = data[i].X ?? x;
            y = data[i].Y ?? y;
            result.push(data[i++]);
        }

        const first = i;
        const depth = data[i]?.Z;
        const originX = x;
        const originY = y;
        do {
            const plunge = data[i];
            const cut = data[i + 1];
            const lift = data[i + 2];
            if (!hasWords(plunge, 'GZF') || plunge.G !== 1 || plunge.F !== plungeSpeed
                || plunge.Z !== depth || depth >= 0 || !isPlanar(cut, 1, workSpeed)
                || !hasWords(lift, 'GZ') || lift.G !== 0 || lift.Z !== safetyHeight) {
                // Unknown motion, modal change or interruption. Keep the entire model.
                return path;
            }
            x = cut.X ?? x;
            y = cut.Y ?? y;
            i += 3;
        } while (data[i]?.G === 1 && data[i].Z === depth && (x !== originX || y !== originY));

        if (i - first >= 9 && x === originX && y === originY) {
            result.push(data[first]);
            for (let j = first + 1; j < i; j += 3) {
                result.push(data[j]);
            }
            result.push(data[i - 1]);
            const cycles = (i - first) / 3 - 1;
            savedSeconds += cycles * (safetyHeight - depth) * 60 * (1 / jogSpeed + 1 / plungeSpeed);
        } else {
            for (let j = first; j < i; j++) {
                result.push(data[j]);
            }
        }
    }
    if (!savedSeconds || data[i]?.M !== 5) {
        return path;
    }
    // Keep the native estimate for retained motion, discount removed Z at nominal feeds.
    return {
        ...path,
        data: result.concat(data.slice(i)),
        estimatedTime: Math.max(0, path.estimatedTime - savedSeconds)
    };
}
