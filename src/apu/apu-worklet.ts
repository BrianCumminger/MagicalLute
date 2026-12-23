import { ApuCore } from './apu-core.ts';
import {
  APU_WORKLET_PROCESSOR_NAME,
  type ApuWorkletMessage,
  type ApuWorkletReply,
} from './apu-protocol.ts';

interface PendingPing {
  readonly id: number;
  remainingQuanta: number;
}

class ApuWorkletProcessor extends AudioWorkletProcessor {
  private readonly core: ApuCore;
  private readonly pendingPings: PendingPing[] = [];

  constructor() {
    super();
    this.core = new ApuCore(sampleRate);
    this.port.onmessage = (event: MessageEvent<ApuWorkletMessage>) => {
      this.handleMessage(event.data);
    };
  }

  private handleMessage(msg: ApuWorkletMessage): void {
    switch (msg.type) {
      case 'write':
        this.core.writeRegister(msg.addr, msg.value);
        break;
      case 'writes':
        this.core.writeRegisters(msg.writes);
        break;
      case 'mute':
        this.core.setChannelMuted(msg.channel, msg.muted);
        break;
      case 'gain':
        this.core.setChannelGain(msg.channel, msg.gain);
        break;
      case 'silence':
        this.core.silenceAll();
        break;
      case 'reset':
        this.core.reset();
        break;
      case 'ping':
        this.pendingPings.push({
          id: msg.id,
          remainingQuanta: Math.max(1, Math.floor(msg.quanta ?? 1)),
        });
        break;
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const output = outputs[0];
    if (!output || output.length === 0) {
      return true;
    }

    const left = output[0];
    this.core.render(left);

    // Mirror mono 2A03 output to any additional output channels (e.g. stereo right).
    for (let ch = 1; ch < output.length; ch++) {
      output[ch].set(left);
    }

    // Acknowledge readiness pings only after real audio quanta have been rendered
    // so main-thread playback never outruns AudioWorklet / hardware stream startup.
    for (let i = this.pendingPings.length - 1; i >= 0; i--) {
      const ping = this.pendingPings[i];
      ping.remainingQuanta -= 1;
      if (ping.remainingQuanta <= 0) {
        this.pendingPings.splice(i, 1);
        const reply: ApuWorkletReply = { type: 'pong', id: ping.id };
        this.port.postMessage(reply);
      }
    }

    return true;
  }
}

registerProcessor(APU_WORKLET_PROCESSOR_NAME, ApuWorkletProcessor);
