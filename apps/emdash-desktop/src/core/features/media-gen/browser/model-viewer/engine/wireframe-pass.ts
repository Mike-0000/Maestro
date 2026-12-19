// Wireframe overlay (plan section 3): the scene is drawn as usual with polygon offset pushing
// the faces back, then drawn again with a translucent wireframe override on layer 0 only (the
// grid lives on layer 1 and is left out of the overlay).
import {
  type Camera,
  type Material,
  type Mesh,
  MeshBasicMaterial,
  type Object3D,
  type Scene,
  type WebGLRenderer,
} from 'three';

/** Layer of viewer helpers (grid) that the wireframe overlay must not draw. */
export const HELPER_LAYER = 1;

type SavedOffset = { polygonOffset: boolean; factor: number; units: number };

export class WireframePass {
  private readonly material = new MeshBasicMaterial({
    wireframe: true,
    transparent: true,
    opacity: 0.35,
    depthWrite: false,
  });

  setColor(color: number): void {
    this.material.color.setHex(color);
  }

  /**
   * Renders `scene` with the overlay. The caller has already cleared or is relying on autoClear
   * for the first pass; this method draws both passes.
   */
  render(renderer: WebGLRenderer, scene: Scene, camera: Camera, model: Object3D): void {
    const saved = new Map<Material, SavedOffset>();
    model.traverse((object) => {
      const material = (object as Mesh).material;
      if (!material) return;
      for (const m of Array.isArray(material) ? material : [material]) {
        if (saved.has(m)) continue;
        saved.set(m, {
          polygonOffset: m.polygonOffset,
          factor: m.polygonOffsetFactor,
          units: m.polygonOffsetUnits,
        });
        m.polygonOffset = true;
        m.polygonOffsetFactor = 1;
        m.polygonOffsetUnits = 1;
      }
    });

    renderer.render(scene, camera);

    const autoClear = renderer.autoClear;
    const background = scene.background;
    const override = scene.overrideMaterial;
    const helperLayerOn = camera.layers.isEnabled(HELPER_LAYER);
    renderer.autoClear = false;
    // A Color background forces a clear in three's background pass; drop it for the overlay.
    scene.background = null;
    scene.overrideMaterial = this.material;
    camera.layers.disable(HELPER_LAYER);
    try {
      renderer.render(scene, camera);
    } finally {
      renderer.autoClear = autoClear;
      scene.background = background;
      scene.overrideMaterial = override;
      if (helperLayerOn) camera.layers.enable(HELPER_LAYER);
      for (const [m, offset] of saved) {
        m.polygonOffset = offset.polygonOffset;
        m.polygonOffsetFactor = offset.factor;
        m.polygonOffsetUnits = offset.units;
      }
    }
  }

  dispose(): void {
    this.material.dispose();
  }
}
