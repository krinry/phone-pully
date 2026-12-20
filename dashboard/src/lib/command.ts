import { useMutation, useQueryClient } from '@tanstack/react-query';
import { devicePath, post } from './api';

export type CommandAction =
  | 'LOCK_DEVICE'
  | 'UNLOCK_DEVICE'
  | 'SYNC_ALL'
  | 'TRIGGER_ALARM'
  | 'STOP_ALARM'
  | 'CAPTURE_SNAPSHOT'
  | 'START_SCREEN_SHARE'
  | 'STOP_SCREEN_SHARE'
  | 'STOP_LIVE_MEDIA';

export type LiveMediaKind = 'MIC' | 'CAM_FRONT' | 'CAM_BACK';
export type RingerMode = 'NORMAL' | 'VIBRATE' | 'SILENT';

export function useCommand(deviceId?: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (action: CommandAction) => {
      if (!deviceId) throw new Error('Select a device first');
      const payload = action === 'START_SCREEN_SHARE' ? { fps: 30, max_width: 720 } : {};
      const shortTtl =
        action === 'CAPTURE_SNAPSHOT' ||
        action === 'START_SCREEN_SHARE' ||
        action === 'STOP_SCREEN_SHARE' ||
        action === 'STOP_LIVE_MEDIA' ||
        action === 'STOP_ALARM';
      return post<{ id: string; status: string }>(devicePath(deviceId, '/commands'), {
        id: crypto.randomUUID(),
        action,
        payload,
        expires_in_seconds: shortTtl ? 120 : 300,
      });
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['commands', deviceId] });
    },
  });
}

export function useCommandWithPayload<TPayload>(
  deviceId: string | undefined,
  action: 'SET_RINGER_MODE' | 'REPLY_NOTIFICATION' | 'SET_LIVE_GPS' | 'START_LIVE_MEDIA',
  ttl = 120,
) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (payload: TPayload) => {
      if (!deviceId) throw new Error('Select a device first');
      return post<{ id: string; status: string }>(devicePath(deviceId, '/commands'), {
        id: crypto.randomUUID(),
        action,
        payload,
        expires_in_seconds: ttl,
      });
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['commands', deviceId] });
    },
  });
}

export function useSendSms(deviceId?: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { recipient: string; message: string; subId: number }) => {
      if (!deviceId) throw new Error('Select a device first');
      return post<{ id: string; status: string }>(devicePath(deviceId, '/commands'), {
        id: crypto.randomUUID(),
        action: 'SEND_SMS',
        payload: input,
        expires_in_seconds: 300,
      });
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['commands', deviceId] });
    },
  });
}
