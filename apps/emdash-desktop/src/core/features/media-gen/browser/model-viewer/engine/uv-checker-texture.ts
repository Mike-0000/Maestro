// The UV checker: 8 × 8 labelled cells (A1…H8) so flipped, mirrored or rotated UVs are visible.
// Columns A–H run along +U, rows 1–8 along +V (glTF UV origin is the top-left of the image).
import { CanvasTexture, SRGBColorSpace } from 'three';

const SIZE = 1024;
const CELLS = 8;

export function createUvCheckerTexture(maxAnisotropy: number): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('The UV checker could not be drawn.');
  const cell = SIZE / CELLS;
  for (let row = 0; row < CELLS; row++) {
    for (let col = 0; col < CELLS; col++) {
      // Hue moves along U and lightness alternates, so both axes and their direction show.
      const hue = Math.round((col / CELLS) * 300);
      const light = (row + col) % 2 === 0 ? 72 : 52;
      context.fillStyle = `hsl(${hue} 55% ${light}%)`;
      context.fillRect(col * cell, row * cell, cell, cell);
      context.fillStyle = 'rgba(0, 0, 0, 0.75)';
      context.font = `600 ${Math.round(cell * 0.32)}px sans-serif`;
      context.textAlign = 'left';
      context.textBaseline = 'top';
      context.fillText(
        `${String.fromCharCode(65 + col)}${row + 1}`,
        col * cell + cell * 0.1,
        row * cell + cell * 0.1
      );
      // A corner marker: always bottom-right of the label when UVs are not mirrored.
      context.fillRect(
        col * cell + cell * 0.78,
        row * cell + cell * 0.78,
        cell * 0.12,
        cell * 0.12
      );
    }
  }
  context.strokeStyle = 'rgba(0, 0, 0, 0.35)';
  context.lineWidth = 2;
  for (let i = 0; i <= CELLS; i++) {
    context.beginPath();
    context.moveTo(i * cell, 0);
    context.lineTo(i * cell, SIZE);
    context.moveTo(0, i * cell);
    context.lineTo(SIZE, i * cell);
    context.stroke();
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  // glTF UVs put the image's first row at v = 0, like GLTFLoader's textures.
  texture.flipY = false;
  texture.name = 'UV checker';
  return texture;
}
