'use client';

import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { MediaFile } from '@/lib/types';
import { resolveMediaBlob, uploadMediaBlobToServer } from '@/lib/media-db';

export interface UploadProgress {
  isUploading: boolean;
  totalFiles: number;
  uploadedFiles: number;
  totalBytes: number;
  uploadedBytes: number;
  currentFile: string;
  speed: number; // bytes per second
  startedAt: number;
}

const initialProgress: UploadProgress = {
  isUploading: false,
  totalFiles: 0,
  uploadedFiles: 0,
  totalBytes: 0,
  uploadedBytes: 0,
  currentFile: '',
  speed: 0,
  startedAt: 0,
};

export interface UploadContext {
  patientName?: string;
  patientCode?: string;
  procedureType?: string;
  scheduledAt?: string;
}

export function useUploadToServer() {
  const [progress, setProgress] = useState<UploadProgress>(initialProgress);
  const [uploadingIds, setUploadingIds] = useState<string[]>([]);

  // Upload a single media file to the backend
  const uploadSingleMedia = useCallback(
    async (
      item: MediaFile,
      context?: UploadContext,
      onSuccess?: (syncedItem: MediaFile) => void,
    ): Promise<boolean> => {
      setUploadingIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]));

      try {
        const blob = await resolveMediaBlob(item);
        if (!blob) {
          toast.error(`Cannot read file data for ${item.filename}`);
          return false;
        }

        const result = await uploadMediaBlobToServer(item, blob, context);
        if (!result.ok) {
          throw new Error('Server upload failed');
        }

        const updated: MediaFile = {
          ...item,
          isSynced: true,
          size: result.size || blob.size || item.size,
        };

        onSuccess?.(updated);
        toast.success(`"${item.label || item.filename}" saved to server.`);
        return true;
      } catch (err) {
        console.error(`Failed to upload ${item.filename}:`, err);
        toast.error(`Failed to upload "${item.label || item.filename}" to server.`);
        return false;
      } finally {
        setUploadingIds((prev) => prev.filter((id) => id !== item.id));
      }
    },
    [],
  );

  // Upload multiple media items with batch progress tracking
  const uploadMedia = useCallback(
    async (
      items: MediaFile[],
      context?: UploadContext,
      onItemSynced?: (syncedItem: MediaFile) => void,
    ): Promise<{ success: boolean; syncedIds: string[] }> => {
      if (items.length === 0) return { success: true, syncedIds: [] };

      // Only upload items that aren't already synced on the server
      const unsynced = items.filter((item) => !item.isSynced);
      if (unsynced.length === 0) {
        toast.info('All media items are already synced with the server.');
        return { success: true, syncedIds: [] };
      }

      let totalBytes = 0;
      const blobs: { media: MediaFile; blob: Blob }[] = [];

      for (const item of unsynced) {
        const blob = await resolveMediaBlob(item);
        if (blob) {
          blobs.push({ media: item, blob });
          totalBytes += blob.size;
        }
      }

      if (blobs.length === 0) {
        toast.error('Could not read local file data to upload.');
        return { success: false, syncedIds: [] };
      }

      const startedAt = Date.now();
      setProgress({
        isUploading: true,
        totalFiles: blobs.length,
        uploadedFiles: 0,
        totalBytes,
        uploadedBytes: 0,
        currentFile: blobs[0]?.media.filename || '',
        speed: 0,
        startedAt,
      });

      setUploadingIds(blobs.map((b) => b.media.id));

      let uploadedBytes = 0;
      let uploadedFiles = 0;
      let allSuccess = true;
      const syncedIds: string[] = [];

      // Upload with concurrency = 2 for faster LAN throughput without overwhelming server
      let cursor = 0;
      const workerCount = Math.min(2, blobs.length);

      const worker = async () => {
        while (cursor < blobs.length) {
          const entry = blobs[cursor++];
          if (!entry) break;
          const { media, blob } = entry;

          setProgress((prev) => ({ ...prev, currentFile: media.filename }));

          const result = await uploadMediaBlobToServer(media, blob, context);
          if (!result.ok) {
            allSuccess = false;
          } else {
            syncedIds.push(media.id);
            onItemSynced?.({
              ...media,
              isSynced: true,
              size: result.size || blob.size || media.size,
            });
          }

          setUploadingIds((prev) => prev.filter((id) => id !== media.id));
          uploadedBytes += blob.size;
          uploadedFiles += 1;
          const elapsed = (Date.now() - startedAt) / 1000;
          const speed = elapsed > 0 ? uploadedBytes / elapsed : 0;

          setProgress((prev) => ({
            ...prev,
            uploadedFiles,
            uploadedBytes,
            speed,
          }));
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      setProgress((prev) => ({ ...prev, isUploading: false }));
      setUploadingIds([]);

      if (allSuccess && syncedIds.length > 0) {
        toast.success(`All ${syncedIds.length} file(s) saved to server.`);
      } else if (syncedIds.length > 0) {
        toast.warning(`${syncedIds.length} of ${blobs.length} file(s) uploaded successfully.`);
      } else {
        toast.error('Failed to upload files to server.');
      }

      return { success: allSuccess, syncedIds };
    },
    [],
  );

  const resetProgress = useCallback(() => {
    setProgress(initialProgress);
  }, []);

  return {
    progress,
    uploadingIds,
    uploadMedia,
    uploadSingleMedia,
    resetProgress,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes === 0 || !bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}
