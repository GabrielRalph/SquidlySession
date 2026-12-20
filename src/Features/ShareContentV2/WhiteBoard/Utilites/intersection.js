/**
 * Path intersection, adapted from Snap.svg (licensed Apache-2.0).
 *
 * @see https://github.com/adobe-webplatform/Snap.svg/blob/master/src/path.js
 *
 * Every path is converted to absolute cubic bezier segments, each pair of
 * segments whose bounding boxes overlap is approximated by line segments and
 * those line segments are intersected.
 *
 * This module is stateless, the same input always gives the same output.
 */

/* eslint no-fallthrough: "off" */

const { PI, min, max, pow, abs, sqrt, sin, cos, tan, asin } = Math;

const PATH_COMMAND = /([a-z])[\s,]*((-?\d*\.?\d*(?:e[-+]?\d+)?[\s]*,?[\s]*)+)/ig;
const PATH_VALUES = /(-?\d*\.?\d*(?:e[-+]?\d+)?)[\s]*,?[\s]*/ig;
const PARAM_COUNTS = { a: 7, c: 6, h: 1, l: 2, m: 2, q: 4, s: 4, t: 2, v: 1, z: 0 };

/* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ PATH PARSING ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */

/**
 * Parse a path string into a list of commands e.g. [["M", 0, 0], ["L", 1, 1]].
 * A list of commands is copied as is.
 * @param {string|Array} pathString
 * @return {?Array}
 */
function parsePathString(pathString) {
    if (!pathString) return null;

    if (Array.isArray(pathString) && Array.isArray(pathString[0])) {
        return pathString.map(cmd => [...cmd]);
    }

    // NOTE: don't parse with String.replace callbacks, terser (compress.unsafe)
    // treats String.replace as pure and removes calls whose result is unused.
    let data = [];
    for (let [, cmd, values] of String(pathString).matchAll(PATH_COMMAND)) {
        let name = cmd.toLowerCase();
        let params = [];
        for (let [, value] of values.matchAll(PATH_VALUES)) {
            value && params.push(+value);
        }

        // extra pairs after a move are implicit line commands
        if (name == 'm' && params.length > 2) {
            data.push([cmd, ...params.splice(0, 2)]);
            name = 'l';
            cmd = cmd == 'm' ? 'l' : 'L';
        }

        while (params.length >= PARAM_COUNTS[name]) {
            data.push([cmd, ...params.splice(0, PARAM_COUNTS[name])]);
            if (!PARAM_COUNTS[name]) break;
        }
    }

    return data;
}

/**
 * Convert all commands of a path to absolute commands.
 * @param {string|Array} path
 * @return {Array}
 */
function pathToAbsolute(path) {
    let pathArray = parsePathString(path);

    if (!pathArray || !pathArray.length) {
        return [['M', 0, 0]];
    }

    let res = [],
        x = 0,
        y = 0,
        mx = 0,
        my = 0,
        start = 0;

    if (pathArray[0][0] == 'M') {
        x = +pathArray[0][1];
        y = +pathArray[0][2];
        mx = x;
        my = y;
        start++;
        res[0] = ['M', x, y];
    }

    for (let i = start; i < pathArray.length; i++) {
        let r = [];
        let pa = pathArray[i];
        res.push(r);

        if (pa[0] != pa[0].toUpperCase()) {
            r[0] = pa[0].toUpperCase();

            switch (r[0]) {
                case 'A':
                    r[1] = pa[1];
                    r[2] = pa[2];
                    r[3] = pa[3];
                    r[4] = pa[4];
                    r[5] = pa[5];
                    r[6] = +pa[6] + x;
                    r[7] = +pa[7] + y;
                    break;
                case 'V':
                    r[1] = +pa[1] + y;
                    break;
                case 'H':
                    r[1] = +pa[1] + x;
                    break;
                case 'M':
                    mx = +pa[1] + x;
                    my = +pa[2] + y;
                default:
                    for (let j = 1; j < pa.length; j++) {
                        r[j] = +pa[j] + ((j % 2) ? x : y);
                    }
            }
        } else {
            for (let k = 0; k < pa.length; k++) {
                r[k] = pa[k];
            }
        }

        switch (r[0]) {
            case 'Z':
                x = +mx;
                y = +my;
                break;
            case 'H':
                x = r[1];
                break;
            case 'V':
                y = r[1];
                break;
            case 'M':
                mx = r[r.length - 2];
                my = r[r.length - 1];
            default:
                x = r[r.length - 2];
                y = r[r.length - 1];
        }
    }

    return res;
}

