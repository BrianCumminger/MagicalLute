import type { ApuRegisterWrite, ChannelId } from '../types/index.ts';

export const APU_WORKLET_PROCESSOR_NAME = 'ff1-2a03-apu-processor';

export type ApuWorkletMessage =
  | { readonly type: 'write'; readonly addr: number; readonly value: number }
  | { readonly type: 'writes'; readonly writes: readonly ApuRegisterWrite[] }
  | { readonly type: 'mute'; readonly channel: ChannelId; readonly muted: boolean }
  | { readonly type: 'gain'; readonly channel: ChannelId; readonly gain: number }
  | { readonly type: 'silence' }
  | { readonly type: 'reset' }
  | { readonly type: 'ping'; readonly id: number; readonly quanta?: number };

export type ApuWorkletReply = { readonly type: 'pong'; readonly id: number };
