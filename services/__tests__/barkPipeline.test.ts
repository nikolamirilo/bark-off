/**
 * Pipeline tests: stage-1 barks gated by a (simulated) sound classifier, plus
 * the playback / volume-change suppression policy.
 *
 *   npm test
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FRAME_MS } from "../barkDetector";
import {
  BarkPipeline,
  type BarkDecision,
  type ClassificationInput,
  type PipelineConfig,
  type PipelineStatus,
} from "../barkPipeline";

const ROOM = -48;
const frames = (ms: number) => Math.round(ms / FRAME_MS);

/** A bark-shaped burst on top of the room, as a list of frame levels. */
const barkShape = [ROOM + 24, ROOM + 22, ROOM + 20, ROOM + 16, ROOM + 10];

interface Script {
  durationMs: number;
  /** Frame levels to overlay at a given start time. */
  sounds?: { atMs: number; levels: number[] }[];
  /** Spans during which our own clip is playing. */
  playback?: { fromMs: number; toMs: number }[];
  volumeChangesAtMs?: number[];
  /**
   * Classifier: dog score for a window [start, end]. Windows are 1 s long,
   * emitted every 500 ms, delivered `latencyMs` after they end. Omit to run
   * without a classifier.
   */
  classifier?: { dogScore: (startMs: number, endMs: number) => number; latencyMs?: number };
}

const simulate = (script: Script, config: Partial<PipelineConfig> = {}) => {
  const pipeline = new BarkPipeline({
    classifierEnabled: script.classifier !== undefined,
    ...config,
  });
  const levels = Array.from({ length: frames(script.durationMs) }, (_, i) =>
    ROOM + (((i * 7919) % 13) / 13 - 0.5) * 2,
  );
  for (const s of script.sounds ?? []) {
    s.levels.forEach((db, k) => {
      const i = frames(s.atMs) + k;
      if (i < levels.length) levels[i] = Math.max(levels[i], db);
    });
  }

  const decisions: BarkDecision[] = [];
  const statuses: PipelineStatus[] = [];
  const queue: { dueMs: number; result: ClassificationInput }[] = [];

  levels.forEach((db, i) => {
    const tMs = (i + 1) * FRAME_MS;

    if (script.classifier && tMs % 500 === 0 && tMs >= 1000) {
      queue.push({
        dueMs: tMs + (script.classifier.latencyMs ?? 50),
        result: {
          startMs: tMs - 1000,
          endMs: tMs,
          dogScore: script.classifier.dogScore(tMs - 1000, tMs),
          topLabel: "test",
        },
      });
    }
    while (queue.length > 0 && queue[0].dueMs <= tMs) {
      decisions.push(...pipeline.pushClassification(queue.shift()!.result));
    }
    if (script.volumeChangesAtMs?.includes(tMs)) {
      decisions.push(...pipeline.noteVolumeChange(tMs));
    }

    const playbackActive = (script.playback ?? []).some(
      (p) => tMs > p.fromMs && tMs <= p.toMs,
    );
    const out = pipeline.pushFrame({ tMs, db, playbackActive });
    decisions.push(...out.decisions);
    statuses.push(out.status);
  });

  return {
    accepted: decisions.filter((d) => d.accepted),
    rejected: decisions.filter((d) => !d.accepted),
    statuses,
  };
};

/** Classifier that says "dog" only for windows overlapping one of the given spans. */
const dogDuring =
  (spans: [number, number][]) => (startMs: number, endMs: number) =>
    spans.some(([a, b]) => startMs < b && endMs > a) ? 0.85 : 0.02;

describe("without a classifier", () => {
  it("accepts stage-1 barks straight through", () => {
    const { accepted } = simulate({
      durationMs: 8000,
      sounds: [{ atMs: 5000, levels: barkShape }],
    });
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].verdict, "no_classifier");
  });
});