/* ~~~~~~~~~~~~~~~~~~~~~~~~ CONVERSION TO CUBICS ~~~~~~~~~~~~~~~~~~~~~~~~~ */

function lineToCurve(x1, y1, x2, y2) {
    return [x1, y1, x2, y2, x2, y2];
}

function quadraticToCurve(x1, y1, ax, ay, x2, y2) {
    const _13 = 1 / 3, _23 = 2 / 3;
    return [
        _13 * x1 + _23 * ax,
        _13 * y1 + _23 * ay,
        _13 * x2 + _23 * ax,
        _13 * y2 + _23 * ay,
        x2,
        y2
    ];
}

function rotate(x, y, rad) {
    return {
        x: x * cos(rad) - y * sin(rad),
        y: x * sin(rad) + y * cos(rad)
    };
}

/**
 * Convert an elliptical arc to a list of cubic bezier control points.
 * @see http://www.w3.org/TR/SVG11/implnote.html#ArcImplementationNotes
 */
function arcToCurve(x1, y1, rx, ry, angle, large_arc_flag, sweep_flag, x2, y2, recursive) {
    const _120 = PI * 120 / 180;
    let rad = PI / 180 * (+angle || 0),
        res = [],
        f1, f2, cx, cy;

    if (!recursive) {
        let xy = rotate(x1, y1, -rad);
        x1 = xy.x;
        y1 = xy.y;
        xy = rotate(x2, y2, -rad);
        x2 = xy.x;
        y2 = xy.y;

        let x = (x1 - x2) / 2,
            y = (y1 - y2) / 2;

        let h = (x * x) / (rx * rx) + (y * y) / (ry * ry);
        if (h > 1) {
            h = sqrt(h);
            rx = h * rx;
            ry = h * ry;
        }

        let rx2 = rx * rx,
            ry2 = ry * ry,
            k = (large_arc_flag == sweep_flag ? -1 : 1) *
                sqrt(abs((rx2 * ry2 - rx2 * y * y - ry2 * x * x) / (rx2 * y * y + ry2 * x * x)));

        cx = k * rx * y / ry + (x1 + x2) / 2;
        cy = k * -ry * x / rx + (y1 + y2) / 2;
        f1 = asin(((y1 - cy) / ry).toFixed(9));
        f2 = asin(((y2 - cy) / ry).toFixed(9));

        f1 = x1 < cx ? PI - f1 : f1;
        f2 = x2 < cx ? PI - f2 : f2;
        f1 < 0 && (f1 = PI * 2 + f1);
        f2 < 0 && (f2 = PI * 2 + f2);

        if (sweep_flag && f1 > f2) {
            f1 = f1 - PI * 2;
        }
        if (!sweep_flag && f2 > f1) {
            f2 = f2 - PI * 2;
        }
    } else {
        [f1, f2, cx, cy] = recursive;
    }

    let df = f2 - f1;

    // split arcs larger than 120 degrees
    if (abs(df) > _120) {
        let f2old = f2,
            x2old = x2,
            y2old = y2;

        f2 = f1 + _120 * (sweep_flag && f2 > f1 ? 1 : -1);
        x2 = cx + rx * cos(f2);
        y2 = cy + ry * sin(f2);
        res = arcToCurve(x2, y2, rx, ry, angle, 0, sweep_flag, x2old, y2old, [f2, f2old, cx, cy]);
    }

    df = f2 - f1;

    let c1 = cos(f1),
        s1 = sin(f1),
        c2 = cos(f2),
        s2 = sin(f2),
        t = tan(df / 4),
        hx = 4 / 3 * rx * t,
        hy = 4 / 3 * ry * t,
        m1 = [x1, y1],
        m2 = [x1 + hx * s1, y1 - hy * c1],
        m3 = [x2 + hx * s2, y2 - hy * c2],
        m4 = [x2, y2];

    m2[0] = 2 * m1[0] - m2[0];
    m2[1] = 2 * m1[1] - m2[1];

    if (recursive) {
        return [m2, m3, m4].concat(res);
    }

    res = [m2, m3, m4].concat(res).join().split(',');
    let newres = [];
    for (let i = 0; i < res.length; i++) {
        newres[i] = i % 2 ? rotate(res[i - 1], res[i], rad).y : rotate(res[i], res[i + 1], rad).x;
    }
    return newres;
}

