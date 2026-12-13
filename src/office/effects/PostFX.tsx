import { Bloom, DepthOfField, EffectComposer, SMAA, ToneMapping, Vignette } from '@react-three/postprocessing';
import { ToneMappingMode } from 'postprocessing';

/**
 * High-quality post-processing: bloom only on HDR emissives (screens, LEDs, lamps — boosted
 * above 1.0) thanks to the luminance threshold, a subtle cinematic depth of field on high
 * quality (the office stays crisp while far corners melt away), then ACES tone mapping and SMAA.
 */
export function PostFX({ vignette, dof = false }: { vignette: boolean; dof?: boolean }) {
  const bloom = <Bloom mipmapBlur luminanceThreshold={1.02} luminanceSmoothing={0.28} intensity={0.7} radius={0.72} />;
  const tone = <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />;
  return (
    <EffectComposer multisampling={0} enableNormalPass={false}>
      {bloom}
      {dof && <DepthOfField focusDistance={0.015} focalLength={0.045} bokehScale={2.2} />}
      {tone}
      {vignette && <Vignette offset={0.3} darkness={0.45} />}
      <SMAA />
    </EffectComposer>
  );
}
