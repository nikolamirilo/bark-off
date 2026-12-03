/**
 * Bark decision pipeline: stage 1 (loudness) + stage 2 ("is it a dog?").
 *
 *   mic ──► frames (dBFS, every 50 ms) ──► BarkDetector ──► candidate bark
 *    │                                                         │
 *    └──► sound classifier (≈1 s windows) ──► dog score ───────┤
 *                                                              ▼
 *                                                accepted / rejected decision
 *
 * Stage 1 (barkDetector.ts) decides *when* something bark-shaped happened and
 * *how loud* it was relative to the room — that gives the level. It cannot
 * tell a bark from a door, a voice, a click, or the app's own calming clip,
 * because all it sees is loudness.
 *
 * Stage 2 is an on-device sound classifier (Apple SoundAnalysis on iOS,
 * YAMNet on Android — see modules/bark-listener). A stage-1 bark is only
 * accepted once a classifier window overlapping it scores as "dog". The cost
 * is latency: a verdict needs a classifier window that covers the bark, so
 * acceptance lands roughly 0.3-1 s after the bark instead of 150 ms.
 *
 * This module also owns the *suppression policy* — when the detector must not
 * listen at all:
 *   - while the app's own clip is playing, plus a short tail (echo, decay);
 *   - around a hardware volume change (handling the phone is loud at the mic).
 *
 * Like the detector, this is pure and synchronous: feed it frames and
 * classifier results on the same audio clock, get decisions back. No timers,
 * no platform code — see services/__tests__/barkPipeline.test.ts.
 */
import {
  BarkDetector,
  FRAME_MS,
  type ConfirmedBark,
  type DetectorConfig,
  type DetectorFrame,
} from "./barkDetector";

export interface AudioFrameInput {
  /** Audio-clock time at the end of this frame, ms since capture started. */
  tMs: number;
  /** Frame level, dBFS. -160 means "no signal". */
  db: number;
  /** True while the app's own calming clip is playing. */
  playbackActive: boolean;
}

export interface ClassificationInput {
  /** Audio-clock window covered by this result, ms since capture started. */
  startMs: number;
  endMs: number;
  /** Highest confidence across the dog-related labels, 0-1. */
  dogScore: number;
  /** Diagnostics: the single most confident label, whatever it was. */
  topLabel?: string;
  topScore?: number;
}

export interface PipelineConfig {
  detector: Partial<DetectorConfig>;
  /**
   * Whether a classifier is feeding `pushClassification()`. When false (Expo
   * Go, web, a device where the model failed to load) stage-1 barks are
   * accepted directly, exactly as before stage 2 existed.
   */
  classifierEnabled: boolean;
  /** Minimum dog score for a window to count as "dog". */
  dogScoreThreshold: number;
  /**
   * Length of the bark body after onset that a classifier window must overlap
   * to speak for this bark.
   */
  barkBodyMs: number;
  /**
   * Fail-open timeout. If the classifier hasn't delivered a verdict this long
   * after onset (stalled, backgrounded, overloaded), accept the bark rather
   * than silently dropping it. Normally a verdict arrives well inside 1.5 s.
   */
  maxVerdictWaitMs: number;
  /** Keep suppressing this long after our own clip stops playing. */
  playbackTailMs: number;
  /** Pending barks whose onset is this close before a volume change are dropped. */
  volumeMuteBeforeMs: number;
  /** Suppress detection this long after a volume change. */
  volumeMuteAfterMs: number;
}

export const DEFAULT_PIPELINE_CONFIG: PipelineConfig = {
  detector: {},
  classifierEnabled: false,
  dogScoreThreshold: 0.3,
  barkBodyMs: 300,
  maxVerdictWaitMs: 3000,
  playbackTailMs: 600,
  volumeMuteBeforeMs: 1000,
  volumeMuteAfterMs: 1500,
};

/** Why a bark was accepted. */
export type AcceptVerdict =
  /** A classifier window overlapping the bark scored as dog. */
  | "dog"
  /** No classifier in use: stage 1 alone decides. */
  | "no_classifier"
  /** Classifier never answered in time; accepted rather than lost. */
  | "timeout";

