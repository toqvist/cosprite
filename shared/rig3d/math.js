// Small vector, quaternion and angle helpers for the 3D rig evaluator and analyser.
import { eulerToQuat, quatToEuler } from '../mesh/gltf.js';

export const DEG = Math.PI / 180;
export const RAD = 180 / Math.PI;

export const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len3 = (a) => Math.hypot(a[0], a[1], a[2]);
export const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
export const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export function normalize3(a) {
  const l = len3(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
}

export function quatNormalize(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]);
  return l > 1e-12 ? [q[0] / l, q[1] / l, q[2] / l, q[3] / l] : [0, 0, 0, 1];
}

export function quatConj(q) {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function quatMul(a, b) {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatRotate(q, v) {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const ix = qw * vx + qy * vz - qz * vy;
  const iy = qw * vy + qz * vx - qx * vz;
  const iz = qw * vz + qx * vy - qy * vx;
  const iw = -qx * vx - qy * vy - qz * vz;
  return [
    ix * qw + iw * -qx + iy * -qz - iz * -qy,
    iy * qw + iw * -qy + iz * -qx - ix * -qz,
    iz * qw + iw * -qz + ix * -qy - iy * -qx,
  ];
}

/** Quaternion rotating unit vector a onto unit vector b by the shortest arc. */
export function quatFromUnitVectors(a, b) {
  const d = Math.max(-1, Math.min(1, dot3(a, b)));
  if (d > 1 - 1e-12) return [0, 0, 0, 1];
  if (d < -1 + 1e-12) {
    // 180°: pick any axis perpendicular to a.
    let axis = cross3(a, [1, 0, 0]);
    if (len3(axis) < 1e-6) axis = cross3(a, [0, 1, 0]);
    axis = normalize3(axis);
    return [axis[0], axis[1], axis[2], 0];
  }
  const c = cross3(a, b);
  return quatNormalize([c[0], c[1], c[2], 1 + d]);
}

/** Angle of the shortest rotation from qa to qb, in degrees. */
export function quatAngleDeg(qa, qb) {
  const rel = quatMul(qb, quatConj(qa));
  const w = Math.max(-1, Math.min(1, Math.abs(rel[3])));
  return 2 * Math.acos(w) * RAD;
}

export function quatSlerp(a, b, t) {
  if (t <= 0) return quatNormalize(a);
  if (t >= 1) return quatNormalize(b);
  let [bx, by, bz, bw] = b;
  let cos = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cos < 0) { cos = -cos; bx = -bx; by = -by; bz = -bz; bw = -bw; }
  if (cos > 1 - 1e-9) return quatNormalize([a[0] + (bx - a[0]) * t, a[1] + (by - a[1]) * t, a[2] + (bz - a[2]) * t, a[3] + (bw - a[3]) * t]);
  const theta = Math.acos(cos);
  const sin = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sin;
  const wb = Math.sin(t * theta) / sin;
  return quatNormalize([a[0] * wa + bx * wb, a[1] * wa + by * wb, a[2] * wa + bz * wb, a[3] * wa + bw * wb]);
}

/** Quaternion from Euler XYZ degrees (the same order as shared/mesh/gltf.js `eulerToQuat`). */
export function quatFromEulerDeg(e) {
  return eulerToQuat([(e[0] || 0) * DEG, (e[1] || 0) * DEG, (e[2] || 0) * DEG]);
}

/** Euler XYZ degrees from a quaternion. */
export function eulerDegFromQuat(q) {
  const e = quatToEuler(q);
  return [e[0] * RAD, e[1] * RAD, e[2] * RAD];
}

export const clean = (v, digits = 10) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return v;
  const r = Number(Number(v).toFixed(digits));
  return Object.is(r, -0) ? 0 : r;
};
