import {
    BarkListener,
    type BarkListenerClassification,
    type BarkListenerFrame,
    type BarkListenerStatus,
    type BarkListenerVolumeChange,
} from '@/modules/bark-listener';
import { useAppStore } from '@/store/appStore';
import { BarkEvent, BarkLevel, DEFAULT_SETTINGS, Recording, Settings } from '@/types';
import { Audio, InterruptionModeAndroid, InterruptionModeIOS } from 'expo-av';
import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import { type DetectorFrame, FRAME_MS, normaliseExpoAvMetering } from './barkDetector';
import { type BarkDecision, BarkPipeline, type PipelineStatus } from './barkPipeline';

// Generate unique IDs
const generateId = () => `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

const IS_ANDROID = Platform.OS === 'android';

/**
 * If the classifier hasn't produced a result for this long while audio is
 * flowing, it has stalled or died: stop waiting for it and fall back to
 * loudness-only detection. It normally reports every 0.5 s.
 */
const CLASSIFIER_STALL_MS = 6000;

/** Clip length assumed when a recording's duration is unknown. */
const DEFAULT_CLIP_MS = 30_000;
/** Extra time a clip may run past its length before we assume it's stuck. */
const PLAYBACK_WATCHDOG_SLACK_MS = 5000;

/**
 * Detection-only recording options for the expo-av fallback.
 *
 * Mono at 22 kHz and a low bitrate: the audio is never played back, only
 * metered, and the file is deleted on stop.
 */
const DETECTION_RECORDING_OPTIONS: Audio.RecordingOptions = {
    isMeteringEnabled: true,
    android: {
        extension: '.m4a',
        outputFormat: Audio.AndroidOutputFormat.MPEG_4,
        audioEncoder: Audio.AndroidAudioEncoder.AAC,
        sampleRate: 22050,
        numberOfChannels: 1,
        bitRate: 32000,
    },
    ios: {
        extension: '.m4a',
        outputFormat: Audio.IOSOutputFormat.MPEG4AAC,
        audioQuality: Audio.IOSAudioQuality.LOW,
        sampleRate: 22050,
        numberOfChannels: 1,
        bitRate: 32000,
        linearPCMBitDepth: 16,
        linearPCMIsBigEndian: false,
        linearPCMIsFloat: false,
    },
    web: {
        mimeType: 'audio/webm',
        bitsPerSecond: 32000,
    },
};

/**
 * Where audio comes from.
 *  - native: the BarkListener module (raw PCM, dog classifier, native clip
 *    playback, volume-button events). Development and production builds.
 *  - expo-av: recorder metering only, no classifier. Expo Go and web.
 */
export type AudioEngineKind = 'native' | 'expo-av';

/** What the listening screen shows about the detector's state. */
export type ListeningStatus = PipelineStatus | 'interrupted';

export interface ListeningUpdate {
    frame: DetectorFrame;
    status: ListeningStatus;
    /** True while sounds must pass the "is it a dog?" check to count. */
    dogCheckActive: boolean;
}

export interface BarkHandlerConfig {
    onBarkDetected: (event: BarkEvent) => void;
    /** Per-frame state for the live UI (20x a second). */
    onFrame: (update: ListeningUpdate) => void;
    onCooldownUpdate: (remainingSeconds: number) => void;
    /** Surfaced so a missing/corrupt clip is visible instead of console-only. */
    onSoundLoadError?: (level: BarkLevel, error: Error) => void;
    /**
     * A sound loud enough to be a bark was heard and deliberately not counted:
     * the classifier said it wasn't a dog, or the phone was being handled.
     */
    onSoundIgnored?: (decision: BarkDecision) => void;
    /**
     * The microphone stopped on its own and won't come back (capture error,
     * audio session lost). The session should end.
     */
    onFatalError?: (error: Error) => void;
}

/** One line of the in-memory detection log, for debugging on a device. */
export interface DetectionLogEntry {
    at: Date;
    accepted: boolean;
    level: number;
    snrDb: number;
    durationMs: number;
    dogScore: number | null;
    topLabel: string | null;
    verdict: string | null;
    reason: string | null;
    /** Bark onset to decision, ms. */
    latencyMs: number;
}

const DETECTION_LOG_SIZE = 200;
const detectionLog: DetectionLogEntry[] = [];

/** The last few hundred accept/reject decisions, oldest first. */
export const getDetectionLog = (): readonly DetectionLogEntry[] => detectionLog;

const logDecision = (decision: BarkDecision): void => {
    const entry: DetectionLogEntry = {
        at: new Date(),
        accepted: decision.accepted,
        level: decision.bark.level,
        snrDb: Math.round(decision.bark.peakSnrDb * 10) / 10,
        durationMs: Math.round(decision.bark.durationMs),
        dogScore:
            decision.dogScore === null ? null : Math.round(decision.dogScore * 100) / 100,
        topLabel: decision.topLabel,
        verdict: decision.verdict,
        reason: decision.reason,
        latencyMs: Math.round(decision.decidedAtMs - decision.onsetMs),
    };
    detectionLog.push(entry);
    if (detectionLog.length > DETECTION_LOG_SIZE) detectionLog.shift();
    if (__DEV__) {
        console.log(
            `[bark] ${entry.accepted ? 'ACCEPT' : 'REJECT'} L${entry.level} ` +
                `+${entry.snrDb}dB ${entry.durationMs}ms ` +
                `dog=${entry.dogScore ?? '-'} top=${entry.topLabel ?? '-'} ` +
                `${entry.verdict ?? entry.reason} after ${entry.latencyMs}ms`
        );
    }
};

/** Translate user settings into detector config. */
const detectorConfigFromSettings = (settings: Settings) => {
    const thresholds = Array.isArray(settings.thresholds)
        ? settings.thresholds
        : DEFAULT_SETTINGS.thresholds;

    return {
        // thresholds[].value holds dB *above the room's noise floor*, not
        // absolute dBFS.
        levelDeltasDb: thresholds.map((t) => t.value),
    };
};

const clipMs = (recording: Recording | undefined): number =>
    recording && Number.isFinite(recording.duration) && recording.duration > 0
        ? recording.duration * 1000
        : DEFAULT_CLIP_MS;

class BarkHandler {
    readonly engine: AudioEngineKind = BarkListener ? 'native' : 'expo-av';

    private config: BarkHandlerConfig;
    private settings: Settings;
    private recordings: Recording[];
    private pipeline: BarkPipeline;
    private isListening = false;
    /** True until startListening() returns. */
    private starting = false;
    /** A capture failure reported while starting; startListening() throws it. */
    private startupError: Error | null = null;
    private interrupted = false;
    private lastUpdate: ListeningUpdate | null = null;
    /** Latest audio-clock time seen, ms. */
    private lastAudioMs = 0;
    private lastPlayTime = 0;
    private unsubscribeSettings: (() => void) | null = null;

    // Native engine.
    private nativeStarted = false;
    private subscriptions: { remove(): void }[] = [];
    private loadedClipLevels = new Set<number>();
    private lastClassificationMs = 0;
    private playbackActiveSinceMs: number | null = null;
    private longestClipMs = DEFAULT_CLIP_MS;
    private classifierNameValue = '';

    // expo-av fallback.
    private recording: Audio.Recording | null = null;
    private sounds: Map<number, Audio.Sound> = new Map();
    private currentSound: Audio.Sound | null = null;
    private lastExpoTms: number | null = null;
    /** Whether one of our clips is playing — tracked in JS on this path. */
    private jsPlaybackActive = false;
    private jsPlaybackTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(config: BarkHandlerConfig) {
        this.config = config;
        this.settings = useAppStore.getState().settings;
        this.recordings = useAppStore.getState().recordings;
        this.pipeline = new BarkPipeline({
            detector: detectorConfigFromSettings(this.settings),
        });
    }

    /** True when sounds currently have to pass the dog classifier to count. */
    get dogCheckActive(): boolean {
        return this.pipeline.classifierEnabled;
    }

    /** Which classifier is in use, e.g. "yamnet"; empty when none. */
    get classifierName(): string {
        return this.pipeline.classifierEnabled ? this.classifierNameValue : '';
    }

    /** Current adaptive noise floor, for diagnostics and the settings readout. */
    get noiseFloorDb(): number {
        return this.pipeline.noiseFloorDb;
    }

    async startListening(): Promise<void> {
        this.starting = true;
        this.startupError = null;
        try {
            const permission = await Audio.requestPermissionsAsync();
            if (!permission.granted) {
                throw new Error('Microphone permission not granted');
            }

            this.settings = useAppStore.getState().settings;
            this.recordings = useAppStore.getState().recordings;
            this.longestClipMs = Math.max(DEFAULT_CLIP_MS, ...this.recordings.map(clipMs));
            this.pipeline = new BarkPipeline({
                detector: detectorConfigFromSettings(this.settings),
                // Optimistic: switched off below if the classifier can't run.
                classifierEnabled: this.engine === 'native',
            });
            this.lastPlayTime = 0;
            this.lastAudioMs = 0;
            this.lastClassificationMs = 0;
            this.playbackActiveSinceMs = null;
            this.interrupted = false;
            this.lastUpdate = null;

            // Subscribe once instead of reading the store on every frame.
            this.unsubscribeSettings = useAppStore.subscribe((state) => {
                if (state.settings === this.settings) return;
                this.settings = state.settings;
                this.pipeline.updateDetectorConfig(detectorConfigFromSettings(state.settings));
            });

            // Set before the engine starts: native frames can arrive before
            // start() resolves.
            this.isListening = true;

            if (this.engine === 'native') {
                await this.startNative();
            } else {
                await this.startExpoAv();
            }
            if (this.startupError) throw this.startupError;
        } catch (error) {
            console.error('Error starting bark detection:', error);
            await this.stopListening();
            throw error;
        } finally {
            this.starting = false;
        }
    }

    /** Idempotent. */
    async stopListening(): Promise<void> {
        this.isListening = false;

        this.unsubscribeSettings?.();
        this.unsubscribeSettings = null;

        await this.stopNative();
        await this.stopExpoAv();

        this.pipeline.reset();
    }

    updateSettings(settings: Settings): void {
        this.settings = settings;
        this.pipeline.updateDetectorConfig(detectorConfigFromSettings(settings));
    }

    // ---------------------------------------------------------------------
    // Shared decision handling
    // ---------------------------------------------------------------------

    private cooldownRemaining(now: number): number {
        // Defended against a missing/NaN cooldown: the remaining-time
        // arithmetic would go NaN, and `NaN <= 0` is false, so playback would
        // be silently disabled for the whole session.
        const cooldownSeconds = Number.isFinite(this.settings.cooldownSeconds)
            ? this.settings.cooldownSeconds
            : DEFAULT_SETTINGS.cooldownSeconds;
        return Math.max(0, cooldownSeconds - (now - this.lastPlayTime) / 1000);
    }

    private emitFrame(frame: DetectorFrame, status: PipelineStatus): void {
        const update: ListeningUpdate = {
            frame,
            status: this.interrupted ? 'interrupted' : status,
            dogCheckActive: this.pipeline.classifierEnabled,
        };
        this.lastUpdate = update;
        this.config.onFrame(update);
        this.config.onCooldownUpdate(this.cooldownRemaining(Date.now()));
    }

    /**
     * Deliberately synchronous, and playback is fired and forgotten: an async
     * handler could be re-entered while awaiting playback, letting a later bark
     * overtake an earlier one or land after stopListening().
     */
    private handleDecision = (decision: BarkDecision): void => {
        if (!this.isListening) return;
        logDecision(decision);

        if (!decision.accepted) {
            this.config.onSoundIgnored?.(decision);
            return;
        }

        const now = Date.now();
        const { bark } = decision;
        const event: BarkEvent = {
            id: generateId(),
            // When the bark started, not when the classifier confirmed it,
            // which can be up to a second or so later.
            timestamp: new Date(now - Math.max(0, decision.decidedAtMs - decision.onsetMs)),
            level: bark.level,
            dBFS: bark.peakDb,
            snrDb: bark.peakSnrDb,
            noiseFloorDb: bark.floorAtOnsetDb,
            durationMs: bark.durationMs,
            soundPlayed: false,
            ...(decision.dogScore !== null && { dogScore: decision.dogScore }),
            ...(decision.verdict !== null && { dogCheck: decision.verdict }),
        };

        // Every accepted bark is logged; the cooldown only throttles playback.
        const level = bark.level;
        const willPlay = this.cooldownRemaining(now) <= 0 && this.hasClip(level);

        if (willPlay) {
            // Claim the cooldown up front, so a broken clip can't make this
            // fire on every frame.
            this.lastPlayTime = now;
            event.soundPlayed = true;
            event.recordingId = this.recordings.find((r) => r.level === level)?.id;
            this.playClip(level);
        }

        this.config.onBarkDetected(event);
    };

    private hasClip(level: BarkLevel): boolean {
        return this.engine === 'native'
            ? this.loadedClipLevels.has(level)
            : this.sounds.has(level);
    }

    private playClip(level: BarkLevel): void {
        if (this.engine === 'native') {
            BarkListener?.playClip(String(level))
                .then((played) => {
                    if (!played) console.warn(`Calming clip for level ${level} did not play`);
                })
                .catch((error) => console.error('Error playing calming sound:', error));
            return;
        }

        const sound = this.sounds.get(level);
        if (!sound) return;
        if (this.currentSound && this.currentSound !== sound) {
            this.currentSound.stopAsync().catch(() => {});
        }
        this.currentSound = sound;
        // Flag before starting, so no frame of the clip is treated as a bark.
        this.setJsPlaybackActive(
            true,
            clipMs(this.recordings.find((r) => r.level === level))
        );
        sound.replayAsync().catch((error) => {
            console.error('Error playing calming sound:', error);
            this.setJsPlaybackActive(false);
        });
    }

    // ---------------------------------------------------------------------
    // Native engine
    // ---------------------------------------------------------------------

    private async startNative(): Promise<void> {
        const listener = BarkListener;
        if (!listener) throw new Error('BarkListener native module missing');

        // iOS: expo-av shares the app's audio session and deactivates it when
        // the app is backgrounded unless told to stay active. The native
        // module then applies its own session configuration on start().
        await Audio.setAudioModeAsync({
            allowsRecordingIOS: true,
            playsInSilentModeIOS: true,
            staysActiveInBackground: true,
            interruptionModeIOS: InterruptionModeIOS.MixWithOthers,
            interruptionModeAndroid: InterruptionModeAndroid.DoNotMix,
            shouldDuckAndroid: false,
        });

        this.loadedClipLevels.clear();
        for (const recording of this.recordings) {
            try {
                await listener.loadClip(String(recording.level), recording.uri);
                this.loadedClipLevels.add(recording.level);
            } catch (error) {
                console.error(`Error loading sound for level ${recording.level}:`, error);
                this.config.onSoundLoadError?.(recording.level, error as Error);
            }
        }

        this.subscriptions = [
            listener.addListener('onFrame', this.onNativeFrame),
            listener.addListener('onClassification', this.onNativeClassification),
            listener.addListener('onVolumeChange', this.onNativeVolumeChange),
            listener.addListener('onStatus', this.onNativeStatus),
        ];

        const dogName = useAppStore.getState().dogProfile?.name;
        this.nativeStarted = true;
        const result = await listener.start({
            classify: true,
            foregroundService: true,
            notificationTitle: 'BarkOff is listening',
            notificationText: dogName
                ? `Listening for ${dogName}. Tap to open.`
                : 'Tap to open.',
        });

        this.classifierNameValue = result.classifierName;
        if (!result.classifierAvailable) {
            this.disableDogCheck('classifier unavailable on this device');
        }
    }

    private async stopNative(): Promise<void> {
        for (const subscription of this.subscriptions) subscription.remove();
        this.subscriptions = [];

        if (!this.nativeStarted || !BarkListener) return;
        this.nativeStarted = false;
        try {
            await BarkListener.stop();
        } catch (error) {
            console.error('Error stopping bark listener:', error);
        }
        try {
            await BarkListener.unloadClips();
        } catch (error) {
            console.warn('Error unloading clips:', error);
        }
        this.loadedClipLevels.clear();
    }

    /** Fall back to loudness-only detection for the rest of the session. */
    private disableDogCheck(why: string): void {
        if (!this.pipeline.classifierEnabled) return;
        console.warn(`Dog check off (${why}); detecting by loudness only.`);
        this.pipeline
            .setClassifierEnabled(false, this.lastAudioMs)
            .forEach(this.handleDecision);
    }

    private onNativeFrame = (input: BarkListenerFrame): void => {
        if (!this.isListening) return;
        this.lastAudioMs = input.tMs;
        // Frames only flow while capture runs.
        this.interrupted = false;

        this.watchPlayback(input);
        if (
            this.pipeline.classifierEnabled &&
            input.tMs - this.lastClassificationMs > CLASSIFIER_STALL_MS
        ) {
            this.disableDogCheck('no classifier results');
        }

        const result = this.pipeline.pushFrame(input);
        this.emitFrame(result.frame, result.status);
        result.decisions.forEach(this.handleDecision);
    };

    /**
     * The native player clears the playback flag when a clip ends. If that
     * ever fails to happen, detection would stay paused for good — so give up
     * on the flag once a clip has run well past the longest clip we have.
     */
    private watchPlayback(input: BarkListenerFrame): void {
        if (!input.playbackActive) {
            this.playbackActiveSinceMs = null;
            return;
        }
        if (this.playbackActiveSinceMs === null) {
            this.playbackActiveSinceMs = input.tMs;
            return;
        }
        if (input.tMs - this.playbackActiveSinceMs > this.longestClipMs + PLAYBACK_WATCHDOG_SLACK_MS) {
            console.warn('Clip still flagged as playing long after it should have ended; stopping it.');
            this.playbackActiveSinceMs = null;
            BarkListener?.stopClip().catch(() => {});
        }
    }

    private onNativeClassification = (result: BarkListenerClassification): void => {
        if (!this.isListening) return;
        this.lastClassificationMs = Math.max(this.lastClassificationMs, result.endMs);
        this.pipeline.pushClassification(result).forEach(this.handleDecision);
    };

    private onNativeVolumeChange = (event: BarkListenerVolumeChange): void => {
        if (!this.isListening) return;
        this.pipeline.noteVolumeChange(event.tMs).forEach(this.handleDecision);
    };

    private onNativeStatus = (status: BarkListenerStatus): void => {
        if (!this.isListening) return;
        switch (status.state) {
            case 'interrupted':
                this.interrupted = true;
                if (this.lastUpdate) {
                    this.config.onFrame({ ...this.lastUpdate, status: 'interrupted' });
                }
                break;
            case 'running':
                this.interrupted = false;
                break;
            case 'error': {
                const error = new Error(status.message || 'The microphone stopped working');
                console.error('Bark listener failed:', error.message);
                if (this.starting) {
                    // The caller hasn't started a session yet: fail the start.
                    this.startupError = error;
                } else if (this.config.onFatalError) {
                    this.config.onFatalError(error);
                } else {
                    void this.stopListening();
                }
                break;
            }
            case 'classifier_error':
                // One failed window. If it keeps failing, results stop arriving
                // and the stall check in onNativeFrame turns the dog check off.
                console.warn('Classifier error:', status.message);
                break;
            case 'warning':
                console.warn('Bark listener:', status.message);
                break;
            case 'stopped':
                break;
        }
    };

    // ---------------------------------------------------------------------
    // expo-av fallback (Expo Go, web)
    // ---------------------------------------------------------------------

    private async startExpoAv(): Promise<void> {
        await Audio.setAudioModeAsync({
            allowsRecordingIOS: true,
            playsInSilentModeIOS: true,
            staysActiveInBackground: true,
            interruptionModeIOS: InterruptionModeIOS.DoNotMix,
            interruptionModeAndroid: InterruptionModeAndroid.DoNotMix,
            shouldDuckAndroid: true,
        });

        await this.preloadExpoSounds();

        this.lastExpoTms = null;
        const { recording } = await Audio.Recording.createAsync(DETECTION_RECORDING_OPTIONS);
        this.recording = recording;
        recording.setOnRecordingStatusUpdate(this.onExpoRecordingStatus);
        await recording.setProgressUpdateInterval(FRAME_MS);
    }

    private async stopExpoAv(): Promise<void> {
        if (this.recording) {
            const recording = this.recording;
            this.recording = null;
            const uri = recording.getURI();
            try {
                recording.setOnRecordingStatusUpdate(null);
                await recording.stopAndUnloadAsync();
            } catch (error) {
                console.error('Error stopping recording:', error);
            }
            // The detection recording is never played back — don't leave it behind.
            if (uri) {
                try {
                    await FileSystem.deleteAsync(uri, { idempotent: true });
                } catch (error) {
                    console.warn('Could not delete detection recording:', error);
                }
            }
        }

        this.setJsPlaybackActive(false);
        this.currentSound = null;
        for (const sound of this.sounds.values()) {
            try {
                sound.setOnPlaybackStatusUpdate(null);
                await sound.unloadAsync();
            } catch (error) {
                console.warn('Error unloading sound:', error);
            }
        }
        this.sounds.clear();
    }

    private async preloadExpoSounds(): Promise<void> {
        for (const recording of this.recordings) {
            try {
                const { sound } = await Audio.Sound.createAsync({ uri: recording.uri });
                sound.setOnPlaybackStatusUpdate((status) => {
                    if (
                        status.isLoaded &&
                        status.didJustFinish &&
                        this.currentSound === sound
                    ) {
                        this.setJsPlaybackActive(false);
                    }
                });
                this.sounds.set(recording.level, sound);
            } catch (error) {
                console.error(`Error loading sound for level ${recording.level}:`, error);
                this.config.onSoundLoadError?.(recording.level, error as Error);
            }
        }
    }

    /**
     * `expectedMs` arms a safety timer, so a lost "finished" callback can't
     * leave detection paused for the rest of the session.
     */
    private setJsPlaybackActive(active: boolean, expectedMs = 0): void {
        if (this.jsPlaybackTimer) {
            clearTimeout(this.jsPlaybackTimer);
            this.jsPlaybackTimer = null;
        }
        this.jsPlaybackActive = active;
        if (active) {
            this.jsPlaybackTimer = setTimeout(() => {
                this.jsPlaybackTimer = null;
                this.jsPlaybackActive = false;
            }, expectedMs + 2000);
        }
    }

    private onExpoRecordingStatus = (status: Audio.RecordingStatus): void => {
        if (!this.isListening || !status.isRecording) return;

        try {
            // expo-av's Android metering is scaled by ln(10) because it uses
            // Math.log instead of log10. Normalise before anything else so one
            // dB scale is used throughout.
            const db = normaliseExpoAvMetering(status.metering ?? -160, IS_ANDROID);

            // The recorder's own clock, kept strictly increasing: it can repeat
            // a position, and a stall must not look like time running backwards.
            const tMs =
                this.lastExpoTms === null
                    ? status.durationMillis
                    : Math.max(this.lastExpoTms + 10, status.durationMillis);
            this.lastExpoTms = tMs;
            this.lastAudioMs = tMs;

            const result = this.pipeline.pushFrame({
                tMs,
                db,
                playbackActive: this.jsPlaybackActive,
            });
            this.emitFrame(result.frame, result.status);
            result.decisions.forEach(this.handleDecision);
        } catch (error) {
            console.error('Error in monitoring callback:', error);
        }
    };
}

// Singleton instance
let barkHandlerInstance: BarkHandler | null = null;

/**
 * Replace the active handler. Awaits teardown of the previous one so the old
 * microphone session can't race the new one.
 */
export const createBarkHandler = async (
    config: BarkHandlerConfig
): Promise<BarkHandler> => {
    if (barkHandlerInstance) {
        await barkHandlerInstance.stopListening();
    }
    barkHandlerInstance = new BarkHandler(config);
    return barkHandlerInstance;
};

export const getBarkHandler = (): BarkHandler | null => barkHandlerInstance;

/** Stop and discard the active handler, if any. */
export const destroyBarkHandler = async (): Promise<void> => {
    if (!barkHandlerInstance) return;
    const handler = barkHandlerInstance;
    barkHandlerInstance = null;
    await handler.stopListening();
};

export default BarkHandler;