/** Why a stage-1 bark was thrown away. */
export type RejectReason =
  /** Every classifier window over the bark said "not a dog". */
  | "not_dog"
  /** It happened right around a hardware volume change. */
  | "volume_change";

export interface BarkDecision {
  accepted: boolean;
  bark: ConfirmedBark;
  /** Estimated audio-clock time the bark started. */
  onsetMs: number;
  /** Audio-clock time the decision was made. */
  decidedAtMs: number;
  /** Best dog score seen over the bark, or null if none was available. */
  dogScore: number | null;
  /** Most confident label of the best window — handy for "what was that?". */
  topLabel: string | null;
  verdict: AcceptVerdict | null;
  reason: RejectReason | null;
}

export type PipelineStatus =
  | "arming"
  | "listening"
  | "paused_playback"
  | "paused_volume";

export interface PipelineFrame {
  frame: DetectorFrame;
  decisions: BarkDecision[];
  status: PipelineStatus;
  /** Stage-1 barks waiting for a classifier verdict. */
  pendingCount: number;
}

type PendingBark = {
  bark: ConfirmedBark;
  onsetMs: number;
};

/** Classifier results older than this are never needed again. */
const CLASSIFICATION_RETENTION_MS = 10_000;

export class BarkPipeline {
  private config: PipelineConfig;
  private detector: BarkDetector;
  private pending: PendingBark[] = [];
  private windows: ClassificationInput[] = [];
  private lastFrameMs: number | null = null;
  private lastPlaybackActiveMs = Number.NEGATIVE_INFINITY;
  private volumeMuteUntilMs = Number.NEGATIVE_INFINITY;

  constructor(config: Partial<PipelineConfig> = {}) {
    this.config = { ...DEFAULT_PIPELINE_CONFIG, ...config };
    this.detector = new BarkDetector(this.config.detector);
  }

  get classifierEnabled(): boolean {
    return this.config.classifierEnabled;
  }

  get noiseFloorDb(): number {
    return this.detector.currentNoiseFloorDb;
  }

  updateDetectorConfig(config: Partial<DetectorConfig>): void {
    this.config.detector = { ...this.config.detector, ...config };
    this.detector.updateConfig(config);
  }

  /**
   * Turn stage 2 on or off mid-session (the classifier can fail to load after
   * capture has already started). Switching it off releases pending barks.
   */
  setClassifierEnabled(enabled: boolean, nowMs: number): BarkDecision[] {
    this.config.classifierEnabled = enabled;
    if (enabled) return [];
    const released = this.pending.map((p) =>
      this.accept(p, nowMs, "no_classifier", null, null),
    );
    this.pending = [];
    return released;
  }

  reset(): void {
    this.detector.reset();
    this.pending = [];
    this.windows = [];
    this.lastFrameMs = null;
    this.lastPlaybackActiveMs = Number.NEGATIVE_INFINITY;
    this.volumeMuteUntilMs = Number.NEGATIVE_INFINITY;
  }

  pushFrame(input: AudioFrameInput): PipelineFrame {
    const deltaMs =
      this.lastFrameMs === null
        ? FRAME_MS
        : Math.max(1, Math.min(500, input.tMs - this.lastFrameMs));
    this.lastFrameMs = input.tMs;

    if (input.playbackActive) this.lastPlaybackActiveMs = input.tMs;
    const pausedForPlayback =
      input.tMs - this.lastPlaybackActiveMs <= this.config.playbackTailMs;
    const pausedForVolume = input.tMs < this.volumeMuteUntilMs;

    const frame = this.detector.push(input.db, deltaMs, {
      suppressed: pausedForPlayback || pausedForVolume,
    });

    const decisions: BarkDecision[] = [];

    if (frame.bark) {
      const candidate: PendingBark = {
        bark: frame.bark,
        onsetMs: input.tMs - frame.bark.durationMs,
      };
      if (!this.config.classifierEnabled) {
        decisions.push(this.accept(candidate, input.tMs, "no_classifier", null, null));
      } else {
        this.pending.push(candidate);
      }
    }

    decisions.push(...this.resolvePending(input.tMs));

    return {
      frame,
      decisions,
      status: !frame.armed
        ? "arming"
        : pausedForPlayback
          ? "paused_playback"
          : pausedForVolume
            ? "paused_volume"
            : "listening",
      pendingCount: this.pending.length,
    };
  }

