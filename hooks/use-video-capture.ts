"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  addMediaItemAsync,
  deleteMediaItemAsync,
  getMediaForSessionAsync,
  updateMediaItemAsync,
  serverHasMediaForSession,
  pullMediaFromServer,
  deleteLocalMediaForSession,
  uploadMediaBlobToServer,
  type MediaContext,
} from "@/lib/media-db";
import { MediaFile } from "@/lib/types";
import {
  CropConfig,
  createCroppedStream,
  drawCroppedFrame,
  loadCropConfig,
} from "@/lib/crop-config";
import { deinterlaceCanvas } from "@/lib/deinterlace";
import { useAppState } from "@/components/app-provider";

function detectSource(label?: string): MediaFile["source"] {
  const normalized = label?.toLowerCase() ?? "";
  if (normalized.includes("hdmi") || normalized.includes("capture"))
    return "hdmi-capture";
  return "camera";
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Canvas failed to encode image blob."));
      },
      mimeType,
      quality,
    );
  });
}

async function getBestStream(deviceId: string, exact: boolean): Promise<MediaStream> {
  const resolutions = [
    { width: { min: 3840, ideal: 3840 }, height: { min: 2160, ideal: 2160 } },
    { width: { min: 1920, ideal: 1920 }, height: { min: 1080, ideal: 1080 } },
    { width: { min: 1280, ideal: 1280 }, height: { min: 720, ideal: 720 } },
  ];

  const deviceConstraint = exact ? { exact: deviceId } : { ideal: deviceId };

  for (const res of resolutions) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: {
          deviceId: deviceConstraint,
          ...res,
          frameRate: { ideal: 60, min: 30 },
        },
        audio: false,
      });
    } catch (err) {
      console.warn(
        `Failed to initialize stream at ${res.width.ideal}x${res.height.ideal} (exact: ${exact}):`,
        err,
      );
    }
  }

  try {
    return await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: deviceConstraint,
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 60 },
      },
      audio: false,
    });
  } catch (err) {
    console.warn(`Failed to initialize fallback stream at 1080p ideal (exact: ${exact}):`, err);
  }

  return await navigator.mediaDevices.getUserMedia({
    video: {
      deviceId: deviceConstraint,
    },
    audio: false,
  });
}

interface UseVideoCaptureOptions {
  autoSaveToServer?: boolean;
}

