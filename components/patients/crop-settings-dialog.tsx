"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Circle, Crop, RotateCcw, Square, RectangleHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  CropConfig,
  CropShape,
  DEFAULT_CROP,
  computeCropRect,
  drawCroppedFrame,
} from "@/lib/crop-config";
import { useLocale } from "@/hooks/use-locale";
import { cn } from "@/lib/utils";

type Handle = "nw" | "ne" | "sw" | "se" | "move" | null;

export function CropSettingsDialog({
  open,
  onOpenChange,
  liveVideo,
  initialConfig,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  liveVideo: HTMLVideoElement | null;
  initialConfig: CropConfig;
  onSave: (config: CropConfig) => void;
}) {
  const { t } = useLocale();
  const [config, setConfig] = useState<CropConfig>(initialConfig);
  const stageRef = useRef<HTMLDivElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const dragState = useRef<{
    handle: Handle;
    startX: number;
    startY: number;
    startPx: { x: number; y: number; width: number; height: number };
    stageWidth: number;
    stageHeight: number;
  } | null>(null);

  // Stage aspect ratio reflects live video frame (fallback 16:9)
  const aspectRatio = useMemo(() => {
    if (!liveVideo || !liveVideo.videoWidth || !liveVideo.videoHeight) return 16 / 9;
    return liveVideo.videoWidth / liveVideo.videoHeight;
  }, [liveVideo]);

  // Sync to saved config when dialog opens without shrinking or resetting user's saved crop
  useEffect(() => {
    if (open) {
      const isDefaultUnmodified =
        !initialConfig.enabled &&
        initialConfig.x === 0 &&
        initialConfig.y === 0 &&
        initialConfig.width === 1 &&
        initialConfig.height === 1;
      setConfig(isDefaultUnmodified ? { ...initialConfig, enabled: true } : { ...initialConfig });
    }
  }, [open, initialConfig]);

  // Live preview rendering — uses requestAnimationFrame
  useEffect(() => {
    if (!open) return;
    if (!previewCanvasRef.current || !liveVideo) return;
    let rafId = 0;
    let cancelled = false;
    const render = () => {
      if (cancelled) return;
      if (liveVideo.readyState >= 2 && previewCanvasRef.current) {
        drawCroppedFrame(liveVideo, previewCanvasRef.current, config);
      }
      rafId = requestAnimationFrame(render);
    };
    render();
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [open, config, liveVideo]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent, handle: Exclude<Handle, null>) => {
      e.preventDefault();
      e.stopPropagation();
      if (!stageRef.current) return;
      const rect = stageRef.current.getBoundingClientRect();
      const startPx = computeCropRect(config, rect.width, rect.height);
      dragState.current = {
        handle,
        startX: e.clientX,
        startY: e.clientY,
        startPx,
        stageWidth: rect.width,
        stageHeight: rect.height,
      };
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    },
    [config],
  );

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    const ds = dragState.current;
    if (!ds || !ds.handle) return;
    const dx = e.clientX - ds.startX;
    const dy = e.clientY - ds.startY;
    const sw = ds.stageWidth;
    const sh = ds.stageHeight;
    const minPx = Math.max(24, Math.min(sw, sh) * 0.05);

    setConfig((prev) => {
      const isSquare = prev.shape !== "rect";
      let { x, y, width, height } = ds.startPx;

      if (ds.handle === "move") {
        x = Math.max(0, Math.min(sw - width, x + dx));
        y = Math.max(0, Math.min(sh - height, y + dy));
      } else if (isSquare) {
        // True pixel-space square resize anchored at the opposite corner
        const anchorRight = x + width;
        const anchorBottom = y + height;

        if (ds.handle === "se") {
          const delta = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
          const maxSide = Math.min(sw - x, sh - y);
          const side = Math.min(maxSide, Math.max(minPx, width + delta));
          width = side;
          height = side;
        } else if (ds.handle === "ne") {
          const delta = Math.abs(dx) >= Math.abs(dy) ? dx : -dy;
          const maxSide = Math.min(sw - x, anchorBottom);
          const side = Math.min(maxSide, Math.max(minPx, width + delta));
          width = side;
          height = side;
          y = anchorBottom - side;
        } else if (ds.handle === "sw") {
          const delta = Math.abs(dx) >= Math.abs(dy) ? -dx : dy;
          const maxSide = Math.min(anchorRight, sh - y);
          const side = Math.min(maxSide, Math.max(minPx, width + delta));
          width = side;
          height = side;
          x = anchorRight - side;
        } else if (ds.handle === "nw") {
          const delta = Math.abs(dx) >= Math.abs(dy) ? -dx : -dy;
          const maxSide = Math.min(anchorRight, anchorBottom);
          const side = Math.min(maxSide, Math.max(minPx, width + delta));
          width = side;
          height = side;
          x = anchorRight - side;
          y = anchorBottom - side;
        }
      } else {
        // Free rectangle resize
        const anchorRight = x + width;
        const anchorBottom = y + height;

        if (ds.handle === "se") {
          width = Math.min(sw - x, Math.max(minPx, width + dx));
          height = Math.min(sh - y, Math.max(minPx, height + dy));
        } else if (ds.handle === "ne") {
          width = Math.min(sw - x, Math.max(minPx, width + dx));
          height = Math.min(anchorBottom, Math.max(minPx, height - dy));
          y = anchorBottom - height;
        } else if (ds.handle === "sw") {
          width = Math.min(anchorRight, Math.max(minPx, width - dx));
          height = Math.min(sh - y, Math.max(minPx, height + dy));
          x = anchorRight - width;
        } else if (ds.handle === "nw") {
          width = Math.min(anchorRight, Math.max(minPx, width - dx));
          height = Math.min(anchorBottom, Math.max(minPx, height - dy));
          x = anchorRight - width;
          y = anchorBottom - height;
        }
      }

      return {
        ...prev,
        x: Math.max(0, Math.min(1, x / sw)),
        y: Math.max(0, Math.min(1, y / sh)),
        width: Math.max(0.05, Math.min(1, width / sw)),
        height: Math.max(0.05, Math.min(1, height / sh)),
      };
    });
  }, []);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    if (dragState.current) {
      try {
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    }
    dragState.current = null;
  }, []);

  const setShape = (shape: CropShape) => {
    setConfig((c) => {
      if (shape === "rect") {
        return { ...c, shape };
      }
      // Compute aspect-ratio-accurate centered square in normalized coords
      const wPx = c.width * aspectRatio;
      const hPx = c.height;
      const sidePx = Math.min(wPx, hPx);
      const nextW = Math.min(1, Math.max(0.05, sidePx / aspectRatio));
      const nextH = Math.min(1, Math.max(0.05, sidePx));
      const centerX = c.x + c.width / 2;
      const centerY = c.y + c.height / 2;
      const nextX = Math.max(0, Math.min(1 - nextW, centerX - nextW / 2));
      const nextY = Math.max(0, Math.min(1 - nextH, centerY - nextH / 2));
      return { ...c, shape, x: nextX, y: nextY, width: nextW, height: nextH };
    });
  };

  const reset = () => setConfig({ ...DEFAULT_CROP, enabled: true });

  const sourceW = liveVideo?.videoWidth ?? 0;
  const sourceH = liveVideo?.videoHeight ?? 0;
  const outputRect = sourceW && sourceH ? computeCropRect(config, sourceW, sourceH) : null;
  const cropPxW = outputRect?.width ?? 0;
  const cropPxH = outputRect?.height ?? 0;

  // Visual position/size of the crop overlay (percent of stage) matching computeCropRect exactly
  const stageRefW = 1000;
  const stageRefH = 1000 / aspectRatio;
  const overlayRect = computeCropRect(config, stageRefW, stageRefH);
  const overlayStyle = {
    left: `${(overlayRect.x / stageRefW) * 100}%`,
    top: `${(overlayRect.y / stageRefH) * 100}%`,
    width: `${(overlayRect.width / stageRefW) * 100}%`,
    height: `${(overlayRect.height / stageRefH) * 100}%`,
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Crop className="h-5 w-5 text-primary" />
            {t.media.cropTitle}
          </DialogTitle>
        </DialogHeader>

        <div className="grid gap-4 lg:grid-cols-[1.5fr_1fr]">
          {/* LEFT: Stage with draggable crop */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <Label className="me-2 text-sm font-medium">
                {t.media.cropShape}:
              </Label>
              <Button
                type="button"
                size="sm"
                variant={config.shape === "rect" ? "default" : "outline"}
                onClick={() => setShape("rect")}
              >
                <RectangleHorizontal className="h-4 w-4" />
                {t.media.cropRectangle}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={config.shape === "square" ? "default" : "outline"}
                onClick={() => setShape("square")}
              >
                <Square className="h-4 w-4" />
                {t.media.cropSquare}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={config.shape === "circle" ? "default" : "outline"}
                onClick={() => setShape("circle")}
              >
                <Circle className="h-4 w-4" />
                {t.media.cropCircle}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={reset}
                className="ms-auto"
              >
                <RotateCcw className="h-4 w-4" />
                {t.media.cropReset}
              </Button>
            </div>

            <div
              ref={stageRef}
              className="relative w-full overflow-hidden rounded-2xl border border-card-border bg-slate-950 select-none touch-none"
              style={{ aspectRatio }}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            >
              {liveVideo ? (
                <CroppedVideoMirror video={liveVideo} aspectRatio={aspectRatio} />
              ) : (
                <div className="flex h-full w-full items-center justify-center text-sm text-white/70">
                  {t.media.cropNoStream}
                </div>
              )}

              {/* Crop window — uses an outer box-shadow to dim everything outside */}
              <div
                className={cn(
                  "absolute cursor-move border-2 border-primary",
                  config.shape === "circle" ? "rounded-full" : "rounded-md",
                )}
                style={{
                  ...overlayStyle,
                  boxShadow: "0 0 0 9999px rgba(0,0,0,0.55)",
                }}
                onPointerDown={(e) => handlePointerDown(e, "move")}
              >
                {/* Resize handles */}
                {(["nw", "ne", "sw", "se"] as const).map((h) => (
                  <span
                    key={h}
                    onPointerDown={(e) => handlePointerDown(e, h)}
                    className={cn(
                      "absolute z-10 h-3.5 w-3.5 rounded-sm border-2 border-white bg-primary shadow",
                      h === "nw" && "left-[-7px] top-[-7px] cursor-nwse-resize",
                      h === "ne" && "right-[-7px] top-[-7px] cursor-nesw-resize",
                      h === "sw" && "left-[-7px] bottom-[-7px] cursor-nesw-resize",
                      h === "se" && "right-[-7px] bottom-[-7px] cursor-nwse-resize",
                    )}
                  />
                ))}
              </div>
            </div>

            <p className="text-xs text-muted-foreground">{t.media.cropHelp}</p>
          </div>

          {/* RIGHT: Preview + info */}
          <div className="space-y-3">
            <Label className="text-sm font-medium">{t.media.cropPreview}</Label>
            <div className="overflow-hidden rounded-2xl border border-card-border bg-slate-950 p-3">
              <div className="flex aspect-video w-full items-center justify-center">
                <canvas
                  ref={previewCanvasRef}
                  className={cn(
                    "max-h-full max-w-full",
                    config.shape === "circle" ? "rounded-full" : "rounded-md",
                  )}
                />
              </div>
            </div>

            <div className="rounded-xl border border-card-border bg-muted p-3 text-xs space-y-1.5 text-foreground">
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t.media.cropSourceSize}:</span>
                <span className="font-mono font-medium text-foreground">
                  {sourceW || "?"} × {sourceH || "?"}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t.media.cropOutputSize}:</span>
                <span className="font-mono font-medium text-foreground">
                  {cropPxW} × {cropPxH}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">{t.media.cropShape}:</span>
                <span className="font-medium capitalize text-foreground">{config.shape}</span>
              </div>
            </div>

            <div className="flex items-center justify-between rounded-xl border border-card-border bg-card p-3">
              <div className="space-y-0.5">
                <Label className="cursor-pointer text-sm font-medium text-foreground">
                  {t.media.cropEnable}
                </Label>
                <p className="text-xs text-muted-foreground">{t.media.cropEnableHint}</p>
              </div>
              <Switch
                checked={config.enabled}
                onCheckedChange={(checked) => setConfig((c) => ({ ...c, enabled: checked }))}
              />
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t.common.cancel}
          </Button>
          <Button
            onClick={() => {
              onSave(config);
              onOpenChange(false);
            }}
          >
            {t.media.cropApply}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Mirrors a live video element into a canvas inside the crop dialog.
 */
function CroppedVideoMirror({
  video,
  aspectRatio,
}: {
  video: HTMLVideoElement;
  aspectRatio: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let rafId = 0;
    let cancelled = false;
    const render = () => {
      if (cancelled) return;
      if (video.readyState >= 2 && canvasRef.current) {
        const c = canvasRef.current;
        if (c.width !== video.videoWidth) c.width = video.videoWidth;
        if (c.height !== video.videoHeight) c.height = video.videoHeight;
        const ctx = c.getContext("2d");
        ctx?.drawImage(video, 0, 0, c.width, c.height);
      }
      rafId = requestAnimationFrame(render);
    };
    render();
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
    };
  }, [video]);

  return (
    <canvas
      ref={canvasRef}
      className="absolute inset-0 h-full w-full"
      style={{ aspectRatio }}
    />
  );
}
