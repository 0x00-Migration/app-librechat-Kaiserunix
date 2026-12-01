const unsupported = () => {
  throw new Error('LiveKit RTC audio transport is unavailable in Dopame OS.');
};

export class AudioFrame {
  constructor() {
    unsupported();
  }
}
export class AudioSource {
  constructor() {
    unsupported();
  }
}
export class AudioStream {
  constructor() {
    unsupported();
  }
}
export class ConnectError extends Error {}
export class RpcError extends Error {}
export class LocalAudioTrack {
  constructor() {
    unsupported();
  }
}
export class Room {
  constructor() {
    unsupported();
  }
}
export class TrackPublishOptions {}

export const DisconnectReason = {};
export const ParticipantKind = {};
export const RoomEvent = {};
export const TrackKind = {};
export const TrackSource = {};

export default {
  AudioFrame,
  AudioSource,
  AudioStream,
  ConnectError,
  DisconnectReason,
  LocalAudioTrack,
  ParticipantKind,
  Room,
  RoomEvent,
  RpcError,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
};
