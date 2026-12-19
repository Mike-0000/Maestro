// Image-based lighting: a neutral studio room (default) or flat white, prefiltered once per
// renderer and cached. Disposed with the renderer.
import { PMREMGenerator, type Texture, type WebGLRenderer, type WebGLRenderTarget } from 'three';
import { ColorEnvironment } from 'three/examples/jsm/environments/ColorEnvironment.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { EnvironmentChoice } from '../types';

/** Blur sigma for the studio room, as in three's own glTF viewer examples. */
const STUDIO_SIGMA = 0.04;

export class Environments {
  private readonly pmrem: PMREMGenerator;
  private readonly targets = new Map<EnvironmentChoice, WebGLRenderTarget>();
  private disposed = false;

  constructor(renderer: WebGLRenderer) {
    this.pmrem = new PMREMGenerator(renderer);
  }

  get(choice: EnvironmentChoice): Texture {
    let target = this.targets.get(choice);
    if (!target) {
      if (choice === 'studio') {
        const room = new RoomEnvironment();
        target = this.pmrem.fromScene(room, STUDIO_SIGMA);
        room.dispose();
      } else {
        const flat = new ColorEnvironment(0xffffff);
        target = this.pmrem.fromScene(flat);
        flat.dispose();
      }
      this.targets.set(choice, target);
    }
    return target.texture;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const target of this.targets.values()) target.dispose();
    this.targets.clear();
    this.pmrem.dispose();
  }
}