/**
 * Convert a path to a list of absolute commands where every command
 * other than the initial M is a cubic bezier (C).
 * @param {string|Array} path
 * @return {Array}
 */
function pathToCurve(path) {
    let curvedPath = pathToAbsolute(path),
        attrs = { x: 0, y: 0, bx: 0, by: 0, X: 0, Y: 0, qx: null, qy: null },
        pathCommands = [], // path commands of the original path
        pfirst = '',       // current command of the original path
        pathCommand = '';  // previous command of the original path

    function processPath(path, d, pathCommand) {
        let nx, ny;

        if (!path) {
            return ['C', d.x, d.y, d.x, d.y, d.x, d.y];
        }

        !(path[0] in { T: 1, Q: 1 }) && (d.qx = d.qy = null);

        switch (path[0]) {
            case 'M':
                d.X = path[1];
                d.Y = path[2];
                break;
            case 'A':
                path = ['C', ...arcToCurve(d.x, d.y, ...path.slice(1))];
                break;
            case 'S':
                // reflect the previous control point if the previous command was C/S
                if (pathCommand == 'C' || pathCommand == 'S') {
                    nx = d.x * 2 - d.bx;
                    ny = d.y * 2 - d.by;
                } else {
                    nx = d.x;
                    ny = d.y;
                }
                path = ['C', nx, ny, ...path.slice(1)];
                break;
            case 'T':
                // reflect the previous control point if the previous command was Q/T
                if (pathCommand == 'Q' || pathCommand == 'T') {
                    d.qx = d.x * 2 - d.qx;
                    d.qy = d.y * 2 - d.qy;
                } else {
                    d.qx = d.x;
                    d.qy = d.y;
                }
                path = ['C', ...quadraticToCurve(d.x, d.y, d.qx, d.qy, path[1], path[2])];
                break;
            case 'Q':
                d.qx = path[1];
                d.qy = path[2];
                path = ['C', ...quadraticToCurve(d.x, d.y, path[1], path[2], path[3], path[4])];
                break;
            case 'L':
                path = ['C', ...lineToCurve(d.x, d.y, path[1], path[2])];
                break;
            case 'H':
                path = ['C', ...lineToCurve(d.x, d.y, path[1], d.y)];
                break;
            case 'V':
                path = ['C', ...lineToCurve(d.x, d.y, d.x, path[1])];
                break;
            case 'Z':
                path = ['C', ...lineToCurve(d.x, d.y, d.X, d.Y)];
                break;
        }

        return path;
    }

    // An arc may produce more than one cubic, split those into separate commands
    function fixArc(pp, i) {
        if (pp[i].length > 7) {
            pp[i].shift();
            let pi = pp[i];

            while (pi.length) {
                pathCommands[i] = 'A';
                pp.splice(i++, 0, ['C', ...pi.splice(0, 6)]);
            }

            pp.splice(i, 1);
        }
    }

    for (let i = 0; i < curvedPath.length; i++) {
        curvedPath[i] && (pfirst = curvedPath[i][0]);

        // C is not saved yet, because it may be the result of a conversion
        if (pfirst != 'C') {
            pathCommands[i] = pfirst;
            i && (pathCommand = pathCommands[i - 1]);
        }
        curvedPath[i] = processPath(curvedPath[i], attrs, pathCommand);

        // A is the only command which may produce multiple Cs
        if (pathCommands[i] != 'A' && pfirst == 'C') pathCommands[i] = 'C';

        fixArc(curvedPath, i);

        let seg = curvedPath[i],
            seglen = seg.length;

        attrs.x = seg[seglen - 2];
        attrs.y = seg[seglen - 1];
        attrs.bx = parseFloat(seg[seglen - 4]) || attrs.x;
        attrs.by = parseFloat(seg[seglen - 3]) || attrs.y;
    }

    return curvedPath;
}

/* ~~~~~~~~~~~~~~~~~~~~~~~~~~~ BEZIER GEOMETRY ~~~~~~~~~~~~~~~~~~~~~~~~~~~ */

