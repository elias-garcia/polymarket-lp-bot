"use client";

import React, { useState, useCallback, useEffect } from "react";
import { createPortal } from "react-dom";

/**
 * Renders a fixed-position tooltip above the trigger element on hover.
 *
 * Fixed positioning + portal-to-body is required because callers often
 * sit inside an `overflow:auto` table or card container — an
 * absolutely-positioned tooltip would be clipped at the container
 * boundary, and a transformed/`backdrop-filter`'d ancestor would
 * change the containing block of an absolutely-positioned descendant.
 *
 * Mobile/touch fallback: the tooltip is hover-only (mouseenter/leave).
 * Callers that wrap a trigger element should also set the native
 * `title` attribute on the inner element so long-press still surfaces
 * the same text on touch devices.
 *
 * Was previously inlined in `markets-view.tsx`; lifted to a shared
 * module so the cockpit and any future view can use the same styled
 * bubble for consistency.
 */
export function DetailTooltip({
  detail,
  children,
}: {
  detail: string;
  children: React.ReactNode;
}): React.JSX.Element {
  const [pos, setPos] = useState<{ triggerCenter: number; triggerTop: number } | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const handleEnter = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setPos({
      triggerCenter: rect.left + rect.width / 2,
      triggerTop: rect.top,
    });
  }, []);

  const handleLeave = useCallback(() => setPos(null), []);

  // Compute clamped bubble position relative to the viewport. The
  // bubble is portaled to document.body so no ancestor's transform /
  // backdrop-filter / overflow can influence its containing block.
  const TOOLTIP_MAX_WIDTH = 360;
  const VIEWPORT_MARGIN = 8;

  let bubbleLeft = 0;
  let arrowOffset = 0;
  if (pos !== null && typeof window !== "undefined") {
    const viewportW = window.innerWidth;
    const halfW = Math.min(TOOLTIP_MAX_WIDTH, viewportW - VIEWPORT_MARGIN * 2) / 2;
    const minCenter = VIEWPORT_MARGIN + halfW;
    const maxCenter = viewportW - VIEWPORT_MARGIN - halfW;
    const clampedCenter = Math.min(Math.max(pos.triggerCenter, minCenter), maxCenter);
    bubbleLeft = clampedCenter;
    arrowOffset = pos.triggerCenter - clampedCenter;
  }

  return (
    <div className="inline-block" onMouseEnter={handleEnter} onMouseLeave={handleLeave}>
      {children}
      {mounted && pos !== null &&
        createPortal(
          <div
            className="fixed z-[200] pointer-events-none"
            style={{
              left: bubbleLeft,
              top: pos.triggerTop,
              transform: "translate(-50%, calc(-100% - 6px))",
            }}
          >
            <div
              className="bg-card text-card-foreground border border-border rounded-md px-2.5 py-1.5 text-xs font-mono shadow-lg whitespace-normal break-words text-center opacity-100"
              style={{ maxWidth: TOOLTIP_MAX_WIDTH }}
            >
              {detail}
            </div>
            {/* Arrow — stays anchored to the trigger center even when the
                bubble has been clamped inward from the viewport edge. */}
            <div
              className="absolute top-full w-0 h-0 border-x-4 border-x-transparent border-t-4 border-t-border"
              style={{ left: `calc(50% + ${arrowOffset}px)`, transform: "translateX(-50%)" }}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}
