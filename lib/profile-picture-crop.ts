// Position is a percentage of the available travel on each axis.
export const centeredCrop = { x: 50, y: 50, zoom: 1 };

export function pictureCrop(width: number, height: number, { x, y, zoom }: typeof centeredCrop) {
  const size = Math.max(1, Math.round(Math.min(width, height) / zoom));
  return {
    left: Math.round(((width - size) * x) / 100),
    top: Math.round(((height - size) * y) / 100),
    width: size,
    height: size,
  };
}