function fixError(number) {
    return Math.round(number * 100000000000) / 100000000000;
}

function rectBBox(x, y, width, height) {
    return {
        x: x,
        y: y,
        width: width,
        height: height,
        x2: x + width,
        y2: y + height
    };
}

function isPointInsideBBox(bbox, x, y) {
    return x >= bbox.x &&
        x <= bbox.x2 &&
        y >= bbox.y &&
        y <= bbox.y2;
}

function isBBoxIntersect(bbox1, bbox2) {
    return isPointInsideBBox(bbox2, bbox1.x, bbox1.y)
        || isPointInsideBBox(bbox2, bbox1.x2, bbox1.y)
        || isPointInsideBBox(bbox2, bbox1.x, bbox1.y2)
        || isPointInsideBBox(bbox2, bbox1.x2, bbox1.y2)
        || isPointInsideBBox(bbox1, bbox2.x, bbox2.y)
        || isPointInsideBBox(bbox1, bbox2.x2, bbox2.y)
        || isPointInsideBBox(bbox1, bbox2.x, bbox2.y2)
        || isPointInsideBBox(bbox1, bbox2.x2, bbox2.y2)
        || (bbox1.x < bbox2.x2 && bbox1.x > bbox2.x
            || bbox2.x < bbox1.x2 && bbox2.x > bbox1.x)
        && (bbox1.y < bbox2.y2 && bbox1.y > bbox2.y
            || bbox2.y < bbox1.y2 && bbox2.y > bbox1.y);
}

/**
 * Bounding box of a cubic bezier curve.
 * @see http://blog.hackers-cafe.net/2009/06/how-to-calculate-bezier-curves-bounding.html
 */
function curveBBox(x0, y0, x1, y1, x2, y2, x3, y3) {
    let tvalues = [],
        bounds = [[], []];

    for (let i = 0; i < 2; ++i) {
        let a, b, c;
        if (i == 0) {
            b = 6 * x0 - 12 * x1 + 6 * x2;
            a = -3 * x0 + 9 * x1 - 9 * x2 + 3 * x3;
            c = 3 * x1 - 3 * x0;
        } else {
            b = 6 * y0 - 12 * y1 + 6 * y2;
            a = -3 * y0 + 9 * y1 - 9 * y2 + 3 * y3;
            c = 3 * y1 - 3 * y0;
        }

        if (abs(a) < 1e-12) {
            if (abs(b) < 1e-12) continue;

            let t = -c / b;
            if (0 < t && t < 1) tvalues.push(t);
            continue;
        }

        let b2ac = b * b - 4 * c * a;
        if (b2ac < 0) continue;

        let sqrtb2ac = sqrt(b2ac);
        let t1 = (-b + sqrtb2ac) / (2 * a);
        if (0 < t1 && t1 < 1) tvalues.push(t1);

        let t2 = (-b - sqrtb2ac) / (2 * a);
        if (0 < t2 && t2 < 1) tvalues.push(t2);
    }

    let j = tvalues.length,
        jlen = j;

    while (j--) {
        let t = tvalues[j];
        let mt = 1 - t;
        bounds[0][j] = (mt * mt * mt * x0) + (3 * mt * mt * t * x1) + (3 * mt * t * t * x2) + (t * t * t * x3);
        bounds[1][j] = (mt * mt * mt * y0) + (3 * mt * mt * t * y1) + (3 * mt * t * t * y2) + (t * t * t * y3);
    }

    bounds[0][jlen] = x0;
    bounds[1][jlen] = y0;
    bounds[0][jlen + 1] = x3;
    bounds[1][jlen + 1] = y3;
    bounds[0].length = bounds[1].length = jlen + 2;

    return {
        x0: min(...bounds[0]),
        y0: min(...bounds[1]),
        x1: max(...bounds[0]),
        y1: max(...bounds[1])
    };
}

function bezierBBox(bez) {
    let bbox = curveBBox(...bez);
    return rectBBox(bbox.x0, bbox.y0, bbox.x1 - bbox.x0, bbox.y1 - bbox.y0);
}