  pushClassification(result: ClassificationInput): BarkDecision[] {
    if (!(result.endMs > result.startMs) || !Number.isFinite(result.dogScore)) {
      return [];
    }
    this.windows.push(result);
    const cutoff = result.endMs - CLASSIFICATION_RETENTION_MS;
    while (this.windows.length > 0 && this.windows[0].endMs < cutoff) {
      this.windows.shift();
    }
    return this.resolvePending(this.lastFrameMs ?? result.endMs);
  }

  /**
   * A hardware volume change happened at `tMs`. The person is holding the
   * phone: drop barks that started just before, and stop listening for a
   * moment after.
   */
  noteVolumeChange(tMs: number): BarkDecision[] {
    this.volumeMuteUntilMs = Math.max(
      this.volumeMuteUntilMs,
      tMs + this.config.volumeMuteAfterMs,
    );
    const rejected: BarkDecision[] = [];
    this.pending = this.pending.filter((p) => {
      if (p.onsetMs >= tMs - this.config.volumeMuteBeforeMs) {
        rejected.push(this.reject(p, tMs, "volume_change"));
        return false;
      }
      return true;
    });
    return rejected;
  }

  /** Decide every pending bark that can be decided now. */
  private resolvePending(nowMs: number): BarkDecision[] {
    if (this.pending.length === 0) return [];
    const decisions: BarkDecision[] = [];
    const stillPending: PendingBark[] = [];

    for (const p of this.pending) {
      const bodyEndMs = p.onsetMs + this.config.barkBodyMs;
      let best: ClassificationInput | null = null;
      let passedBark = false;
      for (const w of this.windows) {
        if (w.startMs < bodyEndMs && w.endMs > p.onsetMs) {
          if (best === null || w.dogScore > best.dogScore) best = w;
        }
        // Results arrive in time order, so a window starting after the bark
        // body means every window that could cover the bark is already here.
        if (w.startMs >= bodyEndMs) passedBark = true;
      }

      if (best && best.dogScore >= this.config.dogScoreThreshold) {
        decisions.push(
          this.accept(p, nowMs, "dog", best.dogScore, best.topLabel ?? null),
        );
      } else if (passedBark) {
        decisions.push(
          this.reject(p, nowMs, "not_dog", best?.dogScore ?? null, best?.topLabel ?? null),
        );
      } else if (nowMs - p.onsetMs > this.config.maxVerdictWaitMs) {
        decisions.push(
          this.accept(p, nowMs, "timeout", best?.dogScore ?? null, best?.topLabel ?? null),
        );
      } else {
        stillPending.push(p);
      }
    }

    this.pending = stillPending;
    return decisions;
  }

  private accept(
    p: PendingBark,
    nowMs: number,
    verdict: AcceptVerdict,
    dogScore: number | null,
    topLabel: string | null,
  ): BarkDecision {
    return {
      accepted: true,
      bark: p.bark,
      onsetMs: p.onsetMs,
      decidedAtMs: nowMs,
      dogScore,
      topLabel,
      verdict,
      reason: null,
    };
  }

  private reject(
    p: PendingBark,
    nowMs: number,
    reason: RejectReason,
    dogScore: number | null = null,
    topLabel: string | null = null,
  ): BarkDecision {
    return {
      accepted: false,
      bark: p.bark,
      onsetMs: p.onsetMs,
      decidedAtMs: nowMs,
      dogScore,
      topLabel,
      verdict: null,
      reason,
    };
  }
}
