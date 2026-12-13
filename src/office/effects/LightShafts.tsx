/**
 * Premium atmosphere: soft volumetric-looking sun shafts entering through the
 * left-wall windows (additive gradient planes oriented along the sun direction)
 * plus slow-drifting dust motes floating inside them. Purely decorative,
 * transparent, no shadows, disabled on low quality; motes freeze with
 * prefers-reduced-motion.
 */
import { useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import * as THREE from 'three';
import { LEFT_WALL, LEFT_WALL_OPENINGS } from '../layout.ts';
import { animationsOn, animSpeed } from '../runtime.ts';

/** Direction the sun travels after entering through the left windows. */
const SUN_DIR = new THREE.Vector3(15, -13, 6).normalize();

function shaftTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    t.needsUpdate = true;
    return t;
  }
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 256;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createLinearGradient(0, 0, c.width, 0);
    g.addColorStop(0, 'rgba(255,235,200,0)');
    g.addColorStop(0.5, 'rgba(255,235,200,1)');
    g.addColorStop(1, 'rgba(255,235,200,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, c.width, c.height);
    const g2 = ctx.createLinearGradient(0, 0, 0, c.height);
    g2.addColorStop(0, 'rgba(255,255,255,0.9)');
    g2.addColorStop(0.7, 'rgba(255,255,255,0.35)');
    g2.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = g2;
    ctx.fillRect(0, 0, c.width, c.height);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

const MOTE_COUNT = 140;

export function LightShafts() {
  const tex = useMemo(shaftTexture, []);
  const motes = useRef<THREE.Points>(null);
  const moteBase = useRef<Float32Array | null>(null);

  const shafts = useMemo(() => {
    return LEFT_WALL_OPENINGS.filter((o) => o.kind === 'window').map((o) => {
      const w = Math.min(o.to - o.from, 3);
      const mid = (o.from + o.to) / 2;
      const y = o.top - 0.15;
      const len = 7.5;
      // Start at the window, extend along SUN_DIR.
      const start = new THREE.Vector3(LEFT_WALL.x + 0.35, y, mid);
      const center = start.clone().addScaledVector(SUN_DIR, len / 2);
      return { w, len, center, mid };
    });
  }, []);

  const moteGeo = useMemo(() => {
    const pos = new Float32Array(MOTE_COUNT * 3);
    for (let i = 0; i < MOTE_COUNT; i++) {
      const s = shafts[i % shafts.length];
      const t = Math.random();
      const p = new THREE.Vector3(LEFT_WALL.x + 0.35, s.center.y + 0.6, s.mid).addScaledVector(SUN_DIR, t * 6);
      pos[i * 3] = p.x + (Math.random() - 0.5) * (s.w + 0.6);
      pos[i * 3 + 1] = p.y + (Math.random() - 0.5) * 1.8;
      pos[i * 3 + 2] = p.z + (Math.random() - 0.5) * (s.w + 0.6);
    }
    moteBase.current = pos.slice();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    return g;
  }, [shafts]);

  const shaftMat = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        opacity: 0.16,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    [tex],
  );

  const moteMat = useMemo(
    () =>
      new THREE.PointsMaterial({
        color: '#ffe9c9',
        size: 0.035,
        sizeAttenuation: true,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    [],
  );

  useFrame((state) => {
    const pts = motes.current;
    if (!pts || !moteBase.current) return;
    if (!animationsOn()) return;
    const t = state.clock.elapsedTime * animSpeed();
    const attr = pts.geometry.getAttribute('position') as THREE.BufferAttribute;
    const base = moteBase.current;
    for (let i = 0; i < MOTE_COUNT; i++) {
      const seed = (i * 137) % 100 / 100;
      attr.setXYZ(
        i,
        base[i * 3] + Math.sin(t * 0.18 + seed * 6.28) * 0.35,
        base[i * 3 + 1] + Math.sin(t * 0.12 + seed * 9.42) * 0.28 - ((t * 0.06 + seed) % 1) * 0.6,
        base[i * 3 + 2] + Math.cos(t * 0.15 + seed * 3.14) * 0.35,
      );
    }
    attr.needsUpdate = true;
  });

  return (
    <group name="lightshafts">
      {shafts.map((s, i) => {
        // Orient the plane so its local +Y axis follows the sun direction.
        const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), SUN_DIR);
        const e = new THREE.Euler().setFromQuaternion(quat);
        return (
          <mesh
            key={i}
            position={[s.center.x, s.center.y, s.center.z]}
            rotation={[e.x, e.y, e.z]}
            material={shaftMat}
          >
            <planeGeometry args={[s.w, s.len]} />
          </mesh>
        );
      })}
      <points ref={motes} geometry={moteGeo} material={moteMat} />
    </group>
  );
}