function base3(t, p1, p2, p3, p4) {
    let t1 = -3 * p1 + 9 * p2 - 9 * p3 + 3 * p4,
        t2 = t * t1 + 6 * p1 - 12 * p2 + 6 * p3;
    return t * t2 - 3 * p1 + 3 * p2;
}

/** Length of a cubic bezier, by Gauss-Legendre quadrature */
function bezlen(x1, y1, x2, y2, x3, y3, x4, y4) {
    const Tvalues = [-.1252, .1252, -.3678, .3678, -.5873, .5873, -.7699, .7699, -.9041, .9041, -.9816, .9816];
    const Cvalues = [0.2491, 0.2491, 0.2335, 0.2335, 0.2032, 0.2032, 0.1601, 0.1601, 0.1069, 0.1069, 0.0472, 0.0472];
    const z2 = 0.5;
    let sum = 0;

    for (let i = 0; i < Tvalues.length; i++) {
        let ct = z2 * Tvalues[i] + z2,
            xbase = base3(ct, x1, x2, x3, x4),
            ybase = base3(ct, y1, y2, y3, y4);
        sum += Cvalues[i] * sqrt(xbase * xbase + ybase * ybase);
    }

    return z2 * sum;
}

/** Point on a cubic bezier at parameter t */
function findDotsAtSegment(p1x, p1y, c1x, c1y, c2x, c2y, p2x, p2y, t) {
    let t1 = 1 - t,
        t13 = pow(t1, 3),
        t12 = pow(t1, 2),
        t2 = t * t,
        t3 = t2 * t,
        x = t13 * p1x + t12 * 3 * t * c1x + t1 * 3 * t * t * c2x + t3 * p2x,
        y = t13 * p1y + t12 * 3 * t * c1y + t1 * 3 * t * t * c2y + t3 * p2y;

    return {
        x: fixError(x),
        y: fixError(y)
    };
}

function isLine(bez) {
    return (
        bez[0] === bez[2] &&
        bez[1] === bez[3] &&
        bez[4] === bez[6] &&
        bez[5] === bez[7]
    );
}

/** Intersection point of two line segments, or undefined */
function intersectLines(x1, y1, x2, y2, x3, y3, x4, y4) {
    if (
        max(x1, x2) < min(x3, x4) ||
        min(x1, x2) > max(x3, x4) ||
        max(y1, y2) < min(y3, y4) ||
        min(y1, y2) > max(y3, y4)
    ) {
        return;
    }

    let nx = (x1 * y2 - y1 * x2) * (x3 - x4) - (x1 - x2) * (x3 * y4 - y3 * x4),
        ny = (x1 * y2 - y1 * x2) * (y3 - y4) - (y1 - y2) * (x3 * y4 - y3 * x4),
        denominator = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);

    if (!denominator) {
        return;
    }

    let px = fixError(nx / denominator),
        py = fixError(ny / denominator),
        px2 = +px.toFixed(2),
        py2 = +py.toFixed(2);

    if (
        px2 < +min(x1, x2).toFixed(2) ||
        px2 > +max(x1, x2).toFixed(2) ||
        px2 < +min(x3, x4).toFixed(2) ||
        px2 > +max(x3, x4).toFixed(2) ||
        py2 < +min(y1, y2).toFixed(2) ||
        py2 > +max(y1, y2).toFixed(2) ||
        py2 < +min(y3, y4).toFixed(2) ||
        py2 > +max(y3, y4).toFixed(2)
    ) {
        return;
    }

    return { x: px, y: py };
}

/**
 * Intersections of two cubic beziers, each approximated by line segments
 * roughly 5 units long (lines are a single segment).
 */
