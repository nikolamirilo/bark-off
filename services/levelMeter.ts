/**
 * Live microphone level for calibration, on the same dB scale the detector
 * uses during a session.
 *
 * Calibration must measure through the same capture path as detection: a
 * threshold measured with one meter and applied with another is off by however
 * much the two disagree (expo-av's Android meter is a peak reading; the native
 * module's is RMS of raw PCM). So: native module when it's available, exactly
 * as a listening session would use it, and expo-av otherwise.
 */
import { BarkListener } from '@/modules/bark-listener';
import { Audio } from 'expo-av';
import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';
import { normaliseExpoAvMetering } from './barkDetector';

const IS_ANDROID = Platform.OS === 'android';

export interface LevelMeter {
    /** Idempotent. */
    stop(): Promise<void>;
}

/**
 * Start metering. `onLevel` receives one dBFS value per ~50 ms frame; -160
 * means digital silence. The caller must already hold microphone permission.
 */
export const startLevelMeter = async (
    onLevel: (db: number) => void
): Promise<LevelMeter> => {
    if (BarkListener) {
        const listener = BarkListener;
        if (listener.isRunning()) {
            throw new Error('The microphone is already in use by a listening session.');
        }
        let stopped = false;
        const subscription = listener.addListener('onFrame', (frame) => {
            if (!stopped) onLevel(frame.db);
        });
        try {
            await listener.start({ classify: false, foregroundService: false });
        } catch (error) {
            stopped = true;
            subscription.remove();
            throw error;
        }
        return {
            stop: async () => {
                if (stopped) return;
                stopped = true;
                subscription.remove();
                try {
                    await listener.stop();
                } catch (error) {
                    console.warn('Could not stop level meter:', error);
                }
            },
        };
    }

    const { recording } = await Audio.Recording.createAsync({
        ...Audio.RecordingOptionsPresets.HIGH_QUALITY,
        isMeteringEnabled: true,
    });
    let stopped = false;
    recording.setOnRecordingStatusUpdate((status) => {
        if (stopped || !status.isRecording || status.metering === undefined) return;
        onLevel(normaliseExpoAvMetering(status.metering, IS_ANDROID));
    });
    await recording.setProgressUpdateInterval(50);

    return {
        stop: async () => {
            if (stopped) return;
            stopped = true;
            const uri = recording.getURI();
            try {
                recording.setOnRecordingStatusUpdate(null);
                await recording.stopAndUnloadAsync();
            } catch {
                // already stopped
            }
            // Only ever metered, never played back: don't leave the file behind.
            if (uri) {
                try {
                    await FileSystem.deleteAsync(uri, { idempotent: true });
                } catch (error) {
                    console.warn('Could not delete calibration recording:', error);
                }
            }
        },
    };
};
