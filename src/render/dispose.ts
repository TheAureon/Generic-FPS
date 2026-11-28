import * as THREE from 'three';

/**
 * Frees what a scene put on the graphics card, when the scene is done with
 * (a match ending, the menu background changing). Without this, each match
 * left behind its sun shadow map (64 MB on High), its sky reflection and its
 * soldiers' skeleton data, and the game got slower the longer it stayed open.
 *
 * Shared things (models used by every match, textures, materials) are kept:
 * geometry marked `userData.cached` is left alone.
 */
export function freeScene(scene: THREE.Scene): void {
  (scene.userData.skyEnvTarget as THREE.WebGLRenderTarget | undefined)?.dispose();
  delete scene.userData.skyEnvTarget;
  freeObject(scene);
}

/**
 * Frees what one object (and everything inside it) put on the graphics card,
 * for things taken out of a scene for good (a bot's old gun, an opened door).
 */
export function freeObject(root: THREE.Object3D): void {
  root.traverse((o) => {
    if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments || o instanceof THREE.Line || o instanceof THREE.Points) {
      if (!o.geometry.userData.cached) o.geometry.dispose();
    }
    // Each soldier's skeleton keeps its pose in a small texture.
    if (o instanceof THREE.SkinnedMesh) o.skeleton.dispose();
    // Lights that cast shadows own a shadow map (the sun's is 4096 x 4096 on High).
    if (o instanceof THREE.Light) o.dispose();
  });
}
