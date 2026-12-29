"use client";

import { useState } from "react";

export function ColorField({ initial }: { initial: string }) {
  const [color, setColor] = useState(initial);
  return (
    <label>
      Profile color
      <span className="color-control">
        <span className="color-swatch" style={{ backgroundColor: color }} />
        <span aria-hidden="true">{color.toUpperCase()}</span>
        <input
          type="color"
          name="color"
          aria-label="Profile color"
          value={color}
          onChange={(event) => setColor(event.target.value)}
        />
      </span>
    </label>
  );
}
