/**
 * BarkListener — native microphone capture + on-device dog-sound classifier.
 *
 * Replaces expo-av metering for bark detection. What the native side does:
 *
 *  - Captures raw PCM (Android: AudioRecord, VOICE_RECOGNITION source, which
 *    the Android CDD requires to have AGC and noise suppression off; iOS:
 *    AVAudioEngine) and computes its own RMS level every 50 ms of *audio*.
 *    Same math on both platforms, exact timing from the sample clock, and it
 *    keeps running while the JS thread is busy or the screen is locked.
 *  - Classifies ~1 s windows every 0.5 s and reports a "dog score"
 *    (Android: YAMNet via MediaPipe; iOS: Apple's built-in SoundAnalysis
 *    classifier).
 *  - Plays the calming clips itself, and flags every frame captured while a
 *    clip is playing, so the app never mistakes its own clip for barking.
 *  - Reports hardware volume changes, so the app can ignore the noise of the
 *    phone being handled.
 *
 * All times are on one audio clock: ms of audio captured since `start()`.
 *
 * Requires a development or production build. In Expo Go the native module is
 * absent and `BarkListener` is null; callers fall back to expo-av metering.
 */
import { requireOptionalNativeModule, type NativeModule } from "expo";

export interface BarkListenerFrame {
  /** Audio-clock time at the end of this 50 ms frame. */
  tMs: number;
  /** RMS level of the frame, dBFS. -160 when the input is digital silence. */
  db: number;
  /** True while one of our clips is playing. */
  playbackActive: boolean;
}

export interface BarkListenerClassification {
  startMs: number;
  endMs: number;
  /** Highest confidence across dog labels (bark, howl, growl, whimper...), 0-1. */
  dogScore: number;
  topLabel: string;
  topScore: number;
}

export interface BarkListenerVolumeChange {
  tMs: number;
}

export interface BarkListenerStatus {
  /**
   * - running: capturing (also sent when capture resumes after an interruption)
   * - interrupted: the OS took the microphone (phone call, Siri); no frames
   *   arrive until "running" again
   * - stopped: stop() completed
   * - error: capture died; no more frames will arrive — call stop()
   * - classifier_error: one classification failed; capture carries on
   * - warning: something non-fatal, e.g. no background listening
   */
  state:
    | "running"
    | "interrupted"
    | "stopped"
    | "error"
    | "classifier_error"
    | "warning";
  message?: string;
  tMs: number;
}

export interface BarkListenerStartOptions {
  /** Run the dog classifier. Off for plain level metering (calibration). */
  classify: boolean;
  /** Android: run as a microphone foreground service so it survives screen-off. */
  foregroundService?: boolean;
  notificationTitle?: string;
  notificationText?: string;
}

export interface BarkListenerStartResult {
  sampleRate: number;
  /** False if the classifier could not be loaded — detection is loudness-only. */
  classifierAvailable: boolean;
  /** e.g. "yamnet" or "apple-soundanalysis-v1"; empty when unavailable. */
  classifierName: string;
  /** e.g. "voice_recognition", "mic", "avaudioengine". */
  audioSource: string;
}

type BarkListenerEvents = {
  onFrame: (frame: BarkListenerFrame) => void;
  onClassification: (result: BarkListenerClassification) => void;
  onVolumeChange: (event: BarkListenerVolumeChange) => void;
  onStatus: (status: BarkListenerStatus) => void;
};

declare class BarkListenerModule extends NativeModule<BarkListenerEvents> {
  start(options: BarkListenerStartOptions): Promise<BarkListenerStartResult>;
  stop(): Promise<void>;
  /** Decode and keep a clip ready for instant playback. `uri` is a file:// URI. */
  loadClip(key: string, uri: string): Promise<void>;
  /** Play a loaded clip from the start. Resolves false if it isn't loaded. */
  playClip(key: string): Promise<boolean>;
  stopClip(): Promise<void>;
  unloadClips(): Promise<void>;
  isRunning(): boolean;
}

export const BarkListener =
  requireOptionalNativeModule<BarkListenerModule>("BarkListener");

export const isBarkListenerAvailable = (): boolean => BarkListener !== null;