describe("with a classifier", () => {
  it("accepts a bark the classifier recognises as a dog", () => {
    const { accepted, rejected } = simulate({
      durationMs: 9000,
      sounds: [{ atMs: 5000, levels: barkShape }],
      classifier: { dogScore: dogDuring([[5000, 5300]]) },
    });
    assert.equal(rejected.length, 0);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].verdict, "dog");
    const latency = accepted[0].decidedAtMs - accepted[0].onsetMs;
    assert.ok(latency <= 1200, `verdict took ${latency} ms`);
  });

  it("rejects an equally loud sound the classifier says is not a dog", () => {
    // A door slam, the volume button, the owner's voice: loud and sharp, so
    // stage 1 alone fires. This is the case loudness can never filter.
    const { accepted, rejected } = simulate({
      durationMs: 9000,
      sounds: [{ atMs: 5000, levels: barkShape }],
      classifier: { dogScore: () => 0.02 },
    });
    assert.equal(accepted.length, 0);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason, "not_dog");
  });

  it("does not credit a bark with a dog window from long before it", () => {
    const { accepted } = simulate({
      durationMs: 12_000,
      sounds: [{ atMs: 9000, levels: barkShape }],
      classifier: { dogScore: dogDuring([[4000, 4300]]) },
    });
    assert.equal(accepted.length, 0);
  });

  it("fails open if the classifier stops answering", () => {
    const { accepted } = simulate({
      durationMs: 10_000,
      sounds: [{ atMs: 5000, levels: barkShape }],
      classifier: { dogScore: () => 0.9, latencyMs: 60_000 },
    });
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].verdict, "timeout");
  });

  it("keeps every bark of a barking fit", () => {
    const starts = [4000, 5000, 6000, 7000, 8000];
    const { accepted } = simulate({
      durationMs: 11_000,
      sounds: starts.map((atMs) => ({ atMs, levels: barkShape })),
      classifier: { dogScore: dogDuring(starts.map((s) => [s, s + 300])) },
    });
    assert.equal(accepted.length, starts.length);
  });

  it("releases pending barks when the classifier is switched off", () => {
    const pipeline = new BarkPipeline({ classifierEnabled: true });
    let tMs = 0;
    for (let i = 0; i < frames(5000); i++) {
      tMs += FRAME_MS;
      pipeline.pushFrame({ tMs, db: ROOM, playbackActive: false });
    }
    let pending = 0;
    for (const db of barkShape) {
      tMs += FRAME_MS;
      pending = pipeline.pushFrame({ tMs, db, playbackActive: false }).pendingCount;
    }
    assert.equal(pending, 1);
    const released = pipeline.setClassifierEnabled(false, tMs);
    assert.equal(released.length, 1);
    assert.equal(released[0].verdict, "no_classifier");
  });
});

describe("own playback", () => {
  it("does not hear its own clip, and resumes after the tail", () => {
    // Clip from 6 s to 10 s: speech-like syllables, loud at the mic.
    const syllables = Array.from({ length: frames(4000) }, (_, i) =>
      (i * FRAME_MS) % 600 < 300 ? ROOM + 20 : ROOM - 10,
    );
    const { accepted, statuses } = simulate({
      durationMs: 14_000,
      sounds: [
        { atMs: 6000, levels: syllables },
        { atMs: 12_000, levels: barkShape },
      ],
      playback: [{ fromMs: 6000, toMs: 10_000 }],
    });
    assert.equal(accepted.length, 1, "only the bark at 12 s");
    assert.ok(accepted[0].onsetMs >= 12_000);
    assert.equal(statuses[frames(8000)], "paused_playback");
    assert.equal(statuses[frames(10_300)], "paused_playback", "tail still paused");
    assert.equal(statuses[frames(11_000)], "listening");
  });
});

describe("volume changes", () => {
  it("drops a pending bark caused by handling the phone", () => {
    // Grip noise starts 300 ms before the button registers.
    const { accepted, rejected } = simulate({
      durationMs: 9000,
      sounds: [{ atMs: 5000, levels: barkShape }],
      volumeChangesAtMs: [5300],
      classifier: { dogScore: () => 0.9, latencyMs: 1000 },
    });
    assert.equal(accepted.length, 0);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason, "volume_change");
  });

  it("does not listen for a moment after a volume change", () => {
    const { accepted, statuses } = simulate({
      durationMs: 9000,
      sounds: [{ atMs: 5400, levels: barkShape }],
      volumeChangesAtMs: [5000],
    });
    assert.equal(accepted.length, 0);
    assert.equal(statuses[frames(5500)], "paused_volume");
    assert.equal(statuses[frames(7000)], "listening");
  });
});

describe("status", () => {
  it("reports arming until the room has settled", () => {
    const { statuses } = simulate({ durationMs: 5000 });
    assert.equal(statuses[0], "arming");
    assert.equal(statuses[statuses.length - 1], "listening");
  });
});
