import { FactGrid } from '@emdash/ui/react/patterns';
import { Button, SectionLabel } from '@emdash/ui/react/primitives';
import { TriangleAlert, X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { formatBytes } from '@core/primitives/formatting/browser/formatBytes';
import { cn } from '@core/primitives/styling/browser/cn';
import type { ModelStats, TextureReport, Vec3 } from './types';
import { Hint, VIEWER_KEYS } from './viewer-toolbar';

const count = new Intl.NumberFormat('en-US');

export function formatCount(value: number): string {
  return count.format(Math.round(value));
}

/** Rounds to three significant figures without trailing zeros: 1.82, 18.2, 182. */
function sig3(value: number): string {
  if (value === 0) return '0';
  return String(Number(value.toPrecision(3)));
}

/**
 * Model dimensions in one unit chosen by the largest side: metres from 1 m, centimetres from
 * 1 cm, else millimetres. One unit for all three keeps the sides comparable at a glance.
 */
export function formatDimensions(size: Vec3): string {
  const largest = Math.max(...size.map((side) => Math.abs(side)));
  const [scale, unit] = largest >= 1 ? [1, 'm'] : largest >= 0.01 ? [100, 'cm'] : [1000, 'mm'];
  return `${size.map((side) => sig3(side * scale)).join(' × ')} ${unit}`;
}

/** A length such as a grid square: 1 m, 10 cm, 5 mm. */
export function formatLength(meters: number): string {
  if (meters >= 1) return `${sig3(meters)} m`;
  if (meters >= 0.01) return `${sig3(meters * 100)} cm`;
  return `${sig3(meters * 1000)} mm`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0 s';
  if (seconds < 60) return `${sig3(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${Math.round(seconds - minutes * 60)} s`;
}

export function formatResolution(width: number, height: number): string {
  return `${width} × ${height}`;
}

/** Where the texture is used, then how it is stored: "Normal · PNG 16-bit · Linear". */
function textureUse(texture: TextureReport): string {
  const format = texture.bitDepth === 16 ? `${texture.sourceFormat} 16-bit` : texture.sourceFormat;
  return [texture.slots.join(', '), format, texture.colorSpace].filter(Boolean).join(' · ');
}

function Section({
  label,
  aside,
  children,
  className,
  id,
}: {
  label: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} aria-label={label} className={cn('flex flex-col gap-2', className)}>
      <div className="flex items-baseline justify-between gap-2">
        <SectionLabel as="h3">{label}</SectionLabel>
        {aside ? (
          <span className="text-tiny text-foreground-passive tabular-nums">{aside}</span>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function Num({ children }: { children: ReactNode }) {
  return <span className="tabular-nums">{children}</span>;
}

/**
 * Everything the developer may want to check about the file: geometry counts, size, clips,
 * each texture at its file resolution with format, colour space and filtering, and what this
 * GPU can show. Floats over the right of the stage and scrolls on its own; `focusWarnings`
 * (a counter) scrolls the warnings into view each time it changes.
 */
export function StatsPanel({
  stats,
  warnings,
  fileName,
  focusWarnings,
  onClose,
  className,
}: {
  stats: ModelStats;
  warnings: readonly string[];
  fileName: string;
  focusWarnings: number;
  onClose: () => void;
  className?: string;
}) {
  const warningsRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (focusWarnings === 0) return;
    warningsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focusWarnings]);

  const downscaled = stats.textures.filter((texture) => texture.downscaledTo);
  const { gpu } = stats;

  return (
    <aside
      aria-label="Model info"
      className={cn(
        'surface-elevated pointer-events-auto flex min-h-0 flex-col rounded-lg border border-border-subtle bg-surface shadow-sm',
        className
      )}
    >
      <header className="flex h-10 shrink-0 items-center gap-2 pr-1.5 pl-3">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
          Model info
        </h2>
        <Hint
          label="Close"
          keys={VIEWER_KEYS.info}
          render={
            <Button
              variant="ghost"
              size="xs"
              icon
              aria-label="Close model info"
              onClick={onClose}
            />
          }
        >
          <X className="size-3.5" aria-hidden />
        </Hint>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-3 pb-3">
        <div className="flex flex-col gap-0.5">
          <span className="font-mono text-xs break-all text-foreground">{fileName}</span>
          <span className="text-tiny text-foreground-passive tabular-nums">
            {stats.format.toUpperCase()} · {formatBytes(stats.fileBytes)}
          </span>
        </div>

        {warnings.length > 0 ? (
          <section
            ref={warningsRef}
            aria-label="Warnings"
            className="flex scroll-mt-2 flex-col gap-1.5"
          >
            {warnings.map((warning, index) => (
              <p
                // Warnings are plain sentences that may repeat; their order is stable.
                key={index}
                className="flex items-start gap-2 text-xs text-foreground-body"
              >
                <TriangleAlert
                  className="mt-0.5 size-3.5 shrink-0 text-foreground-warning"
                  aria-label="Warning"
                />
                <span className="min-w-0 break-words">{warning}</span>
              </p>
            ))}
          </section>
        ) : null}

        <Section label="Geometry">
          <FactGrid stackBelow="never" labelWidth="6rem">
            <FactGrid.Row label="Triangles">
              <Num>{formatCount(stats.triangles)}</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Vertices">
              <Num>{formatCount(stats.vertices)}</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Meshes">
              <Num>{formatCount(stats.meshes)}</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Materials">
              <Num>{formatCount(stats.materials)}</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Draw calls">
              <Num>{stats.drawCalls > 0 ? formatCount(stats.drawCalls) : '—'}</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Size">
              <Num>{formatDimensions(stats.sizeMeters)}</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Grid squares">
              <Num>{formatLength(stats.gridSquareMeters)}</Num>
            </FactGrid.Row>
          </FactGrid>
        </Section>

        {stats.animations.length > 0 ? (
          <Section label="Animations" aside={formatCount(stats.animations.length)}>
            <ul className="flex flex-col gap-1 text-sm">
              {stats.animations.map((clip, index) => (
                <li
                  // Clip names are not unique in every file.
                  key={index}
                  className="flex items-baseline justify-between gap-3"
                >
                  <span className="min-w-0 truncate text-foreground" title={clip.name}>
                    {clip.name || `Clip ${index + 1}`}
                  </span>
                  <span className="shrink-0 text-xs text-foreground-muted tabular-nums">
                    {formatDuration(clip.durationSeconds)}
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        {stats.variants.length > 0 ? (
          <Section label="Material variants" aside={formatCount(stats.variants.length)}>
            <p className="text-sm text-foreground">{stats.variants.join(', ')}</p>
          </Section>
        ) : null}

        <Section
          label="Textures"
          aside={
            stats.textures.length > 0
              ? `${formatCount(stats.textures.length)} · ≈ ${formatBytes(stats.estimatedTextureBytes)} GPU`
              : undefined
          }
        >
          {stats.textures.length === 0 ? (
            <p className="text-xs text-foreground-passive">This model has no textures.</p>
          ) : (
            <table className="w-full table-fixed border-collapse text-left">
              <thead className="sr-only">
                <tr>
                  <th scope="col">Texture</th>
                  <th scope="col">Size</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {stats.textures.map((texture, index) => (
                  <tr
                    // Two textures may share a name; the engine reports them in file order.
                    key={index}
                    className="align-top"
                  >
                    <td className="py-1.5 pr-2">
                      <span
                        className="block truncate font-mono text-xs text-foreground"
                        title={texture.name}
                      >
                        {texture.name}
                      </span>
                      <span className="block text-tiny text-foreground-muted">
                        {textureUse(texture)}
                      </span>
                      <span className="block text-tiny text-foreground-passive">
                        {texture.filtering}
                      </span>
                      {texture.downscaledTo ? (
                        <span className="mt-0.5 flex items-center gap-1 text-tiny text-foreground-warning">
                          <TriangleAlert className="size-3 shrink-0" aria-hidden />
                          Shown at{' '}
                          {formatResolution(
                            texture.downscaledTo.width,
                            texture.downscaledTo.height
                          )}
                        </span>
                      ) : null}
                    </td>
                    <td className="w-24 py-1.5 text-right text-xs whitespace-nowrap text-foreground tabular-nums">
                      {formatResolution(texture.width, texture.height)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {downscaled.length > 0 ? (
            <p className="text-tiny text-foreground-passive">
              This GPU shows textures up to{' '}
              {formatResolution(gpu.maxTextureSize, gpu.maxTextureSize)}.
            </p>
          ) : null}
        </Section>

        {stats.extensionsUsed.length > 0 ? (
          <Section label="glTF extensions" aside={formatCount(stats.extensionsUsed.length)}>
            <ul className="flex flex-wrap gap-1">
              {stats.extensionsUsed.map((extension) => (
                <li
                  key={extension}
                  className="rounded-xs bg-surface-emphasis px-1 font-mono text-tiny text-foreground-muted"
                >
                  {extension}
                </li>
              ))}
            </ul>
          </Section>
        ) : null}

        <Section label="Graphics card">
          <FactGrid stackBelow="never" labelWidth="6rem">
            <FactGrid.Row label="Renderer">
              <span className="text-xs break-words">{gpu.renderer || 'Unknown'}</span>
            </FactGrid.Row>
            <FactGrid.Row label="Max texture">
              <Num>{formatResolution(gpu.maxTextureSize, gpu.maxTextureSize)}</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Anisotropy">
              <Num>{gpu.maxAnisotropy}×</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Reversed depth">{gpu.reversedDepth ? 'On' : 'Off'}</FactGrid.Row>
            <FactGrid.Row label="Drawing buffer">
              <Num>{formatResolution(gpu.drawingBuffer[0], gpu.drawingBuffer[1])}</Num>
            </FactGrid.Row>
            <FactGrid.Row label="Pixel ratio">
              <Num>{sig3(gpu.pixelRatio)}×</Num>
            </FactGrid.Row>
          </FactGrid>
        </Section>
      </div>
    </aside>
  );
}
