/**
 * Lighting: warm late-afternoon sun through the left-wall windows (soft PCF shadows),
 * hemisphere + ambient fill, a cool front fill light, warm practical lights, a
 * Lightformer-based environment (no presets / no network) and a very slow,
 * organic sun shimmer ("clouds passing") that keeps the office alive.
 */
import { useEffect, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { Environment, Lightformer } from '@react-three/drei';
import * as THREE from 'three';
import { PLACES } from './layout.ts';
import { animationsOn, animSpeed, type QualityConfig } from './runtime.ts';

export function Lights({ config }: { config: QualityConfig }) {
  const sun = useRef<THREE.DirectionalLight>(null);

  useEffect(() => {
    const l = sun.current;
    if (!l) return;
    l.target.position.set(0, 0, 0);
    l.target.updateMatrixWorld();
    const cam = l.shadow.camera as THREE.OrthographicCamera;
    cam.left = -22;
    cam.right = 22;
    cam.top = 18;
    cam.bottom = -18;
    cam.near = 1;
    cam.far = 70;
    cam.updateProjectionMatrix();
    l.shadow.bias = -0.0004;
    l.shadow.normalBias = 0.03;
    l.shadow.radius = config.quality === 'high' ? 5 : 3;
    l.shadow.mapSize.set(config.shadowMapSize, config.shadowMapSize);
    l.shadow.map?.dispose();
    l.shadow.map = null;
    l.shadow.needsUpdate = true;
  }, [config]);

  // Slow "clouds passing" sun shimmer: two layered sines, never below ~90%.
  useFrame((state) => {
    const l = sun.current;
    if (!l) return;
    if (!animationsOn()) {
      l.intensity = 3.55;
      return;
    }
    animSpeed(); // keep in sync with the user's speed setting for consistency
    const t = state.clock.elapsedTime;
    const shimmer = 1 + 0.06 * Math.sin(t * 0.11) + 0.04 * Math.sin(t * 0.043 + 1.7);
    l.intensity = 3.55 * shimmer;
  });

  const lamp = PLACES.floorLamp;
  const island = PLACES.island;

  return (
    <>
      <ambientLight intensity={0.34} color="#fff4e6" />
      <hemisphereLight args={['#eef3ff', '#7a6450', 1.15]} />
      <directionalLight ref={sun} position={[-15, 13, 6]} intensity={3.55} color="#ffe2c2" castShadow={config.shadows} />
      <directionalLight position={[14, 10, 16]} intensity={0.55} color="#d6e4ff" />
      {/* cool "sky bounce" from the back windows: a crisp edge on characters */}
      <directionalLight position={[2, 9, -18]} intensity={0.35} color="#bcd6ff" />
      {config.pointLights && (
        <>
          <pointLight position={[lamp.x, 1.5, lamp.z]} intensity={2.6} distance={5.5} decay={2} color="#ffc98a" />
          <pointLight position={[island.x, 2.0, island.z]} intensity={2.2} distance={5} decay={2} color="#ffd9a0" />
          {/* warm accent downlights over the desk row and the lounge corner */}
          <pointLight position={[0, 2.6, -1.5]} intensity={1.1} distance={6.5} decay={2} color="#ffe7c4" />
          <pointLight position={[-8, 2.6, 3.5]} intensity={0.9} distance={6} decay={2} color="#ffd9b8" />
        </>
      )}
      <Environment resolution={config.quality === 'high' ? 128 : 64} frames={1} environmentIntensity={0.7}>
        <color attach="background" args={['#2a2723']} />
        <Lightformer form="rect" intensity={2.4} color="#fff1dc" position={[0, 8, 0]} rotation-x={Math.PI / 2} scale={[20, 14, 1]} />
        <Lightformer form="rect" intensity={1.5} color="#ffd9b0" position={[-10, 3, 0]} rotation-y={Math.PI / 2} scale={[14, 4, 1]} />
        <Lightformer form="rect" intensity={0.9} color="#cfe0ff" position={[10, 4, 6]} rotation-y={-Math.PI / 2} scale={[12, 5, 1]} />
        <Lightformer form="ring" intensity={1.2} color="#77dd77" position={[0, 4, -10]} scale={3} />
        {/* thin warm strips near the ceiling: soft reflections in glossy furniture */}
        <Lightformer form="rect" intensity={1.1} color="#ffe9cf" position={[-4, 7.5, 4]} rotation-x={Math.PI / 2} scale={[8, 0.6, 1]} />
        <Lightformer form="rect" intensity={0.7} color="#9fd8c8" position={[7, 6, -3]} rotation-x={Math.PI / 2} scale={[5, 0.5, 1]} />
      </Environment>
    </>
  );
}