export function useVideoCapture(sessionId: string, options?: UseVideoCaptureOptions) {
  const { currentUser } = useAppState();
  const userId = currentUser?.id;

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDevice, setSelectedDevice] = useState("");
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [capturedMedia, setCapturedMedia] = useState<MediaFile[]>([]);
  const [isBusy, setIsBusy] = useState(false);
  const [serverHasData, setServerHasData] = useState(false);
  const [autoUploadingIds, setAutoUploadingIds] = useState<string[]>([]);
  const [cropConfig, setCropConfig] = useState<CropConfig>(() =>
    loadCropConfig(sessionId, userId),
  );
  const [mediaContext, setMediaContext] = useState<MediaContext | undefined>(
    undefined,
  );

  const videoRef = useRef<HTMLVideoElement>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordingStreamRef = useRef<{ stop: () => void } | null>(null);

  // Latest refs to eliminate stale closures in capture/recording/upload callbacks
  const capturedMediaRef = useRef<MediaFile[]>(capturedMedia);
  capturedMediaRef.current = capturedMedia;
  const mediaContextRef = useRef<MediaContext | undefined>(mediaContext);
  mediaContextRef.current = mediaContext;
  const autoSaveRef = useRef<boolean>(options?.autoSaveToServer ?? true);
  autoSaveRef.current = options?.autoSaveToServer ?? true;
  const cropConfigRef = useRef<CropConfig>(cropConfig);
  cropConfigRef.current = cropConfig;
  const devicesRef = useRef<MediaDeviceInfo[]>(devices);
  devicesRef.current = devices;
  const selectedDeviceRef = useRef<string>(selectedDevice);
  selectedDeviceRef.current = selectedDevice;

  // Background auto-upload queue with concurrency = 2
  const uploadQueueRef = useRef<Array<{ media: MediaFile; blob: Blob }>>([]);
  const activeUploadsRef = useRef<number>(0);
  const inFlightUploadsRef = useRef<Map<string, Promise<void>>>(new Map());
  const syncedIdsRef = useRef<Set<string>>(new Set());

  const markItemSynced = useCallback((mediaId: string, updates?: Partial<MediaFile>) => {
    syncedIdsRef.current.add(mediaId);
    setCapturedMedia((prev) =>
      prev.map((item) =>
        item.id === mediaId ? { ...item, isSynced: true, ...updates } : item,
      ),
    );
  }, []);

  const processUploadQueue = useCallback(() => {
    while (activeUploadsRef.current < 2 && uploadQueueRef.current.length > 0) {
      const task = uploadQueueRef.current.shift();
      if (!task) break;

      activeUploadsRef.current += 1;
      const { media, blob } = task;
      setAutoUploadingIds((prev) => (prev.includes(media.id) ? prev : [...prev, media.id]));

      const uploadPromise = uploadMediaBlobToServer(media, blob, mediaContextRef.current, 2)
        .then((result) => {
          if (result.ok) {
            markItemSynced(media.id, {
              isSynced: true,
              size: result.size || blob.size || media.size,
            });
          } else {
            toast.warning(
              `"${media.label || media.filename}" saved locally — server upload failed. Click Upload to retry.`,
            );
          }
        })
        .catch(() => {
          toast.warning(
            `"${media.label || media.filename}" saved locally — server upload failed.`,
          );
        })
        .finally(() => {
          inFlightUploadsRef.current.delete(media.id);
          activeUploadsRef.current -= 1;
          setAutoUploadingIds((prev) => prev.filter((id) => id !== media.id));
          processUploadQueue();
        });

      inFlightUploadsRef.current.set(media.id, uploadPromise);
    }
  }, [markItemSynced]);

  /**
   * Cancels queued (not-yet-started) uploads for the given media IDs so they will not
   * be uploaded to the old session, awaits any currently in-flight uploads for those IDs,
   * and returns the freshest media snapshot with authoritative `isSynced` flags.
   */
  const settleUploadsForTransfer = useCallback(async (mediaIds: string[]): Promise<MediaFile[]> => {
    const idSet = new Set(mediaIds);
    uploadQueueRef.current = uploadQueueRef.current.filter((task) => !idSet.has(task.media.id));

    const pending: Promise<void>[] = [];
    for (const id of idSet) {
      const p = inFlightUploadsRef.current.get(id);
      if (p) pending.push(p);
    }
    if (pending.length > 0) {
      await Promise.all(pending);
    }

    return capturedMediaRef.current.map((item) =>
      syncedIdsRef.current.has(item.id) ? { ...item, isSynced: true } : item,
    );
  }, []);

  /**
   * Immediately remove transferred media from local component state without deleting on server.
   */
  const removeTransferredMediaLocally = useCallback((mediaIds: string[]) => {
    if (mediaIds.length === 0) return;
    const idSet = new Set(mediaIds);
    uploadQueueRef.current = uploadQueueRef.current.filter((task) => !idSet.has(task.media.id));
    setCapturedMedia((prev) => prev.filter((item) => !idSet.has(item.id)));
  }, []);

  const enqueueServerUpload = useCallback(
    (media: MediaFile, blob: Blob) => {
      uploadQueueRef.current.push({ media, blob });
      processUploadQueue();
    },
    [processUploadQueue],
  );

  // Keep crop config synced to the current user — NEVER reset when switching patients
  useEffect(() => {
    setCropConfig(loadCropConfig(sessionId, userId));

    const handleCropChanged = (e: Event) => {
      const customEvent = e as CustomEvent<CropConfig>;
      if (customEvent.detail) {
        setCropConfig(customEvent.detail);
      }
    };

    window.addEventListener("endo_crop_changed", handleCropChanged);
    return () => {
      window.removeEventListener("endo_crop_changed", handleCropChanged);
    };
  }, [sessionId, userId]);

  useEffect(() => {
    syncedIdsRef.current.clear();
    setCapturedMedia([]);
    setServerHasData(false);
  }, [sessionId]);

  // Always load & merge BOTH local and server media immediately so another PC sees all files right away
  useEffect(() => {
    let cancelled = false;
    getMediaForSessionAsync(sessionId, mediaContext)
      .then((items) => {
        if (cancelled) return;
        setCapturedMedia((prev) => {
          // Preserve any freshly captured local-only items still uploading in memory
          const fetchedIds = new Set(items.map((i) => i.id));
          const inMemoryUnsynced = prev.filter(
            (i) => i.sessionId === sessionId && !i.isSynced && !fetchedIds.has(i.id),
          );
          return [...inMemoryUnsynced, ...items];
        });
        if (items.length === 0) {
          serverHasMediaForSession(sessionId)
            .then((hasData) => {
              if (!cancelled) setServerHasData(hasData);
            })
            .catch(() => {});
        } else {
          setServerHasData(false);
        }
      })
      .catch(console.error);

    return () => {
      cancelled = true;
    };
  }, [sessionId, mediaContext]);

  // Cleanup camera stream and any active recording on unmount
  useEffect(() => {
    return () => {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        try {
          mediaRecorderRef.current.stop();
        } catch {}
      }
      recordingStreamRef.current?.stop();
      recordingStreamRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [stream]);

  const syncMedia = useCallback(async () => {
    const media = await getMediaForSessionAsync(sessionId, mediaContextRef.current);
    setCapturedMedia((prev) => {
      const fetchedIds = new Set(media.map((i) => i.id));
      const inMemoryUnsynced = prev.filter(
        (i) => i.sessionId === sessionId && !i.isSynced && !fetchedIds.has(i.id),
      );
      return [...inMemoryUnsynced, ...media];
    });
    setServerHasData(false);
  }, [sessionId]);

  const pullFromServer = useCallback(async () => {
    setIsBusy(true);
    try {
      const serverItems = await pullMediaFromServer(sessionId, mediaContextRef.current);
      const merged = await getMediaForSessionAsync(sessionId, mediaContextRef.current);
      setCapturedMedia(merged.length > 0 ? merged : serverItems);
      setServerHasData(false);
      if (serverItems.length > 0) {
        toast.success(`Synced ${serverItems.length} media item(s) from server.`);
      } else {
        toast.info("No media found on server for this session.");
      }
    } catch {
      toast.error("Failed to fetch media from server.");
    } finally {
      setIsBusy(false);
    }
  }, [sessionId]);

  const loadDevices = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices) {
      toast.error(
        "Media devices are not available. Ensure the page is served over HTTPS.",
      );
      return;
    }

    if (!navigator.mediaDevices.getUserMedia) {
      toast.error("getUserMedia is not supported in this browser.");
      return;
    }

    try {
      const permissionStream = await navigator.mediaDevices.getUserMedia({
        video: true,
        audio: false,
      });
      permissionStream.getTracks().forEach((track) => track.stop());
    } catch (error: unknown) {
      console.error("Camera permission error:", error);
      const name = error instanceof DOMException ? error.name : "";
      if (name === "NotAllowedError") {
        toast.error(
          "Camera access was denied. Please allow camera permission in your browser settings and reload.",
        );
      } else if (name === "NotFoundError") {
        toast.error(
          "No camera device found. Please connect a camera and try again.",
        );
      } else {
        toast.error(
          "Unable to access camera. Please check browser permissions.",
        );
      }
      return;
    }

    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const videoDevices = all.filter((device) => device.kind === "videoinput");
      setDevices(videoDevices);
      if (videoDevices[0])
        setSelectedDevice((prev) => prev || videoDevices[0].deviceId);
      toast.success(`Found ${videoDevices.length} video device(s).`);
    } catch (error) {
      console.error("Device enumeration error:", error);
      toast.error("Failed to list video devices.");
    }
  }, []);

  const stopStream = useCallback(() => {
    stream?.getTracks().forEach((track) => track.stop());
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setStream(null);
  }, [stream]);

  const startStream = useCallback(
    async (deviceId: string) => {
      if (!deviceId) {
        toast.error("Please select a video source first.");
        return;
      }

      try {
        stopStream();
        let newStream: MediaStream;
        try {
          newStream = await getBestStream(deviceId, true);
        } catch (exactError) {
          if (
            exactError instanceof DOMException &&
            exactError.name === "NotFoundError"
          ) {
            toast.warning(
              "Selected device not found. Trying an available camera...",
            );
            newStream = await getBestStream(deviceId, false);
            const all = await navigator.mediaDevices.enumerateDevices();
            const videoDevices = all.filter((d) => d.kind === "videoinput");
            setDevices(videoDevices);
            const activeTrack = newStream.getVideoTracks()[0];
            const activeDeviceId = activeTrack?.getSettings().deviceId;
            if (activeDeviceId) setSelectedDevice(activeDeviceId);
          } else {
            throw exactError;
          }
        }
        if (videoRef.current) {
          videoRef.current.srcObject = newStream;
          await videoRef.current.play().catch(() => undefined);
        }
        setStream(newStream);
        const track = newStream.getVideoTracks()[0];
        const settings = track?.getSettings();
        const res = settings
          ? `${settings.width}×${settings.height}`
          : "unknown";
        toast.success(`Live preview started (${res}).`);
      } catch (error) {
        console.error(error);
        toast.error("Unable to start selected video source.");
      }
    },
    [stopStream],
  );

  const captureScreenshot = useCallback(async () => {
    if (!videoRef.current || !stream) {
      toast.error("Start the live preview before taking a screenshot.");
      return null;
    }

    try {
      const videoEl = videoRef.current;
      const track = stream.getVideoTracks()[0];
      const activeCrop = cropConfigRef.current;

      // Try native ImageCapture.grabFrame for pristine hardware-sharp frame (works with & without crop!)
      let grabbedBitmap: ImageBitmap | null = null;
      if (typeof window !== "undefined" && "ImageCapture" in window && track) {
        try {
          const imageCapture = new (window as any).ImageCapture(track);
          grabbedBitmap = await imageCapture.grabFrame();
        } catch {
          grabbedBitmap = null;
        }
      }

      const canvas = document.createElement("canvas");
      const frameSource: HTMLVideoElement | ImageBitmap = grabbedBitmap ?? videoEl;
      const sourceW = grabbedBitmap ? grabbedBitmap.width : videoEl.videoWidth || 1920;
      const sourceH = grabbedBitmap ? grabbedBitmap.height : videoEl.videoHeight || 1080;

      if (activeCrop.enabled) {
        drawCroppedFrame(frameSource, canvas, activeCrop, sourceW, sourceH);
      } else {
        canvas.width = sourceW;
        canvas.height = sourceH;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(frameSource, 0, 0, canvas.width, canvas.height);
        }
      }

      if (grabbedBitmap) {
        try {
          grabbedBitmap.close();
        } catch {}
      }

      // Reconstruct progressive frame with 4-tap Catmull-Rom cubic filter
      deinterlaceCanvas(canvas);

      // Use PNG for circle crop (transparent corners) and high-quality JPEG 0.94 for rect/square/full
      // — 5x-8x smaller files, instant encoding via async toBlob, and ultra-fast LAN upload & cross-PC display
      const needsAlpha = activeCrop.enabled && activeCrop.shape === "circle";
      const mimeType = needsAlpha ? "image/png" : "image/jpeg";
      const ext = needsAlpha ? "png" : "jpg";
      const blob = await canvasToBlob(canvas, mimeType, needsAlpha ? undefined : 0.94);
      const objectUrl = URL.createObjectURL(blob);

      const device = devicesRef.current.find((item) => item.deviceId === selectedDeviceRef.current);
      const imageCount = capturedMediaRef.current.filter((m) => m.type === "image").length + 1;
      const id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

      const media: MediaFile = {
        id,
        sessionId,
        type: "image",
        dataUrl: objectUrl,
        filename: `image-${imageCount}.${ext}`,
        source: detectSource(device?.label),
        label: `Image ${imageCount}`,
        capturedAt: new Date().toISOString(),
        size: blob.size,
        isSynced: false,
      };

      // Instant UI update (0ms wait)
      setCapturedMedia((prev) => [media, ...prev]);
      toast.success(`Image ${imageCount} captured.`);

      // Save locally in background
      addMediaItemAsync(media, mediaContextRef.current, blob).catch((err) =>
        console.warn("Background local save warning:", err),
      );

      // Auto-send to server in background when enabled!
      if (autoSaveRef.current) {
        enqueueServerUpload(media, blob);
      }

      return media;
    } catch (error) {
      console.error(error);
      toast.error("Failed to capture screenshot.");
      return null;
    }
  }, [enqueueServerUpload, sessionId, stream]);

  const startRecording = useCallback(() => {
    if (!stream || !videoRef.current) {
      toast.error("Start the live preview before recording.");
      return;
    }

    try {
      chunksRef.current = [];
      const activeCrop = cropConfigRef.current;

      let recordingStream: MediaStream;
      if (activeCrop.enabled) {
        const track = stream.getVideoTracks()[0];
        const activeFps = track?.getSettings().frameRate || 30;
        const cropped = createCroppedStream(videoRef.current, activeCrop, activeFps);
        recordingStream = cropped.stream;
        recordingStreamRef.current = cropped;
      } else {
        recordingStream = stream;
        recordingStreamRef.current = null;
      }

      let preferredMime = "video/webm";
      if (typeof MediaRecorder !== "undefined") {
        const candidateMimes = [
          "video/webm;codecs=h264",
          "video/webm;codecs=vp9",
          "video/webm;codecs=vp8",
        ];
        for (const mime of candidateMimes) {
          if (MediaRecorder.isTypeSupported(mime)) {
            preferredMime = mime;
            break;
          }
        }
      }

      const recorder = new MediaRecorder(recordingStream, {
        mimeType: preferredMime,
        videoBitsPerSecond: 6_000_000,
      });
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = async () => {
        try {
          setIsBusy(true);
          recordingStreamRef.current?.stop();
          recordingStreamRef.current = null;

          const blob = new Blob(chunksRef.current, { type: preferredMime });
          chunksRef.current = [];
          const dataUrl = URL.createObjectURL(blob);
          const device = devicesRef.current.find(
            (item) => item.deviceId === selectedDeviceRef.current,
          );
          const videoCount =
            capturedMediaRef.current.filter((m) => m.type === "video").length + 1;
          const id =
            typeof crypto !== "undefined" && "randomUUID" in crypto
              ? crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
          const media: MediaFile = {
            id,
            sessionId,
            type: "video",
            dataUrl,
            filename: `video-${videoCount}.webm`,
            source: detectSource(device?.label),
            label: `Video ${videoCount}`,
            capturedAt: new Date().toISOString(),
            size: blob.size,
            isSynced: false,
          };

          setCapturedMedia((prev) => [media, ...prev]);
          toast.success(
            autoSaveRef.current
              ? `Video ${videoCount} saved. Uploading to server...`
              : `Video ${videoCount} saved.`,
          );

          // Persist to local folder in background
          addMediaItemAsync(media, mediaContextRef.current, blob).catch((err) =>
            console.warn("Local storage warning:", err),
          );

          // Auto-send video to server when enabled!
          if (autoSaveRef.current) {
            enqueueServerUpload(media, blob);
          }
        } catch (error) {
          console.error(error);
          toast.error("Failed to save recorded video.");
        } finally {
          setIsBusy(false);
        }
      };

      recorder.start(2000);
      mediaRecorderRef.current = recorder;
      setIsRecording(true);
      toast.success("Recording started.");
    } catch (error) {
      console.error(error);
      toast.error("Recording is not supported on this device/browser.");
    }
  }, [enqueueServerUpload, sessionId, stream]);

  const stopRecording = useCallback(() => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  }, []);

  const uploadFiles = useCallback(
    async (files: FileList | File[], autoSaveToServer = true) => {
      const list = Array.from(files);
      if (!list.length) return [];
      setIsBusy(true);
      const newItems: MediaFile[] = [];

      try {
        for (const file of list) {
          const isVideo =
            file.type.startsWith("video") ||
            Boolean(file.name.match(/\.(mp4|avi|mov|webm|mkv|m4v|flv|wmv)$/i));

          const dataUrl = URL.createObjectURL(file);
          const id =
            typeof crypto !== "undefined" && "randomUUID" in crypto
              ? crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

          const media: MediaFile = {
            id,
            sessionId,
            type: isVideo ? "video" : "image",
            dataUrl,
            filename: file.name,
            source: "upload",
            label: file.name.replace(/\.[^/.]+$/, ""),
            capturedAt: new Date().toISOString(),
            size: file.size,
            isSynced: false,
          };

          // Save to local folder if available
          await addMediaItemAsync(media, mediaContextRef.current, file).catch(() => {});

          if (autoSaveToServer) {
            const uploaded = await uploadMediaBlobToServer(
              media,
              file,
              mediaContextRef.current,
              2,
            );
            if (uploaded.ok) {
              media.isSynced = true;
              if (uploaded.size) media.size = uploaded.size;
            }
          }

          newItems.push(media);
        }

        setCapturedMedia((prev) => [...newItems, ...prev]);
        setServerHasData(false);

        const syncedCount = newItems.filter((m) => m.isSynced).length;
        if (autoSaveToServer && syncedCount === newItems.length) {
          toast.success(`Added and saved ${newItems.length} media file(s) to server.`);
        } else if (syncedCount > 0) {
          toast.success(`Added ${newItems.length} file(s) (${syncedCount} saved to server).`);
        } else {
          toast.success(`Added ${newItems.length} media file(s).`);
        }

        return newItems;
      } catch (error) {
        console.error("Upload files error:", error);
        toast.error("Failed to add one or more files.");
        return [];
      } finally {
        setIsBusy(false);
      }
    },
    [sessionId],
  );

  const updateMedia = useCallback(
    async (mediaId: string, updates: Partial<MediaFile>) => {
      setCapturedMedia((prev) =>
        prev.map((item) => (item.id === mediaId ? { ...item, ...updates } : item)),
      );
      try {
        await updateMediaItemAsync(mediaId, { ...updates, sessionId }, mediaContextRef.current);
      } catch (error) {
        console.error(error);
        await syncMedia();
        toast.error("Failed to update media item.");
        throw error;
      }
    },
    [sessionId, syncMedia],
  );

  const deleteMedia = useCallback(
    async (mediaId: string) => {
      setCapturedMedia((prev) => prev.filter((item) => item.id !== mediaId));
      try {
        await deleteMediaItemAsync(mediaId, sessionId, mediaContextRef.current);
        toast.success("Media deleted.");
      } catch (error) {
        console.error(error);
        await syncMedia();
        toast.error("Failed to delete media item.");
      }
    },
    [sessionId, syncMedia],
  );

  const clearLocalMedia = useCallback(async () => {
    setIsBusy(true);
    try {
      await deleteLocalMediaForSession(sessionId, mediaContextRef.current);
      const serverItems = await getMediaForSessionAsync(sessionId, mediaContextRef.current);
      setCapturedMedia(serverItems);
      setServerHasData(false);
      toast.success("Local cache cleared and re-synced with server.");
    } catch {
      toast.error("Failed to clear local media.");
    } finally {
      setIsBusy(false);
    }
  }, [sessionId]);

  return {
    devices,
    selectedDevice,
    setSelectedDevice,
    stream,
    videoRef,
    isRecording,
    capturedMedia,
    isBusy,
    serverHasData,
    autoUploadingIds,
    loadDevices,
    startStream,
    stopStream,
    captureScreenshot,
    startRecording,
    stopRecording,
    uploadFiles,
    updateMedia,
    deleteMedia,
    markItemSynced,
    settleUploadsForTransfer,
    removeTransferredMediaLocally,
    refreshMedia: syncMedia,
    pullFromServer,
    clearLocalMedia,
    cropConfig,
    setCropConfig,
    mediaContext,
    setMediaContext,
  };
}