function findBezierIntersections(bez1, bez2, justCount) {
    let res = justCount ? 0 : [];

    if (!isBBoxIntersect(bezierBBox(bez1), bezierBBox(bez2))) {
        return res;
    }

    let n1 = isLine(bez1) ? 1 : ~~(bezlen(...bez1) / 5) || 1,
        n2 = isLine(bez2) ? 1 : ~~(bezlen(...bez2) / 5) || 1,
        dots1 = [],
        dots2 = [],
        seen = {};

    for (let i = 0; i < n1 + 1; i++) {
        let p = findDotsAtSegment(...bez1, i / n1);
        dots1.push({ x: p.x, y: p.y, t: i / n1 });
    }

    for (let i = 0; i < n2 + 1; i++) {
        let p = findDotsAtSegment(...bez2, i / n2);
        dots2.push({ x: p.x, y: p.y, t: i / n2 });
    }

    for (let i = 0; i < n1; i++) {
        for (let j = 0; j < n2; j++) {
            let di = dots1[i],
                di1 = dots1[i + 1],
                dj = dots2[j],
                dj1 = dots2[j + 1],
                ci = abs(di1.x - di.x) < .01 ? 'y' : 'x',
                cj = abs(dj1.x - dj.x) < .01 ? 'y' : 'x',
                is = intersectLines(di.x, di.y, di1.x, di1.y, dj.x, dj.y, dj1.x, dj1.y);

            if (is) {
                let key = is.x.toFixed(9) + '#' + is.y.toFixed(9);
                if (seen[key]) continue;
                seen[key] = true;

                let t1 = di.t + abs((is[ci] - di[ci]) / (di1[ci] - di[ci])) * (di1.t - di.t),
                    t2 = dj.t + abs((is[cj] - dj[cj]) / (dj1[cj] - dj[cj])) * (dj1.t - dj.t);

                if (t1 >= 0 && t1 <= 1 && t2 >= 0 && t2 <= 1) {
                    if (justCount) {
                        res++;
                    } else {
                        res.push({ x: is.x, y: is.y, t1: t1, t2: t2 });
                    }
                }
            }
        }
    }

    return res;
}

/* ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ PUBLIC ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~ */

/**
 * Find or count the intersections between two SVG paths.
 *
 * Returns a number in counting mode and a list of intersections otherwise.
 *
 * A single intersection entry contains the intersection coordinates (x, y)
 * as well as additional information regarding the intersecting segments
 * on each path (segment1, segment2) and the relative location of the
 * intersection on these segments (t1, t2).
 *
 * The path may be an SVG path string or a list of path components
 * such as `[ [ 'M', 0, 10 ], [ 'L', 20, 0 ] ]`.
 *
 * @example
 *
 * var intersections = findPathIntersections(
 *   'M0,0L100,100',
 *   [ [ 'M', 0, 100 ], [ 'L', 100, 0 ] ]
 * );
 *
 * // intersections = [
 * //   { x: 50, y: 50, segment1: 1, segment2: 1, t1: 0.5, t2: 0.5 }
 * // ]
 *
 * @param {String|Array<PathDef>} path1
 * @param {String|Array<PathDef>} path2
 * @param {Boolean} [justCount=false]
 *
 * @return {Array<Intersection>|Number}
 */
export function findPathIntersections(path1, path2, justCount) {
    path1 = pathToCurve(path1);
    path2 = pathToCurve(path2);

    let x1, y1, x1m, y1m, x2, y2, x2m, y2m, bez1, bez2,
        res = justCount ? 0 : [];

    for (let i = 0; i < path1.length; i++) {
        let pi = path1[i];

        if (pi[0] == 'M') {
            x1 = x1m = pi[1];
            y1 = y1m = pi[2];
            continue;
        }

        if (pi[0] == 'C') {
            bez1 = [x1, y1, ...pi.slice(1)];
            x1 = bez1[6];
            y1 = bez1[7];
        } else {
            bez1 = [x1, y1, x1, y1, x1m, y1m, x1m, y1m];
            x1 = x1m;
            y1 = y1m;
        }

        for (let j = 0; j < path2.length; j++) {
            let pj = path2[j];

            if (pj[0] == 'M') {
                x2 = x2m = pj[1];
                y2 = y2m = pj[2];
                continue;
            }

            if (pj[0] == 'C') {
                bez2 = [x2, y2, ...pj.slice(1)];
                x2 = bez2[6];
                y2 = bez2[7];
            } else {
                bez2 = [x2, y2, x2, y2, x2m, y2m, x2m, y2m];
                x2 = x2m;
                y2 = y2m;
            }

            let intr = findBezierIntersections(bez1, bez2, justCount);

            if (justCount) {
                res += intr;
            } else {
                for (let k = 0; k < intr.length; k++) {
                    intr[k].segment1 = i;
                    intr[k].segment2 = j;
                    intr[k].bez1 = bez1;
                    intr[k].bez2 = bez2;
                }
                res = res.concat(intr);
            }
        }
    }

    return res;
}
